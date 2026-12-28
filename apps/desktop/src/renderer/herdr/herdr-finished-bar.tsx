/**
 * Read-only finished terminal lifecycle UI for `HerdrChatView`:
 * - `HerdrFinishedBar`: exit status summary, "New agent here" prefilled relaunch, and `terminal.rm` cleanup.
 * - `HerdrFinishedScreen`: read-only `terminal.read` snapshot for unbound finished terminals
 *   (avoiding a failing `terminal.attach` against non-live terminals).
 */

import {
  CheckCircle2,
  Loader2,
  Moon,
  Play,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import { hasResumableHerdrSession } from '../../shared/herdr-resume.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { formatApprovalAge } from '../format.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { getHerdrBridge } from './herdr-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { buildNewAgentPrefillForTerminal } from './use-herdr-shortcuts.ts'
import {
  detectHerdrTerminalEngine,
  herdrTerminalTitle,
} from './view-helpers.ts'
import {
  useHerdrWorktreeCleanup,
  WorktreeCleanupDialog,
} from './worktree-cleanup-dialog.tsx'

const RELAUNCHABLE_ENGINES = new Set([
  'claude',
  'agy',
  'codex',
  'pi',
  'vela',
  'zsh',
])

export function formatFinishedSummary(
  terminal: HerdrTerminal,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): {
  label: string
  failed: boolean
} {
  const parts: string[] = []
  let failed = false
  if (terminal.exit_code !== null) {
    if (terminal.exit_code === 0) {
      parts.push(t('herdr.finished.exitZero'))
    } else {
      parts.push(t('herdr.finished.exitCode', { code: terminal.exit_code }))
      failed = true
    }
  } else if (terminal.signal !== null) {
    parts.push(t('herdr.finished.stoppedSignal', { signal: terminal.signal }))
    failed = true
  } else if (terminal.reason) {
    parts.push(t('herdr.finished.withReason', { reason: terminal.reason }))
    failed = terminal.reason !== 'exited'
  } else {
    parts.push(t('common.status.finished'))
  }

  if (terminal.finished_ms) {
    const ago = formatApprovalAge(new Date(terminal.finished_ms).toISOString())
    if (ago) parts.push(ago)
  }

  return { label: parts.join(' · '), failed }
}

function normalizeSpaceFolder(folder: string | null | undefined): string {
  if (!folder) return ''
  const trimmed = folder.trim().replaceAll('\\', '/')
  if (!trimmed) return ''
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
}

function resolveFinishedSpaceId(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): string | undefined {
  const fromTarget = (target: HerdrTerminal): string | undefined => {
    const docId = findHerdrDocEntry(
      target.address,
      target.machine,
      snapshot?.docs,
    )?.space.id?.trim()
    if (docId && !docId.startsWith('folder:')) return docId
    const labelId = target.labels[HERDR_SPACE_LABEL]?.trim()
    if (labelId && !labelId.startsWith('folder:')) return labelId
    return undefined
  }

  const direct = fromTarget(terminal)
  if (direct) return direct

  const machineKey = terminal.machine ?? ''
  if (snapshot) {
    const byAddr = new Map(
      snapshot.terminals.map((item) => [item.address, item]),
    )
    let cursor = terminal.parent
    const visited = new Set<string>([terminal.address])
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      const parent = byAddr.get(cursor)
      if (!parent || (parent.machine ?? '') !== machineKey) break
      const parentSpace = fromTarget(parent)
      if (parentSpace) return parentSpace
      cursor = parent.parent
    }

    const cwd = normalizeSpaceFolder(terminal.foreground?.cwd || terminal.cwd)
    const spaces = snapshot.docs[machineKey]?.spaces ?? []
    let best: { id: string; len: number } | undefined
    for (const space of spaces) {
      const root = normalizeSpaceFolder(space.folder)
      if (
        !root ||
        root === '/' ||
        (cwd !== root && !cwd.startsWith(`${root}/`))
      ) {
        continue
      }
      if (!best || root.length > best.len) {
        best = { id: space.id, len: root.length }
      }
    }
    if (best && !best.id.startsWith('folder:')) return best.id
  }

  return undefined
}

