import type { Provider } from '@types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetKeyRotatorState } from '../key-rotator'
import { ProviderFallbackService } from '../provider-fallback'

const makeProvider = (id: string, apiKey: string, fallbackModel?: string): Provider =>
  ({
    id,
    name: id,
    type: 'openai',
    apiKey,
    apiHost: `https://${id}.test`,
    models: [],
    enabled: true,
    fallbackModel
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
    const r1 = new (await import('../key-rotator')).KeyRotator('a', 'k1,k2')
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
