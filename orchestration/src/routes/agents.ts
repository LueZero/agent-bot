/**
 * /api/agents  路由
 *
 * GET  /api/agents                  → 列出所有代理人定義
 * GET  /api/agents/:id              → 取得特定代理人
 * GET  /api/agents/running          → 列出執行中的容器
 * GET  /api/agents/:id/prompts      → 取得代理人的提示詞模板清單
 * GET  /api/agents/:id/skills       → 取得代理人的技能清單
 */

import { Router } from 'express';
import type { AgentRegistry } from '../orchestrator/agent-registry.js';

export function buildAgentsRouter(agentRegistry: AgentRegistry) {
  const router = Router();

  // 列出所有代理人
  router.get('/', (_req, res) => {
    res.json(agentRegistry.list());
  });

  // 列出執行中容器（需要 ContainerPool；這裡透過 app 注入）
  router.get('/running', (req, res) => {
    const pool = (req.app as any)._containerPool;
    if (!pool) return res.status(503).json({ error: 'Pool not initialized' });
    res.json(pool.listRunning());
  });

  // 取得代理人的提示詞模板清單（proxy 到 agent runner）
  router.get('/:id/prompts', async (req, res) => {
    const agent = agentRegistry.get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const endpoint = (agent as any).endpoint as string | undefined;
    if (!endpoint) return res.json([]);
    try {
      const upstream = await fetch(`${endpoint}/agent/prompts`, {
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.json();
      res.json(data);
    } catch {
      res.json([]);
    }
  });

  // 取得代理人的技能清單（proxy 到 agent runner）
  router.get('/:id/skills', async (req, res) => {
    const agent = agentRegistry.get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const endpoint = (agent as any).endpoint as string | undefined;
    if (!endpoint) return res.json([]);
    try {
      const upstream = await fetch(`${endpoint}/agent/skills`, {
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.json();
      res.json(data);
    } catch {
      res.json([]);
    }
  });

  // 取得特定代理人
  router.get('/:id', (req, res) => {
    const agent = agentRegistry.get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    res.json(agent);
  });

  return router;
}
