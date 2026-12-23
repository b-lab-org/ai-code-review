const fs = require("fs");
const path = require("path");

const { LocalContext } = require("../src/checkout-dir-utils");
const { MAX_FILE_SIZE_BYTES } = require("../src/constants");
const { createRepo } = require("./helpers/git-repo");

const WORKING_TREE = "WORKING_TREE";

let repo;
let headSha;
let siblingDir;

beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    repo = createRepo("local-context-test-");
    repo.writeFile("src/app.js", "line one\nline two\n");
    repo.writeFile("src/nested/deep.js", "deep\n");
    repo.writeFile("binary.bin", Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    repo.writeFile("big.txt", "a".repeat(MAX_FILE_SIZE_BYTES + 10));
    headSha = repo.commitAll("init");

    // A sibling directory whose name starts with the checkout directory name
    siblingDir = `${repo.dir}-evil`;
    fs.mkdirSync(siblingDir);
    fs.writeFileSync(path.join(siblingDir, "secret.txt"), "secret");
});

afterAll(() => {
    jest.restoreAllMocks();
    repo.remove();
    fs.rmSync(siblingDir, { recursive: true, force: true });
});

describe("LocalContext construction", () => {
    const originalEnv = process.env;

    afterEach(() => {
        process.env = originalEnv;
    });

    test("without a checkout directory there is no local access", () => {
        const ctx = new LocalContext("");
        expect(ctx.hasLocalAccess).toBe(false);
        expect(ctx.isFullLocalMode).toBe(false);
        expect(ctx.checkoutDir).toBeUndefined();
    });

    test("with a directory: local access, resolved path, not full local mode", () => {
        const ctx = new LocalContext(repo.dir);
        expect(ctx.hasLocalAccess).toBe(true);
        expect(ctx.isFullLocalMode).toBe(false);
        expect(ctx.checkoutDir).toBe(path.resolve(repo.dir));
    });

    test("AI_REVIEW_LOCAL=true with a directory enables full local mode", () => {
        process.env = { ...originalEnv, AI_REVIEW_LOCAL: "true" };
        expect(new LocalContext(repo.dir).isFullLocalMode).toBe(true);
    });

    test("AI_REVIEW_LOCAL=true without a directory does not", () => {
        process.env = { ...originalEnv, AI_REVIEW_LOCAL: "true" };
        expect(new LocalContext("").isFullLocalMode).toBe(false);
    });

    test("a missing directory is rejected", () => {
        expect(() => new LocalContext(path.join(repo.dir, "does-not-exist"))).toThrow("does not exist or is not a directory");
    });

    test("a file instead of a directory is rejected", () => {
        expect(() => new LocalContext(path.join(repo.dir, "src/app.js"))).toThrow("does not exist or is not a directory");
    });
});

describe.each([
    ["git ref", () => headSha],
    ["working tree", () => WORKING_TREE],
])("LocalContext.readFile from the %s", (_name, getRef) => {
    let ctx;
    beforeAll(() => {
        ctx = new LocalContext(repo.dir);
    });

    test("returns the file content", () => {
        expect(ctx.readFile("src/app.js", getRef())).toBe("line one\nline two\n");
        expect(ctx.readFile("src/nested/deep.js", getRef())).toBe("deep\n");
    });

    test("a missing file gives an error message instead of throwing", () => {
        expect(ctx.readFile("src/missing.js", getRef())).toMatch(/^\[Error reading file:/);
    });

    test("a binary file is not shown", () => {
        expect(ctx.readFile("binary.bin", getRef())).toBe("[Binary file not shown in review]");
    });

    test("a file over the size limit is skipped", () => {
        expect(ctx.readFile("big.txt", getRef())).toMatch(/^\[File too large \(\d+KB\) - skipped for review\]$/);
    });
});

describe("LocalContext.readFile: working tree only", () => {
    let ctx;
    beforeAll(() => {
        ctx = new LocalContext(repo.dir);
    });

    test("a directory lists its entries", () => {
        expect(ctx.readFile("src", WORKING_TREE)).toBe("[Directory content: app.js, nested]");
    });

    test.each([
        "../outside.txt",
        "src/../../outside.txt",
        "/etc/passwd",
    ])("path traversal is denied: %s", (filePath) => {
        expect(ctx.readFile(filePath, WORKING_TREE)).toMatch(/^\[Access denied: path ".*" is outside checkout directory\]$/);
    });

    test("a sibling directory sharing the name prefix is denied", () => {
        const sibling = `../${path.basename(siblingDir)}/secret.txt`;
        expect(ctx.readFile(sibling, WORKING_TREE)).toMatch(/^\[Access denied/);
    });

    test("uncommitted changes are visible, unlike at a git ref", () => {
        const original = fs.readFileSync(path.join(repo.dir, "src/app.js"), "utf-8");
        repo.writeFile("src/app.js", "changed\n");
        try {
            expect(ctx.readFile("src/app.js", WORKING_TREE)).toBe("changed\n");
            expect(ctx.readFile("src/app.js", headSha)).toBe(original);
        } finally {
            repo.writeFile("src/app.js", original);
        }
    });
});

describe("LocalContext.createFileGetter", () => {
    test("returns a function that reads files at the given ref", () => {
        const getFile = new LocalContext(repo.dir).createFileGetter(headSha);
        expect(getFile("src/app.js")).toBe("line one\nline two\n");
    });

    test("reads the working tree for WORKING_TREE", () => {
        const getFile = new LocalContext(repo.dir).createFileGetter(WORKING_TREE);
        expect(getFile("src/nested/deep.js")).toBe("deep\n");
    });
});
