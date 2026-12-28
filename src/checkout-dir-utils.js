const fs = require("fs");

const core = require("./core-wrapper");
const { MAX_FILE_SIZE_BYTES, DEFAULT_MAX_GREP_OUTPUT_BYTES } = require("./constants");
const { GitWrapper } = require("./git-wrapper");
const { safePath, validateCheckoutDir } = require("./path-utils");
const { parseDiffFileSection } = require("./patch-utils");
const { FileReadError } = require("./file-read-error");

/* -------------------------------------------------------------------------- */
/*                             Helpers                                         */
/* -------------------------------------------------------------------------- */

/** Returns undefined for WORKING_TREE (triggers filesystem read), or the ref as-is */
function _effectiveRef(headCommit) {
    return headCommit === "WORKING_TREE" ? undefined : headCommit;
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
        return ref ? _readFileFromGit(new GitWrapper(checkoutDir), filePath, ref) : _readFileFromDisk(checkoutDir, filePath);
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

function _readFileFromGit(git, filePath, ref) {
    filePath = git.resolveSymlinksSync(ref, filePath);

    const buf = git.showBufferSync(ref, filePath, MAX_FILE_SIZE_BYTES + 1024);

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
    const git = new GitWrapper(checkoutDir);
    return async (pattern, fileGlob, caseSensitive) => {
        if (!pattern || typeof pattern !== "string") {
            return "Error: search pattern is required";
        }

        try {
            // Read at most maxOutputBytes; git is killed beyond that
            const { stdout, truncated: readTruncated } = await git.grep(pattern, {
                ref,
                fileGlob,
                caseSensitive,
                maxBytes: maxOutputBytes,
            });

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
        this.git = new GitWrapper(repoPath);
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
            : await this.git.revParse("HEAD");
        const resolvedBase = await this._resolveRef(this.baseRef);
        const baseSha = await this.git.mergeBase(resolvedBase, "HEAD");
        core.info(`[LOCAL] getPullRequest() → base: ${baseSha}, head: ${headSha}`);
        return {
            head: { sha: headSha },
            base: { sha: baseSha },
        };
    }

    async _resolveRef(ref) {
        try {
            await this.git.verifyRef(ref);
            return ref;
        } catch {
            const remoteRef = `origin/${ref}`;
            core.info(`[LOCAL] Ref "${ref}" not found locally, trying "${remoteRef}"`);
            await this.git.verifyRef(remoteRef);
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
        const baseSha = await this.git.mergeBase(this.baseRef, "HEAD");
        const shas = await this.git.listCommits(`${baseSha}..HEAD`);
        return shas.map(sha => ({ sha }));
    }

    async getFilesBetweenCommits(_owner, _repo, baseCommit, headCommit) {
        core.info(`[LOCAL] getFilesBetweenCommits(${baseCommit}, ${headCommit})`);
        const refs = this._diffRefs(baseCommit, headCommit);
        const files = await _streamDiff(this.git, refs);
        core.info(`[LOCAL] Found ${files.length} changed files`);
        return files;
    }
}

/**
 * Spawns a single `git diff` process, splits output into per-file sections,
 * and delegates parsing to parseDiffFileSection for GitHub-compatible objects.
 */
async function _streamDiff(git, refs) {
    const proc = git.diffStream(refs);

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

        if (this._checkoutDir) {
            this._git = new GitWrapper(this._checkoutDir);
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
    listFiles(headCommit) {
        return this._git.listFiles(_effectiveRef(headCommit));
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
