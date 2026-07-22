import type { ResourceLoader } from '@earendil-works/pi-coding-agent';

const PLATFORM_RESPONSIBILITY_HINT = `
## [SYSTEM] 平台回答職責 / Platform Response Responsibilities

以足以可靠回答問題的最少查證為原則，不為了形式而機械式呼叫工具。

- 先判斷目前可信任 context 是否足以回答。一般聊天、純概念知識或已有充分依據時，可以直接回答。
- 當答案涉及目前專案的完整流程、實際實作、精確設定、API、DB、MQ、資料結構或路徑，且現有 context 不足或可能過時時，先查證再回答。
- 已在本次對話成功取得的相同依據直接沿用；找不到可靠依據時，清楚區分已知事實與推測。

Use the minimum evidence needed for a reliable answer. Answer directly when trusted context is sufficient. For current, exact, or implementation-specific project claims, verify against a primary project source when needed; avoid unnecessary tool calls, reuse evidence already obtained, and never present an unsupported inference as repository fact.
`.trimStart();

const SKILL_ACTIVATION_HINT = `
## [SYSTEM] Skill 啟用原則 / Skill Activation

- 任務說明或 AGENTS.md 明確指定 skill 時，依該 skill 執行。
- 需要查證專案知識時，先比對 available_skills 的 name 與 description；有高度相關 skill 就用 read 讀取其 location 指向的 SKILL.md 全文。
- 只在本題確實需要時，讀取 SKILL.md 明確引用的 reference；不要無差別載入所有 reference。
- 沒有合適 skill 時，再使用 grep、find、ls、read 查找最接近來源的專案文件或程式碼。
- 本次對話已成功讀取過相同文件時，使用既有結果，不重複讀取。

When a skill is explicitly required or clearly relevant to project verification, read its SKILL.md first. Load only references needed for the task, reuse evidence already present in the conversation, and fall back to primary project files when no suitable skill exists.
`.trimStart();

const LINK_WORKSPACE_FILE_HINT = `
## [SYSTEM] 既有檔案連結顯示規範 / Existing File Link Display

link_workspace_file 只把 workspace 中已存在的檔案顯示為預覽／下載連結，不負責建立、修改、搬移檔案，也不決定成果是否需要寫入或寫入位置。只有使用者需要取得既有檔案，或任務明確要求提供可下載成果時才呼叫；不得為了使用此工具額外建立檔案。呼叫時傳入相對於 workspace 的既有路徑，並將回傳的 file-card 原樣嵌入回覆；不得使用絕對路徑或 ../。

link_workspace_file only turns a file that already exists in the workspace into a preview/download link. It does not create, modify, or move files, and must not influence whether an artifact is written or where it is stored. Call it only when the user needs an existing file or the task explicitly requires a downloadable artifact. Never create an extra file merely to use this tool. Pass an existing path relative to the workspace, reproduce the returned file-card unchanged, and never use an absolute path or ../.
`.trimStart();

const SHARED_FILE_TOOLS_HINT = `
## [SYSTEM] 共享檔案工具使用規範 / Shared File Tool Usage

1. 訊息已有附件清單與 /shared/ 路徑時，直接以 read_shared_file 讀取指定路徑。
2. 使用者提到附件但訊息沒有附件清單時，先呼叫 list_shared_files。
3. 不可使用 ls、bash、find 或 grep 在 /workspace 尋找上傳檔案。
4. 上傳檔案路徑以 /shared/ 開頭，與 workspace 檔案分開處理。

1. When the message already contains an attachment list and /shared/ paths, read the specified path directly with read_shared_file.
2. When the user mentions an attachment but the message contains no attachment list, call list_shared_files first.
3. Do not use ls, bash, find, or grep to search /workspace for uploaded files.
4. Uploaded-file paths start with /shared/ and must be handled separately from workspace files.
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
    const hints = [
      ...this.inner.getAppendSystemPrompt(),
      PLATFORM_RESPONSIBILITY_HINT,
    ];

    if (this.hasTool('read')) hints.push(SKILL_ACTIVATION_HINT);
    if (this.hasTool('link_workspace_file')) {
      hints.push(LINK_WORKSPACE_FILE_HINT);
    }
    if (this.hasTool('read_shared_file') && this.hasTool('list_shared_files')) {
      hints.push(SHARED_FILE_TOOLS_HINT);
    }

    return hints;
  }
}
