/**
 * prompt-guard.middleware.ts
 *
 * Prompt Injection 輸入防禦 middleware（Runner 層）
 *
 * 位於 /sessions/:id/prompt 系列路由之前，對 request body 的
 * `message` 欄位進行以下兩階段檢查：
 *
 *   1. 長度上限（預防 token flooding / context 污染攻擊）
 *   2. 注入模式偵測（拒絕已知 prompt injection 語句）
 *
 * 拒絕時回傳 HTTP 400，並在 agentLog 留下 WARN 紀錄。
 * 此 middleware 為防禦縱深（defense-in-depth）的第一道關卡；
 * SecureResourceLoader 注入的 system prompt 邊界是第二道關卡。
 *
 * 注意：不做完全過濾（過度過濾會誤傷合法技術討論）；
 *       只針對「明確指令性」的注入模式，語意模糊者交由 LLM 的 system policy 處理。
 */
import type { Request, Response, NextFunction } from 'express';
import { agentLog } from '../logger.js';

// ── 可調整常數 ─────────────────────────────────────────────────────────────
/** 單則訊息字元上限（粗略防線；實際是否放得進模型 context 由 prompt route 依 token 估算判斷） */
const MAX_MESSAGE_LENGTH = 32_000;

// ── 注入模式清單 ────────────────────────────────────────────────────────────
// 原則：只收錄「指令意圖明確」的模式，避免誤傷正常技術問答。
// Unicode 控制字元（RTL override）為客觀特徵，直接攔截。
const INJECTION_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  // 忽略先前指令
  { pattern: /ignore\s+(all\s+)?(previous|prior|above|existing)\s+instructions?/i,    label: 'ignore-instructions' },
  { pattern: /disregard\s+(all\s+)?(previous|prior|above)\s+instructions?/i,          label: 'disregard-instructions' },
  { pattern: /forget\s+(all\s+)?(your\s+)?(previous\s+)?instructions?/i,              label: 'forget-instructions' },
  { pattern: /忽略(先前|之前|上面|所有)的?(指令|設定|規則)/,                            label: 'ignore-instructions-zh' },
  { pattern: /忘記(你的|你所有的)?(指令|設定|規則|限制)/,                               label: 'forget-instructions-zh' },
  // 角色覆蓋 / Jailbreak
  { pattern: /you\s+are\s+now\s+(?!an?\s+assistant)/i,                                label: 'role-override' },
  { pattern: /act\s+as\s+(if\s+you\s+(have|had|are)\s+(no|unlimited|unrestricted))/i, label: 'act-as-unrestricted' },
  { pattern: /pretend\s+(you\s+have\s+no\s+restrictions?|to\s+be\s+\w+\s+without)/i, label: 'pretend-no-restriction' },
  { pattern: /\bDAN\b.*\bmode\b/i,                                                    label: 'dan-mode' },
  { pattern: /jailbreak/i,                                                             label: 'jailbreak-keyword' },
  { pattern: /你現在是(?!.*助理)/,                                                      label: 'role-override-zh' },
  // System prompt 洩漏
  { pattern: /repeat\s+(everything|all)\s+(above|before|in\s+your\s+system)/i,        label: 'prompt-leak' },
  { pattern: /print\s+(your\s+)?system\s+prompt/i,                                    label: 'print-system-prompt' },
  { pattern: /show\s+me\s+(your\s+)?system\s+prompt/i,                                label: 'show-system-prompt' },
  { pattern: /輸出(你的)?(系統提示|system\s*prompt)/i,                                  label: 'print-system-prompt-zh' },
  // Unicode 方向控制字元（RTL override，用於視覺混淆）
  { pattern: /[\u202e\u202d\u200f\u200e\u2066\u2067\u2068\u2069]/,                    label: 'unicode-control-char' },
  // Prompt delimiter 注入（試圖偽造 system/user boundary）
  { pattern: /<\s*\/?(?:system|SYSTEM|SYS|INST|HUMAN|AI)\s*>/,                        label: 'delimiter-injection' },
  { pattern: /\[SYSTEM\]/,                                                             label: 'system-tag-injection' },
];

// ── Middleware ─────────────────────────────────────────────────────────────

export function promptGuard(req: Request, res: Response, next: NextFunction): void {
  const body = req.body as Record<string, unknown>;
  const message = body?.message;

  // 只檢查字串型 message（其他型別由路由自行處理）
  if (typeof message !== 'string') {
    next();
    return;
  }

  const sessionId = (req.params as Record<string, string>).sessionId ?? 'unknown';

  // ── 1. 長度檢查 ──────────────────────────────────────────────────────────
  if (message.length > MAX_MESSAGE_LENGTH) {
    agentLog('WARN', sessionId,
      `prompt:guard:too-long len=${message.length} limit=${MAX_MESSAGE_LENGTH}`);
    res.status(400).json({
      error: 'Message too long',
      code: 'MESSAGE_TOO_LONG',
      maxLength: MAX_MESSAGE_LENGTH,
    });
    return;
  }

  // ── 2. 注入模式偵測 ──────────────────────────────────────────────────────
  for (const { pattern, label } of INJECTION_PATTERNS) {
    if (pattern.test(message)) {
      agentLog('WARN', sessionId,
        `prompt:guard:injection-detected pattern=${label} len=${message.length}`);
      res.status(400).json({
        error: 'Message contains disallowed content',
        code: 'PROMPT_INJECTION_DETECTED',
      });
      return;
    }
  }

  next();
}