export function buildRelaunchPrefill(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): NewAgentPrefill {
  const base = buildNewAgentPrefillForTerminal(terminal, snapshot)
  const spaceId = base.spaceId ?? resolveFinishedSpaceId(terminal, snapshot)
  const detected = detectHerdrTerminalEngine(terminal)
  return {
    ...base,
    ...(spaceId ? { spaceId } : {}),
    ...(detected && RELAUNCHABLE_ENGINES.has(detected)
      ? { agent: detected }
      : {}),
  }
}

function useTrackedTerminalActionState(address: string): {
  busy: boolean
  setBusy: (next: boolean) => void
  error: string | null
  setError: (next: string | null) => void
  latestAddressRef: { current: string }
} {
  const [trackedAddress, setTrackedAddress] = useState(address)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latestAddressRef = useRef(address)
  latestAddressRef.current = address

  useEffect(() => {
    latestAddressRef.current = address
    return () => {
      latestAddressRef.current = ''
    }
  }, [address])

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setBusy(false)
    setError(null)
  }

  return { busy, setBusy, error, setError, latestAddressRef }
}

export function HerdrSleepingBar({
  terminal,
  onWakeTerminal,
}: {
  terminal: HerdrTerminal
  onWakeTerminal?: (terminal: HerdrTerminal, reused: boolean) => void
}) {
  const { t } = useI18n()
  const {
    busy: waking,
    setBusy: setWaking,
    error,
    setError,
    latestAddressRef,
  } = useTrackedTerminalActionState(terminal.address)

  const handleWake = async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.wakeTerminal || waking) return
    const targetAddress = terminal.address
    setWaking(true)
    setError(null)
    try {
      const res = await bridge.wakeTerminal(targetAddress)
      if (latestAddressRef.current !== targetAddress) return
      if (res.woken) {
        onWakeTerminal?.(res.terminal, res.terminal.address === targetAddress)
      } else {
        setError(t('herdr.sleeping.wakeFailed'))
      }
    } catch (cause) {
      if (latestAddressRef.current === targetAddress) {
        setError(errorMessage(cause) || t('herdr.sleeping.wakeFailed'))
      }
    } finally {
      if (latestAddressRef.current === targetAddress) setWaking(false)
    }
  }

  return (
    <div
      className="flex flex-col gap-1.5 px-3.5 py-2 rounded-paper border border-hairline bg-paper text-ink"
      data-herdr-sleeping-bar={terminal.address}
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {waking ? (
            <Loader2
              size={14}
              className="flex-none animate-spin text-muted"
              aria-hidden="true"
            />
          ) : (
            <Moon
              size={14}
              className="flex-none text-muted"
              aria-hidden="true"
            />
          )}
          <span className="text-[length:var(--vela-text-xs)] text-muted truncate">
            {waking ? t('herdr.sleeping.waking') : t('herdr.sleeping.banner')}
          </span>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={waking}
          disabled={waking}
          data-herdr-wake-btn={terminal.address}
          onClick={() => void handleWake()}
        >
          <Play size={12} aria-hidden="true" />
          <span>{t('herdr.sleeping.wake')}</span>
        </Button>
      </div>
      {error ? (
        <p
          className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function HerdrFinishedBar({
  terminal,
  snapshot,
  canResume,
  onResumeTerminal,
  onNewAgent,
  onRemoved,
}: {
  terminal: HerdrTerminal
  snapshot?: HerdrSnapshot
  canResume?: boolean
  onResumeTerminal?: (terminal: HerdrTerminal, reused: boolean) => void
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  onRemoved?: () => void
}) {
  const { t } = useI18n()
  const {
    busy: resuming,
    setBusy: setResuming,
    error,
    setError,
    latestAddressRef,
  } = useTrackedTerminalActionState(terminal.address)
  const cleanup = useHerdrWorktreeCleanup({
    onError: (msg) => {
      if (latestAddressRef.current === terminal.address) setError(msg)
    },
    onCompleted: (_action, addr) => {
      if (latestAddressRef.current === addr) onRemoved?.()
    },
  })
  const removing = cleanup.probingAddress === terminal.address

  const summary = formatFinishedSummary(terminal, t)
  const showResume = Boolean(
    onResumeTerminal && (canResume ?? hasResumableHerdrSession(terminal)),
  )

  const handleResume = async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.resumeTerminal || resuming || removing) return
    const targetAddress = terminal.address
    setResuming(true)
    setError(null)
    try {
      const result = await bridge.resumeTerminal(targetAddress)
      if (latestAddressRef.current !== targetAddress) return
      if (result.resumed) {
        onResumeTerminal?.(result.terminal, result.reused)
      } else {
        setError(t('herdr.finished.resumeFailed'))
        setResuming(false)
      }
    } catch (cause) {
      if (latestAddressRef.current === targetAddress) {
        setError(errorMessage(cause) || t('herdr.finished.resumeFailed'))
        setResuming(false)
      }
    }
  }

  const handleRemove = (trigger: HTMLButtonElement) => {
    if (removing || resuming) return
    setError(null)
    void cleanup.requestAction({
      action: 'rm',
      terminal,
      title: herdrTerminalTitle(terminal, snapshot),
      trigger,
    })
  }

  return (
    <div
      className="flex flex-col gap-2 px-4 py-3 rounded-paper border border-hairline bg-paper text-ink"
      data-herdr-finished-bar={terminal.address}
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2 min-w-0">
          {summary.failed ? (
            <XCircle
              size={15}
              className="flex-none text-accent-ink"
              aria-hidden="true"
            />
          ) : (
            <CheckCircle2
              size={15}
              className="flex-none text-teal"
              aria-hidden="true"
            />
          )}
          <span className="text-[length:var(--vela-text-sm)] font-medium text-ink truncate">
            {summary.label}
          </span>
        </div>
        <div className="flex flex-none items-center gap-2">
          {showResume ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={resuming}
              disabled={resuming || removing}
              onClick={() => void handleResume()}
            >
              <Play size={13} aria-hidden="true" />
              <span>{t('herdr.finished.resumeSession')}</span>
            </Button>
          ) : null}
          {onNewAgent ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={removing || resuming}
              onClick={() =>
                onNewAgent(buildRelaunchPrefill(terminal, snapshot))
              }
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('herdr.finished.newAgentHere')}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={removing}
            disabled={removing || resuming}
            onClick={(event) => handleRemove(event.currentTarget)}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>{t('common.action.remove')}</span>
          </Button>
        </div>
      </div>
      {error ? (
        <p
          className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      <WorktreeCleanupDialog
        state={cleanup.active}
        onCancel={cleanup.cancel}
        onError={(msg) => {
          if (latestAddressRef.current === terminal.address) setError(msg)
        }}
        onCompleted={(_action, addr) => {
          if (latestAddressRef.current === addr) onRemoved?.()
        }}
      />
    </div>
  )
}

export function HerdrFinishedScreen({ address }: { address: string }) {
  const { t } = useI18n()
  const [loading, setLoading] = useState(true)
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setText(null)
    setError(null)
    void vela.herdr
      .readScreen(address)
      .then(
        (res) => {
          if (cancelled) return
          setText(res.text)
        },
        (cause) => {
          if (cancelled) return
          setError(errorMessage(cause))
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [address])

  return (
    <div
      className="flex flex-1 flex-col min-h-0 px-4 py-3"
      data-herdr-finished-screen={address}
    >
      {loading ? (
        <div
          className="flex flex-1 items-center justify-center gap-2 text-muted text-[length:var(--vela-text-sm)]"
          role="status"
          aria-busy="true"
        >
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          <span>{t('herdr.finished.loadingScreen')}</span>
        </div>
      ) : error ? (
        <div
          className="p-3 rounded-inner border border-hairline bg-paper text-accent-ink text-[length:var(--vela-text-xs)]"
          role="alert"
        >
          {error}
        </div>
      ) : text && text.trim().length > 0 ? (
        <pre className="m-0 flex-1 min-h-0 overflow-auto p-3.5 rounded-inner border border-hairline bg-inverse text-on-inverse font-mono text-[12.5px] leading-[1.45] whitespace-pre-wrap break-words">
          {text}
        </pre>
      ) : (
        <div className="flex flex-1 items-center justify-center text-muted text-[length:var(--vela-text-sm)]">
          {t('herdr.finished.noOutput')}
        </div>
      )}
    </div>
  )
}
