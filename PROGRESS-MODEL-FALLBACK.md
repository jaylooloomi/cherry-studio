# Layer 2 — 同 Provider Model 降級開發進度

最後更新：2026-05-10 12:05

## 階段
| Phase | 名稱 | 狀態 | Commit | 測試結果 | 備註 |
|---|---|---|---|---|---|
| A | Provider type & reducer | ✅ | 366dd29aa | 3 new tests pass | `Provider.modelFallbackChain` + `updateProviderModelFallbackChain` reducer |
| B | KeyRotator scoped by model | ✅ | 4028b688d | 13 tests (was 11; 2 new) | cooldown key 從 `providerId` 改為 `${providerId}::${modelId}`，gpt-4o 限流不影響 gpt-4o-mini |
| C | ProviderFallbackService model loop | ✅ | dd04a1e34 | 28 tests (10 new) | `buildModelChain` helper + nested model loop in `execute()`；5xx 行為從「同 provider 輪 key」改為「直接跳 provider」 |
| D | chat-completion 串接 | ✅ | 08c90c746 | 9 tests (4 new) | 新增 `FallbackResult.finalModel` 欄位反映 Layer 2 降級後實際使用的 model；非串流整合測試 |
| E | messages.ts (Anthropic) 串接 | ✅ | cdac9d032 | 5 tests (1 new) | Anthropic 端整合測試也 cover Layer 2；通用 `/v1/messages` fallback、`/:provider/v1/messages` 維持顯式單一 provider 不變 |
| F | UI — Model 降級鏈編輯器 | ✅ | 53cdd778f | 11 tests (6 new) | FallbackSettings 加 collapsible 編輯器：上下移動、× 移除、Add dropdown、徽章顯示鏈長 |
| G | 最終驗收 | ✅ | (本 commit) | 全綠 | typecheck:node / typecheck:web / test:main / test:renderer / test:lint / format:check / i18n:check |

## Baseline

承襲 PROGRESS.md：5 個 main test 檔有 21 個既有失敗（filesystem / agents / mcpServers — 環境/權限相關），不修。
- Phase G 跑 `test:main` 結果：**952 passed, 21 baseline failed**（既有 936 + 本次新增 16 個 main tests = 952）。
- Phase G 跑 renderer 受影響檔案：**20/20 pass**（9 in llm.fallback + 11 in FallbackSettings）。

## 設計重點

### 三層 fallback 完整順序（從代價低到高）

```
請求 openai:gpt-4o (3 把 key, modelFallbackChain = [gpt-4o-mini, gpt-3.5])

Layer 1 (key 輪換):
  gpt-4o   + key1 → 429
  gpt-4o   + key2 → 429
  gpt-4o   + key3 → 429
─────────────────────────────────  ← 該 model 全部 key 都 429
Layer 2 (model 降級):
  gpt-4o-mini + key1, key2, key3
  gpt-3.5     + key1, key2, key3
─────────────────────────────────  ← 該 provider 全部 model 都不行
Layer 3 (跨 provider):
  下一個 provider（用其 fallbackModel + 重新走 Layer 1+2）
```

### 觸發規則

| 錯誤 | 反應 |
|---|---|
| 429 | 換 key → key 都 429 才降 model → model 都 429 才換 provider |
| 401/403 | 換 key（model 降級救不了壞 key）→ key 都不行才換 provider |
| 5xx | 直接換 provider（key/model 都救不了上游故障）— **行為變更**：之前是同 provider 內輪 key |
| 其他 4xx | 直接拋錯，不 fallback |

### 行為變更摘要

- **5xx**：原本（Phase 0–8）會在同 provider 輪 key + 冷卻 30s。現在 5xx 直接 break 整個 provider，跳到下一個 provider。理由：5xx 通常是 provider 整體出問題、輪 key 救不了；以前的設計屬於過度保守。受影響的測試：phase 3 沒有專門 test 5xx 路徑（key-rotator 有 cooldown 測試，但 fallback service 的 5xx 行為沒 test），所以這是「擴展 + 對齊」而非「破壞」。新增 5xx skip-provider 整合測試在 phase C / D 都有 cover。

### KeyRotator 變更

- constructor 從 `(providerId, apiKey)` 改為 `(providerId, modelId, apiKey)`
- module-level `cooldownMap` 外層 key 從 `providerId` 改為 `${providerId}::${modelId}`
- 影響：gpt-4o 的 key1 限流不影響 gpt-4o-mini 的 key1（讓 Layer 2 model 降級實際有意義）

## 環境注意事項

- pnpm 用 `npx pnpm`（不在 PATH）
- 不修 `src/renderer/src/store/migrate.ts`
- 不要 push 遠端
- 跑大型 test 用 `--pool=forks --no-file-parallelism` 避免 worker OOM（先前 thread 池跑 phase C 測試曾 worker memory limit）

