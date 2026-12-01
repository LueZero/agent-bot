import { getBrowserStorage } from "./browser-storage";
export const SETTINGS_SECTION_VALUES = [
    "general",
    "models",
    "skills",
    "agents",
    "plugins",
    "mcp",
];
const STORAGE_KEY = "pi-web:settings-navigation";
// Sections that need a project to show anything. Settings › MCP is not one: it
// lists the global mcp.json without a project and adds a Project group with one.
const PROJECT_SECTIONS = new Set(["skills", "agents", "plugins"]);
/** Whether a section is unavailable until a project is open. */
export function settingsSectionRequiresProject(section) {
    return PROJECT_SECTIONS.has(section);
}
function isSettingsSection(value) {
    return typeof value === "string"
        && SETTINGS_SECTION_VALUES.includes(value);
}
function readState(storage) {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
            return {};
        const state = parsed;
        return {
            section: typeof state.section === "string" ? state.section : undefined,
            selections: state.selections !== null
                && typeof state.selections === "object"
                && !Array.isArray(state.selections)
                ? state.selections
                : undefined,
        };
    }
    catch {
        return {};
    }
}
function selectionKey(section, cwd) {
    if (section === "models")
        return section;
    if (cwd)
        return JSON.stringify([section, cwd]);
    // MCP works without a project; its selection then lives under the bare name,
    // which no project key (always an array) can collide with.
    return section === "mcp" ? section : null;
}
export function getLastSettingsSection(cwd, storage = getBrowserStorage()) {
    if (!storage)
        return "general";
    try {
        const section = readState(storage).section;
        if (!isSettingsSection(section))
            return "general";
        return settingsSectionRequiresProject(section) && !cwd ? "general" : section;
    }
    catch {
        return "general";
    }
}
export function setLastSettingsSection(section, storage = getBrowserStorage()) {
    if (!storage)
        return;
    try {
        const state = readState(storage);
        state.section = section;
        storage.setItem(STORAGE_KEY, JSON.stringify(state));
    }
    catch {
        // Browser storage is best-effort.
    }
}
export function getLastSettingsSelection(section, cwd, storage = getBrowserStorage()) {
    if (!storage)
        return null;
    const key = selectionKey(section, cwd);
    if (!key)
        return null;
    try {
        const value = readState(storage).selections?.[key];
        return typeof value === "string" && value.length > 0 ? value : null;
    }
    catch {
        return null;
    }
}
export function setLastSettingsSelection(section, value, cwd, storage = getBrowserStorage()) {
    if (!storage || !value)
        return;
    const key = selectionKey(section, cwd);
    if (!key)
        return;
    try {
        const state = readState(storage);
        state.selections = { ...state.selections, [key]: value };
        storage.setItem(STORAGE_KEY, JSON.stringify(state));
    }
    catch {
        // Browser storage is best-effort.
    }
}
