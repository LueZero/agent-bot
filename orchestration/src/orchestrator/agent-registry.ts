/**
 * AgentRegistry
 *
 * 掃描 agents/ 目錄，載入所有 agent.json 定義。
 * 提供查詢、列出代理人的能力。
 *
 * 熱重載：呼叫 watch() 後，任何 agent.json 異動都會自動即時更新（debounce 300 ms）。
 */

import fs from 'fs/promises';
import { existsSync, watch as fsWatch, type FSWatcher } from 'fs';
import path from 'path';
import { z } from 'zod';
import { AGENTS_DIR } from '../config.js';
import type { AgentDefinition } from '../types.js';

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const skillText = z.string().trim().min(1);
const directorySkills = z.array(z.object({
  id: skillText, name: skillText, description: skillText,
  tags: z.array(skillText).optional(), examples: z.array(skillText).optional(),
}));

/**
 * A Catalog entry is either local (`endpoint`: direct SSE chat, delegation reads the endpoint Card) or remote
 * (`a2a.cardUrl` only: chat and delegation both use A2A). Returns why a definition cannot be loaded.
 */
export function catalogError(def: Record<string, unknown>): string | undefined {
  if ('remoteOrchestrator' in def || 'remoteAgentId' in def) {
    return 'remoteOrchestrator/remoteAgentId were removed; register the remote agent with a2a.cardUrl only';
  }
  const a2a = def.a2a as { cardUrl?: unknown; skills?: unknown; auth?: unknown } | undefined;
  const cardUrl = a2a?.cardUrl;
  if (a2a?.auth !== undefined && (a2a.auth !== 'none' || !cardUrl))
    return 'a2a.auth may only be "none" on an independent remote cardUrl';
  if (a2a?.skills !== undefined && !directorySkills.safeParse(a2a.skills).success) {
    return 'a2a.skills must contain id, name, description and optional arrays of non-empty strings for tags and examples';
  }
  if (def.endpoint !== undefined && cardUrl !== undefined) {
    return 'endpoint (local agent) and a2a.cardUrl (remote agent) are mutually exclusive';
  }
  if (cardUrl !== undefined && (typeof cardUrl !== 'string' || !URL.canParse(cardUrl) || !/^https?:$/.test(new URL(cardUrl).protocol))) {
    return 'a2a.cardUrl must be an absolute HTTP(S) URL';
  }
  return undefined;
}

export class AgentRegistry {
  private agents = new Map<string, AgentDefinition>();
  private _watcher: FSWatcher | null = null;
  constructor(
    private readonly agentsDir = AGENTS_DIR,
    private readonly inDocker = existsSync('/.dockerenv'),
  ) {}

  /** 掃描 agents/ 目錄載入所有代理人定義 */
  async load(): Promise<void> {
    this.agents.clear();

    let entries: string[];
    try {
      entries = await fs.readdir(this.agentsDir);
    } catch {
      console.warn(`[AgentRegistry] agents dir not found: ${this.agentsDir}`);
      return;
    }

    for (const entry of entries) {
      await this._loadOneAgent(entry);
    }
  }

