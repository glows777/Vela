/**
 * Strict ownership-proven cleanup and atomic crash-recovery ledger for Herdr side chat.
 * Every deletion verifies allowlisted root containment, prefix/UUID format, non-collision
 * with the parent session ID, symlink rejection, and local creation-time bounds.
 */

import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import {
  allowedRootPath,
  isValidVelaSessionId,
  UUID_RE,
} from './parsers/normalize.ts'

export const REMOTE_PI_SCRATCH_RE = /^\/tmp\/vela-side-[A-Za-z0-9._-]+$/
const PI_SCRATCH_NAME_RE = /^vela-side-[A-Za-z0-9._-]+$/
const REMOTE_CLAUDE_PROJECT_DIR_RE =
  /^\.claude\/projects\/(?!\.\.?$)[A-Za-z0-9._-]+$/
const BIRTH_GRACE_MS = 1_000
const LEDGER_FILENAME = 'herdr-side-questions.json'

export type SideChatCleanupRecord =
  | {
      kind: 'claude'
      id: string
      parentSessionId: string
      machine: string | null
      projectDir: string
      claudeConfigDir?: string
      sinceMs: number
    }
  | {
      kind: 'codex'
      id: string
      parentSessionId: string
      machine: string | null
      codexHome?: string
      sinceMs: number
    }
  | {
      kind: 'pi'
      id: string
      parentSessionId: string
      machine: string | null
      scratchDir: string
      sinceMs: number
    }
  | {
      kind: 'agy'
      id: string
      parentSessionId: string
      machine: string | null
      agyRoot: string
      agyDataDir?: string
      sinceMs: number
    }
  | {
      kind: 'vela'
      id: string
      parentSessionId: string
      machine: string | null
      agentDir?: string
      sinceMs: number
    }

export type CleanupProofResult =
  | { ok: true; alreadyGone?: boolean; targets?: string[] }
  | { ok: false; reason: string }

export type OwnershipVerifyOptions = {
  homeDir?: string
  tmpDir?: string
  deleteLocalVelaSideSession?: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
}

type CleanupExecInput = {
  machine: string | null
  argv: string[]
  env?: Record<string, string>
  timeoutMs?: number
}

export type CleanupExecFn = (
  input: CleanupExecInput,
) => Promise<{ code: number | null; stderr?: string }>

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return (
    Boolean(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  )
}

function hasSafeId(id: string): boolean {
  return (
    Boolean(id) &&
    !id.includes('\0') &&
    !id.includes('/') &&
    !id.includes('\\') &&
    id !== '.' &&
    id !== '..'
  )
}

function checkNoSymlinkChain(root: string, candidate: string): string | null {
  const rel = path.relative(root, candidate)
  const segments = rel.split(path.sep).filter(Boolean)
  let current = root
  for (const segment of segments) {
    current = path.join(current, segment)
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (!info) return null
    if (info.isSymbolicLink()) {
      return `Refusing to touch symlink path: ${current}`
    }
  }
  return null
}

function checkBirthTime(
  targetPath: string,
  sinceMs: number,
): { exists: boolean; error?: string } {
  const info = lstatSync(targetPath, { throwIfNoEntry: false })
  if (!info) return { exists: false }
  if (info.isSymbolicLink()) {
    return { exists: true, error: `Refusing to delete symlink: ${targetPath}` }
  }
  const createdMs = info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs
  if (createdMs < sinceMs - BIRTH_GRACE_MS) {
    return {
      exists: true,
      error: `Refusing to delete pre-existing entry: ${targetPath}`,
    }
  }
  return { exists: true }
}

function checkRealContainment(root: string, candidate: string): string | null {
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  const candStat = lstatSync(candidate, { throwIfNoEntry: false })
  if (!rootStat || !candStat) return null
  if (candStat.isSymbolicLink()) {
    return `Refusing to delete symlink: ${candidate}`
  }
  const realRoot = realpathSync(root)
  const realCand = realpathSync(candidate)
  if (!isStrictlyInside(realRoot, realCand)) {
    return `Target realpath escapes allowed root: ${candidate}`
  }
  return null
}

