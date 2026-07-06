/**
 * nanoclaw-pi  主進入點
 *
 * 啟動 HTTP 伺服器，初始化所有子系統：
 *   - AgentRegistry    (掃描 agents/ 目錄)
 *   - SessionStore     (持久化會話記錄)
 *   - FileService      (檔案上傳 / 下載 / 共享)
 *   - A2A Router       (本機 + 跨主機代理人呼叫)
 *
 * 代理人訊息直接透過 HTTP 代理到各 agent runner 服務（不再使用 Docker ContainerPool）
 */

import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { httpLog, LOGS_DIR } from './logger.js';

import { WebSocketServer, WebSocket } from 'ws';
import { AgentRegistry } from './orchestrator/agent-registry.js';
import { A2ARouter } from './orchestrator/a2a-router.js';
import { SessionStore } from './session/session-store.js';
import { FileService } from './files/file-service.js';
import { buildAgentsRouter } from './routes/agents.js';
import { buildSessionsRouter } from './routes/sessions.js';
import { buildMessagesRouter } from './routes/messages.js';
import { buildFilesRouter } from './routes/files.js';
import { buildA2ARouter } from './routes/a2a.js';
import { authRouter } from './routes/auth.js';
import { authMiddleware } from './middleware/auth.js';
import { buildComposeRouter, adminOnlyMiddleware } from './routes/compose.js';
import { buildTasksRouter } from './routes/tasks.js';
import { PgTaskStore } from './scheduler/task-store.js';
import { TaskScheduler } from './scheduler/task-scheduler.js';
import { HOST, PORT, SESSION_ROOT, UPLOAD_ROOT, API_KEY } from './config.js';
import { assertProductionSecrets } from './config.js';
import { PG_CONFIG, PG_ENABLED } from './config.js';
import { buildInsightsRouter } from './routes/insights.js';
import { InsightStore } from './services/insight-store.js';
import { InsightAnalyzer } from './services/insight-analyzer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function bootstrap() {
  // ── 生產環境密鑰安全驗證（最優先執行）────────────────────────────────────
  assertProductionSecrets();

  // ── 確保必要目錄存在 ─────────────────────────────────────────────────────
  await fs.mkdir(SESSION_ROOT, { recursive: true });
  await fs.mkdir(UPLOAD_ROOT, { recursive: true });
  // LOGS_DIR 由 logger.ts 模組載入時同步建立
  await fs.mkdir(LOGS_DIR, { recursive: true }); // 確保 mkdir 前置作業完成

  // ── 初始化子系統 ─────────────────────────────────────────────────────────
  const agentRegistry = new AgentRegistry();
  await agentRegistry.load();

  const sessionStore = new SessionStore();
  await sessionStore.init();

  const fileService = new FileService();
  const a2aRouter = new A2ARouter(agentRegistry, sessionStore);

  // ── 任務排程子系統（需 PG_URL）──────────────────────────────────────────
  let taskStore: PgTaskStore | null = null;
  let taskScheduler: TaskScheduler | null = null;
  let insightStore: InsightStore | null = null;
  const insightAnalyzer = new InsightAnalyzer();
  if (PG_ENABLED) {
    taskStore = new PgTaskStore(PG_CONFIG);
    taskScheduler = new TaskScheduler(taskStore, agentRegistry, sessionStore);
    await taskScheduler.start();
    insightStore = new InsightStore();
    console.log(`[nanoclaw-pi] Scheduler + Insight initialized (DB: ${PG_CONFIG.host}:${PG_CONFIG.port}/${PG_CONFIG.database})`);
  } else {
    console.warn('[nanoclaw-pi] DB_HOST not set — task scheduler & insight store disabled');
  }

  // ── Express 應用 ─────────────────────────────────────────────────────────
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '4mb' }));

  // ── Rate Limiting ─────────────────────────────────────────────────────────
  // 全域：每 15 分鐘最多 300 請求（防止 DoS 基本保護）
  app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later', code: 'RATE_LIMITED' },
  }));
  // /auth/token 嚴格限制：每 15 分鐘最多 15 次（防暴力破解 API Key）
  app.use('/auth/token', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts', code: 'AUTH_RATE_LIMITED' },
  }));

  // HTTP 請求日誌（寫入 logs/http.log，4xx/5xx 同時輸出 stdout）
  // 注意：req.url 會被 Express sub-router 修改為相對路徑，須用 req.originalUrl 記錄完整路徑
  app.use((req, res, next) => {
    const start = Date.now();
    const originalUrl = req.originalUrl;
    res.on('finish', () => {
      httpLog.request(req.method, originalUrl, res.statusCode, Date.now() - start);
    });
    next();
  });

  // 健康檢查（不需鑑權）
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', ts: Date.now() });
  });

  // Auth（不需鑑權，用來取得 JWT）
  app.use('/auth', authRouter);

  // 讓路由可以透過 req.app 存取核心服務
  (app as any)._agentRegistry = agentRegistry;

  // API 路由
  app.use('/api/agents', authMiddleware, buildAgentsRouter(agentRegistry));
  app.use('/api/sessions', authMiddleware, buildSessionsRouter(sessionStore, fileService));
  app.use('/api/messages', authMiddleware, buildMessagesRouter(sessionStore, fileService));
  app.use('/api/files', authMiddleware, buildFilesRouter(fileService));
  // A2A 路由（不使用 JWT，使用 X-A2A-Secret）
  app.use('/a2a', buildA2ARouter(a2aRouter, sessionStore, fileService));
  (app as any)._a2aRouter = a2aRouter;
  // Compose 控制 API（管理員限定）
  app.use('/api/compose', authMiddleware, adminOnlyMiddleware, buildComposeRouter());

  // 任務排程 API（需 PG_URL）
  if (taskStore && taskScheduler) {
    app.use('/api/tasks', authMiddleware, buildTasksRouter(taskStore, taskScheduler));
  }

  // 對話洞察 + 排行榜 API（需 PG_URL）
  if (insightStore) {
    app.use('/api', authMiddleware, buildInsightsRouter(insightStore, insightAnalyzer, sessionStore, agentRegistry));
  }

  // 靜態前端（若有）
  const publicDir = path.resolve(__dirname, '..', 'public');
  try {
    await fs.access(publicDir);
    app.use(express.static(publicDir));
  } catch {
    // 沒有 public 目錄，略過
  }

  // ── HTTP 伺服器 ───────────────────────────────────────────────────────────
  const httpServer = createServer(app);

  // ── WebSocket 伺服器（/api/ws）────────────────────────────────────────────
  // 前端用於維持連線狀態（wsConnected）及未來即時推播；
  // 透過應用層 ping/pong 防止代理或防火牆因閒置中斷連線
  const wss = new WebSocketServer({ server: httpServer, path: '/api/ws' });
  wss.on('connection', (ws: WebSocket, req) => {
    const url = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`);
    const clientKey = url.searchParams.get('apiKey') ?? '';
    // API_KEY 未設定（開發模式）或匹配時放行，否則拒絕
    if (API_KEY && clientKey !== API_KEY) {
      ws.close(4401, 'Unauthorized');
      return;
    }

    // 每 25 秒送出 ping，防止閒置斷線
    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      }
    }, 25_000);

    ws.on('message', (data: Buffer | string) => {
      try {
        const msg = JSON.parse(data.toString()) as { type: string };
        if (msg.type === 'pong') return; // 客戶端回應 ping，連線存活
      } catch { /* ignore non-JSON */ }
    });

    ws.on('close', () => clearInterval(pingTimer));
    ws.on('error', () => clearInterval(pingTimer));

    // 送出連線確認（前端接收後設 wsConnected = true）
    ws.send(JSON.stringify({ type: 'connected', ts: Date.now() }));
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(`[nanoclaw-pi] Orchestrator running at http://${HOST}:${PORT}`);
    console.log(`  Agents loaded: ${agentRegistry.list().map((a) => a.id).join(', ')}`);
  });

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[nanoclaw-pi] Port ${PORT} already in use, retrying in 3s...`);
      setTimeout(() => httpServer.listen(PORT, HOST), 3000);
    } else {
      console.error('[nanoclaw-pi] Server error:', err);
      process.exit(1);
    }
  });

  // ── Graceful shutdown ────────────────────────────────────────────────────
  const shutdown = () => {
    console.log('[nanoclaw-pi] Shutting down...');
    taskScheduler?.stop();
    taskStore?.close().catch(() => {});
    httpServer.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('[nanoclaw-pi] Fatal startup error:', err);
  process.exit(1);
});
