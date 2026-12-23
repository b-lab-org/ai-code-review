const { parseDiffFileSection } = require("../src/patch-utils");

const HUNK = "@@ -1,2 +1,3 @@\n one\n two\n+three\n";

describe("parseDiffFileSection", () => {
    test("modified file", () => {
        const diff = `diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n${HUNK}`;
        expect(parseDiffFileSection(diff)).toEqual({
            filename: "a.txt", status: "modified", patch: HUNK, additions: 1, deletions: 0,
        });
    });

    test("added file uses its new path, not /dev/null", () => {
        const diff = "diff --git a/n.txt b/n.txt\nnew file mode 100644\nindex 000..222\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+hi\n";
        expect(parseDiffFileSection(diff)).toMatchObject({ filename: "n.txt", status: "added", additions: 1, deletions: 0 });
    });

    test("removed file uses its old path, not /dev/null", () => {
        const diff = "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\nindex 111..000\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n";
        expect(parseDiffFileSection(diff)).toMatchObject({ filename: "gone.txt", status: "removed", additions: 0, deletions: 1 });
    });

    test("pure rename: new path, status renamed, no patch", () => {
        const diff = "diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n";
        expect(parseDiffFileSection(diff)).toEqual({
            filename: "new.txt", status: "renamed", patch: undefined, additions: 0, deletions: 0,
        });
    });

    test("rename with changes keeps the patch", () => {
        const diff = `diff --git a/old.txt b/new.txt\nsimilarity index 80%\nrename from old.txt\nrename to new.txt\nindex 111..222 100644\n--- a/old.txt\n+++ b/new.txt\n${HUNK}`;
        expect(parseDiffFileSection(diff)).toMatchObject({ filename: "new.txt", status: "renamed", patch: HUNK, additions: 1 });
    });

    test("mode-only change is not a rename", () => {
        const diff = "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n";
        expect(parseDiffFileSection(diff)).toMatchObject({ filename: "run.sh", status: "modified" });
    });

    test("empty input gives null", () => {
        expect(parseDiffFileSection("")).toBeNull();
        expect(parseDiffFileSection(undefined)).toBeNull();
    });
});
