/**
 * Calm, Paper & Ink interactive Permission Tier chips (`Ask` <-> `Bypass`)
 * for live Herdr chats (`HerdrPermissionChip`) and pre-first-message Home /
 * lazy agent launches (`HerdrLazyPermissionChip`).
 *
 * - Default is always explicit opt-in `Ask` (never silently `Bypass`).
 * - Visually distinguishes `Bypass` with a clear warning-tinted badge vs quiet
 *   `Ask` shield, requires explicit popover selection to switch, and honestly
 *   communicates live (`pi`) vs restart-with-resume (`claude`/`codex`/`agy`) vs
 *   read-only (`vela`) behavior.
 */

import { Check, Loader2, Shield, ShieldCheck, ShieldOff } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  type HerdrObservedPermissionTier,
  type HerdrPermissionState,
  type HerdrPermissionTier,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { pickerStyles } from './herdr-model-picker-styles.ts'
import { getHerdrBridge } from './herdr-store.ts'
import { detectHerdrTerminalEngine } from './view-helpers.ts'

const PERM_ENGINES = new Set(['pi', 'claude', 'codex', 'agy'])

const chipBase =
  'inline-flex h-[25px] min-h-[25px] flex-none items-center gap-[4px] rounded-[var(--vela-radius-control)] border px-[7px] text-[length:var(--vela-text-xs)] leading-none cursor-default select-none transition-[background-color,color,border-color] duration-micro ease-standard disabled:opacity-55'
const chipAsk =
  'border-transparent bg-transparent text-muted hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink'
const chipBypass =
  'border-accent/35 bg-accent-soft text-accent-ink font-medium hover:not-disabled:bg-accent-soft/80'
const chipAuto =
  'border-teal/30 bg-fill-quiet text-teal font-medium hover:not-disabled:bg-menu-hover'

const optionBtn =
  'flex w-full flex-col items-start gap-[2px] rounded-[var(--vela-radius-md)] border-0 bg-transparent px-[8px] py-[6px] text-left cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-fill-quiet disabled:opacity-55'
const optionTop = 'flex w-full items-center gap-[6px]'
const optionTitle = 'flex-1 min-w-0 truncate text-[12.5px] font-medium text-ink'
const optionDesc = 'pl-[18px] text-[11px] leading-[1.35] text-muted text-left'
const popFoot =
  'mt-1.5 border-t border-t-line px-[8px] pt-1.5 text-[11px] leading-[1.4] text-subtle'

function inferInitialTier(
  engine: string,
  terminal: HerdrTerminal,
  transcriptPermissionMode?: string,
): HerdrObservedPermissionTier {
  const unwrapped = unwrapHerdrShellArgv(terminal.argv)
  const label = terminal.labels['vela.permission_mode']?.trim().toLowerCase()
  if (engine === 'pi') {
    if (label === 'ask' || label === 'bypass') return label
    return 'bypass'
  }
  const hasBypassFlag = unwrapped.some(
    (arg) =>
      arg === '--dangerously-skip-permissions' ||
      arg === '--dangerously-bypass-approvals-and-sandbox' ||
      arg === '--yolo',
  )
  if (hasBypassFlag) return 'bypass'
  const txLow = transcriptPermissionMode?.trim().toLowerCase()
  if (txLow === 'bypasspermissions' || txLow === 'dontask') return 'bypass'
  if (txLow === 'auto' && engine === 'claude') return 'auto'
  if (label === 'bypass') return 'bypass'
  return 'ask'
}

function tierIcon(tier: HerdrObservedPermissionTier, size = 12) {
  if (tier === 'bypass') {
    return (
      <ShieldOff
        size={size}
        className="flex-none text-accent-ink"
        aria-hidden="true"
      />
    )
  }
  if (tier === 'auto') {
    return (
      <Shield size={size} className="flex-none text-teal" aria-hidden="true" />
    )
  }
  return (
    <ShieldCheck
      size={size}
      className="flex-none text-current"
      aria-hidden="true"
    />
  )
}

