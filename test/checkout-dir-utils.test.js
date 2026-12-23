const fs = require("fs");
const path = require("path");

const { LocalContext } = require("../src/checkout-dir-utils");
const { DEFAULT_MAX_GREP_OUTPUT_BYTES } = require("../src/constants");
const { createRepo } = require("./helpers/git-repo");

const TRUNCATION_NOTE = "[Output truncated: results exceeded the";

let repo;
let repoDir;
let headSha;

const writeFile = (name, content) => repo.writeFile(name, content);

/** Creates `files` files with `lines` lines each, all containing the word "needle". */
function writeManyMatches(files, lines) {
    for (let f = 0; f < files; f++) {
        const content = Array.from({ length: lines }, (_, l) => `needle file ${f} line ${l}`).join("\n");
        writeFile(`many/file-${String(f).padStart(3, "0")}.txt`, content);
    }
}

function searcher(maxOutputBytes, ref = headSha) {
    return new LocalContext(repoDir).createCodebaseSearcher(ref, maxOutputBytes);
}

beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    repo = createRepo("grep-limit-test-");
    repoDir = repo.dir;
    writeFile("src/small.js", "const alpha = 1;\nconst beta = 2;\nconst alpha2 = 3;\n");
    writeFile("src/other.js", "// nothing to see\n");
    writeFile(".github/workflows/ci.yml", "alpha: excluded path\n");
    writeFile("unicode.txt", Array.from({ length: 200 }, () => "needle \u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9").join("\n"));
    writeFile("long-line.txt", `longline ${"\u00e9".repeat(500)}`);
    writeManyMatches(60, 100); // 6000 matching lines, ~200KB
    headSha = repo.commitAll("init");
});

afterAll(() => {
    jest.restoreAllMocks();
    repo.remove();
});

describe("codebase searcher: basic behavior", () => {
    test("returns matches with line numbers and without the ref prefix", async () => {
        const result = await searcher()("alpha", "src/*.js", true);
        expect(result).toBe("src/small.js:1:const alpha = 1;\nsrc/small.js:3:const alpha2 = 3;");
    });

    test("is case-insensitive unless asked otherwise", async () => {
        expect(await searcher()("ALPHA", "src/*.js", false)).toContain("src/small.js:1:");
        expect(await searcher()("ALPHA", "src/*.js", true)).toBe("No matches found.");
    });

    test("excludes .github", async () => {
        expect(await searcher()("excluded path")).toBe("No matches found.");
    });

    test("no match gives 'No matches found.'", async () => {
        expect(await searcher()("does-not-exist-anywhere")).toBe("No matches found.");
    });

    test("an empty pattern is rejected", async () => {
        expect(await searcher()("")).toBe("Error: search pattern is required");
    });

    test("an invalid regex returns a search error instead of throwing", async () => {
        expect(await searcher()("(unclosed")).toMatch(/^Search error:/);
    });

    test("searches the working tree when there is no ref", async () => {
        const original = fs.readFileSync(path.join(repoDir, "src/other.js"), "utf-8");
        writeFile("src/other.js", "only-in-working-tree\n");
        try {
            expect(await searcher(undefined, "WORKING_TREE")("only-in-working-tree")).toBe("src/other.js:1:only-in-working-tree");
            expect(await searcher()("only-in-working-tree")).toBe("No matches found.");
        } finally {
            writeFile("src/other.js", original);
        }
    });
});

describe("codebase searcher: output size limit", () => {
    test("output within the limit is returned unchanged", async () => {
        const result = await searcher(1000)("alpha", "src/*.js", true);
        expect(result).not.toContain(TRUNCATION_NOTE);
    });

    test("output over the limit is cut and ends with the truncation note", async () => {
        const limit = 1000;
        const result = await searcher(limit)("needle", "many/*");
        const [content, note] = result.split("\n\n[");

        expect(note).toContain("Output truncated");
        expect(note).toContain(`${limit} byte limit`);
        expect(Buffer.byteLength(content, "utf-8")).toBeLessThanOrEqual(limit);
        expect(content.length).toBeGreaterThan(0);
    });

    test("cuts at a line boundary: every kept line is a complete match", async () => {
        const result = await searcher(1000)("needle", "many/*");
        const content = result.split("\n\n[")[0];
        for (const line of content.split("\n")) {
            expect(line).toMatch(/^many\/file-\d{3}\.txt:\d+:needle file \d+ line \d+$/);
        }
    });

    test("a huge result is capped near the limit", async () => {
        const limit = 20 * 1024;
        const result = await searcher(limit)("needle", "many/*");
        expect(Buffer.byteLength(result, "utf-8")).toBeLessThan(limit + 300);
    });

    test("never leaves a broken multi-byte character at the cut", async () => {
        // Try several limits so the cut lands inside a two-byte character at least once
        for (let limit = 100; limit < 110; limit++) {
            const result = await searcher(limit)("needle", "unicode.txt");
            expect(result).not.toContain("\uFFFD");
            expect(result).toContain(TRUNCATION_NOTE);
        }
    });

    test("a single line longer than the limit is cut without a broken multi-byte character", async () => {
        for (let limit = 40; limit < 44; limit++) {
            const result = await searcher(limit)("longline", "long-line.txt");
            expect(result).not.toContain("\uFFFD");
            expect(result).toContain(TRUNCATION_NOTE);
        }
    });

    test("a limit larger than the output does not truncate", async () => {
        const result = await searcher(10 * 1024 * 1024)("needle", "unicode.txt");
        expect(result).not.toContain(TRUNCATION_NOTE);
        expect(result.split("\n")).toHaveLength(100); // --max-count caps matches per file
    });

    test("the default limit applies when none is given", async () => {
        const result = await searcher(undefined)("needle", "many/*");
        expect(result).toContain(TRUNCATION_NOTE);
        expect(Buffer.byteLength(result, "utf-8")).toBeLessThan(DEFAULT_MAX_GREP_OUTPUT_BYTES + 300);
        expect(DEFAULT_MAX_GREP_OUTPUT_BYTES).toBe(102400);
    });

    test("truncation also applies when searching the working tree", async () => {
        const result = await searcher(1000, "WORKING_TREE")("needle", "many/*");
        expect(result).toContain(TRUNCATION_NOTE);
    });

    test("stays usable after an early abort (no leftover failure)", async () => {
        const search = searcher(500);
        await search("needle", "many/*");
        expect(await search("alpha", "src/*.js", true)).toContain("src/small.js:1:");
    });
});
