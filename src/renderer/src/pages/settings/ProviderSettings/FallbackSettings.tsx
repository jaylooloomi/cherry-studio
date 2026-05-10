import { ProviderAvatar } from '@renderer/components/ProviderAvatar'
import { useAppDispatch, useAppSelector } from '@renderer/store'
import { reorderFallbackPriority, updateProviderFallback, updateProviderModelFallbackChain } from '@renderer/store/llm'
import { selectFallbackUIProviders } from '@renderer/store/selectors/llm'
import type { Provider } from '@renderer/types'
import { Button, Card, Empty, Select, Switch, Tag } from 'antd'
import { ChevronDown, ChevronUp, GripVertical, ListOrdered, Plus, X } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

/**
 * Fallback Settings panel.
 *
 * Lists providers that participate in the fallback chain and lets the user:
 *  - Reorder priority (move up / move down — simple buttons; no drag library
 *    required, keeps the test surface tiny while delivering the same UX
 *    outcome).
 *  - Toggle `fallbackEnabled` per provider.
 *  - Pick a `fallbackModel` from the provider's model list.
 *
 * The component is intentionally light on chrome so it can be embedded as a
 * route or a tab. All state lives in the Redux store; the component is
 * effectively a controlled form over the existing `llm` slice.
 */
const FallbackSettings: FC = () => {
  const { t } = useTranslation()
  const dispatch = useAppDispatch()
  const providers = useAppSelector(selectFallbackUIProviders)
  // Snapshot the current ordered ids so move-up / move-down can swap them.
  const orderedIds = useMemo(() => providers.map((p) => p.id), [providers])

  // Tell main process to drop its 10s provider-list cache so the next /v1/* request
  // picks up the change immediately instead of using stale data. Best-effort — if
  // the IPC isn't available (e.g. in test/jsdom env) we silently skip.
  const invalidateApiServerCache = useCallback(() => {
    window.api?.apiServer?.invalidateProvidersCache?.().catch(() => {
      /* swallow — invalidation is an optimisation, not a correctness requirement */
    })
  }, [])

  const handleMove = useCallback(
    (id: string, direction: -1 | 1) => {
      const idx = orderedIds.indexOf(id)
      if (idx === -1) return
      const target = idx + direction
      if (target < 0 || target >= orderedIds.length) return
      const next = [...orderedIds]
      ;[next[idx], next[target]] = [next[target], next[idx]]
      dispatch(reorderFallbackPriority(next))
      invalidateApiServerCache()
    },
    [orderedIds, dispatch, invalidateApiServerCache]
  )

  const handleToggle = useCallback(
    (id: string, enabled: boolean) => {
      dispatch(updateProviderFallback({ id, fallbackEnabled: enabled }))
      invalidateApiServerCache()
    },
    [dispatch, invalidateApiServerCache]
  )

  const handleModelChange = useCallback(
    (id: string, model: string | undefined) => {
      dispatch(updateProviderFallback({ id, fallbackModel: model }))
      invalidateApiServerCache()
    },
    [dispatch, invalidateApiServerCache]
  )

  const handleChainChange = useCallback(
    (id: string, chain: string[]) => {
      dispatch(updateProviderModelFallbackChain({ id, modelFallbackChain: chain }))
      invalidateApiServerCache()
    },
    [dispatch, invalidateApiServerCache]
  )

  if (providers.length === 0) {
    return (
      <Container>
        <Empty description={t('settings.provider.fallback.no_providers', 'No providers available for fallback')} />
      </Container>
    )
  }

  return (
    <Container>
      <Header>
        <Title>{t('settings.provider.fallback.title', 'Provider Fallback')}</Title>
        <Description>
          {t(
            'settings.provider.fallback.description',
            'When a provider returns a rate-limit or error, requests are retried through the providers below in order.'
          )}
        </Description>
      </Header>
      <List role="list" data-testid="fallback-provider-list">
        {providers.map((p, idx) => (
          <ProviderRow
            key={p.id}
            provider={p}
            isFirst={idx === 0}
            isLast={idx === providers.length - 1}
            onMove={handleMove}
            onToggle={handleToggle}
            onModelChange={handleModelChange}
            onChainChange={handleChainChange}
          />
        ))}
      </List>
    </Container>
  )
}

interface ProviderRowProps {
  provider: Provider
  isFirst: boolean
  isLast: boolean
  onMove: (id: string, direction: -1 | 1) => void
  onToggle: (id: string, enabled: boolean) => void
  onModelChange: (id: string, model: string | undefined) => void
  onChainChange: (id: string, chain: string[]) => void
}