function PermPopoverOptions({
  current,
  disabled,
  readOnly,
  note,
  error,
  onPick,
}: {
  current: HerdrObservedPermissionTier
  disabled: boolean
  readOnly?: boolean
  note: string
  error?: string | null
  onPick: (tier: HerdrPermissionTier) => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex flex-col gap-0.5">
      <div className={pickerStyles.heading}>
        <span>{t('herdr.permission.heading')}</span>
      </div>
      {error ? (
        <p role="alert" className={pickerStyles.alert}>
          {error}
        </p>
      ) : null}
      {current === 'auto' ? (
        <>
          <div className="flex flex-col gap-[2px] px-[8px] py-[5px]">
            <div className={optionTop}>
              {tierIcon('auto', 12)}
              <span className={optionTitle}>
                {t('herdr.permission.autoLabel')}
              </span>
              <Check size={13} className="text-teal" aria-hidden="true" />
            </div>
            <span className={optionDesc}>
              {t('herdr.permission.autoDetail')}
            </span>
          </div>
          <div className="my-1 h-px bg-line" />
        </>
      ) : null}
      {(['ask', 'bypass'] as const).map((tier) => {
        const selected = current === tier
        const isDisabled = disabled || (readOnly && !selected)
        return (
          <button
            key={tier}
            type="button"
            disabled={isDisabled}
            data-herdr-permission-option={tier}
            aria-pressed={selected}
            className={optionBtn}
            onClick={() => {
              if (!isDisabled) onPick(tier)
            }}
          >
            <span className={optionTop}>
              {tierIcon(tier, 12)}
              <span
                className={cn(
                  optionTitle,
                  tier === 'bypass' && 'text-accent-ink',
                )}
              >
                {tier === 'bypass'
                  ? t('herdr.permission.bypassLabel')
                  : t('herdr.permission.askLabel')}
              </span>
              {selected ? (
                <Check size={13} className="text-ink" aria-hidden="true" />
              ) : null}
            </span>
            <span className={optionDesc}>
              {tier === 'bypass'
                ? t('herdr.permission.bypassDetail')
                : t('herdr.permission.askDetail')}
            </span>
          </button>
        )
      })}
      <p className={popFoot}>{note}</p>
    </div>
  )
}

function PermissionChipFrame({
  tier,
  label,
  tip,
  busy = false,
  disabled = false,
  lazy = false,
  readOnly = false,
  note,
  error,
  popRef,
  open,
  onToggle,
  onPick,
}: {
  tier: HerdrObservedPermissionTier
  label: string
  tip: string
  busy?: boolean
  disabled?: boolean
  lazy?: boolean
  readOnly?: boolean
  note: string
  error?: string | null
  popRef: React.RefObject<HTMLDialogElement | null>
  open: boolean
  onToggle: (opened: boolean) => void
  onPick: (next: HerdrPermissionTier) => void
}) {
  const { t } = useI18n()
  const popId = useId()
  return (
    <span className="inline-flex flex-none items-center">
      <button
        type="button"
        popoverTarget={popId}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={tip}
        title={tip}
        disabled={disabled || busy}
        data-herdr-permission-chip={tier}
        data-herdr-permission-lazy={lazy ? 'true' : undefined}
        className={cn(
          chipBase,
          tier === 'bypass' ? chipBypass : tier === 'auto' ? chipAuto : chipAsk,
        )}
      >
        {busy ? (
          <Loader2 size={12} className="animate-spin" aria-hidden="true" />
        ) : (
          tierIcon(tier, 12)
        )}
        <span>{label}</span>
      </button>
      <dialog
        ref={popRef}
        id={popId}
        popover="auto"
        aria-label={t('herdr.permission.heading')}
        className={`${pickerStyles.popover} ${pickerStyles.above} w-[238px] min-w-[238px] p-1.5`}
        onToggle={(event) => onToggle(event.newState === 'open')}
      >
        <PermPopoverOptions
          current={tier}
          disabled={disabled || busy}
          readOnly={readOnly}
          note={note}
          error={error}
          onPick={onPick}
        />
      </dialog>
    </span>
  )
}