function codexCandidateDateDirs(
  sessionsRoot: string,
  sinceMs: number,
  nowMs: number,
): string[] {
  const dirs = new Set<string>()
  const dayMs = 24 * 60 * 60_000
  const stamps = [
    sinceMs,
    sinceMs - dayMs,
    sinceMs + dayMs,
    nowMs,
    nowMs - dayMs,
  ]
  for (const ms of stamps) {
    const d = new Date(ms)
    const localParts = [
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    ]
    const utcParts = [
      String(d.getUTCFullYear()),
      String(d.getUTCMonth() + 1).padStart(2, '0'),
      String(d.getUTCDate()).padStart(2, '0'),
    ]
    dirs.add(path.join(sessionsRoot, ...localParts))
    dirs.add(path.join(sessionsRoot, ...utcParts))
  }
  dirs.add(sessionsRoot)
  return [...dirs]
}

function walkCodexRolloutBounded(
  dir: string,
  suffix: string,
  depth: number,
): string | null {
  if (depth <= 0) return null
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name.endsWith(suffix)) return full
    if (entry.isDirectory() && depth > 1) {
      const hit = walkCodexRolloutBounded(full, suffix, depth - 1)
      if (hit) return hit
    }
  }
  return null
}

function findLocalCodexRollout(
  sessionsRoot: string,
  id: string,
  sinceMs: number,
): string | null {
  const suffix = `-${id}.jsonl`
  const searchDirs = codexCandidateDateDirs(sessionsRoot, sinceMs, Date.now())
  for (const dir of searchDirs) {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.endsWith(suffix)) {
        return path.join(dir, entry.name)
      }
    }
  }
  return walkCodexRolloutBounded(sessionsRoot, suffix, 4)
}

