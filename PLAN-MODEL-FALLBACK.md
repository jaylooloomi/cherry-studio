# Layer 2 — 同 Provider 內 Model 降級開發計畫

> 給接手 agent：先 `git log --oneline -10` 看目前進度（在 `feat/provider-fallback` 分支上），找最後一次 `feat(model-fallback): phase X` commit，從下個 phase 接續。失敗就 fix → 重跑。

---

## 0. 背景

Phase 0–8（之前的 overnight session）已完成 Layer 1（key 輪換）+ Layer 3（跨 provider）的 fallback。本任務新增 Layer 2：**同 provider 內 model 降級**。

### 三層 fallback 完整順序（從代價低到高）

```
請求 openai:gpt-4o (3 把 key, modelFallbackChain = [gpt-4o-mini, gpt-3.5])

Layer 1: gpt-4o   + key1 → 429
Layer 1: gpt-4o   + key2 → 429
Layer 1: gpt-4o   + key3 → 429
─────────────────────────────────  ← 該 model 全部 key 都 429
Layer 2: gpt-4o-mini + key1, key2, key3
Layer 2: gpt-3.5     + key1, key2, key3
─────────────────────────────────  ← 該 provider 全部 model 都不行
Layer 3: 切到下一個 provider（用其 fallbackModel）+ 重新 key 輪換
```

### 觸發規則（重要）

| 錯誤 | 反應 |
|---|---|
| **429** | 換 key → key 都 429 才降 model → model 都 429 才換 provider |
| **401/403** | 換 key（model 降級救不了壞 key）→ key 都不行才換 provider |
| **5xx** | 直接換 provider（key/model 都救不了上游故障） |
| **其他 4xx** | 直接拋錯，不 fallback |

關鍵：**降 model 只在 429 觸發**。其他錯誤類型耗盡 key 後直接換 provider，不做 model 降級。

---

## 1. 設計細節

### 1.1 Provider 型別擴充

```ts
// src/renderer/src/types/provider.ts
type Provider = {
  // ... existing fields
  modelFallbackChain?: string[]  // 該 provider 上的 model 降級鏈，model id 不含 provider 前綴
}
```

UI 在 FallbackSettings 頁面顯示時，把 `[requestedModel, ...modelFallbackChain]` 視為完整鏈，重複的 model 自動 dedupe。

### 1.2 KeyRotator cooldown key 從 `(providerId, key)` 改為 `(providerId, modelId, key)`

理由：gpt-4o 的 key1 限流不代表 gpt-4o-mini 的 key1 也限流。降 model 後重置 cooldown。

衝擊：
- `KeyRotator` 建構子多一個 `modelId` 參數
- 現有 11 個 test 要改（加 modelId 預設值或顯式傳）
- 既有 ProviderFallbackService 呼叫處也要傳 modelId

### 1.3 ProviderFallbackService.execute 多一層 model 迴圈

新虛擬碼：

```ts
for (const provider of chain) {
  const modelChain = buildModelChain(provider, originalModelId)
  // modelChain[0] = 對 chain 第 0 個 provider 是 originalModelId；對其他是 provider.fallbackModel ?? originalModelId
  // 接著 dedup append provider.modelFallbackChain
  
  let lastErrorWasRateLimit = false
  for (const model of modelChain) {
    const rotator = new KeyRotator(provider.id, model, provider.apiKey)
    let modelExhaustedByRateLimit = true
    
    while (!rotator.isExhausted()) {
      const key = rotator.getCurrent()
      try {
        const result = await fn({ provider, modelId: model, apiKey: key, attemptIndex: ... })
        rotator.markSuccess(key)
        setSticky(originalModelId, provider.id, key) // sticky 仍然依 originalModelId
        return { ok: true, value: result, ... }
      } catch (e) {
        const cls = classifyError(e)
        attempts.push({ providerId, modelId: model, keyHint, error })
        lastError = e
        switch (cls.kind) {
          case 'rate_limit': rotator.markFailed(key, RateLimit); rotator.next(); break
          case 'forbidden':  rotator.markFailed(key, Forbidden); rotator.next(); modelExhaustedByRateLimit = false; break
          case 'auth':       rotator.markFailed(key, AuthError); rotator.next(); modelExhaustedByRateLimit = false; break
          case 'server':     // 直接跳出 model loop，去下一個 provider
                             return tryNextProvider(...)
          case 'other':      throw e
        }
      }
    }
    // model exhausted
    if (!modelExhaustedByRateLimit) break  // 不是 429 耗盡，跳過 model 降級
  }
}
return { ok: false, lastError, attempts }
```