/** Interactive permission tier chip (`Ask` <-> `Bypass`) inside a live Herdr chat Composer. */
export function HerdrPermissionChip({
  terminal,
  transcriptPermissionMode,
  isFreshEmpty = false,
  disabled = false,
  onTerminalReplaced,
  onError,
}: {
  terminal: HerdrTerminal
  transcriptPermissionMode?: string
  isFreshEmpty?: boolean
  disabled?: boolean
  onTerminalReplaced?: (terminal: HerdrTerminal) => void
  onError?: (message: string) => void
}) {
  const { t } = useI18n()
  const popRef = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [remoteState, setRemoteState] = useState<HerdrPermissionState | null>(
    null,
  )
  const seqRef = useRef(0)

  const engine =
    normalizeHerdrEngine(detectHerdrTerminalEngine(terminal)) ??
    normalizeHerdrEngine(terminal.engine) ??
    ''
  const isVela = engine === 'vela'
  const visible =
    terminal.state === 'live' && (PERM_ENGINES.has(engine) || isVela)

  const permLabel = terminal.labels['vela.permission_mode'] ?? ''
  const argvSig = terminal.argv.join('\0')

  const refresh = useCallback(() => {
    if (!visible) return
    const bridge = getHerdrBridge()
    if (!bridge?.getPermissionState) return
    const seq = ++seqRef.current
    void bridge.getPermissionState(terminal.address).then(
      (next) => {
        if (seqRef.current === seq) setRemoteState(next)
      },
      () => {},
    )
  }, [visible, terminal.address])

  useEffect(() => {
    void permLabel
    void argvSig
    void transcriptPermissionMode
    setLocalError(null)
    refresh()
  }, [permLabel, argvSig, transcriptPermissionMode, refresh])

  useEffect(() => {
    void terminal.address
    popRef.current?.hidePopover()
    setOpen(false)
    setBusy(false)
    setLocalError(null)
    setRemoteState(null)
  }, [terminal.address])

  if (!visible) return null

  const tier: HerdrObservedPermissionTier =
    remoteState?.terminal === terminal.address
      ? remoteState.tier
      : isVela
        ? 'ask'
        : inferInitialTier(engine, terminal, transcriptPermissionMode)
  const readOnly =
    isVela ||
    (remoteState?.terminal === terminal.address && !remoteState.canSwitch)
  const switchMechanism =
    remoteState?.terminal === terminal.address
      ? remoteState.switchMechanism
      : engine === 'pi'
        ? 'live_label'
        : isVela
          ? 'unsupported'
          : 'restart_resume'

  const label =
    tier === 'bypass'
      ? t('herdr.permission.bypassLabel')
      : tier === 'auto'
        ? t('herdr.permission.autoLabel')
        : t('herdr.permission.askLabel')

  const tip = readOnly
    ? t('herdr.permission.tipReadOnly', { tier: label })
    : tier === 'bypass'
      ? t('herdr.permission.tipBypass')
      : tier === 'auto'
        ? t('herdr.permission.tipAuto')
        : t('herdr.permission.tipAsk')

  const note = isVela
    ? (remoteState?.reason ?? t('herdr.permission.velaNote'))
    : switchMechanism === 'live_label'
      ? t('herdr.permission.liveNote')
      : isFreshEmpty
        ? t('herdr.permission.lazyEmptyNote')
        : t('herdr.permission.restartNote', {
            engine: agentDisplayName(engine),
          })

  const handlePick = async (nextTier: HerdrPermissionTier) => {
    if (busy || readOnly) return
    if (nextTier === tier) {
      popRef.current?.hidePopover()
      return
    }
    const bridge = getHerdrBridge()
    if (!bridge?.setPermissionMode) return
    setBusy(true)
    setLocalError(null)
    try {
      const res = await bridge.setPermissionMode({
        terminal: terminal.address,
        tier: nextTier,
      })
      if (res.ok) {
        popRef.current?.hidePopover()
        setRemoteState((prev) =>
          prev
            ? { ...prev, tier: res.tier, terminal: res.terminal.address }
            : null,
        )
        if (res.restarted) {
          onTerminalReplaced?.(res.terminal)
        }
      } else {
        setLocalError(res.message)
        onError?.(res.message)
      }
    } catch (cause) {
      const msg = errorMessage(cause)
      setLocalError(msg)
      onError?.(msg)
    } finally {
      setBusy(false)
    }
  }

  return (
    <PermissionChipFrame
      tier={tier}
      label={label}
      tip={tip}
      busy={busy}
      disabled={disabled}
      lazy={isFreshEmpty}
      readOnly={readOnly}
      note={note}
      error={localError}
      popRef={popRef}
      open={open}
      onToggle={(opened) => {
        setOpen(opened)
        if (opened) {
          setLocalError(null)
          refresh()
        }
      }}
      onPick={(next) => void handlePick(next)}
    />
  )
}

/** Pre-first-message lazy permission chip for starting a new Herdr agent from Home. */
export function HerdrLazyPermissionChip({
  agent,
  tier,
  disabled = false,
  onChange,
}: {
  agent: string
  tier: HerdrPermissionTier
  disabled?: boolean
  onChange: (next: HerdrPermissionTier) => void
}) {
  const { t } = useI18n()
  const popRef = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const norm = normalizeHerdrEngine(agent) ?? ''
  if (!PERM_ENGINES.has(norm)) return null

  const label =
    tier === 'bypass'
      ? t('herdr.permission.bypassLabel')
      : t('herdr.permission.askLabel')
  const tip =
    tier === 'bypass'
      ? t('herdr.permission.tipBypass')
      : t('herdr.permission.tipAsk')

  return (
    <PermissionChipFrame
      tier={tier}
      label={label}
      tip={tip}
      disabled={disabled}
      lazy
      note={t('herdr.permission.lazyNote')}
      popRef={popRef}
      open={open}
      onToggle={setOpen}
      onPick={(next) => {
        popRef.current?.hidePopover()
        onChange(next)
      }}
    />
  )
}
