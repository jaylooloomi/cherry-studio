import type { Provider } from '@types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted mocks — reference these inside vi.mock factories.
const mocks = vi.hoisted(() => {
  const create = vi.fn()
  return {
    create,
    OpenAICtor: vi.fn().mockImplementation(() => ({
      chat: { completions: { create } }
    })),
    APIError: class APIError extends Error {
      status: number
      constructor(status: number, message: string) {
        super(message)
        this.status = status
        this.name = 'APIError'
      }
    },
    validateModelId: vi.fn(),
    getFallbackChain: vi.fn(),
    getAvailableProviders: vi.fn()
  }
})

vi.mock('@cherrystudio/openai', () => ({
  default: mocks.OpenAICtor,
  APIError: mocks.APIError
}))

vi.mock('@main/services/ReduxService', () => ({
  reduxService: {
    select: vi.fn().mockResolvedValue([])
  }
}))

vi.mock('../../utils', async () => {
  // Don't import the real module — its transitive electron imports break in test env.
  // We only need the symbols chat-completion.ts uses.
  return {
    validateModelId: mocks.validateModelId,
    getFallbackChain: mocks.getFallbackChain,
    getAvailableProviders: mocks.getAvailableProviders,
    // Auto-mode helpers (the existing tests use normal mode, so isAutoModel always returns false
    // and getAutoChain is never reached — but the symbols must exist for the import to succeed).
    isAutoModel: (m: unknown) => typeof m === 'string' && (m === 'auto' || m === 'random'),
    getAutoChain: vi.fn().mockResolvedValue([])
  }
})

// Import AFTER mocks
import { __resetKeyRotatorState } from '../key-rotator'
import { ProviderFallbackService } from '../provider-fallback'

const makeProvider = (id: string, apiKey: string, fallbackModel?: string): Provider =>
  ({
    id,
    name: id,
    type: 'openai',
    apiKey,
    apiHost: `https://${id}.test`,
    models: [{ id: 'gpt-4o', name: 'gpt-4o', provider: id }],
    enabled: true,
    fallbackModel
  }) as Provider

beforeEach(() => {
  __resetKeyRotatorState()
  ProviderFallbackService.__resetState()
  mocks.create.mockReset()
  mocks.OpenAICtor.mockClear()
  mocks.validateModelId.mockReset()
  mocks.getFallbackChain.mockReset()
  mocks.getAvailableProviders.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('chat-completion fallback integration (non-streaming)', () => {
  it('first provider 429 → second provider serves request', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')

    mocks.validateModelId.mockResolvedValue({
      valid: true,
      provider: a,
      modelId: 'gpt-4o'
    })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    // First call (provider a) throws 429; second call (provider b) succeeds.
    mocks.create
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rate limit')
      })
      .mockResolvedValueOnce({
        id: 'cmpl-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        created: 1,
        model: 'gpt-4o'
      })

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('b')
    expect(mocks.create).toHaveBeenCalledTimes(2)
    expect(mocks.OpenAICtor).toHaveBeenCalledTimes(2)
    // Second OpenAI ctor must be called with provider b's apiHost + key
    const ctorCalls = mocks.OpenAICtor.mock.calls
    expect(ctorCalls[0][0]).toMatchObject({ baseURL: 'https://a.test', apiKey: 'k1' })
    expect(ctorCalls[1][0]).toMatchObject({ baseURL: 'https://b.test', apiKey: 'kb' })
  })

  it('all providers 429 → throws last error', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.create.mockImplementation(async () => {
      throw new mocks.APIError(429, 'rate limit on every provider')
    })

    const { chatCompletionService } = await import('../chat-completion')
    await expect(
      chatCompletionService.processCompletion({
        model: 'a:gpt-4o',
        messages: [{ role: 'user', content: 'hi' }]
      } as any)
    ).rejects.toThrow(/rate limit/)

    expect(mocks.create).toHaveBeenCalledTimes(2) // a then b
  })

  it('uses fallbackModel when falling back', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb', 'claude-sonnet-4-5')

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.create
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(403, 'forbidden')
      })
      .mockResolvedValueOnce({ id: 'x', model: 'claude-sonnet-4-5' } as any)

    const { chatCompletionService } = await import('../chat-completion')
    await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    // Inspect what model was actually requested in each call
    const callA = mocks.create.mock.calls[0][0]
    const callB = mocks.create.mock.calls[1][0]
    expect(callA.model).toBe('gpt-4o')
    expect(callB.model).toBe('claude-sonnet-4-5')
  })

  it('400 from first provider → does not fallback, throws immediately', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.create.mockImplementation(async () => {
      throw new mocks.APIError(400, 'bad request')
    })

    const { chatCompletionService } = await import('../chat-completion')
    await expect(
      chatCompletionService.processCompletion({
        model: 'a:gpt-4o',
        messages: [{ role: 'user', content: 'hi' }]
      } as any)
    ).rejects.toThrow(/bad request/)

    expect(mocks.create).toHaveBeenCalledTimes(1)
  })

  it('rotates keys within same provider before falling back', async () => {
    const a = makeProvider('a', 'k1,k2,k3')
    const b = makeProvider('b', 'kb')

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.create
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rl')
      })
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rl')
      })
      .mockResolvedValueOnce({ id: 'x' } as any)

    const { chatCompletionService } = await import('../chat-completion')
    await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    const ctorCalls = mocks.OpenAICtor.mock.calls
    expect(ctorCalls[0][0]).toMatchObject({ apiKey: 'k1' })
    expect(ctorCalls[1][0]).toMatchObject({ apiKey: 'k2' })
    expect(ctorCalls[2][0]).toMatchObject({ apiKey: 'k3' })
    expect(mocks.OpenAICtor).toHaveBeenCalledTimes(3)
    // All calls go to provider 'a' — never reached b
    for (const call of ctorCalls) {
      expect(call[0].baseURL).toBe('https://a.test')
    }
  })
})

