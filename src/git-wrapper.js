const path = require("path");
const { execFileSync } = require("child_process");
const spawn = require("nano-spawn").default;

const { GIT_TIMEOUT_MS, MAX_GREP_MATCHES_PER_FILE, GREP_EXCLUDE_PATHS } = require("./constants");
const { FileReadError } = require("./file-read-error");
const { safePath } = require("./path-utils");

/** Git tree entry mode of a symbolic link. */
const SYMLINK_MODE = "120000";

/** How many symbolic links in a row are followed before giving up (protects against loops). */
const MAX_SYMLINK_HOPS = 5;

/**
 * Thin wrapper around the git CLI, bound to one working directory.
 * Each method is one git operation; callers never build git argument lists themselves.
 * Synchronous methods are suffixed with `Sync`.
 */
class GitWrapper {
    constructor(cwd) {
        this.cwd = cwd;
    }

    /* ----------------------------- low-level runners ----------------------------- */

    _runSync(args, options = {}) {
        return execFileSync("git", args, { cwd: this.cwd, encoding: "utf-8", ...options });
    }

    async _runAsync(args, options = {}) {
        const result = await spawn("git", args, { cwd: this.cwd, timeout: GIT_TIMEOUT_MS, ...options });
        return result.stdout;
    }

    /* --------------------------------- refs --------------------------------- */

    /** Resolves a ref to its commit SHA. */
    async revParse(ref) {
        return (await this._runAsync(["rev-parse", ref])).trim();
    }

    /** Throws when the ref does not exist. */
    async verifyRef(ref) {
        await this._runAsync(["rev-parse", "--verify", ref]);
    }

    /** SHA of the best common ancestor of two refs. */
    async mergeBase(refA, refB) {
        return (await this._runAsync(["merge-base", refA, refB])).trim();
    }

    /** SHAs of the commits in a revision range such as "base..HEAD". */
    async listCommits(range) {
        const log = await this._runAsync(["log", "--format=%H", range]);
        return log.trim().split("\n").filter(Boolean);
    }

    /* --------------------------------- files --------------------------------- */

    /**
     * Mode and type of the tree entry at a path in a commit (e.g. { mode: "120000", type: "blob" }),
     * or { mode: "", type: undefined } when the path does not exist.
     */
    _treeEntrySync(ref, filePath) {
        // `git ls-tree` prints "<mode> <type> <hash>\t<path>"; an empty output means the path does not exist.
        const [mode, type] = this._runSync(["ls-tree", ref, "--", filePath]).split("\t")[0].split(" ");
        return { mode, type };
    }

    /**
     * Follows symbolic links in a commit and returns the path of the file they lead to (filePath itself when it is not a link).
     * `git show` of a link returns only the link text, so the link has to be resolved to read the real file.
     * Like the GitHub contents API, a link that does not lead to a file inside the repository is not shown.
     * Throws a FileReadError("not-file") for such links.
     */
    resolveSymlinksSync(ref, filePath) {
        for (let hops = 0; ; hops++) {
            const { mode, type } = this._treeEntrySync(ref, filePath);
            if (mode !== SYMLINK_MODE) {
                if (hops > 0 && type !== "blob") {
                    throw new FileReadError("not-file", "symlink not shown");
                }
                return filePath;
            }

            const linkText = this.showSync(ref, filePath).trim();
            // The link text is relative to the folder of the link; an absolute one replaces the whole path.
            const target = safePath(this.cwd, path.resolve(this.cwd, path.dirname(filePath), linkText));
            if (target === null || hops === MAX_SYMLINK_HOPS) {
                throw new FileReadError("not-file", "symlink not shown");
            }
            filePath = path.relative(this.cwd, target).split(path.sep).join("/");
        }
    }

    /** Content of a file at a ref, as text. */
    showSync(ref, filePath) {
        return this._runSync(["show", `${ref}:${filePath}`]);
    }

    /** Content of a file at a ref, as a Buffer. Throws when the content exceeds maxBytes. */
    showBufferSync(ref, filePath, maxBytes) {
        return this._runSync(["show", `${ref}:${filePath}`], {
            encoding: "buffer",
            maxBuffer: maxBytes,
            stdio: ["ignore", "pipe", "pipe"],
        });
    }

    /** Files of the repository at a ref; tracked and untracked (not ignored) files when ref is undefined. */
    async listFiles(ref) {
        const args = ref
            ? ["ls-tree", "-r", "--name-only", "-z", ref]
            : ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
        const output = await this._runAsync(args);
        return output.split("\0").filter(Boolean);
    }

    /* --------------------------------- diff --------------------------------- */

    /** Starts `git diff` and returns the subprocess; iterate it to read the output line by line. */
    diffStream(refs) {
        return spawn("git", ["diff", "--no-ext-diff", "--no-color", ...refs], { cwd: this.cwd });
    }

    /* --------------------------------- grep --------------------------------- */

    /**
     * Runs `git grep` (extended regex), reading at most ~maxBytes of stdout. Output is streamed
     * line by line (never fully buffered); once the limit is exceeded the process is aborted,
     * so oversized output is not generated or read. Searches the working tree when ref is undefined.
     * Resolves with { stdout, truncated }.
     * Rejects with the nano-spawn error (carrying `exitCode`; 1 means no matches) on a real git failure.
     */
    async grep(pattern, { ref, fileGlob, caseSensitive = false, maxBytes }) {
        const args = [
            "grep", // git subcommand
            "-n", // show line numbers in output
            "-E", // extended regex (supports \s, +, |, () without escaping)
            "--max-count", String(MAX_GREP_MATCHES_PER_FILE), // stop after N matches per file
        ];

        if (!caseSensitive) {
            args.push("-i"); // case-insensitive matching
        }

        args.push("--"); // end of flags, prevents pattern being interpreted as a flag
        args.push(pattern); // search pattern

        if (ref) {
            args.push(ref); // search at specific commit
        }

        args.push("--"); // separates pattern from pathspecs
        if (fileGlob) {
            args.push(fileGlob); // file glob filter (e.g. "*.js")
        }
        for (const p of GREP_EXCLUDE_PATHS) {
            args.push(`:(exclude)${p}`); // exclude paths defined in constants
        }

        const controller = new globalThis.AbortController();
        const subprocess = spawn("git", args, {
            cwd: this.cwd,
            timeout: GIT_TIMEOUT_MS,
            signal: controller.signal,
        });

        const lines = [];
        let size = 0;
        let truncated = false;
        try {
            for await (const line of subprocess.stdout) {
                lines.push(line);
                size += Buffer.byteLength(line, "utf-8") + 1;
                if (size > maxBytes) {
                    truncated = true;
                    controller.abort();
                    break;
                }
            }
            await subprocess;
        } catch (error) {
            if (!truncated) {
                throw error;
            }
        }
        return { stdout: lines.join("\n"), truncated };
    }
}

module.exports = { GitWrapper };
