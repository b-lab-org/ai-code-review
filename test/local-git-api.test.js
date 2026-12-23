const fs = require("fs");
const path = require("path");

const { LocalContext } = require("../src/checkout-dir-utils");
const { createRepo } = require("./helpers/git-repo");

const WORKING_TREE = "WORKING_TREE";
const RENAMEABLE = Array.from({ length: 20 }, (_, i) => `content line ${i}`).join("\n") + "\n";

let repo;
const sha = {};
const originalEnv = process.env;
let logSpy;

/** Creates the API the way full local mode does: from AI_REVIEW_LOCAL_* environment variables. */
function createApi({ baseRef = "main", headRef = "HEAD" } = {}) {
    process.env = {
        ...originalEnv,
        AI_REVIEW_LOCAL: "true",
        AI_REVIEW_LOCAL_BASE_REF: baseRef,
        AI_REVIEW_LOCAL_HEAD_REF: headRef,
    };
    return new LocalContext(repo.dir).createGitHubAPI();
}

const byName = files => Object.fromEntries(files.map(f => [f.filename, f]));

beforeAll(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    // History:  A (main) ── B ── C (feature, checked out)
    //             └── D (main, after the branch point)
    repo = createRepo("local-git-api-test-");
    repo.git("symbolic-ref", "HEAD", "refs/heads/main");
    repo.writeFile("a.txt", "one\ntwo\n");
    repo.writeFile("keep.txt", "keep\n");
    repo.writeFile("remove-me.txt", "bye\n");
    repo.writeFile("old-name.txt", RENAMEABLE);
    sha.A = repo.commitAll("A");

    repo.git("checkout", "-q", "-b", "feature");
    repo.writeFile("a.txt", "one\ntwo\nthree\n");
    repo.writeFile("new.txt", "brand new\n");
    fs.rmSync(path.join(repo.dir, "remove-me.txt"));
    sha.B = repo.commitAll("B");

    repo.git("mv", "old-name.txt", "renamed.txt");
    sha.C = repo.commitAll("C");

    repo.git("checkout", "-q", "main");
    repo.writeFile("main-only.txt", "main moved on\n");
    sha.D = repo.commitAll("D");
    repo.git("checkout", "-q", "feature");
});

afterEach(() => {
    process.env = originalEnv;
    logSpy.mockClear();
});

afterAll(() => {
    jest.restoreAllMocks();
    repo.remove();
});

describe("LocalGitAPI.getPullRequest", () => {
    test("head is HEAD and base is the merge-base with the base ref, not the base ref tip", async () => {
        const pr = await createApi().getPullRequest("o", "r", 1);
        expect(pr.head.sha).toBe(sha.C);
        expect(pr.base.sha).toBe(sha.A);
        expect(pr.base.sha).not.toBe(sha.D);
    });

    test("working tree mode reports WORKING_TREE as head", async () => {
        const pr = await createApi({ headRef: "working_tree" }).getPullRequest("o", "r", 1);
        expect(pr.head.sha).toBe(WORKING_TREE);
        expect(pr.base.sha).toBe(sha.A);
    });

    test("falls back to origin/<ref> when the base ref only exists on the remote", async () => {
        repo.git("update-ref", "refs/remotes/origin/develop", sha.A);
        const pr = await createApi({ baseRef: "develop" }).getPullRequest("o", "r", 1);
        expect(pr.base.sha).toBe(sha.A);
    });

    test("rejects when the base ref exists neither locally nor on the remote", async () => {
        await expect(createApi({ baseRef: "nope" }).getPullRequest("o", "r", 1)).rejects.toThrow();
    });
});

describe("LocalGitAPI.getFilesBetweenCommits", () => {
    test("returns GitHub-style file objects for added, modified and renamed files", async () => {
        const files = byName(await createApi().getFilesBetweenCommits("o", "r", sha.A, sha.C));

        expect(files["a.txt"]).toMatchObject({ status: "modified", additions: 1, deletions: 0 });
        expect(files["a.txt"].patch).toMatch(/^@@ /);
        expect(files["a.txt"].patch).toContain("+three");
        expect(files["new.txt"]).toMatchObject({ status: "added", additions: 1, deletions: 0 });
        expect(files["renamed.txt"]).toMatchObject({ additions: 0, deletions: 0 });
        expect(files["renamed.txt"].patch).toBeUndefined();
    });

    test("a renamed file has the status renamed", async () => {
        const files = byName(await createApi().getFilesBetweenCommits("o", "r", sha.B, sha.C));
        expect(files["renamed.txt"].status).toBe("renamed");
    });

    test("only includes the changes between the two commits", async () => {
        const incremental = await createApi().getFilesBetweenCommits("o", "r", sha.B, sha.C);
        expect(incremental.map(f => f.filename)).toEqual(["renamed.txt"]);
    });

    test("identical commits give no files", async () => {
        expect(await createApi().getFilesBetweenCommits("o", "r", sha.C, sha.C)).toEqual([]);
    });

    test("working tree mode diffs the base against uncommitted changes, ignoring the head argument", async () => {
        repo.writeFile("keep.txt", "keep\nedited\n");
        repo.writeFile("untracked.txt", "not tracked\n");
        try {
            const files = byName(await createApi({ headRef: WORKING_TREE }).getFilesBetweenCommits("o", "r", sha.C, "ignored"));
            expect(Object.keys(files)).toEqual(["keep.txt"]);
            expect(files["keep.txt"].patch).toContain("+edited");
        } finally {
            repo.writeFile("keep.txt", "keep\n");
            fs.rmSync(path.join(repo.dir, "untracked.txt"));
        }
    });

    test("an unknown commit rejects", async () => {
        await expect(createApi().getFilesBetweenCommits("o", "r", "deadbeef", sha.C)).rejects.toThrow();
    });
});

