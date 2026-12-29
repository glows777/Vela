/** Normalization and snapshot reduction for `herdr-core` records, events, and `herdr-app` docs. */

import { randomUUID } from 'node:crypto'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_SEEN_LABEL,
  type HerdrAppDoc,
  type HerdrFirstMessage,
  type HerdrForeground,
  type HerdrMachine,
  type HerdrRunInput,
  type HerdrSpace,
  type HerdrStatus,
  type HerdrTab,
  type HerdrTabPane,
  type HerdrTemplate,
  type HerdrTerminal,
  normalizeHerdrEngine,
  terminalMachineOf,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import { prepareEngineLaunch } from './adapters/launch-prep.ts'

export type HerdrCoreEvent = {
  type: string
  terminal?: string
  machine?: string
  data?: unknown
}

const INTERPRETERS = new Set(['node', 'bun', 'python', 'python3'])
const NON_SCRIPT_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '-m'])
const SHELL_COMMANDS = new Set([
  'zsh',
  'bash',
  'fish',
  'sh',
  'dash',
  'ksh',
  'tcsh',
  'csh',
  'ash',
  'nu',
  'nushell',
  'pwsh',
  'powershell',
  'cmd',
])

export type ParsedHerdrEventMessage =
  | { kind: 'ignore' }
  | { kind: 'heartbeat' }
  | { kind: 'invalid_json' }
  | { kind: 'malformed_missed' }
  | { kind: 'missed'; seq: number; terminals: unknown[] }
  | {
      kind: 'doc'
      seq?: number
      machine: string | null
      name: string | null
    }
  | {
      kind: 'terminal'
      seq?: number
      type: string
      terminal?: string
      machine?: string
      data: unknown
    }

