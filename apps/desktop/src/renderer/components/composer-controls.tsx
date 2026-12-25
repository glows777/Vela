import {
  ArrowUp,
  CornerDownLeft,
  Loader2,
  Paperclip,
  Square,
} from 'lucide-react'
import { AnimatePresence, LayoutGroup, motion } from 'motion/react'
import type { ReactNode, Ref } from 'react'
import type { EngineChoice } from '../../shared/engine.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { styles as composerStyles } from './composer-styles.ts'
import { EnginePicker } from './engine-picker.tsx'

const styles = {
  cluster: 'flex flex-wrap items-center gap-0.5 min-w-0',
  iconBtn:
    'vela-tactile inline-flex items-center justify-center h-[25px] min-w-[26px] px-1.5 border-0 rounded-[7px] bg-transparent text-muted text-[length:var(--vela-text-sm)] font-medium cursor-default hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink active:not-disabled:bg-sidebar-selected aria-pressed:bg-fill-quiet aria-pressed:text-ink disabled:opacity-45',
  picker: 'max-w-[190px]',
} as const

/**
 * Right-aligned Stop / Steer / Send action buttons with Stop `Stopping…` patience
 * indicator and Stop -> Send pointer coyote-time protection (keyboard `Enter` unaffected).
 */
export function ComposerActionButtons({
  draftKey,
  running,
  canSend,
  sendDisabled,
  reduced,
  hasStop,
  stopping,
  sendPointerGuarded,
  sendLabel,
  sendTitle,
  steerLabel,
  steerTitle,
  onTriggerStop,
  onSteerClick,
}: {
  draftKey: string
  running: boolean
  canSend: boolean
  sendDisabled: boolean
  reduced: boolean
  hasStop: boolean
  stopping: boolean
  sendPointerGuarded: boolean
  sendLabel?: string
  sendTitle?: string
  steerLabel?: string
  steerTitle?: string
  onTriggerStop: () => void
  onSteerClick?: () => void
}) {
  const { t } = useI18n()
  const actionBtnMotion = {
    layout: reduced ? (false as const) : ('position' as const),
    initial: reduced ? false : { opacity: 0, scale: 0.78 },
    animate: { opacity: 1, scale: 1, pointerEvents: 'unset' as const },
    exit: reduced
      ? { opacity: 0, transition: velaMotion.instant }
      : {
          opacity: 0,
          scale: 0.78,
          pointerEvents: 'none' as const,
          transition: { duration: velaMotion.duration.micro },
        },
    transition: reduced ? velaMotion.instant : velaMotion.spring.snappy,
  }

  return (
    <LayoutGroup id={`${draftKey}-actions`}>
      <div className={composerStyles.actions}>
        <AnimatePresence mode="popLayout" initial={false}>
          {hasStop ? (
            <motion.button
              key="stop"
              type="button"
              {...actionBtnMotion}
              className={cn(
                composerStyles.send,
                canSend && composerStyles.stopSecondary,
              )}
              data-composer-stop="true"
              data-composer-stopping={stopping ? 'true' : undefined}
              aria-label={
                stopping ? t('chat.composer.stopping') : t('common.action.stop')
              }
              title={
                stopping ? t('chat.composer.stopping') : t('common.action.stop')
              }
              disabled={stopping}
              whileTap={reduced || stopping ? undefined : { scale: 0.96 }}
              onClick={onTriggerStop}
            >
              {stopping ? (
                <Loader2
                  size={12}
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Square size={11} fill="currentColor" aria-hidden="true" />
              )}
            </motion.button>
          ) : null}
          {running && onSteerClick && canSend ? (
            <motion.button
              key="steer"
              type="button"
              {...actionBtnMotion}
              className={composerStyles.steer}
              data-composer-steer="true"
              aria-label={steerLabel ?? t('chat.composer.steerAria')}
              title={steerTitle}
              disabled={sendDisabled}
              whileTap={reduced || sendDisabled ? undefined : { scale: 0.96 }}
              onClick={onSteerClick}
            >
              <CornerDownLeft size={12} aria-hidden="true" />
              <span>{t('chat.composer.steer')}</span>
            </motion.button>
          ) : null}
          {canSend || !hasStop ? (
            <motion.button
              key="send"
              type="submit"
              {...actionBtnMotion}
              className={composerStyles.send}
              data-composer-submit-mode={
                running && onSteerClick ? 'queue' : 'send'
              }
              data-coyote-guarded={sendPointerGuarded ? 'true' : undefined}
              aria-label={sendLabel ?? t('common.action.send')}
              title={sendTitle}
              disabled={sendDisabled}
              whileTap={
                reduced || sendDisabled || sendPointerGuarded
                  ? undefined
                  : { scale: 0.96 }
              }
              onClick={(event) => {
                if (sendPointerGuarded) {
                  event.preventDefault()
                  event.stopPropagation()
                }
              }}
            >
              <ArrowUp
                size={16}
                strokeWidth={2.5}
                aria-hidden="true"
                className="transition-transform duration-[160ms] ease-vela-spring [button:not(:disabled):hover>&]:-translate-y-px"
              />
            </motion.button>
          ) : null}
        </AnimatePresence>
      </div>
    </LayoutGroup>
  )
}

/**
 * Direct bottom-toolbar controls for the composer: attach files, open `/` commands,
 * optional destination picker, model selector, and thinking-level selector.
 */
export function ComposerControls({
  onAttachFiles,
  attachDisabled = false,
  slashOpen = false,
  onToggleSlash,
  targetControl,
  worktreeControl,
  extraControl,
  engine,
  onEngineChange,
  modelTriggerRef,
  thinkingTriggerRef,
  environment,
  sessionId,
  handoffLabel,
}: {
  onAttachFiles?: () => void
  attachDisabled?: boolean
  slashOpen?: boolean
  onToggleSlash?: () => void
  /** Optional destination selector (e.g. Home's project picker), placed before EnginePicker. */
  targetControl?: ReactNode
  worktreeControl?: ReactNode
  extraControl?: ReactNode
  engine?: EngineChoice
  onEngineChange?: (choice: EngineChoice) => Promise<void> | void
  modelTriggerRef?: Ref<HTMLButtonElement>
  thinkingTriggerRef?: Ref<HTMLButtonElement>
  environment?: string
  sessionId?: string
  handoffLabel?: string
}) {
  const { t } = useI18n()
  return (
    <div className={styles.cluster}>
      {onAttachFiles ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('chat.composer.attachAria')}
          title={t('chat.composer.attachTitle')}
          disabled={attachDisabled}
          onClick={onAttachFiles}
        >
          <Paperclip size={14} aria-hidden="true" />
        </button>
      ) : null}
      {onToggleSlash ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('chat.composer.slashAria')}
          title={t('chat.composer.slashTitle')}
          aria-pressed={slashOpen}
          onClick={onToggleSlash}
        >
          /
        </button>
      ) : null}
      {targetControl ? (
        <div className={styles.picker}>{targetControl}</div>
      ) : null}
      {worktreeControl}
      {extraControl}
      {engine && onEngineChange && (
        <EnginePicker
          compact
          label={t('chat.composer.engineAndModel')}
          value={engine}
          sessionId={sessionId}
          environment={environment}
          triggerRef={modelTriggerRef}
          thinkingRef={thinkingTriggerRef}
          handoffLabel={handoffLabel}
          onChange={onEngineChange}
        />
      )}
    </div>
  )
}
