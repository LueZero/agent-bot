/**
 * Agent Runner — HTTP Server（Bootstrap Only）
 *
 * 本檔案只負責：環境初始化、路由掛載、app.listen。
 * 所有業務邏輯已依 MVC 拆分至以下模組：
 *
 *   config.ts                        基礎架構 env 常數
 *   logger.ts                        agentLog
 *   agent-config.ts                  AgentConfig（由 agent.json 驅動）
 *   model-loader.ts                  buildAuthStorage / loadModel
 *   session-manager.ts               Session 生命週期
 *   utils/content.ts                 extractText / sumUsage 等純函式
 *   services/prompt-lock.service.ts  Session 並發保護狀態
 *   controllers/prompt.controller.ts handleEvent 事件分發
 *   routes/session.routes.ts         Session CRUD
 *   routes/workspace.routes.ts       Workspace 檔案操作
 *   routes/prompt.routes.ts          Prompt / Steer / FollowUp
 *   tools/loader.ts                  自訂工具載入
 *
 * Endpoints:
 *   GET  /health
 *   POST /sessions
 *   DELETE /sessions/:id
 *   POST /sessions/:id/abort
 *   GET  /sessions/:id
 *   GET  /sessions/:id/messages
 *   GET  /sessions/:id/workspace
 *   GET  /sessions/:id/workspace/*
 *   POST /sessions/:id/prompt/stream   (SSE)
 *   POST /sessions/:id/prompt          (A2A 同步)
 *   POST /sessions/:id/compact/stream  (SSE)
 *   POST /sessions/:id/steer
 *   POST /sessions/:id/follow-up
 *   GET  /agent/prompts
 */

import express from 'express';
import fs from 'fs/promises';

import {
  PORT, AGENT_ID, AGENT_DIR, ORCHESTRATOR_URL,
  setOrchestratorUrl,
} from './config.js';
import { loadAgentConfig } from './agent-config.js';
import { buildAuthStorage, buildModelRegistry, loadModel, PI_AUTH_PATH } from './model-loader.js';
import { makeDelegateAgentTool, makeDelegateParallelTool } from './tools/delegate.js';
import { makeListAgentsTool } from './tools/list-agents.js';
import { makeDelegateStatusTool } from './tools/delegate-status.js';
import { makeLinkFileTool } from './tools/link-file.js';
import { getSessionDelegationCapability, initSessionManager } from './session-manager.js';
import { createSessionRouter } from './routes/session.routes.js';
import { createWorkspaceRouter } from './routes/workspace.routes.js';
import { createPromptRouter } from './routes/prompt.routes.js';
import { promptGuard } from './middleware/prompt-guard.middleware.js';
import { runnerAuth } from './middleware/runner-auth.middleware.js';
import { isValidSessionId } from './utils/session-id.js';
import { buildRunnerA2ACardJson, buildRunnerA2ARouter } from './a2a/server.js';
import { PersistentTaskStore } from './a2a/task-store.js';

// ── 啟動初始化 ────────────────────────────────────────────────────────────────

// 1. Agent 設定（agent.json → provider / model / tools）
const agentConfig = await loadAgentConfig();

// 2. Docker localhost 自動改寫（容器內找不到 host 的 localhost）
{
  const rawUrl = ORCHESTRATOR_URL;
  if (rawUrl.includes('localhost')) {
    const inDocker = await fs.access('/.dockerenv').then(() => true).catch(() => false);
    if (inDocker) {
      setOrchestratorUrl(rawUrl.replace(/localhost/g, 'host.docker.internal'));
      console.log(`[runner:${AGENT_ID}] Docker mode: orchestrator → ${ORCHESTRATOR_URL}`);
    }
  }
}

// 3. Model / Auth / Registry（供 SessionManager fallback 使用；實際每個 session 會重新從磁碟載入）
const authStorage   = buildAuthStorage(agentConfig);
const modelRegistry = buildModelRegistry(authStorage);
const model         = loadModel(agentConfig, modelRegistry);

// 4. Session Manager 注入依賴
// globalTools 已移至 session-manager.ts createSession() 內每次重新載入，
// 所以這裡只注入不需要重載的 per-session 基礎工具。
initSessionManager({
  agentConfig,
  model,
  authStorage,
  modelRegistry,
  sourceAgentDir: AGENT_DIR,
  makeToolsForSession: (sessionId, userId, mode, delegation) => [
    ...(mode === 'delegated'
      ? [makeDelegateStatusTool(userId)]
      : mode === 'direct' && delegation.enabled
        ? [
            makeListAgentsTool(sessionId, () => getSessionDelegationCapability(sessionId)),
            makeDelegateAgentTool(sessionId, () => getSessionDelegationCapability(sessionId)),
            ...(delegation.maxParallel >= 2
              ? [makeDelegateParallelTool(sessionId, () => getSessionDelegationCapability(sessionId), delegation.maxParallel)]
              : []),
          ]
        : []),
    makeLinkFileTool(userId),
  ],
});

// ── HTTP Server ───────────────────────────────────────────────────────────────

const app = express();
app.use(runnerAuth);
app.use(express.json({ limit: '8mb' }));
app.use('/sessions/:sessionId', (req, res, next) => {
  if (!isValidSessionId(req.params.sessionId)) {
    return res.status(400).json({ error: 'Invalid sessionId' });
  }
  next();
});

// Prompt Injection 防禦：在所有 prompt 操作路由之前套用
app.use('/sessions/:sessionId/prompt', promptGuard);
app.use('/sessions/:sessionId/steer', promptGuard);
app.use('/sessions/:sessionId/follow-up', promptGuard);

// /agent/prompts 需要知道 agentDir，透過 res.locals 傳入
app.use((_, res, next) => { res.locals.agentDir = AGENT_DIR; next(); });

const a2aTaskStore = new PersistentTaskStore();
await a2aTaskStore.ready;
const a2aRouter = buildRunnerA2ARouter(a2aTaskStore, `http://127.0.0.1:${PORT}`, AGENT_ID, agentConfig);

app.use(createSessionRouter({ cleanupA2ATasks: a2aRouter.cleanupSession }));
app.use(createWorkspaceRouter());
app.use(createPromptRouter({ agentConfig }));

app.get('/.well-known/agent-card.json', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(buildRunnerA2ACardJson(`${req.protocol}://${req.get('host')}`, AGENT_ID, agentConfig));
});
app.use('/a2a', a2aRouter);

// ── Listen ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  // 地端模型（baseUrl 存在）不需 OAuth；雲端模型才查詢對應 provider 的登入狀態
  const authLine = agentConfig.baseUrl
    ? '✓ local model (provider auth not required)'
    : (() => {
        const auth = authStorage.getAuthStatus(agentConfig.provider);
        return auth.configured ? `✓ ${auth.source}` : `✗ not configured (run pi login for ${agentConfig.provider})`;
      })();
  console.log(`[runner:${AGENT_ID}] listening :${PORT}`);
  console.log(`  model:    ${agentConfig.provider}/${agentConfig.model}${agentConfig.baseUrl ? ` → ${agentConfig.baseUrl}` : ''}`);
  console.log(`  auth:     ${authLine}`);
  console.log(`  tools:    ${agentConfig.tools?.join(', ') ?? '(built-ins)'}`);
  console.log(`  authPath: ${PI_AUTH_PATH}`);
});
