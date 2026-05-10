import { configureStore } from '@reduxjs/toolkit'
import type { Provider } from '@renderer/types'
import { describe, expect, it } from 'vitest'

import llmReducer, {
  addProvider,
  reorderFallbackPriority,
  updateProviderFallback,
  updateProviderModelFallbackChain
} from '../llm'
import {
  selectFallbackProviders,
  selectFallbackProvidersForProvider,
  selectFallbackUIProviders
} from '../selectors/llm'

const makeProvider = (overrides: Partial<Provider> = {}): Provider =>
  ({
    id: 'test-' + Math.random(),
    type: 'openai',
    name: 'Test',
    apiKey: 'k1',
    apiHost: 'https://example.com',
    models: [],
    enabled: true,
    ...overrides
  }) as Provider

describe('LLM slice — fallback fields', () => {
  it('updateProviderFallback sets fallbackEnabled / fallbackPriority / fallbackModel', () => {
    const store = configureStore({ reducer: { llm: llmReducer } })
    const p = makeProvider({ id: 'p1' })
    store.dispatch(addProvider(p))
    store.dispatch(
      updateProviderFallback({
        id: 'p1',
        fallbackEnabled: true,
        fallbackPriority: 5,
        fallbackModel: 'gpt-4o'
      })
    )
    const state = store.getState() as any
    const p1 = state.llm.providers.find((x: Provider) => x.id === 'p1')
    expect(p1?.fallbackEnabled).toBe(true)
    expect(p1?.fallbackPriority).toBe(5)
    expect(p1?.fallbackModel).toBe('gpt-4o')
  })

  it('updateProviderModelFallbackChain sets the chain', () => {
    const store = configureStore({ reducer: { llm: llmReducer } })
    store.dispatch(addProvider(makeProvider({ id: 'p1' })))
    store.dispatch(
      updateProviderModelFallbackChain({
        id: 'p1',
        modelFallbackChain: ['gpt-4o-mini', 'gpt-3.5-turbo']
      })
    )
    const state = store.getState() as any
    const p1 = state.llm.providers.find((x: Provider) => x.id === 'p1')
    expect(p1?.modelFallbackChain).toEqual(['gpt-4o-mini', 'gpt-3.5-turbo'])
  })

  it('updateProviderModelFallbackChain on unknown id is no-op', () => {
    const store = configureStore({ reducer: { llm: llmReducer } })
    store.dispatch(updateProviderModelFallbackChain({ id: 'nope', modelFallbackChain: ['x'] }))
    const state = store.getState() as any
    expect(state.llm.providers.find((p: Provider) => p.id === 'nope')).toBeUndefined()
  })

  it('updateProviderModelFallbackChain replaces (not merges) the chain', () => {
    const store = configureStore({ reducer: { llm: llmReducer } })
    store.dispatch(addProvider(makeProvider({ id: 'p1', modelFallbackChain: ['old1', 'old2'] })))
    store.dispatch(
      updateProviderModelFallbackChain({
        id: 'p1',
        modelFallbackChain: ['new1']
      })
    )
    const state = store.getState() as any
    const p1 = state.llm.providers.find((x: Provider) => x.id === 'p1')
    expect(p1?.modelFallbackChain).toEqual(['new1'])
  })

  it('reorderFallbackPriority sets priority based on order in payload list', () => {
    const store = configureStore({ reducer: { llm: llmReducer } })
    store.dispatch(addProvider(makeProvider({ id: 'p1' })))
    store.dispatch(addProvider(makeProvider({ id: 'p2' })))
    store.dispatch(addProvider(makeProvider({ id: 'p3' })))
    store.dispatch(reorderFallbackPriority(['p3', 'p1', 'p2']))
    const state = store.getState() as any
    const map = Object.fromEntries(state.llm.providers.map((p: Provider) => [p.id, p.fallbackPriority]))
    expect(map.p3).toBe(0)
    expect(map.p1).toBe(1)
    expect(map.p2).toBe(2)
  })
})

describe('selectFallbackProviders (runtime)', () => {
  it('returns enabled+fallbackEnabled providers sorted by fallbackPriority ascending; undefined uses array index', () => {
    const state: any = {
      llm: {
        providers: [
          makeProvider({ id: 'a', fallbackPriority: 2 }),
          makeProvider({ id: 'b', fallbackPriority: 1 }),
          makeProvider({ id: 'c' }), // undefined → array index 2
          makeProvider({ id: 'd', enabled: false }),
          makeProvider({ id: 'e', fallbackEnabled: false })
        ]
      }
    }
    const result = selectFallbackProviders(state)
    expect(result.map((p) => p.id)).toEqual(['b', 'a', 'c'])
  })
})

describe('selectFallbackUIProviders (settings page list)', () => {
  it('omits enabled === false but KEEPS fallbackEnabled === false (so user can toggle it back)', () => {
    const state: any = {
      llm: {
        providers: [
          makeProvider({ id: 'a', fallbackPriority: 2 }),
          makeProvider({ id: 'b', fallbackPriority: 1 }),
          makeProvider({ id: 'c' }),
          makeProvider({ id: 'd', enabled: false }),
          makeProvider({ id: 'e', fallbackEnabled: false })
        ]
      }
    }
    const result = selectFallbackUIProviders(state)
    // 'd' (enabled:false) excluded; 'e' (fallbackEnabled:false) still listed.
    expect(result.map((p) => p.id)).toEqual(['b', 'a', 'c', 'e'])
  })
})

describe('selectFallbackProvidersForProvider', () => {
  it('puts the requested provider first, then the rest in priority order', () => {
    const state: any = {
      llm: {
        providers: [
          makeProvider({ id: 'a', fallbackPriority: 2 }),
          makeProvider({ id: 'b', fallbackPriority: 1 }),
          makeProvider({ id: 'c', fallbackPriority: 3 })
        ]
      }
    }
    const result = selectFallbackProvidersForProvider(state, 'a')
    expect(result.map((p) => p.id)).toEqual(['a', 'b', 'c'])
  })

  it('falls through to priority order when requested provider has fallback disabled', () => {
    const state: any = {
      llm: {
        providers: [
          makeProvider({ id: 'a', fallbackEnabled: false }),
          makeProvider({ id: 'b', fallbackPriority: 1 }),
          makeProvider({ id: 'c', fallbackPriority: 2 })
        ]
      }
    }
    const result = selectFallbackProvidersForProvider(state, 'a')
    // 'a' fallback disabled → only used as primary, no chain after it
    expect(result.map((p) => p.id)).toEqual(['a'])
  })

  it('returns empty array when provider not found', () => {
    const state: any = {
      llm: {
        providers: [makeProvider({ id: 'a' })]
      }
    }
    const result = selectFallbackProvidersForProvider(state, 'unknown')
    expect(result).toEqual([])
  })
})
