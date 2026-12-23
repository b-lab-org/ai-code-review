const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

/** Creates a throwaway git repository in the OS temp directory. */
function createRepo(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

    function git(...args) {
        return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
            cwd: dir,
            encoding: "utf-8",
        }).trim();
    }

    function writeFile(name, content) {
        const fullPath = path.join(dir, name);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
    }

    /** Stages everything, commits, and returns the new commit sha. */
    function commitAll(message = "commit") {
        git("add", "-A");
        git("commit", "-q", "-m", message);
        return git("rev-parse", "HEAD");
    }

    function remove() {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    git("init", "-q");
    return { dir, git, writeFile, commitAll, remove };
}

module.exports = { createRepo };
