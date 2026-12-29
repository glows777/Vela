/**
 * Overflow `⋯` menu for `HerdrTopbar`: houses secondary actions (`Open in Herdr`,
 * `Switch Chat / Terminal`, and `Copy terminal address`) with click-outside and
 * Escape dismissal.
 */

import {
  ArrowLeftRight,
  Copy,
  ExternalLink,
  MoreHorizontal,
  RotateCw,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { type RefObject, useCallback, useRef, useState } from 'react'
import { type HerdrTerminal, normalizeHerdrEngine } from '../../shared/herdr.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import { transferComposerDraft } from '../components/composer-drafts.ts'
import { useStoreSelector } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import {
  resolveExternalTerminalName,
  useTerminalProfile,
} from '../terminal-profile-store.ts'
import { cn } from '../ui/cn.ts'
import { useDialogPresence, usePopoverDismiss } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'

const RESTARTABLE_HERDR_ENGINES: ReadonlySet<string> = new Set([
  'agy',
  'claude',
  'codex',
  'pi',
  'vela',
])

/** Terminal-scoped topbar & interrupt callbacks that guard stale async errors across switches. */
export function useHerdrTerminalActions(
  address: string,
  machine: string | null,
  cwd: string,
  activeAddressRef: RefObject<string>,
  setNotice: (notice: string | null) => void,
  restartOpts?: {
    isLive: boolean
    engine?: string | null
    onResumeTerminal?: (terminal: HerdrTerminal, reused: boolean) => void
    onSelectTerminal?: (address: string) => void
  },
) {
  const { t } = useI18n()
  const [restartingAddress, setRestartingAddress] = useState<string | null>(
    null,
  )
  const defaultTerminal = useStoreSelector(
    (state) => state.settings?.defaultTerminal,
  )
  const { snapshot: terminalProfile } = useTerminalProfile(defaultTerminal)
  const isBridgeAddress = isBridgeTerminalAddress(address)
  const canOpenLocalFolder =
    !isBridgeAddress && machine === null && Boolean(cwd)
  const openFolderTerminalLabel = canOpenLocalFolder
    ? t('herdr.spaceMenu.openFolderIn', {
        terminal: resolveExternalTerminalName(terminalProfile),
      })
    : undefined
  const normEngine = normalizeHerdrEngine(restartOpts?.engine)
  const canRestartAgent = Boolean(
    restartOpts?.isLive &&
      normEngine &&
      RESTARTABLE_HERDR_ENGINES.has(normEngine) &&
      typeof vela.herdr.restartTerminal === 'function',
  )

  const handleOpenInHerdr = useCallback(async () => {
    setNotice(null)
    try {
      await vela.herdr.openInHerdr(address)
    } catch (cause) {
      if (activeAddressRef.current === address) setNotice(errorMessage(cause))
    }
  }, [address, activeAddressRef, setNotice])

  const handleOpenFolderInTerminal = useCallback(() => {
    if (!canOpenLocalFolder || !cwd) return
    setNotice(null)
    void vela.openFolderInApp(cwd, 'terminal').catch((cause) => {
      if (activeAddressRef.current === address) setNotice(errorMessage(cause))
    })
  }, [address, activeAddressRef, canOpenLocalFolder, cwd, setNotice])

  const handleCopyAddress = useCallback(() => {
    setNotice(null)
    void vela.copyMessageCode(address).catch((cause) => {
      if (activeAddressRef.current === address) setNotice(errorMessage(cause))
    })
  }, [address, activeAddressRef, setNotice])

  const handleStop = useCallback(() => {
    setNotice(null)
    void vela.herdr.interrupt(address).catch((cause) => {
      if (activeAddressRef.current === address) setNotice(errorMessage(cause))
    })
  }, [address, activeAddressRef, setNotice])

  const handleRestartAgent = useCallback(() => {
    const restartFn = vela.herdr.restartTerminal
    if (
      !canRestartAgent ||
      typeof restartFn !== 'function' ||
      restartingAddress === address
    ) {
      return
    }
    setNotice(null)
    setRestartingAddress(address)
    void restartFn(address)
      .then((res) => {
        if (!res.ok) {
          if (activeAddressRef.current === address) setNotice(res.message)
          return
        }
        if (res.terminal.address !== address) {
          transferComposerDraft(
            `herdr:${address}`,
            `herdr:${res.terminal.address}`,
          )
        }
        if (restartOpts?.onResumeTerminal) {
          restartOpts.onResumeTerminal(
            res.terminal,
            res.terminal.address === address,
          )
        } else {
          restartOpts?.onSelectTerminal?.(res.terminal.address)
        }
      })
      .catch((cause) => {
        if (activeAddressRef.current === address) setNotice(errorMessage(cause))
      })
      .finally(() => {
        setRestartingAddress((prev) => (prev === address ? null : prev))
      })
  }, [
    address,
    activeAddressRef,
    canRestartAgent,
    restartOpts,
    restartingAddress,
    setNotice,
  ])

  return {
    handleOpenInHerdr,
    openFolderTerminalLabel,
    handleOpenFolderInTerminal: canOpenLocalFolder
      ? handleOpenFolderInTerminal
      : undefined,
    handleCopyAddress,
    handleStop,
    handleRestartAgent: canRestartAgent ? handleRestartAgent : undefined,
    restartingAgent: restartingAddress === address,
  }
}

export function HerdrTopbarMenu({
  terminalAddress,
  herdrAppAvailable,
  showModeSwitch,
  isMac,
  openFolderTerminalLabel,
  restartingAgent = false,
  onOpenInHerdr,
  onOpenFolderInTerminal,
  onToggleViewMode,
  onRestartAgent,
  onCopyAddress,
}: {
  terminalAddress: string
  herdrAppAvailable: boolean
  showModeSwitch: boolean
  isMac: boolean
  openFolderTerminalLabel?: string
  restartingAgent?: boolean
  onOpenInHerdr: () => void
  onOpenFolderInTerminal?: () => void
  onToggleViewMode: () => void
  onRestartAgent?: () => void
  onCopyAddress: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [trackedAddress, setTrackedAddress] = useState(terminalAddress)
  const wrapRef = useRef<HTMLDivElement>(null)

  if (trackedAddress !== terminalAddress) {
    setTrackedAddress(terminalAddress)
    setOpen(false)
  }

  const { present, contentRef } = useDialogPresence(open, 105)
  usePopoverDismiss(open, wrapRef, () => setOpen(false), {
    stopEscapePropagation: true,
  })

  const shortcutHint = isMac ? '⌘J' : 'Ctrl+J'
  const moreActionsLabel = t('herdr.topbar.moreActions')
  const canOpenInHerdr =
    herdrAppAvailable && !isBridgeTerminalAddress(terminalAddress)

  return (
    <div ref={wrapRef} className={styles.moreWrap}>
      <button
        type="button"
        className={styles.inspectorBtn}
        aria-label={moreActionsLabel}
        title={moreActionsLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        data-active={open ? 'true' : undefined}
        onClick={() => setOpen((prev) => !prev)}
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
      {present ? (
        <div
          ref={contentRef}
          data-state={open ? 'open' : 'closed'}
          aria-hidden={!open || undefined}
          inert={!open}
          className={cn('vela-dropdown origin-top-right', styles.moreMenu)}
          role="menu"
          aria-label={moreActionsLabel}
        >
          {canOpenInHerdr ? (
            <button
              type="button"
              role="menuitem"
              className={styles.moreMenuItem}
              onClick={() => {
                setOpen(false)
                onOpenInHerdr()
              }}
            >
              <span className={styles.moreMenuItemLeft}>
                <ExternalLink
                  size={13}
                  className="flex-none text-muted"
                  aria-hidden="true"
                />
                <span>{t('herdr.topbar.openInHerdr')}</span>
              </span>
            </button>
          ) : null}
          {openFolderTerminalLabel && onOpenFolderInTerminal ? (
            <button
              type="button"
              role="menuitem"
              className={styles.moreMenuItem}
              onClick={() => {
                setOpen(false)
                onOpenFolderInTerminal()
              }}
            >
              <span className={styles.moreMenuItemLeft}>
                <TerminalIcon
                  size={13}
                  className="flex-none text-muted"
                  aria-hidden="true"
                />
                <span>{openFolderTerminalLabel}</span>
              </span>
            </button>
          ) : null}
          {showModeSwitch ? (
            <button
              type="button"
              role="menuitem"
              className={styles.moreMenuItem}
              onClick={() => {
                setOpen(false)
                onToggleViewMode()
              }}
            >
              <span className={styles.moreMenuItemLeft}>
                <ArrowLeftRight
                  size={13}
                  className="flex-none text-muted"
                  aria-hidden="true"
                />
                <span>{t('herdr.topbar.switchChatTerminal')}</span>
              </span>
              <span className={styles.moreMenuHint}>{shortcutHint}</span>
            </button>
          ) : null}
          {onRestartAgent ? (
            <button
              type="button"
              role="menuitem"
              disabled={restartingAgent}
              data-herdr-restart-agent="true"
              className={styles.moreMenuItem}
              onClick={() => {
                setOpen(false)
                onRestartAgent()
              }}
            >
              <span className={styles.moreMenuItemLeft}>
                <RotateCw
                  size={13}
                  className={cn(
                    'flex-none text-muted',
                    restartingAgent && 'animate-spin',
                  )}
                  aria-hidden="true"
                />
                <span>
                  {restartingAgent
                    ? t('herdr.topbar.restartingAgent')
                    : t('herdr.topbar.restartAgent')}
                </span>
              </span>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className={styles.moreMenuItem}
            onClick={() => {
              setOpen(false)
              onCopyAddress()
            }}
          >
            <span className={styles.moreMenuItemLeft}>
              <Copy
                size={13}
                className="flex-none text-muted"
                aria-hidden="true"
              />
              <span>{t('herdr.topbar.copyTerminalAddress')}</span>
            </span>
          </button>
        </div>
      ) : null}
    </div>
  )
}
