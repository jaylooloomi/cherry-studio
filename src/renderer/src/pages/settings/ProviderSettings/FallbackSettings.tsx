import { ProviderAvatar } from '@renderer/components/ProviderAvatar'
import { useAppDispatch, useAppSelector } from '@renderer/store'
import { reorderFallbackPriority, updateProviderFallback } from '@renderer/store/llm'
import { selectFallbackProviders } from '@renderer/store/selectors/llm'
import type { Provider } from '@renderer/types'
import { Card, Empty, Select, Switch } from 'antd'
import { ChevronDown, ChevronUp, GripVertical } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useMemo } from 'react'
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
  const providers = useAppSelector(selectFallbackProviders)
  // Snapshot the current ordered ids so move-up / move-down can swap them.
  const orderedIds = useMemo(() => providers.map((p) => p.id), [providers])

  const handleMove = useCallback(
    (id: string, direction: -1 | 1) => {
      const idx = orderedIds.indexOf(id)
      if (idx === -1) return
      const target = idx + direction
      if (target < 0 || target >= orderedIds.length) return
      const next = [...orderedIds]
      ;[next[idx], next[target]] = [next[target], next[idx]]
      dispatch(reorderFallbackPriority(next))
    },
    [orderedIds, dispatch]
  )

  const handleToggle = useCallback(
    (id: string, enabled: boolean) => {
      dispatch(updateProviderFallback({ id, fallbackEnabled: enabled }))
    },
    [dispatch]
  )

  const handleModelChange = useCallback(
    (id: string, model: string | undefined) => {
      dispatch(updateProviderFallback({ id, fallbackModel: model }))
    },
    [dispatch]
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
}

const ProviderRow: FC<ProviderRowProps> = ({ provider, isFirst, isLast, onMove, onToggle, onModelChange }) => {
  const { t } = useTranslation()
  const fallbackEnabled = provider.fallbackEnabled !== false
  const modelOptions = useMemo(
    () => (provider.models ?? []).map((m) => ({ label: m.name || m.id, value: m.id })),
    [provider.models]
  )

  return (
    <Row data-testid={`fallback-row-${provider.id}`} role="listitem">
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
      <ToggleWrap>
        <Switch
          checked={fallbackEnabled}
          onChange={(checked) => onToggle(provider.id, checked)}
          data-testid={`fallback-toggle-${provider.id}`}
        />
      </ToggleWrap>
    </Row>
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

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px;
  border: 1px solid var(--color-border, #e5e7eb);
  border-radius: 6px;
  background: var(--color-background-soft, #fafafa);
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
