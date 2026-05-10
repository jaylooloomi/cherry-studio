import type { Provider } from '@types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted mocks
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
  reduxService: { select: vi.fn().mockResolvedValue([]) }
}))

vi.mock('../../utils', () => {
  // Faithful in-test re-impl of the pure helpers — see chat-completion.fallback.test.ts
  // for the rationale. Tests only need to set `getAvailableProviders`.
  const OPENAI_COMPATIBLE_TYPES = ['openai', 'ollama', 'new-api']
  const ANTHROPIC_COMPATIBLE_TYPES = ['anthropic']
  const isAutoModel = (m: unknown) =>
    typeof m === 'string' && (m.trim().toLowerCase() === 'auto' || m.trim().toLowerCase() === 'random')
  const isOpenAICompatibleType = (t: string) => OPENAI_COMPATIBLE_TYPES.includes(t)
  const isAnthropicCompatibleType = (t: string) => ANTHROPIC_COMPATIBLE_TYPES.includes(t)
  const validateModelIdAgainst = (model: string, providers: any[]) => {
    if (!model || typeof model !== 'string')
      return { valid: false, error: { type: 'invalid_format', message: 'x', code: 'x' } }
    if (!model.includes(':')) return { valid: false, error: { type: 'invalid_format', message: 'x', code: 'x' } }
    const [pid, ...rest] = model.split(':')
    const mid = rest.join(':')
    if (!pid || !mid) return { valid: false, error: { type: 'invalid_format', message: 'x', code: 'x' } }
    const provider = providers.find((p: any) => p.id === pid)
    if (!provider) return { valid: false, error: { type: 'provider_not_found', message: 'x', code: 'x' } }
    if (!provider.models?.some((m: any) => m.id === mid))
      return { valid: false, error: { type: 'model_not_available', message: 'x', code: 'x' } }
    return { valid: true, provider, modelId: mid }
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
    validateModelId: mocks.validateModelId,
    getFallbackChain: mocks.getFallbackChain,
    getAutoChain: vi.fn().mockResolvedValue([])
  }
})

// Imports AFTER mocks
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

/** Build an async iterable from an array of chunks. */
function makeStream<T>(chunks: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c
    }
  }
}

/** Build an async iterable that yields N chunks then throws. */
function makeStreamThenThrow<T>(chunks: T[], err: Error): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c
      throw err
    }
  }
}

