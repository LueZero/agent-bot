import { createStoredChoice } from "./useStoredChoice";
export const ENTER_SEND_MODE_STORAGE_KEY = "pi-enter-send-mode";
export const ENTER_SEND_MODE_DEFAULT = "enter";
const mode = createStoredChoice(ENTER_SEND_MODE_STORAGE_KEY, (raw) => (raw === "ctrlEnter" ? "ctrlEnter" : ENTER_SEND_MODE_DEFAULT), ENTER_SEND_MODE_DEFAULT);
export function setEnterSendMode(next) {
    mode.set(next);
}
export function useEnterSendMode() {
    return mode.use();
}
