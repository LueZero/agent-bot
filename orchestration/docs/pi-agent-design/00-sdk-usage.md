# Pi SDK 使用與程式入口

Runner 在 Node 程序內直接呼叫 Pi SDK 建立 `AgentSession`。一般對話不透過 `pi --mode rpc` 子程序；`pi-subagents` 另以子程序執行同容器子任務，A2A 則由平台負責跨 Agent 通訊。

本篇以專案固定的 **1.9.0**（Node.js ≥22.19.0）為準。API 詳細定義見[官方 SDK 文件](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/sdk.md)；教材對照索引見 [README](README.md)。

## 三層套件怎麼分工

| 套件／元件 | SDK 責任 | 平台如何使用 |
|---|---|---|
| `pi-ai` | Provider、Model、串流型別與用量 | `model-loader.ts` 選模型，地端組合相容模型 |
| `pi-agent-core` | 模型與工具迴圈的底層 Agent | 主要透過 AgentSession 使用；平台在 ModelRuntime 串流處處理地端容量退避 |
| `pi-coding-agent` | AgentSession、SessionManager、ResourceLoader、工具與 extension | Runner 在每個使用者對話建立／恢復獨立 AgentSession |
| `pi-subagents` | 獨立插件，同容器子程序工作 | 平台包裝期限、取消、數量與 delegated 模式限制 |
| Orchestrator／Runner | SDK 外的產品層 | 認證、使用者目錄、Session／Run 索引、HTTP／SSE、A2A、刪除與 SMB |

## 現有程式的呼叫路徑

```mermaid
flowchart LR
    H["HTTP／A2A 工作<br/>已驗證身分與期限"] --> C["Runner createSession<br/>使用者 cwd、Agent 配置"]
    A["/agent-config<br/>AGENTS.md／Skills／工具"] --> L["ResourceLoader<br/>來源覆寫＋平台提示"]
    C --> S["createAgentSession<br/>模型、Settings、SessionManager"]
    L --> S
    S --> P["session.subscribe<br/>session.prompt／compact"]
    P --> E["Runner 事件 → Web SSE／A2A"]
    F[("/agent-data/使用者<br/>上傳與產出")] <-->|cwd 下的 read／write／程式| S
```

| 要修改的內容 | 實際入口 |
|---|---|
| 服務與 Session 工廠初始化 | [index.ts](../../container/runner/src/index.ts) 的 `initSessionManager()` |
| 使用者綁定、資源、模型與 SDK 組裝 | [session-manager.ts](../../container/runner/src/session-manager.ts) 的 `createSession()` |
| 模型與認證 | [model-loader.ts](../../container/runner/src/model-loader.ts) |
| HTTP prompt、事件轉換與取消 | [prompt.routes.ts](../../container/runner/src/routes/prompt.routes.ts) |
| A2A 工作與 context | [a2a/server.ts](../../container/runner/src/a2a/server.ts) |
| 已驗證 cwd 與操作知識 | [operational-resource-loader.ts](../../container/runner/src/operational-resource-loader.ts) |

## SDK 組裝範例

以下是嵌入 SDK 的獨立 ESM 範例，不是完整的平台 HTTP handler。執行位置須能解析已安裝的 SDK。`WORKSPACE_DIR` 須是已存在的使用者目錄，`AGENT_DIR` 須是可信任的代理人配置；模型以 `MODEL_PROVIDER`、`MODEL_ID`、`MODEL_API_KEY` 選定。這個範例使用記憶體歷史；正式 Runner 則保存 JSONL。

