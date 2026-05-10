/**
 * ProviderFallbackService
 * -----------------------
 * Pure orchestration logic for provider/key fallback. Given an ordered candidate
 * `chain` and an `ExecuteFn` that performs the actual upstream call, it walks the
 * chain — rotating keys within each provider via {@link KeyRotator}, classifying
 * thrown errors, and returning either a success or an aggregated failure.
 *
 * The service also maintains a short-lived "sticky" cache keyed by
 * `originalModelId`: a successful pair of (provider, key) is remembered for ~10s
 * so that subsequent same-model requests skip directly to the last-known-good
 * combination rather than re-walking the priority chain. This is intentionally a
 * soft preference — when the sticky provider is no longer in the candidate chain,
 * or its key has been removed, we transparently fall back to the chain order.
 *
 * Design notes:
 *  - The classifier maps OpenAI/Anthropic SDK error semantics (HTTP status) to
 *    cooldown reasons. Errors that are NOT considered fallback-worthy (4xx other
 *    than 401/403/429) are re-thrown immediately so that genuine 400 "bad
 *    request" responses don't trigger a cascade across every configured
 *    provider.
 *  - 5xx (server error) skips the rest of the current provider entirely (no key
 *    rotation, no model降級) and jumps to the next provider in the chain. The
 *    rationale: 5xx indicates an upstream problem at the provider level — neither
 *    rotating keys nor降級ing the model can save it. (Behaviour change in
 *    Layer 2; previously 5xx was treated as a cool-down trigger.)
 *  - Layer 2 (same-provider model降級): each provider may declare a
 *    `modelFallbackChain` of alternative model ids. After all keys exhaust on the
 *    requested model with 429s, we move to the next model in the chain and start
 *    a fresh KeyRotator for that (provider, model) tuple. Cool-downs from prior
 *    model attempts do NOT carry over (KeyRotator is scoped by model). 401/403
 *    failures do NOT trigger model降級 — those indicate key issues, which
 *    persist regardless of model.
 */

import { loggerService } from '@main/services/LoggerService'
import type { Provider } from '@types'

import { KeyCooldownReason, KeyRotator } from './key-rotator'

const logger = loggerService.withContext('ProviderFallbackService')

export interface FallbackAttemptContext {
  provider: Provider
  /** Model id used for this provider — `provider.fallbackModel` (when this provider is being used as a fallback target) or `originalModelId`. */
  modelId: string
  apiKey: string
  /** Zero-based index of this attempt in the overall execution. */
  attemptIndex: number
}

export interface AttemptRecord {
  providerId: string
  /** Truncated key for log/audit (first 8 chars + "..."). Empty string when no auth needed. */
  keyHint: string
  error?: string
}

export interface FallbackSuccess<T> {
  ok: true
  value: T
  attempts: AttemptRecord[]
  finalProviderId: string
  /** The model id actually used for the successful attempt. May differ from the user's
   *  requested model when the request was served by a fallback provider (uses its
   *  `fallbackModel`) or after a Layer 2 model降級 (uses an entry from `modelFallbackChain`). */
  finalModel: string
  finalKey: string
}

export interface FallbackFailure {
  ok: false
  attempts: AttemptRecord[]
  lastError: Error
}

export type FallbackResult<T> = FallbackSuccess<T> | FallbackFailure

export type ExecuteFn<T> = (ctx: FallbackAttemptContext) => Promise<T>

/**
 * Execution mode.
 *  - 'normal' (default): chain[0] is the user-named "primary" provider and uses
 *    `originalModelId`; subsequent providers use their `fallbackModel` if set, else
 *    `originalModelId`. Used when the client sends e.g. `provider:model`.
 *  - 'auto': the client did NOT name a provider/model (sent the `auto` / `random`
 *    sentinel). EVERY provider in the chain uses its own `fallbackModel ?? models[0].id`
 *    as the starting model. Providers with neither are skipped. `originalModelId` here
 *    is just the sticky-cache key (e.g. `__auto__:openai`).
 */
export type ExecuteMode = 'normal' | 'auto'

export interface ExecuteOptions {
  mode?: ExecuteMode
}

export type ErrorKind = 'rate_limit' | 'forbidden' | 'auth' | 'server' | 'other'

export interface ErrorClassification {
  kind: ErrorKind
  status?: number
}

interface StickyEntry {
  providerId: string
  key: string
  expiresAt: number
}

const STICKY_TTL_MS = 10_000
const stickyCache = new Map<string, StickyEntry>()

const keyHint = (key: string): string => {
  if (!key) return ''
  if (key.length <= 8) return key.slice(0, 4) + '...'
  return key.slice(0, 8) + '...'
}

const REASON_FOR_KIND: Partial<Record<ErrorKind, KeyCooldownReason>> = {
  rate_limit: KeyCooldownReason.RateLimit,
  forbidden: KeyCooldownReason.Forbidden,
  auth: KeyCooldownReason.AuthError,
  server: KeyCooldownReason.ServerError
}