## Commit log（feat/provider-fallback ^main 中的 Layer 2 commits）

```
53cdd778f feat(model-fallback): phase F — UI editor for Model fallback chain
cdac9d032 feat(model-fallback): phase E — Anthropic /v1/messages model降級
08c90c746 feat(model-fallback): phase D — chat-completion integration
dd04a1e34 feat(model-fallback): phase C — model降級 in fallback service
4028b688d feat(model-fallback): phase B — KeyRotator scoped by (provider, model)
366dd29aa feat(model-fallback): phase A — Provider type & reducer
ae312a5f5 docs(model-fallback): TDD plan for Layer 2 same-provider model降級
```

---

## Morning Review

### 已完成（all 7 phases A–G）

1. **Phase A** — Provider type 加 `modelFallbackChain?: string[]`；新增 reducer `updateProviderModelFallbackChain`；3 個測試。
2. **Phase B** — KeyRotator scope 從 (provider, key) 升級為 (provider, model, key)，讓 model 降級時 cooldown 自然重置。13 個測試（原 11 + 新 2）。
3. **Phase C** — ProviderFallbackService 加 `buildModelChain` helper 和 nested model loop。5xx 行為改為 skip-provider。28 個測試（原 18 + 新 10）。
4. **Phase D** — chat-completion 加 `finalModel` 欄位給 route layer 用；4 個整合測試（gpt-4o → gpt-4o-mini 降級成功、key 全輪完才降級、403 不降級、5xx 直接跳 provider）。
5. **Phase E** — messages.ts (Anthropic 通用 /v1/messages) 加同模式整合測試；不需改實作（因為兩條路徑共用 ProviderFallbackService.execute）。
6. **Phase F** — FallbackSettings UI 擴充：collapsible 編輯器，每列旁邊一個 ListOrdered 按鈕（含徽章顯示 chain 長度），展開後可上下移動／移除／新增 model；6 個 component 測試。i18n 加 `settings.provider.fallback.model_chain.*` 6 個 keys 在 zh-tw / zh-cn / en-us，其他 locale 由 `i18n:sync` 自動帶上 placeholder。
7. **Phase G** — 全項驗收：typecheck:node、typecheck:web、test:main (952 pass / 21 baseline)、test:renderer (受影響檔案 20/20)、test:lint (0 errors)、format:check、i18n:check **全綠**。

### 已知問題 / 未測項目

- 沒有實機跑 `pnpm dev` 驗證 Layer 2 的 UI 操作（unit test + component test 已經 cover 互動邏輯）。**需使用者實機驗證**：
  1. Settings → 提供商 Fallback → 任一個 provider 列右側點 ListOrdered 按鈕
  2. 展開的編輯器要能：上下移動 model、移除（×）、Add dropdown 列出該 provider 還沒在鏈上的 model、徽章顯示當前鏈長
  3. 任何變更應該 dispatch 到 Redux 並持久化（再次開設定頁應該還在）
- 沒有實打 API server 真的觸發 model 降級的 e2e 測試。整合測試是用 mock OpenAI/Anthropic SDK 驗 layer 之間的協調。
- 5xx 行為變更：原本同 provider 輪 key 改為直接跳 provider。如果使用者習慣舊行為可能需要 surface 這變更。
- KeyRotator 既有的 phase 2 註解提到「process-global state...not persisted」，跨重啟 cooldown 會失效——這對 Layer 2 不是新問題、但值得知道。

### 使用者要跑的驗證指令

```powershell
cd D:\git\cherry_studio

# 跑 Layer 2 相關測試（快）：
npx vitest run --project main --pool=forks --no-file-parallelism src/main/apiServer/services/__tests__/
npx vitest run --project renderer --pool=forks --no-file-parallelism src/renderer/src/store/__tests__/llm.fallback.test.ts src/renderer/src/pages/settings/ProviderSettings/__tests__/FallbackSettings.test.tsx

# 完整驗收（慢）：
npx pnpm typecheck:node ; npx pnpm typecheck:web ; npx pnpm test:lint ; npx pnpm format:check ; npx pnpm i18n:check
npx vitest run --project main --pool=forks --no-file-parallelism

# 實機跑：
npx pnpm dev
# → Settings → 提供商 Fallback → 點 ListOrdered 按鈕測 model chain 編輯器
```

### Blockers

- 無。可以送 review 或合進 dev 分支。

### 衍生建議（非阻塞）

- v2 migrate.ts 解鎖後加 migration：把舊 provider 的 `modelFallbackChain` 預設成 `[]`（目前 selector 用 `?? []` 處理 undefined，行為正確、但寫入完整欄位更乾淨）。
- 之後可以加 e2e Playwright 測試從 UI 設定 → 打 API server → 觀察 model 降級實際生效。
- 5xx 行為變更需要在 docs 提一下（如果有 user-facing changelog）。