```javascript
import fs from 'node:fs/promises';
import path from 'node:path';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import {
  ModelRuntime, SessionManager, SettingsManager,
  DefaultResourceLoader, createAgentSession,
} from '@earendil-works/pi-coding-agent';

const workspace = process.env.WORKSPACE_DIR;
const source = process.env.AGENT_DIR;
if (!workspace || !source) throw new Error('Workspace and Agent source are required');
const cwd = path.resolve(workspace);
const agentDir = path.resolve(source);
const provider = process.env.MODEL_PROVIDER;
const modelId = process.env.MODEL_ID;
const apiKey = process.env.MODEL_API_KEY;
if (!provider || !modelId || !apiKey) throw new Error('Model configuration is required');

const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
await modelRuntime.setRuntimeApiKey(provider, apiKey);
const model = modelRuntime.getModel(provider, modelId);
if (!model) throw new Error('Model is not registered in this SDK version');
const instructions = await fs.readFile(path.join(agentDir, 'AGENTS.md'), 'utf8');
const settingsManager = SettingsManager.inMemory();
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir, settingsManager,
  noContextFiles: true,
  agentsFilesOverride: () => ({
    agentsFiles: [{ path: path.join(agentDir, 'AGENTS.md'), content: instructions }],
  }),
  systemPrompt: '', appendSystemPrompt: [],
  noSkills: true, additionalSkillPaths: [path.join(agentDir, 'skills')],
  noPromptTemplates: true, noExtensions: true, noThemes: true,
  disabledBuiltinExtensions: ['mcp'],
});
await resourceLoader.reload();
const { session } = await createAgentSession({
  cwd, agentDir, modelRuntime, model, settingsManager, resourceLoader,
  sessionManager: SessionManager.inMemory(cwd),
  tools: ['read', 'write'],
});
const unsubscribe = session.subscribe(event => {
  if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});
try {
  await session.prompt('讀取本輪指定檔案，完成後把產出寫到目前使用者工作目錄。');
} finally {
  unsubscribe();
  session.dispose();
}
```

平台在這個組裝方式外，再加入 `SecureResourceLoader`、`OperationalResourceLoader`、平台工具、白名單、附件授權及 Run 控制。範例中的路徑與 API key 由宿主設定；產品 API 不得讓模型自行替換使用者綁定。地端 `baseUrl` 模型與自訂模型走平台 `model-loader.ts`，不能假設所有自訂 ID 都存在於 SDK 內建登錄。

Pi 1.8 的 `AgentSession.abort()` 會取消 SDK 的重試、壓縮和 Agent 迴圈，再等待 idle；發出取消不等於 Run 已停止，平台仍以執行鎖和 Run 紀錄確認。`getSessionStats()` 是整個 Session 已保存的統計，不是一次 `prompt()` 的用量。工具已有可確認的用量時使用工具結果 `usage`，不再透過 `appendUsage()` 重複填入；後者適合有明確模型歸屬、未由訊息或工具計入的獨立用量。

## 常用 API 與平台責任

| 操作 | SDK 用法 | 平台還要處理 |
|---|---|---|
| 建立／恢復歷史 | `SessionManager.create()`／`open()`；Runner 將此名稱 alias 為 `JsonlSessionManager` | 使用者、mode、儲存身分與 Session 所有權 |
| 執行與事件 | `session.subscribe()` 後 `await session.prompt()` | 一個 Session 一個 Run、期限、SSE 終態及錯誤映射 |
| 停止／壓縮 | `session.abort()`、`session.compact()` | 停止確認、鎖釋放與壓縮用量 |
| 工具 | `customTools` 註冊；`tools` 為名稱白名單，`excludeTools` 再排除 | 須把要啟用的自訂工具名稱放入白名單；授權不能只靠描述 |
| 分支／fork | 目前檔案的 `navigateTree()`；替換整個 Session 的 API 位於 `AgentSessionRuntime` | 平台尚未提供 fork API、UI 或快取共享契約，見 [09](09-fork-agents.md) |
| 結束 | 解除訂閱並 `dispose()` | 刪除持久資料不是 dispose；由平台 Session 刪除流程處理 |

新增 Agent 或 Skill 通常只修改配置，無須另寫一個 Agent Loop。只有新增平台級生命週期、工具能力或 Provider 行為時，才修改 Runner 的 SDK 組裝。AGENTS.md 的具體來源、更新時機與上傳檔案邊界見 [12](12-extensibility.md#agentsmd-與使用者工作目錄)。
