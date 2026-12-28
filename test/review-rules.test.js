const { FileReadError } = require("../src/file-read-error");
const { parseList, parseFrontMatter, expandPatterns, loadRules, selectRulesForFiles } = require("../src/review-rules");

describe("parseList", () => {
    test("splits on newlines and commas, trims, drops empties and duplicates", () => {
        expect(parseList("REVIEW.md,\n docs/*.md \n\nREVIEW.md")).toEqual(["REVIEW.md", "docs/*.md"]);
    });

    test("keeps commas inside braces", () => {
        expect(parseList("docs/{a,b}.md, x.md")).toEqual(["docs/{a,b}.md", "x.md"]);
    });

    test("a single path is returned as is", () => {
        expect(parseList(".github/review-rules.md")).toEqual([".github/review-rules.md"]);
    });

    test("strips leading ./ and drops absolute or parent paths", () => {
        expect(parseList("./docs/a.md\n/etc/passwd\n../x.md\ndocs/../x.md")).toEqual(["docs/a.md"]);
    });

    test("empty input gives no patterns", () => {
        expect(parseList("")).toEqual([]);
        expect(parseList(undefined)).toEqual([]);
    });
});

describe("parseFrontMatter", () => {
    test("no front matter: paths is null and the body is the whole text", () => {
        expect(parseFrontMatter("# Title\ntext")).toEqual({ paths: null, body: "# Title\ntext" });
    });

    test("block list", () => {
        const text = '---\npaths:\n  - "backend/**/*.go"\n  - "pkg/*.go"\n---\n\n# Go\n';
        expect(parseFrontMatter(text)).toEqual({ paths: ["backend/**/*.go", "pkg/*.go"], body: "\n# Go\n" });
    });

    test("inline list", () => {
        expect(parseFrontMatter('---\npaths: ["a/**", "b/**"]\n---\nbody').paths).toEqual(["a/**", "b/**"]);
    });

    test("single string", () => {
        expect(parseFrontMatter("---\npaths: src/**/*.ts\n---\nbody").paths).toEqual(["src/**/*.ts"]);
    });

    test("front matter without paths, or with an empty list, applies everywhere", () => {
        expect(parseFrontMatter("---\ntitle: x\n---\nbody")).toEqual({ paths: null, body: "body" });
        expect(parseFrontMatter("---\npaths: []\n---\nbody").paths).toBeNull();
    });

    test("malformed YAML is included unconditionally with the block removed", () => {
        expect(parseFrontMatter("---\npaths: [unclosed\n---\nbody")).toEqual({ paths: null, body: "body" });
    });

    describe("warning for front matter that is not valid YAML", () => {
        beforeEach(() => console.warn.mockClear());
        const lastWarning = () => console.warn.mock.calls.at(-1)[0];

        test("names the file, the cause, and the effect", () => {
            parseFrontMatter("---\nkey: [unclosed\n---\nbody", "docs/x.md");
            expect(lastWarning()).toContain("docs/x.md: the front matter is not valid YAML");
            expect(lastWarning()).toContain("used for every batch");
            expect(lastWarning()).not.toContain("\n"); // only the first line of the parser error
        });

        test("when a paths list is present, tells how to fix it with the unquoted glob that caused it", () => {
            const result = parseFrontMatter("---\npaths:\n  - **/*.py\n---\nbody", "docs/py.md");
            expect(result).toEqual({ paths: null, body: "body" });
            expect(lastWarning()).toContain("docs/py.md");
            expect(lastWarning()).toContain('quote each glob, for example - "**/*.ts"');
        });

        test("without a paths list, gives no quoting hint", () => {
            parseFrontMatter("---\ntitle: [unclosed\n---\nbody", "docs/t.md");
            expect(lastWarning()).not.toContain("quote each glob");
        });

        test("falls back to a generic name when no file is given", () => {
            parseFrontMatter("---\nkey: [unclosed\n---\nbody");
            expect(lastWarning()).toContain("a rules file: the front matter");
        });
    });

    test("loadRules passes the file path so the warning names the broken file", async () => {
        console.warn.mockClear();
        const rules = await loadRules(["docs/broken.md"], {
            listFiles: async () => [],
            readFile: async () => "---\npaths:\n  - **/*.py\n---\nPython rules\n",
        });
        expect(rules).toEqual([{ path: "docs/broken.md", paths: null, body: "Python rules" }]);
        expect(console.warn.mock.calls.map(c => c[0]).join("\n")).toContain("docs/broken.md: the front matter is not valid YAML");
    });

    test("a horizontal rule later in the file is not front matter", () => {
        const text = "# Title\n\n---\npaths: x\n---\n";
        expect(parseFrontMatter(text).paths).toBeNull();
    });
});

