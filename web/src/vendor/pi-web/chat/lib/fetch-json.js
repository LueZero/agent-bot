/**
 * The JSON answer of a Agent Bot route. Throws the `error` the route answered
 * with, or `HTTP <status>` when the answer is not OK or not JSON (a proxy's
 * HTML error page, say), so a caller never shows a JSON parser's message.
 */
export async function readJsonOrThrow(response) {
    let data;
    try {
        data = await response.json();
    }
    catch (cause) {
        // Only a body that is not JSON becomes the status: an abort or a dropped
        // connection keeps its own error, so a caller still recognises an AbortError.
        if (!(cause instanceof SyntaxError))
            throw cause;
        throw new Error(`HTTP ${response.status}`);
    }
    const error = data !== null && typeof data === "object" ? data.error : undefined;
    if (typeof error === "string" && error)
        throw new Error(error);
    if (!response.ok)
        throw new Error(`HTTP ${response.status}`);
    return data;
}
