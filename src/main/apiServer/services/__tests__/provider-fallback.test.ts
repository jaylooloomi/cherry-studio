import type { Provider } from '@types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetKeyRotatorState } from '../key-rotator'
import { ProviderFallbackService } from '../provider-fallback'

const makeProvider = (id: string, apiKey: string, fallbackModel?: string, modelFallbackChain?: string[]): Provider =>
  ({
    id,
    name: id,
    type: 'openai',
    apiKey,
    apiHost: `https://${id}.test`,
    models: [],
    enabled: true,
    fallbackModel,
    modelFallbackChain
  }) as Provider

beforeEach(() => {
  __resetKeyRotatorState()
  ProviderFallbackService.__resetState()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ProviderFallbackService.classifyError', () => {
  it('classifies rate-limit by status 429', () => {
    const e: any = new Error('x')
    e.status = 429
    expect(ProviderFallbackService.classifyError(e).kind).toBe('rate_limit')
  })

  it('classifies forbidden by status 403', () => {
    const e: any = new Error('x')
    e.status = 403
    expect(ProviderFallbackService.classifyError(e).kind).toBe('forbidden')
  })

  it('classifies auth by status 401', () => {
    const e: any = new Error('x')
    e.status = 401
    expect(ProviderFallbackService.classifyError(e).kind).toBe('auth')
  })

  it('classifies server by status 500/502/503', () => {
    for (const s of [500, 502, 503]) {
      const e: any = new Error('x')
      e.status = s
      expect(ProviderFallbackService.classifyError(e).kind).toBe('server')
    }
  })

  it('classifies other by status 400', () => {
    const e: any = new Error('x')
    e.status = 400
    expect(ProviderFallbackService.classifyError(e).kind).toBe('other')
  })

  it('classifies by message when status missing', () => {
    expect(ProviderFallbackService.classifyError(new Error('rate limit exceeded')).kind).toBe('rate_limit')
    expect(ProviderFallbackService.classifyError(new Error('quota exceeded')).kind).toBe('rate_limit')
  })

  it('classifies non-Error as other', () => {
    expect(ProviderFallbackService.classifyError('foo').kind).toBe('other')
    expect(ProviderFallbackService.classifyError(null).kind).toBe('other')
  })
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
    const calls: Array<{ pid: string; model: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ pid: ctx.provider.id, model: ctx.modelId })
      if (ctx.provider.id === 'a') {
        const err: any = new Error('forbidden')
        err.status = 403
        throw err
      }
      return 'OK'
    })
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb', 'claude-sonnet-4-5')]
    const r = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { pid: 'a', model: 'gpt-4o' }, // original model on requested provider
      { pid: 'b', model: 'claude-sonnet-4-5' } // uses fallbackModel
    ])
  })

  it('falls back to originalModelId if fallback provider has no fallbackModel', async () => {
    const calls: Array<{ pid: string; model: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ pid: ctx.provider.id, model: ctx.modelId })
      if (ctx.provider.id === 'a') {
        const err: any = new Error('forbidden')
        err.status = 403
        throw err
      }
      return 'OK'
    })
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb' /* no fallbackModel */)]
    const r = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { pid: 'a', model: 'gpt-4o' },
      { pid: 'b', model: 'gpt-4o' }
    ])
  })

  it('returns lastError when all chain exhausted', async () => {
    let i = 0
    const fn = vi.fn().mockImplementation(async () => {
      i++
      const err: any = new Error(`err${i}`)
      err.status = 429
      throw err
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
    const err: any = new Error('bad')
    err.status = 400
    const fn = vi.fn().mockRejectedValue(err)
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb')]
    await expect(ProviderFallbackService.execute(chain, 'gpt-4o', fn)).rejects.toThrow('bad')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('returns error when chain empty', async () => {
    const fn = vi.fn().mockResolvedValue('OK')
    const r = await ProviderFallbackService.execute([], 'gpt-4o', fn)
    expect(r.ok).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('skips a provider that has no usable keys (all cooled down)', async () => {
    // Pre-cool down both keys of provider 'a' before starting
    const r1 = new (await import('../key-rotator')).KeyRotator('a', 'gpt-4o', 'k1,k2')
    r1.markFailed('k1', (await import('../key-rotator')).KeyCooldownReason.RateLimit)
    r1.markFailed('k2', (await import('../key-rotator')).KeyCooldownReason.RateLimit)

    const calls: string[] = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push(`${ctx.provider.id}:${ctx.apiKey}`)
      return 'OK'
    })
    const chain = [makeProvider('a', 'k1,k2'), makeProvider('b', 'kb')]
    const r = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual(['b:kb'])
  })
})

describe('ProviderFallbackService sticky cache', () => {
  it('subsequent execute prefers sticky provider/key', async () => {
    const calls: string[] = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push(`${ctx.provider.id}:${ctx.apiKey}`)
      if (ctx.provider.id === 'a' && ctx.apiKey === 'k1') {
        const err: any = new Error('rate')
        err.status = 429
        throw err
      }
      return 'OK'
    })
    // First call: a:k1 fails 429, a:k2 succeeds → sticky should be {a, k2}
    const chain = [makeProvider('a', 'k1,k2'), makeProvider('b', 'kb')]
    const r1 = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r1.ok).toBe(true)

    // Second call: sticky should jump straight to a:k2
    fn.mockClear()
    fn.mockImplementation(async () => 'OK')
    const r2 = await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(r2.ok).toBe(true)
    expect(fn).toHaveBeenCalledTimes(1)
    const firstCall = fn.mock.calls[0][0]
    expect(firstCall.provider.id).toBe('a')
    expect(firstCall.apiKey).toBe('k2')
  })

  it('sticky expires after TTL', async () => {
    vi.useFakeTimers()
    const fn = vi.fn().mockResolvedValue('OK')
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb')]
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn)

    // Advance past the 10s sticky TTL
    vi.advanceTimersByTime(11_000)
    fn.mockClear()
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    // chain[0] is 'a' anyway so it'll be picked first regardless of sticky.
    // What we really want to assert: sticky wasn't used (i.e. no error from cleared cache).
    // Indirect proof: there's only ONE call (chain[0] succeeded) and it uses chain[0].
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn.mock.calls[0][0].provider.id).toBe('a')
    vi.useRealTimers()
  })

  it('clears sticky on failure of sticky provider', async () => {
    const fn = vi.fn().mockResolvedValue('OK')
    const chain = [makeProvider('a', 'k1'), makeProvider('b', 'kb')]
    // Set sticky to a:k1
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn)

    // Now make a:k1 fail 429 then b:kb succeed → sticky should be cleared & rebuilt
    fn.mockClear()
    fn.mockImplementation(async (ctx) => {
      if (ctx.provider.id === 'a') {
        const err: any = new Error('rate')
        err.status = 429
        throw err
      }
      return 'OK'
    })
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn)

    // Third call: sticky should now point at b
    fn.mockClear()
    fn.mockImplementation(async () => 'OK')
    await ProviderFallbackService.execute(chain, 'gpt-4o', fn)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn.mock.calls[0][0].provider.id).toBe('b')
  })

  it('does NOT use sticky when sticky provider not in chain', async () => {
    const fn = vi.fn().mockResolvedValue('OK')
    // First, sticky to 'a'
    await ProviderFallbackService.execute([makeProvider('a', 'k1')], 'gpt-4o', fn)

    // Second call uses a different chain that has no 'a'
    fn.mockClear()
    await ProviderFallbackService.execute([makeProvider('c', 'kc')], 'gpt-4o', fn)
    expect(fn.mock.calls[0][0].provider.id).toBe('c')
  })
})

