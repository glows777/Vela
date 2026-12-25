import { Paperclip } from 'lucide-react'
import type { ReactNode, Ref } from 'react'
import type { EngineChoice } from '../../shared/engine.ts'
import { useI18n } from '../i18n.tsx'
import { EnginePicker } from './engine-picker.tsx'

const styles = {
  cluster: 'flex flex-wrap items-center gap-0.5 min-w-0',
  iconBtn:
    'vela-tactile inline-flex items-center justify-center h-[25px] min-w-[26px] px-1.5 border-0 rounded-[7px] bg-transparent text-muted text-[length:var(--vela-text-sm)] font-medium cursor-default hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink active:not-disabled:bg-sidebar-selected aria-pressed:bg-fill-quiet aria-pressed:text-ink disabled:opacity-45',
  picker: 'max-w-[190px]',
} as const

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
