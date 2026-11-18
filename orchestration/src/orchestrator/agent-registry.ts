/**
 * AgentRegistry
 *
 * 掃描 agents/ 目錄，載入所有 agent.json 定義。
 * 提供查詢、列出代理人的能力。
 *
 * 熱重載：呼叫 watch() 後，任何 agent.json 異動都會自動即時更新（debounce 300 ms）。
 */

import fs from 'fs/promises';
import { watch as fsWatch, type FSWatcher } from 'fs';
import path from 'path';
import { AGENTS_DIR } from '../config.js';
import type { AgentDefinition } from '../types.js';

export class AgentRegistry {
  private agents = new Map<string, AgentDefinition>();
  private _watcher: FSWatcher | null = null;

  /** 掃描 agents/ 目錄載入所有代理人定義 */
  async load(): Promise<void> {
    this.agents.clear();

    let entries: string[];
    try {
      entries = await fs.readdir(AGENTS_DIR);
    } catch {
      console.warn(`[AgentRegistry] agents dir not found: ${AGENTS_DIR}`);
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
    const agentDir = path.join(AGENTS_DIR, entry);
    const stat = await fs.stat(agentDir).catch(() => null);
    if (!stat?.isDirectory()) return;

    const configPath = path.join(agentDir, 'agent.json');
    try {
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

      // 在 Docker 容器內（/.dockerenv 存在），localhost endpoint 無法連到其他容器
      // 按命名慣例自動改寫：agent-{id}:9999
      // 本機 npm run dev 時不觸發，agent.json 原始 URL 照用。
      // ⚠ 若代理人設有 remoteOrchestrator，其 endpoint 屬於遠端機器的 localhost，
      //   不可改寫為 agent-{id}:9999（該容器不在本機 Docker 網路中）。
      //   A2ARouter 會改由 remoteOrchestrator 代理呼叫，endpoint 不再直連。
      if (def.endpoint?.includes('localhost') && !def.remoteOrchestrator) {
        const inDocker = await fs.access('/.dockerenv').then(() => true).catch(() => false);
        if (inDocker) {
          def.endpoint = `http://agent-${def.id}:9999`;
          console.log(`[AgentRegistry] Docker mode: rewrite endpoint for ${def.id} → ${def.endpoint}`);
        }
      }

      this.agents.set(def.id, def);
      console.log(`[AgentRegistry] Loaded agent: ${def.id} (${def.name}) → ${def.endpoint ?? 'no endpoint'}`);
    } catch (err) {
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
      this._watcher = fsWatch(AGENTS_DIR, { recursive: true }, (_event, filename) => {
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
            const agentDir = path.join(AGENTS_DIR, id);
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

      console.log(`[AgentRegistry] Hot-reload enabled — watching ${AGENTS_DIR}`);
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

  /** 列出所有代理人 */
  list(): AgentDefinition[] {
    return Array.from(this.agents.values());
  }

  /** 取得代理人目錄的絕對路徑 */
  agentDir(agentId: string): string {
    return path.join(AGENTS_DIR, agentId);
  }

  /** 取得代理人 AGENTS.md 路徑 */
  agentsFile(agentId: string): string {
    return path.join(AGENTS_DIR, agentId, 'AGENTS.md');
  }

  /** 取得代理人技能目錄路徑 */
  skillsDir(agentId: string): string {
    return path.join(AGENTS_DIR, agentId, 'skills');
  }

  /** 取得代理人擴充套件目錄路徑 */
  extensionsDir(agentId: string): string {
    return path.join(AGENTS_DIR, agentId, 'extensions');
  }

  /** 取得代理人的 Docker image 名稱 */
  imageName(agentId: string): string {
    const def = this.get(agentId);
    if (def?.image) return def.image;
    // 預設：agent-<agentId>:latest
    return `agent-${agentId}:latest`;
  }
}
