/**
 * Footer controls and post-switch `"Continue"` settlement controller for
 * `HerdrModelControl`, keeping `herdr-model-picker.tsx` focused and compact.
 */

import { X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { localizeHerdrEffort } from './herdr-model-list.tsx'
import { pickerStyles as styles } from './herdr-model-picker-styles.ts'

const MODEL_SWITCH_CONTINUE_SETTLE_MS = 600

/**
 * Manages the `Switch model & Continue` lifecycle: arming continue-on-pick,
 * tracking recent model switches on the current turn, waiting briefly for
 * model state settlement, and cancelling cleanly on terminal switches/unmount.
 */
export function useHerdrModelContinue({
  scopeKey,
  turn,
  onContinue,
  settleDelayMs = MODEL_SWITCH_CONTINUE_SETTLE_MS,
}: {
  scopeKey: string
  turn: number
  onContinue?: () => Promise<boolean>
  settleDelayMs?: number
}) {
  const [continueAfterPick, setContinueAfterPick] = useState(false)
  const [switchedOnTurn, setSwitchedOnTurn] = useState<number | null>(null)
  const [continuing, setContinuing] = useState(false)
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey
  const onContinueRef = useRef(onContinue)
  onContinueRef.current = onContinue
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clearSettleTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
  }, [])

  useEffect(() => {
    void scopeKey
    clearSettleTimer()
    setContinueAfterPick(false)
    setSwitchedOnTurn(null)
    setContinuing(false)
    return clearSettleTimer
  }, [scopeKey, clearSettleTimer])

  const markSwitched = useCallback(() => {
    setSwitchedOnTurn(turn)
  }, [turn])

  const scheduleContinue = useCallback(
    (delayMs = settleDelayMs) => {
      const sendContinue = onContinueRef.current
      if (!sendContinue) return
      clearSettleTimer()
      const expectedScope = activeScopeRef.current
      setContinuing(true)
      const finish = () => {
        timerRef.current = undefined
        if (activeScopeRef.current !== expectedScope) return
        setSwitchedOnTurn(null)
        void Promise.resolve(onContinueRef.current?.()).finally(() => {
          if (activeScopeRef.current === expectedScope) {
            setContinuing(false)
          }
        })
      }
      if (delayMs <= 0) {
        finish()
        return
      }
      timerRef.current = setTimeout(finish, delayMs)
    },
    [clearSettleTimer, settleDelayMs],
  )

  return {
    continueAfterPick,
    setContinueAfterPick,
    switchedThisTurn: switchedOnTurn !== null && switchedOnTurn === turn,
    continuing,
    markSwitched,
    scheduleContinue,
  }
}

export function HerdrModelFooter({
  engineTitle,
  displayedEffort,
  persistsDefault,
  isTerminalOnlyModel,
  canSwitchModel,
  hasError,
  retryableError,
  busy,
  continuing,
  continueAfterPick,
  canOfferContinue,
  onRetry,
  onOpenTerminal,
  onSwitchAndContinue,
}: {
  engineTitle: string
  displayedEffort: string | null
  persistsDefault: boolean
  isTerminalOnlyModel: boolean
  canSwitchModel: boolean
  hasError: boolean
  retryableError: boolean
  busy: boolean
  continuing: boolean
  continueAfterPick: boolean
  canOfferContinue: boolean
  onRetry: () => void
  onOpenTerminal?: () => void
  onSwitchAndContinue?: () => void
}) {
  const { t } = useI18n()
  return (
    <footer>
      <span className={styles.footSummary}>
        {continueAfterPick && canSwitchModel && !hasError ? (
          <span className={styles.persistsNote} data-herdr-continue-hint="true">
            {t('herdr.model.switchAndContinueArmHint')}
          </span>
        ) : persistsDefault ? (
          <span className={styles.persistsNote}>
            {t('herdr.model.persistsDefault')}
          </span>
        ) : (
          <>
            <b>{engineTitle}</b>
            {displayedEffort
              ? ` · ${localizeHerdrEffort(displayedEffort, t)}`
              : ''}
          </>
        )}
      </span>
      <div className={styles.footActions}>
        {retryableError ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={onRetry}
          >
            {t('common.action.retry')}
          </Button>
        ) : null}
        {(isTerminalOnlyModel || hasError) && onOpenTerminal ? (
          <Button
            size="sm"
            variant={isTerminalOnlyModel && !hasError ? 'primary' : 'secondary'}
            onClick={onOpenTerminal}
          >
            {t('herdr.model.switchInTerminal')}
          </Button>
        ) : null}
        {canOfferContinue && !hasError && onSwitchAndContinue ? (
          <Button
            size="sm"
            variant={continueAfterPick ? 'primary' : 'secondary'}
            aria-pressed={continueAfterPick || undefined}
            disabled={busy || continuing}
            data-herdr-switch-continue="true"
            onClick={onSwitchAndContinue}
          >
            {continuing
              ? t('herdr.model.continuing')
              : t('herdr.model.switchAndContinue')}
          </Button>
        ) : null}
      </div>
    </footer>
  )
}

export function HerdrModelClosedError({
  code,
  message,
  retryable,
  busy,
  usePortal,
  onRetry,
  onOpenTerminal,
  onDismiss,
}: {
  code: string
  message: string
  retryable: boolean
  busy: boolean
  usePortal: boolean
  onRetry: () => void
  onOpenTerminal?: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  return (
    <div
      className={usePortal ? styles.errorBanner : styles.inlineError}
      role="alert"
      data-herdr-model-error={code}
    >
      <span
        className={usePortal ? styles.errorBannerMsg : styles.inlineErrorMsg}
        title={message}
      >
        {message}
      </span>
      <span className={styles.errorBannerActions}>
        {retryable ? (
          <button
            type="button"
            className={styles.inlineAction}
            disabled={busy}
            onClick={onRetry}
          >
            {t('common.action.retry')}
          </button>
        ) : null}
        {onOpenTerminal ? (
          <button
            type="button"
            className={styles.inlineAction}
            onClick={onOpenTerminal}
          >
            {t('herdr.model.switchInTerminal')}
          </button>
        ) : null}
        <button
          type="button"
          className={styles.inlineDismiss}
          aria-label={t('herdr.model.dismissErrorAria')}
          onClick={onDismiss}
        >
          <X size={11} aria-hidden="true" />
        </button>
      </span>
    </div>
  )
}

export function HerdrQuickEffortFooter({
  retryable,
  busy,
  onRetry,
  onOpenTerminal,
}: {
  retryable: boolean
  busy: boolean
  onRetry: () => void
  onOpenTerminal?: () => void
}) {
  const { t } = useI18n()
  return (
    <div className={styles.quickFooter}>
      {retryable ? (
        <Button size="sm" variant="secondary" disabled={busy} onClick={onRetry}>
          {t('common.action.retry')}
        </Button>
      ) : null}
      {onOpenTerminal ? (
        <Button size="sm" variant="secondary" onClick={onOpenTerminal}>
          {t('herdr.model.switchInTerminal')}
        </Button>
      ) : null}
    </div>
  )
}