/** Parses one JSONL message from `herdr-core`'s `events.subscribe` stream. */
export function parseHerdrEventLine(line: string): ParsedHerdrEventMessage {
  let message: unknown
  try {
    message = JSON.parse(line)
  } catch {
    return { kind: 'invalid_json' }
  }
  if (!isRecord(message)) return { kind: 'ignore' }
  const { method, params } = message
  if (method === 'heartbeat') return { kind: 'heartbeat' }
  if (method === 'missed') {
    if (
      !isRecord(params) ||
      typeof params.seq !== 'number' ||
      !Array.isArray(params.terminals)
    ) {
      return { kind: 'malformed_missed' }
    }
    return { kind: 'missed', seq: params.seq, terminals: params.terminals }
  }
  if (
    method !== 'event' ||
    !isRecord(params) ||
    typeof params.type !== 'string'
  ) {
    return { kind: 'ignore' }
  }
  const seq = typeof params.seq === 'number' ? params.seq : undefined
  if (params.type === 'doc') {
    const data = isRecord(params.data) ? params.data : null
    return {
      kind: 'doc',
      seq,
      machine: typeof params.machine === 'string' ? params.machine : null,
      name: typeof data?.name === 'string' ? data.name : null,
    }
  }
  return {
    kind: 'terminal',
    seq,
    type: params.type,
    terminal: typeof params.terminal === 'string' ? params.terminal : undefined,
    machine: typeof params.machine === 'string' ? params.machine : undefined,
    data: params.data,
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function stringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

function normalizeStatus(value: unknown): HerdrStatus | null {
  if (!isRecord(value) || typeof value.state !== 'string') return null
  return {
    state: value.state,
    ...(typeof value.app === 'string' ? { app: value.app } : {}),
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(typeof value.msg === 'string' ? { msg: value.msg } : {}),
    ...(typeof value.kind === 'string' || value.kind === null
      ? { kind: value.kind }
      : {}),
    ...(typeof value.progress === 'number' || value.progress === null
      ? { progress: value.progress }
      : {}),
  }
}

function normalizeRecords(value: unknown): Record<string, HerdrStatus> {
  if (!isRecord(value)) return {}
  const out: Record<string, HerdrStatus> = {}
  for (const [key, entry] of Object.entries(value)) {
    const status = normalizeStatus(entry)
    if (status) out[key] = status
  }
  return out
}

function normalizeForeground(value: unknown): HerdrForeground | null {
  if (
    !isRecord(value) ||
    typeof value.pid !== 'number' ||
    typeof value.name !== 'string'
  ) {
    return null
  }
  return {
    pid: value.pid,
    name: value.name,
    argv: stringArray(value.argv),
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
  }
}

function normalizeFirstMessage(value: unknown): HerdrFirstMessage | null {
  if (!isRecord(value) || typeof value.sent !== 'boolean') return null
  return {
    sent: value.sent,
    ...(typeof value.reason === 'string' || value.reason === null
      ? { reason: value.reason }
      : {}),
    ...(typeof value.started === 'boolean' || value.started === null
      ? { started: value.started }
      : {}),
    ...(typeof value.turn === 'number' || value.turn === null
      ? { turn: value.turn }
      : {}),
  }
}

function engineFromArgv(argv: readonly string[]): string | null {
  const effective = unwrapHerdrShellArgv(argv)
  const first = normalizeHerdrEngine(effective[0])
  if (!first) return null
  if (!INTERPRETERS.has(first)) return first
  for (const word of effective.slice(1)) {
    if (NON_SCRIPT_FLAGS.has(word) || word === '--') return first
    if (!word.startsWith('-')) return normalizeHerdrEngine(word) ?? first
  }
  return first
}

function inferEngine(
  status: HerdrStatus | null,
  foreground: HerdrForeground | null,
  argv: readonly string[],
): string | null {
  const reported = normalizeHerdrEngine(status?.app)
  if (reported) return reported
  if (foreground) {
    const fg =
      foreground.argv.length > 0
        ? engineFromArgv(foreground.argv)
        : normalizeHerdrEngine(foreground.name)
    if (fg) return fg
  }
  return argv.length > 0 ? engineFromArgv(argv) : null
}

function isShellCommand(raw: string | null | undefined): boolean {
  const normalized = normalizeHerdrEngine(raw)
  return normalized !== null && SHELL_COMMANDS.has(normalized)
}

function isShellForeground(foreground: HerdrForeground | null): boolean {
  if (!foreground) return false
  const name = foreground.name.trim()
  if (name) return isShellCommand(name)
  const first = foreground.argv[0]?.trim()
  return first ? isShellCommand(first) : false
}

function isShellArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false
  const effective = unwrapHerdrShellArgv(argv)
  return isShellCommand(effective[0])
}

/**
 * Clears stale OSC 7501 agent `status` left behind after an agent exits back to
 * its host shell (`herdr-core#57`), preventing phantom `working`/`done` badges.
 * Preserves active status when a child subshell runs under a live agent (`fg.pid !== pid`).
 */
export function dropLeftStatus(terminal: HerdrTerminal): HerdrTerminal {
  if (terminal.state !== 'live' || !terminal.status) return terminal
  if (!terminal.status.state && !terminal.status.app) return terminal
  const fg = terminal.foreground
  if (!fg?.pid || !isShellForeground(fg)) return terminal
  const returnedToHostShell =
    terminal.pid !== null ? fg.pid === terminal.pid : isShellArgv(terminal.argv)
  if (!returnedToHostShell) return terminal
  return {
    ...terminal,
    status: null,
    engine: inferEngine(null, fg, terminal.argv),
  }
}

export function normalizeTerminal(value: unknown): HerdrTerminal | null {
  if (!isRecord(value) || typeof value.address !== 'string') return null
  const argv = stringArray(value.argv)
  const status = normalizeStatus(value.status)
  const foreground = normalizeForeground(value.foreground)
  return dropLeftStatus({
    address: value.address,
    machine: terminalMachineOf(value.address),
    engine: inferEngine(status, foreground, argv),
    name: stringOrNull(value.name),
    title: typeof value.title === 'string' ? value.title : '',
    labels: stringMap(value.labels),
    argv,
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
    state: typeof value.state === 'string' ? value.state : 'live',
    created_ms: numberOrNull(value.created_ms) ?? 0,
    finished_ms: numberOrNull(value.finished_ms),
    pid: numberOrNull(value.pid),
    parent: stringOrNull(value.parent),
    cols: numberOrNull(value.cols) ?? 0,
    rows: numberOrNull(value.rows) ?? 0,
    keep: value.keep === true,
    reason: stringOrNull(value.reason),
    exit_code: numberOrNull(value.exit_code),
    signal: numberOrNull(value.signal),
    turn: numberOrNull(value.turn) ?? 0,
    reported: value.reported === true,
    status,
    status_ms: numberOrNull(value.status_ms),
    records: normalizeRecords(value.records),
    foreground,
    first_message: normalizeFirstMessage(value.first_message),
    template: stringOrNull(value.template),
    identity: typeof value.identity === 'string' ? value.identity : '',
  })
}

export function normalizeMachine(
  value: unknown,
  fallbackState?: string,
): HerdrMachine | null {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    typeof value.target !== 'string' ||
    typeof value.id !== 'string' ||
    typeof value.host !== 'string' ||
    typeof value.version !== 'string'
  ) {
    return null
  }
  const state =
    typeof value.state === 'string' ? value.state : (fallbackState ?? null)
  if (state === null) return null
  const keepsRunning =
    typeof value.keeps_running_after_logout === 'boolean'
      ? value.keeps_running_after_logout
      : null
  const lingerUser = stringOrNull(value.logout_linger_user)
  return {
    name: value.name,
    target: value.target,
    id: value.id,
    host: value.host,
    version: value.version,
    state,
    session: stringOrNull(value.session),
    temporary: value.temporary === true,
    via: value.via === true,
    since_ms: numberOrNull(value.since_ms),
    why: stringOrNull(value.why),
    ...(keepsRunning !== null
      ? { keeps_running_after_logout: keepsRunning }
      : {}),
    ...(lingerUser !== null ? { logout_linger_user: lingerUser } : {}),
  }
}

