# Provider Fallback 自動切換功能 — 自走式 TDD 開發計畫

> 給接手執行的 agent：本文件是**全部設計與步驟**。一進來先 `git log --oneline -20` 查看目前進度，找最後一次 `feat(fallback): phase N` commit，從下一個 phase 接續。失敗就 fix → 重跑測試，直到該 phase DONE 才前進。

---

## 0. 背景與最終目標

API Server (`src/main/apiServer/...`) 對外暴露 OpenAI / Anthropic 相容 endpoint。目前缺：

1. **同 Provider 多把 API key 自動輪換** — renderer 端的 `getRotatedApiKey` (src/renderer/src/services/ApiService.ts:730) 已經有，但 main process 的 API server 永遠只取第一把（chat-completion.ts:72、OpenClawService.ts:783、knowledge/handlers.ts:147）。
2. **跨 Provider 自動 Fallback** — 完全沒有。

### 兩層 Fallback 策略

```
請求進來 (provider:model)
  └─ Layer 1: 同 provider 內，依序輪換每把 key（429/403 跳下一把，逾時冷卻）
       └─ 該 provider 所有 key 皆失敗
            └─ Layer 2: 依 fallbackPriority 選下一個 provider
                 ├─ 用該 provider 的 fallbackModel（若有），否則用原 modelId
                 └─ 重複 Layer 1
                      └─ 全部 provider 都失敗 → 回最後一個錯誤
```

### Sticky 機制
- 成功後快取 `{provider, model, key}` 10 秒 (TTL 對齊 `PROVIDERS_CACHE_TTL`)
- 下次同樣 modelKey 進來時直接用 sticky 結果，不重走優先序
- Sticky 失敗 → 清除 → 重走完整流程

### 觸發條件
- HTTP 429（Rate Limit）→ 該 key 冷卻 60 秒
- HTTP 403（Forbidden）→ 該 key 冷卻 5 分鐘
- HTTP 401（Auth）→ 該 key 冷卻 5 分鐘（視為 key 失效）
- HTTP 5xx → **第一次** 視為觸發；同一個 key 第二次 5xx 才冷卻 30 秒（避免上游短暫波動就切 provider）
- 其他錯誤（4xx 非以上）→ 直接拋出，不 fallback

### 串流安全分界
- 串流模式下：**僅在 `firstChunkReceived = false` 時可 fallback**
- 一旦寫出第一個 SSE chunk，即使後續錯誤也只能照常結束 stream + 送 error event
- 實作上：在 await iterator.next() 拿到第一個 chunk **之前** 的錯誤才走 fallback；之後直接走原本錯誤路徑

### 模型對應
- 每個 Provider 新增 `fallbackModel?: string`
- Provider B 被 fallback 用時，請求改寫為 `{ model: B.fallbackModel ?? originalModelId }`
- UI 提供下拉選單從該 provider 的 `models[]` 挑

### 不在範圍
- ❌ 改 `src/renderer/src/store/migrate.ts`（v2 重構鎖定中）
- ❌ 觸碰 `OpenClawService.ts` 的 key rotation（獨立 PR）
- ❌ Anthropic SDK 透過 `/:provider/v1/messages` 顯式指定 provider 的端點 → **不啟用 fallback**（語義上使用者已點名 provider）
- ✅ Anthropic SDK 透過 `/v1/messages` 通用端點 → 啟用 fallback

---

## 1. 驗收標準（最終要全部 ✅）

```bash
# 在 D:\git\cherry_studio 下執行 — 全部要綠：
npx pnpm typecheck:node                                  # main process 型別
npx pnpm test:main                                       # main 測試
npx pnpm test:renderer -- src/renderer/src/store         # renderer 影響到的測試
npx pnpm test:lint                                       # lint
```

行為驗收（人工或 mock 測試）：
1. 單把 key 成功 → 不切換
2. 單把 key 429 → 換下一把 key 成功 → sticky 黏住該 key
3. 同 provider 全部 key 都 429 → 換下一個 provider，用該 provider `fallbackModel`
4. 全部 provider 都失敗 → 回傳最後一個錯誤（含每個嘗試過的 provider）
5. 串流模式：第一個 chunk 之前 429 → 切換成功；第一個 chunk 之後拋錯 → 結束 stream 並送 error event，不 fallback
6. UI：可拖曳排序 fallback priority、可開關 fallback、可選 fallbackModel

---

## 2. 工具與環境

```bash
# pnpm 不在 PATH，必要時：
npm install -g pnpm@9
# 或：
corepack enable && corepack prepare pnpm@latest --activate

# 安裝依賴（第一次）：
npx pnpm install
```

工作分支：

```bash
cd D:\git\cherry_studio
git switch -c feat/provider-fallback   # 第一次
# 之後：git switch feat/provider-fallback
```

每完成一個 phase 立刻 commit：

```bash
git add -A && git commit -m "feat(fallback): phase N — <topic>"
```

---

## 3. 自走守則（Loop 指引）

> Agent 進到任一 phase 時嚴格遵守：

1. **RED**：先寫測試（測試應該失敗 — 因為實作還沒寫），跑該檔測試確認紅燈
2. **GREEN**：寫最小實作讓測試通過
3. **VERIFY**：跑該 phase 的所有相關測試 + `npx pnpm typecheck:node`
4. **失敗時**：讀錯誤訊息 → 改實作或測試 → 重跑。不要刪測試湊綠燈，除非確定測試本身寫錯（要在 commit message 解釋）
5. **DONE**：commit + 在 `PROGRESS.md` 寫 phase N 已完成（重要：這檔讓中斷後的 agent 可以接手）
6. **不要跳 phase**。後面 phase 會依賴前面的成果
7. **不要修改 `src/renderer/src/store/migrate.ts`**
8. **盡量不要修改既有 renderer 程式碼**，本任務以 main process + 新增 store 欄位 + 新增 UI 組件為主

