/**
 * 型別定義
 *
 * 涵蓋代理人、會話、容器、檔案共享、A2A 協議所有核心型別。
 */

// ── Agent Definition ───────────────────────────────────────────────────────

/** 代理人工具白名單 */
export type BuiltinTool = 'read' | 'bash' | 'edit' | 'write' | 'grep' | 'find' | 'ls';

/** 代理人設定（來自 agents/<name>/agent.json） */
export interface AgentDefinition {
  /** 唯一識別符 */
  id: string;
  /** 顯示名稱 */
  name: string;
  /** 說明 */
  description: string;
  /** 使用的 Docker image（預設繼承全域 CONTAINER_IMAGE） */
  image?: string;
  /** 開啟的內建工具 */
  tools?: BuiltinTool[];
  /** 停用的工具 */
  excludeTools?: string[];
  /** 預設 LLM 提供者 */
  provider?: string;
  /** 預設 LLM 模型 */
  model?: string;
  /** 思考強度 */
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  /** 可額外 mount 的技能目錄（host path → container path） */
  skillsMounts?: Record<string, string>;
  /** 是否允許代理人被 A2A 呼叫 */
  a2aEnabled?: boolean;
  /** 代理人是否可在直接 Session 中發起委派 */
  delegation?: {
    enabled: boolean;
    allowedTargets?: string[];
    maxParallel?: number;
  };
  /** delegated Session 是否可載入 pi-subagents */
  allowSubagentWhenDelegated?: boolean;
  /**
   * 代理人 HTTP 端點（獨立 agent runner 的 URL）。
   * 設定後 orchestrator 將直接代理 session/訊息到此端點，無需 Docker 容器管理。
   * @example "http://localhost:3001"
   */
  endpoint?: string;
  /** 模型 Context Window 大小（tokens）；從 agent.json 直接傳至前台供 token 用量顯示 */
  contextWindow?: number;
  /**
   * 代理人所在 Orchestrator；若與自身位址相符，登錄時改用本機 endpoint。
   * @example "http://worker-host:9000"
   */
  remoteOrchestrator?: string;
  /**
   * 遠端 worker 上的代理人 ID。
   * 不填則預設與本機 agent ID 相同。
   */
  remoteAgentId?: string;
}

// ── Session ────────────────────────────────────────────────────────────────

/** 會話狀態；deleting = 已受理刪除、仍在清理各端資料，不接受新工作。 */
export type SessionStatus = 'active' | 'idle' | 'archived' | 'deleting';

/** Pending cleanup of a session tree; kept on the deleted root until every Runner and remote node confirms. */
export interface SessionDeletion {
  requestedAt: number;
  attempts: number;
  lastAttemptAt?: number;
  failures?: string[];
}

/** 會話記錄 */
export interface SessionRecord {
  sessionId: string;
  userId: string;
  agentId: string;
  createdAt: number;
  lastActivityAt: number;
  status: SessionStatus;
  /** 直接 Session 可委派；delegated Session 不可再委派。 */
  mode: 'direct' | 'delegated' | 'legacy';
  parentSessionId?: string;
  parentAgentId?: string;
  /** 既有共用 ID 的委派記錄，升級後以唯讀方式保留。 */
  legacySharedSession?: boolean;
  /** 對話輪次計數 */
  turnCount: number;
  /** 累積 token 使用量 */
  tokenUsage: TokenUsage;
  /**
   * 代理人 HTTP 端點（建立 session 時儲存，之後直接代理訊息用）。
   */
  agentEndpoint?: string;
  /**
   * 跨主機代理人：若設定，表示此 session 實際運行在遠端 worker。
   */
  remoteOrchestrator?: string;
  /**
   * 跨主機委派子 Session：發起委派的來源 Orchestrator。
   * 閒置清理前向它確認父 Session 是否仍存在。
   */
  originOrchestrator?: string;
  /** 刪除清理進度（只記錄在被刪除的根記錄上）。 */
  deletion?: SessionDeletion;
}

// ── Scheduler ──────────────────────────────────────────────────────────────

/** 排程任務類型 */
export type ScheduleType = 'cron' | 'once' | 'manual';

