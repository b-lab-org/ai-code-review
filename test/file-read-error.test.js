const { FileReadError } = require("../src/file-read-error");

describe("FileReadError", () => {
    test("is an Error with a reason and a plain message", () => {
        const error = new FileReadError("binary", "Binary file not shown in review");
        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe("FileReadError");
        expect(error.reason).toBe("binary");
        expect(error.message).toBe("Binary file not shown in review");
    });

    test("the placeholder for the AI model is the message in square brackets", () => {
        expect(new FileReadError("too-large", "File too large (2KB) - skipped for review").placeholder)
            .toBe("[File too large (2KB) - skipped for review]");
    });
});