describe("expandPatterns", () => {
    const files = ["docs/b.md", "docs/a.md", "docs/sub/c.md", "docs/video.mp4", "README.md"];

    test("backslashes are kept, so an escaped glob matches the file with the special characters", async () => {
        expect(parseList("docs/\\[draft\\].md")).toEqual(["docs/\\[draft\\].md"]);
        const listFiles = jest.fn().mockResolvedValue(["docs/[draft].md", "docs/d.md"]);
        expect(await expandPatterns(["docs/\\[draft\\].md"], listFiles)).toEqual(["docs/[draft].md"]);
    });

    test("expands globs (non-recursive), sorted, without listing files for plain paths", async () => {
        const listFiles = jest.fn().mockResolvedValue(files);
        expect(await expandPatterns(["README.md"], listFiles)).toEqual(["README.md"]);
        expect(listFiles).not.toHaveBeenCalled();

        expect(await expandPatterns(["docs/*.md"], listFiles)).toEqual(["docs/a.md", "docs/b.md"]);
        expect(listFiles).toHaveBeenCalledTimes(1);
    });

    test("de-duplicates across patterns and keeps the pattern order", async () => {
        const listFiles = async () => files;
        expect(await expandPatterns(["docs/b.md", "docs/*.md", "README.md"], listFiles))
            .toEqual(["docs/b.md", "docs/a.md", "README.md"]);
    });

    test("a glob without matches gives nothing", async () => {
        expect(await expandPatterns(["nope/*.md"], async () => files)).toEqual([]);
    });
});

describe("loadRules", () => {
    const contents = {
        "REVIEW.md": "Always\n",
        "docs/go.md": '---\npaths:\n  - "backend/**/*.go"\n---\n# Go\n',
        "docs/empty.md": "---\npaths: x\n---\n   \n",
    };
    const readFile = async p => {
        if (p === "docs/bin.md") {
            throw new FileReadError("binary", "Binary file not shown in review");
        }
        if (p === "docs/boom.md") {
            throw new Error("boom");
        }
        if (!(p in contents)) {
            throw new FileReadError("error", "Error reading file: missing");
        }
        return contents[p];
    };

    test("a file whose text looks like a placeholder is still loaded as a rule", async () => {
        const rules = await loadRules(["odd.md"], {
            listFiles: async () => [],
            readFile: async () => "[Binary file notes] are fine to mention in a rule",
        });
        expect(rules).toEqual([{ path: "odd.md", paths: null, body: "[Binary file notes] are fine to mention in a rule" }]);
    });

    test("loads, strips front matter, and skips unreadable, binary and empty files", async () => {
        const rules = await loadRules(
            ["REVIEW.md", "docs/go.md", "docs/empty.md", "docs/bin.md", "docs/boom.md", "docs/missing.md"],
            { listFiles: async () => [], readFile }
        );
        expect(rules).toEqual([
            { path: "REVIEW.md", paths: null, body: "Always" },
            { path: "docs/go.md", paths: ["backend/**/*.go"], body: "# Go" },
        ]);
    });
});

