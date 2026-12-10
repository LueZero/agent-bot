# Agent Bot Orchestration 架構

本文件說明對話、代理人委派、對話管理、檔案管理與日誌管理。四種既有對話流程包含檔案上傳、讀取、產出及下載；即時語音另標示已實作及規劃中的範圍。

代理人內部的 Agent loop、工具載入、subagent、模型容量與 Context 管理，請見 [pi-agent-design/README.md](pi-agent-design/README.md)。協定細節見 [A2A.md](A2A.md)，建置與維運見 [DEPLOYMENT.md](DEPLOYMENT.md)，新增代理人見 [AGENT.md](AGENT.md)。完整文件入口見 [README.md](README.md)。

## 目錄

- [總覽](#總覽)
- [對話流程](#對話流程)
  - [一般訪問：本機代理人](#一般訪問本機代理人)
  - [跨主機訪問：遠端代理人](#跨主機訪問遠端代理人)
  - [代理人委派本機代理人](#代理人委派本機代理人)
  - [代理人委派跨主機代理人](#代理人委派跨主機代理人)
  - [代理人查詢與委派工具](#代理人查詢與委派工具)
  - [外部代理人發現（尚未實作）](#外部代理人發現尚未實作)
- [即時語音代理人](#即時語音代理人)
  - [語音對話流程](#語音對話流程)
  - [語音代理人與工具](#語音代理人與工具)
  - [委派、追問與上下文](#委派追問與上下文)
  - [插話、安全與風險](#插話安全與風險)
  - [目前實作與驗收](#目前實作與驗收)
- [對話管理](#對話管理)
  - [對話與執行的關係](#對話與執行的關係)
  - [建立、續聊與歷史](#建立續聊與歷史)
  - [執行、重連與停止](#執行重連與停止)
  - [聊天工作區的狀態與能力](#聊天工作區的狀態與能力)
  - [用量與 Context 顯示](#用量與-context-顯示)
  - [刪除與保留](#刪除與保留)
  - [執行政策與逾時](#執行政策與逾時)
- [檔案管理](#檔案管理)
  - [共用 SMB 檔案空間](#共用-smb-檔案空間)
  - [上傳與讀取](#上傳與讀取)
  - [產出與前台下載](#產出與前台下載)
  - [A2A 檔案參照與委派](#a2a-檔案參照與委派)
  - [工作目錄與工具](#工作目錄與工具)
  - [檔案 API 與部署](#檔案-api-與部署)
- [日誌管理](#日誌管理)
  - [產生方式與存放位置](#產生方式與存放位置)
  - [查閱與追蹤](#查閱與追蹤)
  - [日期分檔與保留](#日期分檔與保留)

## 總覽

使用者與 Web 只連一個中央 Orchestrator。中央目錄可登錄本機 Runner、另一台主機上的受管 Runner，或獨立實作的相容 A2A 服務。使用者能選取其中的代理人直聊；已獲授權的父 Run 也可透過中央入口委派。

```mermaid
flowchart LR
    U["使用者／外部系統"] <-->|HTTP／Web SSE| O["入口 Orchestrator<br/>認證、路由、對話與檔案管理"]
    O <-->|本機直聊：Prompt SSE| L["本機 Runner<br/>AgentSession、模型與工具"]
    O <-->|本機委派：A2A| L
    O <-->|遠端直聊與委派：A2A SDK| R["Card 宣告的服務<br/>遠端 Runner 或獨立代理人"]
```

| 元件 | 主要責任 | 資料歸屬 |
|---|---|---|
| Agent Bot Web | 選代理人、送訊息、顯示進度與結果、管理檔案 | 持有登入 Token、Run ID 與續接游標 |
| Orchestrator | 驗證使用者、管理 Session／Run、查詢代理人、委派准入、A2A Client、檔案 API | 使用者對話索引、父子關係、遠端 binding、Run／Task 對應及遠端直聊的 UI 歷史 |
| Runner | 執行模型與工具、保存模型脈絡、提供 A2A Server | JSONL 歷史、執行紀錄、A2A Task 與操作日誌 |
| 獨立 A2A 服務 | 提供 Card、處理標準 Message／Task 與附件 Part | 自行分配遠端 context，自行管理模型、儲存及保存政策 |

前端不組裝 Runner URL，也不保管遠端服務憑證。Session 與檔案 API 的所有權由伺服器檢查；Runner 的共用密鑰與多使用者檔案系統隔離限制，統一見 [SECURITY.md](SECURITY.md)。

Agent Bot 的 `/chat` 整合 [agegr/pi-web](https://github.com/agegr/pi-web) 聊天工作區，包含對話清單、工具執行過程、檔案樹及右側文件／互動網站預覽。代理人選擇、對話分析與有權限者的排程入口接在聊天上方「工具」之後；手機版放在同一工具列的「更多」區。平台功能由左側 Agent Bot 選單開啟，左下角開啟設定與帳號操作；設定中的模型與技能資訊取自平台代理人配置。

圖片保留在聊天內；檔案上傳及預覽由入口驗證本人檔案權限。前端沿用平台的 Session、Run、A2A 與 SMB 契約，不需要上游 Next.js 後端。詳細接線及功能範圍見[串流介面與呈現層](pi-agent-design/13-web-interface.md)。

對話名稱、預覽、釘選、封存與已讀屬顯示資料，保存於 `SESSION_ROOT/workspace-ui`，依使用者與代理人分開，不改變執行端 Session。刪除仍使用下述對話與委派清理流程；模型、工具及技能由 Agent 配置管理。

## 對話流程

以下四張圖描繪受管 Runner 的流程。決定附件傳法的是目標的能力、信任關係與實際掛載，不是兩個容器是否在同一主機。使用者一律從自己的入口下載產物。

| 情境 | 入口到執行端 | 對話模式 | 檔案流 |
|---|---|---|---|
| 一般訪問本機代理人 | Runner Prompt SSE | direct | 上傳與產出在同一使用者目錄，Runner 直接讀寫 |
| 跨主機訪問受管 Runner | A2A ＋ Card 宣告的 Session v1 | direct | 協商相同儲存域與授權參照，遠端讀寫同一份檔案 |
| 委派受管代理人（同機不同容器或跨主機） | A2A SDK ＋平台委派擴充 | delegated child | `Message.metadata` 帶授權參照；目標讀寫同一份 SMB，交回產出參照 |
| 訪問或委派獨立代理人 | 標準 A2A SDK | direct 或來源的 delegated child；遠端回覆 Message／Task | `Message.parts` 帶檔名、類型與短效網址；回傳檔案由入口驗證後存入原使用者目錄 |

受管 Runner 若宣告的儲存域不同，帶檔委派會被拒絕，不會自動改用下載網址。獨立代理人不必掛載平台 SMB，但其 Card 必須接受附件類型，且接收端能連回下載網址。標準直聊不要求提供 Session v1；重播執行、停止與清理不是 A2A 通用保證。

### 一般訪問：本機代理人

```mermaid
flowchart LR
    W["使用者／Agent Bot"] -->|1. 上傳檔案| O["入口 Orchestrator"]
    O -->|2. 寫入使用者目錄<br/>回傳附件參照| N[("共用 SMB<br/>/agent-data/userId/")]
    W -->|3. 訊息＋選定檔案參照| O
    O -->|4. direct Session／Prompt SSE<br/>綁定 cwd 與授權附件| R["本機 Runner"]
    N -->|5. read／專業工具讀取| R
    R -->|6. write／程式直接產出| N
    R -->|7. link_file＋回覆事件| O
    O -->|8. Web SSE／檔案卡| W
    W -->|9. 點擊下載| O
    N -->|10. 入口讀取檔案| O
    O -->|11. 回傳下載內容| W
    O -.-> S[("Session／Run 索引")]
    R -.-> H[("本機 Session JSONL<br/>與執行紀錄")]
```

1. Web 建立 direct Session；上傳時由入口驗證使用者與相對路徑，直接寫入 SMB，取得檔案參照。
2. 送訊息只附選定的參照，入口驗證後傳給 Runner；Runtime 將 cwd 設為使用者 SMB 根目錄，並提供附件完整路徑。
3. Runner 使用 `read` 或專業工具讀取，依使用者／Skill 要求直接寫出到同一檔案樹；`link_file` 驗證已存在的檔案並取得下載參照。
4. 前台顯示結果與檔案卡。使用者點下載時，入口再次驗證並從 SMB 讀取，無須經 Runner 的 workspace API。

### 跨主機訪問：遠端代理人

```mermaid
flowchart LR
    W["使用者／Agent Bot"] -->|1. 上傳檔案| O["入口 Orchestrator<br/>A2A Client"]
    O -->|2. 直接寫入、取得參照| N[("同一 SMB 使用者目錄<br/>兩端容器均掛載 /agent-data")]
    O <-->|3. 驗證 Session v1<br/>及共用檔案能力| C["遠端 Agent Card"]
    O -->|4. context／A2A Message<br/>訊息＋授權檔案參照| R["遠端受管 Runner"]
    N -->|5. 遠端直接讀取附件| R
    R -->|6. 產出直接寫入| N
    R -->|7. Task 結果＋產出參照| O
    O -->|8. Web SSE／檔案卡| W
    W -->|9. 下載請求| O
    N -->|10. 入口讀檔回傳| O
    O -->|11. 回傳下載內容| W
    O -.-> S[("direct Session、固定 binding<br/>Run／Task、事件與 UI 歷史")]
    R -.-> H[("遠端 context<br/>模型歷史與 Task")]
```

1. 圖中是受管模式。中央 Catalog 以 `a2a.cardUrl` 登錄 Runner 本身的 Card；入口驗證介面、認證及 Session v1。要使用檔案時，另確認雙端的 `storageDomainId` 與使用者儲存身分映射。
2. 入口先保存 `creating` 與固定的遠端 binding，再透過 Session Extension 建立 context；遠端確認 active 後才啟用對話。
3. 檔案由入口上傳到 SMB。每輪 A2A Message 帶授權參照，遠端將它解析到同一使用者目錄，直接讀取及寫入；入口保存 Run／Task 與產出參照後轉成 Web SSE。
4. 下載由使用者入口從 SMB 提供。受管目標未支援共用檔案時，帶檔請求在執行前拒絕。模型覆寫仍不支援。

若選取的是標準 A2A 1.0 `HTTP+JSON` Card，入口不呼叫 Session v1，也不要求對方有 Pi：第一輪送標準 Message，從回覆取得對方分配的 context，再用於後續輪次。請求／回覆都可含標準檔案 Part；中央入口保存本人的聊天歷史。匿名端點必須設定 `a2a.auth: "none"`，不傳內部憑證。詳見 [A2A 契約](A2A.md#遠端對話管理)。

### 代理人委派本機代理人

```mermaid
flowchart LR
    W["使用者／Agent Bot"] -->|1. 上傳| O["來源 Orchestrator<br/>准入檢查、A2A Client"]
    O -->|2. 直接寫入 SMB| N[("共用 SMB<br/>同一使用者檔案樹")]
    P["父 Runner<br/>direct Session／父 Run"] -->|3. list_agents → 委派工具<br/>任務＋檔案參照| O
    N -->|父 Agent 讀取附件／產出| P
    O -->|4. Card → A2A Task<br/>child＋授權檔案參照| T["本機目標 Runner<br/>delegated child Session"]
    N -->|5. child 直接讀取| T
    T -->|6. 產出直接寫入| N
    T -->|7. delegate_status<br/>狀態、摘要、產出相對路徑| O
    O -->|8. 工具結果與同一份產出參照| P
    P -->|9. link_file／彙整回覆| O
    O -->|10. Web SSE／檔案卡| W
    W -->|11. 下載請求| O
    N -->|入口讀檔回傳| O
    O -->|12. 回傳下載內容| W
    O -.-> S[("父 Session → child Session<br/>每次委派各有 Run")]
```

父 Agent 先查詢目標，再提供完整任務說明。Orchestrator 驗證父 Session／Run、短效 capability、`allowedTargets` 與並行限制，建立或沿用 child，讀取本機 Runner 的 Card 後以 A2A 呼叫。

本輪已選的附件由委派工具自動帶入，不必再填 `filePaths`。若模型照抄 Runtime 顯示的已選附件完整路徑，工具沿用同一筆檔案識別，不會把該路徑當成新附件送出。額外指定的工作區檔案仍須使用本人目錄下的相對路徑。工具發現路徑參數格式不符時，不派出任何工作，當輪即可修正；這與已派出工作但結果或交接未確認時的禁止重送不同。

目標 child 有自己的歷史，不會自動繼承父對話。`delegate_status.artifacts` 列出已寫入使用者目錄的相對路徑；來源檢查檔案並在 Run 記錄產出參照。成功的委派在 `tool_end.fileArtifacts` 及歷史的 `fileArtifact` 區塊交付已驗證的檔案卡，前台直接使用，不依賴父 Agent 重抄網址或重建檔案。模型可用 `relativePath` 繼續操作已交付的檔案。

### 代理人委派跨主機代理人

```mermaid
flowchart LR
    W["使用者／Agent Bot"] -->|1. 上傳| O["來源 Orchestrator<br/>准入檢查、A2A Client"]
    O -->|2. 寫入使用者目錄| N[("主機 A 與 B 共用 SMB<br/>容器內同為 /agent-data")]
    P["父 Runner<br/>direct Session／父 Run"] -->|3. list_agents → 委派工具<br/>任務＋檔案參照| O
    O -->|4. Card 驗證儲存域<br/>A2A Task＋授權參照| T["遠端受管 Runner<br/>delegated child context"]
    N -->|5. 遠端 child 直接讀取| T
    T -->|6. 產出直接寫入| N
    T -->|7. 狀態、摘要、產出參照| O
    O -->|8. 工具結果| P
    N -->|父 Agent 直接讀取產出| P
    P -->|9. link_file／彙整回覆| O
    O -->|10. Web SSE／檔案卡| W
    W -->|11. 下載請求| O
    N -->|入口讀檔回傳| O
    O -->|12. 回傳下載內容| W
    O -.-> S[("本地 delegated child 記錄<br/>Run 與遠端 Card 關聯")]
    T -.-> H[("遠端 context／Task／歷史")]
```

委派工具與本機相同，差別在 Card URL 與資料保存位置：

- Card 宣告 `urn:iotbot:delegation:v1` 時，入口帶單層委派 envelope，目標以 delegated 模式執行，提供 `delegate_status`，不提供再次委派工具。
- 標準 A2A 目標收到 Message 並回覆 Message 或 Task。入口仍保存本地 child 記錄，但不能保證對方使用平台 child 模式、提供結構化交接或限制再次委派。
- 共用檔案要求 Card 宣告共用檔案能力、相同儲存域與已驗證使用者映射，A2A 只傳參照。獨立 Agent 不需掛載 SMB，依雙方支援的媒體類型以標準 Part 收發檔案。

### 代理人查詢與委派工具

| 工具 | 誰使用 | 重點與主要參數 |
|---|---|---|
| `list_agents` | 開啟委派的 direct Session | 無參數；回傳可委派目標的 `id`、`name`、`description`、`location`，以及 Catalog 明確宣告的 `skills`。依 `a2aEnabled`、路由及 `allowedTargets` 篩選；不是健康檢查，也不自動搜尋外部主機 |
| `delegate_agent` | 同上 | `{toAgentId, prompt, filePaths?, timeoutMs?}`；委派單一目標並等待結果，目標 ID 使用查詢結果原值 |
| `delegate_parallel` | 同上，且 `maxParallel ≥ 2` | `{tasks: [{toAgentId, prompt, filePaths?}], timeoutMs?}`；一次 2..`maxParallel` 個不同目標，各任務須互相獨立 |
| `delegate_status` | 平台 delegated Session | `{status, summary, remaining?, artifacts?}`；`success` 或 `needs_confirmation`，後者必填 `remaining`；有效回報立即結束該次委派 |

建議工具順序：`list_agents {}` → `delegate_agent {toAgentId:"查詢所得 ID", prompt:"任務、必要資料與交付要求"}` → child `delegate_status` → 父 Agent 彙整。委派工具以 `filePaths` 指定目前使用者根目錄內的檔案，並自動合併本輪附件。

**檔案參數：**訊息附件使用 `fileRefs`，委派工具以 `filePaths?: string[]` 指定使用者根目錄內的額外檔案。Runtime 自動傳遞本輪已選附件，父 Agent 不需要先讀取或抄入路徑。受管子代理人的 `delegate_status.artifacts` 保留最多 8 個相對路徑，基準為同一使用者 SMB 根目錄。中央驗證後平台直接提供檔案卡；`link_file` 用於直聊中自行產出的檔案，見[產出與前台下載](#產出與前台下載)。

- `delegation.enabled: true` 決定 direct Session 能否發起委派；`a2aEnabled` 決定能否成為委派目標；`allowedTargets` 可再縮小清單。
- 被委派者沒有 `list_agents`／`delegate_agent`／`delegate_parallel`。同容器的 `subagent` 是另一種機制，見 [SUBAGENT.md](SUBAGENT.md)。
- `delegate_agent` 與 `delegate_parallel` 本身依序執行；平行只在同一批工具內，預設最多 2 個目標、上限 8。
- 相同父 Session 再委派相同 Agent，沿用固定 child Session 與歷史；每次執行仍有自己的 Run。child 不接受前台續聊。
- 派送前明確拒絕（例如附件不存在、目標不在目錄、超出准入上限）不會鎖住本輪，父 Agent 可以修正原因。工作已可能送達但結果不明，或需要使用者確認時，只限制該目標在本回合再次接單；不得將待確認的工作改派來繞過確認。其他目標仍可處理使用者已要求的獨立工作。平行批次若包含待確認目標，整批在派送前拒絕。

`list_agents` 呼叫入口 `/a2a/agents`，委派工具呼叫 `/a2a/delegations/stream`；由 Orchestrator 擔任 A2A Client。Card skills 是能力描述，內部 pi Skills 是操作知識，兩者不會自動互相匯出。協定、路由設定與認證見 [A2A.md](A2A.md)。

### 外部代理人發現（尚未實作）

現行由管理員登錄 a2a.cardUrl，list_agents 讀取本機 Catalog。外部發現的後續流程為：

```mermaid
flowchart LR
    S["管理員設定信任來源<br/>單一 Card／主機索引／Registry"] --> F["取得候選 Card"]
    F --> V["驗證介面、origin<br/>認證與 extensions"]
    V --> P["候選清單<br/>等待管理員核准"]
    P --> C["寫入本機 Catalog<br/>設定 alias 與 allowedTargets"]
    C --> L["list_agents 可查詢"]
    C --> R["背景刷新<br/>失效時標記 unavailable"]
```

來源索引只提供候選 Card URL，能力以各 Card 為準；新目標經核准才開放。刷新不能擴大 allowlist，介面 origin 或認證改變需重新核准；來源失效時保留既有對話 binding。候選保存、核准介面及背景刷新均尚未實作。

## 即時語音代理人

`voice` 是獨立的 Node.js 語音代理人服務，使用 native 或 Node ADK 執行時，透過共同的 Provider 介面串接即時模型。它有自己的角色、工具與會話，可直接與使用者對話；需要平台代理人處理時，任務送至目前使用者選定的聊天室 Session。服務可共用，每條語音連線的會話隔離。

語音呼叫目前聊天室的 direct Session，不為語音另建平台代理人對話。語音服務啟動、參數、角色與 Skill 設定，以及部署注意事項見 [voice README](../../voice/README.md)；驗收範圍見[目前實作與驗收](#目前實作與驗收)。

```mermaid
flowchart LR
    U["使用者"] <-->|"說話、播放、插話"| W["聊天室"]
    W <-->|"授權語音連線"| O["Orchestrator<br/>使用者與 Session 授權"]
    subgraph V["voice（Node.js）"]
        A["語音代理人（native／ADK）<br/>角色、工具、會話"]
        P["Provider Adapter<br/>音訊及工具事件轉換"]
        A <--> P
    end
    O <-->|"音訊、工具與結果"| A
    P <-->|"即時音訊與事件"| M["即時模型<br/>Gateway／原廠／自架"]
    O <-->|"既有 direct Session"| T["使用者選定的代理人"]
    T <-->|"需要時經 Orchestrator A2A 委派"| S["獲准的委派目標"]
```

### 語音對話流程

1. 使用者在聊天室開啟語音，入口驗證使用者及目前所選 direct Session。使用者可直接與語音代理人互動。
2. 角色指令預設引導一般問題、任務及追問呼叫 `ask_selected_agent`；語音操作或明確詢問語音代理人本身可直接回答。入口以已驗證的綁定使用者、代理人與 Session 執行，不接受模型指定身分。
3. 本機 direct Session 維持 Prompt SSE；遠端 direct Session 使用已綁定的 A2A 目標與其支援的 context。每次任務有新的 Run，但沿用原有聊天室。
4. 目前代理人依自身權限使用工具或 A2A 委派；結果回到語音代理人播報。任務完成、暫停或失敗後畫面重新讀取原對話；任務文字是模型提供的工具參數，可能不是逐字稿。
5. 代理人追問時，使用者可回覆並透過語音代理人再次呼叫同一 Session。插話停止舊音訊播放，不自動取消已派出的任務。

### 語音代理人與工具

語音角色及技能由 `voice` 獨立配置，`ask_selected_agent` 只能送文字到連線綁定的聊天室；其他代理人的發現與委派由該聊天室代理人處理。語音 Session 和聊天室 Session 不自動交換完整歷史。角色、技能、供應商擴充及上游協定限制見 [voice README](../../voice/README.md)。

角色指令不能保證上游每輪都呼叫工具；畫面顯示是否已呼叫或正在處理，不能將語音代理人自行回答當作所選代理人的結果。因政策暫停時，同一語音連線中沒有新語音回合前入口拒絕再次執行。

### 委派、追問與上下文

- 重開語音只重建即時語音連線；仍使用畫面綁定的 direct Session。一般語音互動不自動進入聊天歷史；實際提交的任務及代理人回覆依既有 Session 儲存。
- 所選代理人可依既有 A2A 機制委派並沿用 child；語音不另建 child。標準 A2A 外部目標的 `input-required` 仍須另行驗證。
- 代理人忙碌時明確回報，不建立另一個 Run 或自動重送。畫面顯示處理與錯誤狀態，並在完成後讀取目前 Session 的實際歷史。

### 插話、安全與風險

- 插話立即停止播放並過濾舊回覆音訊，但不自動取消已派出的任務；目前沒有語音取消工具。任何停止操作都需確認目標 Run 的停止狀態，不能假設已發生的操作會回滾。
- 既有委派驗證使用者、父 Session／Run、`delegation.enabled`、`allowedTargets` 與並行限制。語音入口不得繞過這些檢查；工具與上游輸出均不構成操作授權。
- 語音辨識或代理人名稱可能有歧義；模型應詢問，但不能保證不會誤判。語音本身不是高風險操作的安全確認，仍需平台實際支援的授權與確認機制。
- 斷線、逾時或取消未確認時不得當成任務成功，也不得自動重做可能有副作用的工作；需保留 Run 狀態並向使用者說明。
- 音訊格式、VAD、插話、工具宣告與結果續答依模型協定驗證；不能只更換 URL 就假設相容。角色和憑證由受保護的部署配置提供，另注意上游資料保存政策。

### 目前實作與驗收

工具需在語音服務與 Orchestrator 雙方啟用。設定及 Node ADK 相容性見 [voice README](../../voice/README.md)。

本機及遠端流程已有模擬測試；上游測試範圍見 [voice README](../../voice/README.md)。實際登入入口、真實遠端主機、麥克風／揚聲器及播放位置同步仍需驗收。

## 對話管理

### 對話與執行的關係

| 名稱 | 管理的內容 |
|---|---|
| direct Session | 使用者直接選擇某個 Agent 的持續對話，可依設定委派 |
| delegated child Session | 父 Session 對某個目標的委派脈絡；保留多次委派歷史，只供父對話檢視 |
| Run | 一次訊息、壓縮或委派執行，管理期限、狀態、取消與用量 |
| A2A context／Task | context 關聯遠端多輪脈絡；Task 表示一次遠端工作。受管 Session v1 另以 `operationId=runId` 保存 Task 對應及去重 |

Orchestrator 管使用者擁有權與父子索引；Runner 管模型歷史與執行資源。目前讓同一使用者的所有 Agent／Session 共用 `/agent-data/<userId>`，作為 cwd 與檔案根目錄。Session 歷史仍各自保存，不在 SMB 檔案樹建立每個 Session 或 Agent 的固定子目錄。

### 建立、續聊與歷史

- **本機 direct**：入口建索引，Runner 建立／恢復 JSONL；續聊沿用相同 Session，歷史由入口經授權讀取 Runner。
- **受管遠端 direct**：建立前固定 Card、介面、管理 URL 與 context binding。建立逾時保留 `creating`，以同一 context 重試；既有對話不隨 Catalog 變更自動搬移。入口保存 UI 歷史，Runner 保存模型脈絡。
- **標準遠端 direct**：入口保存本地 Session、Card／介面及歷史；有遠端 `contextId` 才在下一輪帶回，不將本地識別指定給對方。
- **委派 child**：中央入口以父 Session＋目標 alias 產生固定的本地識別；再次委派時沿用。對普通 Card，第一輪不傳本地識別，後續只對原介面帶回對方已回覆的 `contextId`。對方沒提供時，本地仍有委派記錄，但不保證遠端續接脈絡。
- 使用者可列出與操作自己的對話；child 是唯讀檢視，後續要求由父對話再次委派。

工作區以「代理人＋Session ID」辨識對話，後端仍使用原有識別碼。直接開啟委派子對話時，上方顯示返回父對話按鈕；前端先在本人全部對話中核對父對話與代理人，再切換至該代理人的工作區。父對話已不存在或代理人無法存取時顯示原因，不建立替代對話。切換工作區只改變檢視，不送出 Prompt 或啟動委派。

若受管遠端 direct 需發起委派，Runner 的 `ORCHESTRATOR_URL` 必須連到同一中央入口。中央以使用者所選的 alias 政策、父 Session／Run 核准委派，Runner 還需啟用 direct 委派工具。獨立服務不會取得這份 capability。

### 執行、重連與停止

| 情況 | 管理方式 |
|---|---|
| 同 Session 已有 Run | 回 `SESSION_BUSY`；不另外排入第二個執行 |
| 本機 direct 串流斷線 | 沿用取消行為；停止是否完成仍以 Runner 確認為準 |
| 受管 direct 串流斷線 | 解除訂閱，Task 繼續；以同一 Run、相同內容及 `Last-Event-ID` 續接，入口回放已保存事件 |
| 受管 Session v1 operation 重送 | 相同 operation 與內容回到原 Task；內容不同回衝突，不重新執行副作用 |
| 標準 direct 中斷 | 查詢原 Run 的紀錄，不重送結果不明的 Message；不承諾對方支援去重、重播或停止 |
| 支援停止的 Run | 取消指定 Run／Task；未確認停止時保留 `cancelling` 與鎖，回報 `STOP_UNCONFIRMED` |
| 串流未確認終態 | 查詢 `GET /api/sessions/:id/runs/:runId`；未知結果不視為成功 |
| 程序重啟 | 對帳持久 Run／Task；未確認的執行不自動重做可能有副作用的工作 |

標準服務可直接回覆 Message，不一定建立 Task；回覆 Task 時只追蹤同一 Task。委派內部 SSE 可在同一程序內以相同 Run 重連回放；它的記憶體回放不等於受管 direct 的持久事件紀錄。取消不回滾已發生的外部變更，也不刪除 child。

### 聊天工作區的狀態與能力

聊天工作區由 Orchestrator 查詢實際狀態，不只依賴目前瀏覽器保存的 Run ID。查詢不建立或還原 AgentSession、不啟動模型，也不重送 Prompt。

```mermaid
flowchart LR
    W["Agent Bot 工作區<br/>狀態、工具、等待訊息"] -->|JWT＋Session／Agent| O["Orchestrator<br/>檢查所有權與 Run 紀錄"]
    O -->|本機：唯讀 runtime| L["Runner<br/>執行鎖＋Pi AgentSession"]
    O -->|受管遠端：固定 Session binding<br/>read grant| A["A2A Session v1<br/>runtime 查詢"]
    A --> L
    L -->|實際 Run、模型、工具<br/>使用者等待訊息| O
    O -->|狀態＋可用操作| W
```

- `GET /api/sessions/:id/runtime?agentId=...` 回傳 `idle／running／cancelling／unknown`、實際 Run、模型、工具參數及可用操作。工具取自目前 Session 實際啟用的工具；Session 未載入或舊端點不支援時標示未取得，不以設定檔冒充實際能力。
- 清單使用 `POST /api/sessions/runtime`，每批最多 32 筆、最多四筆並行，整批先驗證所有權；只讀指定 Session 的 Run 紀錄，不掃描其他使用者。委派子對話維持唯讀。
- 換瀏覽器或重新整理後可查詢既有 Run；只有 `controls.abort` 為真才顯示停止。這種觀察不重開 Prompt 串流；執行完成後重新載入歷史。本機原串流斷線的取消行為不變。
- `unknown` 和 `cancelling` 不接受新工作；未能確認結果不推定閒置。有明確 Run 身分時仍可要求停止，控制請求由原端點再次驗證。
- steer 與 follow-up 沿用 SDK 兩種輸入時機，不建立第二個 Run 佇列。畫面只顯示目前程序已接收、且仍在 SDK 等待的使用者補充文字，濾掉內部提示；受理不代表已執行，不提供全域先後順序或佇列撤回。

對受管 Runner，遠端狀態查詢是 Session v1 的可選能力 `observationVersion:1`，建立 context 時一起固定保存。舊 binding 不重新解析 Card 或換端點；無法確認時顯示未知，工具與等待訊息標示不支援。

對普通 Card，中央 Run 紀錄就能區分 `idle`／`running`，不探測遠端模型。`availability:"available"`、`loaded:false`、`model:null` 不互相矛盾。只在 idle 開放 `controls.prompt`；`abort`、`steer`、`followUp`、`compact` 都不開放。Web 按 controls 顯示操作，不把沒有 Runner 指標誤判為不能聊天。

遠端委派子對話以來源的 Run 紀錄顯示完成或待確認；刪除 grant 不會擴權成讀取能力或傳送訊息。

### 用量與 Context 顯示

聊天上方摘要與點開後的統計使用同一份用量，包含輸入、輸出、快取讀取／寫入與已回報費用。這是目前選取對話的累計值；父對話與各委派子對話分別計算，不合併成整棵委派樹的帳單。

- `GET /api/sessions/:id/stats?agentId=...&live=0` 讀取已保存資料。本機及遠端 direct 的累計用量來自 Session 索引；委派子對話優先加總同一使用者、代理人及 Session 的 Run 用量，沒有 Run 用量時使用索引值。
- Context 佔用表示目前模型脈絡的大小，與累計 Token 不同。本機即時查詢只對宣告唯讀觀察能力且已載入的 Runner 讀取 stats；遠端 direct 使用已保存的 Context 回報。未取得時不以累計 Token 推算百分比。
- 尚未回報用量時保留對話名稱與統計入口。讀取統計不還原 AgentSession、不啟動模型，也不重送 Prompt。

### 刪除與保留

```mermaid
flowchart LR
    U["刪除父對話"] --> T["依使用者／父 Agent 找子樹<br/>保存 tombstone、標記 deleting"]
    T --> I["清理父／子對話 UI 紀錄<br/>名稱、預覽、釘選、封存、已讀"]
    I --> C["停止各端工作<br/>清理 Session JSONL／Task"]
    C --> Q{"執行與 UI 資料都已確認清理？"}
    Q -->|是| D["移除 Session／Run／Task 資料<br/>保留最小 tombstone"]
    Q -->|否| P["202 SESSION_DELETE_PENDING<br/>保留 binding、背景重試"]
    P --> I
```

| 對話位置 | 目前清理方式 |
|---|---|
| 本機 direct／本機 child | 呼叫 Runner 刪除 Session，確認後清除入口索引 |
| 受管遠端 direct | 直接向 Runner 發 Session v1 DELETE；只有 HTTP 200 且 `status:"deleted"` 才確認遠端清理 |
| 受管遠端委派 child | Card 宣告 `delegatedDeletion:true` 時，以固定的刪除 binding 與簽章 delegated grant 向 Runner 請求清理；確認 200 `deleted` 才算遠端完成 |
| 普通 Card direct／標準委派 child | 只清本地對話與執行記錄；標準 A2A 沒有通用的 context 刪除 API。不能宣稱對方的工作或資料也已清除 |
| 須清理的受管端點失聯或未確認 | 保留 `deleting` 與清理資訊，回 202，再依固定 binding 重試 |
| Web UI 索引 | 清理父／子對話在各代理人 UI 檔案中的名稱、預覽、釘選、封存與已讀紀錄；其他有效對話與專案設定保留 |
| 瀏覽器 | 接受刪除後清除父／子對話的草稿、歷史快取與 Run 紀錄；重新整理清單也會清理已不存在的對話快取 |

中央入口依相同使用者、父 Session 與父 Agent 走訪子樹。先保存 tombstone，禁止新工作及遲到的寫入；受管端確認停止與清理後，再移除相應的執行資料。普通 Card 只清本地記錄，不等待不存在的遠端刪除介面。

`a2a/tasks/<呼叫者雜湊>/` 由同一呼叫者的多個對話共用。最後一個 Task 刪除後會清除空目錄，空的 `tasks/` 與 `a2a/` 也會收回，下次寫入再建立；Runner 啟動也會清理空 Task 目錄。目錄只以非遞迴方式刪除，其他 Task 或 `contexts/` 防重播紀錄存在時保留。Task 寫入、目錄清理與 context 紀錄寫入共用儲存佇列，避免與新工作同時建立目錄時互相干擾。

這項清理在 Runner 映像內執行。更新需重建 `agent-base` 和引用它的 Agent 映像，再重建容器；單純重啟舊映像的容器不會載入新版程式。

`workspace-ui/<雜湊>.json` 是「使用者＋代理人」共用的顯示索引，不是一個對話一份檔案。刪除會移除相關 Session 的欄位；若只剩預設工作區排序就移除整份空檔案。其他有效對話或專案設定仍需要時，檔案會保留或重新建立。啟動、每小時維護及 UI 讀寫都會核對 Session 索引清理舊資料；寫入與清理共用序列佇列，並在實際寫入前重查所有權與刪除狀態。UI 清理未確認也會列入待重試，不能回報完整刪除。

未確認的受管清理以 5 至 60 分鐘退避重試；獨立服務上的資料保存／刪除請依該服務政策處理。SMB 使用者檔案仍由檔案管理保留，按日日誌依[日誌管理](#日誌管理)的保存規則處理。

一般使用者 Session 不因閒置自動過期。

### 執行政策與逾時

設定集中在 [`agents/runtime-policy.json`](../agents/runtime-policy.json)，由 Orchestrator 的已認證政策 API 提供給 Runner；Runner 驗證後快取，每個新 Run 取得自己的政策快照。

| 設定 | 用途 |
|---|---|
| `runTimeoutMs`、`delegationTimeoutMs` | Run 與委派總期限；委派不超過父 Run 剩餘時間 |
| `connectTimeoutMs` | 連線與控制請求期限 |
| `modelRequestTimeoutMs`、`modelIdleTimeoutMs` | 模型請求與無輸出期限；工具執行不計為模型閒置 |
| `compactionTimeoutMs`、`cancelGraceMs` | 壓縮期限與停止確認寬限 |
| `modelMaxRetries`、`retryBaseDelayMs` | 模型暫時性錯誤的有限重試與退避 |

跨主機政策只能縮限，不能放寬。從未取得有效政策時拒絕新工作，失聯時沿用已驗證快取。參數驗證與執行細節見 [AGENT.md](AGENT.md#集中管理執行政策) 及 [內部 API 設計](pi-agent-design/04-api-layer.md)。

## 檔案管理

### 共用 SMB 檔案空間

使用共用檔案參照的受管 Runner 與中央 Orchestrator 必須讀寫同一份資料。檔案伺服器可與中央同機或獨立設置；獨立 A2A 服務不必掛載分享。容器內的 Runtime 一律從 `/agent-data/<userId>` 解析使用者檔案，不需要知道 SMB 連線設定。安裝和維運見[共用 SMB 儲存手冊](SMB.md)。

```text
共用 SMB share（容器固定掛載 /agent-data）
└── <userId>/
    ├── 使用者選定位置的上傳檔案
    ├── 使用者／Skill 指定位置的產出
    └── 使用者自行建立的子目錄
```

```mermaid
flowchart LR
    L["中央 Orchestrator"] -->|主機資料路徑或容器掛載| S["同一份檔案樹"]
    R["受管 Runner<br/>/agent-data"] -->|共用儲存掛載| S
    S --> U["使用者根目錄<br/>Runner cwd = /agent-data/userId"]
```

- NAS 檔案樹是內容的唯一來源。檔案子目錄由使用者、Agent 或 Skill 依任務指定。
- 使用者識別在 SMB 大小寫不敏感的檔案系統仍須唯一；不安全／大寫識別轉成穩定小寫編碼（超長則雜湊），不以字元替換合併不同使用者。同域委派沿用使用者根目錄內的原檔，不因 Session 或委派另建副本。標準 A2A 接收的附件與匯入的產物則使用獨立路徑，不覆寫原檔。
- 檔案屬於使用者；Session／Run 只關聯輸入、產出及來源，不擁有檔案本體。**刪除對話不自動刪除 NAS 檔案**，檔案由使用者操作或另訂保存政策清理。
- 清單直接列出共用目錄，Agent 以程式寫出的檔案也立即可見。fileId 是儲存域＋相對路徑的編碼，授權仍取自目前登入者，檔案改名會改變參照。來源與雜湊可保存於 Run。
- SMB 不可用時，檔案操作與依賴該 cwd 的新工作明確失敗，避免誤寫未掛載的本機目錄。根目錄的 `.agent-storage.json` 必須符合 `STORAGE_DOMAIN_ID`；啟動與健康檢查驗證儲存域及讀寫能力。
- **API 的使用者路徑隔離不等於 Agent 執行環境隔離。** Runner 掛載完整 share，shell 可用絕對路徑讀取其他使用者目錄；cwd 只決定預設位置。不同使用者互不信任的部署，仍需提供每位使用者的檔案可見範圍及執行隔離，見 [SECURITY.md](SECURITY.md#部署邊界)。

### 上傳與讀取

1. 使用者在檔案頁或對話附件介面上傳，指定檔名及可選的目的相對路徑；未指定子目錄就放使用者根目錄。沿用入口 `/api/files/upload` 或 `/api/sessions/:id/files`，直接寫入 SMB。
2. Orchestrator 從已驗證身分決定使用者根目錄，檢查 Session 所有權、路徑 containment、類型、大小與同名衝突。上傳完成前只寫同目錄的隱藏暫存檔，完成後原子改名，未完成檔不列入一般檔案清單。
3. 成功回傳 `fileRef = {storageDomainId, relativePath}` 及顯示資訊；Session 附件只多記一筆關聯。選取既有 SMB 檔案也得到相同參照，不重新上傳或複製。
4. `/api/messages/send` 使用 `fileRefs`；入口在每次送訊息時重新驗證檔案仍存在且屬於該使用者。跨主機的受管直聊還須確認儲存域相容。
5. 讀取共用儲存時，目標 Runtime 在自己的容器內將授權參照解析為 `/agent-data/<userId>/<relativePath>`，交給 `read` 或對應的專業工具。這個容器路徑不是可以交給外部服務下載的網址。

直聊或委派獨立代理人時，網址是標準 A2A 檔案 Part 的一個欄位。若是工具呼叫非 A2A 服務，則由工具在執行時才為本輪選取且獲授權的附件取得短效網址，按對方 API 傳送。詳見 [A2A 附件傳遞](A2A.md#附件傳遞)。

### 產出與前台下載

1. Agent 以 NAS 使用者根目錄為 cwd。一般相對路徑自然寫入此處；使用者要求或 Skill 可指定任意子目錄。專業程式仍在其容器安裝位置執行，但輸出參數指向這個使用者目錄。
2. 同名檔未獲明確覆寫授權時回報衝突。只在完成寫入後交付；寫在程式目錄的系統資料不自動成為使用者交付物。
3. `link_file({path})` 接受 NAS 使用者根目錄內的相對路徑，驗證檔案存在、為普通檔案且 realpath 未越界，回傳檔案參照與顯示資訊，由使用者入口產生預覽／下載 URL 與可攜的檔案卡。它不建立、複製、移動檔案，也不決定產出位置。
4. 同域 Runner 交回產出參照；獨立代理人可回傳含檔案 Part 的 Message 或 Task Artifact，由入口匯入。兩者都由使用者入口提供檔案卡與下載連結，不直接把遠端私有網址顯示為入口檔案。
5. 使用者點預覽或下載時，入口檔案 API 再驗證登入者與路徑，直接從 SMB 讀取。URL 不綁定某個 Runner 的 workspace 或某個 Session，不包含 SMB 帳密；前台不用自行拼接容器路徑。

資料流為「寫入 SMB → 驗證已存在檔案 → 回覆可下載參照」。刪除 Session 只清對話與參照關聯，仍保留使用者檔案。

### A2A 檔案參照與委派

```mermaid
flowchart LR
    W["使用者上傳／選既有檔案"] --> O["來源 Orchestrator<br/>寫入／驗證 SMB 參照"]
    O -->|授權輸入參照| P["父 direct Session"]
    P -->|任務＋指定檔案路徑| O
    O -->|A2A：child context<br/>儲存域、使用者綁定、參照| T["本機／跨主機 child Runner"]
    N[("同一 SMB 使用者目錄")] -->|read／專業工具讀取| T
    T -->|程式／write 寫出| N
    T -->|delegate_status＋產出相對路徑| O
    O -->|驗證參照、交回父 Agent| P
    P -->|link_file| O
    O -->|前台檔案卡／下載| W
    O -.-> S[("父／child Session、Run<br/>只保存輸入與產出關聯")]
```

同一套設計也用於受管跨主機 direct 的附件。A2A 負責任務與參照，SMB 負責檔案內容：

| 參照內容 | 設計要求 |
|---|---|
| `storageDomainId` | 每個 share 具有固定儲存域識別；Card 宣告共用檔案擴充及同一識別，實際掛載也須由部署確認 |
| 使用者儲存身分 | 同儲存域以入口已驗證的使用者根目錄識別為準，由簽章授權綁定並由目標驗證。遠端 context owner 的 issuer／subject 雜湊不直接拿來另建 NAS 目錄；兩端映射到同一根目錄，模型不能指定或更改 |
| 相對路徑 | 以該使用者根目錄為基準；不可傳任意主機絕對路徑，接收端再次檢查 containment 與符號連結 |
| 授權範圍 | 綁定使用者、目標 Agent、context 與期限；目前授權範圍為該使用者整個檔案根目錄，尚無逐檔讀寫 ACL；知道路徑不代表取得授權 |
| 產出 | delegate_status.artifacts 列出使用者根目錄相對路徑；來源驗證完成檔案、計算大小及 SHA-256，回傳檔案參照 |

擴充契約見 [A2A 共用檔案參照](A2A.md#共用檔案參照)。純文字 Prompt 中的路徑不授予權限；平台 Runner 共用檔案作業若儲存域不符、使用者映射失敗或參照未授權，在啟動前明確拒絕。獨立 Agent 的標準 URL Part 則不需要 SMB。

### 工作目錄與工具

目前共用 SMB 採同一信任範圍：檔案 API 按登入使用者區分目錄，Runner 則掛載整份分享，內建 shell／程式能讀到其他使用者目錄。`cwd`、AGENTS.md 與路徑提示只用來引導正確產出，並不提供作業系統隔離。這是現階段已知邊界；後續若加入互不信任使用者，需再設計每位使用者的掛載可見範圍與執行權限，詳見 [SECURITY.md](SECURITY.md#部署邊界)。

| 類型 | 目標位置與載入方式 |
|---|---|
| 使用者檔案與 Pi cwd | `/agent-data/<userId>`；各 Agent／Session 使用同一根目錄 |
| AGENTS.md、Skills、Prompt 與自訂工具 | 從該 Agent 的配置來源載入，例如 `/agent-config`；不把整個來源 symlink 到使用者目錄 |
| 代理人程式碼與依賴 | 依各自 Dockerfile、entrypoint 的實際安裝位置；平台不強制統一成 `/app` |
| Session JSONL、Run、Task、操作日誌與 subagent 中間狀態 | 保留在 Runner／Orchestrator 自己的執行資料位置；不作為 NAS 使用者檔案分類 |

SDK 的 cwd 與資源來源分開設定。AGENTS.md 由 ResourceLoader 注入，各 Agent 在同一使用者 cwd 下仍載入自己的角色；不在 NAS 共用根目錄複製不同 Agent 的 AGENTS.md。Skills 明確指向配置來源，引用的 script／asset 依該 Skill 的實際位置解析；程式執行目錄與使用者產出目錄分別提供。

具體做法是 `noContextFiles: true` 加上 `agentsFilesOverride`，只注入該 Runner 配置來源的 `AGENTS.md`；`additionalSkillPaths` 指向同一來源的 `skills/`。因此使用者工作區分開後仍會載入角色，不需要在每個使用者目錄放 AGENTS.md。SDK 預設搜尋與平台覆寫的差別、設定更新時機，見[資源載入](pi-agent-design/12-extensibility.md#agentsmd-與使用者工作目錄)。

Runner 的設定與自訂工具直接讀配置來源，不讀取使用者上傳的 `agent.json`／`tools` 作為程式配置。需要寫入的執行期設定或模型 overlay 使用本機執行資料目錄。

平台在每次模型請求（含 compact 後、Session restore 與委派 child）注入以下知識：

```text
已驗證使用者／儲存身分：由 Runtime 提供
使用者檔案根目錄與預設 cwd：/agent-data/<userId>
代理人配置、Skills 與程式碼位置：由此 Runner 的實際設定提供
當輪附件：僅列經驗證的 fileRefs 及解析後完整路徑
一般交付物：直接寫入使用者根目錄；子路徑依使用者、AGENTS.md 或 Skill 決定
專業程式：依 Skill 在其程式位置執行，輸出參數明確指向上述使用者目錄
交付：完成後以 link_file 取得連結；委派另以 delegate_status 列出產出相對路徑
具體子目錄依本次任務要求決定
```

Skill／程式以輸出參數指定 Runtime 使用者目錄內的交付路徑。平台綁定身分與根目錄，Agent／Skill 決定根目錄內的具體路徑。API 仍自行驗證授權與路徑，system prompt 不提供作業系統隔離。

### 檔案 API 與部署

| 操作 | API／工具 |
|---|---|
| 上傳 | POST /api/files/upload，multipart file；可選 relativePath、overwrite=true |
| 清單 | GET /api/files，列目前使用者完整檔案樹 |
| 目錄內容／移動 | GET /api/files/directory、POST /api/files/move；在目前使用者根目錄內操作 |
| 下載 | GET /api/files/:fileId 或 /api/files/path/<relativePath> |
| 目錄／改名／刪除 | POST /api/files/directories、PATCH /api/files/:fileId、DELETE /api/files/:fileId；目錄刪除須明確 recursive=true |
| Agent 交付 | link_file({path})；委派另呼叫 delegate_status({artifacts:[path]}) |

工作區檔案樹的 `/workspace` 對應本人 SMB 根目錄；上傳及貼上圖片先保存，再將 `fileRef` 放入訊息。輸入框可用 `@` 引用本人檔案；圖片留在對話中，文件、HTML 與網站可在右側面板開啟。移除待送附件只改變本輪輸入；檔案樹中的刪除才會刪除實體檔案。

舊檔案需要搬入共用檔案樹時，見[匯入既有使用者資料](SMB.md#匯入既有使用者資料)。

部署驗收應分別測試受管 Runner 讀寫同一份檔案，以及獨立服務實際下載／交付標準 Part。從 Web 入口核對產出內容、使用者歸屬與刪除範圍；本機 Docker 測試不能代替跨實機、網路斷線或正式入口驗收。測試範圍與重跑方式見[測試說明](../test/e2e/README.md)。

平行工作使用不同產出路徑；多個 Agent 對同一使用者同一路徑的競寫，仍須由任務／Skill 協調。Runner 掛載完整分享的使用者執行隔離限制，見[工作目錄與工具](#工作目錄與工具)及 [SECURITY.md](SECURITY.md#部署邊界)。

## 日誌管理

### 產生方式與存放位置

平台日誌保存在各節點，使用者上傳與交付檔案保存在 SMB。對話 JSONL、Run、A2A Task 與 operation journal 用於歷史及執行恢復，保存規則見[對話管理](#對話管理)。

| 日誌 | 產生方式 | 檔案與位置 |
|---|---|---|
| Orchestrator HTTP | 回應 finish 時記錄 method、URL、狀態碼與耗時；429 只記路徑，不含查詢參數 | `LOGS_DIR/http-YYYY-MM-DD.log` |
| Orchestrator 事件 | Session、委派、排程完成及錯誤處理呼叫 `eventLog` | `LOGS_DIR/events-YYYY-MM-DD.log` |
| Runner 事件 | `agentLog` 記錄 Session、模型、工具、壓縮、政策與取消等事件，包含 Agent ID、標籤及訊息 | `RUNNER_LOGS_DIR/<agentId>-YYYY-MM-DD.log` |
| 模型請求除錯 | `RUNNER_LOG_FULL_PROVIDER_REQUESTS=true` 時，`before_provider_request` 記錄模型實際請求 payload、Session ID 與回合 | `RUNNER_LOGS_DIR/<agentId>-provider-requests-YYYY-MM-DD.jsonl`，預設關閉 |
| 專用背景服務 | 自訂 Agent 的 entrypoint 以 `tee -a` 同時寫檔與輸出程序訊息 | `RUNNER_LOGS_DIR/<agentId>.log`；具體服務依各 entrypoint |
| 容器輸出 | 程序的 stdout／stderr 交給 Docker logging driver | 以 `docker compose logs` 查閱 |

`LOGS_DIR` 預設為 Orchestrator 專案根目錄的 `logs`，容器內為 `/app/logs`。目前三份 Compose **沒有掛載這個 Orchestrator 日誌目錄**，檔案留在容器內，重建容器前須匯出要保留的內容。直接在主機執行時，檔案則位於該主機的專案 `logs`。

Runner 的 Compose 設定為 `RUNNER_LOGS_DIR=/logs/agents/<agentId>`，以 `./logs/agents:/logs/agents` 持久掛載至主機。未指定此變數時，Runner 使用 `SESSIONS_DIR/logs`。

Orchestrator 的檔案日誌只將 WARN／ERROR 同步到 stdout；Runner 的 `agentLog` 每個等級都同步到 stdout。其他 `console.log`／`console.warn`／`console.error` 由容器輸出收集，不保證另寫入上述檔案。HTTP 日誌 middleware 在限流器之前註冊，因此限流回應也會寫入 HTTP 檔案日誌。

### 查閱與追蹤

先以 HTTP 狀態與耗時判斷入口問題，再以 `sessionId`、`runId`、`traceId` 對照事件與 Run 紀錄；各訊息只包含呼叫端實際傳入的識別欄位，不保證每行都有三種 ID。

```powershell
# 即時查看入口及所選 Runner 的容器輸出
$agentId = Read-Host 'Agent ID'
docker compose logs --tail 200 -f orchestrator "agent-$agentId"

# 查看該 Runner 的主機掛載日誌
Get-Content -LiteralPath ".\logs\agents\$agentId\$agentId-$(Get-Date -Format yyyy-MM-dd).log" -Tail 100 -Wait

# 匯出容器內的 Orchestrator 檔案日誌
docker cp orchestrator:/app/logs .\logs\orchestrator
```

模型完整請求檔會按敏感鍵名稱遮罩，例如 `authorization`、`apiKey`、`token`、`password`；Prompt 與工具結果中的自由文字仍可能含資料。只在需要排查模型輸入時短暫開啟，完成後關閉並依資料保存規範管理檔案；建立新除錯檔時使用 mode `0600`，實際權限仍依掛載檔案系統。

### 日期分檔與保留

- HTTP、事件、Runner 及模型請求檔在當地日期變更後的**下一次寫入**切換到新檔，既有日期檔以 append 方式寫入。Orchestrator 事件時間戳與模型請求 JSONL 使用 UTC；Runner 文字時間戳使用程序當地時區，Runner base image 設定為 `Asia/Taipei`，Orchestrator 日期依其程序時區。
- 專用背景服務的 `<agentId>.log` 由 `tee -a` 持續附加，不套用 Runner 的日期分檔。
- 目前檔案日誌沒有自動過期刪除、壓縮或容量上限。維運依保存需求備份及清理已關閉的日期檔，清理正在寫入的檔案前須先安排服務停止或重開輸出。
- 刪除 Session 會清理其對話及執行資料，按日事件與模型請求日誌仍依日誌保存流程處理。
- Compose 沒有指定 Docker `logging` 的容量／數量限制，容器輸出沿用 Docker daemon 的 logging driver 設定。

實作來源：[Orchestrator logger](../src/logger.ts)、[HTTP middleware](../src/index.ts)、[Runner logger](../container/runner/src/logger.ts)、[模型請求事件](../container/runner/src/session-manager.ts)。