beforeEach(() => {
  __resetKeyRotatorState()
  ProviderFallbackService.__resetState()
  mocks.create.mockReset()
  mocks.OpenAICtor.mockClear()
  mocks.validateModelId.mockReset()
  mocks.getFallbackChain.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('streaming fallback', () => {
  it('first provider throws 429 BEFORE first chunk → falls back to second', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    // Provider a's create() rejects 429.
    // Provider b's create() returns a stream with two chunks.
    mocks.create
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rate limit')
      })
      .mockImplementationOnce(async () => makeStream([{ id: 'c1' }, { id: 'c2' }]))

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processStreamingCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    const collected: any[] = []
    for await (const chunk of result.stream) collected.push(chunk)

    expect(collected).toEqual([{ id: 'c1' }, { id: 'c2' }])
    expect(result.provider.id).toBe('b')
    expect(mocks.create).toHaveBeenCalledTimes(2)
  })

  it('first provider stream rejects on first iterator.next() → falls back', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    // Provider a's create() returns an iterator whose .next() rejects.
    const failingStream: AsyncIterable<any> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(new mocks.APIError(429, 'rate limit on stream')),
          return: () => Promise.resolve({ value: undefined, done: true as const }),
          throw: (e: unknown) => Promise.reject(e)
        } as AsyncIterator<any>
      }
    }

    mocks.create
      .mockImplementationOnce(async () => failingStream)
      .mockImplementationOnce(async () => makeStream([{ id: 'cb1' }]))

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processStreamingCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    const collected: any[] = []
    for await (const chunk of result.stream) collected.push(chunk)

    expect(collected).toEqual([{ id: 'cb1' }])
    expect(result.provider.id).toBe('b')
    expect(mocks.create).toHaveBeenCalledTimes(2)
  })

  it('first provider sends some chunks then errors → no fallback, error propagates inside stream', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    const partialStream = makeStreamThenThrow([{ id: 'partial' }], new mocks.APIError(429, 'mid-stream'))

    mocks.create.mockImplementationOnce(async () => partialStream)

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processStreamingCompletion({
      model: 'a:gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('a')

    const collected: any[] = []
    let caught: Error | null = null
    try {
      for await (const chunk of result.stream) collected.push(chunk)
    } catch (e) {
      caught = e as Error
    }

    expect(collected).toEqual([{ id: 'partial' }])
    expect(caught).not.toBeNull()
    expect(caught?.message).toMatch(/mid-stream/)
    // Must not have attempted provider b (would be call #2 to create())
    expect(mocks.create).toHaveBeenCalledTimes(1)
  })

  it('all providers fail before first chunk → throws last error', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    mocks.create.mockImplementation(async () => {
      throw new mocks.APIError(429, 'rate limit everywhere')
    })

    const { chatCompletionService } = await import('../chat-completion')
    await expect(
      chatCompletionService.processStreamingCompletion({
        model: 'a:gpt-4o',
        messages: [{ role: 'user', content: 'hi' }]
      } as any)
    ).rejects.toThrow(/rate limit/)

    expect(mocks.create).toHaveBeenCalledTimes(2)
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
      chatCompletionService.processStreamingCompletion({
        model: 'a:gpt-4o',
        messages: [{ role: 'user', content: 'hi' }]
      } as any)
    ).rejects.toThrow(/bad request/)

    expect(mocks.create).toHaveBeenCalledTimes(1)
  })

  it('auto mode: streams from chain[0] using its own fallbackModel', async () => {
    const a = makeProvider('a', 'k1', 'a-default')
    const b = makeProvider('b', 'kb', 'b-default')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    // chain[0] (a) succeeds with stream — auto mode should pick it directly.
    mocks.create.mockImplementationOnce(async () => makeStream([{ id: 'auto-1' }, { id: 'auto-2' }]))

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processStreamingCompletion({
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('a')
    expect(result.modelId).toBe('a-default')
    const collected: any[] = []
    for await (const chunk of result.stream) collected.push(chunk)
    expect(collected).toEqual([{ id: 'auto-1' }, { id: 'auto-2' }])
    expect(mocks.create).toHaveBeenCalledTimes(1)
    // Verify the upstream call used chain[0]'s fallbackModel, not "auto" literal
    expect(mocks.create.mock.calls[0][0].model).toBe('a-default')
  })

  it('auto mode: 429 on chain[0] before first chunk → falls back to chain[1] with its own fallbackModel', async () => {
    const a = makeProvider('a', 'k1', 'a-default')
    const b = makeProvider('b', 'kb', 'b-default')
    mocks.getAvailableProviders.mockResolvedValue([a, b])

    mocks.create
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rate limit on a')
      })
      .mockImplementationOnce(async () => makeStream([{ id: 'b-chunk' }]))

    const { chatCompletionService } = await import('../chat-completion')
    const result = await chatCompletionService.processStreamingCompletion({
      model: 'random',
      messages: [{ role: 'user', content: 'hi' }]
    } as any)

    expect(result.provider.id).toBe('b')
    expect(result.modelId).toBe('b-default')
    const collected: any[] = []
    for await (const chunk of result.stream) collected.push(chunk)
    expect(collected).toEqual([{ id: 'b-chunk' }])
    // Both calls should have used the respective provider's fallbackModel
    expect(mocks.create.mock.calls[0][0].model).toBe('a-default')
    expect(mocks.create.mock.calls[1][0].model).toBe('b-default')
  })
})