const ProviderRow: FC<ProviderRowProps> = ({
  provider,
  isFirst,
  isLast,
  onMove,
  onToggle,
  onModelChange,
  onChainChange
}) => {
  const { t } = useTranslation()
  const fallbackEnabled = provider.fallbackEnabled !== false
  const modelOptions = useMemo(
    () => (provider.models ?? []).map((m) => ({ label: m.name || m.id, value: m.id })),
    [provider.models]
  )
  const [chainExpanded, setChainExpanded] = useState(false)
  const chain = useMemo(() => provider.modelFallbackChain ?? [], [provider.modelFallbackChain])
  const availableForChain = useMemo(
    () =>
      (provider.models ?? []).filter((m) => !chain.includes(m.id)).map((m) => ({ label: m.name || m.id, value: m.id })),
    [provider.models, chain]
  )

  const moveChainItem = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= chain.length) return
    const next = [...chain]
    ;[next[index], next[target]] = [next[target], next[index]]
    onChainChange(provider.id, next)
  }

  const removeChainItem = (modelId: string) => {
    onChainChange(
      provider.id,
      chain.filter((m) => m !== modelId)
    )
  }

  const addChainItem = (modelId: string) => {
    if (!modelId || chain.includes(modelId)) return
    onChainChange(provider.id, [...chain, modelId])
  }

  return (
    <RowWrapper data-testid={`fallback-row-${provider.id}`} role="listitem">
      <Row>
        <DragHandle aria-hidden="true">
          <GripVertical size={16} />
        </DragHandle>
        <MoveButtons>
          <MoveButton
            type="button"
            aria-label={t('settings.provider.fallback.move_up', 'Move up')}
            disabled={isFirst}
            onClick={() => onMove(provider.id, -1)}
            data-testid={`fallback-up-${provider.id}`}>
            <ChevronUp size={14} />
          </MoveButton>
          <MoveButton
            type="button"
            aria-label={t('settings.provider.fallback.move_down', 'Move down')}
            disabled={isLast}
            onClick={() => onMove(provider.id, 1)}
            data-testid={`fallback-down-${provider.id}`}>
            <ChevronDown size={14} />
          </MoveButton>
        </MoveButtons>
        <ProviderAvatar provider={provider} size={28} />
        <ProviderName>{provider.name || provider.id}</ProviderName>
        <ModelPicker>
          <Select
            allowClear
            size="small"
            style={{ minWidth: 200 }}
            placeholder={t('settings.provider.fallback.model_placeholder', 'Use original model')}
            value={provider.fallbackModel}
            options={modelOptions}
            onChange={(val) => onModelChange(provider.id, val ?? undefined)}
            data-testid={`fallback-model-${provider.id}`}
          />
        </ModelPicker>
        <ChainToggle
          type="button"
          aria-label={t('settings.provider.fallback.model_chain.title', 'Model fallback chain')}
          aria-expanded={chainExpanded}
          onClick={() => setChainExpanded((v) => !v)}
          data-testid={`fallback-chain-toggle-${provider.id}`}>
          <ListOrdered size={14} />
          {chain.length > 0 && <ChainBadge>{chain.length}</ChainBadge>}
        </ChainToggle>
        <ToggleWrap>
          <Switch
            checked={fallbackEnabled}
            onChange={(checked) => onToggle(provider.id, checked)}
            data-testid={`fallback-toggle-${provider.id}`}
          />
        </ToggleWrap>
      </Row>
      {chainExpanded && (
        <ChainEditor data-testid={`fallback-chain-editor-${provider.id}`}>
          <ChainHeader>
            {t('settings.provider.fallback.model_chain.title', 'Model fallback chain')}
            <ChainHint>
              {t(
                'settings.provider.fallback.model_chain.description',
                'Try these models on this provider (in order) if the requested model is rate-limited.'
              )}
            </ChainHint>
          </ChainHeader>
          {chain.length === 0 ? (
            <ChainEmpty>{t('settings.provider.fallback.model_chain.empty', 'No fallback models set.')}</ChainEmpty>
          ) : (
            <ChainList data-testid={`fallback-chain-list-${provider.id}`}>
              {chain.map((modelId, idx) => (
                <ChainItem key={modelId} data-testid={`fallback-chain-item-${provider.id}-${modelId}`}>
                  <ChainIndex>{idx + 1}</ChainIndex>
                  <Tag>{modelId}</Tag>
                  <ChainItemActions>
                    <ChainItemBtn
                      type="button"
                      aria-label={t('settings.provider.fallback.move_up', 'Move up')}
                      disabled={idx === 0}
                      onClick={() => moveChainItem(idx, -1)}
                      data-testid={`fallback-chain-up-${provider.id}-${modelId}`}>
                      <ChevronUp size={12} />
                    </ChainItemBtn>
                    <ChainItemBtn
                      type="button"
                      aria-label={t('settings.provider.fallback.move_down', 'Move down')}
                      disabled={idx === chain.length - 1}
                      onClick={() => moveChainItem(idx, 1)}
                      data-testid={`fallback-chain-down-${provider.id}-${modelId}`}>
                      <ChevronDown size={12} />
                    </ChainItemBtn>
                    <ChainItemBtn
                      type="button"
                      aria-label={t('settings.provider.fallback.model_chain.remove', 'Remove')}
                      onClick={() => removeChainItem(modelId)}
                      data-testid={`fallback-chain-remove-${provider.id}-${modelId}`}>
                      <X size={12} />
                    </ChainItemBtn>
                  </ChainItemActions>
                </ChainItem>
              ))}
            </ChainList>
          )}
          <ChainAdd>
            <Select
              size="small"
              style={{ minWidth: 220 }}
              placeholder={t('settings.provider.fallback.model_chain.add_placeholder', 'Add a fallback model')}
              value={undefined}
              options={availableForChain}
              disabled={availableForChain.length === 0}
              onChange={(val) => val && addChainItem(val)}
              data-testid={`fallback-chain-add-select-${provider.id}`}
            />
            <Button size="small" type="text" icon={<Plus size={14} />} disabled aria-hidden="true">
              {t('settings.provider.fallback.model_chain.add', 'Add')}
            </Button>
          </ChainAdd>
        </ChainEditor>
      )}
    </RowWrapper>
  )
}

