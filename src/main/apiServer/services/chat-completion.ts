import OpenAI from '@cherrystudio/openai'
import type { ChatCompletionCreateParams, ChatCompletionCreateParamsStreaming } from '@cherrystudio/openai/resources'
import type { Provider } from '@types'

import { loggerService } from '../../services/LoggerService'
import type { ModelValidationError } from '../utils'
import { getAutoChain, getFallbackChain, isAutoModel, validateModelId } from '../utils'
import type { ExecuteMode } from './provider-fallback'
import { ProviderFallbackService } from './provider-fallback'

const logger = loggerService.withContext('ChatCompletionService')

export interface ValidationResult {
  isValid: boolean
  errors: string[]
}

export class ChatCompletionValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super(`Request validation failed: ${errors.join('; ')}`)
    this.name = 'ChatCompletionValidationError'
  }
}

export class ChatCompletionModelError extends Error {
  constructor(public readonly error: ModelValidationError) {
    super(`Model validation failed: ${error.message}`)
    this.name = 'ChatCompletionModelError'
  }
}

export type PrepareRequestResult =
  | { status: 'validation_error'; errors: string[] }
  | { status: 'model_error'; error: ModelValidationError }
  | {
      status: 'ok'
      provider: Provider
      modelId: string
      client: OpenAI
      providerRequest: ChatCompletionCreateParams
    }

export class ChatCompletionService {
  async resolveProviderContext(
    model: string
  ): Promise<
    { ok: false; error: ModelValidationError } | { ok: true; provider: Provider; modelId: string; client: OpenAI }
  > {
    const modelValidation = await validateModelId(model)
    if (!modelValidation.valid) {
      return {
        ok: false,
        error: modelValidation.error!
      }
    }

    const provider = modelValidation.provider!

    if (provider.type !== 'openai') {
      return {
        ok: false,
        error: {
          type: 'unsupported_provider_type',
          message: `Provider '${provider.id}' of type '${provider.type}' is not supported for OpenAI chat completions`,
          code: 'unsupported_provider_type'
        }
      }
    }

    const modelId = modelValidation.modelId!

    // If multiple API keys are configured (comma-separated), use the first one.
    // Matches the main-process convention in OpenClawService.
    const apiKey = provider.apiKey ? provider.apiKey.split(',')[0].trim() : ''

    const client = new OpenAI({
      baseURL: provider.apiHost,
      apiKey
    })

    return {
      ok: true,
      provider,
      modelId,
      client
    }
  }

  async prepareRequest(request: ChatCompletionCreateParams, stream: boolean): Promise<PrepareRequestResult> {
    const requestValidation = this.validateRequest(request)
    if (!requestValidation.isValid) {
      return {
        status: 'validation_error',
        errors: requestValidation.errors
      }
    }

    const providerContext = await this.resolveProviderContext(request.model)
    if (!providerContext.ok) {
      return {
        status: 'model_error',
        error: providerContext.error
      }
    }

    const { provider, modelId, client } = providerContext

    logger.debug('Model validation successful', {
      provider: provider.id,
      providerType: provider.type,
      modelId,
      fullModelId: request.model
    })

    return {
      status: 'ok',
      provider,
      modelId,
      client,
      providerRequest: stream
        ? {
            ...request,
            model: modelId,
            stream: true as const
          }
        : {
            ...request,
            model: modelId,
            stream: false as const
          }
    }
  }

  validateRequest(request: ChatCompletionCreateParams): ValidationResult {
    const errors: string[] = []

    // Only validate minimal structure required for routing.
    // Detailed message validation is delegated to the upstream provider.
    if (!request.messages) {
      errors.push('Messages array is required')
    } else if (!Array.isArray(request.messages)) {
      errors.push('Messages must be an array')
    } else if (request.messages.length === 0) {
      errors.push('Messages array cannot be empty')
    }

    return {
      isValid: errors.length === 0,
      errors
    }
  }

