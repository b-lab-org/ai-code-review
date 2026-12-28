const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const spawn = require("nano-spawn").default;

const core = require("./core-wrapper");
const {
    MAX_FILE_SIZE_BYTES,
    MAX_GREP_MATCHES_PER_FILE,
    DEFAULT_MAX_GREP_OUTPUT_BYTES,
    GIT_TIMEOUT_MS,
    GREP_EXCLUDE_PATHS
} = require("./constants");
const { parseDiffFileSection } = require("./patch-utils");
const { FileReadError } = require("./file-read-error");

/* -------------------------------------------------------------------------- */
/*                             Path safety                                     */
/* -------------------------------------------------------------------------- */

/**
 * Resolves a file path against the checkout directory and ensures it does not
 * escape outside of it (path traversal guard).
 * Returns the resolved absolute path, or null if the path is outside.
 */
function safePath(checkoutDir, filePath) {
    const resolved = path.resolve(checkoutDir, filePath);
    if (resolved !== checkoutDir && !resolved.startsWith(checkoutDir + path.sep)) {
        return null;
    }
    return resolved;
}

/* -------------------------------------------------------------------------- */
/*                             Helpers                                         */
/* -------------------------------------------------------------------------- */

/** Returns undefined for WORKING_TREE (triggers filesystem read), or the ref as-is */
function _effectiveRef(headCommit) {
    return headCommit === "WORKING_TREE" ? undefined : headCommit;
}

/** Runs a git command and returns stdout */
async function _execGit(cwd, args, options = {}) {
    const result = await spawn("git", args, {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        ...options,
    });
    return result.stdout;
}

/**
 * Runs a git command, reading at most ~maxBytes of stdout. Output is streamed line
 * by line (never fully buffered); once the limit is exceeded the process is aborted,
 * so oversized output is not generated or read. Resolves with { stdout, truncated }.
 * Rejects with the nano-spawn error (carrying `exitCode`) on a real git failure.
 */
