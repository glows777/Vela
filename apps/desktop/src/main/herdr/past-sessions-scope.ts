/**
 * Approved `2A` workspace scoping, path exclusions, active-session deduplication,
 * and bounded 64 KiB JSONL head parsers for past CLI session discovery.
 * Strictly Electron-free.
 */

import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  type HerdrArchivedChat,
  type HerdrSnapshot,
  terminalMachineOf,
} from '../../shared/herdr.ts'
import { pathBasename } from '../../shared/herdr-projectors/terminal-classify.ts'
import {
  collectHerdrDocSpacesForMachine,
  stripHerdrMachinePrefix,
} from '../../shared/herdr-space.ts'
import { requireEngineCapabilityDriver } from './adapters/engine-driver.ts'
import {
  normalizePastSessionId,
  type PastWorkspaceSeed,
  pastSessionKey,
} from './archive-store.ts'
import { isValidSessionId } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  collectStaticIdentityClaims,
  resolveTerminalSessionIdentity,
} from './session-identity.ts'
import { resolveLocalTranscriptWithZstdFallback } from './transcript-store/io.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in workspace paths
const PATH_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const REMOTE_VELA_INTERNAL_RE =
  /(?:^|\/)\.vela\/(?:herdr-worktrees|projects)(?:\/|$)/

export function tryRealpathWithParent(
  absPath: string,
  resolveRealpath: (p: string) => string = realpathSync,
): string {
  try {
    return resolveRealpath(absPath)
  } catch {
    const parent = dirname(absPath)
    if (parent && parent !== absPath) {
      try {
        return join(resolveRealpath(parent), basename(absPath))
      } catch {
        // Parent does not exist either; return resolved path.
      }
    }
    return absPath
  }
}

export function stripTrailingSlashes(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

function matchesPrefixPath(candidate: string, prefix: string): boolean {
  const cleanPrefix = stripTrailingSlashes(prefix)
  const cleanCandidate = stripTrailingSlashes(candidate)
  return (
    cleanCandidate === cleanPrefix ||
    cleanCandidate.startsWith(`${cleanPrefix}/`)
  )
}

/**
 * Excludes transient temp folders (`/tmp`, `/private/tmp`, `/var/folders`,
 * `os.tmpdir()`) and Vela-managed internals (`~/.vela/herdr-worktrees`,
 * `~/.vela/projects`), canonicalizing local realpaths to block symlink escapes.
 */
export function isExcludedWorkspacePath(
  rawCwd: string,
  options: {
    isLocal: boolean
    homeDir: string
    velaAgentDir?: string
    tmpDir?: string
    resolveRealpath?: (p: string) => string
  },
): boolean {
  const trimmed = rawCwd.trim()
  if (!trimmed || PATH_CONTROL_CHARS_RE.test(trimmed)) return true
  if (options.isLocal ? !isAbsolute(trimmed) : !trimmed.startsWith('/')) {
    return true
  }

  const resolveRp = options.resolveRealpath ?? realpathSync
  const rawNorm = options.isLocal
    ? stripTrailingSlashes(resolve(trimmed))
    : stripTrailingSlashes(posix.normalize(trimmed))
  if (!rawNorm || rawNorm === '/') return true

  const candidates = new Set<string>([rawNorm])
  if (options.isLocal) {
    const canonical = stripTrailingSlashes(
      tryRealpathWithParent(rawNorm, resolveRp),
    )
    if (!canonical || canonical === '/') return true
    candidates.add(canonical)
  }

  const excludedPrefixes = new Set<string>([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
  ])

  const addLocalPrefix = (p: string | undefined) => {
    if (!p?.trim()) return
    const abs = stripTrailingSlashes(resolve(p.trim()))
    excludedPrefixes.add(abs)
    excludedPrefixes.add(
      stripTrailingSlashes(tryRealpathWithParent(abs, resolveRp)),
    )
  }

  if (options.isLocal) {
    addLocalPrefix(options.tmpDir ?? tmpdir())
    addLocalPrefix(join(options.homeDir, '.vela', 'herdr-worktrees'))
    addLocalPrefix(join(options.homeDir, '.vela', 'projects'))
    if (options.velaAgentDir) {
      addLocalPrefix(join(options.velaAgentDir, 'herdr-worktrees'))
      addLocalPrefix(join(options.velaAgentDir, 'projects'))
    }
  } else {
    for (const cand of candidates) {
      if (REMOTE_VELA_INTERNAL_RE.test(cand)) {
        return true
      }
    }
  }

  for (const cand of candidates) {
    for (const prefix of excludedPrefixes) {
      if (matchesPrefixPath(cand, prefix)) return true
    }
  }
  return false
}

function cleanExplicitSpaceId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed.startsWith('folder:')) return undefined
  return trimmed
}