注意：「`server` 直接跳到下一個 provider」這條規則改變了 phase 3 的行為 — 原本 5xx 還會在同 provider 內輪 key。現在 5xx 直接切 provider 比較合理（5xx 是 provider 層問題）。但這是行為變更，需要更新原有 test。

### 1.4 UI — 在 FallbackSettings 頁面擴充

每一列 provider 旁邊原本有上下箭頭、開關、單一 fallbackModel 下拉，現在新增：

- **「Model 降級鏈」**按鈕展開一個小編輯器
- 編輯器內：用上下箭頭排序的 model list（從該 provider 的 models 中選）、+/- 按鈕新增/刪除
- 變更即時 dispatch `updateProviderModelFallbackChain` reducer

i18n 新增 keys：
- `settings.provider.fallback.model_chain.title` → "Model 降級鏈"
- `settings.provider.fallback.model_chain.description` → "..."
- `settings.provider.fallback.model_chain.add` → "新增"
- `settings.provider.fallback.model_chain.empty` → "未設定降級鏈"

---

## 2. 驗收

```bash
npx pnpm test:main
npx pnpm test:renderer
npx pnpm typecheck:node
npx pnpm typecheck:web
npx pnpm test:lint
npx pnpm format:check
npx pnpm i18n:check
```

全綠才算 done。同時：phase 3 / 4 / 6 既有 test 不能壞（行為改變的 test 應該更新而不是刪）。

---

## 3. Phases

### Phase A — Provider 型別 + Selector + Reducer

**檔案**：
- `src/renderer/src/types/provider.ts` — 加 `modelFallbackChain?: string[]`
- `src/renderer/src/store/llm.ts` — 加 reducer `updateProviderModelFallbackChain`
- `src/renderer/src/store/__tests__/llm.fallback.test.ts` — 新測試

**RED**：
```ts
it('updateProviderModelFallbackChain sets the chain', () => {
  const store = configureStore({ reducer: { llm: llmReducer } })
  store.dispatch(addProvider(makeProvider({ id: 'p1' })))
  store.dispatch(updateProviderModelFallbackChain({
    id: 'p1',
    modelFallbackChain: ['gpt-4o-mini', 'gpt-3.5-turbo']
  }))
  const p = store.getState().llm.providers.find(x => x.id === 'p1')
  expect(p?.modelFallbackChain).toEqual(['gpt-4o-mini', 'gpt-3.5-turbo'])
})

it('updateProviderModelFallbackChain on unknown id is no-op', () => {
  const store = configureStore({ reducer: { llm: llmReducer } })
  store.dispatch(updateProviderModelFallbackChain({ id: 'nope', modelFallbackChain: ['x'] }))
  expect(store.getState().llm.providers).toHaveLength(0)
})
```

**GREEN**：標準 reducer 實作，跟 `updateProviderFallback` 同款。

**VERIFY**：`npx pnpm test:renderer -- src/renderer/src/store/__tests__/llm.fallback.test.ts`

**DONE**：commit `feat(model-fallback): phase A — Provider type & reducer`

---

### Phase B — KeyRotator 多 model 維度

**檔案**：
- `src/main/apiServer/services/key-rotator.ts` — constructor 多 modelId 參數，cooldown map 改為 `${providerId}:${modelId}` 為外層 key
- `src/main/apiServer/services/__tests__/key-rotator.test.ts` — 改現有 11 個測試（加 modelId 參數）+ 加新測試

**RED — 新增測試**：
```ts
it('cooldowns are independent per (provider, model) tuple', () => {
  const r1 = new KeyRotator('p1', 'gpt-4o', 'k1,k2')
  r1.markFailed('k1', KeyCooldownReason.RateLimit)
  
  // gpt-4o 的 k1 冷卻中
  expect(r1.getCurrent()).toBe('k2')
  
  // 但 gpt-4o-mini 的 k1 應該還是可用
  const r2 = new KeyRotator('p1', 'gpt-4o-mini', 'k1,k2')
  expect(r2.getCurrent()).toBe('k1')
})
```

**GREEN**：
- 把 module-level `cooldownMap: Map<string, Map<string, CooldownState>>` 的外層 key 從 `providerId` 改成 `providerId:modelId`
- 建構子多收 `modelId`
- 全部既有 11 個 test 對應修改（加 modelId 參數）