describe("selectRulesForFiles", () => {
    const rules = [
        { path: "docs/go.md", paths: ["backend/**/*.go"], body: "GO RULES" },
        { path: "REVIEW.md", paths: null, body: "ALWAYS" },
        { path: "docs/next.md", paths: ["apps/**/*.{ts,tsx}"], body: "NEXT RULES" },
    ];
    const MAX = 100000;

    test("includes always-applicable rules and rules matching the batch files", () => {
        const go = selectRulesForFiles(rules, ["backend/assessment/a.go"], MAX);
        expect(go.included).toEqual(["docs/go.md", "REVIEW.md"]);
        expect(go.text).toBe("### Rules from docs/go.md\nGO RULES\n\n### Rules from REVIEW.md\nALWAYS");
        expect(go.bytes).toBe(Buffer.byteLength(go.text));
    });

    test("different batches get different rules", () => {
        const next = selectRulesForFiles(rules, ["apps/b-impact/x.tsx"], MAX);
        expect(next.included).toEqual(["REVIEW.md", "docs/next.md"]);
    });

    test("dot files match, and a mixed batch gets both sets", () => {
        const mixed = selectRulesForFiles(rules, ["backend/.hidden/a.go", "apps/x/y.ts"], MAX);
        expect(mixed.included).toEqual(["docs/go.md", "REVIEW.md", "docs/next.md"]);
    });

    test("a pattern without a slash matches at any depth", () => {
        const md = [{ path: "docs/md.md", paths: ["*.md"], body: "MD" }];
        expect(selectRulesForFiles(md, ["README.md"], MAX).included).toEqual(["docs/md.md"]);
        expect(selectRulesForFiles(md, ["docs/deep/a.md"], MAX).included).toEqual(["docs/md.md"]);
        expect(selectRulesForFiles(md, ["docs/a.txt"], MAX).included).toEqual([]);
    });

    test("a leading slash anchors the pattern to the repository root", () => {
        const root = [{ path: "docs/root.md", paths: ["/*.md"], body: "ROOT" }];
        expect(selectRulesForFiles(root, ["README.md"], MAX).included).toEqual(["docs/root.md"]);
        expect(selectRulesForFiles(root, ["docs/a.md"], MAX).included).toEqual([]);
    });

    test("a pattern with a slash is not matched at any depth", () => {
        const scoped = [{ path: "docs/s.md", paths: ["src/*.ts"], body: "S" }];
        expect(selectRulesForFiles(scoped, ["src/a.ts"], MAX).included).toEqual(["docs/s.md"]);
        expect(selectRulesForFiles(scoped, ["lib/src/a.ts"], MAX).included).toEqual([]);
    });

    test("brace patterns match each alternative and reject other extensions", () => {
        const braces = [{ path: "docs/b.md", paths: ["src/**/*.{ts,tsx}"], body: "B" }];
        const included = file => selectRulesForFiles(braces, [file], MAX).included;
        expect(included("src/a.ts")).toEqual(["docs/b.md"]);
        expect(included("src/deep/a.tsx")).toEqual(["docs/b.md"]);
        expect(included("src/a.js")).toEqual([]);
        expect(included("lib/a.ts")).toEqual([]);
    });

    test("several brace groups in one pattern", () => {
        const multi = [{ path: "docs/m.md", paths: ["{apps,libs}/{web,api}/*.{ts,js}"], body: "M" }];
        const included = file => selectRulesForFiles(multi, [file], MAX).included;
        expect(included("libs/web/a.js")).toEqual(["docs/m.md"]);
        expect(included("apps/api/a.ts")).toEqual(["docs/m.md"]);
        expect(included("apps/db/a.ts")).toEqual([]);
        expect(included("apps/web/a.py")).toEqual([]);
    });

    test("braces work together with a front matter list and a comma-separated string", () => {
        const list = parseFrontMatter('---\npaths:\n  - "a/*.{ts,tsx}"\n  - "b/*.go"\n---\nx').paths;
        const text = parseFrontMatter("---\npaths: a/*.{ts,tsx}, b/*.go\n---\nx").paths;
        expect(list).toEqual(["a/*.{ts,tsx}", "b/*.go"]);
        expect(text).toEqual(list);
        const rules = [{ path: "r.md", paths: text, body: "R" }];
        expect(selectRulesForFiles(rules, ["a/x.tsx"], MAX).included).toEqual(["r.md"]);
        expect(selectRulesForFiles(rules, ["b/x.go"], MAX).included).toEqual(["r.md"]);
        expect(selectRulesForFiles(rules, ["a/x.go"], MAX).included).toEqual([]);
    });

    test("no matching file: only the always-applicable rules", () => {
        expect(selectRulesForFiles(rules, ["README.md"], MAX).included).toEqual(["REVIEW.md"]);
    });

    test("no rules gives empty text", () => {
        expect(selectRulesForFiles([], ["a.go"], MAX)).toEqual({ text: "", included: [], dropped: [], bytes: 0 });
    });

    test("keeps the declared order, whether or not a rule has paths", () => {
        const mixed = selectRulesForFiles(rules, ["backend/a.go", "apps/x.ts"], MAX);
        expect(mixed.included).toEqual(["docs/go.md", "REVIEW.md", "docs/next.md"]);
    });

    test("when the size limit is reached, a file that does not fit is dropped whole, never cut", () => {
        const sizeOfFirst = Buffer.byteLength("### Rules from docs/go.md\nGO RULES");
        const result = selectRulesForFiles(rules, ["backend/a.go", "apps/x.ts"], sizeOfFirst + 5);
        expect(result.included).toEqual(["docs/go.md"]);
        expect(result.dropped).toEqual(["REVIEW.md", "docs/next.md"]);
        expect(result.text).toBe("### Rules from docs/go.md\nGO RULES");
    });

    test("a smaller later file is still included after a larger one was dropped", () => {
        const sized = [
            { path: "a.md", paths: null, body: "x" },
            { path: "big.md", paths: null, body: "y".repeat(500) },
            { path: "small.md", paths: null, body: "z" },
        ];
        const result = selectRulesForFiles(sized, ["a.go"], 100);
        expect(result.included).toEqual(["a.md", "small.md"]);
        expect(result.dropped).toEqual(["big.md"]);
        expect(result.text).toBe("### Rules from a.md\nx\n\n### Rules from small.md\nz");
    });
});

beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterAll(() => jest.restoreAllMocks());
