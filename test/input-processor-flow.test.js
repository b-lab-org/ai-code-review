const InputProcessor = require("../src/input-processor");
const GitHubAPI = require("../src/github-api");
const OpenAIAgent = require("../src/openai-agent");
const AnthropicAgent = require("../src/anthropic-agent");
const { LocalContext } = require("../src/checkout-dir-utils");
const { AI_REVIEW_COMMENT_PREFIX, SUMMARY_SEPARATOR } = require("../src/constants");
const { createRepo } = require("./helpers/git-repo");

jest.mock("../src/github-api");

const OWNER = "acme";
const REPO = "widgets";
const PR = 42;
const PR_BASE = "basesha";
const HEAD = "headsha";
const BOT = "github-actions[bot]";

/** A single-hunk patch: 2 old lines, 3 new lines, starting at `start`. */
const hunk = (start, text = "x") => `@@ -${start},2 +${start},3 @@\n ctx ${start}\n+added ${text}\n ctx2 ${start}`;
const file = (filename, patch, extra = {}) => ({ filename, status: "modified", patch, additions: 1, deletions: 0, ...extra });
const reviewComment = (sha, summary = "summary") => ({ body: `${AI_REVIEW_COMMENT_PREFIX}${sha}${SUMMARY_SEPARATOR}${summary}` });

function fakeApi(overrides = {}) {
    return {
        getPullRequest: jest.fn(),
        listPRComments: jest.fn().mockResolvedValue([]),
        listPRReviewComments: jest.fn().mockResolvedValue([]),
        getFilesBetweenCommits: jest.fn().mockResolvedValue([]),
        getContent: jest.fn(),
        createReviewComment: jest.fn().mockResolvedValue(undefined),
        ...overrides,
    };
}

/** An InputProcessor in the state it has after _readInputs and _setupGitHubAPI. */
function createProcessor(api = fakeApi(), fields = {}) {
    const processor = new InputProcessor();
    Object.assign(processor, {
        _owner: OWNER,
        _repo: REPO,
        _pullNumber: PR,
        _baseCommit: PR_BASE,
        _headCommit: HEAD,
        _githubAPI: api,
        _aiBotUsername: BOT,
        _includeExtensions: "",
        _excludeExtensions: "",
        _includePaths: "",
        _excludePaths: "",
        _filteredDiffs: [],
        _localContext: new LocalContext(""),
    }, fields);
    return processor;
}

beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe("_setupGitHubAPI", () => {
    test("uses the GitHub API with the token and records the head and base commits", async () => {
        GitHubAPI.mockImplementation(() => ({
            getPullRequest: jest.fn().mockResolvedValue({ head: { sha: "H1" }, base: { sha: "B1" } }),
        }));
        const processor = createProcessor(undefined, { _githubToken: "secret-token" });

        await processor._setupGitHubAPI();

        expect(GitHubAPI).toHaveBeenCalledWith("secret-token");
        expect(processor.headCommit).toBe("H1");
        expect(processor._baseCommit).toBe("B1");
        expect(processor._githubAPI.getPullRequest).toHaveBeenCalledWith(OWNER, REPO, PR);
    });

    test("full local mode uses the local API instead", async () => {
        GitHubAPI.mockClear();
        const localApi = fakeApi({ getPullRequest: jest.fn().mockResolvedValue({ head: { sha: "WORKING_TREE" }, base: { sha: "B2" } }) });
        const processor = createProcessor(undefined, { _localContext: { isFullLocalMode: true, createGitHubAPI: () => localApi } });

        await processor._setupGitHubAPI();

        expect(GitHubAPI).not.toHaveBeenCalled();
        expect(processor.githubAPI).toBe(localApi);
        expect(processor.headCommit).toBe("WORKING_TREE");
    });
});

