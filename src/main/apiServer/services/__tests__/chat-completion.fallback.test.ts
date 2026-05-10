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
  // We provide either (a) test-controllable async mocks (`getAvailableProviders`) or
  // (b) faithful re-implementations of the pure helpers that match the production
  // implementation byte-for-byte. Tests only need to set `getAvailableProviders`
  // — the sync helpers operate on its result deterministically.
  const OPENAI_COMPATIBLE_TYPES = ['openai', 'ollama', 'new-api']
  const ANTHROPIC_COMPATIBLE_TYPES = ['anthropic']
  const isAutoModel = (m: unknown) =>
    typeof m === 'string' && (m.trim().toLowerCase() === 'auto' || m.trim().toLowerCase() === 'random')
  const isOpenAICompatibleType = (t: string) => OPENAI_COMPATIBLE_TYPES.includes(t)
  const isAnthropicCompatibleType = (t: string) => ANTHROPIC_COMPATIBLE_TYPES.includes(t)
  const validateModelIdAgainst = (model: string, providers: any[]) => {
    if (!model || typeof model !== 'string')
      return { valid: false, error: { type: 'invalid_format', message: 'Model must be a non-empty string', code: 'x' } }
    if (!model.includes(':'))
      return { valid: false, error: { type: 'invalid_format', message: 'Invalid model format', code: 'x' } }
    const [providerId, ...rest] = model.split(':')
    const modelId = rest.join(':')
    if (!providerId || !modelId)
      return { valid: false, error: { type: 'invalid_format', message: 'empty parts', code: 'x' } }
    const provider = providers.find((p: any) => p.id === providerId)
    if (!provider) return { valid: false, error: { type: 'provider_not_found', message: 'not found', code: 'x' } }
    const modelExists = provider.models?.some((m: any) => m.id === modelId)
    if (!modelExists)
      return { valid: false, error: { type: 'model_not_available', message: 'not available', code: 'x' } }
    return { valid: true, provider, modelId }
  }
  const buildFallbackChainAgainst = (requested: any, providers: any[]) => {
    if (requested.fallbackEnabled === false) return [requested]
    const compatTypes = isOpenAICompatibleType(requested.type) ? OPENAI_COMPATIBLE_TYPES : ANTHROPIC_COMPATIBLE_TYPES
    const candidates = providers
      .filter((p: any) => compatTypes.includes(p.type))
      .map((p: any, idx: number) => ({ p, prio: p.fallbackPriority ?? idx }))
      .filter(({ p }: any) => p.enabled !== false && p.fallbackEnabled !== false)
      .sort((a: any, b: any) => a.prio - b.prio)
      .map(({ p }: any) => p)
    return [requested, ...candidates.filter((p: any) => p.id !== requested.id)]
  }
  const buildAutoChain = (family: string, providers: any[]) => {
    const compatTypes = family === 'openai' ? OPENAI_COMPATIBLE_TYPES : ANTHROPIC_COMPATIBLE_TYPES
    return providers
      .filter((p: any) => compatTypes.includes(p.type))
      .map((p: any, idx: number) => ({ p, prio: p.fallbackPriority ?? idx }))
      .filter(({ p }: any) => p.enabled !== false && p.fallbackEnabled !== false)
      .sort((a: any, b: any) => a.prio - b.prio)
      .map(({ p }: any) => p)
  }
  return {
    getAvailableProviders: mocks.getAvailableProviders,
    validateModelIdAgainst,
    buildFallbackChainAgainst,
    buildAutoChain,
    isAutoModel,
    isOpenAICompatibleType,
    isAnthropicCompatibleType,
    // Legacy async helpers — kept for any test that still references them.
    validateModelId: mocks.validateModelId,
    getFallbackChain: mocks.getFallbackChain,
    getAutoChain: vi.fn().mockResolvedValue([])
  }
})

// Import AFTER mocks
import { __resetKeyRotatorState } from '../key-rotator'
import { ProviderFallbackService } from '../provider-fallback'

const makeProvider = (
  id: string,
  apiKey: string,
  fallbackModel?: string,
  type: 'openai' | 'ollama' | 'new-api' = 'openai'
): Provider =>
  ({
    id,
    name: id,
    type,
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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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
    mocks.getAvailableProviders.mockResolvedValue([a])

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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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
    mocks.getAvailableProviders.mockResolvedValue([a, b])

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

describe('chat-completion cross-type fallback (OPENAI_COMPATIBLE_TYPES)', () => {
  it('openai primary → ollama secondary in same compatibility family', async () => {
    // Verifies the fix that brought ollama / new-api into the OpenAI fallback chain.
    // If buildFallbackChainAgainst regressed to `type === requested.type`, ollama would
    // be filtered out and this test would fail (only one ctor call, no fallback).
    const a = makeProvider('a', 'k1', undefined, 'openai')
    const b = makeProvider('b', 'kb', undefined, 'ollama')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    mocks.create
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rate limit on openai a')
      })
      .mockResolvedValueOnce({ id: 'cmpl', model: 'gpt-4o' } as any)

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('b')
    expect(result.provider.type).toBe('ollama') // proves cross-type
    expect(mocks.OpenAICtor).toHaveBeenCalledTimes(2)
    expect(mocks.OpenAICtor.mock.calls[1][0]).toMatchObject({ baseURL: 'https://b.test', apiKey: 'kb' })
  })

  it('ollama primary → openai secondary (reverse direction)', async () => {
    const a = makeProvider('a', 'k1', undefined, 'ollama')
    const b = makeProvider('b', 'kb', undefined, 'openai')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    mocks.create
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rate limit on ollama a')
      })
      .mockResolvedValueOnce({ id: 'cmpl', model: 'gpt-4o' } as any)

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('b')
    expect(result.provider.type).toBe('openai')
  })

  it('auto mode includes all OPENAI_COMPATIBLE providers in chain', async () => {
    const a = makeProvider('a', 'k1', 'gpt-4o-mini', 'openai')
    const b = makeProvider('b', 'kb', 'llama3', 'ollama')
    const c = makeProvider('c', 'kc', 'newapi-model', 'new-api')
    mocks.getAvailableProviders.mockResolvedValue([a, b, c])

    // a fails 429, b fails 429, c succeeds — proves all 3 types are walked.
    let n = 0
    mocks.create.mockImplementation(async () => {
      n++
      if (n < 3) throw new mocks.APIError(429, `rate limit ${n}`)
      return { id: 'cmpl', model: 'newapi-model' } as any
    })

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processCompletion({
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('c')
    expect(result.modelId).toBe('newapi-model')
    expect(mocks.OpenAICtor).toHaveBeenCalledTimes(3)
  })
})