---

## 4. Phases

### Phase 0 — Setup & Baseline

**目標**：依賴裝好、基準測試綠、分支建好。

**步驟**：
1. `git switch -c feat/provider-fallback`（已存在則 `git switch feat/provider-fallback`）
2. 確認 pnpm 可用：`npx pnpm --version`，不行就 `npm install -g pnpm@9`
3. `npx pnpm install`
4. `npx pnpm test:main` — 記錄目前是否有既有失敗測試（baseline），有的話**不要試圖修**，那是既有問題
5. `npx pnpm typecheck:node` — 應該綠
6. 建立 `PROGRESS.md`：

```markdown
# Provider Fallback 開發進度

| Phase | 名稱 | 狀態 | Commit | 備註 |
|---|---|---|---|---|
| 0 | Setup & Baseline | ✅ | <hash> | baseline test 失敗清單：... |
| 1 | Provider type extension | ⏳ | - | - |
...
```

**DONE**：上面 1-6 都做完 → commit。

---

### Phase 1 — Provider 型別擴充與 Selector

**目標**：在 `Provider` 加 fallback 欄位；新增 selector 取得排序後的 fallback 候選清單；**不碰 migrate.ts**。

**檔案**：
- 修改 `src/renderer/src/types/provider.ts` — 加欄位
- 修改 `src/renderer/src/store/llm.ts` — 加 reducer：`updateProviderFallback`、`reorderFallbackPriority`
- 新增 `src/renderer/src/store/selectors/llm.ts`（如不存在）— 加 `selectFallbackProviders(state)`、`selectFallbackProvidersForProvider(state, providerId)`
- 新增 `src/renderer/src/store/__tests__/llm.fallback.test.ts`

**RED — 測試先寫**（`src/renderer/src/store/__tests__/llm.fallback.test.ts`）：

```ts
import { configureStore } from '@reduxjs/toolkit'
import { describe, expect, it } from 'vitest'

import llmReducer, { addProvider, updateProviderFallback } from '../llm'
import { selectFallbackProviders, selectFallbackProvidersForProvider } from '../selectors/llm'
import type { Provider } from '@renderer/types'

const makeProvider = (overrides: Partial<Provider> = {}): Provider => ({
  id: 'test-' + Math.random(),
  type: 'openai',
  name: 'Test',
  apiKey: 'k1',
  apiHost: 'https://example.com',
  models: [],
  enabled: true,
  ...overrides
})

describe('LLM slice — fallback fields', () => {
  it('updateProviderFallback sets fallbackEnabled / fallbackPriority / fallbackModel', () => {
    const store = configureStore({ reducer: { llm: llmReducer } })
    const p = makeProvider({ id: 'p1' })
    store.dispatch(addProvider(p))
    store.dispatch(updateProviderFallback({
      id: 'p1',
      fallbackEnabled: true,
      fallbackPriority: 5,
      fallbackModel: 'gpt-4o'
    }))
    const state = store.getState() as any
    const p1 = state.llm.providers.find((x: Provider) => x.id === 'p1')
    expect(p1?.fallbackEnabled).toBe(true)
    expect(p1?.fallbackPriority).toBe(5)
    expect(p1?.fallbackModel).toBe('gpt-4o')
  })
})

describe('selectFallbackProviders', () => {
  it('returns enabled providers sorted by fallbackPriority ascending; undefined uses array index', () => {
    const state: any = {
      llm: {
        providers: [
          makeProvider({ id: 'a', fallbackPriority: 2 }),
          makeProvider({ id: 'b', fallbackPriority: 1 }),
          makeProvider({ id: 'c' }), // undefined → array index 2
          makeProvider({ id: 'd', enabled: false }),
          makeProvider({ id: 'e', fallbackEnabled: false })
        ]
      }
    }
    const result = selectFallbackProviders(state)
    expect(result.map((p) => p.id)).toEqual(['b', 'a', 'c'])
  })
})

describe('selectFallbackProvidersForProvider', () => {
  it('puts the requested provider first, then the rest in priority order', () => {
    const state: any = {
      llm: {
        providers: [
          makeProvider({ id: 'a', fallbackPriority: 2 }),
          makeProvider({ id: 'b', fallbackPriority: 1 }),
          makeProvider({ id: 'c', fallbackPriority: 3 })
        ]
      }
    }
    const result = selectFallbackProvidersForProvider(state, 'a')
    expect(result.map((p) => p.id)).toEqual(['a', 'b', 'c'])
  })

  it('falls through to priority order when requested provider has fallback disabled', () => {
    const state: any = {
      llm: {
        providers: [
          makeProvider({ id: 'a', fallbackEnabled: false }),
          makeProvider({ id: 'b', fallbackPriority: 1 }),
          makeProvider({ id: 'c', fallbackPriority: 2 })
        ]
      }
    }
    const result = selectFallbackProvidersForProvider(state, 'a')
    // 'a' fallback disabled → only used as primary, no chain after it
    expect(result.map((p) => p.id)).toEqual(['a'])
  })
})
```