/** Verifies strict ownership proof before ANY local or remote side-chat deletion. */
export function verifyCleanupOwnership(
  record: SideChatCleanupRecord,
  options: OwnershipVerifyOptions = {},
): CleanupProofResult {
  if (!hasSafeId(record.id)) {
    return { ok: false, reason: 'Invalid side-chat cleanup identifier.' }
  }
  if (record.id.toLowerCase() === record.parentSessionId.toLowerCase()) {
    return {
      ok: false,
      reason: 'Refusing to delete parent session ID.',
    }
  }

  if (record.kind === 'pi') {
    if (!PI_SCRATCH_NAME_RE.test(record.id)) {
      return { ok: false, reason: `Invalid pi scratch id: ${record.id}` }
    }
    if (record.machine !== null) {
      if (
        !REMOTE_PI_SCRATCH_RE.test(record.scratchDir) ||
        path.posix.basename(record.scratchDir) !== record.id
      ) {
        return {
          ok: false,
          reason: `Invalid remote pi scratch dir: ${record.scratchDir}`,
        }
      }
      return { ok: true, targets: [record.scratchDir] }
    }
    const baseTmp = path.resolve(options.tmpDir ?? tmpdir())
    const resolvedScratch = path.resolve(record.scratchDir)
    if (
      path.basename(resolvedScratch) !== record.id ||
      !isStrictlyInside(baseTmp, resolvedScratch)
    ) {
      return {
        ok: false,
        reason: `Local pi scratch dir escapes tmpdir: ${record.scratchDir}`,
      }
    }
    const symErr = checkNoSymlinkChain(baseTmp, resolvedScratch)
    if (symErr) return { ok: false, reason: symErr }
    const birth = checkBirthTime(resolvedScratch, record.sinceMs)
    if (birth.error) return { ok: false, reason: birth.error }
    if (!birth.exists) return { ok: true, alreadyGone: true }
    const realErr = checkRealContainment(baseTmp, resolvedScratch)
    if (realErr) return { ok: false, reason: realErr }
    return { ok: true, targets: [resolvedScratch] }
  }

  if (record.kind === 'vela') {
    if (!isValidVelaSessionId(record.id)) {
      return { ok: false, reason: `Invalid vela side session id: ${record.id}` }
    }
    if (!isValidVelaSessionId(record.parentSessionId)) {
      return {
        ok: false,
        reason: `Invalid vela parent session id: ${record.parentSessionId}`,
      }
    }
    if (record.agentDir !== undefined) {
      const trimmedDir = record.agentDir.trim()
      if (
        !trimmedDir ||
        record.agentDir.includes('\0') ||
        !path.isAbsolute(trimmedDir)
      ) {
        return { ok: false, reason: 'Invalid vela agentDir.' }
      }
    }
    return { ok: true }
  }

  if (!UUID_RE.test(record.id)) {
    return {
      ok: false,
      reason: `Expected UUID for ${record.kind} cleanup, got: ${record.id}`,
    }
  }

  const home = path.resolve(options.homeDir ?? homedir())

  if (record.kind === 'claude') {
    if (record.machine !== null) {
      if (!REMOTE_CLAUDE_PROJECT_DIR_RE.test(record.projectDir)) {
        return {
          ok: false,
          reason: `Invalid remote Claude project dir: ${record.projectDir}`,
        }
      }
      return {
        ok: true,
        targets: [
          `${record.projectDir}/${record.id}`,
          `${record.projectDir}/${record.id}.jsonl`,
        ],
      }
    }
    const root = record.claudeConfigDir
      ? path.resolve(record.claudeConfigDir, 'projects')
      : allowedRootPath('claude', home)
    const projDir = path.resolve(record.projectDir)
    if (!isStrictlyInside(root, projDir)) {
      return {
        ok: false,
        reason: `Claude projectDir escapes allowed root: ${record.projectDir}`,
      }
    }
    const siblingDir = path.join(projDir, record.id)
    const jsonlFile = path.join(projDir, `${record.id}.jsonl`)
    for (const target of [projDir, siblingDir, jsonlFile]) {
      const symErr = checkNoSymlinkChain(root, target)
      if (symErr) return { ok: false, reason: symErr }
    }
    const fileCheck = checkBirthTime(jsonlFile, record.sinceMs)
    if (fileCheck.error) return { ok: false, reason: fileCheck.error }
    const dirCheck = checkBirthTime(siblingDir, record.sinceMs)
    if (dirCheck.error) return { ok: false, reason: dirCheck.error }
    if (!fileCheck.exists && !dirCheck.exists) {
      return { ok: true, alreadyGone: true }
    }
    for (const target of [siblingDir, jsonlFile]) {
      const realErr = checkRealContainment(root, target)
      if (realErr) return { ok: false, reason: realErr }
    }
    // Sibling dir first, jsonl file last so proof remains intact until sibling dir is gone.
    return { ok: true, targets: [siblingDir, jsonlFile] }
  }

  if (record.kind === 'codex') {
    if (record.machine !== null) {
      return { ok: true }
    }
    const sessionsRoot = record.codexHome
      ? path.resolve(record.codexHome, 'sessions')
      : allowedRootPath('codex', home)
    const rollout = findLocalCodexRollout(
      sessionsRoot,
      record.id,
      record.sinceMs,
    )
    if (!rollout) {
      return { ok: true, alreadyGone: true }
    }
    if (!isStrictlyInside(sessionsRoot, rollout)) {
      return { ok: false, reason: `Codex rollout escapes root: ${rollout}` }
    }
    const symErr = checkNoSymlinkChain(sessionsRoot, rollout)
    if (symErr) return { ok: false, reason: symErr }
    const birth = checkBirthTime(rollout, record.sinceMs)
    if (birth.error) return { ok: false, reason: birth.error }
    const realErr = checkRealContainment(sessionsRoot, rollout)
    if (realErr) return { ok: false, reason: realErr }
    return { ok: true, targets: [rollout] }
  }

  // agy fallback copy cleanup
  if (record.machine !== null) {
    if (record.agyRoot !== '.gemini/antigravity-cli') {
      return {
        ok: false,
        reason: `Invalid remote agy root: ${record.agyRoot}`,
      }
    }
    return {
      ok: true,
      targets: [`.gemini/antigravity-cli/brain/${record.id}`],
    }
  }
  const expectedRoot = record.agyDataDir
    ? path.resolve(record.agyDataDir)
    : path.resolve(home, '.gemini', 'antigravity-cli')
  const brainRoot = path.join(expectedRoot, 'brain')
  const brainDir = path.join(brainRoot, record.id)
  if (path.resolve(record.agyRoot) !== expectedRoot) {
    return {
      ok: false,
      reason: `Local agy root mismatch: ${record.agyRoot}`,
    }
  }
  if (!isStrictlyInside(brainRoot, brainDir)) {
    return { ok: false, reason: `agy brain dir escapes root: ${brainDir}` }
  }
  const symErr = checkNoSymlinkChain(brainRoot, brainDir)
  if (symErr) return { ok: false, reason: symErr }
  const birth = checkBirthTime(brainDir, record.sinceMs)
  if (birth.error) return { ok: false, reason: birth.error }
  if (!birth.exists) return { ok: true, alreadyGone: true }
  const realErr = checkRealContainment(brainRoot, brainDir)
  if (realErr) return { ok: false, reason: realErr }
  return { ok: true, targets: [brainDir] }
}

