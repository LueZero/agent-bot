"use client";
import { useState, useCallback, useRef } from "react";
import { readSessionDrag, SESSION_DRAG_MIME } from "../lib/session-drag";
import { FILE_ENTRY_DRAG_MIME, readFileEntryMention } from "../lib/file-manage-client";
/** What a drag carries: a dragged sidebar row, an explorer row, or files and folders. */
function draggedKind(e) {
    if (e.dataTransfer.types.includes(SESSION_DRAG_MIME))
        return "session";
    if (e.dataTransfer.types.includes(FILE_ENTRY_DRAG_MIME))
        return "entry";
    return Array.from(e.dataTransfer.items).some((item) => item.kind === "file") ? "files" : null;
}
/**
 * Reads a drop's files and folders. `webkitGetAsEntry()` only answers during
 * the drop event, so this has to run inside the handler; a folder's entry can
 * be read afterwards (`collectDroppedItems()`). A folder is told by its entry
 * first: some browsers return no `File` for it.
 */
export function droppedItems(dataTransfer) {
    const items = [];
    for (const item of Array.from(dataTransfer.items)) {
        if (item.kind !== "file")
            continue;
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) {
            items.push({ kind: "folder", name: entry.name, entry: entry });
            continue;
        }
        const file = item.getAsFile();
        if (file)
            items.push({ kind: "file", file });
    }
    if (items.length > 0)
        return items;
    return Array.from(dataTransfer.files).map((file) => ({ kind: "file", file }));
}
export function useDragDrop(onDrop) {
    const [isDragOver, setIsDragOver] = useState(false);
    const counterRef = useRef(0);
    const handleDragEnter = useCallback((e) => {
        if (!draggedKind(e))
            return;
        e.preventDefault();
        counterRef.current += 1;
        setIsDragOver(true);
    }, []);
    const handleDragOver = useCallback((e) => {
        if (!draggedKind(e))
            return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
    }, []);
    const handleDragLeave = useCallback(() => {
        counterRef.current -= 1;
        if (counterRef.current <= 0) {
            counterRef.current = 0;
            setIsDragOver(false);
        }
    }, []);
    const handleDrop = useCallback((e) => {
        e.preventDefault();
        counterRef.current = 0;
        setIsDragOver(false);
        // A dragged session row quotes that session, an explorer row mentions its
        // file; anything else is files.
        const session = readSessionDrag(e.dataTransfer);
        const mention = session ? null : readFileEntryMention(e.dataTransfer);
        onDrop(session || mention ? [] : droppedItems(e.dataTransfer), session ?? undefined, mention ?? undefined);
    }, [onDrop]);
    return { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop };
}