  /**
   * Runs a single non-streaming completion against one (provider, key) pair.
   * Pure of orchestration logic — re-thrown errors propagate to the fallback service.
   */
  private async runCompletionWithProvider(
    provider: Provider,
    modelId: string,
    apiKey: string,
    request: ChatCompletionCreateParams
  ): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    const client = new OpenAI({
      baseURL: provider.apiHost,
      apiKey
    })
    const providerRequest = {
      ...request,
      model: modelId,
      stream: false as const
    }
    return (await client.chat.completions.create(providerRequest)) as OpenAI.Chat.Completions.ChatCompletion
  }

  /**
   * Resolve the fallback chain + sticky cache key + mode based on the requested model.
   * Two paths:
   *   - Normal: model is `provider:modelId` — chain[0] is the named provider.
   *   - Auto: model is `auto` / `random` sentinel — chain is all enabled openai-type
   *     providers by priority; every provider uses its own fallbackModel/models[0].
   */
  private async resolveOpenAIChain(request: ChatCompletionCreateParams): Promise<{
    chain: Provider[]
    stickyKey: string
    mode: ExecuteMode
    requestedProviderForLog: string
  }> {
    if (isAutoModel(request.model)) {
      const chain = await getAutoChain('openai')
      if (chain.length === 0) {
        throw new ChatCompletionModelError({
          type: 'provider_not_found',
          message: 'No OpenAI-compatible providers configured for auto mode',
          code: 'no_auto_providers'
        })
      }
      return { chain, stickyKey: '__auto__:openai', mode: 'auto', requestedProviderForLog: 'auto' }
    }

    const modelValidation = await validateModelId(request.model)
    if (!modelValidation.valid) {
      throw new ChatCompletionModelError(modelValidation.error!)
    }
    const requestedProvider = modelValidation.provider!
    const originalModelId = modelValidation.modelId!

    if (requestedProvider.type !== 'openai') {
      throw new ChatCompletionModelError({
        type: 'unsupported_provider_type',
        message: `Provider '${requestedProvider.id}' of type '${requestedProvider.type}' is not supported for OpenAI chat completions`,
        code: 'unsupported_provider_type'
      })
    }

    const chain = await getFallbackChain(requestedProvider.id)
    return { chain, stickyKey: originalModelId, mode: 'normal', requestedProviderForLog: requestedProvider.id }
  }

  async processCompletion(request: ChatCompletionCreateParams): Promise<{
    provider: Provider
    modelId: string
    response: OpenAI.Chat.Completions.ChatCompletion
  }> {
    try {
      logger.debug('Processing chat completion request', {
        model: request.model,
        messageCount: request.messages.length,
        stream: request.stream
      })

      // Validate request shape first
      const requestValidation = this.validateRequest(request)
      if (!requestValidation.isValid) {
        throw new ChatCompletionValidationError(requestValidation.errors)
      }

      const { chain, stickyKey, mode, requestedProviderForLog } = await this.resolveOpenAIChain(request)

      logger.debug('Resolved fallback chain', {
        mode,
        primary: requestedProviderForLog,
        chain: chain.map((p) => p.id)
      })

      const fallbackResult = await ProviderFallbackService.execute(
        chain,
        stickyKey,
        async (ctx) => {
          logger.debug('Sending request to provider', {
            provider: ctx.provider.id,
            model: ctx.modelId,
            apiHost: ctx.provider.apiHost,
            attempt: ctx.attemptIndex
          })
          return this.runCompletionWithProvider(ctx.provider, ctx.modelId, ctx.apiKey, request)
        },
        { mode }
      )

      if (!fallbackResult.ok) {
        logger.warn('All providers exhausted', {
          attempts: fallbackResult.attempts,
          lastError: fallbackResult.lastError.message
        })
        throw fallbackResult.lastError
      }

      const finalProvider = chain.find((p) => p.id === fallbackResult.finalProviderId) ?? chain[0]
      // Use finalModel from the fallback service so Layer 2 (model降級) is reflected.
      const finalModel = fallbackResult.finalModel

      logger.info('Chat completion processed', {
        modelId: finalModel,
        provider: finalProvider.id,
        attempts: fallbackResult.attempts.length
      })
      return {
        provider: finalProvider,
        modelId: finalModel,
        response: fallbackResult.value
      }
    } catch (error: any) {
      logger.error('Error processing chat completion', {
        error,
        model: request.model
      })
      throw error
    }
  }

  /**
   * Streaming counterpart to `runCompletionWithProvider`. Creates a stream and reads its
   * first chunk to detect upstream errors before the response has started flowing back to
   * the caller. The returned object exposes the first chunk separately so the caller can
   * compose a fresh AsyncIterable that re-yields it followed by the rest of the upstream
   * iterator.
   */
  private async runStreamWithProvider(
    provider: Provider,
    modelId: string,
    apiKey: string,
    request: ChatCompletionCreateParams
  ): Promise<{
    firstChunk: OpenAI.Chat.Completions.ChatCompletionChunk
    iterator: AsyncIterator<OpenAI.Chat.Completions.ChatCompletionChunk>
  }> {
    const client = new OpenAI({
      baseURL: provider.apiHost,
      apiKey
    })
    const streamRequest: ChatCompletionCreateParamsStreaming = {
      ...request,
      model: modelId,
      stream: true
    }
    const stream = (await client.chat.completions.create(
      streamRequest
    )) as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>

    const iterator = stream[Symbol.asyncIterator]()
    const first = await iterator.next()
    if (first.done) {
      // Upstream returned an empty stream. Surface this as an error so the fallback service
      // can decide whether to retry. We use a synthetic 502 to mark it as fallback-worthy.
      const err = new Error('Upstream returned empty stream') as Error & { status: number }
      err.status = 502
      throw err
    }
    return { firstChunk: first.value, iterator }
  }

  async processStreamingCompletion(request: ChatCompletionCreateParams): Promise<{
    provider: Provider
    modelId: string
    stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
  }> {
    try {
      logger.debug('Processing streaming chat completion request', {
        model: request.model,
        messageCount: request.messages.length
      })

      const requestValidation = this.validateRequest(request)
      if (!requestValidation.isValid) {
        throw new ChatCompletionValidationError(requestValidation.errors)
      }

      const { chain, stickyKey, mode, requestedProviderForLog } = await this.resolveOpenAIChain(request)

      logger.debug('Resolved fallback chain (streaming)', {
        mode,
        primary: requestedProviderForLog,
        chain: chain.map((p) => p.id)
      })

      const fallbackResult = await ProviderFallbackService.execute(
        chain,
        stickyKey,
        async (ctx) => {
          logger.debug('Sending streaming request to provider', {
            provider: ctx.provider.id,
            model: ctx.modelId,
            apiHost: ctx.provider.apiHost,
            attempt: ctx.attemptIndex
          })
          return this.runStreamWithProvider(ctx.provider, ctx.modelId, ctx.apiKey, request)
        },
        { mode }
      )

      if (!fallbackResult.ok) {
        logger.warn('All providers exhausted (streaming)', {
          attempts: fallbackResult.attempts,
          lastError: fallbackResult.lastError.message
        })
        throw fallbackResult.lastError
      }

      const finalProvider = chain.find((p) => p.id === fallbackResult.finalProviderId) ?? chain[0]
      // Use finalModel from the fallback service so Layer 2 (model降級) is reflected.
      const finalModel = fallbackResult.finalModel

      const { firstChunk, iterator } = fallbackResult.value

      // Compose a fresh AsyncIterable: first the buffered chunk, then the rest of the iterator.
      // Errors from the iterator after this point are NOT eligible for fallback (the SSE
      // response has already started). They will surface to the caller, which is responsible
      // for sending an SSE error event.
      const composedStream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk> = {
        async *[Symbol.asyncIterator]() {
          yield firstChunk
          while (true) {
            const next = await iterator.next()
            if (next.done) return
            yield next.value
          }
        }
      }

      logger.info('Streaming chat completion started', {
        modelId: finalModel,
        provider: finalProvider.id,
        attempts: fallbackResult.attempts.length
      })

      return {
        provider: finalProvider,
        modelId: finalModel,
        stream: composedStream
      }
    } catch (error: any) {
      logger.error('Error processing streaming chat completion', {
        error,
        model: request.model
      })
      throw error
    }
  }
}

// Export singleton instance
export const chatCompletionService = new ChatCompletionService()
