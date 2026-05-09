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
| 7 | Settings UI | ✅ | (pending) | 5 component tests pass | FallbackSettings panel at /settings/provider/fallback; up/down move buttons (avoided dnd-kit overhead); switch + model select; i18n keys added in en/zh-cn/zh-tw + auto-synced to all locales via i18n:sync |
| 8 | Final verification | ⏳ | - | - | - |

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
- 無

## 下一步
- 完成 Phase 0 commit
- 開始 Phase 1
