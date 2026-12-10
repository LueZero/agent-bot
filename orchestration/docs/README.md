# Agent Bot Orchestration 文件

先讀[架構](ARCHITECTURE.md)，再依工作進入專題。各文件分開標示目前程式的功能與後續設計；Agent 內部系列另保留教材對照。

| 想了解的內容 | 文件 |
|---|---|
| 本機／跨主機對話、委派、對話管理、檔案管理、日誌管理與即時語音架構 | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 即時語音服務啟動、模型 Adapter、角色及技能設定 | [voice README](../../voice/README.md) |
| Agent Bot 聊天工作區、串流、工具列、父子對話導覽與用量呈現 | [13-web-interface.md](pi-agent-design/13-web-interface.md) |
| 如何透過 Card 直接對話與委派、協商受管 Session 能力及傳遞附件 | [A2A.md](A2A.md) |
| 教材十八章對照、Pi SDK 使用、Agent 內部與待補設計 | [pi-agent-design/README.md](pi-agent-design/README.md) |
| 新增代理人、模型、AGENTS.md、Skills、自訂工具與路由 | [AGENT.md](AGENT.md) |
| Compose、建置、啟停與網路 | [DEPLOYMENT.md](DEPLOYMENT.md) |
| 共用檔案儲存、SMB 掛載、Runner 更新、排錯與資料匯入 | [SMB.md](SMB.md) |
| Context 計算、壓縮、超量與用量回報 | [COMPACTION.md](COMPACTION.md) |
| 同一 Runner 內的子程序代理人 | [SUBAGENT.md](SUBAGENT.md) |
| 認證、授權、檔案與容器邊界 | [SECURITY.md](SECURITY.md) |
| 對話分析、公開洞察與排行榜 | [LEADERBOARD.md](LEADERBOARD.md) |