describe("_processChangedFiles", () => {
    test("without a previous review, reviews everything since the PR base", async () => {
        const api = fakeApi({ getFilesBetweenCommits: jest.fn().mockResolvedValue([file("a.js", hunk(1))]) });
        const processor = createProcessor(api);

        await processor._processChangedFiles();

        expect(api.getFilesBetweenCommits).toHaveBeenCalledTimes(1);
        expect(api.getFilesBetweenCommits).toHaveBeenCalledWith(OWNER, REPO, PR_BASE, HEAD);
        expect(processor.filteredDiffs.map(f => f.filename)).toEqual(["a.js"]);
    });

    test("after a previous review, only reviews changes since the commit named in the last review comment", async () => {
        const incremental = [file("a.js", hunk(10, "inc"))];
        const wholePR = [file("a.js", hunk(10, "whole"))];
        const api = fakeApi({
            listPRComments: jest.fn().mockResolvedValue([reviewComment("oldsha")]),
            getFilesBetweenCommits: jest.fn(async (_o, _r, base) => (base === "oldsha" ? incremental : wholePR)),
        });
        const processor = createProcessor(api);

        await processor._processChangedFiles();

        expect(api.getFilesBetweenCommits).toHaveBeenNthCalledWith(1, OWNER, REPO, "oldsha", HEAD);
        expect(api.getFilesBetweenCommits).toHaveBeenNthCalledWith(2, OWNER, REPO, PR_BASE, HEAD);
        expect(processor.filteredDiffs.map(f => f.filename)).toEqual(["a.js"]);
    });

    test("incremental changes that only came from a merge are dropped", async () => {
        const api = fakeApi({
            listPRComments: jest.fn().mockResolvedValue([reviewComment("oldsha")]),
            getFilesBetweenCommits: jest.fn(async (_o, _r, base) =>
                (base === "oldsha" ? [file("a.js", hunk(10)), file("merged-in.js", hunk(5))] : [file("a.js", hunk(10))])),
        });
        const processor = createProcessor(api);

        await processor._processChangedFiles();

        expect(processor.filteredDiffs.map(f => f.filename)).toEqual(["a.js"]);
    });

    test("uses the newest review comment and ignores other comments", async () => {
        const api = fakeApi({
            listPRComments: jest.fn().mockResolvedValue([
                reviewComment("firstsha"),
                { body: "just a human comment" },
                reviewComment("secondsha"),
                { body: null },
                { body: "a later human comment" },
            ]),
        });
        const processor = createProcessor(api);

        await processor._processChangedFiles();

        expect(api.getFilesBetweenCommits).toHaveBeenNthCalledWith(1, OWNER, REPO, "secondsha", HEAD);
    });

    test("a review comment pointing at the PR base needs no merge-only filtering", async () => {
        const api = fakeApi({
            listPRComments: jest.fn().mockResolvedValue([reviewComment(PR_BASE)]),
            getFilesBetweenCommits: jest.fn().mockResolvedValue([file("a.js", hunk(1))]),
        });
        const processor = createProcessor(api);

        await processor._processChangedFiles();

        expect(api.getFilesBetweenCommits).toHaveBeenCalledTimes(1);
        expect(processor.filteredDiffs).toHaveLength(1);
    });

    test("a review comment without a commit falls back to a full review", async () => {
        const api = fakeApi({ listPRComments: jest.fn().mockResolvedValue([{ body: `${AI_REVIEW_COMMENT_PREFIX}${SUMMARY_SEPARATOR}summary` }]) });
        const processor = createProcessor(api);

        await processor._processChangedFiles();

        expect(api.getFilesBetweenCommits).toHaveBeenCalledTimes(1);
        expect(api.getFilesBetweenCommits).toHaveBeenCalledWith(OWNER, REPO, PR_BASE, HEAD);
    });

    test("applies the extension and path filters to the changed files", async () => {
        const api = fakeApi({
            getFilesBetweenCommits: jest.fn().mockResolvedValue([file("src/a.js", hunk(1)), file("src/b.md", hunk(1)), file("vendor/c.js", hunk(1))]),
        });
        const processor = createProcessor(api, { _excludeExtensions: ".md", _excludePaths: "vendor/" });

        await processor._processChangedFiles();

        expect(processor.filteredDiffs.map(f => f.filename)).toEqual(["src/a.js"]);
    });
});

