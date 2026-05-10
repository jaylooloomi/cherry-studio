import { loggerService } from '@logger'

import storeDefault from '../store'

const logger = loggerService.withContext('apiServerCacheInvalidation')

/**
 * Minimal contract this subscriber needs from a store. Matches Redux's API but lets
 * tests pass a fake store without pulling Redux Toolkit into jsdom.
 */
export interface ProvidersStoreLike<P> {
  getState(): { llm: { providers: P } }
  subscribe(listener: () => void): () => void
}

/**
 * Subscribe to LLM-provider-list changes and tell the main process to drop its
 * 10s provider cache so the API server picks up Redux mutations immediately.
 *
 * Reference equality (`prev !== next`) is sufficient because Redux Toolkit /
 * Immer return a fresh `providers` array on any mutation. The first subscribe
 * fire after redux-persist rehydrate causes one harmless invalidate.
 *
 * `invalidate` defaults to the IPC bridge but can be overridden in tests; same
 * for `store`.
 *
 * @returns the unsubscribe function from the store.
 */
export function initApiServerCacheInvalidation<P>(
  store: ProvidersStoreLike<P> = storeDefault as unknown as ProvidersStoreLike<P>,
  invalidate: () => Promise<unknown> = defaultInvalidate
): () => void {
  let prevProviders = store.getState().llm.providers
  return store.subscribe(() => {
    const next = store.getState().llm.providers
    if (next === prevProviders) return
    prevProviders = next
    invalidate().catch((err: unknown) => {
      logger.debug('Failed to invalidate API-server provider cache', {
        error: err instanceof Error ? err.message : String(err)
      })
    })
  })
}

function defaultInvalidate(): Promise<unknown> {
  return window.api?.apiServer?.invalidateProvidersCache?.() ?? Promise.resolve()
}
