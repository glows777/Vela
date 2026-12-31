/**
 * Canonical transcript state projection and binding signatures.
 * Strictly Electron-free and cycle-free.
 */

import type { Message } from '../../../shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrContextUsage,
  type HerdrTerminal,
  type HerdrTranscriptBinding,
  type HerdrTranscriptState,
} from '../../../shared/herdr.ts'
import { withCanonicalTurns } from '../../../shared/herdr-projectors/turn-merge.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from '../parsers/types.ts'
import { resolveDefaultTranscriptIdMode } from './addressing.ts'
import { toBindingTerminal } from './io.ts'
import type { ResolvedActiveBinding, TranscriptIdMode } from './types.ts'

export { type ResolvedActiveBinding, type TranscriptIdMode, toBindingTerminal }

const TITLE_SPINNER_RE = /^[\u2800-\u28ff✳✻✽✶✢·•⏳\s]+/
const normTitle = (s?: string) =>
  s ? s.replace(TITLE_SPINNER_RE, '').trim() || null : null

const toPublicBinding = (b: SessionBinding): HerdrTranscriptBinding =>
  b.kind === 'file'
    ? {
        kind: 'file',
        engine: b.engine,
        sessionId: b.sessionId,
        source: b.source,
      }
    : b

type Meta = {
  model?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
}

export const pickTranscriptMeta = (s?: Meta) =>
  s
    ? {
        ...(s.model ? { model: s.model } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        ...(s.permissionMode ? { permissionMode: s.permissionMode } : {}),
        ...(s.contextUsage ? { contextUsage: s.contextUsage } : {}),
      }
    : {}

const makeState = (
  terminal: string,
  binding: HerdrTranscriptBinding,
  extra?: Partial<HerdrTranscriptState<Message>>,
  workspaceCwd?: string,
): HerdrTranscriptState<Message> =>
  withCanonicalTurns(
    {
      terminal,
      binding,
      messages: [],
      hasEarlier: false,
      totalLines: 0,
      ...extra,
    },
    workspaceCwd ? { workspaceCwd } : undefined,
  )

export const unboundTranscriptState = (address: string, reason: string) =>
  makeState(address, { kind: 'unbound', engine: 'unknown', reason })

export const emptyBindingState = (
  address: string,
  binding: SessionBinding,
  error?: string,
) => makeState(address, toPublicBinding(binding), error ? { error } : undefined)

export const failedBindingState = (
  address: string,
  binding: SessionBinding,
  cached: HerdrTranscriptState<Message> | undefined,
  error: unknown,
) =>
  makeState(address, toPublicBinding(binding), {
    messages: cached?.messages ?? [],
    ...pickTranscriptMeta(cached),
    ...(cached?.sessionTitle ? { sessionTitle: cached.sessionTitle } : {}),
    hasEarlier: cached?.hasEarlier ?? false,
    totalLines: cached?.totalLines ?? 0,
    error: error instanceof Error ? error.message : String(error),
  })

export const parsedToTranscriptState = (
  address: string,
  binding: SessionBinding,
  parsed: Meta & {
    messages: Message[]
    hasEarlier: boolean
    totalLines: number
  },
  workspaceCwd?: string,
) =>
  makeState(
    address,
    toPublicBinding(binding),
    {
      messages: parsed.messages,
      ...pickTranscriptMeta(parsed),
      hasEarlier: parsed.hasEarlier,
      totalLines: parsed.totalLines,
    },
    workspaceCwd,
  )

export const bindingKeyOf = (b: SessionBinding): string =>
  b.kind === 'file'
    ? `file:${b.engine}:${b.sessionId}:${b.path}:${b.source}`
    : b.kind === 'vela-rpc'
      ? `vela:${b.sessionId}:${b.source}`
      : b.kind === 'pending'
        ? `pending:${b.engine}:${b.sessionId ?? ''}:${b.reason}`
        : `unbound:${b.engine}:${b.reason}`

export const manualBindingKeyOf = (m?: ManualBinding): string | null =>
  m ? `${m.engine}:${m.sessionId}:${m.path ?? ''}` : null

export function buildResolvedActiveBinding(
  terminal: HerdrTerminal,
  binding: SessionBinding,
  cached:
    | { bindingKey: string; reader?: { getIdMode(): TranscriptIdMode } }
    | undefined,
  io: Pick<TranscriptIO, 'homeDir' | 'agyDataDir' | 'isLocal'>,
): ResolvedActiveBinding {
  const idMode =
    binding.kind === 'file'
      ? cached?.reader && cached.bindingKey === bindingKeyOf(binding)
        ? cached.reader.getIdMode()
        : resolveDefaultTranscriptIdMode({
            isLocal: io.isLocal(terminal.machine),
            path: binding.path,
          })
      : undefined
  return {
    terminal,
    binding,
    homeDir: io.homeDir,
    ...(io.agyDataDir ? { agyDataDir: io.agyDataDir } : {}),
    ...(idMode ? { idMode } : {}),
  }
}

export function terminalBindingSignature(t: HerdrTerminal): string {
  const fg = t.foreground
  return JSON.stringify([
    t.machine,
    t.cwd,
    t.state,
    t.engine ?? null,
    t.pid ?? null,
    fg?.pid ?? null,
    fg?.name ?? null,
    fg?.cwd ?? null,
    t.status?.app ?? null,
    normTitle(t.title),
    normTitle(t.status?.title),
    t.labels['vela.session'] ?? null,
    t.labels[HERDR_GUI_LAUNCH_LABEL] ?? null,
    t.labels['alma.session'] ?? null,
    t.labels['pi.session_file'] ?? null,
    t.labels['herdr.resume'] ?? null,
    t.labels['hc.resume'] ?? null,
    t.labels['vela.keep_resume'] ?? null,
    t.records?.['7577']?.msg ?? null,
  ])
}

export function stateSignature(s: HerdrTranscriptState<Message>): string {
  const last = s.messages.at(-1)
  return JSON.stringify([
    s.binding,
    s.model ?? null,
    s.sessionTitle ?? null,
    s.effort ?? null,
    s.permissionMode ?? null,
    s.contextUsage?.usedTokens ?? null,
    s.contextUsage?.maxTokens ?? null,
    s.contextUsage?.percent ?? null,
    s.hasEarlier,
    s.totalLines,
    s.messages.length,
    last?.id ?? null,
    last?.text.length ?? 0,
    last?.tools?.length ?? 0,
    last?.tools?.at(-1)?.status ?? null,
    s.error ?? null,
  ])
}

export const isReusableTranscriptCache = (
  terminal: HerdrTerminal | undefined,
  cached:
    | {
        binding: SessionBinding
        bindingSig: string
        manualKey: string | null
        state: HerdrTranscriptState<Message>
      }
    | undefined,
  manual: ManualBinding | undefined,
): boolean =>
  Boolean(
    terminal &&
      cached &&
      cached.binding.kind !== 'unbound' &&
      cached.binding.kind !== 'pending' &&
      !cached.state.error &&
      cached.bindingSig === terminalBindingSignature(terminal) &&
      cached.manualKey === manualBindingKeyOf(manual),
  )
