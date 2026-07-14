/**
 * /api/compose  路由（管理員限定）
 *
 * GET  /api/compose/services?env=<dev|qas|prod>    → 列出 agent 服務清單 + 容器狀態
 * POST /api/compose/services/:serviceId/start      → up -d（建立並啟動，含不存在的容器）
 * POST /api/compose/services/:serviceId/stop       → stop（停止，保留容器）
 * POST /api/compose/services/:serviceId/down       → stop + rm -f（停止並移除容器）
 * POST /api/compose/services/:serviceId/restart    → restart（重啟）
 * POST /api/compose/services/:serviceId/build      → up -d --build（重新 build 後啟動）
 *
 * 安全設計：
 *  - serviceId 嚴格對照 ALLOWED_SERVICES allowlist（防 command injection）
 *  - env 只接受 dev | qas | prod（防 path traversal）
 *  - 使用 execFile 而非 exec（傳入 argv 陣列，不經過 shell 解析）
 *  - 呼叫端必須先通過 adminOnlyMiddleware（roles 含 admin）
 */

import { Router } from 'express';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Request, Response, NextFunction } from 'express';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** docker-compose.yml 所在目錄（orchestration 根目錄） */
const COMPOSE_DIR = path.resolve(__dirname, '..', '..');

// ── 允許操作的 service 名稱（排除 agent-base 與 orchestrator）──────────────
const ALLOWED_SERVICES = new Set([
  'agent-main',
  'agent-ams',
  'agent-dcb',
  'agent-duty',
  'agent-fcs',
  'agent-lib',
  'agent-phm',
  'agent-odt',
]);

// ── compose 環境 → compose 檔案名稱 ─────────────────────────────────────────
const COMPOSE_FILES: Record<string, string> = {
  dev:  'docker-compose.yml',
  qas:  'docker-compose-qas.yml',
  prod: 'docker-compose-prod.yml',
};

// ── serviceId → container name（固定命名慣例 nanoclaw-agent-{id}）──────────
function containerName(serviceId: string): string {
  const shortId = serviceId.replace(/^agent-/, '');
  return `nanoclaw-agent-${shortId}`;
}

// ── 管理員中介層（roles 陣列含 'admin' 才通過）────────────────────────────
export function adminOnlyMiddleware(req: Request, res: Response, next: NextFunction) {
  const auth = (req as any).auth as { roles?: string[] } | undefined;
  if (!auth?.roles?.includes('admin')) {
    return res.status(403).json({ error: 'Admin role required' });
  }
  next();
}

// ── 取得單一容器狀態（docker inspect）────────────────────────────────────────
interface ContainerState {
  status: 'running' | 'stopped' | 'restarting' | 'paused' | 'exited' | 'unknown';
  exitCode?: number;
  startedAt?: string;
  finishedAt?: string;
}

async function getContainerState(name: string): Promise<ContainerState> {
  try {
    const { stdout } = await execFileAsync('docker', [
      'inspect', name,
      '--format', '{{json .State}}',
    ]);
    const state = JSON.parse(stdout.trim()) as {
      Status: string;
      ExitCode: number;
      StartedAt: string;
      FinishedAt: string;
    };
    const statusMap: Record<string, ContainerState['status']> = {
      running:    'running',
      restarting: 'restarting',
      paused:     'paused',
      exited:     'exited',
    };
    return {
      status: statusMap[state.Status] ?? 'unknown',
      exitCode: state.ExitCode,
      startedAt: state.StartedAt,
      finishedAt: state.FinishedAt,
    };
  } catch {
    // 容器不存在或 docker 未執行
    return { status: 'stopped' };
  }
}

// ── 服務靜態 metadata（供前台顯示）──────────────────────────────────────────
const SERVICE_META: Record<string, { name: string; port: number; description: string }> = {
  'agent-main':  { name: 'Main',  port: 8001, description: '主 Agent Runner' },
  'agent-ams':   { name: 'AMS',   port: 8002, description: '告警管理系統' },
  'agent-dcb':   { name: 'DCB',   port: 8003, description: '數位控制匯流排' },
  'agent-duty':  { name: 'Duty',  port: 8004, description: '值班監控' },
  'agent-fcs':   { name: 'FCS',   port: 8005, description: '飛行控制系統' },
  'agent-lib':   { name: 'Lib',   port: 8006, description: '知識庫' },
  'agent-phm':   { name: 'PHM',   port: 8007, description: '預測性健康管理' },
  'agent-odt':   { name: 'ODT',   port: 8011, description: '跨主機代理（ODT）' },
};

// ── 路由建立 ─────────────────────────────────────────────────────────────────

/**
 * 停用 BuildKit，避免非 TTY 環境（Node.js child_process）出現
 * "read |0: file already closed" 錯誤。
 * DOCKER_BUILDKIT=0        → 舊版 builder（不使用 BuildKit）
 * COMPOSE_DOCKER_CLI_BUILD=0 → 讓 docker compose 也跟著停用
 * 同時相容 Linux / Windows。
 */
