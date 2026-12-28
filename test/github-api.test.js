const mockGetTree = jest.fn();
const mockGetContent = jest.fn();
const mockCompareCommits = jest.fn();

jest.mock("@actions/github", () => ({
    getOctokit: jest.fn(() => ({
        rest: {
            git: { getTree: mockGetTree },
            repos: { getContent: mockGetContent, compareCommits: mockCompareCommits },
        },
    })),
}));

const GitHubAPI = require("../src/github-api");
const { FileReadError } = require("../src/file-read-error");
const { MAX_FILE_SIZE_BYTES } = require("../src/constants");

beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockGetTree.mockReset();
    mockGetContent.mockReset();
    mockCompareCommits.mockReset();
    mockCompareCommits.mockResolvedValue({ data: { files: [] } });
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

describe("GitHubAPI.listFiles", () => {
    test("requests the recursive tree of the ref and returns only file paths", async () => {
        mockGetTree.mockResolvedValue({
            data: {
                truncated: false,
                tree: [
                    { path: "docs", type: "tree" },
                    { path: "docs/a.md", type: "blob" },
                    { path: "vendor/lib", type: "commit" },
                    { path: "README.md", type: "blob" },
                ],
            },
        });

        const files = await new GitHubAPI("token").listFiles("acme", "widgets", "abc123");

        expect(mockGetTree).toHaveBeenCalledWith({ owner: "acme", repo: "widgets", tree_sha: "abc123", recursive: "true" });
        expect(files).toEqual(["docs/a.md", "README.md"]);
        expect(console.warn).not.toHaveBeenCalled();
    });

    test("warns when GitHub truncated the tree", async () => {
        mockGetTree.mockResolvedValue({ data: { truncated: true, tree: [{ path: "a.md", type: "blob" }] } });

        expect(await new GitHubAPI("token").listFiles("o", "r", "sha")).toEqual(["a.md"]);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("truncated"));
    });
});

const base64 = text => Buffer.from(text).toString("base64");
const textFile = (content, extra = {}) => ({ data: { type: "file", size: content.length, content: base64(content), encoding: "base64", ...extra } });
const getFileContent = (path = "a.md") => new GitHubAPI("token").getFileContent("o", "r", "base", "head", path);
const getContent = (path = "a.md") => new GitHubAPI("token").getContent("o", "r", "base", "head", path);

describe("GitHubAPI.getFileContent", () => {
    test("returns the decoded text and asks GitHub for the file at the head ref", async () => {
        mockGetContent.mockResolvedValue(textFile("héllo\n"));
        expect(await getFileContent("docs/a.md")).toBe("héllo\n");
        expect(mockGetContent).toHaveBeenCalledWith({ owner: "o", repo: "r", path: "docs/a.md", ref: "head" });
    });

    test.each([
        ["a directory", { data: [{ name: "a.md", type: "file" }, { name: "sub", type: "dir" }] }, "directory", "Directory content: a.md, sub/"],
        ["a symlink", { data: { type: "symlink" } }, "not-file", "symlink not shown"],
        ["a file over the size limit", textFile("x", { size: MAX_FILE_SIZE_BYTES + 1 }), "too-large", /^File too large \(\d+KB\) - skipped for review$/],
        ["a file without content", { data: { type: "file", size: 5, encoding: "none" } }, "binary", "Binary file not shown in review"],
        ["truncated content", textFile("x", { truncated: true }), "binary", "Binary file not shown in review"],
    ])("%s throws a FileReadError with reason %s", async (_name, response, reason, message) => {
        mockGetContent.mockResolvedValue(response);
        const error = await getFileContent().catch(e => e);
        expect(error).toBeInstanceOf(FileReadError);
        expect(error.reason).toBe(reason);
        expect(error.message).toEqual(typeof message === "string" ? message : expect.stringMatching(message));
    });

    test("a file in the diff without a patch is binary, even when GitHub returned content", async () => {
        mockGetContent.mockResolvedValue(textFile("data"));
        mockCompareCommits.mockResolvedValue({ data: { files: [{ filename: "a.md" }] } });
        await expect(getFileContent()).rejects.toMatchObject({ reason: "binary" });
    });

    test("a file in the diff with a patch is text", async () => {
        mockGetContent.mockResolvedValue(textFile("data"));
        mockCompareCommits.mockResolvedValue({ data: { files: [{ filename: "a.md", patch: "@@" }] } });
        expect(await getFileContent()).toBe("data");
    });

    test("compares base and head to decide text or binary when they differ", async () => {
        mockGetContent.mockResolvedValue(textFile("data"));
        await getFileContent();
        expect(mockCompareCommits).toHaveBeenCalledWith({ owner: "o", repo: "r", base: "base", head: "head" });
    });

    test("does not compare a commit with itself, and decides from the file metadata", async () => {
        mockGetContent.mockResolvedValue(textFile("data"));
        const text = await new GitHubAPI("token").getFileContent("o", "r", "head", "head", "a.md");
        expect(text).toBe("data");
        expect(mockCompareCommits).not.toHaveBeenCalled();

        mockGetContent.mockResolvedValue({ data: { type: "file", size: 5, encoding: "none" } });
        await expect(new GitHubAPI("token").getFileContent("o", "r", "head", "head", "a.bin")).rejects.toMatchObject({ reason: "binary" });
    });

    test("a failing diff lookup is not fatal", async () => {
        mockGetContent.mockResolvedValue(textFile("data"));
        mockCompareCommits.mockRejectedValue(new Error("compare failed"));
        expect(await getFileContent()).toBe("data");
    });

    test("an API failure becomes a FileReadError with reason error", async () => {
        mockGetContent.mockRejectedValue(new Error("Not Found"));
        await expect(getFileContent()).rejects.toMatchObject({
            name: "FileReadError", reason: "error", message: "Error retrieving file content: Not Found",
        });
    });
});

describe("GitHubAPI.getContent", () => {
    test("returns the text like getFileContent", async () => {
        mockGetContent.mockResolvedValue(textFile("text"));
        expect(await getContent()).toBe("text");
    });

    test.each([
        ["a directory", { data: [{ name: "a.md", type: "file" }] }, "[Directory content: a.md]"],
        ["a symlink", { data: { type: "symlink" } }, "[symlink not shown]"],
        ["a file without content", { data: { type: "file", size: 5, encoding: "none" } }, "[Binary file not shown in review]"],
    ])("%s becomes a placeholder for the AI model", async (_name, response, placeholder) => {
        mockGetContent.mockResolvedValue(response);
        expect(await getContent()).toBe(placeholder);
    });

    test("an API failure becomes a placeholder instead of throwing", async () => {
        mockGetContent.mockRejectedValue(new Error("Not Found"));
        expect(await getContent()).toBe("[Error retrieving file content: Not Found]");
    });
});
