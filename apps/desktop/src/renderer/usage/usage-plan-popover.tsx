import { useEffect, useId, useRef } from 'react'
import type { UsageTrackedEngine } from '../../shared/usage.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { useDialogPresence } from '../ui/dialog.tsx'
import { hasUnmanagedOpenDialog, useOverlayLayer } from '../ui/overlay-stack.ts'
import { Switch } from '../ui/switch.tsx'
import { engineDisplayLabel, TRACKED_ENGINES } from './usage-format.ts'
import { styles } from './usage-styles.ts'

/**
 * Anchored Plan pricing popover with Vela `<Switch />` toggles per engine.
 * Trigger deliberately omits `.vela-tactile` (`app.md §3` anchor-trigger rule).
 */
export function UsagePlanPopover({
  open,
  onOpenChange,
  includedEngines,
  saving,
  onToggleEngine,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  includedEngines: Readonly<Record<string, boolean>>
  saving: boolean
  onToggleEngine: (engine: UsageTrackedEngine, included: boolean) => void
}) {
  const { t } = useI18n()
  const popoverId = useId()
  const anchorRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const { present, contentRef } = useDialogPresence(open, 105)

  const includedCount = TRACKED_ENGINES.filter(
    (eng) => includedEngines[eng] === true,
  ).length

  useOverlayLayer({
    id: 'usage-plan-popover',
    kind: 'popover',
    active: open,
    blocksAppShortcuts: false,
    canDismiss: () => !hasUnmanagedOpenDialog(),
    onDismiss: () => {
      onOpenChange(false)
      triggerRef.current?.focus()
    },
  })

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || anchorRef.current?.contains(target)) return
      onOpenChange(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, onOpenChange])

  return (
    <div ref={anchorRef} className={styles.popoverAnchor}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.quietBtn}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={present ? popoverId : undefined}
        data-usage-plan-trigger="true"
        onClick={() => onOpenChange(!open)}
      >
        <span>{t('nav.usage.planPricing')}</span>
        <span className="tabular-nums opacity-75">({includedCount})</span>
      </button>

      {present ? (
        <div
          id={popoverId}
          ref={contentRef}
          role="dialog"
          aria-label={t('nav.usage.planTitle')}
          data-overlay-layer="popover"
          data-state={open ? 'open' : 'closed'}
          data-usage-plan-popover="true"
          className={styles.popoverPanel}
        >
          <div className={styles.popoverTitle}>{t('nav.usage.planTitle')}</div>
          <div className={styles.popoverDesc}>{t('nav.usage.planDesc')}</div>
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
                        {checked
                          ? t('nav.usage.included')
                          : t('nav.usage.apiEst')}
                      </div>
                    </div>
                  </div>
                  <Switch
                    checked={checked}
                    disabled={saving}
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
      ) : null}
    </div>
  )
}
