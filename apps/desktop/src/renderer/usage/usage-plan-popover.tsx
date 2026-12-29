import { useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { UsageTrackedEngine } from '../../shared/usage.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { Switch } from '../ui/switch.tsx'
import { engineDisplayLabel, TRACKED_ENGINES } from './usage-format.ts'
import { useUsageAnchoredPopover } from './usage-popover-pos.ts'
import { styles } from './usage-styles.ts'
import type { UsagePreferencesStatus } from './use-usage-plan-pricing.ts'

const POPOVER_WIDTH = 296
const EST_HEIGHT = 270

/**
 * Anchored Plan pricing popover rendered via viewport-clamped fixed portal so it
 * never clips off narrow canvas/window edges (`800–900px`).
 * Trigger deliberately omits `.vela-tactile` (`app.md §3` anchor-trigger rule).
 */
export function UsagePlanPopover({
  open,
  onOpenChange,
  includedEngines,
  preferencesStatus = 'ready',
  preferencesError = '',
  saving,
  onToggleEngine,
  onRetryPreferences,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  includedEngines: Readonly<Record<string, boolean>>
  preferencesStatus?: UsagePreferencesStatus
  preferencesError?: string
  saving: boolean
  onToggleEngine: (engine: UsageTrackedEngine, included: boolean) => void
  onRetryPreferences?: () => void
}) {
  const { t } = useI18n()
  const popoverId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelElRef = useRef<HTMLDivElement>(null)
  const { present, pos, setMergedPanelRef } = useUsageAnchoredPopover({
    id: 'usage-plan-popover',
    open,
    onOpenChange,
    triggerRef,
    panelRef: panelElRef,
    width: POPOVER_WIDTH,
    estHeight: EST_HEIGHT,
    align: 'right',
    extraOpenerSelector: '[data-usage-plan-opener="true"]',
  })

  const includedCount = TRACKED_ENGINES.filter(
    (eng) => includedEngines[eng] === true,
  ).length

  const panel = present ? (
    <div
      id={popoverId}
      ref={setMergedPanelRef}
      tabIndex={-1}
      role="dialog"
      aria-label={t('nav.usage.planTitle')}
      data-overlay-layer="popover"
      data-state={open ? 'open' : 'closed'}
      data-usage-plan-popover="true"
      className={styles.popoverPanel}
      style={{
        left: `${Math.round(pos.left)}px`,
        top: `${Math.round(pos.top)}px`,
        transformOrigin: pos.origin,
      }}
    >
      <div className={styles.popoverTitle}>{t('nav.usage.planTitle')}</div>
      <div className={styles.popoverDesc}>{t('nav.usage.planDesc')}</div>
      {preferencesStatus === 'loading' ? (
        <div
          className={styles.popoverNotice}
          role="status"
          aria-busy="true"
          data-usage-plan-loading="true"
        >
          <StatusMark state="loading" size={13} />
          <span>{t('nav.usage.planLoading')}</span>
        </div>
      ) : null}
      {preferencesStatus === 'error' ? (
        <div
          className={styles.popoverError}
          role="alert"
          data-usage-plan-error="true"
        >
          <div className="min-w-0 flex-1">
            <div className="font-medium">{t('nav.usage.planLoadError')}</div>
            {preferencesError ? (
              <div className="opacity-85 break-words">{preferencesError}</div>
            ) : null}
          </div>
          {onRetryPreferences ? (
            <Button
              type="button"
              size="sm"
              data-usage-plan-retry="true"
              onClick={onRetryPreferences}
            >
              {t('common.action.retry')}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-col gap-[2px]">
        {TRACKED_ENGINES.map((engine) => {
          const checked = includedEngines[engine] === true
          const name = engineDisplayLabel(engine, t)
          return (
            <div key={engine} className={styles.planRow}>
              <div className={styles.planRowLeft}>
                <AgentIcon engine={engine} size={15} />
                <div className="min-w-0">
                  <div className={styles.planRowName}>{name}</div>
                  <div className={styles.planRowSub}>
                    {checked ? t('nav.usage.included') : t('nav.usage.apiEst')}
                  </div>
                </div>
              </div>
              <Switch
                checked={checked}
                disabled={saving || preferencesStatus !== 'ready'}
                label={t('nav.usage.planToggleAria', { engine: name })}
                className="gap-0 [&>label]:sr-only"
                data-plan-switch={engine}
                onCheckedChange={(next) => onToggleEngine(engine, next)}
              />
            </div>
          )
        })}
      </div>
    </div>
  ) : null

  return (
    <div className={styles.popoverAnchor}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.quietBtn}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={present ? popoverId : undefined}
        data-usage-plan-trigger="true"
        data-usage-plan-opener="true"
        onClick={() => onOpenChange(!open)}
      >
        <span>{t('nav.usage.planPricing')}</span>
        {preferencesStatus === 'ready' ? (
          <span className="tabular-nums opacity-75">({includedCount})</span>
        ) : null}
      </button>

      {panel && typeof document !== 'undefined'
        ? createPortal(panel, document.body)
        : panel}
    </div>
  )
}
