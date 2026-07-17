# web

前端介面（React 19 + Vite + Tailwind CSS）。

---

## 配置

此專案目前以 Vite proxy 轉發 API，預設不需額外 .env 檔即可啟動。

開發模式預設行為如下：

| 項目 | 預設值 | 說明 |
|------|--------|------|
| 前端網址 | `http://localhost:5174` | Vite 開發伺服器 |
| `/api` | `http://localhost:8000` | 轉發至 Orchestrator（會員 / 權限 / 認證） |
| `/api/orchestration` | `http://localhost:9000` | 轉發至 API（sessions / agents / ws） |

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