export function normalizeTemplate(value: unknown): HerdrTemplate | null {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    typeof value.command !== 'string'
  ) {
    return null
  }
  return {
    name: value.name,
    description: typeof value.description === 'string' ? value.description : '',
    command: value.command,
    error: stringOrNull(value.error),
  }
}

function collectNodeTerminals(
  node: unknown,
  machine: string | null,
  seen: Set<string>,
  out: string[],
  panes: Record<string, HerdrTabPane>,
): void {
  if (!isRecord(node)) return
  const content = node.content
  if (
    isRecord(content) &&
    typeof content.terminal === 'string' &&
    content.terminal
  ) {
    const addr =
      machine !== null && !content.terminal.includes('/')
        ? `${machine}/${content.terminal}`
        : content.terminal
    if (!seen.has(addr)) {
      seen.add(addr)
      out.push(addr)
    }
    const paneId = typeof node.id === 'string' ? node.id.trim() : ''
    const title = typeof node.title === 'string' ? node.title.trim() : ''
    if (!panes[addr] && (paneId || title)) {
      panes[addr] = title ? { paneId, title } : { paneId }
    }
    return
  }
  if (!Array.isArray(node.children)) return
  for (const child of node.children) {
    collectNodeTerminals(child, machine, seen, out, panes)
  }
}

/** Parses a `herdr-app` layout doc and qualifies remote terminal IDs with `<machine>/`. */
export function parseHerdrAppDoc(
  machine: string | null,
  value: unknown,
  version: number,
): HerdrAppDoc {
  const spaces: HerdrSpace[] = []
  const rawSpaces =
    isRecord(value) && Array.isArray(value.spaces) ? value.spaces : []
  for (const rawSpace of rawSpaces) {
    if (
      !isRecord(rawSpace) ||
      typeof rawSpace.id !== 'string' ||
      !Array.isArray(rawSpace.tabs)
    ) {
      continue
    }
    const tabs: HerdrTab[] = []
    for (const rawTab of rawSpace.tabs) {
      if (!isRecord(rawTab) || typeof rawTab.id !== 'string') continue
      const terminals: string[] = []
      const panes: Record<string, HerdrTabPane> = {}
      collectNodeTerminals(rawTab.root, machine, new Set(), terminals, panes)
      tabs.push({
        id: rawTab.id,
        name: typeof rawTab.name === 'string' ? rawTab.name : '',
        terminals,
        ...(Object.keys(panes).length > 0 ? { panes } : {}),
      })
    }
    spaces.push({
      id: rawSpace.id,
      name: typeof rawSpace.name === 'string' ? rawSpace.name : '',
      folder:
        typeof rawSpace.folder === 'string' && rawSpace.folder
          ? rawSpace.folder
          : null,
      tabs,
    })
  }
  return { machine, version, spaces }
}

