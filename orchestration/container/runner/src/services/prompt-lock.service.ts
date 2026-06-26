/**
 * Session 並發保護服務
 *
 * `agent_end` 事件觸發後 session.prompt() 仍可能尚未 resolve（底層清理延遲），
 * 若在此窗口期收到新請求，library 會拋出 "Agent is already processing"。
 * 以此 Set 追蹤進行中的 session，在 SSE headers 送出前就回傳 HTTP 409，
 * 讓 caller 可用 steer/followUp 排隊或稍後重試。
 */
export const promptProcessingLock = new Set<string>();
export const promptAborters = new Map<string, (reason?: string) => Promise<void>>();