跑：`npx pnpm test:renderer -- src/renderer/src/store/__tests__/llm.fallback.test.ts` → 應該紅。

**GREEN — 實作**：

`src/renderer/src/types/provider.ts`：在 `Provider` type 加：
```ts
fallbackEnabled?: boolean   // default true (undefined = true)
fallbackPriority?: number   // 越小越優先；undefined = 用陣列索引當 priority
fallbackModel?: string      // 此 provider 作為 fallback 時使用的 model id（不含 provider 前綴）
```

`src/renderer/src/store/llm.ts`：
- 加 reducer：
```ts
updateProviderFallback: (state, action: PayloadAction<{ id: string; fallbackEnabled?: boolean; fallbackPriority?: number; fallbackModel?: string }>) => {
  const idx = state.providers.findIndex((p) => p.id === action.payload.id)
  if (idx === -1) return
  const { id: _id, ...rest } = action.payload
  Object.assign(state.providers[idx], rest)
},
reorderFallbackPriority: (state, action: PayloadAction<string[]>) => {
  // payload: provider id list in desired priority order
  const order = action.payload
  state.providers.forEach((p) => {
    const idx = order.indexOf(p.id)
    if (idx !== -1) p.fallbackPriority = idx
  })
}
```
- export 新 actions

`src/renderer/src/store/selectors/llm.ts`（如已存在則合併；不存在就建立）：
```ts
import type { RootState } from '@renderer/store'
import type { Provider } from '@renderer/types'

export const selectFallbackProviders = (state: RootState): Provider[] => {
  const list = (state.llm.providers ?? []) as Provider[]
  return list
    .map((p, idx) => ({ p, prio: p.fallbackPriority ?? idx }))
    .filter(({ p }) => p.enabled !== false && p.fallbackEnabled !== false)
    .sort((a, b) => a.prio - b.prio)
    .map(({ p }) => p)
}

export const selectFallbackProvidersForProvider = (state: RootState, providerId: string): Provider[] => {
  const list = (state.llm.providers ?? []) as Provider[]
  const requested = list.find((p) => p.id === providerId)
  if (!requested) return []
  // 若 requested 自己 fallback disabled，只用它本身、不走 chain
  if (requested.fallbackEnabled === false) return [requested]
  const others = selectFallbackProviders({ llm: { providers: list } } as any).filter((p) => p.id !== providerId)
  return [requested, ...others]
}
```

**VERIFY**：
- `npx pnpm test:renderer -- src/renderer/src/store/__tests__/llm.fallback.test.ts` 全綠
- `npx pnpm typecheck:node && npx pnpm typecheck:web`

**DONE**：commit `feat(fallback): phase 1 — Provider type & selectors`、更新 PROGRESS.md。

---

### Phase 2 — KeyRotator（共用 key 輪換 + 冷卻）

**目標**：純 main process 的 KeyRotator，支援多把 key 輪換、依錯誤類型冷卻、TTL 後恢復。

**檔案**：
- 新增 `src/main/apiServer/services/key-rotator.ts`
- 新增 `src/main/apiServer/services/__tests__/key-rotator.test.ts`

**RED**：

```ts
// src/main/apiServer/services/__tests__/key-rotator.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KeyRotator, KeyCooldownReason } from '../key-rotator'

describe('KeyRotator', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('returns the only key when single key', () => {
    const r = new KeyRotator('p1', 'k1')
    expect(r.getCurrent()).toBe('k1')
    expect(r.next()).toBe(null) // 沒有下一把
  })

  it('rotates among multiple keys', () => {
    const r = new KeyRotator('p1', 'k1,k2,k3')
    expect(r.getCurrent()).toBe('k1')
    expect(r.next()).toBe('k2')
    expect(r.next()).toBe('k3')
    expect(r.next()).toBe(null) // 全部試過
  })

  it('skips keys in cooldown', () => {
    const r = new KeyRotator('p1', 'k1,k2,k3')
    r.markFailed('k2', KeyCooldownReason.RateLimit) // 60s
    expect(r.getCurrent()).toBe('k1')
    expect(r.next()).toBe('k3') // 跳過 k2
    expect(r.next()).toBe(null)
  })

  it('resumes cooled-down key after TTL', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.RateLimit) // 60s
    expect(r.getCurrent()).toBe('k2')
    vi.advanceTimersByTime(61_000)
    const r2 = new KeyRotator('p1', 'k1,k2') // new instance shares state via static map
    expect(r2.getCurrent()).toBe('k1') // k1 已經恢復
  })

  it('forbidden cooldown is 5 min', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.Forbidden)
    vi.advanceTimersByTime(60_000)
    const r2 = new KeyRotator('p1', 'k1,k2')
    expect(r2.getCurrent()).toBe('k2') // 還在冷卻
    vi.advanceTimersByTime(4 * 60_000 + 1_000)
    const r3 = new KeyRotator('p1', 'k1,k2')
    expect(r3.getCurrent()).toBe('k1')
  })

  it('markSuccess clears cooldown for that key', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.RateLimit)
    r.markSuccess('k1') // 主動清除
    const r2 = new KeyRotator('p1', 'k1,k2')
    expect(r2.getCurrent()).toBe('k1')
  })

  it('isExhausted true when all keys cooling down', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.RateLimit)
    r.markFailed('k2', KeyCooldownReason.RateLimit)
    expect(r.isExhausted()).toBe(true)
    expect(r.getCurrent()).toBe(null)
  })

  it('handles empty / undefined apiKey', () => {
    const r = new KeyRotator('p1', '')
    expect(r.getCurrent()).toBe('')
    expect(r.isExhausted()).toBe(false) // empty 視為 "no auth needed"
  })
})
```

