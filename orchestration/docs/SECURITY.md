# 認證、授權與執行邊界

本文件說明目前程式的驗證方式與部署邊界。平台流程見[架構](ARCHITECTURE.md)，設定與掛載見[部署文件](DEPLOYMENT.md)。

## 入口認證

Orchestrator 的 [auth middleware](../src/middleware/auth.ts) 依序檢查：

| 方式 | Header | 身分 |
|---|---|---|
| A2A 服務密鑰 | X-A2A-Secret，使用者由 X-Forwarded-User 指定 | service |
| 管理員 API key | Authorization: Bearer API_KEY | admin，固定使用 api-user 身分 |
| Orchestrator JWT | Authorization: Bearer JWT | token 內的身分及角色 |
| 會員 JWT | Authorization: Bearer JWT，以 MEMBER_JWT_SECRET 驗簽 | 會員角色 |

使用者 JWT 必須含非空字串 `userId` 或 `sub`；缺少身分時回 401，不建立共用的 unknown 使用者目錄。多使用者操作應使用各自的會員 JWT；管理員 API key 不代表不同會員，使用同一把 key 的請求共用其固定身分。各節點共用一個 storage domain 時，也須使用同一套全域唯一的使用者識別。

API key 與服務密鑰使用常數時間比對。Session 與檔案 API 依已驗證使用者檢查歸屬；Compose 管理 API 另限管理員。JWT 使用 HS256 驗簽與期限檢查，沒有撤銷清單查詢。