describe('chat-completion Layer 2 model降級 (non-streaming)', () => {
  const makeProviderWithChain = (
    id: string,
    apiKey: string,
    modelFallbackChain?: string[],
    fallbackModel?: string
  ): Provider =>
    ({
      id,
      name: id,
      type: 'openai',
      apiKey,
      apiHost: `https://${id}.test`,
      models: [{ id: 'gpt-4o', name: 'gpt-4o', provider: id }],
      enabled: true,
      fallbackModel,
      modelFallbackChain
    }) as Provider

  it('降級 model on 429 within same provider before switching providers', async () => {
    const a = makeProviderWithChain('a', 'k1', ['gpt-4o-mini', 'gpt-3.5'])
    const b = makeProviderWithChain('b', 'kb')

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    // gpt-4o gets 429, gpt-4o-mini succeeds — never reach b.
    mocks.create.mockImplementation(async (req: any) => {
      if (req.model === 'gpt-4o') {
        throw new mocks.APIError(429, 'rate limit')
      }
      return { id: 'cmpl', model: req.model } as any
    })

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('a')
    expect(result.modelId).toBe('gpt-4o-mini') // finalModel reflects降級
    // Two upstream calls: gpt-4o (failed), gpt-4o-mini (succeeded)
    expect(mocks.create).toHaveBeenCalledTimes(2)
    expect(mocks.create.mock.calls[0][0].model).toBe('gpt-4o')
    expect(mocks.create.mock.calls[1][0].model).toBe('gpt-4o-mini')
  })

  it('rotates ALL keys on requested model BEFORE降級', async () => {
    const a = makeProviderWithChain('a', 'k1,k2', ['gpt-4o-mini'])

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a])

    // gpt-4o always 429 (both keys), gpt-4o-mini succeeds.
    mocks.create.mockImplementation(async (req: any) => {
      if (req.model === 'gpt-4o') throw new mocks.APIError(429, 'rl')
      return { id: 'cmpl', model: req.model } as any
    })

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.modelId).toBe('gpt-4o-mini')
    // 3 calls: gpt-4o+k1, gpt-4o+k2 (both 429), gpt-4o-mini+k1 (success)
    expect(mocks.create).toHaveBeenCalledTimes(3)
    const calls = mocks.create.mock.calls.map((c: any[]) => c[0].model)
    expect(calls).toEqual(['gpt-4o', 'gpt-4o', 'gpt-4o-mini'])
  })

  it('does NOT降級 model on 403 (key issue), goes to next provider', async () => {
    const a = makeProviderWithChain('a', 'k1', ['gpt-4o-mini'])
    const b = makeProviderWithChain('b', 'kb')

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.create.mockImplementation(async (req: any) => {
      if (req.model === 'gpt-4o' && req.model && mocks.OpenAICtor.mock.calls.slice(-1)[0][0].apiKey === 'k1') {
        throw new mocks.APIError(403, 'forbidden')
      }
      return { id: 'cmpl', model: req.model } as any
    })

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    // 'a' got 403 → don't降級, jump to 'b'. So no gpt-4o-mini call.
    expect(result.provider.id).toBe('b')
    const calls = mocks.create.mock.calls.map((c: any[]) => c[0].model)
    expect(calls).not.toContain('gpt-4o-mini')
  })

  it('5xx skips entire provider (no key rotation, no model降級)', async () => {
    const a = makeProviderWithChain('a', 'k1,k2', ['gpt-4o-mini'])
    const b = makeProviderWithChain('b', 'kb')

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.create.mockImplementation(async (req: any) => {
      const lastCtor = mocks.OpenAICtor.mock.calls.slice(-1)[0][0]
      if (lastCtor.baseURL === 'https://a.test') {
        throw new mocks.APIError(502, 'upstream gone')
      }
      return { id: 'cmpl', model: req.model } as any
    })

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('b')
    // Provider 'a' should be hit only once (5xx → skip rest of provider)
    const aCalls = mocks.OpenAICtor.mock.calls.filter((c: any[]) => c[0].baseURL === 'https://a.test')
    expect(aCalls).toHaveLength(1)
  })
})
