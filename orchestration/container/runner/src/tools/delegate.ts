/**
 * 自訂工具：delegate_agent
 *
 * 將任務委派給其他代理人（A2A）。
 * 透過 setAvailableAgents() 在啟動時注入可委派列表，
 * makeDelegateAgentTool(fromSessionId) 為每個 session 建立帶 closure 的工具實例。
 */
import { nanoid } from 'nanoid';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { ORCHESTRATOR_URL, A2A_SHARED_SECRET, AGENT_ID, DELEGATE_TIMEOUT_MS } from '../config.js';
import { agentLog } from '../logger.js';
import { getSessionAttachments } from '../session-manager.js';

// ── 可委派代理人清單快取（避免每次 delegate 前都呼叫 /a2a/agents）─────────────
let _agentListCache: Array<{ id: string }> = [];
let _agentListCachedAt = 0;
const AGENT_CACHE_TTL_MS = 60_000;

async function _fetchKnownAgents(): Promise<Array<{ id: string }>> {
  const now = Date.now();
  if (now - _agentListCachedAt < AGENT_CACHE_TTL_MS) return _agentListCache;
  try {
    const resp = await fetch(`${ORCHESTRATOR_URL}/a2a/agents`, {
      headers: A2A_SHARED_SECRET ? { 'X-A2A-Secret': A2A_SHARED_SECRET } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      _agentListCache = (await resp.json()) as Array<{ id: string }>;
      _agentListCachedAt = now;
    }
  } catch { /* network blip — keep stale cache */ }
  return _agentListCache;
}

export interface DelegateAgentInfo {
  id: string;
  name: string;
  description?: string;
}

let _agents: DelegateAgentInfo[] = [];

/** 啟動時由 index.ts 呼叫，注入可委派代理人列表 */
export function setAvailableAgents(agents: DelegateAgentInfo[]): void {
  _agents = agents;
}

export function makeDelegateAgentTool(fromSessionId: string): ToolDefinition {
  const listDesc = _agents.length > 0
    ? `\n\n目前可委派代理人：\n${_agents.map(a =>
        `  - ${a.id}${a.name !== a.id ? ` (${a.name})` : ''}${a.description ? `: ${a.description}` : ''}`
      ).join('\n')}`
    : '\n\n目前無可委派代理人（Orchestrator 不可用或尚未註冊）';

  return {
    name: 'delegate_agent',
    label: '委派給其他代理人',
    description: `將任務委派給指定的專業代理人，等待其完成後回傳結果。${listDesc}`,
    parameters: Type.Object({
      toAgentId: Type.String({
        description: `目標代理人 ID${_agents.length > 0 ? `（${_agents.map(a => a.id).join('/')}）` : ''}`,
      }),
      prompt: Type.String({ description: '要傳給目標代理人的任務描述，用繁體中文說明你希望他完成什麼' }),
      shareFileIds: Type.Optional(Type.Array(Type.String(), {
        description: '要同步給目標代理人的檔案 ID（Pi 端的 fileId）',
      })),
      timeoutMs: Type.Optional(Type.Number({ description: `等待逾時（毫秒），預設 ${DELEGATE_TIMEOUT_MS / 1000} 秒` })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const p = params as { toAgentId: string; prompt: string; shareFileIds?: string[]; timeoutMs?: number };
      const timeoutMs = p.timeoutMs ?? DELEGATE_TIMEOUT_MS;
      const text = (msg: string) => [{ type: 'text' as const, text: msg }];
      const preview = p.prompt.length > 80 ? p.prompt.slice(0, 80) + '...' : p.prompt;

      // ── Health pre-check：確認 Orchestrator 可達且目標代理人已註冊 ──────────
      const knownAgents = await _fetchKnownAgents();
      if (knownAgents.length > 0 && !knownAgents.some(a => a.id === p.toAgentId)) {
        agentLog('WARN', fromSessionId, `delegate:agent_not_found id=${p.toAgentId} known=[${knownAgents.map(a => a.id).join(',')}]`);
        return { content: text(`委派失敗：代理人 "${p.toAgentId}" 不存在或未啟動`), details: { isError: true } };
      }

      // 每次委派生成唯一 traceId，串接 orchestrator 全鏈 log
      const traceId = nanoid(8);
      agentLog('INFO', fromSessionId, `delegate:start to=${p.toAgentId} traceId=${traceId} prompt="${preview}"`);

      // 自動帶入當前 session 的附件 fileId
      const storedFileIds = getSessionAttachments(fromSessionId).map(a => a.fileId).filter(Boolean);
      const mergedFileIds = [...new Set([...(p.shareFileIds ?? []), ...storedFileIds])];

      try {
        // ── 使用 SSE 串流端點，即時轉傳子代理人的思考與工具進度 ────────────────
        const resp = await fetch(`${ORCHESTRATOR_URL}/a2a/call/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(A2A_SHARED_SECRET ? { 'X-A2A-Secret': A2A_SHARED_SECRET } : {}),
          },
          body: JSON.stringify({
            fromAgentId: AGENT_ID,
            fromSessionId,
            toAgentId: p.toAgentId,
            prompt: p.prompt,
            shareFileIds: mergedFileIds.length > 0 ? mergedFileIds : undefined,
            waitForResult: true,
            timeoutMs,
            traceId,
          }),
          // 同時使用 framework signal（使用者主動取消）和獨立 timeout signal，
          // 任一觸發都中止連線，避免 signal 無 timeout 時永久掛起
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs),
        });

        if (!resp.ok || !resp.body) {
          const body = await resp.text().catch(() => '');
          agentLog('WARN', fromSessionId, `delegate:fail to=${p.toAgentId} http=${resp.status}`);
          return { content: text(`委派失敗：HTTP ${resp.status} — ${body}`), details: { isError: true } };
        }

        // ── 解析 SSE 串流，把子代理人事件轉為 onUpdate 進度 ───────────────────
        const textParts: string[] = [];
        let usageData: any;
        let delegationError: string | null = null; // 記錄 delegation_error/agent_error/error 訊息
        const reader = (resp.body as any).getReader?.()
          ?? (await import('stream').then(({ Readable }) => Readable.fromWeb(resp.body as any)));

        if (reader && typeof reader.read === 'function') {
          // Web ReadableStream（Node 22 原生 fetch）
          const decoder = new TextDecoder();
          let buffer = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              try {
                const evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
                _handleDelegateEvent(evt, p.toAgentId, textParts, onUpdate);
                if (evt.type === 'done') usageData = (evt as any).usage;
                if (evt.type === 'delegation_error' || evt.type === 'agent_error' || evt.type === 'error') {
                  delegationError = String(evt.message ?? evt.errorMessage ?? '錯誤');
                }
              } catch { /* skip malformed */ }
            }
          }
        } else {
          // node-fetch / polyfill（Readable stream）
          const nodeStream = reader as NodeJS.ReadableStream;
          let buffer = '';
          await new Promise<void>((resolve, reject) => {
            nodeStream.on('data', (chunk: Buffer | string) => {
              buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
              const lines = buffer.split('\n');
              buffer = lines.pop() ?? '';
              for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                try {
                  const evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
                  _handleDelegateEvent(evt, p.toAgentId, textParts, onUpdate);
                  if (evt.type === 'done') usageData = (evt as any).usage;
                  if (evt.type === 'delegation_error' || evt.type === 'agent_error' || evt.type === 'error') {
                    delegationError = String(evt.message ?? evt.errorMessage ?? '錯誤');
                  }
                } catch { /* skip */ }
              }
            });
            nodeStream.on('end', resolve);
            nodeStream.on('error', reject);
          });
        }

        // 若收到 delegation_error，明確回傳錯誤（isError: true）讓主執行器知道委派失敗
        const result = textParts.join('');
        if (delegationError !== null) {
          agentLog('ERROR', fromSessionId, `delegate:error to=${p.toAgentId} traceId=${traceId} error="${delegationError}"`);
          // 若對話已有部分結果，附帶回傳；否則單純回傳錯誤
          const partialNote = result.trim() ? `\n\n部分結果：${result}` : '';
          return { content: text(`委派失敗：${delegationError}${partialNote}`), details: { isError: true } };
        }
        if (!result.trim()) {
          agentLog('WARN', fromSessionId, `delegate:empty to=${p.toAgentId}`);
          return { content: text('（代理人無回覆內容）'), details: { isError: false } };
        }
        const resultPreview = result.slice(0, 120);
        agentLog('INFO', fromSessionId,
          `delegate:done to=${p.toAgentId} traceId=${traceId} in=${usageData?.inputTokens ?? '-'} out=${usageData?.outputTokens ?? '-'} cost=${usageData?.totalCostUsd?.toFixed(6) ?? '-'} result="${resultPreview}${result.length > 120 ? '...' : ''}"`);
        return { content: text(result), details: {} };
      } catch (err: any) {
        agentLog('ERROR', fromSessionId, `delegate:exception to=${p.toAgentId} traceId=${traceId} err=${err.message}`);
        return { content: text(`委派例外：${err.message}`), details: { isError: true } };
      }
    },
  };
}

/** 將子代理人 SSE 事件轉為 onUpdate 進度文字（僅顯示有意義的事件）*/
function _handleDelegateEvent(
  evt: Record<string, unknown>,
  agentId: string,
  textParts: string[],
  onUpdate?: (result: any) => void,
): void {
  const tag = `[${agentId}]`;
  switch (evt.type) {
    case 'delegation_start':
      onUpdate?.({ content: [{ type: 'text', text: `啟動...` }] });
      break;
    case 'thinking_start':
      onUpdate?.({ content: [{ type: 'text', text: `💭 思考中...` }] });
      break;
    case 'tool_start':
      onUpdate?.({ content: [{ type: 'text', text: `🔧 ${evt.toolName}` }] });
      break;
    case 'tool_end': {
      const status = evt.isError ? '❌' : '✓';
      onUpdate?.({ content: [{ type: 'text', text: `${status} ${evt.toolName}` }] });
      break;
    }
    case 'text_delta':
      if (typeof evt.delta === 'string') textParts.push(evt.delta);
      break;
    case 'delegation_end':
      if (typeof evt.result === 'string') textParts.push(evt.result);
      break;
    case 'delegation_error':
    case 'agent_error':
    case 'error':
      onUpdate?.({ content: [{ type: 'text', text: `⚠️ ${evt.message ?? evt.errorMessage ?? '錯誤'}` }] });
      break;
  }
}
