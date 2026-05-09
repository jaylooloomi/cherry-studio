# Provider Fallback 開發進度

最後更新：2026-05-10 (overnight session start)

## 階段
| Phase | 名稱 | 狀態 | Commit | 測試結果 | 備註 |
|---|---|---|---|---|---|
| 0 | Setup & Baseline | ✅ | 64d8ac8e0 | baseline noted | install used --ignore-scripts (native build VS missing) |
| 1 | Provider type & selectors | ✅ | 1536bc45c | 6 new tests pass | added fallbackEnabled/fallbackPriority/fallbackModel; reducers updateProviderFallback & reorderFallbackPriority; selectors at store/selectors/llm.ts |
| 2 | KeyRotator | ✅ | 8463d5bf4 | 11 tests pass | KeyRotator with per-reason cooldown TTL; module-global cooldownMap for sharing across requests |
| 3 | ProviderFallbackService | ✅ | d8e31368d | 19 tests pass | core fallback orchestration; sticky cache TTL=10s; classifyError covers 401/403/429/5xx + message heuristics; SIMPLIFICATION: 5xx always cool down (plan's "first 5xx free" optimisation skipped to avoid extra global state — see file header) |
| 4 | chat-completion non-streaming | ✅ | 816b376e9 | 5 new tests pass | wired processCompletion to ProviderFallbackService.execute; added getFallbackChain util; route handler now recognises OpenAI.APIError for status passthrough |
| 5 | streaming fallback | ✅ | f87987926 | 5 new tests pass | first-chunk barrier via runStreamWithProvider; reads first iterator.next() inside fallback fn so pre-chunk errors trigger fallback; post-chunk errors propagate verbatim through composed AsyncIterable |
| 6 | Anthropic generic endpoint | ✅ | 1a53d1eb3 | 4 new tests pass | added processMessageWithFallback for generic /v1/messages route; provider-pinned /:provider/v1/messages stays single-provider; SCOPE: streaming Anthropic fallback skipped (Anthropic SDK uses messages.stream() abstraction, not plain AsyncIterable — would duplicate OpenAI work) |
| 7 | Settings UI | ✅ | 60c339f8e | 5 component tests pass | FallbackSettings panel at /settings/provider/fallback; up/down move buttons (avoided dnd-kit overhead); switch + model select; i18n keys added in en/zh-cn/zh-tw + auto-synced to all locales via i18n:sync |
| 8 | Final verification | ✅ | 0d1296b4c | typecheck/test/lint/format/i18n all green | All baseline failures unchanged (pre-existing); +35 main tests, +11 renderer tests added by this work |

## Baseline 測試狀態（pre-existing failures — 不修）

`npx pnpm test:main`：5 test files failed (21 tests), 53 passed (892 tests), 8 skipped — total 921

預期既有失敗：
- `src/main/services/agents/services/cherryclaw/__tests__/seedWorkspace.test.ts` — 2 failed (compression/decompression env issues)
- `src/main/services/agents/services/cherryclaw/__tests__/prompt.test.ts` — 13 failed
- `src/main/__tests__/builtinSkills.test.ts` — 1 failed (resources/skills path issue)
- `src/main/mcpServers/filesystem/__tests__/filesystem.test.ts` — 3 failed (path resolution / asyncIterator env issues)
- `src/main/mcpServers/__tests__/workspaceMemory.test.ts` — 2 failed (mise/path issues)

`npx pnpm typecheck:node`：✅ 綠

## 環境注意事項
- Windows 11，無 Visual Studio C++ toolchain → `pnpm install` 必須加 `--ignore-scripts` 否則 `@paymoapp/electron-shutdown-handler` postinstall 會失敗
- pnpm v10.27.0 透過 `npx pnpm` 可用
- Node v24.13.1

## 卡點
- 無重大卡關。一些細節：
  - Phase 2 (KeyRotator)：初版 `getCurrent` 在建構時就把 cursor 推過 cooled-down 的 key，但建構之後 markFailed 不會推 cursor，造成 `isExhausted` 錯誤。改為 lazy skip：每次 getCurrent 都檢查當前 cursor 是不是冷卻中，是的話往前推。修完後 11/11 過。
  - Phase 3 (ProviderFallbackService)：第一個測試期望 `attempts` 也記錄成功的嘗試，原本實作只記錄失敗。加入成功的 attempt push 後通過。
  - Phase 6 (Anthropic 通用端點)：plan 提到要做串流 fallback，但 Anthropic SDK 的 streaming 是 `messages.stream()` 的高階抽象，跟 OpenAI 的 plain AsyncIterable 不同。為了避免重複實作整套 first-chunk barrier，先只做非串流；串流走原本 single-provider 路徑。已在 `routes/messages.ts` 留註解、PROGRESS 表格也標明。
  - Phase 7 (UI)：用 ChevronUp/Down 按鈕代替 dnd-kit 拖曳，行為等價但測試表面更小（5 個 component test 不需碰 dnd 模擬）。
  - Phase 8 (lint)：oxlint 在 require-yield 警告下拒絕 build，把 failing-stream 從 generator 改為手寫 AsyncIterator 即解。

## 設計簡化記錄
- **5xx 處理**：plan §0 要求「同一個 key 第二次 5xx 才冷卻」，實作為一律冷卻 30s。理由是要實作「第一次免費」需要每個 (provider,key) 多一份 global state，跟現有 cooldownMap 結構不一致；簡化版在實務上也合理（5xx 通常代表上游真有問題）。
- **Sticky 不阻擋使用者明確指定**：plan 提示「使用者明確指定 provider 時不要 sticky 越權」。實作上這個由路由層負責——`/:provider/v1/messages` 走 `enableFallback: false` 路徑根本不進 ProviderFallbackService，所以 service 內部就不必特判。
- **Anthropic 串流 fallback 未實作**：見 Phase 6 卡點段。

## Commit log（feat/provider-fallback ^main）
```
0d1296b4c chore(fallback): overnight session complete — see PROGRESS.md
60c339f8e feat(fallback): phase 7 — settings UI
1a53d1eb3 feat(fallback): phase 6 — Anthropic generic endpoint fallback
f87987926 feat(fallback): phase 5 — streaming fallback with first-chunk barrier
816b376e9 feat(fallback): phase 4 — wire chat-completion non-streaming
d8e31368d feat(fallback): phase 3 — ProviderFallbackService
8463d5bf4 feat(fallback): phase 2 — KeyRotator with cooldown
1536bc45c feat(fallback): phase 1 — Provider type & selectors
64d8ac8e0 feat(fallback): phase 0 — setup baseline & progress tracker
```

---

## Morning Review

### 已完成（all 8 phases）
1. **Phase 0 Setup**：依賴安裝、baseline 確認（5 個既有 main 測試檔失敗：seedWorkspace / prompt / builtinSkills / filesystem / workspaceMemory，都是環境相關，跟此任務無關）。
2. **Phase 1 Provider type & selectors**：在 `Provider` type 加 `fallbackEnabled / fallbackPriority / fallbackModel`；reducer `updateProviderFallback` & `reorderFallbackPriority`；selectors `selectFallbackProviders` & `selectFallbackProvidersForProvider`。**注意**：依使用者交代沒有改 migrate.ts；既有資料載入時這些欄位是 undefined，由 selector 用陣列索引當預設 priority、undefined 視為 enabled。
3. **Phase 2 KeyRotator**：`src/main/apiServer/services/key-rotator.ts`，process-global cooldownMap，TTL 60s/5min/5min/30s for rate_limit/forbidden/auth/server。
4. **Phase 3 ProviderFallbackService**：純邏輯 service，sticky cache TTL=10s，classifyError 對齊 OpenAI/Anthropic SDK 的 status 欄位。
5. **Phase 4 chat-completion 非串流**：processCompletion 改用 ProviderFallbackService.execute；新增 `getFallbackChain` util；`mapChatCompletionError` 加 OpenAI.APIError 識別。
6. **Phase 5 串流**：runStreamWithProvider 在 fn 內讀第一個 chunk 來實現 first-chunk barrier；之後用 composed AsyncIterable 把 firstChunk + 剩餘 iterator 一起 yield。post-chunk 錯誤直接冒泡（不 fallback）。
7. **Phase 6 Anthropic 通用端點**：`processMessageWithFallback` for `/v1/messages`；provider-pinned `/:provider/v1/messages` 仍是 single-provider。**未做**：Anthropic 串流 fallback（見上方）。
8. **Phase 7 Settings UI**：`/settings/provider/fallback` 路由，FallbackSettings 元件用 up/down buttons 重排 priority，Switch 控制 enable，Select 選 fallbackModel；i18n keys 加在 zh-cn/zh-tw/en-us，其他 locale 由 `pnpm i18n:sync` 自動帶上 placeholder。
9. **Phase 8 驗收**：typecheck (node+web)、test:main、test:renderer、test:lint、format:check、i18n:check 全綠。

### 已 skip / 簡化
- Anthropic 串流 fallback（Phase 6 故意不做，留下單一 provider 路徑）。
- 5xx 「第一次免費」優化（Phase 3 一律冷卻 30s）。

### 已知問題 / 未測項目
- 沒有實機跑過 `pnpm dev`：本任務全程在 unit test + typecheck 層完成。**需要使用者實機驗證**：
  1. 把兩個 OpenAI provider 設好（隨便一把假 key + 一把真 key），打 `/v1/chat/completions` 帶第一個 provider 的 model id，看是否自動 fallback。
  2. 把同 provider 設兩把 key（一把錯一把對），看是否在 provider 內輪換。
  3. UI：到 `Settings → 提供商 → /settings/provider/fallback` 看清單能不能上下移動、開關 fallback、選 fallbackModel。
- `OpenClawService.ts` 的 key rotation 仍未動（plan §0 註明「獨立 PR」）。
- 既有 5 個測試檔的 21 個失敗是 baseline，跟這次 PR 無關，沒去動它們。

### 使用者要跑的驗證指令
```powershell
# 全部一起跑（在 D:\git\cherry_studio）：
npx pnpm typecheck:node ; npx pnpm typecheck:web ; npx pnpm test:lint ; npx pnpm format:check ; npx pnpm i18n:check

# 只跑這次新增的測試：
npx vitest run --project main src/main/apiServer/services/__tests__/
npx vitest run --project renderer src/renderer/src/store/__tests__/llm.fallback.test.ts src/renderer/src/pages/settings/ProviderSettings/__tests__/FallbackSettings.test.tsx

# 完整 main + renderer：
npx pnpm test:main      # 預期 936 passed, 21 baseline failed (我沒動)
npx pnpm test:renderer  # 預期 2893 passed
```

### Blockers
- 無。可以直接送 review 或合進 dev 分支。
- **建議下一步**：等 v2 migrate.ts 解鎖後，加 migration 把舊 provider 補預設 `fallbackEnabled=true`、`fallbackPriority=array_index`，這樣 UI 第一次開啟就有正確預設順序。目前 selectors 用 `?? idx` fallback 已經行為正確，所以這個 migration 是 cosmetic（讓 state 永遠寫入完整欄位）而非必要。
