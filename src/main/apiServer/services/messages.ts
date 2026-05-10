import type Anthropic from '@anthropic-ai/sdk'
import type { Message, MessageCreateParams, MessageStreamEvent } from '@anthropic-ai/sdk/resources'
import { loggerService } from '@logger'
import anthropicService from '@main/services/AnthropicService'
import { buildClaudeCodeSystemMessage, getSdkClient } from '@shared/anthropic'
import type { Provider } from '@types'
import type { Response } from 'express'

import type { ModelValidationError } from '../utils'
import {
  buildAutoChain,
  buildFallbackChainAgainst,
  getAvailableProviders,
  isAnthropicCompatibleType,
  isAutoModel,
  validateModelIdAgainst
} from '../utils'
import type { ExecuteMode, FallbackResult } from './provider-fallback'
import { ProviderFallbackService } from './provider-fallback'

const logger = loggerService.withContext('MessagesService')

/**
 * Thrown by `resolveAnthropicChain` when validation fails or the chain can't be built.
 * Carries a structured `ModelValidationError` payload so the route can map it cleanly to
 * a 400 Anthropic-shaped error response.
 */
export class MessagesModelError extends Error {
  constructor(public readonly error: ModelValidationError) {
    super(`Anthropic message validation failed: ${error.message}`)
    this.name = 'MessagesModelError'
  }
}
const EXCLUDED_FORWARD_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'x-api-key',
  'authorization',
  'sentry-trace',
  'baggage',
  'content-length',
  'connection'
])

export interface ValidationResult {
  isValid: boolean
  errors: string[]
}

export interface ErrorResponse {
  type: 'error'
  error: {
    type: string
    message: string
    requestId?: string
  }
}

export interface StreamConfig {
  response: Response
  onChunk?: (chunk: MessageStreamEvent) => void
  onError?: (error: any) => void
  onComplete?: () => void
}

export interface ProcessMessageOptions {
  provider: Provider
  request: MessageCreateParams
  extraHeaders?: Record<string, string | string[]>
  modelId?: string
}

export interface ProcessMessageResult {
  client: Anthropic
  anthropicRequest: MessageCreateParams
}

export class MessagesService {
  validateRequest(request: MessageCreateParams): ValidationResult {
    // TODO: Implement comprehensive request validation
    const errors: string[] = []

    if (!request.model || typeof request.model !== 'string') {
      errors.push('Model is required')
    }

    if (typeof request.max_tokens !== 'number' || !Number.isFinite(request.max_tokens) || request.max_tokens < 1) {
      errors.push('max_tokens is required and must be a positive number')
    }

    if (!request.messages || !Array.isArray(request.messages) || request.messages.length === 0) {
      errors.push('messages is required and must be a non-empty array')
    } else {
      request.messages.forEach((message, index) => {
        if (!message || typeof message !== 'object') {
          errors.push(`messages[${index}] must be an object`)
          return
        }

        if (!('role' in message) || typeof message.role !== 'string' || message.role.trim().length === 0) {
          errors.push(`messages[${index}].role is required`)
        }

        const content: unknown = message.content
        if (content === undefined || content === null) {
          errors.push(`messages[${index}].content is required`)
          return
        }

        if (typeof content === 'string' && content.trim().length === 0) {
          errors.push(`messages[${index}].content cannot be empty`)
        } else if (Array.isArray(content) && content.length === 0) {
          errors.push(`messages[${index}].content must include at least one item when using an array`)
        }
      })
    }

    return {
      isValid: errors.length === 0,
      errors
    }
  }

  async getClient(provider: Provider, extraHeaders?: Record<string, string | string[]>): Promise<Anthropic> {
    // Create Anthropic client for the provider
    if (provider.authType === 'oauth') {
      const oauthToken = await anthropicService.getValidAccessToken()
      return getSdkClient(provider, oauthToken, extraHeaders)
    }
    return getSdkClient(provider, null, extraHeaders)
  }

  prepareHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
    const extraHeaders: Record<string, string | string[]> = {}

    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) {
        continue
      }

      const normalizedKey = key.toLowerCase()
      if (EXCLUDED_FORWARD_HEADERS.has(normalizedKey)) {
        continue
      }

      extraHeaders[normalizedKey] = value
    }

    return extraHeaders
  }

  createAnthropicRequest(request: MessageCreateParams, provider: Provider, modelId?: string): MessageCreateParams {
    const anthropicRequest: MessageCreateParams = {
      ...request,
      stream: !!request.stream
    }

    // Override model if provided
    if (modelId) {
      anthropicRequest.model = modelId
    }

    // Add Claude Code system message for OAuth providers
    if (provider.type === 'anthropic' && provider.authType === 'oauth') {
      anthropicRequest.system = buildClaudeCodeSystemMessage(request.system)
    }

    return anthropicRequest
  }

  async handleStreaming(
    client: Anthropic,
    request: MessageCreateParams,
    config: StreamConfig,
    provider: Provider
  ): Promise<void> {
    const { response, onChunk, onError, onComplete } = config

    // Set streaming headers
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    response.setHeader('Cache-Control', 'no-cache, no-transform')
    response.setHeader('Connection', 'keep-alive')
    response.setHeader('X-Accel-Buffering', 'no')
    response.flushHeaders()

    const flushableResponse = response as Response & { flush?: () => void }
    const flushStream = () => {
      if (typeof flushableResponse.flush !== 'function') {
        return
      }
      try {
        flushableResponse.flush()
      } catch (flushError: unknown) {
        logger.warn('Failed to flush streaming response', { error: flushError })
      }
    }

    const writeSse = (eventType: string | undefined, payload: unknown) => {
      if (response.writableEnded || response.destroyed) {
        return
      }

      if (eventType) {
        response.write(`event: ${eventType}\n`)
      }

      const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
      response.write(`data: ${data}\n\n`)
      flushStream()
    }

    try {
      const stream = client.messages.stream(request)
      for await (const chunk of stream) {
        if (response.writableEnded || response.destroyed) {
          logger.warn('Streaming response ended before stream completion', {
            provider: provider.id,
            model: request.model
          })
          break
        }

        writeSse(chunk.type, chunk)

        if (onChunk) {
          onChunk(chunk)
        }
      }
      writeSse(undefined, '[DONE]')

      if (onComplete) {
        onComplete()
      }
    } catch (streamError: any) {
      logger.error('Stream error', {
        error: streamError,
        provider: provider.id,
        model: request.model,
        apiHost: provider.apiHost,
        anthropicApiHost: provider.anthropicApiHost
      })
      writeSse(undefined, {
        type: 'error',
        error: {
          type: 'api_error',
          message: 'Stream processing error'
        }
      })

      if (onError) {
        onError(streamError)
      }
    } finally {
      if (!response.writableEnded) {
        response.end()
      }
    }
  }

  transformError(error: any): { statusCode: number; errorResponse: ErrorResponse } {
    let statusCode = 500
    let errorType = 'api_error'
    let errorMessage = 'Internal server error'

    const anthropicStatus = typeof error?.status === 'number' ? error.status : undefined
    const anthropicError = error?.error

    if (anthropicStatus) {
      statusCode = anthropicStatus
    }

    if (anthropicError?.type) {
      errorType = anthropicError.type
    }

    if (anthropicError?.message) {
      errorMessage = anthropicError.message
    } else if (error instanceof Error && error.message) {
      errorMessage = error.message
    }

    // Infer error type from message if not from Anthropic API
    if (!anthropicStatus && error instanceof Error) {
      const errorMessageText = error.message ?? ''

      if (errorMessageText.includes('API key') || errorMessageText.includes('authentication')) {
        statusCode = 401
        errorType = 'authentication_error'
      } else if (errorMessageText.includes('rate limit') || errorMessageText.includes('quota')) {
        statusCode = 429
        errorType = 'rate_limit_error'
      } else if (errorMessageText.includes('timeout') || errorMessageText.includes('connection')) {
        statusCode = 502
        errorType = 'api_error'
      } else if (errorMessageText.includes('validation') || errorMessageText.includes('invalid')) {
        statusCode = 400
        errorType = 'invalid_request_error'
      }
    }

    const safeErrorMessage =
      typeof errorMessage === 'string' && errorMessage.length > 0 ? errorMessage : 'Internal server error'

    return {
      statusCode,
      errorResponse: {
        type: 'error',
        error: {
          type: errorType,
          message: safeErrorMessage,
          requestId: error?.request_id
        }
      }
    }
  }

  /**
   * Builds an Anthropic SDK client for the given provider, but with the apiKey overridden
   * (used by the fallback path so we can rotate keys without re-using the cached client).
   */
  private async getClientWithKey(
    provider: Provider,
    apiKey: string,
    extraHeaders?: Record<string, string | string[]>
  ): Promise<Anthropic> {
    if (provider.authType === 'oauth') {
      const oauthToken = await anthropicService.getValidAccessToken()
      return getSdkClient(provider, oauthToken, extraHeaders)
    }
    // For non-oauth providers, getSdkClient reads provider.apiKey internally. We pass a
    // shallow clone with the desired key so each fallback attempt uses the right credential.
    const cloned: Provider = { ...provider, apiKey }
    return getSdkClient(cloned, null, extraHeaders)
  }

  /**
   * Resolve the fallback chain + sticky cache key + mode for an `/v1/messages` request.
   * Mirrors `ChatCompletionService.resolveOpenAIChain` to keep the two endpoints symmetric.
   * Reads `getAvailableProviders` ONCE so validation and chain construction see a single
   * point-in-time snapshot (race-free against concurrent cache invalidation).
   *
   * Throws an error wrapping a `ModelValidationError` payload that the caller can map
   * to an Anthropic-shaped error response.
   */
  async resolveAnthropicChain(request: MessageCreateParams): Promise<{
    chain: Provider[]
    stickyKey: string
    mode: ExecuteMode
  }> {
    const providers = await getAvailableProviders()

    if (isAutoModel(request.model)) {
      const chain = buildAutoChain('anthropic', providers)
      if (chain.length === 0) {
        throw new MessagesModelError({
          type: 'provider_not_found',
          message: 'No Anthropic-compatible providers configured for auto mode',
          code: 'no_auto_providers'
        })
      }
      logger.debug('Resolved auto-mode chain (anthropic)', { chain: chain.map((p) => p.id) })
      return { chain, stickyKey: '__auto__:anthropic', mode: 'auto' }
    }

    const validation = validateModelIdAgainst(request.model, providers)
    if (!validation.valid) {
      throw new MessagesModelError(validation.error!)
    }
    const requestedProvider = validation.provider!
    const modelId = validation.modelId!

    if (!isAnthropicCompatibleType(requestedProvider.type)) {
      throw new MessagesModelError({
        type: 'unsupported_provider_type',
        message: `Provider '${requestedProvider.id}' of type '${requestedProvider.type}' is not supported for Anthropic /v1/messages`,
        code: 'unsupported_provider_type'
      })
    }

    const chain = buildFallbackChainAgainst(requestedProvider, providers)
    logger.debug('Resolved fallback chain (anthropic)', {
      primary: requestedProvider.id,
      chain: chain.map((p) => p.id)
    })
    return { chain, stickyKey: modelId, mode: 'normal' }
  }

  /**
   * Fallback-aware non-streaming entrypoint. Used by the generic `/v1/messages` route only
   * — provider-specific routes (`/:provider/v1/messages`) bypass this because the user has
   * explicitly named their provider and shouldn't be silently rerouted.
   *
   * Caller pre-builds the chain (either from `getFallbackChain(providerId)` for normal mode
   * or `getAutoChain('anthropic')` for auto mode) and passes the matching `mode` /
   * `stickyKey` so this method stays mode-agnostic.
   */
  async processMessageWithFallback(options: {
    chain: Provider[]
    stickyKey: string
    mode: ExecuteMode
    request: MessageCreateParams
    extraHeaders?: Record<string, string | string[]>
  }): Promise<FallbackResult<Message>> {
    const { chain, stickyKey, mode, request, extraHeaders } = options

    logger.debug('Resolved fallback chain (anthropic /v1/messages)', {
      mode,
      stickyKey,
      chain: chain.map((p) => p.id)
    })

    return ProviderFallbackService.execute(
      chain,
      stickyKey,
      async (ctx) => {
        const client = await this.getClientWithKey(ctx.provider, ctx.apiKey, extraHeaders)
        const anthropicRequest = this.createAnthropicRequest(request, ctx.provider, ctx.modelId)
        logger.debug('Sending anthropic message request', {
          provider: ctx.provider.id,
          model: ctx.modelId,
          attempt: ctx.attemptIndex
        })
        // Anthropic SDK throws APIError on 4xx/5xx — perfect for fallback classification.
        // Cast to non-streaming variant; the request shape is constrained by createAnthropicRequest.
        const response = (await client.messages.create({
          ...anthropicRequest,
          stream: false
        } as MessageCreateParams)) as Message
        return response
      },
      { mode }
    )
  }

  async processMessage(options: ProcessMessageOptions): Promise<ProcessMessageResult> {
    const { provider, request, extraHeaders, modelId } = options

    const client = await this.getClient(provider, extraHeaders)
    const anthropicRequest = this.createAnthropicRequest(request, provider, modelId)

    const messageCount = Array.isArray(request.messages) ? request.messages.length : 0

    logger.info('Processing anthropic messages request', {
      provider: provider.id,
      apiHost: provider.apiHost,
      anthropicApiHost: provider.anthropicApiHost,
      model: anthropicRequest.model,
      stream: !!anthropicRequest.stream,
      // systemPrompt: JSON.stringify(!!request.system),
      // messages: JSON.stringify(request.messages),
      messageCount,
      toolCount: Array.isArray(request.tools) ? request.tools.length : 0
    })

    // Return client and request for route layer to handle streaming/non-streaming
    return {
      client,
      anthropicRequest
    }
  }
}

// Export singleton instance
export const messagesService = new MessagesService()