跑：`npx pnpm test:main -- src/main/apiServer/services/__tests__/key-rotator.test.ts` → 紅。

**GREEN — 實作**：

```ts
// src/main/apiServer/services/key-rotator.ts
export enum KeyCooldownReason {
  RateLimit = 'rate_limit',     // 60s
  Forbidden = 'forbidden',       // 5min
  AuthError = 'auth_error',      // 5min
  ServerError = 'server_error'   // 30s（第二次以上才標記）
}

const COOLDOWN_MS: Record<KeyCooldownReason, number> = {
  [KeyCooldownReason.RateLimit]: 60_000,
  [KeyCooldownReason.Forbidden]: 5 * 60_000,
  [KeyCooldownReason.AuthError]: 5 * 60_000,
  [KeyCooldownReason.ServerError]: 30_000
}

interface CooldownState {
  expiresAt: number
  reason: KeyCooldownReason
}

// process-global state: providerId -> Map<key, CooldownState>
const cooldownMap: Map<string, Map<string, CooldownState>> = new Map()

export class KeyRotator {
  private readonly keys: string[]
  private cursor = 0

  constructor(private readonly providerId: string, apiKey: string | undefined) {
    if (!apiKey || apiKey.trim() === '') {
      this.keys = ['']
      return
    }
    this.keys = apiKey.split(',').map((k) => k.trim()).filter(Boolean)
    // skip leading cooled-down keys to set cursor on first usable
    while (this.cursor < this.keys.length && this.isCoolingDown(this.keys[this.cursor])) {
      this.cursor++
    }
  }

  getCurrent(): string | null {
    if (this.keys.length === 0) return null
    if (this.keys.length === 1 && this.keys[0] === '') return ''
    if (this.cursor >= this.keys.length) return null
    return this.keys[this.cursor]
  }

  next(): string | null {
    do {
      this.cursor++
    } while (this.cursor < this.keys.length && this.isCoolingDown(this.keys[this.cursor]))
    return this.getCurrent()
  }

  markFailed(key: string, reason: KeyCooldownReason): void {
    if (!key) return
    const inner = cooldownMap.get(this.providerId) ?? new Map()
    inner.set(key, { expiresAt: Date.now() + COOLDOWN_MS[reason], reason })
    cooldownMap.set(this.providerId, inner)
  }

  markSuccess(key: string): void {
    cooldownMap.get(this.providerId)?.delete(key)
  }

  isExhausted(): boolean {
    return this.getCurrent() === null
  }

  private isCoolingDown(key: string): boolean {
    const inner = cooldownMap.get(this.providerId)
    const state = inner?.get(key)
    if (!state) return false
    if (state.expiresAt <= Date.now()) {
      inner!.delete(key)
      return false
    }
    return true
  }
}

// Test helper — DO NOT use in production code
export const __resetKeyRotatorState = () => cooldownMap.clear()
```

修正測試以使用 `__resetKeyRotatorState()` 在 beforeEach 清除狀態，因為 `cooldownMap` 是 module-level singleton。

**VERIFY**：
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/key-rotator.test.ts` 全綠
- `npx pnpm typecheck:node`

**DONE**：commit `feat(fallback): phase 2 — KeyRotator with cooldown`。

---

### Phase 3 — ProviderFallbackService（核心邏輯）

**目標**：抽出可測試的純邏輯——「給定 provider 順序，逐一嘗試直到成功」。串流 / 非串流共用。

**檔案**：
- 新增 `src/main/apiServer/services/provider-fallback.ts`
- 新增 `src/main/apiServer/services/__tests__/provider-fallback.test.ts`

### 介面設計

```ts
export interface FallbackAttemptContext {
  provider: Provider
  modelId: string  // 該 provider 上實際使用的 model id（fallbackModel 或原 modelId）
  apiKey: string
  attemptIndex: number  // 從 0 開始
}

export interface FallbackResult<T> {
  ok: true
  value: T
  attempts: Array<{ providerId: string; keyHint: string; error?: string }>
  finalProviderId: string
  finalKey: string
}
export interface FallbackError {
  ok: false
  attempts: Array<{ providerId: string; keyHint: string; error?: string }>
  lastError: Error
}

export type ExecuteFn<T> = (ctx: FallbackAttemptContext) => Promise<T>

export class ProviderFallbackService {
  // sticky cache: modelKey (e.g. 'gpt-4o' 不含 provider 前綴) -> {providerId, key}
  private static stickyCache = new Map<string, { providerId: string; key: string; expiresAt: number }>()
  private static STICKY_TTL_MS = 10_000

  static getSticky(modelKey: string): { providerId: string; key: string } | null { ... }
  static setSticky(modelKey: string, providerId: string, key: string): void { ... }
  static clearSticky(modelKey: string): void { ... }

  /**
   * 主入口。chain 為已排序的 candidate provider 清單；fn 是實際執行請求的 callback。
   * 回傳 FallbackResult / FallbackError。fn 回傳成功值 → 立即停止；fn 拋錯 → 依錯誤類型決定下一步。
   *
   * @param originalModelId — 使用者請求的 model id（不含 provider 前綴）
   */
  static async execute<T>(
    chain: Provider[],
    originalModelId: string,
    fn: ExecuteFn<T>
  ): Promise<FallbackResult<T> | FallbackError>

