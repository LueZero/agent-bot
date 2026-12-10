# Agent Bot

代理人對話與協作平台入口（React 19 + Vite + Tailwind CSS），整合登入、工作區、應用導覽及會員設定。

聊天室透過中央 Orchestrator 的代理人、對話與檔案 API 運作。使用者在同一目錄選取本機 Runner、遠端 Runner 或已登錄的獨立 A2A 代理人即可直聊；停止、引導與壓縮等操作只在對話支援時提供。瀏覽器不直接連遠端服務。來源與維護方式見 [聊天工作區整合](src/components/bot/pi-chat/README.md)。

代理人選擇、對話分析與排程整合在聊天工具列；平台其他功能由左側選單開啟，顯示及帳號偏好由左下角設定管理。Session、委派與檔案的執行責任見協調者的 [ARCHITECTURE.md](../orchestration/docs/ARCHITECTURE.md)。

---

## 配置

此專案目前以 Vite proxy 轉發 API，預設不需額外 .env 檔即可啟動。

開發模式預設行為如下：

| 項目 | 預設值 | 說明 |
|------|--------|------|
| 前端網址 | `http://localhost:5174` | Vite 開發伺服器 |
| `/api` | `http://localhost:8000` | 轉發至會員及應用 API（登入 / 權限 / 帳號） |
| `/api/orchestration` | `http://localhost:9000` | 轉發至 Orchestrator（sessions / agents / files / ws） |

> 如需調整 port 或 proxy 目標，請修改 `vite.config.ts`。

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

### 型別檢查

```bash
npm run typecheck
```

### 建置與預覽

```bash
npm run build
npm run preview
```

---

## 與後端一起啟動

建議至少先啟動以下兩個服務：

1. `orchestration`（預設 `http://localhost:9000`）
2. `api`（預設 `http://localhost:8000`）

若後端未啟動，前端頁面可載入，但聊天資料與部分 API 會出現連線錯誤。
