import type { ResourceLoader } from '@earendil-works/pi-coding-agent';

const SKILL_ACTIVATION_HINT = `
## [SYSTEM] Skill 啟用規範

當任務說明或 AGENTS.md 指示啟用某個 skill 時，必須依以下步驟執行：
1. 從 system prompt 的 available_skills 找到對應 location。
2. 使用 read 工具讀取該位置的 SKILL.md 全文。
3. 依照 SKILL.md 的步驟規範執行；找不到時直接回報，不自行推斷。
`.trimStart();

const WORKSPACE_TOOLS_HINT = `
## [SYSTEM] Workspace 檔案工具使用規範

產出可下載檔案時，依序使用 write_workspace_file、link_workspace_file，並將 link_workspace_file 回傳的 file-card 原樣嵌入回覆。只使用相對路徑，不使用絕對路徑或 ../。
`.trimStart();

const SHARED_FILE_TOOLS_HINT = `
## [SYSTEM] 共享檔案工具使用規範

1. 訊息已有附件清單與 /shared/ 路徑時，直接以 read_shared_file 讀取指定路徑。
2. 使用者提到附件但訊息沒有附件清單時，先呼叫 list_shared_files。
3. 不可使用 ls、bash、find 或 grep 在 /workspace 尋找上傳檔案。
4. 上傳檔案路徑以 /shared/ 開頭，與 workspace 檔案分開處理。
`.trimStart();

/** Product/tool usage guidance, deliberately separate from the immutable security boundary. */
export class OperationalResourceLoader implements ResourceLoader {
  private readonly enabledTools: ReadonlySet<string> | null;

  constructor(private readonly inner: ResourceLoader, enabledTools?: readonly string[]) {
    this.enabledTools = enabledTools ? new Set(enabledTools) : null;
  }

  private hasTool(name: string): boolean {
    // No explicit allowlist means pi's built-ins/custom tools decide availability.
    return this.enabledTools === null || this.enabledTools.has(name);
  }

  getExtensions()          { return this.inner.getExtensions(); }
  getSkills()              { return this.inner.getSkills(); }
  getPrompts()             { return this.inner.getPrompts(); }
  getThemes()              { return this.inner.getThemes(); }
  getAgentsFiles()         { return this.inner.getAgentsFiles(); }
  getSystemPrompt()        { return this.inner.getSystemPrompt(); }
  extendResources(paths: Parameters<ResourceLoader['extendResources']>[0]) { return this.inner.extendResources(paths); }
  reload(options?: Parameters<ResourceLoader['reload']>[0]) { return this.inner.reload(options); }
  getAppendSystemPrompt(): string[] {
    const hints = [...this.inner.getAppendSystemPrompt()];

    if (this.hasTool('read')) hints.push(SKILL_ACTIVATION_HINT);
    if (this.hasTool('write_workspace_file') && this.hasTool('link_workspace_file')) {
      hints.push(WORKSPACE_TOOLS_HINT);
    }
    if (this.hasTool('read_shared_file') && this.hasTool('list_shared_files')) {
      hints.push(SHARED_FILE_TOOLS_HINT);
    }

    return hints;
  }
}