  /**
   * 從 unknown 錯誤分類；OpenAI/Anthropic SDK 拋的錯通常有 status 屬性。
   */
  static classifyError(error: unknown): {
    kind: 'rate_limit' | 'forbidden' | 'auth' | 'server' | 'other'
    status?: number
  }
}
```

### Sticky 行為（關鍵）

當 `chain[0]` 是被請求的 provider，但 sticky 指向另一個 provider 時：
- **若使用者明確指定 provider**（例如 chain 第一個 provider 是請求中的 providerId）→ 優先用 chain[0]，不用 sticky
- 如果之後失敗 → 走完原本順序

也就是 sticky 不能 override 使用者明確指定的 provider。

### Algorithm

```
chain = [P0, P1, P2, ...]
attempts = []
lastError = null

for each provider in chain:
  modelOnThisProvider = provider.fallbackModel ?? originalModelId  // P0 一律用 originalModelId
  rotator = new KeyRotator(provider.id, provider.apiKey)
  
  while not rotator.isExhausted:
    key = rotator.getCurrent()
    try:
      result = await fn({ provider, modelId: modelOnThisProvider, apiKey: key, attemptIndex: attempts.length })
      rotator.markSuccess(key)
      setSticky(originalModelId, provider.id, key)
      return { ok: true, value: result, attempts, finalProviderId: provider.id, finalKey: key }
    catch e:
      lastError = e
      attempts.push({ providerId: provider.id, keyHint: key.slice(0,8) + '...', error: e.message })
      classification = classifyError(e)
      switch classification.kind:
        case 'rate_limit': rotator.markFailed(key, RateLimit); rotator.next()
        case 'forbidden':  rotator.markFailed(key, Forbidden);  rotator.next()
        case 'auth':       rotator.markFailed(key, AuthError);  rotator.next()
        case 'server':     // 第一次 server error 直接換下一個 key 但不冷卻；同 key 第二次才冷卻 — 簡化版可一律先 next() 不冷卻
                           rotator.next()
        case 'other':      // 非 fallback 觸發 → 直接 throw（不繼續 chain）
                           throw e

if all chain exhausted:
  return { ok: false, attempts, lastError }

// 注意：當 provider P0 是被請求的 provider，第一次失敗後切到 P1，要 clear sticky for originalModelId
```

**重要**：classifier 要能識別 `OpenAI.APIError`（`@cherrystudio/openai` 套件）和 `Anthropic.APIError`，兩者都有 `status` 屬性：
- 429 → rate_limit
- 403 → forbidden
- 401 → auth
- 5xx → server
- 其他 → other（不 fallback，直接拋）
- 沒有 status 但訊息含 "rate limit" / "quota" → rate_limit（fallback heuristic）

### RED 測試（要寫的測試清單）

```ts
// src/main/apiServer/services/__tests__/provider-fallback.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderFallbackService } from '../provider-fallback'
import { __resetKeyRotatorState } from '../key-rotator'
import type { Provider } from '@types'

const makeProvider = (id: string, apiKey: string, fallbackModel?: string, models: any[] = []): Provider => ({
  id, name: id, type: 'openai', apiKey, apiHost: `https://${id}.test`,
  models, enabled: true, fallbackModel
} as any)

beforeEach(() => {
  __resetKeyRotatorState()
  ;(ProviderFallbackService as any).stickyCache.clear()
})

describe('ProviderFallbackService.execute', () => {
  it('returns first success without trying others', async () => {
    const fn = vi.fn().mockResolvedValue('OK')
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'k2')]
    const r = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value).toBe('OK')
      expect(r.finalProviderId).toBe('a')
      expect(r.attempts).toHaveLength(1)
    }
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('rotates keys within same provider on 429 before trying next provider', async () => {
    const calls: string[] = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push(`${ctx.provider.id}:${ctx.apiKey}`)
      if (ctx.provider.id === 'a') {
        const err: any = new Error('rate limit')
        err.status = 429
        throw err
      }
      return 'OK'
    })
    const chain = [makeProvider('a', 'k1,k2,k3'), makeProvider('b', 'kb')]
    const r = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual(['a:k1', 'a:k2', 'a:k3', 'b:kb'])
  })

  it('uses provider.fallbackModel for fallback providers, not originalModelId', async () => {
    const calls: any[] = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ pid: ctx.provider.id, model: ctx.modelId })
      if (ctx.provider.id === 'a') {
        const err: any = new Error('forbidden'); err.status = 403; throw err
      }
      return 'OK'
    })
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb', 'claude-sonnet-4-5')]
    const r = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { pid: 'a', model: 'gpt-4o' },           // 原 model
      { pid: 'b', model: 'claude-sonnet-4-5' } // 用 fallbackModel
    ])
  })

  it('returns lastError when all chain exhausted', async () => {
    let i = 0
    const fn = vi.fn().mockImplementation(async () => {
      i++
      const err: any = new Error(`err${i}`); err.status = 429; throw err
    })
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb')]
    const r = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.lastError.message).toBe('err2')
      expect(r.attempts).toHaveLength(2)
    }
  })

  it('does not fallback for non-trigger error (400 bad request)', async () => {
    const err: any = new Error('bad'); err.status = 400
    const fn = vi.fn().mockRejectedValue(err)
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb')]
    await expect(ProviderFallbackService.execute(chain, 'gpt-4o', fn)).rejects.toThrow('bad')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('classifies rate-limit by status 429', () => {
    const e: any = new Error('x'); e.status = 429
    expect(ProviderFallbackService.classifyError(e).kind).toBe('rate_limit')
  })
  it('classifies forbidden by status 403', () => {
    const e: any = new Error('x'); e.status = 403
    expect(ProviderFallbackService.classifyError(e).kind).toBe('forbidden')
  })
  it('classifies by message when status missing', () => {
    expect(ProviderFallbackService.classifyError(new Error('rate limit exceeded')).kind).toBe('rate_limit')
  })

  it('sticky: subsequent execute prefers sticky provider/key', async () => {
    const fn = vi.fn().mockResolvedValue('OK')
    const chain = [makeProvider('a', 'k1,k2'), makeProvider('b', 'kb')]
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn) // first ok via a:k1
    fn.mockClear()
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn) // sticky should hit a:k1 first
    expect(fn.mock.calls[0][0].provider.id).toBe('a')
    expect(fn.mock.calls[0][0].apiKey).toBe('k1')
  })

  it('sticky expires after TTL', async () => {
    vi.useFakeTimers()
    const fn = vi.fn().mockResolvedValue('OK')
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb')]
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    vi.advanceTimersByTime(11_000)
    fn.mockClear()
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    // sticky expired but a is still chain[0] so it'll be picked anyway — to test, swap order
    vi.useRealTimers()
  })
})
```

(細節留給實作 agent — 寫到測試覆蓋以上行為即可)

**VERIFY**：
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/provider-fallback.test.ts` 全綠
- `npx pnpm typecheck:node`

