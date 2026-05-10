/**
 * KeyRotator
 * ----------
 * Cycles through multiple comma-separated API keys configured on a single Provider.
 * On failure (rate limit / forbidden / auth / server error) the offending key is
 * placed on cool-down for a duration that depends on the failure category. Other
 * KeyRotator instances created for the same (provider, model) tuple share cool-down
 * state via a process-global map, so a 429 on one request will steer subsequent
 * requests away from the offending key until its TTL expires.
 *
 * Cool-down scope is `(providerId, modelId, key)`: a 429 on `gpt-4o`'s key1 does NOT
 * also cool down `gpt-4o-mini`'s key1, because the rate limit is enforced per-model
 * by upstream. This enables Layer 2 (same-provider model降級) to retry the same key
 * on a different model without falsely treating it as exhausted.
 *
 * The state is process-local (not persisted). It is reset by `__resetKeyRotatorState`
 * which is intended for tests only.
 */

export enum KeyCooldownReason {
  RateLimit = 'rate_limit', // 60s
  Forbidden = 'forbidden', // 5min
  AuthError = 'auth_error', // 5min
  ServerError = 'server_error' // 30s
}

const COOLDOWN_MS: Record<KeyCooldownReason, number> = {
  [KeyCooldownReason.RateLimit]: 60_000,
  [KeyCooldownReason.Forbidden]: 5 * 60_000,
  [KeyCooldownReason.AuthError]: 5 * 60_000,
  [KeyCooldownReason.ServerError]: 30_000
}

interface CooldownState {
  expiresAt: number
  reason: KeyCooldownReason
}

// process-global state: `${providerId}:${modelId}` -> Map<key, CooldownState>
const cooldownMap: Map<string, Map<string, CooldownState>> = new Map()

const scopeKey = (providerId: string, modelId: string): string => `${providerId}::${modelId}`

/**
 * Remove cool-down entries whose TTL has expired from the given scope. Callers
 * should call this on writes (markFailed) so long-running processes do not
 * accumulate orphan entries from removed providers/models.
 */
function sweepExpiredCooldowns(scope: string): void {
  const inner = cooldownMap.get(scope)
  if (!inner) return
  const now = Date.now()
  for (const [key, state] of inner) {
    if (state.expiresAt <= now) inner.delete(key)
  }
  if (inner.size === 0) cooldownMap.delete(scope)
}

export class KeyRotator {
  private readonly keys: string[]
  private cursor = 0
  private readonly scope: string

  constructor(
    private readonly providerId: string,
    private readonly modelId: string,
    apiKey: string | undefined
  ) {
    this.scope = scopeKey(providerId, modelId)
    if (!apiKey || apiKey.trim() === '') {
      // No auth needed. We keep a single empty key so getCurrent returns '' (sentinel
      // meaning "no auth header"). This is distinct from "exhausted" (`null`).
      this.keys = ['']
      return
    }
    this.keys = apiKey
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
    // Skip leading cooled-down keys so getCurrent points at the first usable key.
    while (this.cursor < this.keys.length && this.isCoolingDown(this.keys[this.cursor])) {
      this.cursor++
    }
  }

  getCurrent(): string | null {
    if (this.keys.length === 0) return null
    if (this.keys.length === 1 && this.keys[0] === '') return ''
    // Skip past keys that are now cooling down (they may have been marked failed
    // after construction, or may have just expired and become usable again).
    while (this.cursor < this.keys.length && this.isCoolingDown(this.keys[this.cursor])) {
      this.cursor++
    }
    if (this.cursor >= this.keys.length) return null
    return this.keys[this.cursor]
  }

  next(): string | null {
    if (this.keys.length === 1 && this.keys[0] === '') return null
    this.cursor++
    while (this.cursor < this.keys.length && this.isCoolingDown(this.keys[this.cursor])) {
      this.cursor++
    }
    return this.getCurrent()
  }

  markFailed(key: string, reason: KeyCooldownReason): void {
    if (!key) return
    const inner = cooldownMap.get(this.scope) ?? new Map<string, CooldownState>()
    inner.set(key, { expiresAt: Date.now() + COOLDOWN_MS[reason], reason })
    cooldownMap.set(this.scope, inner)
    // Bounded-cost GC: opportunistically purge expired entries from this scope on
    // every write. Prevents unbounded growth when providers/models are removed
    // from settings — their old cool-down entries would otherwise linger forever
    // because no future read paths would touch the scope. Cost: O(n) over keys
    // in this scope per failure, which is tiny in practice.
    sweepExpiredCooldowns(this.scope)
  }

  markSuccess(key: string): void {
    cooldownMap.get(this.scope)?.delete(key)
  }

  isExhausted(): boolean {
    return this.getCurrent() === null
  }

  /**
   * Returns the list of keys this rotator was constructed with (for debugging / metrics).
   */
  getAllKeys(): readonly string[] {
    return this.keys
  }

  /**
   * Returns the (providerId, modelId) tuple this rotator was constructed for.
   * Useful for debugging / metrics.
   */
  getScope(): { providerId: string; modelId: string } {
    return { providerId: this.providerId, modelId: this.modelId }
  }

  private isCoolingDown(key: string): boolean {
    const inner = cooldownMap.get(this.scope)
    if (!inner) return false
    const state = inner.get(key)
    if (!state) return false
    if (state.expiresAt <= Date.now()) {
      inner.delete(key)
      return false
    }
    return true
  }
}

/**
 * Test helper. Clears all process-global cooldown state.
 * Do NOT call from production code paths.
 */
export const __resetKeyRotatorState = (): void => {
  cooldownMap.clear()
}
