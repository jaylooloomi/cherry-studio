import type { MessageCreateParams } from '@anthropic-ai/sdk/resources'
import { loggerService } from '@logger'
import type { Provider } from '@types'
import type { Request, Response } from 'express'
import express from 'express'

import { MessagesModelError, messagesService } from '../services/messages'
import { getProviderById, isAutoModel } from '../utils'

const logger = loggerService.withContext('ApiServerMessagesRoutes')

const router = express.Router()
const providerRouter = express.Router({ mergeParams: true })

// Helper function for basic request validation
async function validateRequestBody(req: Request): Promise<{ valid: boolean; error?: any }> {
  const request: MessageCreateParams = req.body

  if (!request) {
    return {
      valid: false,
      error: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Request body is required'
        }
      }
    }
  }

  return { valid: true }
}

interface HandleMessageProcessingOptions {
  req: Request
  res: Response
  provider: Provider
  request: MessageCreateParams
  modelId?: string
}

/**
 * Single-provider message processing helper. Used by:
 *  - The provider-pinned route `/:provider/v1/messages` (no fallback by design — user
 *    explicitly named their provider).
 *  - The generic `/v1/messages` route's STREAMING path (Anthropic streaming + fallback
 *    isn't implemented yet, so streaming must stay on a single provider).
 *
 * Non-streaming generic-route requests bypass this entirely and call
 * `messagesService.processMessageWithFallback` directly so the fallback chain is
 * resolved exactly once per request.
 */
async function handleMessageProcessing({
  req,
  res,
  provider,
  request,
  modelId
}: HandleMessageProcessingOptions): Promise<void> {
  try {
    const validation = messagesService.validateRequest(request)
    if (!validation.isValid) {
      res.status(400).json({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: validation.errors.join('; ')
        }
      })
      return
    }

    const extraHeaders = messagesService.prepareHeaders(req.headers)
    const { client, anthropicRequest } = await messagesService.processMessage({
      provider,
      request,
      extraHeaders,
      modelId
    })

    if (request.stream) {
      await messagesService.handleStreaming(client, anthropicRequest, { response: res }, provider)
      return
    }

    const response = await client.messages.create(anthropicRequest)
    res.json(response)
  } catch (error: any) {
    logger.error('Message processing error', { error })
    const { statusCode, errorResponse } = messagesService.transformError(error)
    res.status(statusCode).json(errorResponse)
  }
}

/**
 * Handler for `POST /v1/messages` (the generic Anthropic endpoint).
 *
 * Resolves the Anthropic chain ONCE up front, then dispatches based on stream/mode:
 *   - stream + auto       → 400 (unsupported combination)
 *   - stream + normal     → handleMessageProcessing on chain[0] (single provider)
 *   - non-stream (any)    → processMessageWithFallback with the resolved chain
 *
 * Exported so it can be unit-tested with mock req/res; mounted on the router below.
 */
export async function handleGenericMessages(req: Request, res: Response): Promise<void> {
  const bodyValidation = await validateRequestBody(req)
  if (!bodyValidation.valid) {
    res.status(400).json(bodyValidation.error)
    return
  }

  try {
    const request: MessageCreateParams = req.body

    if (isAutoModel(request.model) && request.stream) {
      res.status(400).json({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Auto/random model is not supported with stream=true on /v1/messages yet.'
        }
      })
      return
    }

    let resolved: Awaited<ReturnType<typeof messagesService.resolveAnthropicChain>>
    try {
      resolved = await messagesService.resolveAnthropicChain(request)
    } catch (err) {
      if (err instanceof MessagesModelError) {
        logger.warn('Anthropic chain resolution failed', { model: request.model, error: err.error })
        res.status(400).json({
          type: 'error',
          error: { type: 'invalid_request_error', message: err.error.message }
        })
        return
      }
      throw err
    }

    // Streaming → single-provider path. Streaming fallback for Anthropic isn't built
    // (the Anthropic SDK exposes a higher-level `messages.stream` rather than a plain
    // AsyncIterable, so the OpenAI first-chunk barrier doesn't translate). Use chain[0].
    if (request.stream) {
      await handleMessageProcessing({
        req,
        res,
        provider: resolved.chain[0],
        request,
        modelId: resolved.stickyKey
      })
      return
    }

    // Non-streaming → fallback (works for both auto and normal modes).
    const validation = messagesService.validateRequest(request)
    if (!validation.isValid) {
      res.status(400).json({
        type: 'error',
        error: { type: 'invalid_request_error', message: validation.errors.join('; ') }
      })
      return
    }
    const extraHeaders = messagesService.prepareHeaders(req.headers)
    const fallbackResult = await messagesService.processMessageWithFallback({
      chain: resolved.chain,
      stickyKey: resolved.stickyKey,
      mode: resolved.mode,
      request,
      extraHeaders
    })
    if (!fallbackResult.ok) {
      throw fallbackResult.lastError
    }
    res.json(fallbackResult.value)
  } catch (error: any) {
    logger.error('Message processing error', { error })
    const { statusCode, errorResponse } = messagesService.transformError(error)
    res.status(statusCode).json(errorResponse)
  }
}