**DONE**：commit `feat(fallback): phase 3 — ProviderFallbackService`。

---

### Phase 4 — 接入 chat-completion.ts（非串流）

**目標**：把 `processCompletion` 改用 fallback。

**檔案**：
- 修改 `src/main/apiServer/services/chat-completion.ts`
- 修改 `src/main/apiServer/utils/index.ts`（加 `getFallbackChain(providerId)` helper，回傳依 priority 排序的候選清單）
- 修改 `src/main/apiServer/routes/chat.ts`（更新 mapChatCompletionError 識別 status）
- 新增 `src/main/apiServer/services/__tests__/chat-completion.fallback.test.ts`

### 重構策略

把「為單一 provider/key 執行請求」抽成 method：
```ts
private async runWithProvider(
  provider: Provider, modelId: string, apiKey: string,
  request: ChatCompletionCreateParams
): Promise<ChatCompletion>
```

`processCompletion` 的新流程：

```ts
async processCompletion(request: ChatCompletionCreateParams) {
  // 1. validate request format（既有邏輯）
  const validation = this.validateRequest(request)
  if (!validation.isValid) throw new ChatCompletionValidationError(validation.errors)

  // 2. parse provider + model
  const modelValidation = await validateModelId(request.model)
  if (!modelValidation.valid) throw new ChatCompletionModelError(modelValidation.error!)
  const requestedProvider = modelValidation.provider!
  const originalModelId = modelValidation.modelId!

  if (requestedProvider.type !== 'openai') { /* 既有錯誤 */ }

  // 3. build chain
  const chain = await getFallbackChain(requestedProvider.id)

  // 4. execute
  const result = await ProviderFallbackService.execute(chain, originalModelId, async (ctx) => {
    return this.runWithProvider(ctx.provider, ctx.modelId, ctx.apiKey, request)
  })
  if (!result.ok) throw result.lastError
  return result.value
}
```

### `getFallbackChain` 

要從 main process 取 redux state（已有 `reduxService.select`）：

```ts
// src/main/apiServer/utils/index.ts
export async function getFallbackChain(providerId: string): Promise<Provider[]> {
  const all = await getAvailableProviders()
  const requested = all.find((p) => p.id === providerId)
  if (!requested) return []
  // 用 selectFallbackProvidersForProvider 同樣的邏輯（複製到 main 端，避免 import renderer code）
  if (requested.fallbackEnabled === false) return [requested]
  const candidates = all
    .map((p, idx) => ({ p, prio: p.fallbackPriority ?? idx }))
    .filter(({ p }) => p.enabled !== false && p.fallbackEnabled !== false)
    .sort((a, b) => a.prio - b.prio)
    .map(({ p }) => p)
  const others = candidates.filter((p) => p.id !== providerId)
  return [requested, ...others]
}
```

注意：`getAvailableProviders` 只回傳 type 在 supportedTypes 中的；fallback chain 也只能用相容類型。如果原請求是 `openai` type，chain 也只能跟 openai-compatible 的（因為 `runWithProvider` 用 OpenAI client）。**Anthropic provider 雖然可以走 OpenAI compat 路徑（如果有 anthropic→openai bridge），但簡化起見：fallback chain 只挑同類型。**

修改 `getAvailableProviders` 篩選 already 處理 supportedTypes，所以同類型篩選可以在 `getFallbackChain` 再加一層：
```ts
const sameType = all.filter((p) => p.type === requested.type)
```
然後其他邏輯在 sameType 上跑。

### `mapChatCompletionError` 升級

加 OpenAI `APIError` 識別：