export const ProviderFallbackService = {
  /**
   * Test helper. Clears all sticky state. Production code should not need this.
   */
  __resetState(): void {
    stickyCache.clear()
  },

  classifyError(error: unknown): ErrorClassification {
    if (!error) return { kind: 'other' }

    // SDK-shaped errors: APIError instances usually expose `status`.
    const status = (error as { status?: unknown })?.status
    if (typeof status === 'number') {
      if (status === 429) return { kind: 'rate_limit', status }
      if (status === 403) return { kind: 'forbidden', status }
      if (status === 401) return { kind: 'auth', status }
      if (status >= 500) return { kind: 'server', status }
      return { kind: 'other', status }
    }

    if (error instanceof Error) {
      const m = error.message.toLowerCase()
      if (m.includes('rate limit') || m.includes('quota')) return { kind: 'rate_limit' }
      if (m.includes('forbidden')) return { kind: 'forbidden' }
      if (m.includes('unauthorized')) return { kind: 'auth' }
    }
    return { kind: 'other' }
  },

  getSticky(modelKey: string): { providerId: string; key: string } | null {
    const entry = stickyCache.get(modelKey)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      stickyCache.delete(modelKey)
      return null
    }
    return { providerId: entry.providerId, key: entry.key }
  },

  setSticky(modelKey: string, providerId: string, key: string): void {
    stickyCache.set(modelKey, {
      providerId,
      key,
      expiresAt: Date.now() + STICKY_TTL_MS
    })
  },

  clearSticky(modelKey: string): void {
    stickyCache.delete(modelKey)
  },

  /**
   * Reorders `chain` so that the sticky provider (if any, and present in chain) appears first.
   * Note: when the user has explicitly named a provider (i.e. the natural `chain[0]` is the
   * requested one), we still prefer sticky. The plan's earlier note about "user explicitly
   * specified" applies at a higher layer (Anthropic `/:provider/v1/messages` simply doesn't
   * call this service at all).
   */
  applyStickyOrder(chain: Provider[], modelKey: string): Provider[] {
    const sticky = this.getSticky(modelKey)
    if (!sticky) return chain
    const idx = chain.findIndex((p) => p.id === sticky.providerId)
    if (idx === -1) return chain
    if (idx === 0) return chain
    const reordered = [...chain]
    const [stickyP] = reordered.splice(idx, 1)
    reordered.unshift(stickyP)
    return reordered
  },

  /**
   * Build the ordered list of model ids to try on a single provider.
   *
   * Normal mode:
   *  - For the *primary* provider (chain[0]), the first model is `originalModelId`.
   *  - For every other provider, the first model is `provider.fallbackModel ?? originalModelId`.
   *  - Then `provider.modelFallbackChain` is appended (deduped).
   *
   * Auto mode:
   *  - Every provider — including chain[0] — uses `provider.fallbackModel ?? models[0]?.id`.
   *  - If the provider has neither, returns an empty array (caller should skip the provider).
   *  - Then `provider.modelFallbackChain` is appended (deduped).
   */
  buildModelChain(
    provider: Provider,
    originalModelId: string,
    isPrimary: boolean,
    mode: ExecuteMode = 'normal'
  ): string[] {
    let primary: string | undefined
    if (mode === 'auto') {
      primary = provider.fallbackModel ?? provider.models?.[0]?.id
    } else {
      primary = isPrimary ? originalModelId : (provider.fallbackModel ?? originalModelId)
    }
    if (!primary) return []
    const out: string[] = [primary]
    for (const m of provider.modelFallbackChain ?? []) {
      if (m && !out.includes(m)) out.push(m)
    }
    return out
  },

  /**
   * Main entrypoint. Walks `chain` until either `fn` resolves or every provider/model/key has
   * been exhausted (or a non-fallback error is encountered, which is rethrown).
   *
   * Layer 2 semantics:
   *   provider iteration → model iteration (primary then `modelFallbackChain`) → key rotation.
   *
   *   - 429 exhausts keys on the current model, then triggers降級 to the next model in chain.
   *   - 401/403 cools the offending key but does NOT enable model降級 — once keys exhaust we
   *     skip directly to the next provider.
   *   - 5xx skips the rest of the current provider entirely (no further key rotation, no
   *     model降級) and jumps to the next provider.
   *   - Other 4xx (e.g. 400) is rethrown immediately.
   *
   * @param chain Already-sorted provider list. chain[0] is treated as the "primary" provider.
   * @param originalModelId Model id (without provider prefix) the user requested.
   * @param fn Callback that performs the actual upstream call.
   *
   * @throws The original error if it's not classified as fallback-worthy (e.g. 400 bad request).
   */
  async execute<T>(
    chain: Provider[],
    originalModelId: string,
    fn: ExecuteFn<T>,
    options?: ExecuteOptions
  ): Promise<FallbackResult<T>> {
    const mode: ExecuteMode = options?.mode ?? 'normal'

    if (!chain || chain.length === 0) {
      return {
        ok: false,
        attempts: [],
        lastError: new Error('No providers available for fallback')
      }
    }

    const orderedChain = this.applyStickyOrder(chain, originalModelId)
    const sticky = this.getSticky(originalModelId)

    const attempts: AttemptRecord[] = []
    let lastError: Error | null = null

    for (const provider of orderedChain) {
      const isPrimary = !!chain[0] && chain[0].id === provider.id
      const modelChain = this.buildModelChain(provider, originalModelId, isPrimary, mode)
      // In auto mode (or any mode where the provider has no usable model) skip this provider.
      if (modelChain.length === 0) {
        logger.debug('Skipping provider with no usable model', { providerId: provider.id, mode })
        continue
      }

      // Sticky-first: only applies to the primary model of the provider that sticky points at.
      // We try the sticky key once before the regular rotator pass on modelChain[0]. If it
      // succeeds we return immediately; if it fails we clear sticky, classify, and let the
      // rest of the loop handle it (5xx jumps providers; rate-limit/forbidden/auth tries the
      // remaining keys via the rotator).
      let stickyHandled = false
      let stickyKey: string | null = null

      let providerSkippedByServerError = false

      for (let mi = 0; mi < modelChain.length; mi++) {
        const model = modelChain[mi]
        const rotator = new KeyRotator(provider.id, model, provider.apiKey)
        // Track whether every failure on this model was a 429. Only then do we降級 to the
        // next model in chain. Any 401/403 sets this false (key issue won't be helped by
        // changing model).
        let modelExhaustedByRateLimit = true

        // Sticky path — only on the very first model of the provider where sticky points.
        if (
          mi === 0 &&
          !stickyHandled &&
          sticky &&
          sticky.providerId === provider.id &&
          provider.apiKey?.includes(sticky.key)
        ) {
          stickyHandled = true
          stickyKey = sticky.key
          try {
            const value = await fn({
              provider,
              modelId: model,
              apiKey: stickyKey,
              attemptIndex: attempts.length
            })
            rotator.markSuccess(stickyKey)
            this.setSticky(originalModelId, provider.id, stickyKey)
            attempts.push({ providerId: provider.id, keyHint: keyHint(stickyKey) })
            return {
              ok: true,
              value,
              attempts,
              finalProviderId: provider.id,
              finalModel: model,
              finalKey: stickyKey
            }
          } catch (err) {
            const classification = this.classifyError(err)
            attempts.push({
              providerId: provider.id,
              keyHint: keyHint(stickyKey),
              error: err instanceof Error ? err.message : String(err)
            })
            this.clearSticky(originalModelId)
            lastError = err instanceof Error ? err : new Error(String(err))

            if (classification.kind === 'other') {
              throw err
            }
            if (classification.kind === 'server') {
              providerSkippedByServerError = true
              break // out of model loop
            }
            const reason = REASON_FOR_KIND[classification.kind]
            if (reason) rotator.markFailed(stickyKey, reason)
            if (classification.kind !== 'rate_limit') modelExhaustedByRateLimit = false
            // Advance the rotator past sticky key so the while loop below doesn't retry it.
            while (rotator.getCurrent() === stickyKey) rotator.next()
          }
        }

        while (!rotator.isExhausted()) {
          const key = rotator.getCurrent()
          if (key === null) break
          // Skip the sticky key if it was already attempted in the sticky path above.
          if (stickyKey !== null && key === stickyKey) {
            rotator.next()
            continue
          }

          try {
            const value = await fn({
              provider,
              modelId: model,
              apiKey: key,
              attemptIndex: attempts.length
            })
            if (key) rotator.markSuccess(key)
            this.setSticky(originalModelId, provider.id, key)
            attempts.push({ providerId: provider.id, keyHint: keyHint(key) })
            return {
              ok: true,
              value,
              attempts,
              finalProviderId: provider.id,
              finalModel: model,
              finalKey: key
            }
          } catch (err) {
            const classification = this.classifyError(err)
            attempts.push({
              providerId: provider.id,
              keyHint: keyHint(key),
              error: err instanceof Error ? err.message : String(err)
            })
            lastError = err instanceof Error ? err : new Error(String(err))

            if (classification.kind === 'other') {
              logger.debug('Non-fallback error encountered, aborting chain', {
                providerId: provider.id,
                modelId: model,
                status: classification.status,
                message: lastError.message
              })
              throw err
            }

            if (classification.kind === 'server') {
              // 5xx — abandon this provider entirely.
              providerSkippedByServerError = true
              break // inner while
            }

            const reason = REASON_FOR_KIND[classification.kind]
            if (reason && key) rotator.markFailed(key, reason)
            if (classification.kind !== 'rate_limit') modelExhaustedByRateLimit = false
            rotator.next()
          }
        }

        if (providerSkippedByServerError) break // out of model loop
        // Model exhausted. Only continue to the next model if the cause was *purely* 429.
        if (!modelExhaustedByRateLimit) break
        // else: rate-limit caused the exhaustion, try next model in chain.
      }

      // Provider exhausted (or skipped). Clear sticky if it pointed here.
      const currentSticky = this.getSticky(originalModelId)
      if (currentSticky && currentSticky.providerId === provider.id) {
        this.clearSticky(originalModelId)
      }
    }

    return {
      ok: false,
      attempts,
      lastError: lastError ?? new Error('All providers exhausted with no upstream attempts')
    }
  }
}
