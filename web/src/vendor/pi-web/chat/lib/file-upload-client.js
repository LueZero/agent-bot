import { uploadNativeFiles } from "../../../../components/bot/pi-chat/transport";
import { buildAtMentionsText } from "./file-fuzzy";
/** What one upload may total, checked here before anything is sent; the server checks it too. */
export const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
export function uploadTotalBytes(items) {
    return items.reduce((total, item) => total + item.file.size, 0);
}
/** Files written under their own names. */
export function fileUploadItems(files) {
    return files.map((file) => ({ file, path: file.name }));
}
/** `.DS_Store`, `.git`: entries an uploaded folder leaves out. */
export function isHiddenEntryName(name) {
    return name.startsWith(".");
}
/**
 * The files of a folder chosen with `<input webkitdirectory>`, at their
 * `webkitRelativePath` (which starts with the chosen folder). Dot entries
 * inside it are left out; the folder itself is the user's choice.
 */
export function pickedFolderItems(files) {
    const items = [];
    for (const file of files) {
        const relative = file.webkitRelativePath || file.name;
        if (relative.split("/").slice(1).some(isHiddenEntryName))
            continue;
        items.push({ file, path: relative });
    }
    return items;
}
/**
 * Uploads files into one directory through the file API.
 * @param targetDirectory The directory the files are written to
 * @param items The files, each at its path inside that directory
 * @param strategy What the server does with a path that already exists
 * @param onProgress Upload progress in percent, when the browser reports it
 * @returns The HTTP status and the parsed response body
 */
export const uploadFiles = uploadNativeFiles;
/**
 * Every file below a dropped folder, at `folder/…/name`. Dot entries are left
 * out. A reader answers in batches (Chrome: 100) until an empty one.
 */
export async function readDroppedFolder(entry, prefix = entry.name) {
    const items = [];
    const reader = entry.createReader();
    for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (batch.length === 0)
            break;
        for (const child of batch) {
            if (isHiddenEntryName(child.name))
                continue;
            const childPath = `${prefix}/${child.name}`;
            if (child.isDirectory) {
                items.push(...await readDroppedFolder(child, childPath));
            }
            else if (child.isFile) {
                const file = await new Promise((resolve, reject) => child.file(resolve, reject));
                items.push({ file, path: childPath });
            }
        }
    }
    return items;
}
/** Reads a drop's files and folders, in drop order. */
export async function collectDroppedItems(dropped) {
    const result = { items: [], empty: [], failed: [] };
    for (const item of dropped) {
        if (item.kind === "file") {
            result.items.push({ file: item.file, path: item.file.name });
            continue;
        }
        try {
            const files = await readDroppedFolder(item.entry);
            if (files.length === 0)
                result.empty.push(item.name);
            result.items.push(...files);
        }
        catch (error) {
            result.failed.push({ name: item.name, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return result;
}
/**
 * Sorts a chat drop: images are attached to the prompt as before; other
 * files and folders are uploaded into the working directory and mentioned.
 * @param items The dropped items, in drop order
 * @returns The images, and the files and folders to upload
 */
export function splitDroppedItems(items) {
    const images = [];
    const uploads = [];
    for (const item of items) {
        if (item.kind === "file" && item.file.type.startsWith("image/"))
            images.push(item.file);
        else
            uploads.push(item);
    }
    return { images, uploads };
}
/**
 * The entries an upload adds to its folder's listing, in upload order: a
 * file, or the top folder of a file uploaded inside one.
 * @param paths Upload paths, as the server lists them
 */
export function uploadTopEntries(paths) {
    const seen = new Set();
    const entries = [];
    for (const uploadPath of paths) {
        const slash = uploadPath.indexOf("/");
        const top = slash === -1 ? uploadPath : uploadPath.slice(0, slash);
        if (seen.has(top))
            continue;
        seen.add(top);
        entries.push({ path: top, isDir: slash !== -1 });
    }
    return entries;
}
/**
 * The `@` mentions for what a drop put in the working directory, in drop
 * order: a file, or a dropped folder (`@folder/`) rather than each of its files.
 * @param items The dropped files
 * @param present Paths the upload reports as written or already there
 * @returns Mentions ready to insert, or an empty string
 */
export function dropMentionText(items, present) {
    const paths = new Set(present);
    return buildAtMentionsText(uploadTopEntries(items.filter((item) => paths.has(item.path)).map((item) => item.path)));
}
/**
 * Names for a notice, at most `limit` of them: a folder's upload can list
 * thousands of paths.
 * @param more Says how many were left out
 */
export function summarizeNames(names, more, limit = 5) {
    if (names.length <= limit)
        return names.join(", ");
    return `${names.slice(0, limit).join(", ")} ${more(names.length - limit)}`;
}
