const fs = require("fs");
const path = require("path");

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

/**
 * True when a "/"-separated path is relative and stays inside its base directory:
 * not empty, not absolute and without ".." segments.
 */
function isRelativeInside(filePath) {
    return !!filePath && !filePath.startsWith("/") && !filePath.split("/").includes("..");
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

module.exports = { safePath, isRelativeInside, validateCheckoutDir };
