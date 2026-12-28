const InputProcessor = require("../src/input-processor");
const { DEFAULT_MAX_GREP_OUTPUT_BYTES, DEFAULT_MAX_REVIEW_RULES_BYTES } = require("../src/constants");

const REQUIRED_INPUTS = {
    INPUT_REPO: "repo",
    INPUT_OWNER: "owner",
    INPUT_PR_NUMBER: "1",
    INPUT_TOKEN: "token",
    INPUT_AI_PROVIDER: "openai",
    INPUT_OPENAI_API_KEY: "key",
    INPUT_OPENAI_MODEL: "model",
};

const originalEnv = process.env;

function readAndValidate(extraInputs = {}) {
    process.env = { ...originalEnv, ...REQUIRED_INPUTS, ...extraInputs };
    const processor = new InputProcessor();
    processor._readInputs();
    processor._validateInputs();
    return processor;
}

beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
});

describe("max_grep_output_bytes input", () => {
    test("defaults to DEFAULT_MAX_GREP_OUTPUT_BYTES when not set", () => {
        expect(readAndValidate().maxGrepOutputBytes).toBe(DEFAULT_MAX_GREP_OUTPUT_BYTES);
    });

    test("defaults when set to an empty string", () => {
        expect(readAndValidate({ INPUT_MAX_GREP_OUTPUT_BYTES: "" }).maxGrepOutputBytes).toBe(DEFAULT_MAX_GREP_OUTPUT_BYTES);
    });

    test("uses the configured value", () => {
        expect(readAndValidate({ INPUT_MAX_GREP_OUTPUT_BYTES: "2048" }).maxGrepOutputBytes).toBe(2048);
    });

    test.each(["0", "-5", "1.5", "abc", "1e3x"])("rejects %s", (value) => {
        expect(() => readAndValidate({ INPUT_MAX_GREP_OUTPUT_BYTES: value }))
            .toThrow("max_grep_output_bytes must be a positive integer");
    });
});

describe("input sanitizing (through _readInputs)", () => {
    test("ai_bot_username is trimmed, stripped of control characters, and defaults", () => {
        expect(readAndValidate({ INPUT_AI_BOT_USERNAME: "  my-bot\u0007\n " })._aiBotUsername).toBe("my-bot");
        expect(readAndValidate({ INPUT_AI_BOT_USERNAME: "   " })._aiBotUsername).toBe("github-actions[bot]");
        expect(readAndValidate()._aiBotUsername).toBe("github-actions[bot]");
    });

    test.each([
        ["true", true], ["TRUE", true], [" 1 ", true],
        ["false", false], ["0", false], ["", false], ["yes", false],
    ])("fail_action_if_review_failed %j is %s", (value, expected) => {
        expect(readAndValidate({ INPUT_FAIL_ACTION_IF_REVIEW_FAILED: value }).failAction).toBe(expected);
    });

    test("pr_number is a number, clamped to at least 1", () => {
        expect(readAndValidate({ INPUT_PR_NUMBER: "7" }).pullNumber).toBe(7);
        expect(readAndValidate({ INPUT_PR_NUMBER: "-3" }).pullNumber).toBe(1);
    });

    test("pr_number that is not a number is rejected", () => {
        expect(() => readAndValidate({ INPUT_PR_NUMBER: "abc" })).toThrow("Expected a number");
    });

    test.each([
        ["src/", "src/"],
        ["./src/", "src/"],
        ["a/../b", "b"],
        ["../../etc", "etc"],
        ["src/,test/", "src/,test/"],
        ['we<ir>d:na"me?*', "we_ir_d_na_me__"],
        [".", ""],
        ["   ", ""],
    ])("include_paths %j becomes %j", (value, expected) => {
        expect(readAndValidate({ INPUT_INCLUDE_PATHS: value })._includePaths).toBe(expected);
    });
});

