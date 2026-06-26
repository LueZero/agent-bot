/**
 * AgentRegistry
 *
 * 掃描 agents/ 目錄，載入所有 agent.json 定義。
 * 提供查詢、列出代理人的能力。
 */

import fs from 'fs/promises';
import path from 'path';
import { AGENTS_DIR } from '../config.js';
import type { AgentDefinition } from '../types.js';

export class AgentRegistry {
  private agents = new Map<string, AgentDefinition>();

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
      const agentDir = path.join(AGENTS_DIR, entry);
      const stat = await fs.stat(agentDir).catch(() => null);
      if (!stat?.isDirectory()) continue;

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
        // 按命名慣例自動改寫：nanoclaw-agent-{id}:3000
        // 本機 npm run dev 時不觸發，agent.json 原始 URL 照用
        if (def.endpoint?.includes('localhost')) {
          const inDocker = await fs.access('/.dockerenv').then(() => true).catch(() => false);
          if (inDocker) {
            def.endpoint = `http://nanoclaw-agent-${def.id}:9999`;
            console.log(`[AgentRegistry] Docker mode: rewrite endpoint for ${def.id} → ${def.endpoint}`);
          }
        }

        this.agents.set(def.id, def);
        console.log(`[AgentRegistry] Loaded agent: ${def.id} (${def.name}) → ${def.endpoint ?? 'no endpoint'}`);
      } catch (err) {
        console.warn(`[AgentRegistry] Failed to load ${configPath}:`, err);
      }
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
    // 預設：nanoclaw-pi-agent-<agentId>:latest
    return `nanoclaw-pi-agent-${agentId}:latest`;
  }
}