/** Applies a single terminal event from `events.subscribe` to the terminal map. */
export function applyTerminalEvent(
  terminals: Map<string, HerdrTerminal>,
  event: HerdrCoreEvent,
): boolean {
  const machine = event.machine?.trim() || undefined
  const qualifyAddress = (raw: string): string =>
    machine && !raw.includes('/') ? `${machine}/${raw}` : raw
  const qualifyRecord = (
    record: HerdrTerminal | null,
  ): HerdrTerminal | null => {
    if (!record?.address) return null
    if (!machine || record.address.includes('/')) return record
    const qualified = `${machine}/${record.address}`
    const parent =
      record.parent && !record.parent.includes('/')
        ? `${machine}/${record.parent}`
        : record.parent
    return {
      ...record,
      address: qualified,
      machine: terminalMachineOf(qualified),
      parent,
    }
  }
  const rawTerminal = event.terminal?.trim()
  const address = rawTerminal ? qualifyAddress(rawTerminal) : undefined
  switch (event.type) {
    case 'created':
    case 'restarted': {
      const record = qualifyRecord(normalizeTerminal(event.data))
      if (!record) return false
      terminals.set(record.address, record)
      return true
    }
    case 'removed':
      return address !== undefined && terminals.delete(address)
    case 'labels': {
      if (!isRecord(event.data)) return false
      if (event.data.record !== undefined) {
        const record = qualifyRecord(normalizeTerminal(event.data.record))
        if (record) {
          terminals.set(record.address, record)
          return true
        }
      }
      const existing = address ? terminals.get(address) : undefined
      if (!existing) return false
      terminals.set(existing.address, {
        ...existing,
        labels: stringMap(event.data.labels),
      })
      return true
    }
    default:
      break
  }

  const existing = address ? terminals.get(address) : undefined
  if (!existing) return false
  const data = isRecord(event.data) ? event.data : null

  switch (event.type) {
    case 'lost':
      if (!data) return false
      terminals.set(existing.address, {
        ...existing,
        state: 'live',
        reason: stringOrNull(data.reason),
        exit_code: numberOrNull(data.exit_code),
        signal: numberOrNull(data.signal),
        finished_ms: null,
        pid: null,
        foreground: null,
        engine: inferEngine(existing.status, null, existing.argv),
      })
      return true
    case 'finished':
      if (!data) return false
      terminals.set(existing.address, {
        ...existing,
        state: 'finished',
        reason: stringOrNull(data.reason),
        exit_code: numberOrNull(data.exit_code),
        signal: numberOrNull(data.signal),
        finished_ms: numberOrNull(data.finished_ms),
        foreground: null,
        engine: inferEngine(existing.status, null, existing.argv),
      })
      return true
    case 'keep':
      if (!data || typeof data.keep !== 'boolean') return false
      terminals.set(existing.address, { ...existing, keep: data.keep })
      return true
    case 'status': {
      if (!data) return false
      const status =
        'status' in data ? normalizeStatus(data.status) : existing.status
      const records =
        'records' in data ? normalizeRecords(data.records) : existing.records
      const reported =
        typeof data.reported === 'boolean' ? data.reported : existing.reported
      const status_ms =
        'status_ms' in data ? numberOrNull(data.status_ms) : existing.status_ms
      // Store raw status on the internal map so an agent emitting OSC 7501 just before
      // `herdr-core`'s foreground poll updates from the host shell does not lose its initial
      // status; snapshots project through `dropLeftStatus` while at the host shell.
      terminals.set(existing.address, {
        ...existing,
        status,
        records,
        reported,
        status_ms,
        engine: inferEngine(status, existing.foreground, existing.argv),
      })
      return true
    }
    case 'turn':
      if (!data || typeof data.turn !== 'number') return false
      terminals.set(existing.address, { ...existing, turn: data.turn })
      return true
    case 'title':
      if (!data || typeof data.title !== 'string') return false
      terminals.set(existing.address, { ...existing, title: data.title })
      return true
    case 'size':
      if (
        !data ||
        typeof data.cols !== 'number' ||
        typeof data.rows !== 'number'
      ) {
        return false
      }
      terminals.set(existing.address, {
        ...existing,
        cols: data.cols,
        rows: data.rows,
      })
      return true
    case 'foreground': {
      const foreground =
        event.data === null ? null : normalizeForeground(event.data)
      if (event.data !== null && foreground === null) return false
      terminals.set(
        existing.address,
        dropLeftStatus({
          ...existing,
          foreground,
          engine: inferEngine(existing.status, foreground, existing.argv),
        }),
      )
      return true
    }
    default:
      return false
  }
}