describe("input validation", () => {
    test("an unsupported provider is rejected", () => {
        expect(() => readAndValidate({ INPUT_AI_PROVIDER: "nope", INPUT_NOPE_API_KEY: "k", INPUT_NOPE_MODEL: "m" }))
            .toThrow("Unsupported AI provider: nope");
    });

    test("the provider name is case-insensitive", () => {
        expect(readAndValidate({ INPUT_AI_PROVIDER: "OpenAI" })._aiProvider).toBe("openai");
    });

    test("a missing required input is rejected", () => {
        process.env = { ...originalEnv, ...REQUIRED_INPUTS };
        delete process.env.INPUT_OPENAI_API_KEY;
        expect(() => new InputProcessor()._readInputs()).toThrow("Input required and not supplied: openai_api_key");
    });

    test("batch_size defaults to all and accepts a positive integer", () => {
        expect(readAndValidate().batchSize).toBe("all");
        expect(readAndValidate({ INPUT_BATCH_SIZE: "ALL" }).batchSize).toBe("all");
        expect(readAndValidate({ INPUT_BATCH_SIZE: "5" }).batchSize).toBe(5);
    });

    test.each(["0", "-1", "1.5", "abc"])("batch_size %j is rejected", (value) => {
        expect(() => readAndValidate({ INPUT_BATCH_SIZE: value })).toThrow("batch_size must be");
    });
});

describe("_filterChangedFiles", () => {
    const file = (filename, patch = "@@ -1 +1 @@") => ({ filename, patch });
    const files = [
        file("src/app.js"),
        file("src/app.test.js"),
        file("src/styles.css"),
        file("docs/readme.md"),
        file("test/util.py"),
    ];
    const names = result => result.map(f => f.filename);
    const filter = (inc = "", exc = "", incPath = "", excPath = "", input = files) =>
        names(new InputProcessor()._filterChangedFiles(input, inc, exc, incPath, excPath));

    test("no filters keeps every file", () => {
        expect(filter()).toEqual(names(files));
    });

    test("include_extensions keeps only matching extensions", () => {
        expect(filter(".js, .css")).toEqual(["src/app.js", "src/app.test.js", "src/styles.css"]);
    });

    test("exclude_extensions drops matching files, and wins over include", () => {
        expect(filter("", ".md,.py")).toEqual(["src/app.js", "src/app.test.js", "src/styles.css"]);
        expect(filter(".js", ".test.js")).toEqual(["src/app.js"]);
    });

    test("include_paths keeps only files under those paths", () => {
        expect(filter("", "", "src/,docs/")).toEqual(["src/app.js", "src/app.test.js", "src/styles.css", "docs/readme.md"]);
    });

    test("exclude_paths drops files under those paths, and wins over include", () => {
        expect(filter("", "", "", "test/,docs/")).toEqual(["src/app.js", "src/app.test.js", "src/styles.css"]);
        expect(filter("", "", "src/", "src/styles")).toEqual(["src/app.js", "src/app.test.js"]);
    });

    test("filters combine", () => {
        expect(filter(".js", ".test.js", "src/", "")).toEqual(["src/app.js"]);
    });

    test("Windows-style separators are normalized for path checks", () => {
        expect(filter("", "", "src/", "", [file("src\\win.js"), file("lib\\win.js")])).toEqual(["src\\win.js"]);
    });

    test("files with a patch larger than the size limit are skipped", () => {
        const { MAX_FILE_SIZE_BYTES } = require("../src/constants");
        const input = [file("big.js", "x".repeat(MAX_FILE_SIZE_BYTES + 1)), file("ok.js", "x".repeat(MAX_FILE_SIZE_BYTES))];
        jest.spyOn(console, "warn").mockImplementation(() => undefined);
        expect(filter("", "", "", "", input)).toEqual(["ok.js"]);
    });

    test("files without a patch (e.g. binary or renamed) are kept", () => {
        expect(filter("", "", "", "", [{ filename: "image.png" }])).toEqual(["image.png"]);
    });
});

describe("review rules inputs", () => {
    test("review_rules_file is a list of paths and globs", () => {
        const processor = readAndValidate({ INPUT_REVIEW_RULES_FILE: "REVIEW.md\n docs/*.md, docs/{a,b}.md\nREVIEW.md" });
        expect(processor._reviewRulesPatterns).toEqual(["REVIEW.md", "docs/*.md", "docs/{a,b}.md"]);
    });

    test("review_rules_file defaults to no rules", () => {
        expect(readAndValidate()._reviewRulesPatterns).toEqual([]);
    });

    test("max_review_rules_bytes defaults, accepts a positive integer, and rejects anything else", () => {
        expect(readAndValidate().maxReviewRulesBytes).toBe(DEFAULT_MAX_REVIEW_RULES_BYTES);
        expect(readAndValidate({ INPUT_MAX_REVIEW_RULES_BYTES: "5000" }).maxReviewRulesBytes).toBe(5000);
        for (const value of ["0", "-1", "1.5", "abc"]) {
            expect(() => readAndValidate({ INPUT_MAX_REVIEW_RULES_BYTES: value })).toThrow("max_review_rules_bytes must be a positive integer");
        }
    });
});
