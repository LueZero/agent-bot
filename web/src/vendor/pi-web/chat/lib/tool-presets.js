/** Presets that pin an explicit tool list onto the session. */
export const CONCRETE_TOOL_PRESET_VALUES = ["none", "read-only", "default", "full"];
/**
 * "configured" is not a tool list: it means "send no override", so pi resolves the
 * loadout from settings.json defaultTools exactly like the `pi` CLI does. Sessions
 * left on it stay unpinned and keep following the setting as it changes.
 */
export const CONFIGURED_TOOL_PRESET = "configured";
export const TOOL_PRESET_VALUES = ["configured", "none", "read-only", "default", "full"];
export const PRESET_NONE = [];
export const PRESET_READ_ONLY = ["read", "grep", "find", "ls"];
export const PRESET_DEFAULT = ["read", "bash", "edit", "write"];
export const PRESET_FULL = ["bash", "read", "edit", "write", "grep", "find", "ls"];
/** The built-in tools Settings › General switches in the global defaultTools; `bash` is the active shell. */
export const SETTINGS_BUILTIN_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash"];
const BUILTIN_TOOL_NAMES = new Set([...PRESET_FULL, "powershell"]);
export function isToolPreset(value) {
    return typeof value === "string" && TOOL_PRESET_VALUES.includes(value);
}
export function isConcreteToolPreset(value) {
    return typeof value === "string" && CONCRETE_TOOL_PRESET_VALUES.includes(value);
}
export function getPresetFromTools(tools) {
    const activeTools = tools.filter((t) => t.active);
    return getPresetFromToolNames(activeTools.map((tool) => tool.name));
}
export function getPresetFromToolNames(toolNames) {
    if (toolNames.length === 0)
        return "none";
    const active = toolNames
        .map((name) => name === "powershell" ? "bash" : name)
        .filter((name) => BUILTIN_TOOL_NAMES.has(name))
        .sort()
        .join(",");
    if (active === [...PRESET_READ_ONLY].sort().join(","))
        return "read-only";
    if (active === [...PRESET_DEFAULT].sort().join(","))
        return "default";
    if (active === [...PRESET_FULL].sort().join(","))
        return "full";
    return "default";
}
/** Undefined means "no explicit selection": let pi resolve settings.json defaultTools. */
export function getToolNamesForPreset(preset) {
    if (preset === CONFIGURED_TOOL_PRESET)
        return undefined;
    if (preset === "none")
        return [...PRESET_NONE];
    if (preset === "read-only")
        return [...PRESET_READ_ONLY];
    if (preset === "full")
        return [...PRESET_FULL];
    return [...PRESET_DEFAULT];
}