describe("_excludeMergeOnlyChanges", () => {
    const run = async (incremental, wholePR) => {
        const api = fakeApi({ getFilesBetweenCommits: jest.fn().mockResolvedValue(wholePR) });
        const result = await createProcessor(api)._excludeMergeOnlyChanges(incremental, PR_BASE);
        return { result, api };
    };

    test("compares against the whole PR diff from the original base", async () => {
        const { api } = await run([], []);
        expect(api.getFilesBetweenCommits).toHaveBeenCalledWith(OWNER, REPO, PR_BASE, HEAD);
    });

    test("keeps a file whose hunk overlaps a hunk of the whole PR, with its other fields", async () => {
        const incremental = file("a.js", hunk(10, "inc"), { status: "modified", additions: 7 });
        const { result } = await run([incremental], [file("a.js", hunk(11, "whole"))]);

        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({ filename: "a.js", status: "modified", additions: 7 });
        expect(result[0].patch).toContain("added inc");
    });

    test("drops a file that is not part of the whole PR", async () => {
        const { result } = await run([file("merged-in.js", hunk(10))], [file("other.js", hunk(10))]);
        expect(result).toEqual([]);
    });

    test("drops a file whose hunks do not overlap any hunk of the whole PR", async () => {
        const { result } = await run([file("a.js", hunk(100))], [file("a.js", hunk(10))]);
        expect(result).toEqual([]);
    });

    test("keeps only the overlapping hunks of a file", async () => {
        const incremental = file("a.js", `${hunk(10, "mine")}\n${hunk(100, "from-merge")}`);
        const { result } = await run([incremental], [file("a.js", hunk(10, "whole"))]);

        expect(result).toHaveLength(1);
        expect(result[0].patch).toContain("added mine");
        expect(result[0].patch).not.toContain("added from-merge");
    });

    test.each([
        ["the incremental file has no patch", file("a.js", undefined), file("a.js", hunk(10))],
        ["the whole PR file has no patch", file("a.js", hunk(10)), file("a.js", undefined)],
    ])("drops a file when %s (binary or no content change)", async (_name, incremental, wholePR) => {
        const { result } = await run([incremental], [wholePR]);
        expect(result).toEqual([]);
    });

    test("handles several files independently", async () => {
        const incremental = [file("keep.js", hunk(10)), file("merge.js", hunk(10)), file("also-keep.js", hunk(20))];
        const wholePR = [file("keep.js", hunk(10)), file("also-keep.js", hunk(21))];
        const { result } = await run(incremental, wholePR);
        expect(result.map(f => f.filename)).toEqual(["keep.js", "also-keep.js"]);
    });
});

describe("_loadPreviousReviewComments", () => {
    const DIFF_HUNK = "@@ -1,3 +1,4 @@\n line1\n+added line\n line2\n line3";
    const botComment = (overrides = {}) => ({
        path: "a.js",
        side: "RIGHT",
        line: 2,
        start_line: 2,
        body: "bot says",
        diff_hunk: DIFF_HUNK,
        user: { login: BOT },
        ...overrides,
    });

    const load = async (comments, reviewedFiles = ["a.js"]) => {
        const api = fakeApi({ listPRReviewComments: jest.fn().mockResolvedValue(comments) });
        const processor = createProcessor(api, { _filteredDiffs: reviewedFiles.map(f => ({ filename: f })) });
        await processor._loadPreviousReviewComments();
        return { processor, api };
    };

    test("maps a bot comment to the format used by the review prompt", async () => {
        const { processor, api } = await load([botComment()]);

        expect(api.listPRReviewComments).toHaveBeenCalledWith(OWNER, REPO, PR);
        expect(processor.previousComments).toHaveLength(1);
        expect(processor.previousComments[0]).toMatchObject({
            path: "a.js", side: "RIGHT", start_line: 2, end_line: 2, comment: "bot says",
        });
        expect(processor.previousComments[0].diff_hunk).toContain("added line");
    });

    test("keeps only comments of the bot on files being reviewed", async () => {
        const { processor } = await load([
            botComment({ body: "kept" }),
            botComment({ body: "other user", user: { login: "a-human" } }),
            botComment({ body: "no user", user: null }),
            botComment({ body: "other file", path: "not-reviewed.js" }),
        ]);
        expect(processor.previousComments.map(c => c.comment)).toEqual(["kept"]);
    });

    test("uses the configured bot username", async () => {
        const api = fakeApi({ listPRReviewComments: jest.fn().mockResolvedValue([botComment({ user: { login: "my-bot" } })]) });
        const processor = createProcessor(api, { _aiBotUsername: "my-bot", _filteredDiffs: [{ filename: "a.js" }] });
        await processor._loadPreviousReviewComments();
        expect(processor.previousComments).toHaveLength(1);
    });

    test("falls back to the original line numbers when the code has shifted", async () => {
        const { processor } = await load([botComment({ line: null, start_line: null, original_line: 3, original_start_line: 2 })]);
        expect(processor.previousComments[0]).toMatchObject({ start_line: 2, end_line: 3 });
    });

    test("a comment without a start line becomes a single-line range", async () => {
        const { processor } = await load([botComment({ line: 3, start_line: null, original_start_line: null })]);
        expect(processor.previousComments[0]).toMatchObject({ start_line: 3, end_line: 3 });
    });

    test("skips comments whose diff hunk cannot be used", async () => {
        const { processor } = await load([
            botComment({ body: "kept" }),
            botComment({ body: "empty hunk", diff_hunk: "" }),
            botComment({ body: "no lines", line: null, original_line: null, start_line: null, original_start_line: null }),
        ]);
        expect(processor.previousComments.map(c => c.comment)).toEqual(["kept"]);
    });

    test("no comments gives an empty list", async () => {
        expect((await load([])).processor.previousComments).toEqual([]);
    });
});

