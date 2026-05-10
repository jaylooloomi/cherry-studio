import type { Provider } from '@types'
import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted mocks. Mock at the boundary of dependencies that have transitive
// electron imports. Inside the route handler we'll spy on messagesService.
const mocks = vi.hoisted(() => {
  const messagesCreate = vi.fn()
  const messagesStream = vi.fn()
  const getSdkClient = vi.fn().mockImplementation((provider: Provider) => ({
    messages: { create: messagesCreate, stream: messagesStream },
    __pid: provider.id
  }))
  return {
    messagesCreate,
    messagesStream,
    getSdkClient,
    getProviderById: vi.fn(),
    getAvailableProviders: vi.fn().mockResolvedValue([])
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
  getProviderById: mocks.getProviderById,
  getAvailableProviders: mocks.getAvailableProviders,
  validateModelId: vi.fn(),
  isAutoModel: (m: unknown) => typeof m === 'string' && (m === 'auto' || m === 'random')
}))

// Imports AFTER mocks
import { messagesService } from '../../services/messages'
import { handleGenericMessages } from '../messages'

const makeProvider = (id: string, type: 'anthropic' = 'anthropic'): Provider =>
  ({
    id,
    name: id,
    type,
    apiKey: 'k',
    apiHost: `https://${id}.test`,
    models: [{ id: 'claude-3-5', name: 'claude-3-5', provider: id }],
    enabled: true
  }) as Provider

function makeReq(body: unknown): Request {
  return { body, headers: {} } as unknown as Request
}

function makeRes(): {
  res: Response
  jsonMock: ReturnType<typeof vi.fn>
  statusMock: ReturnType<typeof vi.fn>
} {
  const jsonMock = vi.fn()
  const statusMock = vi.fn().mockImplementation(() => ({ json: jsonMock }))
  const res = { status: statusMock, json: jsonMock } as unknown as Response
  return { res, jsonMock, statusMock }
}

beforeEach(() => {
  vi.restoreAllMocks()
  mocks.messagesCreate.mockReset()
  mocks.getSdkClient.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('handleGenericMessages — POST /v1/messages route handler', () => {
  it('non-streaming normal mode resolves chain exactly ONCE (no double-call)', async () => {
    const a = makeProvider('a')
    const b = makeProvider('b')
    const resolveSpy = vi.spyOn(messagesService, 'resolveAnthropicChain').mockResolvedValue({
      chain: [a, b],
      stickyKey: 'claude-3-5',
      mode: 'normal'
    })
    const fallbackSpy = vi.spyOn(messagesService, 'processMessageWithFallback').mockResolvedValue({
      ok: true,
      value: { id: 'msg', model: 'claude-3-5' } as any,
      attempts: [],
      finalProviderId: 'a',
      finalModel: 'claude-3-5',
      finalKey: 'k'
    })

    const req = makeReq({
      model: 'a:claude-3-5',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }]
    })
    const { res, jsonMock } = makeRes()

    await handleGenericMessages(req, res)

    expect(resolveSpy).toHaveBeenCalledTimes(1) // ← THE regression guard
    expect(fallbackSpy).toHaveBeenCalledTimes(1)
    expect(fallbackSpy).toHaveBeenCalledWith(
      expect.objectContaining({ chain: [a, b], stickyKey: 'claude-3-5', mode: 'normal' })
    )
    expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg' }))
  })

  it('auto mode also resolves chain exactly ONCE', async () => {
    const a = makeProvider('a')
    const b = makeProvider('b')
    const resolveSpy = vi.spyOn(messagesService, 'resolveAnthropicChain').mockResolvedValue({
      chain: [a, b],
      stickyKey: '__auto__:anthropic',
      mode: 'auto'
    })
    const fallbackSpy = vi.spyOn(messagesService, 'processMessageWithFallback').mockResolvedValue({
      ok: true,
      value: { id: 'msg', model: 'claude-3-5' } as any,
      attempts: [],
      finalProviderId: 'a',
      finalModel: 'claude-3-5',
      finalKey: 'k'
    })

    const req = makeReq({
      model: 'auto',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }]
    })
    const { res } = makeRes()

    await handleGenericMessages(req, res)

    expect(resolveSpy).toHaveBeenCalledTimes(1)
    expect(fallbackSpy).toHaveBeenCalledTimes(1)
    expect(fallbackSpy).toHaveBeenCalledWith(expect.objectContaining({ mode: 'auto' }))
  })

  it('streaming + auto returns 400 without calling resolve', async () => {
    const resolveSpy = vi.spyOn(messagesService, 'resolveAnthropicChain')
    const fallbackSpy = vi.spyOn(messagesService, 'processMessageWithFallback')

    const req = makeReq({
      model: 'random',
      stream: true,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }]
    })
    const { res, statusMock, jsonMock } = makeRes()

    await handleGenericMessages(req, res)

    expect(statusMock).toHaveBeenCalledWith(400)
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', error: expect.objectContaining({ type: 'invalid_request_error' }) })
    )
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(fallbackSpy).not.toHaveBeenCalled()
  })

  it('empty body returns 400 without calling resolve', async () => {
    const resolveSpy = vi.spyOn(messagesService, 'resolveAnthropicChain')

    const req = makeReq(undefined)
    const { res, statusMock } = makeRes()

    await handleGenericMessages(req, res)

    expect(statusMock).toHaveBeenCalledWith(400)
    expect(resolveSpy).not.toHaveBeenCalled()
  })

  it('chain resolution failure (MessagesModelError) maps to 400 + does NOT call fallback', async () => {
    const { MessagesModelError } = await import('../../services/messages')
    vi.spyOn(messagesService, 'resolveAnthropicChain').mockRejectedValue(
      new MessagesModelError({ type: 'provider_not_found', message: 'No anthropic providers', code: 'x' })
    )
    const fallbackSpy = vi.spyOn(messagesService, 'processMessageWithFallback')

    const req = makeReq({
      model: 'auto',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }]
    })
    const { res, statusMock, jsonMock } = makeRes()

    await handleGenericMessages(req, res)

    expect(statusMock).toHaveBeenCalledWith(400)
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        error: expect.objectContaining({ message: 'No anthropic providers' })
      })
    )
    expect(fallbackSpy).not.toHaveBeenCalled()
  })
})
