/**
 * Thrown when a file cannot be returned as text. `reason` says why, `message` describes it.
 * The review tools show `placeholder` to the AI model in place of the file content;
 * other callers should use `reason` and `message`.
 */
class FileReadError extends Error {
    /** @param {"error"|"too-large"|"binary"|"directory"|"denied"|"not-file"|"unavailable"} reason */
    constructor(reason, message) {
        super(message);
        this.name = "FileReadError";
        this.reason = reason;
    }

    get placeholder() {
        return `[${this.message}]`;
    }
}

module.exports = { FileReadError };
