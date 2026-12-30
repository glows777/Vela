/**
 * Agent launch orchestration preferring real `Herdr.app` tabs/spaces (`tab.new` / `space.new`
 * with `focus: false`) and transparently falling back to `herdr-core` `terminal.run`.
 *
 * Safety & routing guards:
 * - Only invokes `herdr-app` when connected to the default `herdr-core` socket (never against
 *   custom/isolated `VELA_HERDR_SOCKET` / `HC_SOCKET` / non-default `HC_SESSION` sockets).
 * - Resolves local spaces from `snapshot.docs['']` and remote spaces from `snapshot.docs[machine]`
 *   (qualifying remote space IDs as `<machine>/<spaceId>` per `herdr-app/src/mirror.rs:95-148`).
 * - Bypasses `herdr-app` for `herdr-core` templates (which require raw `argv[0]` expansion),
 *   custom `env`, and `herdr-core`-only flags (`line`, `parent`, `outliveParent`, `noNotify`, `rm`, `size`).
 * - Omits `argv` for bare default shells (`zsh`, `bash`, `sh`, `fish`) so `Herdr.app` opens its
 *   native login shell cleanly without nesting `zsh -lic ... zsh`.
 * - Never spawns a duplicate agent on `herdr-app` timeout or transient post-create `client.label` errors.
 */

import { execFile } from 'node:child_process'
import path from 'node:path'
import {
  HERDR_SEEN_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TAB_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrSpace,
  type HerdrTemplate,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  collectHerdrDocSpacesForMachine,
  normalizeHerdrFolder,
  qualifyHerdrSpaceId,
  stripHerdrMachinePrefix,
} from '../../shared/herdr-space.ts'
import { hasPiTelemetryExtensionArg } from './adapters/pi/launch.ts'
import { ensureRemotePiTelemetryExtensionFile } from './adapters/pi/telemetry-extension.ts'
import type { RunTerminalPrepareOptions } from './commands.ts'
import { isRecord, prepareRunParams } from './model.ts'
import {
  type FindHerdrAppOptions,
  findHerdrAppBinary,
  sanitizeHerdrTitle,
  validateHerdrAddress,
} from './open-herdr.ts'
import { resolveHerdrSocket } from './socket.ts'
import {
  isStartupGuardedEngine,
  markTerminalAgentStarted,
} from './startup-readiness.ts'
import { createHerdrLaunchWorktree, type GitCommandRunner } from './worktree.ts'
import type { GitWorktreeService } from './worktree-service.ts'
import {
  applyManagedDirectoryTrustToArgv,
  type ManagedTrustPolicy,
} from './worktree-trust.ts'

const DEFAULT_LAUNCH_TIMEOUT_MS = 5_000
const DEFAULT_REMOTE_LAUNCH_TIMEOUT_MS = 15_000
const SYNTHETIC_FOLDER_PREFIX = 'folder:'
const BARE_DEFAULT_SHELLS = new Set(['zsh', 'bash', 'sh', 'fish'])

type HerdrAppCommandRunner = (
  binaryPath: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>

export type HerdrLaunchOptions = FindHerdrAppOptions & {
  binaryPath?: string
  timeoutMs?: number
  runHerdrAppCommand?: HerdrAppCommandRunner
  idGenerator?: () => string
  platform?: NodeJS.Platform
  userRuntimeDir?: string | null
  piTelemetryExtensionPath?: string
  runGit?: GitCommandRunner
  worktreeService?: Pick<GitWorktreeService, 'createWorktree'> &
    Partial<
      Pick<
        GitWorktreeService,
        'prepareManagedDirectoryTrust' | 'resolveManagedWorktreeRepoRoot'
      >
    >
  managedTrustPolicy?: ManagedTrustPolicy
}

export type HerdrLaunchClient = {
  getSnapshot(): Pick<
    HerdrSnapshot,
    | 'connection'
    | 'socketPath'
    | 'docs'
    | 'terminals'
    | 'templates'
    | 'herdrAppAvailable'
  >
  run(
    input: HerdrRunInput,
    prepareOptions?: RunTerminalPrepareOptions,
  ): Promise<HerdrTerminal>
  get(terminal: string): Promise<HerdrTerminal>
  label(
    terminal: string,
    labels: Record<string, string>,
  ): Promise<HerdrTerminal>
  machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
}

export type ResolvedTargetHerdrSpace = {
  /** True when the matched space exists in the machine's `Herdr.app` doc (eligible for `tab.new`). */
  inHerdrDoc: boolean
  /** `Herdr.app` internal space ID (`<spaceId>` local, `<machine>/<spaceId>` remote). */
  qualifiedSpaceId?: string
  /** Unqualified space ID suitable for `herdr.space` label on `herdr-core` fallback. */
  localSpaceId?: string
}

function normalizeSocketPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('\\\\.\\pipe\\')) return trimmed.toLowerCase()
  return path.resolve(trimmed)
}

