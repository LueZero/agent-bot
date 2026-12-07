/**
 * 自訂工具載入器
 *
 * 掃描 agents/<agentId>/tools/*.js 並載入所有工具。
 * 工具檔案預設匯出 ToolDefinition 或 ToolDefinition[]。
 */
import fs from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'node:url';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { AGENT_DIR } from '../config.js';

export async function loadCustomTools(agentDir = AGENT_DIR, getUserAccount: () => string | undefined = () => undefined): Promise<ToolDefinition[]> {
  const toolsDir = path.join(agentDir, 'tools');
  const tools: ToolDefinition[] = [];

  try {
    const files = await fs.readdir(toolsDir);
    for (const file of files.filter(f => f.endsWith('.js') || f.endsWith('.mjs'))) {
      try {
        const mod = await import(pathToFileURL(path.join(toolsDir, file)).href);
        const exported = typeof mod.default === 'function' ? await mod.default({ Type, getUserAccount, agentDir }) : mod.default;
        const defs: ToolDefinition[] = Array.isArray(exported) ? exported : exported ? [exported] : [];
        tools.push(...defs);
        console.log(`[runner:tools] loaded ${file}: ${defs.map((d: any) => d.name).join(', ')}`);
      } catch (e: any) {
        console.warn(`[runner:tools] failed to load ${file}: ${e.message}`);
      }
    }
  } catch { /* tools/ 目錄不存在，略過 */ }

  return tools;
}