  /**
   * 載入（或重新載入）單一代理人。
   * 若目錄或 agent.json 不存在則自動移除該代理人的登錄。
   */
  private async _loadOneAgent(entry: string): Promise<void> {
    const agentDir = path.join(this.agentsDir, entry);
    const configPath = path.join(agentDir, 'agent.json');
    try {
      const stat = await fs.stat(agentDir);
      if (!stat.isDirectory()) return;
      const raw = await fs.readFile(configPath, 'utf-8');
      const def = JSON.parse(raw) as AgentDefinition;

      // 確保 id 與目錄名一致
      if (!def.id) def.id = entry;
      if (def.id !== entry) {
        console.warn(
          `[AgentRegistry] agent.json id "${def.id}" != dir "${entry}", using dir name`,
        );
        def.id = entry;
      }
      const invalid = catalogError(def as unknown as Record<string, unknown>);
      if (invalid) {
        this.agents.delete(def.id);
        console.error(`[AgentRegistry] Rejected ${configPath}: ${invalid}`);
        return;
      }
      if (this.inDocker && def.endpoint && URL.canParse(def.endpoint)
        && LOOPBACK.includes(new URL(def.endpoint).hostname)) {
        def.endpoint = `http://agent-${def.id}:9999`;
        console.log(`[AgentRegistry] Docker mode: rewrite endpoint for ${def.id} → ${def.endpoint}`);
      }
      // A localhost Card (single-machine cross-host test) is published on the Docker host, not in this container.
      if (this.inDocker && def.a2a?.cardUrl && LOOPBACK.includes(new URL(def.a2a.cardUrl).hostname)) {
        const card = new URL(def.a2a.cardUrl);
        card.hostname = 'host.docker.internal';
        def.a2a = { ...def.a2a, cardUrl: card.href };
        console.log(`[AgentRegistry] Docker mode: rewrite cardUrl for ${def.id} → ${def.a2a.cardUrl}`);
      }

      this.agents.set(def.id, def);
      console.log(`[AgentRegistry] Loaded agent: ${def.id} (${def.name}) → ${def.endpoint ?? def.a2a?.cardUrl ?? 'no endpoint'}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.agents.delete(entry);
        return;
      }
      console.warn(`[AgentRegistry] Failed to load ${configPath}:`, err);
    }
  }

  /**
   * 啟動 agent.json 熱重載監聽。
   * 任何 agents/<name>/agent.json 異動（新增、修改、刪除）都會在 300 ms 後自動重新載入對應代理人。
   * 重複呼叫無效（只啟動一次）。
   */
  watch(): void {
    if (this._watcher) return;

    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const pendingReloads = new Set<string>();

    try {
      this._watcher = fsWatch(this.agentsDir, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        // filename 可能為 "agentId/agent.json" 或 "agentId\agent.json"（Windows）
        const normalized = String(filename).replace(/\\/g, '/');
        if (!normalized.endsWith('agent.json')) return;

        const agentId = normalized.split('/')[0];
        if (!agentId) return;
        pendingReloads.add(agentId);

        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(async () => {
          const toReload = [...pendingReloads];
          pendingReloads.clear();
          for (const id of toReload) {
            console.log(`[AgentRegistry] Hot-reload: detected change in "${id}/agent.json"`);
            // 若目錄已刪除，直接移除登錄
            const agentDir = path.join(this.agentsDir, id);
            const exists = await fs.stat(agentDir).then(() => true).catch(() => false);
            if (!exists) {
              this.agents.delete(id);
              console.log(`[AgentRegistry] Hot-reload: removed agent "${id}" (directory gone)`);
            } else {
              await this._loadOneAgent(id);
            }
          }
        }, 300);
      });

      this._watcher.on('error', (err: Error) => {
        console.warn('[AgentRegistry] Watch error:', err.message);
      });

      console.log(`[AgentRegistry] Hot-reload enabled — watching ${this.agentsDir}`);
    } catch (err: any) {
      console.warn('[AgentRegistry] Failed to start file watcher (hot-reload disabled):', err.message);
    }
  }

  /** 停止熱重載監聽（伺服器關閉時呼叫） */
  stopWatch(): void {
    if (this._watcher) {
      this._watcher.close();
      this._watcher = null;
    }
  }

  /** 根據 ID 取得代理人定義（大小寫不敏感） */
  get(agentId: string): AgentDefinition | undefined {
    return this.agents.get(agentId) ?? this.agents.get(agentId.toLowerCase());
  }

  getA2A(agentId: string): AgentDefinition | undefined {
    const agent = this.get(agentId);
    return agent?.a2aEnabled === false ? undefined : agent;
  }

  listA2A(): AgentDefinition[] {
    return this.list().filter(agent => agent.a2aEnabled !== false);
  }

  /** 列出所有代理人 */
  list(): AgentDefinition[] {
    return Array.from(this.agents.values());
  }

  /** 取得代理人目錄的絕對路徑 */
  agentDir(agentId: string): string {
    return path.join(this.agentsDir, agentId);
  }

  /** 取得代理人 AGENTS.md 路徑 */
  agentsFile(agentId: string): string {
    return path.join(this.agentsDir, agentId, 'AGENTS.md');
  }

  /** 取得代理人技能目錄路徑 */
  skillsDir(agentId: string): string {
    return path.join(this.agentsDir, agentId, 'skills');
  }

  /** 取得代理人擴充套件目錄路徑 */
  extensionsDir(agentId: string): string {
    return path.join(this.agentsDir, agentId, 'extensions');
  }

  /** 取得代理人的 Docker image 名稱 */
  imageName(agentId: string): string {
    const def = this.get(agentId);
    if (def?.image) return def.image;
    // 預設：agent-<agentId>:latest
    return `agent-${agentId}:latest`;
  }
}