/** 排程任務狀態 */
export type TaskStatus = 'active' | 'pending' | 'paused' | 'done' | 'cancelled';

/** 任務執行狀態 */
export type TaskRunStatus = 'queued' | 'running' | 'done' | 'failed' | 'timeout' | 'aborted';

/** 排程任務定義（對應 scheduled_task 表） */
export interface ScheduledTask {
  id: string;
  ownerUserId?: string;
  ownerUserKey: string;
  agentId: string;
  agentFolder: string;
  prompt: string;
  scheduleType: ScheduleType;
  scheduleCron?: string;
  runAt?: Date;
  status: TaskStatus;
  maxRetry: number;
  timeoutSec: number;
  tags: string[];
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/** 任務執行記錄（對應 task_run 表） */
export interface TaskRun {
  id: string;
  taskId: string;
  sessionId?: string;
  status: TaskRunStatus;
  retryCount: number;
  result?: string;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  triggeredAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
}

/** 建立任務 DTO */
export interface CreateTaskDto {
  agentId: string;
  agentFolder: string;
  prompt: string;
  scheduleType: ScheduleType;
  scheduleCron?: string;
  runAt?: string; // ISO 字串
  maxRetry?: number;
  timeoutSec?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalCostUsd: number;
}

// ── Container ──────────────────────────────────────────────────────────────

/** 容器生命週期狀態 */
export type ContainerStatus =
  | 'starting'
  | 'running'
  | 'busy'
  | 'idle'
  | 'stopping'
  | 'stopped'
  | 'error';

/** 執行中容器的描述子 */
export interface ContainerDescriptor {
  containerId: string;
  sessionId: string;
  userId: string;
  agentId: string;
  status: ContainerStatus;
  startedAt: number;
  lastUsedAt: number;
  /** 容器內 HTTP runner 監聽的 port（宿主機 port） */
  hostPort: number;
}

// ── Messages ───────────────────────────────────────────────────────────────

/** 送至代理人的請求 */
export interface AgentMessageRequest {
  /** 所屬會話 ID（不存在則建立新會話） */
  sessionId?: string;
  /** 送給哪個代理人 */
  agentId: string;
  /** 使用者 ID */
  userId: string;
  /** 訊息內容 */
  message: string;
  /** 隨附的檔案 ID（由 file service 上傳後取得） */
  attachmentIds?: string[];
  /** 覆蓋模型 */
  modelOverride?: string;
}

/** 來自代理人的串流回應事件 */
export type AgentStreamEvent =
  | { type: 'text_delta'; delta: string; sessionId: string }
  | { type: 'thinking_delta'; delta: string; sessionId: string }
  | { type: 'tool_start'; toolName: string; sessionId: string }
  | { type: 'tool_end'; toolName: string; isError: boolean; sessionId: string }
  | { type: 'compaction_start'; reason: 'threshold' | 'overflow' | 'manual'; sessionId: string }
  | {
      type: 'compaction_end'; summary: string; tokensBefore: number; tokensAfter?: number;
      errorMessage?: string;
      aborted?: boolean; willRetry?: boolean; sessionId: string;
    }
  /**
   * 每輪 AI 回應完成後注入；tokens 來自 Runner 的 contextInputTokens，不是累積 usage。
   * 前端可用此事件顯示 context 用量進度條，在溢出前提醒使用者。
   */
  | { type: 'context_usage'; tokens: number; contextWindow: number; percent: number; sessionId: string }
  | {
      type: 'done'; sessionId: string; usage: TokenUsage;
      contextInputTokens?: number;
      contextWindow?: number;
      contextBudget?: {
        contextWindow: number; usedTokens: number; reservedTokens: number; usableTokens: number;
      };
      taskBudget?: {
        mode: 'execution' | 'analysis' | 'design';
        turns: number; maxTurns: number;
        toolCalls: number; maxToolCalls: number;
        stopReason?: string;
      };
      paused?: boolean;
      continuation?: { canContinue: boolean; reason: string; instruction: string };
    }
  | { type: 'error'; message: string; sessionId: string };

// ── File Service ───────────────────────────────────────────────────────────

/** 已上傳檔案的描述子 */
export interface UploadedFile {
  fileId: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: string;
  /** 相對於 UPLOAD_ROOT 的儲存路徑 */
  storagePath: string;
  uploadedAt: number;
  /** 是否公開共享（所有 session 都可存取） */
  isShared: boolean;
  /** 若非公開則只有這些 sessionId 可存取 */
  accessSessions?: string[];
  sha256?: string;
  source?: { sessionId: string; runId: string; agentId: string; path: string };
  /** Platform-created delegation copy; removed once none of its accessSessions exists on this node. */
  sessionBound?: boolean;
}

export interface DelegationArtifact {
  fileId: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  containerPath: string;
  sourcePath: string;
}

// ── Agent-to-Agent (A2A) ───────────────────────────────────────────────────

/** A2A 呼叫請求（本機或跨主機） */
export interface A2ARequest {
  executionPolicy?: unknown;
  /** 來源代理人 ID */
  fromAgentId: string;
  /** 來源代理人的父 Session ID。 */
  fromSessionId: string;
  /** 由來源 Orchestrator 建立並沿跨主機路由固定傳遞的子 Session ID。 */
  childSessionId?: string;
  /** 父 Session 的 Agent ID。 */
  parentAgentId?: string;
  /** 跨主機只允許轉送一次，接收端不得再次轉送。 */
  remoteForwarded?: boolean;
  /** 跨主機轉送時，來源 Orchestrator 的 base URL（由已驗證的 X-A2A-Origin 取得）。 */
  originOrchestrator?: string;
  /** 目標代理人 ID */
  toAgentId: string;
  /** 任務提示 */
  prompt: string;
  /**
   * 經 A2A 驗證後由接收端路由填入的原始使用者 ID。
   * 不接受模型或一般 API 呼叫方直接決定此值。
   */
  forwardedUserId?: string;
  /**
   * 委派時要同步給目標代理人的附件 fileId 陣列（Pi 端的 localFileId）。
   * A2ARouter 會自動上傳到目標代理人的 session 後再發起委派。
   */
  shareFileIds?: string[];
  /**
   * shareFileIds 處理完後填入的已解析附件（含容器路徑）。
   * 由 a2a.ts 路由在 shareFileIds 同步完成後填入，A2ARouter 直接帶給 runner。
   */
  resolvedAttachments?: Array<{
    fileId: string;
    containerPath: string;
    originalName: string;
    mimeType: string;
  }>;
  /** 是否等待結果（同步）；false = fire-and-forget */
  waitForResult: boolean;
  /** 逾時毫秒（waitForResult=true 時生效） */
  timeoutMs?: number;
  /**
   * 分散式追蹤 ID，由最上層呼叫方生成並沿整個委派鏈傳遞。
   * 用於在 log 中串接 main → sub-agent 的完整呼叫路徑。
   */
  traceId?: string;
  runId?: string;
  parentRunId?: string;
  deadlineAt?: number;
}

/** A2A 呼叫結果 */
export interface A2AResult {
  policy?: import('./utils/execution-policy.js').ExecutionPolicy;
  policyRevision?: string;
  localPolicyRevision?: string;
  errorPhase?: string;
  callId: string;
  fromAgentId: string;
  fromSessionId?: string;
  toAgentId: string;
  status: 'pending' | 'running' | 'done' | 'error';
  result?: string;
  errorMessage?: string;
  errorCode?: string;
  runId?: string;
  childSessionId?: string;
  artifacts?: DelegationArtifact[];
  /** 本次委派期間子代理人工作區有變動、但未列入 delegate_status.artifacts 的檔案（未交付）。 */
  undeliveredFiles?: string[];
  startedAt: number;
  finishedAt?: number;
  usage?: TokenUsage;
}

// ── Orchestrator Registry ──────────────────────────────────────────────────

/** 已知的遠端 orchestrator 節點 */
export interface RemoteNode {
  nodeId: string;
  baseUrl: string;
  /** 該節點可處理哪些 agentId */
  agentIds: string[];
  lastSeenAt: number;
  healthy: boolean;
}