/**
 * @swagger
 * /v1/messages:
 *   post:
 *     summary: Create message
 *     description: Create a message response using Anthropic's API format
 *     tags: [Messages]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - model
 *               - max_tokens
 *               - messages
 *             properties:
 *               model:
 *                 type: string
 *                 description: Model ID in format "provider:model_id"
 *                 example: "my-anthropic:claude-3-5-sonnet-20241022"
 *               max_tokens:
 *                 type: integer
 *                 minimum: 1
 *                 description: Maximum number of tokens to generate
 *                 example: 1024
 *               messages:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     role:
 *                       type: string
 *                       enum: [user, assistant]
 *                     content:
 *                       oneOf:
 *                         - type: string
 *                         - type: array
 *               system:
 *                 type: string
 *                 description: System message
 *               temperature:
 *                 type: number
 *                 minimum: 0
 *                 maximum: 1
 *                 description: Sampling temperature
 *               top_p:
 *                 type: number
 *                 minimum: 0
 *                 maximum: 1
 *                 description: Nucleus sampling
 *               top_k:
 *                 type: integer
 *                 minimum: 0
 *                 description: Top-k sampling
 *               stream:
 *                 type: boolean
 *                 description: Whether to stream the response
 *               tools:
 *                 type: array
 *                 description: Available tools for the model
 *     responses:
 *       200:
 *         description: Message response
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                 type:
 *                   type: string
 *                   example: message
 *                 role:
 *                   type: string
 *                   example: assistant
 *                 content:
 *                   type: array
 *                   items:
 *                     type: object
 *                 model:
 *                   type: string
 *                 stop_reason:
 *                   type: string
 *                 stop_sequence:
 *                   type: string
 *                 usage:
 *                   type: object
 *                   properties:
 *                     input_tokens:
 *                       type: integer
 *                     output_tokens:
 *                       type: integer
 *           text/event-stream:
 *             schema:
 *               type: string
 *               description: Server-sent events stream (when stream=true)
 *       400:
 *         description: Bad request
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 type:
 *                   type: string
 *                   example: error
 *                 error:
 *                   type: object
 *                   properties:
 *                     type:
 *                       type: string
 *                     message:
 *                       type: string
 *       401:
 *         description: Unauthorized
 *       429:
 *         description: Rate limit exceeded
 *       500:
 *         description: Internal server error
 */
router.post('/', handleGenericMessages)

/**
 * @swagger
 * /{provider_id}/v1/messages:
 *   post:
 *     summary: Create message with provider in path
 *     description: Create a message response using provider ID from URL path
 *     tags: [Messages]
 *     parameters:
 *       - in: path
 *         name: provider_id
 *         required: true
 *         schema:
 *           type: string
 *         description: Provider ID (e.g., "my-anthropic")
 *         example: "my-anthropic"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - model
 *               - max_tokens
 *               - messages
 *             properties:
 *               model:
 *                 type: string
 *                 description: Model ID without provider prefix
 *                 example: "claude-3-5-sonnet-20241022"
 *               max_tokens:
 *                 type: integer
 *                 minimum: 1
 *                 description: Maximum number of tokens to generate
 *                 example: 1024
 *               messages:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     role:
 *                       type: string
 *                       enum: [user, assistant]
 *                     content:
 *                       oneOf:
 *                         - type: string
 *                         - type: array
 *               system:
 *                 type: string
 *                 description: System message
 *               temperature:
 *                 type: number
 *                 minimum: 0
 *                 maximum: 1
 *                 description: Sampling temperature
 *               top_p:
 *                 type: number
 *                 minimum: 0
 *                 maximum: 1
 *                 description: Nucleus sampling
 *               top_k:
 *                 type: integer
 *                 minimum: 0
 *                 description: Top-k sampling
 *               stream:
 *                 type: boolean
 *                 description: Whether to stream the response
 *               tools:
 *                 type: array
 *                 description: Available tools for the model
 *     responses:
 *       200:
 *         description: Message response
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                 type:
 *                   type: string
 *                   example: message
 *                 role:
 *                   type: string
 *                   example: assistant
 *                 content:
 *                   type: array
 *                   items:
 *                     type: object
 *                 model:
 *                   type: string
 *                 stop_reason:
 *                   type: string
 *                 stop_sequence:
 *                   type: string
 *                 usage:
 *                   type: object
 *                   properties:
 *                     input_tokens:
 *                       type: integer
 *                     output_tokens:
 *                       type: integer
 *           text/event-stream:
 *             schema:
 *               type: string
 *               description: Server-sent events stream (when stream=true)
 *       400:
 *         description: Bad request
 *       401:
 *         description: Unauthorized
 *       429:
 *         description: Rate limit exceeded
 *       500:
 *         description: Internal server error
 */
providerRouter.post('/', async (req: Request, res: Response) => {
  // Validate request body
  const bodyValidation = await validateRequestBody(req)
  if (!bodyValidation.valid) {
    return res.status(400).json(bodyValidation.error)
  }

  try {
    const providerId = req.params.provider

    if (!providerId) {
      return res.status(400).json({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Provider ID is required in URL path'
        }
      })
    }

    // Get provider directly by ID from URL path
    const provider = await getProviderById(providerId)
    if (!provider) {
      return res.status(400).json({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `Provider '${providerId}' not found or not enabled`
        }
      })
    }

    const request: MessageCreateParams = req.body

    await handleMessageProcessing({ req, res, provider, request })
    return
  } catch (error: any) {
    logger.error('Message processing error', { error })
    const { statusCode, errorResponse } = messagesService.transformError(error)
    return res.status(statusCode).json(errorResponse)
  }
})

export { providerRouter as messagesProviderRoutes, router as messagesRoutes }