/**
 * Returns true ONLY when the active client is connected to the machine's default `herdr-core`
 * socket (no custom `VELA_HERDR_SOCKET`, `HC_SOCKET`, non-default `HC_SESSION`, or isolated test socket).
 * Prevents `herdr-app` CLI commands from accidentally mutating the user's live default `Herdr.app`!
 */
export function isConnectedToDefaultHerdrSocket(
  socketPath: string | null | undefined,
  options?: Pick<
    HerdrLaunchOptions,
    'env' | 'home' | 'platform' | 'userRuntimeDir'
  >,
): boolean {
  if (!socketPath?.trim()) return false
  const env = options?.env ?? process.env
  const session = env.HC_SESSION?.trim()
  if (session && session !== 'default') return false
  const defaultEnv: Record<string, string | undefined> = {
    ...env,
    VELA_HERDR_SOCKET: undefined,
    HC_SOCKET: undefined,
    HC_SESSION: undefined,
  }
  const resolved = resolveHerdrSocket({
    env: defaultEnv,
    home: options?.home,
    platform: options?.platform,
    userRuntimeDir: options?.userRuntimeDir,
  })
  if (resolved.kind !== 'socket') return false
  return normalizeSocketPath(socketPath) === normalizeSocketPath(resolved.path)
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in space IDs
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

function cleanExplicitSpaceId(spaceId: string | undefined): string | undefined {
  const trimmed = spaceId?.trim()
  if (
    !trimmed ||
    trimmed.startsWith(SYNTHETIC_FOLDER_PREFIX) ||
    CONTROL_CHARS.test(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

function spaceHasLiveTerminals(
  space: HerdrSpace,
  machine: string | null,
  liveByAddr: ReadonlyMap<string, HerdrTerminal>,
): boolean {
  for (const tab of space.tabs) {
    for (const addr of tab.terminals) {
      if (liveByAddr.has(addr)) return true
    }
  }
  const localId = stripHerdrMachinePrefix(space.id, machine)
  for (const terminal of liveByAddr.values()) {
    if (
      terminal.machine === machine &&
      terminal.labels[HERDR_SPACE_LABEL]?.trim() === localId
    ) {
      return true
    }
  }
  return false
}

function pickFolderMatchedSpace(
  spaces: readonly HerdrSpace[],
  cwdKey: string,
  machine: string | null,
  liveByAddr: ReadonlyMap<string, HerdrTerminal>,
): HerdrSpace | undefined {
  if (!cwdKey) return undefined
  let best: HerdrSpace | undefined
  let bestHasLive = false
  for (const space of spaces) {
    const folderKey = normalizeHerdrFolder(space.folder)
    if (!folderKey || folderKey !== cwdKey) continue
    const hasLive = spaceHasLiveTerminals(space, machine, liveByAddr)
    if (!best || (hasLive && !bestHasLive)) {
      best = space
      bestHasLive = hasLive
    }
  }
  return best
}

/**
 * Resolves the target `Herdr.app` space for `(machine, cwd, explicitSpaceId)`.
 * Checks `snapshot.docs[machine ?? '']` (qualifying remote spaces as `<machine>/<spaceId>`
 * for `tab.new` while preserving unqualified `localSpaceId` for `herdr-core` `herdr.space`).
 */
export function resolveTargetHerdrSpace(
  snapshot: Pick<HerdrSnapshot, 'docs' | 'terminals'>,
  machine: string | null,
  cwd: string | undefined,
  explicitSpaceId?: string,
): ResolvedTargetHerdrSpace {
  const cleanedSpaceId = cleanExplicitSpaceId(explicitSpaceId)
  const cwdKey = normalizeHerdrFolder(cwd)
  const liveByAddr = new Map<string, HerdrTerminal>()
  for (const terminal of snapshot.terminals) {
    if (terminal.state === 'live') liveByAddr.set(terminal.address, terminal)
  }

  const candidateSpaces = collectHerdrDocSpacesForMachine(
    snapshot.docs,
    machine,
  )

  if (cleanedSpaceId) {
    const targetLocalId = stripHerdrMachinePrefix(cleanedSpaceId, machine)
    const matched = candidateSpaces.find(
      (space) => stripHerdrMachinePrefix(space.id, machine) === targetLocalId,
    )
    if (matched) {
      const localId = stripHerdrMachinePrefix(matched.id, machine)
      return {
        inHerdrDoc: true,
        qualifiedSpaceId: qualifyHerdrSpaceId(localId, machine),
        localSpaceId: localId,
      }
    }
  }

  if (cwdKey) {
    const folderMatch = pickFolderMatchedSpace(
      candidateSpaces,
      cwdKey,
      machine,
      liveByAddr,
    )
    if (folderMatch) {
      const localId = stripHerdrMachinePrefix(folderMatch.id, machine)
      return {
        inHerdrDoc: true,
        qualifiedSpaceId: qualifyHerdrSpaceId(localId, machine),
        localSpaceId: localId,
      }
    }
  }

  if (cleanedSpaceId) {
    return {
      inHerdrDoc: false,
      localSpaceId: stripHerdrMachinePrefix(cleanedSpaceId, machine),
    }
  }

  return { inHerdrDoc: false }
}

function isBareDefaultShellArgv(argv: readonly string[]): boolean {
  if (argv.length !== 1) return false
  const normalized = normalizeHerdrEngine(argv[0])
  return Boolean(normalized && BARE_DEFAULT_SHELLS.has(normalized))
}

/**
 * Builds the strict single-JSON-argument `herdr-app do` command for creating either a new
 * tab in an existing space (`tab.new`) or a new space (`space.new`) without stealing focus.
 */
export function buildHerdrAppLaunchCommand({
  targetSpace,
  machine,
  cwd,
  argv,
}: {
  targetSpace: ResolvedTargetHerdrSpace
  machine: string | null
  cwd?: string
  argv: readonly string[]
}): string[] {
  const trimmedCwd = cwd?.trim()
  const omitArgv = isBareDefaultShellArgv(argv)
  if (targetSpace.inHerdrDoc && targetSpace.qualifiedSpaceId) {
    const payload: Record<string, unknown> = {
      space: targetSpace.qualifiedSpaceId,
      ...(trimmedCwd ? { folder: trimmedCwd } : {}),
      ...(omitArgv ? {} : { argv: [...argv] }),
      focus: false,
    }
    return ['do', 'tab.new', JSON.stringify(payload)]
  }
  const payload: Record<string, unknown> = {
    machine: machine ?? '',
    ...(trimmedCwd ? { folder: trimmedCwd } : {}),
    ...(omitArgv ? {} : { argv: [...argv] }),
    focus: false,
  }
  return ['do', 'space.new', JSON.stringify(payload)]
}

/** Parses `herdr-app do tab.new`/`space.new` JSON stdout and returns a validated terminal address. */
export function parseHerdrAppLaunchOutput(
  stdout: string,
  machine: string | null,
): string | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.terminal !== 'string') return null
  const rawTerminal = parsed.terminal.trim()
  if (!rawTerminal) return null
  const qualified =
    machine && !rawTerminal.includes('/')
      ? `${machine}/${rawTerminal}`
      : rawTerminal
  try {
    return validateHerdrAddress(qualified)
  } catch {
    return null
  }
}

function isExecTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const rec = error as {
    killed?: unknown
    code?: unknown
    signal?: unknown
    message?: unknown
  }
  if (rec.code === 'ETIMEDOUT') return true
  if (rec.killed === true && typeof rec.signal === 'string') return true
  return false
}

const defaultRunHerdrAppCommand: HerdrAppCommandRunner = (
  binaryPath,
  args,
  timeoutMs,
) =>
  new Promise((resolve, reject) => {
    execFile(
      binaryPath,
      [...args],
      { timeout: timeoutMs },
      (error, stdout, stderr) => {
        if (error) {
          reject(error)
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })

function isValidHerdrTemplateCommand(
  command: string | undefined,
  templates: readonly HerdrTemplate[],
): boolean {
  const cmd = command?.trim()
  return Boolean(
    cmd && templates.some((tpl) => !tpl.error && tpl.name.trim() === cmd),
  )
}

function isHeadlessBackgroundLaunch(input: HerdrRunInput): boolean {
  return (
    input.background === true || Boolean(input.labels?.['vela.project']?.trim())
  )
}

function canLaunchViaHerdrApp(
  input: HerdrRunInput,
  preparedArgv: readonly string[] | undefined,
  isTemplate: boolean,
): boolean {
  if (!preparedArgv || preparedArgv.length === 0) return false
  // Project threads (`vela.project`) and explicit background launches MUST stay
  // headless on `herdr-core` so they never pop visible tabs in `Herdr.app`.
  if (isHeadlessBackgroundLaunch(input)) return false
  // `herdr-core` only expands templates when raw `argv[0]` is the template name;
  // `Herdr.app` shell-wraps `argv` (`zsh -lic` / `sh -c`), which breaks templates.
  if (isTemplate) return false
  if (input.env && Object.keys(input.env).length > 0) return false
  if (
    input.line !== undefined ||
    input.parent !== undefined ||
    input.outliveParent !== undefined ||
    input.noNotify !== undefined ||
    input.rm !== undefined ||
    input.size !== undefined
  ) {
    return false
  }
  return true
}

function buildPostHerdrAppLabels(
  preparedLabels: Readonly<Record<string, string>>,
  input: HerdrRunInput,
): Record<string, string> {
  const callerLabels = input.labels ?? {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(preparedLabels)) {
    // Herdr.app already initializes `herdr.space`, `herdr.tab`, and `herdr.seen`;
    // only forward them if the caller explicitly passed them.
    if (
      (key === HERDR_SEEN_LABEL ||
        key === HERDR_SPACE_LABEL ||
        key === HERDR_TAB_LABEL) &&
      !(key in callerLabels)
    ) {
      continue
    }
    out[key] = value
  }
  if (input.name?.trim() && !(HERDR_TITLE_LABEL in out)) {
    const cleanTitle = sanitizeHerdrTitle(input.name)
    if (cleanTitle) out[HERDR_TITLE_LABEL] = cleanTitle
  }
  return out
}

/**
 * Applies Vela labels to an already-created `Herdr.app` terminal, retrying once on a
 * transient label RPC error and falling back to `client.get` so the live terminal is
 * preserved instead of triggering a duplicate `Retry` spawn.
 */
async function finalizeHerdrAppTerminal(
  client: HerdrLaunchClient,
  address: string,
  velaLabels: Record<string, string>,
): Promise<HerdrTerminal> {
  if (Object.keys(velaLabels).length === 0) {
    return client.get(address)
  }
  try {
    return await client.label(address, velaLabels)
  } catch {
    try {
      return await client.label(address, velaLabels)
    } catch {
      return client.get(address)
    }
  }
}

/**
 * Launches a new agent via `Herdr.app` (`tab.new` / `space.new`, `focus: false`) when
 * connected to the default `herdr-core` socket and available, falling back transparently
 * to `herdr-core` `terminal.run` with unqualified `herdr.space`.
 */
export async function launchHerdrTerminal(
  client: HerdrLaunchClient,
  input: HerdrRunInput,
  options: HerdrLaunchOptions = {},
): Promise<HerdrTerminal> {
  const snapshot = client.getSnapshot()
  const machine = input.on?.trim() || null
  let worktreeInput = input
  let createdWorktreeRepoRoot: string | null = null
  if (input.worktree) {
    if (!input.cwd?.trim()) {
      throw new Error('Cannot create a Git worktree without a workspace folder')
    }
    const agentHint = input.argv?.[0] || 'agent'
    const created = options.worktreeService
      ? await options.worktreeService.createWorktree({
          machine,
          repoPath: input.cwd,
          baseRef: input.worktreeBaseRef,
          agentHint,
          runSetupScript: true,
        })
      : await createHerdrLaunchWorktree(input.cwd, agentHint, {
          machine,
          baseRef: input.worktreeBaseRef,
          runSetupScript: true,
          home: options.home,
          env: options.env,
          runGit: options.runGit,
          machineExec: client.machineExec
            ? (execOpts) => client.machineExec!(execOpts)
            : undefined,
        })
    createdWorktreeRepoRoot = created.repoRoot
    worktreeInput = {
      ...input,
      cwd: created.worktreePath,
      labels: {
        ...input.labels,
        'git.branch': created.branchName,
      },
    }
  }
  const isTemplate = isValidHerdrTemplateCommand(
    worktreeInput.argv?.[0],
    snapshot.templates,
  )
  const effectiveInput = isTemplate
    ? { ...worktreeInput, bypassPermissions: false, injectHostContext: false }
    : worktreeInput
  let piTelemetryExtensionPath = options.piTelemetryExtensionPath
  const launchEngine =
    !isTemplate && effectiveInput.argv?.length
      ? normalizeHerdrEngine(effectiveInput.argv[0])
      : null
  if (
    machine &&
    launchEngine === 'pi' &&
    !piTelemetryExtensionPath?.trim() &&
    client.machineExec &&
    !hasPiTelemetryExtensionArg(effectiveInput.argv ?? [])
  ) {
    piTelemetryExtensionPath =
      (await ensureRemotePiTelemetryExtensionFile(
        (execOpts) => client.machineExec!(execOpts),
        machine,
      )) ?? undefined
  }
  const prepared = prepareRunParams(effectiveInput, {
    idGenerator: options.idGenerator,
    home: options.home,
    env: options.env,
    piTelemetryExtensionPath,
    telemetry: !isTemplate,
    allowProjectContext: !isTemplate,
  })
  let preparedArgv = Array.isArray(prepared.argv)
    ? (prepared.argv as string[])
    : undefined
  const preparedLabels = isRecord(prepared.labels)
    ? (prepared.labels as Record<string, string>)
    : {}

  const effectiveCwd = worktreeInput.cwd?.trim()
  if (
    !isTemplate &&
    preparedArgv &&
    effectiveCwd &&
    options.worktreeService?.prepareManagedDirectoryTrust
  ) {
    preparedArgv = await applyManagedDirectoryTrustToArgv({
      engine: launchEngine,
      machine,
      cwd: effectiveCwd,
      argv: preparedArgv,
      home: options.home,
      env: options.env,
      explicitPolicy: options.managedTrustPolicy,
      knownRepoRoot: createdWorktreeRepoRoot,
      prepareTrust: (req) =>
        options.worktreeService!.prepareManagedDirectoryTrust!(req),
      resolveRepoRoot: options.worktreeService.resolveManagedWorktreeRepoRoot
        ? (m, p) =>
            options.worktreeService!.resolveManagedWorktreeRepoRoot!(m, p)
        : undefined,
    })
  }
  const targetSpace = resolveTargetHerdrSpace(
    snapshot,
    machine,
    input.cwd,
    input.spaceId ?? input.labels?.[HERDR_SPACE_LABEL],
  )

  const canTryHerdrApp =
    snapshot.connection === 'connected' &&
    isConnectedToDefaultHerdrSocket(snapshot.socketPath, options) &&
    canLaunchViaHerdrApp(input, preparedArgv, isTemplate) &&
    (Boolean(options.runHerdrAppCommand) ||
      Boolean(options.binaryPath) ||
      snapshot.herdrAppAvailable)

  if (canTryHerdrApp && preparedArgv) {
    const binary =
      options.binaryPath ??
      (options.runHerdrAppCommand ? 'herdr-app' : findHerdrAppBinary(options))
    if (binary) {
      const runner = options.runHerdrAppCommand ?? defaultRunHerdrAppCommand
      const timeoutMs =
        options.timeoutMs ??
        (machine ? DEFAULT_REMOTE_LAUNCH_TIMEOUT_MS : DEFAULT_LAUNCH_TIMEOUT_MS)
      const args = buildHerdrAppLaunchCommand({
        targetSpace,
        machine,
        cwd: worktreeInput.cwd,
        argv: preparedArgv,
      })
      let launchedAddress: string | null = null
      try {
        const { stdout } = await runner(binary, args, timeoutMs)
        launchedAddress = parseHerdrAppLaunchOutput(stdout, machine)
      } catch (error) {
        // Never silently spawn a duplicate remote/local tab when Herdr.app timed out
        // while an in-flight launch may still complete.
        if (isExecTimeoutError(error)) {
          throw new Error(
            'Timed out waiting for Herdr.app to open the terminal. Check Herdr or retry.',
          )
        }
        // Herdr.app not running, unavailable, or rejected command -> fall back to herdr-core.
        launchedAddress = null
      }
      if (launchedAddress) {
        const velaLabels = buildPostHerdrAppLabels(preparedLabels, input)
        const created = await finalizeHerdrAppTerminal(
          client,
          launchedAddress,
          velaLabels,
        )
        if (isStartupGuardedEngine(launchEngine)) {
          markTerminalAgentStarted(created.address)
        }
        return created
      }
    }
  }

  // Transparent fallback to `herdr-core` `terminal.run`, tagging `herdr.space`
  // with the unqualified `localSpaceId` when an existing space matched.
  // Omit `bypassPermissions` and `injectHostContext` because `preparedArgv`
  // already incorporates them (and leaves them cleared for templates), and
  // omit `argv` for bare default shells (`zsh`/`bash`/`sh`/`fish`) so
  // `herdr-core` spawns the target host's native login shell cleanly.
  const {
    spaceId: _omittedSpaceId,
    bypassPermissions: _omittedBypass,
    injectHostContext: _omittedInjectHostContext,
    worktree: _omittedWorktree,
    worktreeBaseRef: _omittedWorktreeBaseRef,
    background: _omittedBackground,
    argv: _omittedArgv,
    ...restInput
  } = worktreeInput
  const omitFallbackArgv = Boolean(
    preparedArgv && isBareDefaultShellArgv(preparedArgv),
  )
  const fallbackLabels: Record<string, string> = {
    ...(!isHeadlessBackgroundLaunch(input) &&
    targetSpace.localSpaceId &&
    !input.labels?.[HERDR_SPACE_LABEL]
      ? { [HERDR_SPACE_LABEL]: targetSpace.localSpaceId }
      : {}),
    ...preparedLabels,
  }
  const fallbackInput: HerdrRunInput = {
    ...restInput,
    ...(preparedArgv && !omitFallbackArgv ? { argv: preparedArgv } : {}),
    labels: fallbackLabels,
  }
  const created = isTemplate
    ? await client.run(fallbackInput, {
        telemetry: false,
        allowProjectContext: false,
      })
    : preparedArgv
      ? await client.run(fallbackInput, { allowProjectContext: false })
      : await client.run(fallbackInput)
  if (isStartupGuardedEngine(launchEngine)) {
    markTerminalAgentStarted(created.address)
  }
  return created
}