/**
 * Collects approved `2A` known workspaces from Herdr Spaces, live/sleeping
 * terminals, manually archived chats, and optional extra providers (Projects).
 */
export function collectKnownWorkspaces(input: {
  snapshot: HerdrSnapshot
  manualChats: readonly HerdrArchivedChat[]
  extraWorkspaces?: readonly PastWorkspaceSeed[]
  homeDir: string
  velaAgentDir?: string
  tmpDir?: string
}): {
  local: PastWorkspaceSeed[]
  remoteByMachine: Map<string, PastWorkspaceSeed[]>
  signature: string
} {
  const localByKey = new Map<string, PastWorkspaceSeed>()
  const remoteByMachine = new Map<string, Map<string, PastWorkspaceSeed>>()

  const upsert = (seed: PastWorkspaceSeed) => {
    const cwd = seed.cwd.trim()
    if (!cwd) return
    const isLocal = seed.machine === null
    if (
      isExcludedWorkspacePath(cwd, {
        isLocal,
        homeDir: input.homeDir,
        velaAgentDir: input.velaAgentDir,
        tmpDir: input.tmpDir,
      })
    ) {
      return
    }
    const normalizedCwd = isLocal
      ? stripTrailingSlashes(resolve(cwd))
      : stripTrailingSlashes(posix.normalize(cwd))
    const dedupKey = isLocal
      ? stripTrailingSlashes(tryRealpathWithParent(normalizedCwd))
      : normalizedCwd
    const spaceId = cleanExplicitSpaceId(seed.spaceId)
    const spaceName = seed.spaceName?.trim() || pathBasename(normalizedCwd)
    const cleanSeed: PastWorkspaceSeed = {
      cwd: normalizedCwd,
      machine: seed.machine,
      ...(spaceId ? { spaceId } : {}),
      ...(spaceName ? { spaceName } : {}),
    }

    const bucket = isLocal
      ? localByKey
      : (() => {
          let map = remoteByMachine.get(seed.machine!)
          if (!map) {
            map = new Map()
            remoteByMachine.set(seed.machine!, map)
          }
          return map
        })()

    const prev = bucket.get(dedupKey)
    if (!prev) {
      bucket.set(dedupKey, cleanSeed)
      return
    }
    if (!prev.spaceId && cleanSeed.spaceId) {
      bucket.set(dedupKey, {
        ...prev,
        spaceId: cleanSeed.spaceId,
        ...(cleanSeed.spaceName ? { spaceName: cleanSeed.spaceName } : {}),
      })
    } else if (!prev.spaceName && cleanSeed.spaceName) {
      bucket.set(dedupKey, { ...prev, spaceName: cleanSeed.spaceName })
    }
  }

  const remoteMachines = new Set<string>()
  for (const m of input.snapshot.machines) {
    const name = m.name.trim()
    if (name) remoteMachines.add(name)
  }
  for (const docKey of Object.keys(input.snapshot.docs)) {
    const name = docKey.trim()
    if (name) remoteMachines.add(name)
  }
  for (const space of input.snapshot.docs['']?.spaces ?? []) {
    const slash = space.id.indexOf('/')
    if (slash > 0) {
      const prefix = space.id.slice(0, slash).trim()
      if (prefix) remoteMachines.add(prefix)
    }
  }
  for (const terminal of input.snapshot.terminals) {
    if (terminal.machine?.trim()) remoteMachines.add(terminal.machine.trim())
  }

  for (const space of collectHerdrDocSpacesForMachine(
    input.snapshot.docs,
    null,
    { validateLocalId: true },
  )) {
    if (!space.folder?.trim()) continue
    upsert({
      cwd: space.folder,
      machine: null,
      spaceId: space.id,
      spaceName: space.name,
    })
  }
  for (const machine of remoteMachines) {
    for (const space of collectHerdrDocSpacesForMachine(
      input.snapshot.docs,
      machine,
      { validateLocalId: true },
    )) {
      if (!space.folder?.trim()) continue
      upsert({
        cwd: space.folder,
        machine,
        spaceId: stripHerdrMachinePrefix(space.id, machine),
        spaceName: space.name,
      })
    }
  }

  const terminalsByAddr = new Map(
    input.snapshot.terminals.map((t) => [t.address, t]),
  )
  for (const terminal of input.snapshot.terminals) {
    const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
    if (!cwd) continue
    const docEntry = findHerdrDocEntry(
      terminal.address,
      terminal.machine,
      input.snapshot.docs,
    )
    upsert({
      cwd,
      machine: terminal.machine,
      spaceId: docEntry
        ? stripHerdrMachinePrefix(docEntry.space.id, terminal.machine)
        : terminal.labels[HERDR_SPACE_LABEL],
      spaceName: docEntry?.space.name,
    })
  }
  for (const [address, sleep] of Object.entries(
    input.snapshot.sleeping ?? {},
  )) {
    if (!sleep.cwd?.trim()) continue
    const machine =
      terminalsByAddr.get(address)?.machine ?? terminalMachineOf(address)
    upsert({ cwd: sleep.cwd, machine })
  }

  for (const chat of input.manualChats) {
    if (!chat.cwd?.trim()) continue
    upsert({
      cwd: chat.cwd,
      machine: chat.machine,
      spaceId: chat.spaceId,
      spaceName: chat.spaceName,
    })
  }

  for (const extra of input.extraWorkspaces ?? []) {
    upsert(extra)
  }

  const local = [...localByKey.values()]
  const remoteMap = new Map<string, PastWorkspaceSeed[]>()
  for (const [machine, map] of remoteByMachine.entries()) {
    if (map.size > 0) remoteMap.set(machine, [...map.values()])
  }

  const sigParts: string[] = [
    ...local.map((w) => `L:${w.cwd}:${w.spaceId ?? ''}`).sort(),
  ]
  for (const [machine, list] of [...remoteMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    for (const w of list.map((x) => `${x.cwd}:${x.spaceId ?? ''}`).sort()) {
      sigParts.push(`R:${machine}:${w}`)
    }
  }
  return { local, remoteByMachine: remoteMap, signature: sigParts.join('|') }
}

/** Collects all session keys and Projects session IDs to suppress from `past:` results. */
export function collectExcludedSessionKeys(input: {
  snapshot: HerdrSnapshot
  manualChats: readonly HerdrArchivedChat[]
  hidden: readonly string[]
  reopenedPast: Map<string, number>
  nowMs: number
  reopenedTtlMs: number
  getCachedBinding?: (address: string) => SessionBinding | null
  getManagedProjectSessionIds?: () => ReadonlySet<string>
}): {
  keys: Set<string>
  managedSessionIds: Set<string>
} {
  const keys = new Set<string>()
  const addKey = (
    machine: string | null,
    engine: string | null | undefined,
    sessionId: string | null | undefined,
  ) => {
    if (!engine || !sessionId) return
    keys.add(pastSessionKey(machine, engine, sessionId))
  }

  const sleeping = input.snapshot.sleeping ?? {}
  const snoozed = input.snapshot.snoozed ?? {}
  const disconnected = input.snapshot.disconnected ?? {}
  const terminalsByAddr = new Map(
    input.snapshot.terminals.map((t) => [t.address, t]),
  )

  for (const terminal of input.snapshot.terminals) {
    const active =
      terminal.state === 'live' ||
      Boolean(sleeping[terminal.address]) ||
      Boolean(snoozed[terminal.address]) ||
      Boolean(disconnected[terminal.address])
    if (!active) continue

    const cachedBinding = input.getCachedBinding?.(terminal.address) ?? null
    if (cachedBinding) {
      if (cachedBinding.kind === 'file' || cachedBinding.kind === 'vela-rpc') {
        addKey(terminal.machine, cachedBinding.engine, cachedBinding.sessionId)
      } else if (cachedBinding.kind === 'pending' && cachedBinding.sessionId) {
        addKey(terminal.machine, cachedBinding.engine, cachedBinding.sessionId)
      }
    }

    const identity = resolveTerminalSessionIdentity({
      terminal,
      cachedBinding,
    })
    if (identity) {
      addKey(terminal.machine, identity.engine, identity.sessionId)
    }

    for (const claim of collectStaticIdentityClaims(terminal)) {
      addKey(terminal.machine, claim.engine, claim.sessionId)
    }

    const legacyClaudeId = terminal.labels['claude.session_id']?.trim()
    if (legacyClaudeId && isValidSessionId(legacyClaudeId)) {
      addKey(terminal.machine, 'claude', legacyClaudeId)
    }
  }

  for (const [address, sleep] of Object.entries(sleeping)) {
    const machine =
      terminalsByAddr.get(address)?.machine ?? terminalMachineOf(address)
    addKey(machine, sleep.agent, sleep.sessionId)
  }

  for (const [address, info] of Object.entries(disconnected)) {
    const machine =
      terminalsByAddr.get(address)?.machine ?? terminalMachineOf(address)
    addKey(machine, info.agent, info.sessionId)
  }

  for (const chat of input.manualChats) {
    addKey(chat.machine, chat.engine, chat.sessionId)
  }

  for (const hiddenKey of input.hidden) {
    keys.add(hiddenKey)
  }

  for (const [key, openedAt] of [...input.reopenedPast.entries()]) {
    if (input.nowMs - openedAt > input.reopenedTtlMs) {
      input.reopenedPast.delete(key)
    } else {
      keys.add(key)
    }
  }

  const managedSessionIds = new Set<string>()
  const rawManaged = input.getManagedProjectSessionIds?.()
  if (rawManaged) {
    for (const rawId of rawManaged) {
      if (!rawId) continue
      managedSessionIds.add(rawId)
      managedSessionIds.add(rawId.toLowerCase())
    }
  }

  return { keys, managedSessionIds }
}

export function isSessionExcluded(
  session: {
    machine: string | null
    engine: string
    sessionId?: string
  },
  excluded: {
    keys: ReadonlySet<string>
    managedSessionIds: ReadonlySet<string>
  },
): boolean {
  if (!session.sessionId) return false
  if (
    excluded.keys.has(
      pastSessionKey(session.machine, session.engine, session.sessionId),
    )
  ) {
    return true
  }
  const norm = normalizePastSessionId(session.engine, session.sessionId)
  return (
    excluded.managedSessionIds.has(session.sessionId) ||
    excluded.managedSessionIds.has(norm)
  )
}

/**
 * Parses the 64 KiB head of a Claude Code `.jsonl` session file via the
 * Claude capability driver.
 */
export function parseClaudePastHead(
  headText: string,
): { title: string; ask: string; cwd?: string } | null {
  const res =
    requireEngineCapabilityDriver('claude').title.parsePastHead?.(headText)
  if (!res?.ask) return null
  return {
    title: res.title,
    ask: res.ask,
    ...(res.cwd ? { cwd: res.cwd } : {}),
  }
}

/**
 * Parses the 64 KiB head of a `pi` `.jsonl` session file via the Pi capability
 * driver (stripping leading `<skill>` XML wrappers).
 */
export function parsePiPastHead(
  headText: string,
): { title: string; cwd?: string } | null {
  const res =
    requireEngineCapabilityDriver('pi').title.parsePastHead?.(headText)
  return res ? { title: res.title, ...(res.cwd ? { cwd: res.cwd } : {}) } : null
}

export function listSqliteTableColumns(
  db: DatabaseSync,
  table: string,
): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name?: unknown
  }>
  const cols = new Set<string>()
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name)
  }
  return cols
}

export function sqliteTableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table)
  return Boolean(row)
}

export function resolveValidatedTranscriptFile(
  engine: 'codex' | 'agy',
  candidatePath: string,
  homeDir: string,
  options?: { agyDataDir?: string; codexHome?: string },
): string | undefined {
  const driver = requireEngineCapabilityDriver(engine)
  return resolveLocalTranscriptWithZstdFallback({
    engine,
    candidatePath,
    homeDir,
    supportsZstdFallback: driver.transcript.supportsZstdFallback,
    ...(options?.agyDataDir ? { agyDataDir: options.agyDataDir } : {}),
    ...(options?.codexHome ? { codexHome: options.codexHome } : {}),
  })
}
