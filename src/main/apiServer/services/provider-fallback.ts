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
 *  - Server (5xx) errors here are always treated as fallback-worthy. The plan
 *    mentions a "first 5xx is free" optimisation; we keep the simpler version
 *    (cool-down on every 5xx) to avoid extra global state per (provider,key).
 *    The simplification is documented in PROGRESS.md.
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
  finalKey: string
}

export interface FallbackFailure {
  ok: false
  attempts: AttemptRecord[]
  lastError: Error
}

export type FallbackResult<T> = FallbackSuccess<T> | FallbackFailure

export type ExecuteFn<T> = (ctx: FallbackAttemptContext) => Promise<T>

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
   * Main entrypoint. Walks `chain` until either `fn` resolves or every provider/key has been
   * exhausted (or a non-fallback error is encountered, which is rethrown).
   *
   * @param chain Already-sorted provider list. The first entry is treated as the "primary"
   *              provider (uses `originalModelId`); subsequent entries use `provider.fallbackModel`
   *              if present, otherwise `originalModelId`.
   * @param originalModelId Model id (without provider prefix) the user requested.
   * @param fn Callback that performs the actual upstream call.
   *
   * @throws The original error if it's not classified as fallback-worthy (e.g. 400 bad request).
   */
  async execute<T>(chain: Provider[], originalModelId: string, fn: ExecuteFn<T>): Promise<FallbackResult<T>> {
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

    for (let providerIdx = 0; providerIdx < orderedChain.length; providerIdx++) {
      const provider = orderedChain[providerIdx]
      // The first entry of the *originally requested* chain uses the user's model id; any other
      // provider falls back to its configured fallbackModel (when set), else originalModelId.
      // Identifying "primary": the first entry in the un-reordered chain.
      const isPrimary = chain[0] && chain[0].id === provider.id
      const modelOnThisProvider = isPrimary ? originalModelId : (provider.fallbackModel ?? originalModelId)

      const rotator = new KeyRotator(provider.id, provider.apiKey)

      // If we have a sticky entry that points to this provider, prefer the sticky key first.
      // We do this by checking the rotator's first usable key — if it differs from sticky.key
      // and the sticky.key is still configured, just call fn directly with sticky.key first.
      let stickyKeyTried = false
      if (sticky && sticky.providerId === provider.id && provider.apiKey?.includes(sticky.key)) {
        const stickyKey = sticky.key
        try {
          const value = await fn({
            provider,
            modelId: modelOnThisProvider,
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
            finalKey: stickyKey
          }
        } catch (err) {
          stickyKeyTried = true
          const classification = this.classifyError(err)
          attempts.push({
            providerId: provider.id,
            keyHint: keyHint(stickyKey),
            error: err instanceof Error ? err.message : String(err)
          })
          // Sticky key failed — clear sticky entry and continue with the rotator chain.
          this.clearSticky(originalModelId)
          if (classification.kind === 'other') {
            // Non-fallback error: rethrow.
            throw err
          }
          const reason = REASON_FOR_KIND[classification.kind]
          if (reason) rotator.markFailed(stickyKey, reason)
          // Advance the rotator past the sticky key so we don't double-try it.
          while (rotator.getCurrent() === stickyKey) {
            rotator.next()
          }
          lastError = err instanceof Error ? err : new Error(String(err))
        }
      }

      while (!rotator.isExhausted()) {
        const key = rotator.getCurrent()
        if (key === null) break
        // Avoid re-trying the sticky key in this rotator pass.
        if (stickyKeyTried && sticky && key === sticky.key) {
          rotator.next()
          continue
        }

        try {
          const value = await fn({ provider, modelId: modelOnThisProvider, apiKey: key, attemptIndex: attempts.length })
          if (key) rotator.markSuccess(key)
          this.setSticky(originalModelId, provider.id, key)
          attempts.push({ providerId: provider.id, keyHint: keyHint(key) })
          return {
            ok: true,
            value,
            attempts,
            finalProviderId: provider.id,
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
            // Not a fallback-trigger error — abort the chain.
            logger.debug('Non-fallback error encountered, aborting chain', {
              providerId: provider.id,
              status: classification.status,
              message: lastError.message
            })
            throw err
          }

          const reason = REASON_FOR_KIND[classification.kind]
          if (reason && key) rotator.markFailed(key, reason)
          rotator.next()
        }
      }

      // Provider exhausted; clear sticky if it pointed here.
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
