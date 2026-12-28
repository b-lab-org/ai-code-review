/**
 * Common constants used across the application
 */

// Comment prefix used to identify AI review comments
const AI_REVIEW_COMMENT_PREFIX = "AI review done up to commit: ";

// Separator for the summary section in review comments
const SUMMARY_SEPARATOR = "\n\n### AI Review Summary:\n";

// Maximum number of iterations for AI review process to prevent infinite loops
const MAX_REVIEW_ITERATIONS = 142;

// Maximum file size to review (in bytes)
const MAX_FILE_SIZE_BYTES = 1024 * 1024; // 1MB

// Number of lines to include before and after the specified range in file content
const LINE_SPAN = 20;

 // Maximum number of entries in the file cache
const MAX_CACHE_ENTRIES = 1000;

// Maximum matches per file for grep
const MAX_GREP_MATCHES_PER_FILE = 100;

// Default maximum size (bytes) of a single grep_codebase result returned to the model.
// Providers cap individual tool outputs (e.g. Azure OpenAI: 10 MiB); larger results fail the whole request.
const DEFAULT_MAX_GREP_OUTPUT_BYTES = 100 * 1024; // 100KB

// Default maximum size (bytes) of the review rules added to the system prompt of one batch.
// The system prompt is resent on every iteration, so this bounds the cost of rules files.
const DEFAULT_MAX_REVIEW_RULES_BYTES = 100 * 1024; // 100KB

// Timeout for local git commands (milliseconds)
const GIT_TIMEOUT_MS = 30000; // 30s

// Paths to always exclude from grep searches
const GREP_EXCLUDE_PATHS = [".github"];

module.exports = {
    AI_REVIEW_COMMENT_PREFIX,
    SUMMARY_SEPARATOR,
    MAX_REVIEW_ITERATIONS,
    MAX_FILE_SIZE_BYTES,
    LINE_SPAN,
    MAX_CACHE_ENTRIES,
    MAX_GREP_MATCHES_PER_FILE,
    DEFAULT_MAX_GREP_OUTPUT_BYTES,
    DEFAULT_MAX_REVIEW_RULES_BYTES,
    GIT_TIMEOUT_MS,
    GREP_EXCLUDE_PATHS
};