const NO_BUILDKIT = {
  ...process.env,
  DOCKER_BUILDKIT: '0',
  COMPOSE_DOCKER_CLI_BUILD: '0',
  NO_COLOR: '1',          // 停用 ANSI 色彩碼（否則輸出含 \x1b[... 控制序列）
  TERM: 'dumb',           // 告知 docker 這是啞終端，不使用控制序列
  COMPOSE_PROGRESS: 'plain', // docker compose 進度以純文字輸出
};

export function buildComposeRouter() {
  const router = Router();

  // ── GET /api/compose/services?env=dev ──────────────────────────────────────
  router.get('/services', async (req, res) => {
    const env = (req.query.env as string) ?? 'dev';
    if (!COMPOSE_FILES[env]) {
      return res.status(400).json({ error: `Invalid env "${env}". Allowed: dev, qas, prod` });
    }

    // 平行取得所有容器狀態
    const services = await Promise.all(
      [...ALLOWED_SERVICES].map(async (serviceId) => {
        const cname = containerName(serviceId);
        const state = await getContainerState(cname);
        return {
          serviceId,
          containerName: cname,
          composeFile: COMPOSE_FILES[env],
          ...SERVICE_META[serviceId],
          ...state,
        };
      }),
    );

    res.json({ env, composeFile: COMPOSE_FILES[env], services });
  });

  // ── POST /api/compose/services/:serviceId/start ──────────────────────────
  // docker compose up -d --no-build <service>（啟動已存在的 image，不重新 build）
  router.post('/services/:serviceId/start', async (req, res) => {
    const { serviceId } = req.params;
    const env = (req.body?.env as string) ?? 'dev';
    if (!ALLOWED_SERVICES.has(serviceId))
      return res.status(400).json({ error: `Service "${serviceId}" not in allowlist` });
    if (!COMPOSE_FILES[env])
      return res.status(400).json({ error: `Invalid env "${env}"` });
    try {
      const { stdout, stderr } = await execFileAsync('docker', [
        'compose', '-f', path.join(COMPOSE_DIR, COMPOSE_FILES[env]),
        'up', '-d', '--no-build', '--pull', 'never', serviceId,
      ], { cwd: COMPOSE_DIR, env: NO_BUILDKIT });
      res.json({ success: true, serviceId, action: 'start', stdout, stderr });
    } catch (err: any) {
      res.status(500).json({ error: err.message, stderr: err.stderr });
    }
  });

  // ── POST /api/compose/services/:serviceId/stop ────────────────────────────
  // docker compose stop <service>（停止但保留容器）
  router.post('/services/:serviceId/stop', async (req, res) => {
    const { serviceId } = req.params;
    const env = (req.body?.env as string) ?? 'dev';
    if (!ALLOWED_SERVICES.has(serviceId))
      return res.status(400).json({ error: `Service "${serviceId}" not in allowlist` });
    if (!COMPOSE_FILES[env])
      return res.status(400).json({ error: `Invalid env "${env}"` });
    try {
      const { stdout, stderr } = await execFileAsync('docker', [
        'compose', '-f', path.join(COMPOSE_DIR, COMPOSE_FILES[env]),
        'stop', serviceId,
      ], { cwd: COMPOSE_DIR });
      res.json({ success: true, serviceId, action: 'stop', stdout, stderr });
    } catch (err: any) {
      res.status(500).json({ error: err.message, stderr: err.stderr });
    }
  });

  // ── POST /api/compose/services/:serviceId/restart ─────────────────────────
  // docker compose restart <service>
  router.post('/services/:serviceId/restart', async (req, res) => {
    const { serviceId } = req.params;
    const env = (req.body?.env as string) ?? 'dev';
    if (!ALLOWED_SERVICES.has(serviceId))
      return res.status(400).json({ error: `Service "${serviceId}" not in allowlist` });
    if (!COMPOSE_FILES[env])
      return res.status(400).json({ error: `Invalid env "${env}"` });
    try {
      const { stdout, stderr } = await execFileAsync('docker', [
        'compose', '-f', path.join(COMPOSE_DIR, COMPOSE_FILES[env]),
        'restart', serviceId,
      ], { cwd: COMPOSE_DIR });
      res.json({ success: true, serviceId, action: 'restart', stdout, stderr });
    } catch (err: any) {
      res.status(500).json({ error: err.message, stderr: err.stderr });
    }
  });

  // ── POST /api/compose/services/:serviceId/down ────────────────────────────
  // docker compose stop + rm -f（停止並移除容器）
  router.post('/services/:serviceId/down', async (req, res) => {
    const { serviceId } = req.params;
    const env = (req.body?.env as string) ?? 'dev';
    if (!ALLOWED_SERVICES.has(serviceId))
      return res.status(400).json({ error: `Service "${serviceId}" not in allowlist` });
    if (!COMPOSE_FILES[env])
      return res.status(400).json({ error: `Invalid env "${env}"` });
    const composeArgs = ['-f', path.join(COMPOSE_DIR, COMPOSE_FILES[env])];
    try {
      // 先停止，再移除容器（忽略 stop 錯誤，rm 才是關鍵）
      await execFileAsync('docker', ['compose', ...composeArgs, 'stop', serviceId], { cwd: COMPOSE_DIR }).catch(() => {});
      const { stdout, stderr } = await execFileAsync('docker', [
        'compose', ...composeArgs,
        'rm', '-f', serviceId,
      ], { cwd: COMPOSE_DIR });
      res.json({ success: true, serviceId, action: 'down', stdout, stderr });
    } catch (err: any) {
      res.status(500).json({ error: err.message, stderr: err.stderr });
    }
  });

  // ── POST /api/compose/services/:serviceId/build ───────────────────────────
  // docker compose up -d --build <service>（重新 build image 後啟動）
  router.post('/services/:serviceId/build', async (req, res) => {
    const { serviceId } = req.params;
    const env = (req.body?.env as string) ?? 'dev';
    if (!ALLOWED_SERVICES.has(serviceId))
      return res.status(400).json({ error: `Service "${serviceId}" not in allowlist` });
    if (!COMPOSE_FILES[env])
      return res.status(400).json({ error: `Invalid env "${env}"` });
    try {
      const { stdout, stderr } = await execFileAsync('docker', [
        'compose', '-f', path.join(COMPOSE_DIR, COMPOSE_FILES[env]),
        'up', '-d', '--build', serviceId,
      ], { cwd: COMPOSE_DIR, env: NO_BUILDKIT });
      res.json({ success: true, serviceId, action: 'build', stdout, stderr });
    } catch (err: any) {
      res.status(500).json({ error: err.message, stderr: err.stderr });
    }
  });

  // ── POST /api/compose/services/:serviceId/stream ────────────────────────
  // SSE 即時串流：所有 compose 操作的完整 stdout / stderr
  // event: start  → { serviceId, action, env }
  // event: log    → { text: string }           （每次輸出片段）
  // event: done   → { exitCode: number, success: boolean }
  // event: error  → { message: string }         （spawn 失敗）
  router.post('/services/:serviceId/stream', (req, res) => {
    const { serviceId } = req.params;
    const action = (req.body?.action as string) ?? '';
    const env    = (req.body?.env as string) ?? 'dev';

    if (!ALLOWED_SERVICES.has(serviceId))
      return res.status(400).json({ error: `Service "${serviceId}" not in allowlist` });
    if (!COMPOSE_FILES[env])
      return res.status(400).json({ error: `Invalid env "${env}"` });
    if (!['start', 'stop', 'down', 'restart', 'build'].includes(action))
      return res.status(400).json({ error: `Invalid action "${action}"` });

    const composeFile = path.join(COMPOSE_DIR, COMPOSE_FILES[env]);
    let args: string[];
    switch (action) {
      case 'start':
        // --no-build: 不重新 build；--pull never: 不嘗試 pull（必須先用 Build & Up 建好 image）
        // --progress 放在 -f 之前（docker compose 全域旗標）
        args = ['compose', '--progress', 'plain', '-f', composeFile,
                'up', '-d', '--no-build', '--pull', 'never', serviceId];
        break;
      case 'stop':
        args = ['compose', '--progress', 'plain', '-f', composeFile, 'stop', serviceId];
        break;
      case 'restart':
        args = ['compose', '--progress', 'plain', '-f', composeFile, 'restart', serviceId];
        break;
      case 'down':
        args = ['compose', '--progress', 'plain', '-f', composeFile, 'rm', '-sf', serviceId];
        break;
      case 'build':
      default:
        args = ['compose', '--progress', 'plain', '-f', composeFile, 'up', '-d', '--build', serviceId];
    }

    // SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // 停用 nginx 緩衝
    res.flushHeaders();

    const send = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        // Node.js http response 必須手動 flush 才能即時將 chunk 送出
        if (typeof (res as any).flush === 'function') (res as any).flush();
      } catch { /* ECONNABORTED: client disconnected */ }
    };

    send('start', { serviceId, action, env,
      cmd: `docker ${args.join(' ')}` });

    const child = spawn('docker', args, {
      cwd: COMPOSE_DIR,
      env: NO_BUILDKIT,
      stdio: ['ignore', 'pipe', 'pipe'],  // 明確指定 pipe 避免送至 TTY
    });

    child.stdout.on('data', (chunk: Buffer) => send('log', { text: chunk.toString() }));
    child.stderr.on('data', (chunk: Buffer) => send('log', { text: chunk.toString() }));
    child.on('close', (code) => {
      send('done', { exitCode: code, success: code === 0 });
      res.end();
    });
    child.on('error', (err) => {
      send('error', { message: err.message });
      res.end();
    });

    // 用戶端斷線時終止子進程
    // 注意：必須監聽 res.on('close') 而非 req.on('close')
    // POST + express.json() body 消耗完畢後，req 可能提前發出 close，
    // 導致 spawn 的子進程在任何 log 輸出前就被 SIGTERM 殺掉（exit code null）。
    // res.on('close') 才是「瀏覽器真正斷開連線」的可靠信號。
    res.on('close', () => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });
  });

  return router;
}
