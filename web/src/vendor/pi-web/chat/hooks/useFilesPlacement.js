import { createStoredChoice } from "./useStoredChoice";
export const FILES_PLACEMENT_STORAGE_KEY = "pi-web:sidebar-files-placement";
export const FILES_PLACEMENT_DEFAULT = "below";
export function parseFilesPlacement(raw) {
    return raw === "tab" ? "tab" : FILES_PLACEMENT_DEFAULT;
}
const placement = createStoredChoice(FILES_PLACEMENT_STORAGE_KEY, parseFilesPlacement, FILES_PLACEMENT_DEFAULT);
export function setFilesPlacement(next) {
    placement.set(next);
}
export function useFilesPlacement() {
    return placement.use();
}