```ts
import OpenAI from '@cherrystudio/openai'

const mapChatCompletionError = (error: unknown) => {
  if (error instanceof ChatCompletionValidationError) { /* 既有 */ }
  if (error instanceof ChatCompletionModelError) { /* 既有 */ }
  
  // NEW: OpenAI APIError with status
  if (error instanceof OpenAI.APIError) {
    return {
      status: error.status ?? 500,
      body: {
        error: {
          message: error.message,
          type: mapStatusToType(error.status),
          code: mapStatusToCode(error.status)
        }
      }
    }
  }
  
  // 其餘維持既有
  if (error instanceof Error) { ... }
}

function mapStatusToType(s?: number) {
  if (s === 429) return 'rate_limit_error'
  if (s === 403) return 'permission_error'
  if (s === 401) return 'authentication_error'
  if (s && s >= 500) return 'server_error'
  return 'invalid_request_error'
}
function mapStatusToCode(s?: number) {
  if (s === 429) return 'rate_limit_exceeded'
  if (s === 403) return 'forbidden'
  if (s === 401) return 'invalid_api_key'
  return 'upstream_error'
}
```

### RED — 測試大綱

```ts
// src/main/apiServer/services/__tests__/chat-completion.fallback.test.ts
// 必要 mock：
//  - validateModelId / getAvailableProviders / getFallbackChain
//  - OpenAI client：建構函式回傳 stub，stub 的 chat.completions.create 由測試替換

vi.mock('@cherrystudio/openai', () => {
  // ... return constructor mock with chat.completions.create
})
vi.mock('../../utils', () => ({ ... }))

describe('chat-completion fallback integration', () => {
  it('first provider 429 → second provider serves request', async () => { ... })
  it('all providers 429 → throws last error', async () => { ... })
  it('uses fallbackModel when falling back', async () => { ... })
  it('400 from first provider → does not fallback, throws immediately', async () => { ... })
})
```

**VERIFY**：
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/chat-completion.fallback.test.ts` 全綠
- 既有測試不能壞：`npx pnpm test:main`
- `npx pnpm typecheck:node`

**DONE**：commit `feat(fallback): phase 4 — wire chat-completion non-streaming`。

---

### Phase 5 — 串流 fallback（first-chunk barrier）

**目標**：`processStreamingCompletion` 也支援 fallback，但只在第一個 chunk 之前。

### 設計

```ts
async processStreamingCompletion(request, response) {
  // 1-3. 同非串流：validate → parse → build chain
  
  // 4. fallback execute
  let firstChunkSent = false
  try {
    const result = await ProviderFallbackService.execute(chain, originalModelId, async (ctx) => {
      // 為這個 provider 建 stream
      const client = buildOpenAIClient(ctx.provider, ctx.apiKey)
      const stream = await client.chat.completions.create({ ...request, stream: true })
      
      // 嘗試讀第一個 chunk — 失敗就讓 fallback 攔下
      const iterator = stream[Symbol.asyncIterator]()
      const first = await iterator.next() // 這裡若拋錯會冒泡到 fn → fallback service
      
      // 第一個 chunk 已拿到 → 寫 SSE header + 第一個 chunk
      if (!firstChunkSent) {
        response.setHeader('Content-Type', 'text/event-stream')
        // ... 寫 SSE
        firstChunkSent = true
      }
      writeSSE(response, first.value)
      
      // 繼續讀剩下的 chunks
      for await (const chunk of iteratorToAsync(iterator)) {
        writeSSE(response, chunk)
      }
      response.end()
      return undefined
    })
    if (!result.ok) {
      // fallback 全失敗，但因為 firstChunkSent === false，可以正常回 JSON 錯誤
      if (firstChunkSent) {
        // 不可能進這裡：成功送出第一個 chunk 後 fn 不會 throw 給 fallback
        return
      }
      throw result.lastError
    }
  } catch (err) {
    if (firstChunkSent) {
      // 第一個 chunk 之後的錯誤 → 送 SSE error event 結束
      writeSSEError(response, err)
      response.end()
    } else {
      throw err  // 由 route handler 統一處理
    }
  }
}
```

### RED — 測試大綱

```ts
// src/main/apiServer/services/__tests__/chat-completion.streaming.fallback.test.ts
describe('streaming fallback', () => {
  it('first provider throws 429 BEFORE first chunk → falls back to second', async () => {
    // mock: provider a's stream throws on iterator.next() with 429
    //       provider b's stream yields normal chunks
    // assert: response written with provider b's chunks
  })
  it('first provider sends some chunks then errors → no fallback, sends SSE error event', async () => {
    // mock: provider a yields 1 chunk then iterator.next() throws
    // assert: SSE error event in response, no provider b call
  })
  it('all providers fail before first chunk → throws last error', async () => { ... })
})
```

**VERIFY**：
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/chat-completion.streaming.fallback.test.ts`
- 全部 main 測試綠：`npx pnpm test:main`
- `npx pnpm typecheck:node`

**DONE**：commit `feat(fallback): phase 5 — streaming fallback with first-chunk barrier`。

---

### Phase 6 — Anthropic `/v1/messages` 通用端點

**目標**：messages.ts 通用路徑也走 fallback；`/:provider/v1/messages` 仍是顯式指定，**不變**。

**檔案**：
- 修改 `src/main/apiServer/routes/messages.ts` — 通用 router 用 fallback；providerRouter 不變
- 修改 `src/main/apiServer/services/messages.ts` — 抽出 `runWithProvider`、加 `processMessageWithFallback`
- 新增測試 `src/main/apiServer/services/__tests__/messages.fallback.test.ts`

注意：Anthropic SDK 拋出的錯誤是 `Anthropic.APIError`，也有 `status`，classifier 已經支援（按 status 即可）。

