/**
 * 主進入點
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
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { httpLog, LOGS_DIR } from './logger.js';

import { WebSocketServer, WebSocket } from 'ws';
import { AgentRegistry } from './orchestrator/agent-registry.js';
import { A2AClient } from './a2a/client.js';
import { SessionStore } from './session/session-store.js';
import { FileService } from './files/file-service.js';
import { DOWNLOAD_PATH, externalDownloadRouter } from './files/external-download.js';
import { assertStorageRoot } from './files/shared-storage.js';
import { STORAGE_DOMAIN_ID } from './config.js';
import { buildAgentsRouter } from './routes/agents.js';
import { buildSessionsRouter, reconcileRuns, retryPendingDeletions } from './routes/sessions.js';
import { storageProbe } from './utils/storage-probe.js';
import { buildMessagesRouter } from './routes/messages.js';
import { buildFilesRouter } from './routes/files.js';
import { buildWorkspaceUiRouter, workspaceUiStore, retainWorkspaceSession } from './workspace/ui-store.js';
import { buildA2ARouter } from './routes/a2a.js';
import { authRouter } from './routes/auth.js';
import { authMiddleware } from './middleware/auth.js';
import { buildComposeRouter, adminOnlyMiddleware } from './routes/compose.js';
import { buildTasksRouter } from './routes/tasks.js';
import { PgTaskStore } from './scheduler/task-store.js';
import { TaskScheduler } from './scheduler/task-scheduler.js';
import { HOST, PORT, SESSION_ROOT, FILE_ROOT, API_KEY } from './config.js';
import { assertProductionSecrets } from './config.js';
import { PG_CONFIG, PG_ENABLED } from './config.js';
import { buildInsightsRouter } from './routes/insights.js';
import { InsightStore } from './services/insight-store.js';
import { InsightAnalyzer } from './services/insight-analyzer.js';
import { readNodePolicy, serveExecutionPolicy } from './orchestrator/execution-policy.js';
import { VoiceGateway } from './voice/voice-gateway.js';
import { DelegationLimiter } from './orchestrator/delegation-limiter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Delegations run inside this process: a running delegation record older than this was orphaned by a restart.
const PROCESS_STARTED_AT = Date.now();

async function bootstrap() {
  // ── 生產環境密鑰安全驗證（最優先執行）────────────────────────────────────
  assertProductionSecrets();
  readNodePolicy();

  // ── 確保必要目錄存在 ─────────────────────────────────────────────────────
  await fs.mkdir(SESSION_ROOT, { recursive: true });
  // The shared root must have been explicitly initialized; never create a missing SMB mount.
  // LOGS_DIR 由 logger.ts 模組載入時同步建立
  await fs.mkdir(LOGS_DIR, { recursive: true }); // 確保 mkdir 前置作業完成

  // ── 初始化子系統 ─────────────────────────────────────────────────────────
  const agentRegistry = new AgentRegistry();
  await agentRegistry.load();
  agentRegistry.watch(); // 熱重載：agent.json 變更時自動更新，無需重啟

  const sessionStore = new SessionStore();
  await sessionStore.init();

  const fileService = new FileService();
  await fileService.ready;
  if (sessionStore.indexLoaded) {
    const released = await fileService.releaseSessions(id => sessionStore.get(id) !== undefined);
    if (released) console.log(`[FileService] Removed ${released} delegated file(s) of deleted sessions`);
  }
  // Background housekeeping; Runners may still be starting, so nothing here blocks startup.
  let maintaining = false;
  const maintain = async () => {
    if (maintaining) return;
    maintaining = true;
    try {
      await reconcileRuns(sessionStore, PROCESS_STARTED_AT);
      if (sessionStore.indexLoaded) {
        const cleaned = await workspaceUiStore.sweep(id => retainWorkspaceSession(sessionStore, id));
        if (cleaned.errors.length) console.warn('[maintenance] Workspace presentation cleanup incomplete:', cleaned.errors);
        await retryPendingDeletions(sessionStore, fileService);
      }
    } catch (error) {
      console.warn('[maintenance] Session housekeeping failed:', error);
    } finally {
      maintaining = false;
    }
  };
  void maintain();
  setInterval(maintain, 60 * 60 * 1000).unref();
  // Accepted deletions that a target has not confirmed yet are retried sooner than the hourly sweep.
  let retryingDeletions = false;
  setInterval(async () => {
    if (retryingDeletions || maintaining || !sessionStore.indexLoaded) return;
    retryingDeletions = true;
    try {
      await retryPendingDeletions(sessionStore, fileService);
    } catch (error) {
      console.warn('[maintenance] Deletion retry failed:', error);
    } finally {
      retryingDeletions = false;
    }
  }, 5 * 60 * 1000).unref();
  const a2aClient = new A2AClient(agentRegistry, sessionStore, fileService);
  const delegationLimiter = new DelegationLimiter();
  const voiceGateway = new VoiceGateway(sessionStore);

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
    console.log(`[ORCHESTRATION] Scheduler + Insight initialized (DB: ${PG_CONFIG.host}:${PG_CONFIG.port}/${PG_CONFIG.database})`);
  } else {
    console.warn('[ORCHESTRATION] DB_HOST not set — task scheduler & insight store disabled');
  }

  // ── Express 應用 ─────────────────────────────────────────────────────────
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '4mb' }));

  // ── Rate Limiting ─────────────────────────────────────────────────────────
  // 設計原則：
  //   • /a2a  — 完全不限（Docker 內部服務呼叫，由 A2A_SHARED_SECRET 鑑權）
  //   • /health — 不限（監控探針）
  //   • /auth/token — 嚴格（防暴力破解 API Key）
  //   • /auth/members/login — 由 api server 管控，此處不重複限制
  //   • /api  — 以 JWT user ID 為 key（多人共用同一 IP 時互不干擾），
  //             上限 1000/15min ≈ 1.1 req/s，正常監控頁重整不受影響
  //
  // 舊設定 300/15min 全 IP 共用會導致：多位使用者 + A2A 內部呼叫 + 監控頁重整
  // 前端並行查詢不應耗盡受管 Runner 的委派控制請求額度。

  /** 從 Authorization header 安全解析 JWT sub/id（失敗回退 IP） */
  function extractRateLimitKey(req: import('express').Request): string {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      try {
        const payload = JSON.parse(
          Buffer.from(auth.slice(7).split('.')[1], 'base64url').toString(),
        ) as { sub?: string; id?: string; userId?: string };
        const uid = payload.sub ?? payload.id ?? payload.userId;
        if (uid) return `u:${uid}`;
      } catch { /* fall through */ }
    }
    return ipKeyGenerator(req.ip ?? '');
  }

  // Register before the limiters so rejected requests are also counted in the HTTP log.
  app.use((req, res, next) => {
    const start = Date.now();
    const originalUrl = req.originalUrl;
    const requestPath = req.path;
    res.on('finish', () => {
      const loggedUrl = requestPath.toLowerCase().startsWith(DOWNLOAD_PATH) ? DOWNLOAD_PATH
        : res.statusCode === 429 ? requestPath : originalUrl;
      httpLog.request(req.method, loggedUrl, res.statusCode, Date.now() - start);
    });
    next();
  });

  // 全域：每位使用者 1000 req / 15min；A2A 與健康檢查豁免
  app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: extractRateLimitKey,
    skip: (req) => req.path.startsWith('/a2a') || req.path === '/health',
    message: { error: 'Too many requests, please try again later', code: 'RATE_LIMITED' },
  }));
  // /auth/token 嚴格限制：每 IP 15 分鐘最多 30 次（防暴力破解 API Key）
  app.use('/auth/token', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts', code: 'AUTH_RATE_LIMITED' },
  }));

  // 健康檢查（不需鑑權）
  const storageHealthy = storageProbe([SESSION_ROOT, FILE_ROOT], 5000, [FILE_ROOT]);
  app.get('/health', async (_req, res) => {
    if (!await assertStorageRoot(FILE_ROOT, STORAGE_DOMAIN_ID).then(() => storageHealthy()).catch(() => false)) {
      return res.status(503).json({ status: 'error', code: 'STORAGE_UNAVAILABLE', ts: Date.now() });
    }
    res.json({ status: 'ok', ts: Date.now() });
  });

  // Auth（不需鑑權，用來取得 JWT）
  app.use('/auth', authRouter);

  // 讓路由可以透過 req.app 存取核心服務
  (app as any)._agentRegistry = agentRegistry;

  // API 路由
  app.get('/api/runtime-policy', authMiddleware, serveExecutionPolicy);
  app.use('/api/agents', authMiddleware, buildAgentsRouter(agentRegistry));
  app.use('/api/sessions', authMiddleware, buildSessionsRouter(sessionStore, fileService));
  app.use('/api/messages', authMiddleware, buildMessagesRouter(sessionStore, fileService));
  app.use('/api/voice', authMiddleware, voiceGateway.router());
  app.use(DOWNLOAD_PATH, externalDownloadRouter(fileService.downloads));
  app.use('/api/files', authMiddleware, buildFilesRouter(fileService));
  app.use('/api/workspace/ui', authMiddleware, buildWorkspaceUiRouter(sessionStore));
  // A2A 路由（不使用 JWT，使用 X-A2A-Secret）
  app.use('/a2a', buildA2ARouter(a2aClient, agentRegistry, sessionStore, fileService, delegationLimiter));
  (app as any)._a2aClient = a2aClient;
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

  // SSE 串流長連線相容性設定：
  //   keepAliveTimeout > nginx/proxy 預設 60s，避免反向代理提前切斷 SSE 連線
  //   headersTimeout   > keepAliveTimeout，讓 Node.js 先等 keepalive 結束
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout   = 66_000;

  // ── WebSocket 伺服器（/api/ws）────────────────────────────────────────────
  // 前端用於維持連線狀態（wsConnected）及未來即時推播；
  // 透過應用層 ping/pong 防止代理或防火牆因閒置中斷連線
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    let path: string;
    try { path = new URL(req.url ?? '', 'http://localhost').pathname; }
    catch { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
    if (path === '/api/ws') {
      wss.handleUpgrade(req, socket, head, client => wss.emit('connection', client, req));
    } else if (path === '/api/voice/ws') {
      voiceGateway.upgrade(req, socket, head);
    } else {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    }
  });

  // 連線追蹤：優先使用 JWT user ID（各自獨立），fallback 到 IP（共用環境保護）
  // key = `user:<uid>` 或 `ip:<address>`
  const wsConnsByKey = new Map<string, Set<WebSocket>>();
  const WS_MAX_PER_USER = 6;   // 每個使用者最多 6 條（支援多分頁 + 偶發重整）
  const WS_MAX_PER_IP   = 30;  // 未認證或無 token 時 IP 限制（辦公室多人共用 NAT 也夠用）

  /** 從 JWT 字串中快速提取 sub/id/userId（不驗簽名，僅用於連線計數） */
  function extractWsUserId(token: string): string | null {
    try {
      const payload = JSON.parse(
        Buffer.from(token.split('.')[1], 'base64url').toString(),
      ) as { sub?: string; id?: string; userId?: string };
      return payload.sub ?? payload.id ?? payload.userId ?? null;
    } catch { return null; }
  }

  wss.on('connection', (ws: WebSocket, req) => {
    const url = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`);
    const clientKey = url.searchParams.get('apiKey') ?? '';
    // API_KEY 未設定（開發模式）或匹配時放行，否則拒絕
    if (API_KEY && clientKey !== API_KEY) {
      ws.close(4401, 'Unauthorized');
      return;
    }

    // ── 每使用者 / 每 IP 連線數管控 ─────────────────────────────────────
    const token = url.searchParams.get('token') ?? '';
    const uid = token ? extractWsUserId(token) : null;
    const trackKey = uid ? `user:${uid}` : `ip:${req.socket.remoteAddress ?? 'unknown'}`;
    const maxConns  = uid ? WS_MAX_PER_USER : WS_MAX_PER_IP;

    if (!wsConnsByKey.has(trackKey)) wsConnsByKey.set(trackKey, new Set());
    const connSet = wsConnsByKey.get(trackKey)!;

    if (connSet.size >= maxConns) {
      // 淘汰最舊連線（頁面重整時新連線應接替舊連線，不應讓舊連線佔用配額）
      const oldest = connSet.values().next().value as WebSocket | undefined;
      if (oldest) {
        oldest.close(4429, 'Connection limit reached');
        connSet.delete(oldest);
      }
    }
    connSet.add(ws);

    const wsCleanup = () => {
      const set = wsConnsByKey.get(trackKey);
      if (set) { set.delete(ws); if (set.size === 0) wsConnsByKey.delete(trackKey); }
    };

    // ── 連線存活偵測（native WS ping/pong + isAlive 模式）────────────────
    // 問題：應用層 ws.send(ping) 每 10s 一次，當瀏覽器已斷線但 Vite proxy 還沒
    //       關閉上游連線時，ping 命中死 socket → ECONNABORTED log 噪音。
    //
    // 解法：native ws.ping() + isAlive 旗標
    //   • ws.ping() 使用 WebSocket 協定層 ping frame，瀏覽器自動回 pong（無需 JS）
    //   • 若上次 ping 沒收到 pong（連線死亡）→ 下次前先 ws.terminate() 主動切斷
    //   • terminate() 讓 Vite proxy 立即收到 close 事件並關閉上游，避免 proxy 繼續
    //     轉發資料到死 socket，從根本消除 ECONNABORTED
    //
    // 同時保留一個 application-level 'connected' 確認消息，給前端設定 wsConnected=true

    let isAlive = true;
    ws.on('pong', () => { isAlive = true; });

    const pingTimer = setInterval(() => {
      if (!isAlive) {
        // 連線已死亡（上個 ping 沒有收到 pong）→ 直接終止，不再發 ping 到死 socket
        ws.terminate();
        return;
      }
      isAlive = false;
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.ping(); } catch { /* ignore write error on dying socket */ }
      }
    }, 20_000); // 20s：既防止防火牆閒置切斷，又不會因頻率過高導致大量 ECONNABORTED

    ws.on('message', (data: Buffer | string) => {
      try {
        const msg = JSON.parse(data.toString()) as { type: string };
        // 相容舊版前端的 application-level pong（若前端同時支援兩種方式）
        if (msg.type === 'pong') { isAlive = true; return; }
      } catch { /* ignore non-JSON */ }
    });

    ws.on('close', () => { clearInterval(pingTimer); wsCleanup(); });
    ws.on('error', (err: NodeJS.ErrnoException) => {
      clearInterval(pingTimer);
      wsCleanup();
      // ECONNABORTED / ECONNRESET / EPIPE：瀏覽器分頁關閉的正常斷線，不需記錄
      if (['ECONNABORTED', 'ECONNRESET', 'EPIPE'].includes(err.code ?? '')) return;
      console.warn('[WS] Unexpected error:', err.message);
    });

    // 送出連線確認（前端接收後設 wsConnected = true）
    try {
      ws.send(JSON.stringify({ type: 'connected', ts: Date.now() }));
    } catch { /* client disconnected before initial send */ }
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(`[ORCHESTRATION] Orchestrator running at http://${HOST}:${PORT}`);
    console.log(`  Agents loaded: ${agentRegistry.list().map((a) => a.id).join(', ')}`);
  });

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[ORCHESTRATION] Port ${PORT} already in use, retrying in 3s...`);
      setTimeout(() => httpServer.listen(PORT, HOST), 3000);
    } else {
      console.error('[ORCHESTRATION] Server error:', err);
      process.exit(1);
    }
  });

  // ── Graceful shutdown ────────────────────────────────────────────────────
  const shutdown = () => {
    console.log('[ORCHESTRATION] Shutting down...');
    taskScheduler?.stop();
    agentRegistry.stopWatch();
    voiceGateway.close();
    taskStore?.close().catch(() => {});
    httpServer.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('[ORCHESTRATION] Fatal startup error:', err);
  process.exit(1);
});
