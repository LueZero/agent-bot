export const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;
export const IMAGE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const DOCX_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const HTML_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_EXT_TO_MIME = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    ico: "image/x-icon",
    avif: "image/avif",
};
export const AUDIO_EXT_TO_MIME = {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    oga: "audio/ogg",
    opus: "audio/ogg",
    m4a: "audio/mp4",
    aac: "audio/aac",
    flac: "audio/flac",
    weba: "audio/webm",
};
export const VIDEO_EXT_TO_MIME = {
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    ogv: "video/ogg",
};
export const DOCUMENT_EXT_TO_MIME = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
function getBaseName(filePath) {
    return filePath.replace(/\\/g, "/").split("/").pop() ?? "";
}
export function getFileExt(filePath) {
    const name = getBaseName(filePath).toLowerCase();
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1) : "";
}
export function getImageMime(filePath) {
    const ext = getFileExt(filePath);
    return Object.hasOwn(IMAGE_EXT_TO_MIME, ext) ? IMAGE_EXT_TO_MIME[ext] : null;
}
export function getAudioMime(filePath) {
    const ext = getFileExt(filePath);
    return Object.hasOwn(AUDIO_EXT_TO_MIME, ext) ? AUDIO_EXT_TO_MIME[ext] : null;
}
export function getVideoMime(filePath) {
    const ext = getFileExt(filePath);
    return Object.hasOwn(VIDEO_EXT_TO_MIME, ext) ? VIDEO_EXT_TO_MIME[ext] : null;
}
export function getDocumentMime(filePath) {
    const ext = getFileExt(filePath);
    return Object.hasOwn(DOCUMENT_EXT_TO_MIME, ext) ? DOCUMENT_EXT_TO_MIME[ext] : null;
}
export function documentPreviewKind(filePath) {
    const ext = getFileExt(filePath);
    if (ext === "pdf" || ext === "docx")
        return ext;
    return null;
}
export function isImagePath(filePath) {
    return getImageMime(filePath) !== null;
}
export function isAudioPath(filePath) {
    return getAudioMime(filePath) !== null;
}
export function isVideoPath(filePath) {
    return getVideoMime(filePath) !== null;
}
export function isDocumentPreviewPath(filePath) {
    return documentPreviewKind(filePath) !== null;
}