describe("LocalGitAPI.compareCommits", () => {
    test("wraps the changed files like the GitHub compare response", async () => {
        const result = await createApi().compareCommits("o", "r", sha.B, sha.C);
        expect(Object.keys(result)).toEqual(["files"]);
        expect(result.files.map(f => f.filename)).toEqual(["renamed.txt"]);
    });
});

describe("LocalGitAPI.getContent", () => {
    test("reads a file at a commit", () => {
        expect(createApi().getContent("o", "r", sha.A, sha.A, "a.txt")).toBe("one\ntwo\n");
        expect(createApi().getContent("o", "r", sha.A, sha.C, "a.txt")).toBe("one\ntwo\nthree\n");
    });

    test("reads the working tree for WORKING_TREE", () => {
        repo.writeFile("keep.txt", "dirty\n");
        try {
            expect(createApi().getContent("o", "r", sha.A, WORKING_TREE, "keep.txt")).toBe("dirty\n");
            expect(createApi().getContent("o", "r", sha.A, sha.C, "keep.txt")).toBe("keep\n");
        } finally {
            repo.writeFile("keep.txt", "keep\n");
        }
    });

    test("a file missing at that commit gives an error message", () => {
        expect(createApi().getContent("o", "r", sha.A, sha.A, "new.txt")).toMatch(/^\[Error reading file:/);
    });
});

describe("LocalGitAPI.listPRCommits", () => {
    test("lists the commits since the merge-base, newest first", async () => {
        expect(await createApi().listPRCommits("o", "r", 1)).toEqual([{ sha: sha.C }, { sha: sha.B }]);
    });

    test("is empty when the head is the merge-base", async () => {
        repo.git("checkout", "-q", "main");
        try {
            // main compared with itself: merge-base is HEAD, nothing to list
            expect(await createApi({ baseRef: "main" }).listPRCommits("o", "r", 1)).toEqual([]);
        } finally {
            repo.git("checkout", "-q", "feature");
        }
    });
});

describe("LocalGitAPI comment methods", () => {
    test("there are no existing comments locally", () => {
        const api = createApi();
        expect(api.listPRComments("o", "r", 1)).toEqual([]);
        expect(api.listPRReviewComments("o", "r", 1)).toEqual([]);
    });

    test("createPRComment prints the body instead of posting it", () => {
        createApi().createPRComment("o", "r", 1, "summary text");
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[LOCAL] PR Comment:\nsummary text"));
    });

    test("createReviewComment prints a single line or a line range", () => {
        const api = createApi();
        api.createReviewComment("o", "r", 1, "c", "single", "a.txt", "RIGHT", 5, 5);
        api.createReviewComment("o", "r", 1, "c", "range", "a.txt", "LEFT", 5, 7);
        const output = logSpy.mock.calls.map(call => call[0]).join("\n");
        expect(output).toContain("Review Comment on a.txt (RIGHT, line 5):\nsingle");
        expect(output).toContain("Review Comment on a.txt (LEFT, lines 5-7):\nrange");
    });
});

describe("LocalContext.createGitHubAPI", () => {
    test("uses main as the default base ref and HEAD as the default head ref", async () => {
        process.env = { ...originalEnv, AI_REVIEW_LOCAL: "true" };
        delete process.env.AI_REVIEW_LOCAL_BASE_REF;
        delete process.env.AI_REVIEW_LOCAL_HEAD_REF;
        const pr = await new LocalContext(repo.dir).createGitHubAPI().getPullRequest("o", "r", 1);
        expect(pr.base.sha).toBe(sha.A);
        expect(pr.head.sha).toBe(sha.C);
    });
});
