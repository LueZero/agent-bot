/**
 * storage.ts — nanoclaw-pi-web
 * 集中管理 localStorage key，避免硬編碼散落各處
 *
 * localStorage 以 origin 隔離，pi-web (port 5174) 與 nanoclaw-web (port 5173)
 * 各自獨立，不需要加命名空間前綴。
 */

export const STORAGE_KEYS = {
  /** 會員 JWT token */
  memberToken: 'token',
  /** API key（WebSocket 認證 fallback） */
  apiKey: 'apikey',
  /** UI 主題偏好 */
  theme: 'theme',
  /** ChatPage 最後選擇的 agent ID */
  chatAgentId: 'chat_agent_id',
  /** ChatPage 最後使用的 session ID */
  chatSessionId: 'chat_session_id',
} as const

export type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS]

/** 取得 localStorage 值，不存在時回傳預設值 */
export function getStorage(key: StorageKey, defaultValue = ''): string {
  return localStorage.getItem(key) ?? defaultValue
}

/** 設定 localStorage 值 */
export function setStorage(key: StorageKey, value: string): void {
  localStorage.setItem(key, value)
}

/** 刪除 localStorage 值 */
export function removeStorage(key: StorageKey): void {
  localStorage.removeItem(key)
}
