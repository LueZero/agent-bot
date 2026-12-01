export function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
/** A Node.js system error's `code`, such as `ENOENT`. */
export function errorCode(error) {
    return error?.code;
}
