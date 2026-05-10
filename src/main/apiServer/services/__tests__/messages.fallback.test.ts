import type { Provider } from '@types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted mocks
const mocks = vi.hoisted(() => {
  const messagesCreate = vi.fn()
  // The Anthropic SDK exposes both `messages.create` (non-stream) and
  // `messages.stream` (stream API). For the fallback path we only need create();
  // the streaming API is mocked separately when needed.
  const messagesStream = vi.fn()
  const getSdkClient = vi.fn().mockImplementation((provider: Provider) => ({
    messages: { create: messagesCreate, stream: messagesStream },
    __pid: provider.id,
    __key: provider.apiKey
  }))

  class APIError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
      this.name = 'APIError'
    }
  }

  return {
    messagesCreate,
    messagesStream,
    getSdkClient,
    APIError,
    validateModelId: vi.fn(),
    getProviderById: vi.fn(),
    getFallbackChain: vi.fn()
  }
})

vi.mock('@shared/anthropic', () => ({
  getSdkClient: mocks.getSdkClient,
  buildClaudeCodeSystemMessage: vi.fn((s: string | undefined) => s ?? '')
}))

vi.mock('@main/services/AnthropicService', () => ({
  default: {
    getValidAccessToken: vi.fn().mockResolvedValue('oauth-token')
  }
}))

vi.mock('@main/services/ReduxService', () => ({
  reduxService: { select: vi.fn().mockResolvedValue([]) }
}))

vi.mock('../../utils', () => ({
  validateModelId: mocks.validateModelId,
  getProviderById: mocks.getProviderById,
  getFallbackChain: mocks.getFallbackChain,
  getAvailableProviders: vi.fn(),
  isAutoModel: (m: unknown) => typeof m === 'string' && (m === 'auto' || m === 'random'),
  getAutoChain: vi.fn().mockResolvedValue([])
}))

// Imports AFTER mocks
import { __resetKeyRotatorState } from '../key-rotator'
import { ProviderFallbackService } from '../provider-fallback'

const makeProvider = (id: string, apiKey: string, fallbackModel?: string, modelFallbackChain?: string[]): Provider =>
  ({
    id,
    name: id,
    type: 'anthropic',
    apiKey,
    apiHost: `https://${id}.test`,
    models: [{ id: 'claude-3-5', name: 'claude-3-5', provider: id }],
    enabled: true,
    fallbackModel,
    modelFallbackChain
  }) as Provider

