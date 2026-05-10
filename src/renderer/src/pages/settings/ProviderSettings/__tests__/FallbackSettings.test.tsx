import { configureStore } from '@reduxjs/toolkit'
import llmReducer from '@renderer/store/llm'
import type { Provider } from '@renderer/types'
import { fireEvent, render, screen } from '@testing-library/react'
import { Provider as ReduxProvider } from 'react-redux'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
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

  it('omits providers where enabled === false but KEEPS fallbackEnabled === false visible', () => {
    // fallbackEnabled === false providers must remain visible so the user can toggle the
    // switch back on; they are excluded from the runtime chain via a separate selector.
    renderWithStore([
      makeProvider({ id: 'a' }),
      makeProvider({ id: 'b', enabled: false }),
      makeProvider({ id: 'c', fallbackEnabled: false })
    ])
    expect(screen.queryByTestId('fallback-row-a')).toBeTruthy()
    expect(screen.queryByTestId('fallback-row-b')).toBeNull()
    expect(screen.queryByTestId('fallback-row-c')).toBeTruthy()
  })

  it('toggling fallbackEnabled dispatches updateProviderFallback', () => {
    const { store } = renderWithStore([makeProvider({ id: 'a' }), makeProvider({ id: 'b' })])
    // Antd's Switch renders the role="switch" button as the testid root in most setups,
    // but to be robust we look for any `button` inside the wrapper or fall back to the
    // wrapper itself.
    const wrapper = screen.getByTestId('fallback-toggle-a')
    const target = wrapper.querySelector('button') ?? wrapper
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

describe('FallbackSettings — Layer 2 model fallback chain editor', () => {
  const providerWithModels = (overrides: Partial<Provider> = {}): Provider =>
    ({
      id: 'a',
      type: 'openai',
      name: 'A',
      apiKey: 'k',
      apiHost: 'https://a',
      models: [
        { id: 'gpt-4o', name: 'GPT-4o', provider: 'a' } as any,
        { id: 'gpt-4o-mini', name: 'GPT-4o-mini', provider: 'a' } as any,
        { id: 'gpt-3.5', name: 'GPT-3.5', provider: 'a' } as any
      ],
      enabled: true,
      ...overrides
    }) as Provider

  it('chain editor is collapsed by default; expands when toggled', () => {
    renderWithStore([providerWithModels()])
    expect(screen.queryByTestId('fallback-chain-editor-a')).toBeNull()
    fireEvent.click(screen.getByTestId('fallback-chain-toggle-a'))
    expect(screen.getByTestId('fallback-chain-editor-a')).toBeTruthy()
  })

  it('shows empty state when no chain configured', () => {
    renderWithStore([providerWithModels()])
    fireEvent.click(screen.getByTestId('fallback-chain-toggle-a'))
    expect(screen.getByText(/No fallback models set/i)).toBeTruthy()
  })

  it('renders the existing chain in order', () => {
    renderWithStore([providerWithModels({ modelFallbackChain: ['gpt-4o-mini', 'gpt-3.5'] })])
    fireEvent.click(screen.getByTestId('fallback-chain-toggle-a'))
    expect(screen.getByTestId('fallback-chain-item-a-gpt-4o-mini')).toBeTruthy()
    expect(screen.getByTestId('fallback-chain-item-a-gpt-3.5')).toBeTruthy()
    // Index labels 1 and 2
    const list = screen.getByTestId('fallback-chain-list-a')
    expect(list.textContent).toMatch(/1.*gpt-4o-mini.*2.*gpt-3\.5/s)
  })

  it('removes a chain item when × clicked', () => {
    const { store } = renderWithStore([providerWithModels({ modelFallbackChain: ['gpt-4o-mini', 'gpt-3.5'] })])
    fireEvent.click(screen.getByTestId('fallback-chain-toggle-a'))
    fireEvent.click(screen.getByTestId('fallback-chain-remove-a-gpt-4o-mini'))
    const a = store.getState().llm.providers.find((p: Provider) => p.id === 'a')
    expect(a?.modelFallbackChain).toEqual(['gpt-3.5'])
  })

  it('moves a chain item down with the arrow', () => {
    const { store } = renderWithStore([providerWithModels({ modelFallbackChain: ['gpt-4o-mini', 'gpt-3.5'] })])
    fireEvent.click(screen.getByTestId('fallback-chain-toggle-a'))
    fireEvent.click(screen.getByTestId('fallback-chain-down-a-gpt-4o-mini'))
    const a = store.getState().llm.providers.find((p: Provider) => p.id === 'a')
    expect(a?.modelFallbackChain).toEqual(['gpt-3.5', 'gpt-4o-mini'])
  })

  it('badge count reflects chain length on the toggle button', () => {
    renderWithStore([providerWithModels({ modelFallbackChain: ['gpt-4o-mini', 'gpt-3.5'] })])
    const toggle = screen.getByTestId('fallback-chain-toggle-a')
    expect(toggle.textContent).toMatch(/2/)
  })
})
