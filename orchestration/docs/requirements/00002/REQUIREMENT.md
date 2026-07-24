# 需求審查報告

> 需求編號：00002
> 審查日期：2026-07-23
> 狀態：需求 1–4 已實作；客製 Agent 映像須重建後各自進行整合驗收

## 一、目標

改善 Agent 在前台的執行體驗，使使用者能：

1. 即時看到目前 Agent 的推理、文字、工具呼叫與工具結果。
2. 重新載入後仍能查看相同的完整紀錄。
3. 在較長任務中看到精簡、可理解的公開處理進度。
4. 避免模型已執行工作，最後卻沒有可顯示回答。
5. Context 重整後仍保有可繼續工作的必要上下文，不會像重新開始一段空白對話。

本需求不修改 `orchestration/pi/packages`。Pi 開源套件只作為 SDK 與 Extension API 的依賴。

---

## 二、需求範圍

### 需求 1：當前 Agent 完整執行紀錄與前台一致呈現

#### 問題

Pi 的 session JSONL 已保存大量原始資訊，但 Runner 歷史 API 原本只挑選 `user`、`assistant`，並將訊息壓平成純文字，因而遺失：

- `reasoning_content` 經 Pi 正規化後的 `thinking` block。
- Assistant 的 `toolCall` block。
- `toolResult` message。
- block 的順序與工具呼叫關聯。

因此即時串流期間可能看得到推理或工具事件，重新整理後卻只剩文字。

#### 設計要求

1. 以目前 Agent 的 Pi session JSONL 作為唯一執行紀錄真相來源，不建立第二套紀錄庫。
2. 歷史 API 必須保留並回傳：
   - Assistant `thinking`。
   - Assistant `text`。
   - Assistant `toolCall`，包含工具名稱、呼叫 ID 與參數。
   - `toolResult`，包含呼叫 ID、工具名稱、結果與錯誤狀態。
3. 前台使用同一套 block renderer 呈現即時事件與歷史資料，確保重新載入前後語意與順序一致。
4. 每筆 entry、content block 與 tool call 必須有可供合併、排序及去重的穩定識別資訊。
5. `reasoning_content` 不另存第二份原始欄位：
   - Provider 收到的 `reasoning_content` 由 Pi 正規化成 `type: "thinking"`。
   - 內容、順序與來源語意完整保留，即視為完整紀錄。
6. 推理與大型工具結果可在 UI 預設收合，但不可因收合而從歷史 API 移除。
7. 存取歷史資料時必須沿用既有 session 與 agent 權限邊界。

#### 委派邊界

1. Main Agent 的委派串流維持現有行為，只呈現必要的委派進度與最終結果。
2. 不把子 Agent 的完整內部推理複製到 Main Agent 紀錄。
3. 子 Agent 必須在自己的 `sessionId + agentId` 紀錄中保有完整的 thinking、text、toolCall 與 toolResult。
4. 使用者切換至被委派 Agent 時，應能透過相同歷史 API 與前台元件重播該 Agent 的完整紀錄。
5. 本需求不新增另一套 delegation trace protocol，也不改變既有委派串流格式。

#### 驗收條件

- 同一個 Agent 的即時畫面與重新載入後畫面包含相同的 thinking、text、toolCall、toolResult，且順序一致。
- 工具呼叫可由 `toolCallId` 對應到正確的工具結果。
- 純推理、推理加工具、工具錯誤與多輪工具呼叫皆可重播。
- Main Agent 的委派呈現沒有回歸；切換到子 Agent 後能看到子 Agent 自身完整紀錄。

### 狀態：✅ 符合

---

### 需求 2：提供公開處理進度與結果分流

#### 問題

`thinking` 是模型內部推理，不等同於提供給使用者的處理進度。較長或需要工具的任務若只顯示推理與工具卡片，使用者難以理解目前動作、已確認證據及下一步。

#### 設計要求

1. 較長或需要多次工具操作的任務，Assistant 應在有意義的時點輸出簡短公開 commentary，例如：
   - 即將檢查或處理的範圍與原因。
   - 已確認的差異、限制或錯誤。
   - 下一個準備採取的動作。
   - 實際執行的驗證及其結果。
2. 公開 commentary 必須是 Assistant `text`，不可直接顯示內部 `thinking` 代替。
3. 同一輪 Assistant 的 `text` 後續若出現 `toolCall`，該文字視為 commentary。
4. 沒有後續工具呼叫且完成任務的 Assistant `text`，才視為 final answer。
5. Commentary 應保持精簡，不要求每次工具呼叫都產生說明。
6. 不建立 discover、map、change、verify、report 等強制階段，也不以工具名稱推測工作已完成或驗證已成功。
7. 短問答或已有充分證據可直接回答時，不強制插入 commentary。

#### 驗收條件

- 關閉 thinking 顯示時，使用者仍能理解主要處理進度。
- Commentary 與 final answer 能依事件結構可靠區分。
- 公開進度不揭露隱藏 chain-of-thought，且不因固定階段產生冗長內容。
- 顯示的驗證結果只描述實際取得的證據。

### 狀態：✅ 符合

---

### 需求 3：保證產生可顯示的最終回答

#### 問題

目前若模型有 token usage、thinking 或 tool call，但最後沒有可顯示文字，可能不會被判定為 empty response，前台因而出現：

> Sorry, no response was returned.

#### 設計要求

1. 完成條件不得只檢查 token usage，必須檢查是否存在非空白、可顯示的 final text。
2. 若本輪只有 thinking 或 tool call，Runner 應進行一次受控 finalization。
3. Finalization prompt 必須要求模型：
   - 摘要完成事項。
   - 回報實際執行的驗證結果。
   - 說明失敗、未完成項目與限制。
   - 不再呼叫工具。