**VERIFY**：
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/key-rotator.test.ts` 全綠（11 + 新測試）
- `npx pnpm typecheck:node` 綠（如果 ProviderFallbackService 還沒改會型別錯，這 phase 暫時跳過 ProviderFallbackService 的呼叫處的型別錯，下個 phase 補上）

**DONE**：commit `feat(model-fallback): phase B — KeyRotator scoped by model`

注意：commit 時 typecheck 可能還黃（ProviderFallbackService 呼叫處還沒改），這 phase 接受，phase C 修。可在 commit message 註明 "typecheck breaks at provider-fallback.ts call sites — fixed in phase C"。

---

### Phase C — ProviderFallbackService 加 Model 降級邏輯

**檔案**：
- `src/main/apiServer/services/provider-fallback.ts`
- `src/main/apiServer/services/__tests__/provider-fallback.test.ts` — 新測試 + 行為變更的舊測試更新

**設計**：
- 加 helper `buildModelChain(provider, requestedModelId, isPrimaryProvider): string[]`
  - 對 primary provider（chain 首位）：`[requestedModelId, ...provider.modelFallbackChain ?? []]` (dedup)
  - 對 fallback provider：`[provider.fallbackModel ?? requestedModelId, ...provider.modelFallbackChain ?? []]`（dedup）
- `execute()` 內部新增 model loop，按 §1.3 的規則跑
- 5xx 行為變更：以前是「同 provider 內輪 key」，現在直接 break 出 model loop 跳到下個 provider。**更新 phase 3 受影響的 test**

**RED — 新增測試**：
```ts
describe('ProviderFallbackService.execute — model fallback chain', () => {
  it('rotates all keys on requested model BEFORE降級 model', async () => {
    const calls: any[] = []
    const fn = vi.fn().mockImplementation(async ({ provider, modelId, apiKey }) => {
      calls.push({ p: provider.id, m: modelId, k: apiKey })
      if (modelId === 'gpt-4o') {
        const e: any = new Error('rate'); e.status = 429; throw e
      }
      return 'OK'
    })
    const provider = makeProvider('a', 'k1,k2,k3', undefined, [], ['gpt-4o-mini', 'gpt-3.5'])
    const r = await ProviderFallbackService.execute([provider], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { p: 'a', m: 'gpt-4o',      k: 'k1' },
      { p: 'a', m: 'gpt-4o',      k: 'k2' },
      { p: 'a', m: 'gpt-4o',      k: 'k3' },
      { p: 'a', m: 'gpt-4o-mini', k: 'k1' }   // 全部 key 耗盡才降 model
    ])
  })

  it('does NOT降級 model when failure was 403', async () => {
    const fn = vi.fn().mockImplementation(async () => {
      const e: any = new Error('forbidden'); e.status = 403; throw e
    })
    const a = makeProvider('a', 'k1', undefined, [], ['gpt-4o-mini'])
    const b = makeProvider('b', 'kb')
    const r = await ProviderFallbackService.execute([a, b], 'gpt-4o', fn)
    expect(r.ok).toBe(false) // both providers fail
    // 確認：a 上沒嘗試 gpt-4o-mini（403 不觸發降級），直接到 b
    const aCalls = fn.mock.calls.filter(c => c[0].provider.id === 'a')
    expect(aCalls.every(c => c[0].modelId === 'gpt-4o')).toBe(true)
  })

  it('5xx skips immediately to next provider', async () => {
    const fn = vi.fn().mockImplementation(async ({ provider }) => {
      if (provider.id === 'a') {
        const e: any = new Error('upstream'); e.status = 502; throw e
      }
      return 'OK'
    })
    const a = makeProvider('a', 'k1,k2', undefined, [], ['gpt-4o-mini'])
    const b = makeProvider('b', 'kb')
    const r = await ProviderFallbackService.execute([a, b], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(r.finalProviderId).toBe('b')
    const aCalls = fn.mock.calls.filter(c => c[0].provider.id === 'a')
    expect(aCalls).toHaveLength(1) // 5xx 後直接跳，沒輪 key 沒降 model
  })

  it('uses fallbackModel as primary on second provider, then chains', async () => {
    const calls: any[] = []
    const fn = vi.fn().mockImplementation(async ({ provider, modelId }) => {
      calls.push({ p: provider.id, m: modelId })
      if (provider.id === 'a') {
        const e: any = new Error('rate'); e.status = 429; throw e
      }
      if (provider.id === 'b' && modelId === 'claude-sonnet-4') {
        const e: any = new Error('rate'); e.status = 429; throw e
      }
      return 'OK'
    })
    const a = makeProvider('a', 'k1', undefined, [], [])
    const b = makeProvider('b', 'kb', 'claude-sonnet-4', [], ['claude-haiku'])
    const r = await ProviderFallbackService.execute([a, b], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls.map(c => `${c.p}:${c.m}`)).toEqual([
      'a:gpt-4o',           // 原 model
      'b:claude-sonnet-4',  // b 的 fallbackModel
      'b:claude-haiku'      // b 的 modelFallbackChain
    ])
  })

  it('dedupes modelChain when fallbackModel == originalModelId', async () => {
    // edge case: provider.fallbackModel === requestedModel — chain 不該重複
  })

  it('classifies 503 as server error → skip provider', () => { ... })
})
```

**舊測試更新**（phase 3 testfile）：
- 「rotates keys within same provider on 429 before trying next provider」測試的最後一個 case 沒有 modelFallbackChain，所以行為不變。檢查確認。
- 5xx 相關測試（如果有）需要更新 — 之前 5xx 也走 cool-down + 換 key，現在 5xx 直接跳 provider。檢查 phase 3 的 classifyError 5xx 路徑。

**GREEN**：實作 `buildModelChain` + 修改 `execute()`。

**VERIFY**：
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/provider-fallback.test.ts` 全綠
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/key-rotator.test.ts` 全綠
- `npx pnpm typecheck:node` 綠（phase B 留下的型別錯這裡修）

**DONE**：commit `feat(model-fallback): phase C — model降級 in fallback service`

---

### Phase D — 串接 chat-completion (非串流 + 串流)

**檔案**：
- `src/main/apiServer/services/chat-completion.ts` — `processCompletion` / `processStreamingCompletion`
- 既有測試應該都還會綠（fn callback 會接收新的 modelId 參數，已經是這樣）
- 視需要新增整合測試

**改動**：
- `runWithProvider` / `runStreamWithProvider` 改用 `ctx.modelId`（其實已經是這樣？確認）
- `processCompletion` 把 `provider.modelFallbackChain` 傳給 `ProviderFallbackService.execute`（如果沒改 execute signature 不需要傳，因為 service 自己從 provider 物件讀）

**RED**：新增整合測試
```ts
it('processCompletion降級 model on 429 within same provider', async () => {
  // mock: a 上的 gpt-4o 限流、gpt-4o-mini 成功
  // assert: 收到 gpt-4o-mini 的回應、attempts 包含 gpt-4o 失敗
})
```

**VERIFY**：
- `npx pnpm test:main` — 既有 + 新測試全綠
- `npx pnpm typecheck:node`

**DONE**：commit `feat(model-fallback): phase D — chat-completion integration`

---

### Phase E — 串接 messages.ts (Anthropic)

**檔案**：
- `src/main/apiServer/services/messages.ts`
- `src/main/apiServer/services/__tests__/messages.fallback.test.ts`

跟 phase D 同樣模式。一個整合測試。

**DONE**：commit `feat(model-fallback): phase E — messages integration`

---

### Phase F — UI（FallbackSettings 加 Model 降級鏈編輯器）

**檔案**：
- `src/renderer/src/pages/settings/ProviderSettings/FallbackSettings.tsx`
- `src/renderer/src/pages/settings/ProviderSettings/__tests__/FallbackSettings.test.tsx`
- i18n keys

**設計**：
- 每列 provider 旁邊加一個「**Model 降級鏈**」按鈕（icon: ListOrdered 或類似）
- 點開展開一個 inline editor：
  - 顯示目前 `modelFallbackChain` 列表
  - 每項旁有 ⬆⬇刪除按鈕
  - 底下有 +Add 按鈕，點開下拉選 provider 還沒在鏈上的 model
- 變更即時 dispatch

**RED — 新增 component test**：
- renders empty state when no chain
- adds a model from dropdown
- removes a model
- moves a model up/down
- dispatches updateProviderModelFallbackChain on change

**VERIFY**：
- `npx pnpm test:renderer -- src/renderer/src/pages/settings/ProviderSettings/__tests__/FallbackSettings.test.tsx` 綠
- `npx pnpm typecheck:web` 綠
- `npx pnpm i18n:check` 綠（補完 i18n keys）

**DONE**：commit `feat(model-fallback): phase F — UI editor for model chain`

---

### Phase G — 最終驗收

按驗收清單跑全部，更新 `PROGRESS-MODEL-FALLBACK.md` 進度表。

最終 commit：`chore(model-fallback): integration verified — see PROGRESS-MODEL-FALLBACK.md`

---

## 4. 自走守則

跟 PLAN-FALLBACK.md §3 的守則一致：
- 嚴格 TDD：紅 → 綠 → verify → commit
- 每個 phase 卡 1 小時就 skip 失敗測試 + 紀錄 + 進下個
- 不修 `migrate.ts`
- 不要 push 遠端
- pnpm 用 `npx pnpm`
- 連續兩個 phase skip 就停下並寫總結

## 5. 進度檔

新建 `PROGRESS-MODEL-FALLBACK.md`，跟 PROGRESS.md 同格式（phase 表 + Morning Review 段）。
