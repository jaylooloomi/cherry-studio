import type { RootState } from '@renderer/store'
import type { Provider } from '@renderer/types'

/**
 * Returns providers that participate in the fallback chain, sorted by `fallbackPriority` ascending.
 * Providers with `enabled === false` or `fallbackEnabled === false` are excluded.
 * Providers without an explicit `fallbackPriority` use their array index as priority (kept stable
 * by recording the original index before filtering).
 */
export const selectFallbackProviders = (state: RootState): Provider[] => {
  const list = ((state.llm as { providers?: Provider[] }).providers ?? []) as Provider[]
  return list
    .map((p, idx) => ({ p, prio: p.fallbackPriority ?? idx }))
    .filter(({ p }) => p.enabled !== false && p.fallbackEnabled !== false)
    .sort((a, b) => a.prio - b.prio)
    .map(({ p }) => p)
}

/**
 * Returns the fallback chain for a request that targets `providerId`.
 *
 * Behaviour:
 *  - The requested provider is always first.
 *  - If the requested provider has `fallbackEnabled === false`, the chain only contains the
 *    provider itself (the user explicitly opted-out of fallback for this provider).
 *  - Otherwise, the rest of the chain is `selectFallbackProviders` minus the requested provider.
 *  - Returns an empty array when the requested provider is not found.
 */
export const selectFallbackProvidersForProvider = (state: RootState, providerId: string): Provider[] => {
  const list = ((state.llm as { providers?: Provider[] }).providers ?? []) as Provider[]
  const requested = list.find((p) => p.id === providerId)
  if (!requested) return []
  if (requested.fallbackEnabled === false) return [requested]
  const others = selectFallbackProviders({ llm: { providers: list } } as unknown as RootState).filter(
    (p) => p.id !== providerId
  )
  return [requested, ...others]
}