const Container = styled(Card)`
  margin: 16px;
`

const Header = styled.div`
  margin-bottom: 16px;
`

const Title = styled.h2`
  font-size: 18px;
  margin: 0 0 4px 0;
`

const Description = styled.p`
  color: var(--color-text-3, #888);
  margin: 0;
  font-size: 13px;
`

const List = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
`

const RowWrapper = styled.div`
  display: flex;
  flex-direction: column;
  border: 1px solid var(--color-border, #e5e7eb);
  border-radius: 6px;
  background: var(--color-background-soft, #fafafa);
  overflow: hidden;
`

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px;
`

const ChainEditor = styled.div`
  border-top: 1px dashed var(--color-border, #e5e7eb);
  padding: 12px 14px 14px 14px;
  background: var(--color-background, #fff);
  display: flex;
  flex-direction: column;
  gap: 10px;
`

const ChainHeader = styled.div`
  display: flex;
  align-items: baseline;
  gap: 12px;
  font-weight: 500;
  font-size: 13px;
`

const ChainHint = styled.span`
  color: var(--color-text-3, #888);
  font-weight: 400;
  font-size: 12px;
`

const ChainEmpty = styled.div`
  color: var(--color-text-3, #888);
  font-size: 12px;
  padding: 4px 0;
`

const ChainList = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
`

const ChainItem = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
`

const ChainIndex = styled.span`
  color: var(--color-text-3, #888);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  min-width: 18px;
`

const ChainItemActions = styled.div`
  display: flex;
  gap: 2px;
`

const ChainItemBtn = styled.button`
  background: none;
  border: 1px solid transparent;
  cursor: pointer;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 3px;
  &:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  &:not(:disabled):hover {
    background: var(--color-background-3, #eee);
  }
`

const ChainAdd = styled.div`
  display: flex;
  gap: 8px;
  align-items: center;
`

const ChainToggle = styled.button`
  background: none;
  border: 1px solid var(--color-border, #d9d9d9);
  cursor: pointer;
  padding: 4px 6px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 4px;
  color: var(--color-text-2, #555);
  &:hover {
    background: var(--color-background-3, #eee);
  }
  &[aria-expanded='true'] {
    background: var(--color-primary-bg, #e6f4ff);
    border-color: var(--color-primary, #1677ff);
    color: var(--color-primary, #1677ff);
  }
`

const ChainBadge = styled.span`
  background: var(--color-primary, #1677ff);
  color: white;
  font-size: 10px;
  border-radius: 8px;
  padding: 0 5px;
  min-width: 14px;
  height: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-variant-numeric: tabular-nums;
`

const DragHandle = styled.div`
  color: var(--color-text-3, #888);
  display: flex;
  align-items: center;
  cursor: grab;
`

const MoveButtons = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2px;
`

const MoveButton = styled.button`
  background: none;
  border: 1px solid transparent;
  cursor: pointer;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 3px;
  &:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  &:not(:disabled):hover {
    background: var(--color-background-3, #eee);
  }
`

const ProviderName = styled.span`
  flex: 1;
  font-weight: 500;
`

const ModelPicker = styled.div`
  flex-shrink: 0;
`

const ToggleWrap = styled.div`
  flex-shrink: 0;
`

export default FallbackSettings