/** Executes verified cleanup for one side-chat record. Returns true iff cleanup succeeded or already gone. */
export async function executeSideChatCleanup(
  record: SideChatCleanupRecord,
  execFn: CleanupExecFn,
  options: OwnershipVerifyOptions = {},
): Promise<boolean> {
  const proof = verifyCleanupOwnership(record, options)
  if (!proof.ok) return false
  if (proof.alreadyGone) return true

  if (record.kind === 'claude') {
    const [siblingDir, jsonlFile] = proof.targets ?? []
    if (!siblingDir || !jsonlFile) return false
    if (record.machine === null) {
      rmSync(siblingDir, { recursive: true, force: true })
      rmSync(jsonlFile, { force: true })
      return true
    }
    const r1 = await execFn({
      machine: record.machine,
      argv: ['rm', '-rf', '--', siblingDir],
      timeoutMs: 15_000,
    })
    if (r1.code !== 0) return false
    const r2 = await execFn({
      machine: record.machine,
      argv: ['rm', '-f', '--', jsonlFile],
      timeoutMs: 15_000,
    })
    return r2.code === 0
  }

  if (record.kind === 'pi') {
    const target = proof.targets?.[0]
    if (!target) return false
    if (record.machine === null) {
      rmSync(target, { recursive: true, force: true })
      return true
    }
    const res = await execFn({
      machine: record.machine,
      argv: ['rm', '-rf', '--', target],
      timeoutMs: 15_000,
    })
    return res.code === 0
  }

  if (record.kind === 'vela') {
    if (record.machine === null && options.deleteLocalVelaSideSession) {
      return options.deleteLocalVelaSideSession(
        record.id,
        record.parentSessionId,
      )
    }
    const agentDir =
      record.machine === null && record.agentDir?.trim()
        ? record.agentDir.trim()
        : undefined
    const res = await execFn({
      machine: record.machine,
      argv: [
        'vela',
        ...(agentDir ? ['--agent-dir', agentDir] : []),
        'sessions',
        'delete',
        record.id,
        '--parent',
        record.parentSessionId,
        '--json',
      ],
      ...(agentDir ? { env: { VELA_DIR: agentDir } } : {}),
      timeoutMs: 20_000,
    })
    return res.code === 0
  }

  if (record.kind === 'codex') {
    const env =
      record.machine === null && record.codexHome
        ? { CODEX_HOME: record.codexHome }
        : undefined
    const res = await execFn({
      machine: record.machine,
      argv: ['codex', 'delete', '--force', record.id],
      ...(env ? { env } : {}),
      timeoutMs: 20_000,
    })
    return res.code === 0
  }

  // agy fallback copy: run `agy conversations clean -y <id>` then remove brain dir.
  const brainTarget = proof.targets?.[0]
  if (!brainTarget) return false
  const agyEnv =
    record.machine === null && record.agyDataDir
      ? { ANTIGRAVITY_APP_DATA_DIR: record.agyDataDir }
      : undefined
  await execFn({
    machine: record.machine,
    argv: ['agy', 'conversations', 'clean', '-y', record.id],
    ...(agyEnv ? { env: agyEnv } : {}),
    timeoutMs: 20_000,
  }).catch(() => ({ code: null }))
  if (record.machine === null) {
    rmSync(brainTarget, { recursive: true, force: true })
    return true
  }
  const rmRes = await execFn({
    machine: record.machine,
    argv: ['rm', '-rf', '--', brainTarget],
    timeoutMs: 15_000,
  })
  return rmRes.code === 0
}