只 Fallback 通用 endpoint，不影響 `/:provider/v1/messages`。要在 router 層判斷：
- 如果是 `providerRouter` → 不 fallback
- 如果是頂層 `/v1/messages` → fallback

實作上：在 `handleMessageProcessing` 加參數 `enableFallback: boolean`；通用路徑傳 true、provider-specific 傳 false。

**RED**：
```ts
describe('messages.ts fallback', () => {
  it('generic /v1/messages → falls back on 429', async () => { ... })
  it('/:provider/v1/messages → does NOT fallback even on 429', async () => { ... })
})
```

**VERIFY**：
- `npx pnpm test:main -- src/main/apiServer/services/__tests__/messages.fallback.test.ts`
- `npx pnpm test:main`
- `npx pnpm typecheck:node`

**DONE**：commit `feat(fallback): phase 6 — Anthropic generic endpoint fallback`。

---

### Phase 7 — Settings UI（Fallback 排序與設定）

**目標**：在 Provider 設定頁加新 section：拖曳排序 + 啟用開關 + 選 fallbackModel。

**檔案**：
- 新增 `src/renderer/src/pages/settings/ProviderSettings/FallbackSettings.tsx`
- 修改 `src/renderer/src/pages/settings/ProviderSettings/ProviderList.tsx` 或主設定頁，加入路由
- i18n keys：`src/renderer/src/i18n/locales/{zh-cn,zh-tw,en-us}.json`
- 新增測試（component test）：`src/renderer/src/pages/settings/ProviderSettings/__tests__/FallbackSettings.test.tsx`

### UI 規格

- 一個獨立 panel，標題「Fallback 設定」
- 列表顯示所有 enabled providers，可拖曳上下調整 priority
  - 用既有專案的 dnd-kit（先 grep 確認有）
- 每列右側：
  - 「啟用 Fallback」switch（控制 `fallbackEnabled`）
  - 「Fallback 模型」下拉選單（從 provider.models 中選；或留空 = 用原 model）
- 變更即時 dispatch reorder/update reducer

### RED 測試大綱

只測 reducer-level + 簡單渲染：
```tsx
it('renders all enabled providers in priority order', () => { ... })
it('toggling fallbackEnabled dispatches updateProviderFallback', () => { ... })
it('changing fallbackModel dispatches updateProviderFallback', () => { ... })
```

**VERIFY**：
- 該 component test 綠
- `npx pnpm typecheck:web`
- `npx pnpm test:lint`
- i18n: `npx pnpm i18n:check`（如有錯，補 i18n keys）

**DONE**：commit `feat(fallback): phase 7 — settings UI`。

---

### Phase 8 — 最終驗收

**步驟**：
1. `npx pnpm test:main`
2. `npx pnpm test:renderer`
3. `npx pnpm typecheck:node && npx pnpm typecheck:web`
4. `npx pnpm test:lint`
5. `npx pnpm format:check`（不過直接 `npx pnpm format` 也行）
6. `npx pnpm i18n:check`

任何一個失敗 → 修 → 重跑。

最後 commit：`chore(fallback): final verification — all checks green` + 更新 PROGRESS.md 標示全部完成。

---

## 5. Mock / 測試小抄

### Mock OpenAI client

```ts
// 在測試檔最上面
vi.mock('@cherrystudio/openai', () => {
  const actual = vi.fn()
  const apiErrorClass = class APIError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  }
  return {
    default: vi.fn().mockImplementation(() => ({
      chat: { completions: { create: actual } }
    })),
    APIError: apiErrorClass
  }
})
```

### Mock reduxService

```ts
vi.mock('@main/services/ReduxService', () => ({
  reduxService: { select: vi.fn() }
}))

// 在 test 中：
const { reduxService } = await import('@main/services/ReduxService')
vi.mocked(reduxService.select).mockResolvedValue([mockProvider1, mockProvider2])
```

### 跑單一測試檔
```bash
npx pnpm test:main -- src/main/apiServer/services/__tests__/key-rotator.test.ts
```

### Lint 修復
```bash
npx pnpm lint   # auto-fix 多數問題
```

---

## 6. 失敗時的 fallback 程序

如果某個 phase 怎樣都過不了：
1. 把該 phase 的測試標 `it.skip` 不要刪
2. 在 PROGRESS.md 詳細記錄卡在哪、錯誤訊息、嘗試過什麼
3. **跳到下一個 phase 繼續**（不要因為一個 phase 卡住整晚）
4. 最後總結 commit：`docs(fallback): development notes — N/M phases complete`

優先級：phase 1 → 2 → 3 → 4 是核心；phase 5（串流）和 6（Anthropic）次之；phase 7（UI）和 8（驗收）排最後。

---

## 7. 進度回報格式（PROGRESS.md）

```markdown
# Provider Fallback 開發進度

最後更新：YYYY-MM-DD HH:MM

## 階段
| Phase | 名稱 | 狀態 | Commit | 測試結果 | 備註 |
|---|---|---|---|---|---|
| 0 | Setup | ✅ | abc1234 | baseline ok | - |
| 1 | Provider type | ✅ | def5678 | 4 passed | - |
| 2 | KeyRotator | ✅ | ... | 7 passed | - |
| 3 | FallbackService | 🟡 進行中 | - | sticky test 卡住 | TTL 邏輯有 bug, debugging |
...

## 卡點
- Phase 3 的 sticky 測試 fakeTimers 不生效 — 已試過 ...

## 下一步
...
```