describe("_setupReviewTools", () => {
    describe("without a local checkout", () => {
        test("reads files through the GitHub API and has no grep tool", async () => {
            const api = fakeApi({ getContent: jest.fn().mockResolvedValue("file text") });
            const processor = createProcessor(api);
            processor._setupReviewTools();

            expect(await processor._fileContentGetter("src/a.js")).toBe("file text");
            expect(api.getContent).toHaveBeenCalledWith(OWNER, REPO, PR_BASE, HEAD, "src/a.js");
            expect(processor._codebaseSearcher).toBeNull();
        });

        test("the commentator posts review comments on the head commit", async () => {
            const api = fakeApi();
            const processor = createProcessor(api);
            processor._setupReviewTools();

            await processor._fileCommentator("needs a fix", "src/a.js", "RIGHT", 4, 6);

            expect(api.createReviewComment).toHaveBeenCalledWith(OWNER, REPO, PR, HEAD, "needs a fix", "src/a.js", "RIGHT", 4, 6);
        });
    });

    describe("with a local checkout", () => {
        let repo;
        let sha;

        beforeAll(() => {
            repo = createRepo("input-processor-tools-");
            repo.writeFile("src/a.js", "const needle = 1;\n");
            sha = repo.commitAll("init");
        });

        afterAll(() => repo.remove());

        test("reads files from the checkout and enables the grep tool", async () => {
            const processor = createProcessor(fakeApi(), { _localContext: new LocalContext(repo.dir), _headCommit: sha, _maxGrepOutputBytes: 1024 });
            processor._setupReviewTools();

            expect(processor._fileContentGetter("src/a.js")).toBe("const needle = 1;\n");
            expect(typeof processor._codebaseSearcher).toBe("function");
            expect(await processor._codebaseSearcher("needle", "src/*.js", true)).toBe("src/a.js:1:const needle = 1;");
        });

        test("passes max_grep_output_bytes to the grep tool", async () => {
            const processor = createProcessor(fakeApi(), { _localContext: new LocalContext(repo.dir), _headCommit: sha, _maxGrepOutputBytes: 5 });
            processor._setupReviewTools();

            expect(await processor._codebaseSearcher("needle", "src/*.js", true)).toContain("[Output truncated: results exceeded the 5 byte limit");
        });
    });
});

describe("getAIAgent", () => {
    const agentFor = (provider) => {
        const processor = createProcessor(fakeApi(), {
            _aiProvider: provider,
            _apiKey: "key",
            _model: "some-model",
        });
        processor._setupReviewTools();
        return processor.getAIAgent();
    };

    test.each([
        ["openai", "OpenAIAgent"],
        ["anthropic", "AnthropicAgent"],
        ["google", "GoogleAgent"],
        ["deepseek", "DeepseekAgent"],
        ["x", "XAgent"],
        ["perplexity", "PerplexityAgent"],
    ])("provider %s creates a %s", (provider, className) => {
        expect(agentFor(provider).constructor.name).toBe(className);
    });

    test("passes the model and tools to the agent; review rules are set later, per batch", () => {
        const agent = agentFor("openai");
        expect(agent).toBeInstanceOf(OpenAIAgent);
        expect(agent.model).toBe("some-model");
        expect(agent.reviewRulesContent).toBeNull();
        expect(agent.fileContentGetter).toEqual(expect.any(Function));
        expect(agent.fileCommentator).toEqual(expect.any(Function));
        expect(agent.codebaseSearcher).toBeNull();
        expect(agentFor("anthropic")).toBeInstanceOf(AnthropicAgent);
    });

    test("an unsupported provider is rejected", () => {
        expect(() => agentFor("nope")).toThrow("Unsupported AI provider: nope");
    });
});