async function _execGitCapped(cwd, args, maxBytes) {
    const controller = new globalThis.AbortController();
    const subprocess = spawn("git", args, {
        cwd,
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

/**
 * Validates that the given directory path exists and is a directory.
 * Returns the resolved absolute path.
 */
function validateCheckoutDir(dirPath) {
    const resolved = path.resolve(dirPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        throw new Error(`checkout_dir "${dirPath}" does not exist or is not a directory.`);
    }
    return resolved;
}

/* -------------------------------------------------------------------------- */
/*                         File reading (ref-aware)                            */
/* -------------------------------------------------------------------------- */

/**
 * Reads a single file from the checkout directory.
 * When ref is provided, reads from git at that commit via `git show`.
 * When ref is not provided, reads from the filesystem (working tree).
 * Returns the content as a UTF-8 string. Throws a FileReadError when the file cannot be returned as text
 * (missing, too large, binary, a directory, or outside the checkout directory).
 * Like the GitHub contents API, a symbolic link to a file in the repository returns that file's content.
 */
function readLocalFileOrThrow(checkoutDir, filePath, ref) {
    try {
        return ref ? _readFileFromGit(checkoutDir, filePath, ref) : _readFileFromDisk(checkoutDir, filePath);
    } catch (error) {
        if (error instanceof FileReadError) {
            throw error;
        }
        throw new FileReadError("error", `Error reading file: ${error.message}`);
    }
}

/**
 * Same as readLocalFileOrThrow, but returns a placeholder text for the AI model
 * (e.g. "[Binary file not shown in review]") instead of throwing.
 */
function readLocalFile(checkoutDir, filePath, ref) {
    try {
        return readLocalFileOrThrow(checkoutDir, filePath, ref);
    } catch (error) {
        return error.placeholder;
    }
}

/** How many symbolic links in a row are followed before giving up (protects against loops). */
const MAX_SYMLINK_HOPS = 5;

/**
 * Follows symbolic links in a commit and returns the path of the file they lead to (filePath itself when it is not a link).
 * `git show` of a link returns only the link text, so the link has to be resolved to read the real file.
 * Like the GitHub contents API, a link that does not lead to a file inside the repository is not shown.
 */
function _resolveSymlinksInGit(checkoutDir, filePath, ref) {
    const git = args => execFileSync("git", args, { cwd: checkoutDir, encoding: "utf-8" });

    for (let hops = 0; ; hops++) {
        // `git ls-tree` prints "<mode> <type> <hash>\t<path>"; an empty output means the path does not exist.
        const [mode, type] = git(["ls-tree", ref, "--", filePath]).split("\t")[0].split(" ");
        if (mode !== "120000") {
            if (hops > 0 && type !== "blob") {
                throw new FileReadError("not-file", "symlink not shown");
            }
            return filePath;
        }

        const linkText = git(["show", `${ref}:${filePath}`]).trim();
        // The link text is relative to the folder of the link; an absolute one replaces the whole path.
        const target = safePath(checkoutDir, path.resolve(checkoutDir, path.dirname(filePath), linkText));
        if (target === null || hops === MAX_SYMLINK_HOPS) {
            throw new FileReadError("not-file", "symlink not shown");
        }
        filePath = path.relative(checkoutDir, target).split(path.sep).join("/");
    }
}

function _readFileFromGit(checkoutDir, filePath, ref) {
    filePath = _resolveSymlinksInGit(checkoutDir, filePath, ref);

    const buf = execFileSync("git", ["show", `${ref}:${filePath}`], {
        cwd: checkoutDir,
        maxBuffer: MAX_FILE_SIZE_BYTES + 1024,
        stdio: ["ignore", "pipe", "pipe"],
    });

    if (buf.length > MAX_FILE_SIZE_BYTES) {
        throw new FileReadError("too-large", `File too large (${Math.round(buf.length / 1024)}KB) - skipped for review`);
    }

    // Binary detection: check for null bytes in first 8KB
    const sample = buf.slice(0, Math.min(8192, buf.length));
    if (sample.includes(0)) {
        throw new FileReadError("binary", "Binary file not shown in review");
    }

    return buf.toString("utf-8");
}

function _readFileFromDisk(checkoutDir, filePath) {
    const fullPath = safePath(checkoutDir, filePath);
    if (!fullPath) {
        throw new FileReadError("denied", `Access denied: path "${filePath}" is outside checkout directory`);
    }

    const stat = fs.statSync(fullPath);

    if (stat.isDirectory()) {
        const entries = fs.readdirSync(fullPath);
        throw new FileReadError("directory", `Directory content: ${entries.join(", ")}`);
    }

    if (stat.size > MAX_FILE_SIZE_BYTES) {
        throw new FileReadError("too-large", `File too large (${Math.round(stat.size / 1024)}KB) - skipped for review`);
    }

    // Binary detection: check for null bytes in first 8KB
    const sample = Buffer.alloc(Math.min(8192, stat.size));
    const fd = fs.openSync(fullPath, "r");
    try {
        fs.readSync(fd, sample, 0, sample.length, 0);
    } finally {
        fs.closeSync(fd);
    }
    if (sample.includes(0)) {
        throw new FileReadError("binary", "Binary file not shown in review");
    }

    return fs.readFileSync(fullPath, "utf-8");
}

/* -------------------------------------------------------------------------- */
/*                         Codebase grep (ref-aware)                           */
/* -------------------------------------------------------------------------- */

/**
 * Cuts grep output to at most maxBytes (UTF-8) at a line boundary and appends a
 * note so the model knows to narrow its search. `wasTruncated` marks output that
 * was already cut short while reading.
 */
function truncateGrepOutput(output, maxBytes, wasTruncated = false) {
    const buf = Buffer.from(output, "utf-8");
    if (!wasTruncated && buf.length <= maxBytes) {
        return output;
    }
    // Cut on a byte boundary, drop any partial trailing character, then the partial last line
    let truncated = buf.subarray(0, maxBytes).toString("utf-8").replace(/\uFFFD$/, "");
    const lastNewline = truncated.lastIndexOf("\n");
    if (lastNewline > 0 && buf.length > maxBytes) {
        truncated = truncated.slice(0, lastNewline);
    }
    return `${truncated}\n\n[Output truncated: results exceeded the ${maxBytes} byte limit. Narrow your search with a more specific pattern or a file glob.]`;
}

/**
 * Creates an async closure that searches the codebase using git grep.
 * When ref is provided, searches at that specific commit.
 * When ref is not provided, searches the working tree.
 * Output larger than maxOutputBytes is truncated.
 */
function buildCodebaseSearcher(checkoutDir, ref, maxOutputBytes = DEFAULT_MAX_GREP_OUTPUT_BYTES) {
    return async (pattern, fileGlob, caseSensitive) => {
        if (!pattern || typeof pattern !== "string") {
            return "Error: search pattern is required";
        }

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

        try {
            // Read at most maxOutputBytes (+1 to detect overflow); git is killed beyond that
            const { stdout, truncated: readTruncated } = await _execGitCapped(checkoutDir, args, maxOutputBytes);

            // When searching at a ref, git grep prefixes output with "ref:path"
            const cleaned = ref
                ? stdout.replace(new RegExp(`^(\\./|${ref}:)`, "gm"), "")
                : stdout.replace(/^\.\//gm, "");
            return cleaned ? truncateGrepOutput(cleaned, maxOutputBytes, readTruncated) : "No matches found.";
        } catch (error) {
            // git grep returns exit code 1 when no matches found
            if (error.exitCode === 1) {
                return "No matches found.";
            }
            core.warning(`Git grep search failed: ${error.message}`);
            return `Search error: ${error.message}`;
        }
    };
}

/* -------------------------------------------------------------------------- */
/*                         LocalGitAPI                                         */
/* -------------------------------------------------------------------------- */

class LocalGitAPI {
    constructor(repoPath, baseRef, headRef) {
        this.repoPath = repoPath;
        this.baseRef = baseRef;
        this.headRef = headRef;
        this.isWorkingTree = headRef === "WORKING_TREE";
    }

    _diffRefs(base, head) {
        if (this.isWorkingTree) {
            return [base];
        }
        return [base, head];
    }

    async getPullRequest(_owner, _repo, _prNumber) {
        const headSha = this.isWorkingTree
            ? "WORKING_TREE"
            : (await _execGit(this.repoPath, ["rev-parse", "HEAD"])).trim();
        const resolvedBase = await this._resolveRef(this.baseRef);
        const baseSha = (await _execGit(this.repoPath, ["merge-base", resolvedBase, "HEAD"])).trim();
        core.info(`[LOCAL] getPullRequest() → base: ${baseSha}, head: ${headSha}`);
        return {
            head: { sha: headSha },
            base: { sha: baseSha },
        };
    }

    async _resolveRef(ref) {
        try {
            await _execGit(this.repoPath, ["rev-parse", "--verify", ref]);
            return ref;
        } catch {
            const remoteRef = `origin/${ref}`;
            core.info(`[LOCAL] Ref "${ref}" not found locally, trying "${remoteRef}"`);
            await _execGit(this.repoPath, ["rev-parse", "--verify", remoteRef]);
            return remoteRef;
        }
    }

    async compareCommits(_owner, _repo, base, head) {
        const files = await this.getFilesBetweenCommits(_owner, _repo, base, head);
        return { files };
    }

    getContent(_owner, _repo, _baseRef, actualRef, filePath) {
        core.info(`[LOCAL] getContent(${actualRef}, ${filePath})`);
        const ref = _effectiveRef(actualRef);
        return readLocalFile(this.repoPath, filePath, ref);
    }

    createPRComment(_owner, _repo, _prNumber, body) {
        core.info(`[LOCAL] PR Comment:\n${body}`);
    }

    createReviewComment(_owner, _repo, _prNumber, _commitId, body, filePath, side, startLine, line) {
        const range = startLine === line ? `line ${startLine}` : `lines ${startLine}-${line}`;
        core.info(`[LOCAL] Review Comment on ${filePath} (${side}, ${range}):\n${body}`);
    }

    listPRComments(_owner, _repo, _prNumber) {
        return [];
    }

    listPRReviewComments(_owner, _repo, _prNumber) {
        return [];
    }

    async listPRCommits(_owner, _repo, _prNumber) {
        const baseSha = (await _execGit(this.repoPath, ["merge-base", this.baseRef, "HEAD"])).trim();
        const log = await _execGit(this.repoPath, ["log", "--format=%H", `${baseSha}..HEAD`]);
        return log.trim().split("\n").filter(Boolean).map(sha => ({ sha }));
    }

    async getFilesBetweenCommits(_owner, _repo, baseCommit, headCommit) {
        core.info(`[LOCAL] getFilesBetweenCommits(${baseCommit}, ${headCommit})`);
        const refs = this._diffRefs(baseCommit, headCommit);
        const files = await _streamDiff(this.repoPath, refs);
        core.info(`[LOCAL] Found ${files.length} changed files`);
        return files;
    }
}

/**
 * Spawns a single `git diff` process, splits output into per-file sections,
 * and delegates parsing to parseDiffFileSection for GitHub-compatible objects.
 */
async function _streamDiff(cwd, refs) {
    const proc = spawn("git", ["diff", "--no-ext-diff", "--no-color", ...refs], { cwd });

    const files = [];
    let currentSection = "";

    for await (const line of proc) {
        if (line.startsWith("diff --git ")) {
            if (currentSection) {
                const parsed = parseDiffFileSection(currentSection);
                if (parsed) {
                    files.push(parsed);
                }
            }
            currentSection = line;
        } else if (currentSection) {
            currentSection += "\n" + line;
        }
    }

    if (currentSection) {
        const parsed = parseDiffFileSection(currentSection);
        if (parsed) {
            files.push(parsed);
        }
    }

    return files;
}

/* -------------------------------------------------------------------------- */
/*                         LocalContext                                         */
/* -------------------------------------------------------------------------- */

class LocalContext {
    constructor(checkoutDir) {
        this._fullLocalMode = process.env.AI_REVIEW_LOCAL === "true" && !!checkoutDir;

        if (this._fullLocalMode) {
            this._checkoutDir = validateCheckoutDir(checkoutDir);
            this._baseRef = process.env.AI_REVIEW_LOCAL_BASE_REF || "main";
            const headRefEnv = (process.env.AI_REVIEW_LOCAL_HEAD_REF || "HEAD").toUpperCase();
            this._isWorkingTree = headRefEnv === "WORKING_TREE";
        } else if (checkoutDir) {
            this._checkoutDir = validateCheckoutDir(checkoutDir);
            this._isWorkingTree = false;
        }
    }

    get isFullLocalMode() { return this._fullLocalMode; }

    get hasLocalAccess() { return !!this._checkoutDir; }

    get checkoutDir() { return this._checkoutDir; }

    createGitHubAPI() {
        return new LocalGitAPI(
            this._checkoutDir,
            this._baseRef,
            this._isWorkingTree ? "WORKING_TREE" : "HEAD"
        );
    }

    createFileGetter(headCommit) {
        const ref = _effectiveRef(headCommit);
        return (filePath) => readLocalFile(this._checkoutDir, filePath, ref);
    }

    createCodebaseSearcher(headCommit, maxOutputBytes) {
        const ref = _effectiveRef(headCommit);
        return buildCodebaseSearcher(this._checkoutDir, ref, maxOutputBytes);
    }

    /** Lists the files of the repository at headCommit (tracked and untracked files for the working tree). */
    async listFiles(headCommit) {
        const ref = _effectiveRef(headCommit);
        const args = ref
            ? ["ls-tree", "-r", "--name-only", "-z", ref]
            : ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
        const output = await _execGit(this._checkoutDir, args);
        return output.split("\0").filter(Boolean);
    }

    readFile(filePath, headCommit) {
        const ref = _effectiveRef(headCommit);
        return readLocalFile(this._checkoutDir, filePath, ref);
    }

    /** Like readFile, but throws a FileReadError instead of returning a placeholder text. */
    readTextFile(filePath, headCommit) {
        const ref = _effectiveRef(headCommit);
        return readLocalFileOrThrow(this._checkoutDir, filePath, ref);
    }
}

module.exports = { LocalContext };
