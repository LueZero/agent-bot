#!/usr/bin/env node
/**
 * pi-login-copilot.mjs — 自動化 pi GitHub Copilot 登入流程
 *
 * 執行 GitHub Device Code OAuth Flow，完成後將 Copilot 認證寫入
 * C:\Users\<user>\.pi\agent\auth.json（與 pi CLI /login 相同格式）
 *
 * 使用方式：
 *   node scripts/pi-login-copilot.mjs
 */

import fs from "fs";
import path from "path";
import { homedir } from "os";
import readline from "readline";

// GitHub OAuth App client ID（與 pi 相同）
const CLIENT_ID = atob("SXYxLmI1MDdhMDhjODdlY2ZlOTg=");

const AUTH_PATH = path.join(homedir(), ".pi", "agent", "auth.json");
const COPILOT_HEADERS = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
};

async function fetchJson(url, init) {
  const resp = await fetch(url, init);
  const text = await resp.text();
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}: ${text}`);
  return JSON.parse(text);
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => { rl.close(); resolve(ans.trim()); });
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function startDeviceFlow() {
  const data = await fetchJson("https://github.com/login/device/code", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "GitHubCopilotChat/0.35.0",
    },
    body: new URLSearchParams({ client_id: CLIENT_ID, scope: "read:user" }),
  });
  return data;
}

async function pollForAccessToken(deviceCode, intervalSec, expiresIn) {
  const deadline = Date.now() + expiresIn * 1000;
  while (Date.now() < deadline) {
    await sleep(intervalSec * 1000);
    let data;
    try {
      const resp = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "GitHubCopilotChat/0.35.0",
        },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          device_code: deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
      });
      data = await resp.json();
    } catch (e) {
      continue;
    }
    if (data?.access_token) return data.access_token;
    if (data?.error === "authorization_pending") continue;
    if (data?.error === "slow_down") { intervalSec += 5; continue; }
    if (data?.error) throw new Error(`OAuth error: ${data.error}: ${data.error_description}`);
  }
  throw new Error("Device code expired");
}

async function exchangeCopilotToken(githubToken) {
  const data = await fetchJson("https://api.github.com/copilot_internal/v2/token", {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${githubToken}`,
      ...COPILOT_HEADERS,
    },
  });
  if (!data?.token) throw new Error("No token in Copilot token response");
  return { token: data.token, expiresAt: data.expires_at };
}

function loadAuthJson(path) {
  try {
    if (fs.existsSync(path)) return JSON.parse(fs.readFileSync(path, "utf-8"));
  } catch {}
  return {};
}

function saveAuthJson(authPath, data) {
  const dir = path.dirname(authPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(authPath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  console.log(`\n✅ 認證已儲存到: ${authPath}`);
}

async function main() {
  console.log("=== nanoclaw-pi GitHub Copilot 登入 ===\n");
  
  // 1. 啟動 Device Code Flow
  console.log("正在啟動 GitHub Device Code OAuth...");
  const deviceData = await startDeviceFlow();
  
  const intervalSec = deviceData.interval ?? 5;
  const expiresIn = deviceData.expires_in ?? 900;
  
  console.log("\n📋 請完成以下步驟：");
  console.log(`   1. 開啟瀏覽器，前往：\x1b[36m${deviceData.verification_uri}\x1b[0m`);
  console.log(`   2. 輸入驗證碼：\x1b[33m${deviceData.user_code}\x1b[0m`);
  console.log(`   3. 點選「Authorize」授權\n`);
  console.log(`（程式將自動等待授權完成，${expiresIn} 秒內有效）\n`);

  // 自動嘗試開啟瀏覽器（Windows）
  try {
    const { execSync } = await import("child_process");
    execSync(`start "" "${deviceData.verification_uri}"`, { stdio: "ignore" });
    console.log("（已自動開啟瀏覽器）\n");
  } catch {}

  // 2. Poll for access token
  console.log("⏳ 等待授權中...");
  const githubToken = await pollForAccessToken(deviceData.device_code, intervalSec, expiresIn);
  console.log("✅ GitHub 授權成功！\n");

  // 3. Exchange for Copilot token
  console.log("正在交換 Copilot API token...");
  let copilotToken, copilotExpiresAt;
  try {
    const result = await exchangeCopilotToken(githubToken);
    copilotToken = result.token;
    copilotExpiresAt = result.expiresAt;
    console.log(`✅ Copilot token 取得成功（到期：${new Date(copilotExpiresAt * 1000).toISOString()}）`);
  } catch (e) {
    console.error(`\n❌ Copilot token 交換失敗：${e.message}`);
    console.error("   可能原因：你的 GitHub 帳號沒有 GitHub Copilot 訂閱");
    process.exit(1);
  }

  // 4. Save to ~/.pi/agent/auth.json
  const current = loadAuthJson(AUTH_PATH);
  current["github-copilot"] = {
    type: "oauth",
    refresh: githubToken,
    access: copilotToken,
    expires: copilotExpiresAt * 1000 - 5 * 60 * 1000,  // 提前 5 分鐘視為過期
  };
  saveAuthJson(AUTH_PATH, current);
  
  console.log("\n✅ 登入完成！你現在可以：");
  console.log("   1. 重新啟動 Docker 容器：docker compose up -d");
  console.log("   2. 或在本機直接使用 pi\n");
}

main().catch((e) => {
  console.error("\n❌ 登入失敗：", e.message);
  process.exit(1);
});
