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

vi.mock('../../utils', () => ({
  validateModelId: mocks.validateModelId,
  getFallbackChain: mocks.getFallbackChain,
  getAvailableProviders: mocks.getAvailableProviders,
  isAutoModel: (m: unknown) => typeof m === 'string' && (m === 'auto' || m === 'random'),
  getAutoChain: vi.fn().mockResolvedValue([])
}))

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

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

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

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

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

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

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

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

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

    mocks.validateModelId.mockResolvedValue({ valid: true, provider: a, modelId: 'gpt-4o' })
    mocks.getFallbackChain.mockResolvedValue([a, b])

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
})