const GUI_BINDABLE_ENGINES = new Set(['claude', 'agy', 'codex', 'pi', 'vela'])

/**
 * Builds `terminal.run` params: delegates deterministic session pre-binding,
 * `--no-daemon`, and optional permission-bypass flags to each vertical
 * `HerdrEngineAdapter.prepareLaunch`, tags `vela.gui=1` for bindable AI engines,
 * and defaults `herdr.seen=0`.
 */
export function prepareRunParams(
  input: HerdrRunInput,
  options?: {
    idGenerator?: () => string
    home?: string
    env?: Record<string, string | undefined>
    piTelemetryExtensionPath?: string
    telemetry?: boolean
    allowProjectContext?: boolean
  },
): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  let labels: Record<string, string> = {
    [HERDR_SEEN_LABEL]: '0',
    ...input.labels,
  }
  const nextId = options?.idGenerator ?? randomUUID

  if (input.argv !== undefined) {
    let argv = [...input.argv]
    const engine = argv.length > 0 ? normalizeHerdrEngine(argv[0]) : null
    const permissionMode =
      input.bypassPermissions === false
        ? 'ask'
        : input.bypassPermissions === true
          ? 'bypass'
          : undefined
    const rawProjectRole = input.env?.VELA_PROJECT_ROLE
    const projectContextRole =
      options?.allowProjectContext !== false &&
      (rawProjectRole === 'main' || rawProjectRole === 'thread')
        ? rawProjectRole
        : undefined
    const effectiveEnv =
      options?.env !== undefined
        ? input.env
          ? { ...options.env, ...input.env }
          : options.env
        : input.env
          ? { ...process.env, ...input.env }
          : undefined
    const prepared = prepareEngineLaunch(engine, {
      argv,
      labels,
      bypassPermissions: input.bypassPermissions === true,
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      injectHostContext: input.injectHostContext === true,
      ...(projectContextRole ? { projectContextRole } : {}),
      ...(input.on !== undefined ? { on: input.on } : {}),
      ...(options?.home !== undefined ? { home: options.home } : {}),
      ...(effectiveEnv !== undefined ? { env: effectiveEnv } : {}),
      ...(options?.piTelemetryExtensionPath !== undefined
        ? { piTelemetryExtensionPath: options.piTelemetryExtensionPath }
        : {}),
      ...(options?.telemetry !== undefined
        ? { telemetry: options.telemetry }
        : {}),
      idGenerator: nextId,
    })
    if (prepared) {
      argv = prepared.argv
      labels = prepared.labels
    }
    if (
      engine &&
      GUI_BINDABLE_ENGINES.has(engine) &&
      !(HERDR_GUI_LAUNCH_LABEL in labels)
    ) {
      labels[HERDR_GUI_LAUNCH_LABEL] = '1'
    }
    params.argv = argv
  }
  if (input.line !== undefined) params.line = input.line
  if (input.cwd !== undefined) params.cwd = input.cwd
  if (input.env !== undefined) params.env = input.env
  params.labels = labels
  if (input.name !== undefined) params.name = input.name
  if (input.on !== undefined) params.on = input.on
  if (input.parent !== undefined) params.parent = input.parent
  if (input.keep !== undefined) params.keep = input.keep
  if (input.outliveParent !== undefined) {
    params.outlive_parent = input.outliveParent
  }
  if (input.noNotify !== undefined) params.no_notify = input.noNotify
  if (input.rm !== undefined) params.rm = input.rm
  if (input.size !== undefined) params.size = input.size
  return params
}
