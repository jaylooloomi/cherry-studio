import { configureStore } from '@reduxjs/toolkit'
import { fireEvent, render, screen } from '@testing-library/react'
import type { Provider } from '@renderer/types'
import { Provider as ReduxProvider } from 'react-redux'
import { describe, expect, it, vi } from 'vitest'

import llmReducer from '@renderer/store/llm'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, fallback?: string) => fallback ?? _key
    })
  }
})

vi.mock('@renderer/components/ProviderAvatar', () => ({
  ProviderAvatar: ({ provider }: { provider: Provider }) => (
    <span data-testid={`avatar-${provider.id}`}>{provider.id}</span>
  )
}))

import FallbackSettings from '../FallbackSettings'

const makeProvider = (overrides: Partial<Provider> = {}): Provider =>
  ({
    id: 'test',
    type: 'openai',
    name: 'Test',
    apiKey: 'k',
    apiHost: 'https://x',
    models: [],
    enabled: true,
    ...overrides
  }) as Provider

const renderWithStore = (providers: Provider[]) => {
  const store = configureStore({
    reducer: { llm: llmReducer },
    preloadedState: {
      llm: {
        providers,
        defaultModel: { id: 'm', name: 'm', provider: 'p' } as any,
        topicNamingModel: { id: 'm', name: 'm', provider: 'p' } as any,
        quickModel: { id: 'm', name: 'm', provider: 'p' } as any,
        translateModel: { id: 'm', name: 'm', provider: 'p' } as any,
        quickAssistantId: '',
        settings: {
          ollama: { keepAliveTime: 0 },
          lmstudio: { keepAliveTime: 0 },
          gpustack: { keepAliveTime: 0 },
          vertexai: { serviceAccount: { privateKey: '', clientEmail: '' }, projectId: '', location: '' },
          awsBedrock: { authType: 'iam', accessKeyId: '', secretAccessKey: '', apiKey: '', region: '' },
          cherryIn: { accessToken: '', refreshToken: '' }
        }
      } as any
    }
  })
  return {
    store,
    ...render(
      <ReduxProvider store={store}>
        <FallbackSettings />
      </ReduxProvider>
    )
  }
}

describe('FallbackSettings', () => {
  it('renders all enabled providers in priority order', () => {
    renderWithStore([
      makeProvider({ id: 'a', name: 'Alpha', fallbackPriority: 2 }),
      makeProvider({ id: 'b', name: 'Bravo', fallbackPriority: 1 }),
      makeProvider({ id: 'c', name: 'Charlie' }) // undefined → array index 2
    ])

    const list = screen.getByTestId('fallback-provider-list')
    const rows = list.querySelectorAll('[data-testid^="fallback-row-"]')
    expect(rows).toHaveLength(3)
    // Order should be b, a, c (priorities 1, 2, then undefined→idx 2)
    expect(rows[0].getAttribute('data-testid')).toBe('fallback-row-b')
    expect(rows[1].getAttribute('data-testid')).toBe('fallback-row-a')
    expect(rows[2].getAttribute('data-testid')).toBe('fallback-row-c')
  })

  it('omits disabled providers', () => {
    renderWithStore([
      makeProvider({ id: 'a' }),
      makeProvider({ id: 'b', enabled: false }),
      makeProvider({ id: 'c', fallbackEnabled: false })
    ])
    expect(screen.queryByTestId('fallback-row-a')).toBeTruthy()
    expect(screen.queryByTestId('fallback-row-b')).toBeNull()
    expect(screen.queryByTestId('fallback-row-c')).toBeNull()
  })

  it('toggling fallbackEnabled dispatches updateProviderFallback', () => {
    const { store } = renderWithStore([makeProvider({ id: 'a' }), makeProvider({ id: 'b' })])
    // Antd's Switch renders the role="switch" button as the testid root in most setups,
    // but to be robust we look for any `button` inside the wrapper or fall back to the
    // wrapper itself.
    const wrapper = screen.getByTestId('fallback-toggle-a')
    const target = (wrapper.querySelector('button') ?? wrapper) as HTMLElement
    fireEvent.click(target)
    const stateProviders = store.getState().llm.providers
    const a = stateProviders.find((p: Provider) => p.id === 'a')
    expect(a?.fallbackEnabled).toBe(false)
  })

  it('moving a provider down dispatches reorderFallbackPriority', () => {
    const { store } = renderWithStore([
      makeProvider({ id: 'a', fallbackPriority: 0 }),
      makeProvider({ id: 'b', fallbackPriority: 1 })
    ])
    const downA = screen.getByTestId('fallback-down-a')
    fireEvent.click(downA)
    const sp = store.getState().llm.providers
    const a = sp.find((p: Provider) => p.id === 'a')
    const b = sp.find((p: Provider) => p.id === 'b')
    // After move: b first (idx 0), a second (idx 1)
    expect(b?.fallbackPriority).toBe(0)
    expect(a?.fallbackPriority).toBe(1)
  })

  it('shows empty state when no eligible providers', () => {
    renderWithStore([])
    expect(screen.getByText(/No providers available/i)).toBeTruthy()
  })
})