`/a2a` 使用服務密鑰或有效委派 capability；Card、protocol 與管理路由的授權契約見 [A2A.md](A2A.md#認證與相容性)。

### 生產環境密鑰強制驗證

`NODE_ENV=production` 時，[config.ts](../src/config.ts) 要求 JWT_SECRET、A2A_SHARED_SECRET 已設定且不是內建／範例預設值，API_KEY 非空；DELEGATION_CAPABILITY_SECRET 若有設定也檢查預設值，省略時沿用 A2A_SHARED_SECRET。失敗會輸出 SECURITY 錯誤並以 exit 1 結束。

MEMBER_JWT_SECRET 省略時沿用 JWT_SECRET。Orchestrator 自簽 token 預設 30 天有效；更換 JWT_SECRET 後須重新登入。A2A 服務密鑰在同信任域節點間須一致。

## Rate Limiting

| 範圍 | 限制 |
|---|---|
| 全域 | 每個使用者鍵 15 分鐘 1000 次，排除 /a2a 與 /health |
| /auth/token | 每 IP 15 分鐘 30 次 |

全域計數鍵取自直接解碼的 JWT 身分，無法解析時用 IP；此階段尚未驗簽，僅用於分組，不等於完成認證。限流器位於 HTTP 日誌 middleware 前，遭提早拒絕的請求可能只有 HTTP 回應與容器輸出。

## Agent Runner 網路現況

Runner 除 `/health` 外要求 X-A2A-Secret；未設定服務密鑰時回 503，缺少或不符時回 401。參考 Compose 保留各 Runner 的獨立 host port，使用者一般操作經 Orchestrator。

服務密鑰也存在 Runner 環境變數，Agent shell 可讀。Runner 的服務 API 以該密鑰信任呼叫方，不能把它當成不受信任 Agent 之間的隔離。managed direct 的 Session grant 與委派 storage grant，則另驗證 context、目標、使用者綁定與期限。

## 輸入與系統提示

[Prompt Guard](../container/runner/src/middleware/prompt-guard.middleware.ts) 檢查 prompt、steer、follow-up 的訊息長度與注入樣式：超過 32000 字元回 MESSAGE_TOO_LONG，符合模式回 PROMPT_INJECTION_DETECTED，並寫入 Runner WARN 日誌。模型容量另由 Context Guard 檢查。

Runner 從 Agent 配置來源載入提示與 Skills；使用者 cwd 裡的同名資源作為資料。SecureResourceLoader 與 OperationalResourceLoader 加入安全、操作、使用者根目錄與 Skill 指引。這些提示影響模型行為，不提供作業系統隔離或逐次操作核准。

## 委派與檔案控制

- 受管 direct Session 的委派工具使用中央簽發的短效 capability，綁定使用者、來源 alias、Session、父 Run 與期限。Runner 的 `ORCHESTRATOR_URL` 須指回同一中央入口；入口檢查父工作仍有效、該 alias 已啟用 delegation 及 `allowedTargets`。
- delegated Session 的標準工具限完成交接與受管前景 subagent。共用服務密鑰仍有上述執行邊界限制。
- 檔案 API 與 link_file 從驗證身分決定使用者根目錄，檢查相對路徑、各層符號連結與檔案存在。
- 跨主機檔案參照要求相同 storageDomainId；儲存使用者受 Session grant 或 storageGrant 簽章保護。授權範圍為使用者檔案根目錄。
- 外部下載是獨立的單檔 bearer 票證，不是上述使用者授權或 JWT。票證使用專用金鑰驗證及加密，綁定使用者、fileId、檔案 SHA-256 與期限。取得連結者在到期前能讀取該版本，故應限可信接收方、使用 HTTPS，並在代理與外掛日誌遮蔽票證。
- 匿名外部 Card 必須明確登錄 `a2a.auth: "none"`。無論直聊或委派，Card 與 RPC 都不接收平台服務密鑰、會員標頭、Session／儲存／工具 grant 或委派 capability。標準附件仍可按需提供單檔短效網址，不授權檔案樹。平台不會替需要 OAuth 或自訂 API key 的獨立服務自動登入。
- 共用儲存的輸入參照不是公開下載網址。工具要求對外發布時，Runner 以已配置的 Orchestrator 回呼、服務身分及限時單檔授權交換下載網址。單靠檔名、fileId 或模型提供的連結不足以簽發票證；對外只傳下載網址，不傳交換授權或服務憑證。
- 上傳預設上限 10 MB，由 MAX_FILE_SIZE_MB 設定；類型由副檔名及內容檢查，拒絕執行檔／安裝檔。
- 下載使用 Content-Disposition: attachment 與 X-Content-Type-Options: nosniff。委派 artifacts 最多 8 個完成檔案，來源計算 SHA-256 驗證交付內容。

## 部署邊界

| 項目 | 目前行為 |
|---|---|
| 共用儲存 | Runner 掛載完整 share，內建 bash／read／write 可用絕對路徑；cwd 與 File API 檢查不是 shell 沙箱 |
| Agent 配置 | dev Compose 的 /agent-config 為唯讀；qas／prod 參考配置為讀寫，shell 可影響後續 Session |
| 認證資料 | pi 認證掛載對 shell 可讀，參考 Compose 為讀寫 |
| Docker socket | Orchestrator 掛載 socket，具 Docker daemon 管理能力，API 限管理員 |
| CORS | Orchestrator 使用 cors() 允許來源，未配置來源白名單 |
| WebSocket | /api/ws 以 API key 檢查連線；token 只用於計數，未驗簽。通道目前只提供連線確認與 ping／pong |

**目前沒有跨使用者的 Agent shell 隔離。** cwd 與檔案 API 的歸屬檢查不能限制 bash、程式或絕對路徑操作；整份 SMB、共用執行帳號及服務憑證仍屬同一信任範圍。檔案流程測試檢查使用者歸屬，不驗證作業系統層級的執行隔離。涉及互不信任使用者時，必須另提供每位使用者的檔案可見範圍與執行隔離；目前不可宣稱為強隔離的多租戶環境。檔案與日誌包含對話或工具資料，保存方式見[檔案管理](ARCHITECTURE.md#檔案管理)及[日誌管理](ARCHITECTURE.md#日誌管理)。
