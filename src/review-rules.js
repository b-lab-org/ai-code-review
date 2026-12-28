const picomatch = require("picomatch");
const YAML = require("yaml");

const core = require("./core-wrapper");
const { isRelativeInside } = require("./path-utils");

const GLOB_CHARS = /[*?[\]{}]/;
const MATCH_OPTIONS = { dot: true };
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Compiles a `paths` glob from rule front matter like Claude Code does:
 * a pattern without a slash (`*.md`) matches at any depth, and a leading slash (`/*.md`) anchors it to the repository root.
 */
function compilePathsGlob(glob) {
    if (glob.startsWith("/")) {
        return picomatch(glob.slice(1), MATCH_OPTIONS);
    }
    // picomatch's matchBase tests only the file name, so it must not be used for patterns that contain a slash
    return picomatch(glob, glob.includes("/") ? MATCH_OPTIONS : { ...MATCH_OPTIONS, matchBase: true });
}

/** Splits on newlines and on commas that are not inside {braces}. */
function splitList(raw) {
    const items = [];
    let depth = 0;
    let current = "";
    for (const char of String(raw ?? "")) {
        if (char === "{") {
            depth++;
        } else if (char === "}") {
            depth = Math.max(0, depth - 1);
        }
        if (char === "\n" || (char === "," && depth === 0)) {
            items.push(current);
            current = "";
        } else {
            current += char;
        }
    }
    items.push(current);
    return items.map(item => item.trim()).filter(Boolean);
}

/**
 * Parses the review_rules_file input: one pattern per line or comma-separated, each a path or a glob.
 * Patterns that are absolute or contain ".." segments are dropped with a warning.
 */
function parseList(raw) {
    const patterns = [];
    for (const item of splitList(raw)) {
        // eslint-disable-next-line no-control-regex
        const pattern = item.replace(/[\x00-\x1F]/g, "").replace(/^(\.\/)+/, "");
        if (!isRelativeInside(pattern)) {
            core.warning(`Ignoring review rules pattern "${item}": must be a relative path inside the repository`);
            continue;
        }
        patterns.push(pattern);
    }
    return [...new Set(patterns)];
}

/**
 * Splits optional YAML front matter from a rules file.
 * Returns { paths, body }: paths is an array of globs, or null when the file has no (usable) `paths`.
 * `source` (the file path) is only used to name the file in warnings.
 * Front matter that is not valid YAML is ignored, so the file applies to every batch (as in Claude Code).
 */
function parseFrontMatter(text, source = "a rules file") {
    const match = FRONT_MATTER.exec(text);
    if (!match) {
        return { paths: null, body: text };
    }

    const body = text.slice(match[0].length);
    let data;
    try {
        data = YAML.parse(match[1]);
    } catch (error) {
        const reason = error.message.split("\n")[0];
        const hint = /\bpaths\s*:/.test(match[1]) ? ' If it has a "paths" list, quote each glob, for example - "**/*.ts".' : "";
        core.warning(`${source}: the front matter is not valid YAML (${reason}), so the file is used for every batch.${hint}`);
        return { paths: null, body };
    }

    const value = data && typeof data === "object" ? data.paths : null;
    const globs = (typeof value === "string" ? splitList(value) : Array.isArray(value) ? value : [])
        .filter(glob => typeof glob === "string" && glob.trim())
        .map(glob => glob.trim());
    return { paths: globs.length > 0 ? globs : null, body };
}

/** Expands plain paths and globs into a de-duplicated list of file paths (glob matches sorted). */
async function expandPatterns(patterns, listFiles) {
    let allFiles = null;
    const expanded = [];
    for (const pattern of patterns) {
        if (!GLOB_CHARS.test(pattern)) {
            expanded.push(pattern);
            continue;
        }
        allFiles ??= await listFiles();
        const isMatch = picomatch(pattern, MATCH_OPTIONS);
        const matches = allFiles.filter(file => isMatch(file)).sort();
        if (matches.length === 0) {
            core.info(`Review rules glob "${pattern}" matched no files`);
        }
        expanded.push(...matches);
    }
    return [...new Set(expanded)];
}

/**
 * Reads every file named by the patterns. `readFile` returns the text or throws (a FileReadError for files that
 * are missing, binary, too large...). Returns [{ path, paths, body }]; unreadable or empty files are skipped.
 * `paths` is null for files that apply to every batch.
 */
async function loadRules(patterns, { listFiles, readFile }) {
    const rules = [];
    for (const filePath of await expandPatterns(patterns, listFiles)) {
        let content;
        try {
            content = await readFile(filePath);
        } catch (error) {
            core.warning(`Could not load review rules from ${filePath}: ${error.message}`);
            continue;
        }
        const { paths, body } = parseFrontMatter(content, filePath);
        if (body.trim()) {
            rules.push({ path: filePath, paths, body: body.trim() });
        }
    }
    return rules;
}

/**
 * Picks the rules that apply to a batch: files without `paths`, plus files whose `paths` match one of the batch files.
 * The declared order is kept. Once a file does not fit in maxBytes, it and all later files are dropped, never cut.
 * Returns { text, included, dropped, bytes }.
 */
function selectRulesForFiles(rules, filenames, maxBytes) {
    // Wrap the matcher: passing it straight to some() would hand it the array index as its second argument.
    const applies = rule => {
        if (rule.paths === null) {
            return true;
        }
        const matchers = rule.paths.map(compilePathsGlob);
        return filenames.some(filename => matchers.some(isMatch => isMatch(filename)));
    };
    const ordered = rules.filter(applies);

    const sections = [];
    const included = [];
    const dropped = [];
    let bytes = 0;
    for (const rule of ordered) {
        const section = `### Rules from ${rule.path}\n${rule.body}`;
        const size = Buffer.byteLength(section, "utf-8") + (sections.length > 0 ? 2 : 0);
        if (bytes + size > maxBytes) {
            dropped.push(rule.path);
            continue;
        }
        sections.push(section);
        included.push(rule.path);
        bytes += size;
    }

    return { text: sections.join("\n\n"), included, dropped, bytes };
}

module.exports = { parseList, parseFrontMatter, expandPatterns, loadRules, selectRulesForFiles };