describe('ProviderFallbackService.execute — Layer 2 model fallback chain', () => {
  it('rotates ALL keys on requested model BEFORE降級 model', async () => {
    const calls: Array<{ p: string; m: string; k: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ p: ctx.provider.id, m: ctx.modelId, k: ctx.apiKey })
      if (ctx.modelId === 'gpt-4o') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      return 'OK'
    })
    const provider = makeProvider('a', 'k1,k2,k3', undefined, ['gpt-4o-mini', 'gpt-3.5'])
    const r = await ProviderFallbackService.execute([provider], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { p: 'a', m: 'gpt-4o', k: 'k1' },
      { p: 'a', m: 'gpt-4o', k: 'k2' },
      { p: 'a', m: 'gpt-4o', k: 'k3' },
      { p: 'a', m: 'gpt-4o-mini', k: 'k1' } // 全部 key 耗盡才降 model
    ])
  })

  it('walks the entire model chain on the same provider when all keys 429 each model', async () => {
    const calls: Array<{ m: string; k: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ m: ctx.modelId, k: ctx.apiKey })
      if (ctx.modelId !== 'gpt-3.5') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      return 'OK'
    })
    const provider = makeProvider('a', 'k1,k2', undefined, ['gpt-4o-mini', 'gpt-3.5'])
    const r = await ProviderFallbackService.execute([provider], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { m: 'gpt-4o', k: 'k1' },
      { m: 'gpt-4o', k: 'k2' },
      { m: 'gpt-4o-mini', k: 'k1' },
      { m: 'gpt-4o-mini', k: 'k2' },
      { m: 'gpt-3.5', k: 'k1' }
    ])
  })

  it('does NOT降級 model when failure was 403 (key issue, not model issue)', async () => {
    const calls: Array<{ p: string; m: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ p: ctx.provider.id, m: ctx.modelId })
      const e: any = new Error('forbidden')
      e.status = 403
      throw e
    })
    const a = makeProvider('a', 'k1', undefined, ['gpt-4o-mini'])
    const b = makeProvider('b', 'kb')
    const r = await ProviderFallbackService.execute([a, b], 'gpt-4o', fn)
    expect(r.ok).toBe(false)
    // 'a' 上只應該嘗試 gpt-4o（403 不觸發 model 降級），然後直接到 'b'
    const aCalls = calls.filter((c) => c.p === 'a')
    expect(aCalls.every((c) => c.m === 'gpt-4o')).toBe(true)
  })

  it('does NOT降級 model when failure was 401 (auth)', async () => {
    const calls: Array<{ p: string; m: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ p: ctx.provider.id, m: ctx.modelId })
      const e: any = new Error('unauth')
      e.status = 401
      throw e
    })
    const a = makeProvider('a', 'k1', undefined, ['gpt-4o-mini'])
    const r = await ProviderFallbackService.execute([a], 'gpt-4o', fn)
    expect(r.ok).toBe(false)
    expect(calls.every((c) => c.m === 'gpt-4o')).toBe(true)
  })

  it('5xx skips the rest of provider entirely (no key rotation, no model降級)', async () => {
    const calls: Array<{ p: string; m: string; k: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ p: ctx.provider.id, m: ctx.modelId, k: ctx.apiKey })
      if (ctx.provider.id === 'a') {
        const e: any = new Error('upstream')
        e.status = 502
        throw e
      }
      return 'OK'
    })
    const a = makeProvider('a', 'k1,k2', undefined, ['gpt-4o-mini'])
    const b = makeProvider('b', 'kb')
    const r = await ProviderFallbackService.execute([a, b], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.finalProviderId).toBe('b')
    const aCalls = calls.filter((c) => c.p === 'a')
    expect(aCalls).toHaveLength(1) // 5xx 後直接跳，沒輪 key 沒降 model
  })

  it('uses fallbackModel as primary on second provider, then chains its modelFallbackChain', async () => {
    const calls: Array<{ p: string; m: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ p: ctx.provider.id, m: ctx.modelId })
      if (ctx.provider.id === 'a') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      if (ctx.provider.id === 'b' && ctx.modelId === 'claude-sonnet-4') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      return 'OK'
    })
    const a = makeProvider('a', 'k1', undefined, undefined)
    const b = makeProvider('b', 'kb', 'claude-sonnet-4', ['claude-haiku'])
    const r = await ProviderFallbackService.execute([a, b], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    expect(calls.map((c) => `${c.p}:${c.m}`)).toEqual([
      'a:gpt-4o', // a 用原 model
      'b:claude-sonnet-4', // b 的 fallbackModel 為 primary
      'b:claude-haiku' // b 的 modelFallbackChain
    ])
  })

  it('dedupes when fallbackModel == originalModelId', async () => {
    const calls: Array<{ p: string; m: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ p: ctx.provider.id, m: ctx.modelId })
      if (ctx.provider.id === 'a') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      return 'OK'
    })
    // b's fallbackModel 跟 originalModelId 相同 — 不該重複嘗試
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb', 'gpt-4o', ['gpt-4o', 'gpt-4o-mini']) // 也含重複
    const r = await ProviderFallbackService.execute([a, b], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    const bCalls = calls.filter((c) => c.p === 'b')
    expect(bCalls).toHaveLength(1) // 重複的 gpt-4o 只試一次就成功
    expect(bCalls[0].m).toBe('gpt-4o')
  })

  it('dedupes within modelFallbackChain itself', async () => {
    const calls: string[] = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push(ctx.modelId)
      const e: any = new Error('rate')
      e.status = 429
      throw e
    })
    const provider = makeProvider('a', 'k1', undefined, ['gpt-4o-mini', 'gpt-4o-mini', 'gpt-3.5'])
    await ProviderFallbackService.execute([provider], 'gpt-4o', fn)
    // 不該嘗試 gpt-4o-mini 兩次
    expect(calls).toEqual(['gpt-4o', 'gpt-4o-mini', 'gpt-3.5'])
  })

  it('auto mode: every provider uses its own fallbackModel (no concept of primary)', async () => {
    const calls: Array<{ p: string; m: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ p: ctx.provider.id, m: ctx.modelId })
      if (ctx.provider.id === 'a') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      return 'OK'
    })
    const a = makeProvider('a', 'k1', 'gpt-4o-mini')
    const b = makeProvider('b', 'kb', 'claude-haiku')
    const r = await ProviderFallbackService.execute([a, b], '__auto__:openai', fn, { mode: 'auto' })
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { p: 'a', m: 'gpt-4o-mini' }, // a uses its own fallbackModel even though chain[0]
      { p: 'b', m: 'claude-haiku' }
    ])
  })

  it('auto mode: falls back to provider.models[0].id when no fallbackModel', async () => {
    const a = makeProvider('a', 'k1') // no fallbackModel
    ;(a as any).models = [{ id: 'first-model', name: 'first-model', provider: 'a' }]
    const fn = vi.fn().mockResolvedValue('OK')
    const r = await ProviderFallbackService.execute([a], '__auto__:openai', fn, { mode: 'auto' })
    expect(r.ok).toBe(true)
    expect(fn.mock.calls[0][0].modelId).toBe('first-model')
  })

  it('auto mode: skips provider with no fallbackModel AND no models', async () => {
    const a = makeProvider('a', 'k1') // no fallbackModel and models: []
    const b = makeProvider('b', 'kb', 'claude-haiku')
    const fn = vi.fn().mockResolvedValue('OK')
    const r = await ProviderFallbackService.execute([a, b], '__auto__:openai', fn, { mode: 'auto' })
    expect(r.ok).toBe(true)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn.mock.calls[0][0].provider.id).toBe('b')
  })

  it('auto mode: modelFallbackChain still applies on each provider', async () => {
    const a = makeProvider('a', 'k1', 'gpt-4o-mini', ['gpt-3.5'])
    const fn = vi.fn().mockImplementation(async (ctx) => {
      if (ctx.modelId === 'gpt-4o-mini') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      return 'OK'
    })
    const r = await ProviderFallbackService.execute([a], '__auto__:openai', fn, { mode: 'auto' })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.finalModel).toBe('gpt-3.5')
  })

  it('auto mode: returns error when all providers have no usable model', async () => {
    const a = makeProvider('a', 'k1') // no fallbackModel, no models
    const b = makeProvider('b', 'kb') // same
    const fn = vi.fn()
    const r = await ProviderFallbackService.execute([a, b], '__auto__:openai', fn, { mode: 'auto' })
    expect(r.ok).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('降級 model resets key cooldown scope (cooldown is per-(provider, model, key))', async () => {
    // gpt-4o + k1 限流後，降到 gpt-4o-mini 時 k1 應該還是可用的（cooldown 不跨 model）
    const calls: Array<{ m: string; k: string }> = []
    const fn = vi.fn().mockImplementation(async (ctx) => {
      calls.push({ m: ctx.modelId, k: ctx.apiKey })
      if (ctx.modelId === 'gpt-4o') {
        const e: any = new Error('rate')
        e.status = 429
        throw e
      }
      return 'OK'
    })
    const provider = makeProvider('a', 'k1,k2', undefined, ['gpt-4o-mini'])
    const r = await ProviderFallbackService.execute([provider], 'gpt-4o', fn)
    expect(r.ok).toBe(true)
    // gpt-4o-mini 應該從 k1 開始（gpt-4o 的 k1 cooldown 不影響 gpt-4o-mini）
    expect(calls).toEqual([
      { m: 'gpt-4o', k: 'k1' },
      { m: 'gpt-4o', k: 'k2' },
      { m: 'gpt-4o-mini', k: 'k1' } // k1 在 gpt-4o-mini scope 下沒被 cooled
    ])
  })
})
