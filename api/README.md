# api

API（Fastify 5 + PostgreSQL + JWT）。

---

## 配置

複製範例檔並填入真實值：

```bash
cp .env.example .env
```

| 變數 | 預設值 | 說明 |
|------|--------|------|
| `API_PORT` | `8000` | 監聽 port |
| `API_HOST` | `0.0.0.0` | 監聽位址 |
| `DB_HOST` | `192.168.8.199` | PostgreSQL 主機 |
| `DB_PORT` | `5432` | PostgreSQL port |
| `DB_USER` | `postgres` | 資料庫使用者 |
| `DB_PASSWORD` | `postgres` | 資料庫密碼 |
| `DB_NAME` | `xxx` | 資料庫名稱 |
| `MEMBER_JWT_SECRET` | —（必填）| JWT 簽名密鑰，請設為長隨機字串 |
| `MEMBER_JWT_EXPIRES_IN` | `8h` | JWT 有效期限 |
| `MEMBER_AUTH_MODE` | `manual` | 認證模式：`manual` 或 `ad` |
| `MEMBER_AD_SSO_URL` | — | AD 模式：企業 CAS Server 端點 |
| `MEMBER_AD_ADDRESS_BOOK_URL` | — | AD 模式：企業通訊錄 API URL |
| `CORS_ORIGINS` | `http://localhost:5174` | 允許的前端來源（逗號分隔） |

### 認證模式

**手動模式**（`MEMBER_AUTH_MODE=manual`）：帳號密碼存於 PostgreSQL，以 bcrypt 雜湊驗證。

**AD SSO 模式**（`MEMBER_AUTH_MODE=ad`）：登入時向企業 CAS Server 驗證，成功後同步通訊錄並簽發 JWT。帳號 `auth_source=manual` 者仍使用本機驗證。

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

> 首次啟動時會自動建立所有必要的 PostgreSQL 資料表。
