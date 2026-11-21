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
| `PORT` | `9000` | Orchestrator 監聽 port（本機 dev）；Docker compose 設定為 `9999` |
| `HOST` | `0.0.0.0` | 監聽位址 |
| `JWT_SECRET` | —（必填）| JWT 簽名密鑰，請設為長隨機字串 |
| `MEMBER_JWT_SECRET` | 同 `JWT_SECRET` | 用來驗證 api 簽發的會員 JWT；需與 api 端設定相同 |
| `A2A_SHARED_SECRET` | —（必填）| A2A 呼叫驗證密鑰 |
| `API_KEY` | `dev-key` | 前端 API 存取金鑰（生產環境請改為強隨機值） |
| `ORCHESTRATOR_BASE_URL` | `http://localhost:9000` | Orchestrator 對外公開 URL（Docker 預設 port 9000）|
| `SESSION_ROOT` | `./data/sessions` | 會話資料儲存目錄 |
| `UPLOAD_ROOT` | `./data/workspace/uploads` | 檔案上傳儲存目錄 |
| `DB_NAME` | `agent-bot` | 排程器資料庫名稱，需與 API 使用的資料庫一致 |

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