beforeEach(() => {
  __resetKeyRotatorState()
  ProviderFallbackService.__resetState()
  mocks.messagesCreate.mockReset()
  mocks.messagesStream.mockReset()
  mocks.getSdkClient.mockClear()
  mocks.validateModelId.mockReset()
  mocks.getProviderById.mockReset()
  mocks.getFallbackChain.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('messagesService.processMessageWithFallback (non-streaming)', () => {
  it('first provider 429 → second succeeds', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')

    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.messagesCreate
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(429, 'rate limit')
      })
      .mockResolvedValueOnce({ id: 'msg_b', model: 'claude-3-5' })

    const { messagesService } = await import('../messages')
    const result = await messagesService.processMessageWithFallback({
      chain: [a, b],
      stickyKey: 'claude-3-5',
      mode: 'normal',
      request: {
        model: 'claude-3-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }]
      } as any,
      extraHeaders: {}
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.finalProviderId).toBe('b')
      expect(result.value).toMatchObject({ id: 'msg_b' })
    }
    expect(mocks.messagesCreate).toHaveBeenCalledTimes(2)
  })

  it('uses fallbackModel when falling back', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb', 'claude-haiku-fast')

    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.messagesCreate
      .mockImplementationOnce(async () => {
        throw new mocks.APIError(403, 'forbidden')
      })
      .mockResolvedValueOnce({ id: 'msg_b' })

    const { messagesService } = await import('../messages')
    await messagesService.processMessageWithFallback({
      chain: [a, b],
      stickyKey: 'claude-3-5',
      mode: 'normal',
      request: {
        model: 'claude-3-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }]
      } as any,
      extraHeaders: {}
    })

    const callA = mocks.messagesCreate.mock.calls[0][0]
    const callB = mocks.messagesCreate.mock.calls[1][0]
    expect(callA.model).toBe('claude-3-5')
    expect(callB.model).toBe('claude-haiku-fast')
  })

  it('Layer 2 model降級 on 429 within same Anthropic provider', async () => {
    const a = makeProvider('a', 'k1', undefined, ['claude-haiku'])
    const b = makeProvider('b', 'kb')

    mocks.getFallbackChain.mockResolvedValue([a, b])

    // claude-3-5 → 429, claude-haiku → success on same provider 'a'
    mocks.messagesCreate.mockImplementation(async (req: any) => {
      if (req.model === 'claude-3-5') {
        throw new mocks.APIError(429, 'rate limit')
      }
      return { id: 'msg_haiku', model: req.model }
    })

    const { messagesService } = await import('../messages')
    const result = await messagesService.processMessageWithFallback({
      chain: [a, b],
      stickyKey: 'claude-3-5',
      mode: 'normal',
      request: {
        model: 'claude-3-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }]
      } as any,
      extraHeaders: {}
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.finalProviderId).toBe('a') // 留在同 provider
      expect(result.finalModel).toBe('claude-haiku') // 降到 chain 上的 model
    }
    // 兩次 upstream 呼叫：claude-3-5（429）→ claude-haiku（success），都在 'a'
    expect(mocks.messagesCreate).toHaveBeenCalledTimes(2)
    expect(mocks.messagesCreate.mock.calls[0][0].model).toBe('claude-3-5')
    expect(mocks.messagesCreate.mock.calls[1][0].model).toBe('claude-haiku')
  })

  it("auto mode: walks chain using each provider's own fallbackModel", async () => {
    const a = makeProvider('a', 'k1', 'claude-haiku-a')
    const b = makeProvider('b', 'kb', 'claude-haiku-b')

    mocks.messagesCreate.mockImplementation(async (req: any) => {
      // 'a' rate limits, 'b' succeeds
      const lastClient = mocks.getSdkClient.mock.results.slice(-1)[0]?.value
      if (lastClient?.__pid === 'a') {
        throw new mocks.APIError(429, 'rate limit')
      }
      return { id: 'msg_b', model: req.model }
    })

    const { messagesService } = await import('../messages')
    const result = await messagesService.processMessageWithFallback({
      chain: [a, b],
      stickyKey: '__auto__:anthropic',
      mode: 'auto',
      request: {
        model: 'auto',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }]
      } as any,
      extraHeaders: {}
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.finalProviderId).toBe('b')
      expect(result.finalModel).toBe('claude-haiku-b') // b 的 fallbackModel
    }
    expect(mocks.messagesCreate.mock.calls[0][0].model).toBe('claude-haiku-a')
    expect(mocks.messagesCreate.mock.calls[1][0].model).toBe('claude-haiku-b')
  })

  it('400 → does not fallback', async () => {
    const a = makeProvider('a', 'k1')
    const b = makeProvider('b', 'kb')

    mocks.getFallbackChain.mockResolvedValue([a, b])

    mocks.messagesCreate.mockImplementation(async () => {
      throw new mocks.APIError(400, 'bad request')
    })

    const { messagesService } = await import('../messages')
    await expect(
      messagesService.processMessageWithFallback({
        chain: [a, b],
        stickyKey: 'claude-3-5',
        mode: 'normal',
        request: {
          model: 'claude-3-5',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }]
        } as any,
        extraHeaders: {}
      })
    ).rejects.toThrow(/bad request/)

    expect(mocks.messagesCreate).toHaveBeenCalledTimes(1)
  })
})

describe('messages routing — fallback flag', () => {
  it('processMessage (existing single-provider API) is unchanged for explicit provider routes', async () => {
    // The /:provider/v1/messages route uses messagesService.processMessage which does
    // NOT trigger fallback. We verify by calling processMessage directly and asserting
    // no fallback chain is queried.
    const a = makeProvider('a', 'k1')
    mocks.messagesCreate.mockResolvedValue({ id: 'one' })

    const { messagesService } = await import('../messages')
    const { client, anthropicRequest } = await messagesService.processMessage({
      provider: a,
      request: {
        model: 'claude-3-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }]
      } as any
    })

    // Single client, no chain consulted
    expect(mocks.getFallbackChain).not.toHaveBeenCalled()
    // The route would call client.messages.create(anthropicRequest); we verify that path
    await client.messages.create(anthropicRequest)
    expect(mocks.messagesCreate).toHaveBeenCalledTimes(1)
  })
})