describe("_loadReviewRules", () => {
    const FRONT = (globs, body) => `---\npaths:\n${globs.map(g => `  - "${g}"`).join("\n")}\n---\n${body}\n`;

    test("does nothing when no rules were requested", async () => {
        const api = fakeApi({ listFiles: jest.fn(), getFileContent: jest.fn() });
        const processor = createProcessor(api, { _reviewRulesPatterns: [] });

        await processor._loadReviewRules();

        expect(processor.reviewRules).toEqual([]);
        expect(api.getFileContent).not.toHaveBeenCalled();
    });

    test("through the GitHub API: lists files only for globs and reads at the head commit", async () => {
        const contents = { "REVIEW.md": "always", "docs/go.md": FRONT(["**/*.go"], "go rules") };
        const api = fakeApi({
            listFiles: jest.fn().mockResolvedValue(["docs/go.md", "docs/sub/x.md", "README.md"]),
            getFileContent: jest.fn(async (_o, _r, _b, _h, filePath) => contents[filePath]),
        });
        const processor = createProcessor(api, { _reviewRulesPatterns: ["REVIEW.md", "docs/*.md"] });

        await processor._loadReviewRules();

        expect(api.listFiles).toHaveBeenCalledTimes(1);
        expect(api.listFiles).toHaveBeenCalledWith(OWNER, REPO, HEAD);
        expect(api.getFileContent).toHaveBeenCalledWith(OWNER, REPO, HEAD, HEAD, "docs/go.md");
        expect(processor.reviewRules).toEqual([
            { path: "REVIEW.md", paths: null, body: "always" },
            { path: "docs/go.md", paths: ["**/*.go"], body: "go rules" },
        ]);
    });

    test("with a local checkout: lists and reads files at the head commit", async () => {
        const repo = createRepo("load-rules-");
        try {
            repo.writeFile("REVIEW.md", "always\n");
            repo.writeFile("docs/a.md", FRONT(["src/**"], "a rules"));
            repo.writeFile("docs/b.txt", "not markdown\n");
            const sha = repo.commitAll("init");
            const processor = createProcessor(fakeApi(), {
                _localContext: new LocalContext(repo.dir),
                _headCommit: sha,
                _reviewRulesPatterns: ["REVIEW.md", "docs/*.md"],
            });

            await processor._loadReviewRules();

            expect(processor.reviewRules.map(r => r.path)).toEqual(["REVIEW.md", "docs/a.md"]);
            expect(processor.reviewRules[1]).toMatchObject({ paths: ["src/**"], body: "a rules" });
        } finally {
            repo.remove();
        }
    });

    test("a rules file that cannot be read is skipped with a warning and never becomes rule text", async () => {
        const { FileReadError } = require("../src/file-read-error");
        const api = fakeApi({
            getFileContent: jest.fn(async (_o, _r, _b, _h, filePath) => {
                if (filePath === "bad.md") {
                    throw new FileReadError("binary", "Binary file not shown in review");
                }
                return "good rules";
            }),
        });
        const processor = createProcessor(api, { _reviewRulesPatterns: ["bad.md", "good.md"] });

        await processor._loadReviewRules();

        expect(processor.reviewRules.map(r => r.path)).toEqual(["good.md"]);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("bad.md: Binary file not shown in review"));
    });

    test("a failure to list files is a warning, not an error", async () => {
        const api = fakeApi({ listFiles: jest.fn().mockRejectedValue(new Error("tree failed")), getFileContent: jest.fn() });
        const processor = createProcessor(api, { _reviewRulesPatterns: ["docs/*.md"] });

        await processor._loadReviewRules();

        expect(processor.reviewRules).toEqual([]);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("tree failed"));
    });
});

describe("processInputs", () => {
    test("runs the steps in order and returns the processor", async () => {
        const calls = [];
        const step = name => jest.fn(() => { calls.push(name); });
        const processor = new InputProcessor();
        Object.assign(processor, {
            _readInputs: step("read"),
            _validateInputs: step("validate"),
            _setupGitHubAPI: step("api"),
            _processChangedFiles: step("files"),
            _loadPreviousReviewComments: step("comments"),
            _loadReviewRules: step("rules"),
            _setupReviewTools: step("tools"),
        });

        expect(await processor.processInputs()).toBe(processor);
        expect(calls).toEqual(["read", "validate", "api", "files", "comments", "rules", "tools"]);
    });
});
