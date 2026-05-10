import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    })
  }
}))

// Mock the renderer store import so our test fake is used. The real store has
// side effects on import (redux-persist rehydrate, IPC subscriptions) that we
// don't want pulled into jsdom.
vi.mock('../../store', () => ({ default: { getState: () => ({ llm: { providers: [] } }), subscribe: () => () => {} } }))

import { initApiServerCacheInvalidation } from '../apiServerCacheSync'

/** Minimal Redux-shaped fake we can drive deterministically. */
function makeFakeStore(initialProviders: unknown[]) {
  let providers = initialProviders
  const listeners: Array<() => void> = []
  return {
    getState: () => ({ llm: { providers } }),
    subscribe: (cb: () => void) => {
      listeners.push(cb)
      return () => {
        const idx = listeners.indexOf(cb)
        if (idx !== -1) listeners.splice(idx, 1)
      }
    },
    setProviders(next: unknown[]) {
      providers = next
      for (const l of listeners) l()
    }
  }
}

describe('initApiServerCacheInvalidation', () => {
  it('invokes invalidate when providers reference changes', () => {
    const store = makeFakeStore([{ id: 'a' }])
    const invalidate = vi.fn().mockResolvedValue({ success: true })

    initApiServerCacheInvalidation(store, invalidate)

    store.setProviders([{ id: 'a' }, { id: 'b' }])
    expect(invalidate).toHaveBeenCalledTimes(1)

    store.setProviders([{ id: 'a' }, { id: 'b', enabled: false }])
    expect(invalidate).toHaveBeenCalledTimes(2)
  })

  it('does NOT invoke invalidate when subscribe fires but providers reference is unchanged', () => {
    const store = makeFakeStore([{ id: 'a' }])
    const invalidate = vi.fn().mockResolvedValue({ success: true })

    initApiServerCacheInvalidation(store, invalidate)

    // Manually fire listeners without changing providers (simulating an unrelated
    // slice update like settings.theme).
    const same = store.getState().llm.providers
    store.setProviders(same)
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('swallows invalidate rejections (best-effort optimisation, not correctness)', async () => {
    const store = makeFakeStore([{ id: 'a' }])
    const invalidate = vi.fn().mockRejectedValue(new Error('IPC unavailable'))

    initApiServerCacheInvalidation(store, invalidate)

    // Trigger a change. The catch on the rejected promise should keep the test
    // from emitting an unhandled-rejection.
    store.setProviders([{ id: 'a', enabled: false }])
    await new Promise((r) => setTimeout(r, 0)) // flush microtasks
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it('returns the store unsubscribe so callers can tear down', () => {
    const store = makeFakeStore([])
    const invalidate = vi.fn()
    const unsubscribe = initApiServerCacheInvalidation(store, invalidate)
    expect(typeof unsubscribe).toBe('function')

    // Unsubscribe and verify subsequent changes do NOT trigger invalidate
    unsubscribe()
    store.setProviders([{ id: 'x' }])
    expect(invalidate).not.toHaveBeenCalled()
  })
})
