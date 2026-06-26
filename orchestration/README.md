# orchestration

以 `@earendil-works/pi-coding-agent` 為核心的多使用者 AI 代理人協調平台。

---

## 配置

複製範例檔並填入真實值：

```bash
cp .env.example .env
```

| 變數 | 預設值 | 說明 |
|------|--------|------|
| `PORT` | `8000` | Orchestrator 監聽 port |
| `HOST` | `0.0.0.0` | 監聽位址 |
| `JWT_SECRET` | —（必填）| JWT 簽名密鑰，請設為長隨機字串 |
| `A2A_SHARED_SECRET` | —（必填）| A2A 呼叫驗證密鑰 |
| `API_KEY` | `dev-key` | 前端 API 存取金鑰（生產環境請改為強隨機值） |
| `DEFAULT_PROVIDER` | `github-copilot` | 預設 LLM 提供者 |
| `DEFAULT_MODEL` | `gpt-4o` | 預設模型 |
| `ANTHROPIC_API_KEY` | — | Anthropic API 金鑰 |
| `OPENAI_API_KEY` | — | OpenAI API 金鑰 |
| `GEMINI_API_KEY` | — | Google Gemini API 金鑰 |
| `ORCHESTRATOR_URL` | `http://localhost:8000` | 代理人服務回呼 Orchestrator 的 URL |
| `ORCHESTRATOR_BASE_URL` | `http://localhost:8000` | Web 客戶端連線 Orchestrator 的 base URL |
| `SESSION_ROOT` | `./data/sessions` | 會話資料儲存目錄 |
| `UPLOAD_ROOT` | `./data/uploads` | 檔案上傳儲存目錄 |

> **GitHub Copilot**：不需 API Key，透過 `npx @earendil-works/pi-ai login github-copilot` 完成裝置驗證後即可使用，認證資訊儲存於 `~/.pi/agent/auth.json`。

---

## 啟動

### 安裝相依套件

```bash
npm install
```

### 開發模式（hot reload）

```bash
npm run dev
```

### 正式啟動

```bash
npm run build
npm start
```

### Docker Compose

```bash
docker compose up -d
```