4. Finalization 只允許一次，避免無限補答。
5. 若補答仍失敗，Runner 應回傳明確的結構化錯誤，而非偽裝成成功。
6. 委派回合沿用既有交接協議，不額外插入 Main Agent finalization。
7. 前台 fallback 只能作為最後防線，不得取代後端的 finalization 判定。

#### 驗收條件

- 有 thinking、toolCall 或非零 usage，但沒有 final text 時，仍會觸發一次 finalization。
- 正常已有 final text 的回合不會重複補答。
- Finalization 期間的工具呼叫會被阻擋。
- Finalization 失敗時，使用者看到 `EMPTY_FINAL_RESPONSE` 明確錯誤，不再只看到模糊的 no response 訊息。

### 狀態：✅ 符合

---

### 需求 4：前台重新載入後還原目前上下文與執行統計

#### 問題

前台「目前上下文」的 token 使用量可由 session stats API 還原，但工具次數、工具錯誤及回合數目前只存在於該次 SSE `done.taskBudget` 與 React 記憶體。使用者重新整理瀏覽器或切換回 session 後，這些資訊會消失，必須再送一個提示詞並等待新的 `done` 事件才重新出現。

這是前台 reload／rehydration 問題，不是 context compaction 摘要品質問題。Pi 原生 compaction 先維持文字 summary 與近期訊息保留，不要求額外 checkpoint schema，也不應為了顯示工具次數而詢問模型。

#### 設計要求

1. Session／Agent 切換及瀏覽器重新載入時，前台必須並行取得 History API 與 stats API，還原 token fill、保留額度與活動統計，不需額外送提示詞。
2. Stats 必須由目前 Agent 的 Pi session messages／JSONL 客觀計算，不由模型自行回報，也不建立第二套資料庫。
3. 統計語意必須分開：
   - `activeContextActivity`：目前送給模型的 active context 中，實際存在的 message、assistant、toolCall、toolResult 與 tool error 數量。
   - `lastPromptActivity`：目前 branch 最近一次 user prompt 之後，實際保存的 assistant turn、toolCall、toolResult 與 tool error 數量。
4. `lastPromptActivity.maxTurns` 與 `maxToolCalls` 必須來自 Runner 的同一份 `LOOP_POLICY`，不可在前台重複硬編碼。
5. 工具呼叫以 Assistant `toolCall` block 計數；工具結果與錯誤以 `toolResult` message 及其 `isError` 計數。
6. 若沒有可解析的最近 prompt，`lastPromptActivity` 回傳 `null`；不得以零偽裝成已完成一輪。
7. 即時執行期間仍使用 SSE `done.taskBudget` 顯示該輪精確 runtime facts；重新載入後改由 stats 衍生資料還原。
8. 每次 prompt 完成、手動 compaction 完成或 session 切換後，前台必須重新取得 stats，使 token 與活動統計一致。
9. UI 必須明確區分：
   - 「目前上下文」活動統計。
   - 「上一輪」工具／回合預算。
10. Context compaction 維持 Pi 原生文字摘要、cut point、recent messages 與 JSONL persistence；本需求不增加固定 checkpoint、摘要驗證器或客製 summarizer。
11. 不修改 `orchestration/pi/packages`，並保留需求 1 已完成的 thinking、text、toolCall、toolResult 歷史重播。

### 狀態：✅ 符合

#### 驗收條件

- 完成一輪包含多次工具呼叫與至少一次工具錯誤的對話，重新整理瀏覽器後，不送新提示詞即可看到上一輪工具、回合及錯誤統計。
- Session／Agent 切換後，統計來自選取 Agent 自己的 session，不混用 Main 或其他被委派 Agent 的資料。
- `activeContextActivity` 與 History 中目前 active messages 的 toolCall／toolResult 數量一致。
- 新 prompt 開始後可暫時清除「上一輪」顯示；收到 `done` 後恢復精確 runtime 數值並刷新 stats。
- 手動 context compaction 後 token 與 active context 活動統計會刷新；Pi summary 行為不因本需求改變。
- 空 session 回傳 `lastPromptActivity: null`，前台不顯示誤導性的 `0 / max`。

---

## 三、整體驗收標準

本需求完成時，必須同時符合：

1. Pi 上游套件零修改。
2. 每個 Agent 的完整紀錄由自身 Pi JSONL 提供。
3. 即時串流與歷史重播的內容及順序一致。
4. Main 與受委派 Agent 保持各自紀錄邊界，既有委派串流不變。
5. 使用者可看到精簡公開進度，不必依賴內部推理理解狀態。
6. 任務結束時有可顯示 final，或明確的結構化失敗。
7. 前台重新載入後，不送提示詞即可還原目前上下文及最近一輪的客觀執行統計。

## 四、不在本次範圍

- 修改或 fork `orchestration/pi/packages`。
- 將子 Agent 完整 reasoning 串流到 Main Agent。
- 建立第二套 session/event persistence。
- 建立另一套 planner/executor、固定工程階段或任務平台。
- 以工具名稱或命令字串推測修改及驗證是否成功。
- 為顯示統計而建立第二套 session/event persistence。
- 客製 Pi compaction summary schema、checkpoint validator 或 summarizer。
- 新增歷史工具結果的欄位級遮罩；本次沿用既有 session／agent 權限邊界。
- 額外顯示整個 session 的累計工具次數；本次只顯示 active context 與上一輪。
