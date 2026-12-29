/**
 * Codex `/new` and `/clear` session-reset orchestration for `HerdrTranscriptService`.
 *
 * When `/new` or `/clear` is delivered to a live `codex` terminal, Codex starts a
 * fresh thread without closing its previous rollout/lock descriptors or rewriting
 * its initial launch argv (`codex resume <old-uuid>`). Recording the left session ID
 * and clearing stale `vela.session` / `alma.session` labels lets binding immediately
 * switch to `pending` (`awaiting_transcript`) and bind the newly created rollout as
 * soon as it opens, while still allowing a later in-TUI `/resume` back to the old
 * thread once its writer lock `mtime` advances past the reset timestamp.
 *
 * Only `transcript-service.ts` imports this module; lower layers consult the pure
 * leaf `codex-left-session.ts` instead so no import cycle forms.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  parseHerdrSessionLabel,
  toStaticResumeTarget,
} from '../../shared/herdr-resume.ts'
import type { CodexSessionResetTracker } from './codex-left-session.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import { invalidateRemoteMachineLook } from './remote-look.ts'
import {
  type TranscriptCacheEntry,
  validateManualBinding,
} from './transcript-load.ts'
import {
  scheduleSendNudgeTimers,
  toBindingTerminal,
  type WatchEntry,
} from './transcript-watch.ts'

const CODEX_RESET_CMD_RE = /^\/(?:new|clear)$/i

/** True when `text` is a single-line Codex `/new` or `/clear` session-reset command. */
function isCodexSessionResetCommand(text: string): boolean {
  const trimmed = text.trim()
  return Boolean(
    trimmed && !/[\r\n]/.test(trimmed) && CODEX_RESET_CMD_RE.test(trimmed),
  )
}

/** Extracts any currently bound or persisted Codex session IDs on `terminal` prior to `/new`. */
function collectCurrentCodexSessionIds(
  terminal: HerdrTerminal,
  cachedBinding?: SessionBinding | null,
): string[] {
  const ids = new Set<string>()
  if (
    cachedBinding &&
    (cachedBinding.kind === 'file' || cachedBinding.kind === 'pending') &&
    cachedBinding.engine === 'codex' &&
    cachedBinding.sessionId
  ) {
    ids.add(cachedBinding.sessionId.toLowerCase())
  }
  for (const key of ['vela.session', 'alma.session'] as const) {
    const raw = terminal.labels[key]
    if (!raw) continue
    const target = toStaticResumeTarget(parseHerdrSessionLabel(raw, 'codex'))
    if (target?.engine === 'codex' && target.sessionId) {
      ids.add(target.sessionId.toLowerCase())
    }
  }
  return [...ids]
}

/** True when `terminal` is running `codex` (by live foreground/launch argv or engine metadata). */
function isCodexTerminal(terminal: HerdrTerminal | undefined): boolean {
  if (!terminal) return false
  if (detectTerminalEngine(toBindingTerminal(terminal)) === 'codex') return true
  return terminal.engine?.trim().toLowerCase() === 'codex'
}

type CodexResetDeps = {
  address: string
  codexResets: CodexSessionResetTracker
  io: TranscriptIO
  cache: Map<string, TranscriptCacheEntry>
  manualBindings: Map<string, ManualBinding>
  persistedSessionLabels: Set<string>
  inFlightLoads: Map<string, unknown>
  watched: Map<string, WatchEntry>
  delaysMs: readonly [number, number]
  isActive: () => boolean
  clearTransient: (address: string) => void
  labelFn?: (
    terminal: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  onRefresh: () => void
}

/** Clears stale Codex transcript state, labels, and cache on `/new` or `/clear` and triggers rebind polls. */
function executeCodexBindingReset(
  input: CodexResetDeps & { terminal: HerdrTerminal },
): void {
  const { address, terminal } = input
  const prevCached = input.cache.get(address)
  input.codexResets.noteReset(
    address,
    collectCurrentCodexSessionIds(terminal, prevCached?.binding),
  )
  if (terminal.machine) invalidateRemoteMachineLook(input.io, terminal.machine)
  input.manualBindings.delete(address)
  for (const key of [...input.persistedSessionLabels]) {
    if (key.startsWith(`${address}:`)) input.persistedSessionLabels.delete(key)
  }
  input.clearTransient(address)
  prevCached?.reader?.invalidatePrefetch()
  input.cache.delete(address)
  input.inFlightLoads.delete(address)
  void Promise.resolve(
    input.labelFn?.(address, { 'vela.session': '', 'alma.session': '' }),
  ).catch(() => {})
  if (!input.isActive()) return
  input.onRefresh()
  const entry = input.watched.get(address)
  if (entry) {
    scheduleSendNudgeTimers({
      entry,
      delaysMs: input.delaysMs,
      getMessages: () => undefined,
      isActive: input.isActive,
      onRefresh: input.onRefresh,
    })
  }
}

/** Validates and applies manual transcript binding state, clearing transient buffers and allowing left Codex sessions. */
export function prepareManualTranscriptBind(input: {
  address: string
  terminal: HerdrTerminal | undefined
  sessionId: string
  path: string
  io: TranscriptIO
  codexResets: CodexSessionResetTracker
  manualBindings: Map<string, ManualBinding>
  cache: Map<string, TranscriptCacheEntry>
  inFlightLoads: Map<string, unknown>
  inFlightVelaEarlier: Map<string, unknown>
  clearTransient: (address: string) => void
}): void {
  const { address, terminal } = input
  const manual = validateManualBinding({
    address,
    terminal,
    sessionId: input.sessionId,
    path: input.path,
    io: input.io,
  })
  if (terminal?.machine) invalidateRemoteMachineLook(input.io, terminal.machine)
  input.codexResets.allowSession(address, manual.sessionId)
  input.manualBindings.set(address, manual)
  input.clearTransient(address)
  input.cache.get(address)?.reader?.invalidatePrefetch()
  input.cache.delete(address)
  input.inFlightLoads.delete(address)
  input.inFlightVelaEarlier.delete(address)
}

/** Routes `HerdrTranscriptService.notifySent`: unbinds Codex on `/new`|`/clear`, else nudges active watchers. */
export function handleTranscriptNotifySent(
  input: CodexResetDeps & {
    sentText: string | undefined
    paused: boolean
    terminal: HerdrTerminal | undefined
    onLiveStreamNotifySent: (address: string) => void
  },
): void {
  const { address, sentText, terminal } = input
  if (
    terminal &&
    sentText &&
    isCodexSessionResetCommand(sentText) &&
    isCodexTerminal(terminal)
  ) {
    executeCodexBindingReset({ ...input, terminal })
    return
  }
  if (input.paused) return
  const entry = input.watched.get(address)
  if (!entry) return
  input.onLiveStreamNotifySent(address)
  scheduleSendNudgeTimers({
    entry,
    delaysMs: input.delaysMs,
    getMessages: () => input.cache.get(address)?.state.messages,
    isActive: input.isActive,
    onRefresh: input.onRefresh,
  })
}
