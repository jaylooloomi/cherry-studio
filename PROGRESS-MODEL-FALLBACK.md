# Layer 2 — 同 Provider Model 降級開發進度

最後更新：2026-05-10 (Layer 2 session start)

## 階段
| Phase | 名稱 | 狀態 | Commit | 測試結果 | 備註 |
|---|---|---|---|---|---|
| A | Provider type & reducer | ⏳ | - | - | modelFallbackChain field + updateProviderModelFallbackChain |
| B | KeyRotator scoped by model | ⏳ | - | - | cooldown key 從 providerId 改為 providerId:modelId |
| C | ProviderFallbackService model loop | ⏳ | - | - | buildModelChain + 加 model 降級邏輯 + 5xx 行為更新 |
| D | chat-completion 串接 | ⏳ | - | - | 整合測試（非串流 + 串流） |
| E | messages.ts (Anthropic) 串接 | ⏳ | - | - | Anthropic 整合測試 |
| F | UI — Model 降級鏈編輯器 | ⏳ | - | - | FallbackSettings + i18n |
| G | 最終驗收 | ⏳ | - | - | typecheck/test/lint/format/i18n 全綠 |

## Baseline

承襲 PROGRESS.md 既有 baseline：5 個 main test 檔有 21 個既有失敗（環境相關），不修。

## 環境注意事項

- pnpm 用 `npx pnpm`
- 不修 `src/renderer/src/store/migrate.ts`
- 不要 push 遠端

## Commit log（會持續更新）

```
(尚未開始)
```

---

## Morning Review

(會在 Phase G 完成後填入)