export function sideChatCleanupKey(
  record: Pick<SideChatCleanupRecord, 'kind' | 'id' | 'machine'>,
): string {
  return `${record.kind}:${record.machine ?? ''}:${record.id}`
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function isCleanupRecord(value: unknown): value is SideChatCleanupRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (
    typeof rec.id !== 'string' ||
    typeof rec.parentSessionId !== 'string' ||
    (rec.machine !== null && typeof rec.machine !== 'string') ||
    typeof rec.sinceMs !== 'number' ||
    !Number.isFinite(rec.sinceMs)
  ) {
    return false
  }
  if (rec.kind === 'claude') {
    return (
      typeof rec.projectDir === 'string' &&
      isOptionalString(rec.claudeConfigDir)
    )
  }
  if (rec.kind === 'codex') return isOptionalString(rec.codexHome)
  if (rec.kind === 'pi') return typeof rec.scratchDir === 'string'
  if (rec.kind === 'agy') {
    return typeof rec.agyRoot === 'string' && isOptionalString(rec.agyDataDir)
  }
  if (rec.kind === 'vela') {
    const validAgentDir =
      rec.agentDir === undefined ||
      (typeof rec.agentDir === 'string' &&
        Boolean(rec.agentDir.trim()) &&
        !rec.agentDir.includes('\0') &&
        path.isAbsolute(rec.agentDir.trim()))
    return (
      isValidVelaSessionId(rec.id) &&
      isValidVelaSessionId(rec.parentSessionId) &&
      rec.id.toLowerCase() !== rec.parentSessionId.toLowerCase() &&
      validAgentDir
    )
  }
  return false
}

/** Atomic crash-recovery ledger (`<userDataDir>/herdr-side-questions.json`). */
export class SideChatLedger {
  private readonly filePath: string | null
  private entries = new Map<string, SideChatCleanupRecord>()
  private writeSeq = 0
  private loaded = false

  constructor(userDataDir?: string) {
    this.filePath = userDataDir ? path.join(userDataDir, LEDGER_FILENAME) : null
  }

  load(): SideChatCleanupRecord[] {
    if (!this.loaded) {
      this.loaded = true
      if (this.filePath) {
        try {
          const raw = readFileSync(this.filePath, 'utf8')
          const parsed = JSON.parse(raw) as { entries?: unknown }
          if (Array.isArray(parsed?.entries)) {
            for (const item of parsed.entries) {
              if (isCleanupRecord(item)) {
                this.entries.set(sideChatCleanupKey(item), item)
              }
            }
          }
        } catch {
          // Missing or corrupt ledger starts clean; never block app boot.
        }
      }
    }
    return [...this.entries.values()]
  }

  record(entry: SideChatCleanupRecord): void {
    this.load()
    this.entries.set(sideChatCleanupKey(entry), entry)
    this.flush()
  }

  remove(entry: Pick<SideChatCleanupRecord, 'kind' | 'id' | 'machine'>): void {
    this.load()
    if (!this.entries.delete(sideChatCleanupKey(entry))) return
    this.flush()
  }

  private flush(): void {
    if (!this.filePath) return
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${++this.writeSeq}`
    const payload = `${JSON.stringify({ version: 1, entries: [...this.entries.values()] }, null, 2)}\n`
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmpPath, this.filePath)
    } catch (error) {
      rmSync(tmpPath, { force: true })
      throw error
    }
  }
}
