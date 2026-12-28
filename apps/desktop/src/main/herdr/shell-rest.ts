/**
 * In-place shell resting for idle sleeping local Herdr terminals (`OSC 7577` + `exec /bin/sh`).
 *
 * Collapses idle interactive login shells (`zsh`/`bash`, ~35 MB with prompt daemons)
 * into a ~2 MB POSIX `/bin/sh` helper that:
 * - Emits a keyed SHA-256 signed `OSC 7577` recovery frame using `OSC7577_TOKEN`
 *   (matching `herdr-core 0.1.23`'s `SHA256(body + ":" + OSC7577_TOKEN)` verifier)
 *   so `herdr-core` restarts recover the tiny resting shell instead of re-spawning
 *   hundreds of heavy login shells.
 * - Fails closed (immediately `exec`s the original shell back) if `OSC7577_TOKEN`
 *   or a SHA-256 utility is unavailable.
 * - Restores the original login shell in-place on any keystroke or wake trigger
 *   after emitting a signed `OSC 7577` `clear=1` frame.
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import {
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrReadResult,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import { buildNonResizingAttachOptions } from './submit-guard.ts'
import { isScreenBlockedOrModal } from './submit-screen.ts'

const execFileAsync = promisify(execFile)

const VELA_REST_SCRIPT_NAME = 'vela-rest.sh'
export const DEFAULT_REST_STATIC_WAIT_MS = 1_000
const REST_CONFIRM_TIMEOUT_MS = 5_000
const WAKE_SHELL_TIMEOUT_MS = 10_000
const REST_POLL_MS = 150
const PS_TIMEOUT_MS = 5_000

const RESTORABLE_SHELLS = new Set([
  'zsh',
  'bash',
  'sh',
  'fish',
  'dash',
  'ksh',
  'ash',
])

const SAFE_PLAIN_WORD_RE = /^[A-Za-z0-9_@%+=:,./-]+$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control bytes in shell arguments
const SHELL_ARG_CONTROL_RE = /[\x00-\x1f\x7f]/

// Confirmation, continuation, and credential prompts that MUST block resting.
const CONFIRM_PROMPT_RE =
  /(?:\[nyae\]\??|\[(?:y\/n|yes\/no)\]|\((?:y\/n|yes\/no)\))\s*[:?]?$/i
const CONTINUATION_PROMPT_RE =
  /^(?:dquote|bquote|quote|heredoc|pipe|cmdsubst|subsh|cursh|for|while|if|then|else|elif|case|function|braceparam|math|select|repeat|array|cmdor|cmdand)?\s*>$/i
const PASSWORD_PROMPT_RE =
  /(?:^|\s)(?:password|passphrase|enter\s+pin|verification\s+code|\[sudo\])[^:\n]*:\s*$/i

const SHELL_PROMPT_HELPER_RE =
  /(?:^|\/)(?:gitstatusd(?:-[^\s/]+)?|p10k|starship|oh-my-posh|caffeinate)\b/i
const AGENT_HELPER_PROC_RE =
  /\bmcp\b|mcp[-_]server|[-_]mcp\b|language[-_]server|\blsp\b|caffeinate|statusline|code-mode-host|cua_node|ipykernel/i
const AGENT_SUBAGENT_PROC_RE = /__omp_worker_subagent/

const OSC_7577_FRAME_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: parse OSC 7577 frames terminated by BEL or ST
  /^\x1b\]7577;([^\x07\x1b]+):mac=([0-9a-f]{64})(?:\x1b\\|\x07)$/

/**
 * POSIX `/bin/sh` resting helper written atomically to Vela state dir.
 * Uses `herdr-core 0.1.23`'s signed `OSC 7577` format (`SHA256(body:token)`),
 * fails closed when `OSC7577_TOKEN` or SHA-256 is missing, and wakes on any
 * single keystroke (TTY raw read) or Enter/EOF (non-TTY fallback).
 */
export const VELA_REST_SCRIPT = `# Vela: in-place resting shell for idle Herdr tabs.
# Collapses idle login shells to ~2 MB POSIX /bin/sh while emitting signed
# OSC 7577 for herdr-core recovery; any keystroke or wake trigger restores
# the original login shell in-place.
if [ "\${1:-}" = "--typed" ]; then
\tshift
\tprintf '\\r\\033[1A\\033[2K'
fi
if [ "$#" -eq 0 ]; then
\texec /bin/sh
fi
if [ -z "\${OSC7577_TOKEN:-}" ]; then
\texec "$@"
fi
if command -v sha256sum >/dev/null 2>&1; then
\thash_cmd="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
\thash_cmd="shasum -a 256"
else
\texec "$@"
fi
report() {
\tbody="pid=$$:time=$(date +%s):$1"
\tmac=$(printf '%s:%s' "$body" "$OSC7577_TOKEN" | $hash_cmd) || return 1
\tmac="\${mac%% *}"
\t[ "\${#mac}" -eq 64 ] || return 1
\tprintf '\\033]7577;%s:mac=%s\\033\\\\' "$body" "$mac"
}
enc() { printf '%s' "$1" | base64 | tr -d '\\r\\n'; }
argv="$(enc /bin/sh),$(enc "$0")"
for a in "$@"; do
\targv="$argv,$(enc "$a")"
done
report "argv=$argv:cwd=$(enc "$PWD")" || exec "$@"
old_stty=""
restore_tty() {
\tif [ -n "$old_stty" ]; then
\t\tstty "$old_stty" 2>/dev/null || :
\t\told_stty=""
\tfi
}
trap restore_tty EXIT INT TERM HUP
if old_stty=$(stty -g 2>/dev/null) && [ -n "$old_stty" ]; then
\tif stty -icanon min 1 time 0 2>/dev/null; then
\t\tdd bs=1 count=1 >/dev/null 2>&1 || :
\telse
\t\tIFS= read -r _ || :
\tfi
\trestore_tty
else
\tIFS= read -r _ || :
fi
trap - EXIT INT TERM HUP
report "clear=1" 2>/dev/null || :
exec "$@"
`

export type ProcessEntry = {
  pid: number
  ppid: number
  ageSeconds: number
  command: string
}

export type ShellRestClient = {
  get(address: string): Promise<HerdrTerminal>
  readScreen(address: string): Promise<HerdrReadResult>
  attach(
    opts: HerdrAttachOptions,
    handlers: { onData: (data: Uint8Array) => void },
  ): Promise<HerdrAttachHandle>
}

export type RestShellResult =
  | { rested: true; scriptPath: string }
  | { rested: false; reason: string }

export type WakeShellResult =
  | { wasResting: false }
  | { wasResting: true; restored: boolean; reason?: string }

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Computes the 64-char hex MAC expected by `herdr-core 0.1.23` (`SHA256(body:token)`). */
export function signOsc7577Body(body: string, token: string): string {
  if (!token) throw new Error('OSC7577_TOKEN is required to sign OSC 7577')
  return createHash('sha256').update(`${body}:${token}`, 'utf8').digest('hex')
}

/** Builds a signed `OSC 7577` frame (`\x1b]7577;<body>:mac=<hex>\x1b\\`). */
export function buildSignedOsc7577Frame(body: string, token: string): string {
  const mac = signOsc7577Body(body, token)
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`
}

/** Verifies an emitted `OSC 7577` frame using constant-time MAC comparison. */
export function verifySignedOsc7577Frame(
  frame: string,
  token: string,
): {
  valid: boolean
  body?: string
  pid?: number
  time?: number
  clear?: boolean
} {
  if (!token) return { valid: false }
  const match = OSC_7577_FRAME_RE.exec(frame)
  if (!match) return { valid: false }
  const body = match[1]!
  const providedHex = match[2]!
  const expectedHex = signOsc7577Body(body, token)
  const a = Buffer.from(providedHex, 'hex')
  const b = Buffer.from(expectedHex, 'hex')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false }
  }
  const pidMatch = /^pid=(\d+):time=(\d+):(.*)$/.exec(body)
  if (!pidMatch) return { valid: false }
  return {
    valid: true,
    body,
    pid: Number.parseInt(pidMatch[1]!, 10),
    time: Number.parseInt(pidMatch[2]!, 10),
    clear: pidMatch[3] === 'clear=1',
  }
}

/**
 * Strictly quotes an argument for POSIX shell execution with zero expansion or injection.
 * Rejects NUL, CR, LF, and all C0/DEL control characters.
 */
export function posixShellQuote(arg: string): string {
  if (SHELL_ARG_CONTROL_RE.test(arg)) {
    throw new Error('Shell argument contains forbidden control characters')
  }
  if (arg.length === 0) return "''"
  if (SAFE_PLAIN_WORD_RE.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

/** Writes `vela-rest.sh` atomically into `dir` if missing or changed and returns its path. */
export function ensureVelaRestScript(dir: string): string {
  const filePath = join(dir, VELA_REST_SCRIPT_NAME)
  try {
    const existing = readFileSync(filePath, 'utf8')
    if (existing === VELA_REST_SCRIPT) return filePath
  } catch {
    // Write fresh script below.
  }
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmpPath, VELA_REST_SCRIPT, { encoding: 'utf8', mode: 0o700 })
    chmodSync(tmpPath, 0o700)
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
  return filePath
}

function foregroundArgvOf(
  terminal: Pick<HerdrTerminal, 'foreground'>,
): string[] {
  const fg = terminal.foreground
  if (!fg) return []
  if (fg.argv.length > 0) return fg.argv
  return fg.name ? [fg.name] : []
}

/** True when `terminal` is currently running the `vela-rest.sh` resting helper. */
export function isRestingTerminal(
  terminal: Pick<HerdrTerminal, 'foreground' | 'argv'> | null | undefined,
): boolean {
  if (!terminal) return false
  for (const arg of foregroundArgvOf(terminal)) {
    if (basename(arg) === VELA_REST_SCRIPT_NAME) return true
  }
  return false
}

const SAFE_INTERACTIVE_SHELL_LONG_FLAGS = new Set([
  '--login',
  '--interactive',
  '--norc',
  '--no-rcs',
  '--noprofile',
  '--no-globalrcs',
])

// Single or combined interactive-only POSIX short shell flags (e.g. `-l`, `-i`,
// `-f`, `-li`, `-il`, `-lif` emitted by `Herdr.app`'s `exec "$0" -li` wrapper).
// Strictly excludes `-c`, `-lic`, `-e`, `-s`, `-o`, and any non-interactive flags.
const SAFE_INTERACTIVE_SHELL_SHORT_FLAGS_RE = /^-[lif]+$/

function isSafeInteractiveShellFlag(arg: string): boolean {
  return (
    SAFE_INTERACTIVE_SHELL_LONG_FLAGS.has(arg) ||
    SAFE_INTERACTIVE_SHELL_SHORT_FLAGS_RE.test(arg)
  )
}

/**
 * Resolves the allowlisted interactive shell command line to restore on wake.
 * Converts login-shell argv[0] (`-zsh`, `-/bin/zsh`) into `['zsh', '-l', ...]`.
 * Rejects non-interactive `-c` or script-file invocations.
 */
export function resolveRestorableShellArgv(
  terminal: Pick<HerdrTerminal, 'foreground' | 'pid'>,
): string[] | null {
  const argv = foregroundArgvOf(terminal)
  if (argv.length === 0) return null
  const rawFirst = argv[0]!
  if (!rawFirst || SHELL_ARG_CONTROL_RE.test(rawFirst)) return null
  const strippedFirst = rawFirst.startsWith('-') ? rawFirst.slice(1) : rawFirst
  const shellName = normalizeHerdrEngine(strippedFirst)
  if (!shellName || !RESTORABLE_SHELLS.has(shellName)) return null
  const restArgs = argv.slice(1)
  for (const arg of restArgs) {
    if (SHELL_ARG_CONTROL_RE.test(arg)) return null
    if (!isSafeInteractiveShellFlag(arg)) return null
  }
  if (rawFirst.startsWith('-')) {
    return [strippedFirst, '-l', ...restArgs]
  }
  return [rawFirst, ...restArgs]
}

/**
 * Detects confirmation, credential, or modal prompts on an agent screen that MUST
 * prevent auto-sleeping (without falsely matching idle agent prompts such as `> `).
 */
export function hasBlockingAgentPrompt(screenText: string): string | null {
  if (isScreenBlockedOrModal(screenText)) return 'modal_or_dialog'
  const clean = stripAnsi(screenText)
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return null
  const bottom = lines[lines.length - 1]!
  if (CONFIRM_PROMPT_RE.test(bottom)) return 'confirmation_prompt'
  if (PASSWORD_PROMPT_RE.test(bottom)) return 'credential_prompt'
  return null
}

/**
 * Detects confirmation, continuation, password, or modal prompts at the bottom of
 * an interactive shell screen that MUST prevent resting.
 */
export function hasBlockingShellPrompt(screenText: string): string | null {
  const agentPrompt = hasBlockingAgentPrompt(screenText)
  if (agentPrompt) return agentPrompt
  const clean = stripAnsi(screenText)
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return null
  const bottom = lines[lines.length - 1]!
  if (CONTINUATION_PROMPT_RE.test(bottom)) return 'continuation_prompt'
  return null
}

function parseEtimeSeconds(raw: string): number {
  let days = 0
  let rest = raw.trim()
  const dash = rest.indexOf('-')
  if (dash >= 0) {
    days = Number.parseInt(rest.slice(0, dash), 10)
    rest = rest.slice(dash + 1)
  }
  const parts = rest.split(':').map((part) => Number.parseInt(part, 10))
  if (parts.some((n) => !Number.isFinite(n)) || !Number.isFinite(days)) {
    return Number.NaN
  }
  while (parts.length < 3) parts.unshift(0)
  return days * 86_400 + parts[0]! * 3_600 + parts[1]! * 60 + parts[2]!
}

/** Parses `ps -axo pid=,ppid=,etime=,command=` output into structured entries. */
export function parseProcessTable(output: string): ProcessEntry[] {
  const entries: ProcessEntry[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d:-]+)\s+(.*)$/.exec(line)
    if (!match) continue
    const pid = Number.parseInt(match[1]!, 10)
    const ppid = Number.parseInt(match[2]!, 10)
    const ageSeconds = parseEtimeSeconds(match[3]!)
    if (
      !Number.isFinite(pid) ||
      !Number.isFinite(ppid) ||
      !Number.isFinite(ageSeconds)
    ) {
      continue
    }
    entries.push({ pid, ppid, ageSeconds, command: match[4]!.trim() })
  }
  return entries
}

export async function listProcessTable(
  psRunner?: () => Promise<string>,
): Promise<ProcessEntry[] | null> {
  try {
    const out = psRunner
      ? await psRunner()
      : (
          await execFileAsync('ps', ['-axo', 'pid=,ppid=,etime=,command='], {
            timeout: PS_TIMEOUT_MS,
            encoding: 'utf8',
          })
        ).stdout
    return parseProcessTable(out)
  } catch {
    return null
  }
}

/**
 * Returns active non-helper child processes descending from `shellPid`.
 * Resting MUST abort whenever any child process is active on the shell PTY.
 */
export function findActiveShellChildren(
  procs: readonly ProcessEntry[],
  shellPid: number,
): ProcessEntry[] {
  const childrenByPpid = new Map<number, ProcessEntry[]>()
  for (const proc of procs) {
    const list = childrenByPpid.get(proc.ppid)
    if (list) list.push(proc)
    else childrenByPpid.set(proc.ppid, [proc])
  }
  const active: ProcessEntry[] = []
  const visited = new Set<number>([shellPid])
  const walk = (pid: number) => {
    for (const child of childrenByPpid.get(pid) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      if (!SHELL_PROMPT_HELPER_RE.test(child.command)) {
        active.push(child)
      }
      walk(child.pid)
    }
  }
  walk(shellPid)
  return active
}

/**
 * Returns active background child jobs left running under an agent process
 * (ignoring long-lived MCP/LSP helpers started during the agent's initial grace window).
 */
export function findActiveAgentBackgroundWork(
  procs: readonly ProcessEntry[],
  agentPids: readonly number[],
  graceSeconds = 30,
): ProcessEntry[] {
  const byPid = new Map<number, ProcessEntry>()
  const childrenByPpid = new Map<number, ProcessEntry[]>()
  for (const proc of procs) {
    byPid.set(proc.pid, proc)
    const list = childrenByPpid.get(proc.ppid)
    if (list) list.push(proc)
    else childrenByPpid.set(proc.ppid, [proc])
  }
  let root: ProcessEntry | undefined
  for (const pid of agentPids) {
    const entry = byPid.get(pid)
    if (entry && (!root || entry.ageSeconds > root.ageSeconds)) {
      root = entry
    }
  }
  if (!root) return []

  const active: ProcessEntry[] = []
  const visited = new Set<number>([root.pid])
  const walk = (pid: number, underHelper: boolean) => {
    for (const child of childrenByPpid.get(pid) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      if (AGENT_SUBAGENT_PROC_RE.test(child.command)) {
        active.push(child)
        walk(child.pid, true)
        continue
      }
      const isHelper =
        underHelper ||
        AGENT_HELPER_PROC_RE.test(child.command) ||
        child.ageSeconds > root!.ageSeconds - graceSeconds
      if (!isHelper) active.push(child)
      walk(child.pid, isHelper)
    }
  }
  walk(root.pid, false)
  return active
}

export function buildRestExecCommand(
  scriptPath: string,
  shellArgv: readonly string[],
): string {
  const parts = [
    '/bin/sh',
    posixShellQuote(scriptPath),
    '--typed',
    ...shellArgv.map(posixShellQuote),
  ]
  // Leading Ctrl+U clears any stray partial input; leading space prevents shell history pollution.
  return `\x15 exec ${parts.join(' ')}\r`
}

async function writeToTerminalViaAttach(
  client: ShellRestClient,
  address: string,
  terminal: Pick<HerdrTerminal, 'cols' | 'rows'>,
  bytes: string,
): Promise<void> {
  const handle = await client.attach(
    buildNonResizingAttachOptions(address, terminal),
    { onData: () => {} },
  )
  try {
    handle.write(bytes, handle.automaticInput)
  } finally {
    await handle.close()
  }
}

/**
 * Verifies all 4 strict resting preconditions and replaces an idle local interactive
 * shell in-place with `/bin/sh <vela-rest.sh> --typed <shell...>`.
 */
export async function restShellTerminal(
  client: ShellRestClient,
  address: string,
  options: {
    scriptDir: string
    isProtected?: (address: string) => boolean
    staticWaitMs?: number
    confirmTimeoutMs?: number
    pollMs?: number
    platform?: NodeJS.Platform
    psRunner?: () => Promise<string>
    sleep?: (ms: number) => Promise<void>
  },
): Promise<RestShellResult> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32')
    return { rested: false, reason: 'unsupported_platform' }
  if (options.isProtected?.(address))
    return { rested: false, reason: 'protected' }

  const terminal = await client.get(address)
  if (terminal.machine !== null) return { rested: false, reason: 'remote' }
  if (terminal.state !== 'live') return { rested: false, reason: 'not_live' }
  if (isRestingTerminal(terminal))
    return { rested: false, reason: 'already_resting' }
  const shellArgv = resolveRestorableShellArgv(terminal)
  if (!shellArgv) return { rested: false, reason: 'not_shell' }
  if (
    terminal.pid !== null &&
    terminal.foreground?.pid !== undefined &&
    terminal.foreground.pid !== terminal.pid
  ) {
    return { rested: false, reason: 'foreground_child_active' }
  }

  // Precondition (b): verify no active child process on the shell PTY (fail closed if ps fails).
  const shellPid = terminal.pid ?? terminal.foreground?.pid ?? null
  if (shellPid === null) return { rested: false, reason: 'unknown_shell_pid' }
  const procsBefore = await listProcessTable(options.psRunner)
  if (!procsBefore)
    return { rested: false, reason: 'process_check_unavailable' }
  if (findActiveShellChildren(procsBefore, shellPid).length > 0) {
    return { rested: false, reason: 'active_child_process' }
  }

  // Precondition (c): screen must not show a confirmation/continuation/credential prompt.
  const beforeScreen = await client.readScreen(address)
  const promptReason = hasBlockingShellPrompt(beforeScreen.text)
  if (promptReason) return { rested: false, reason: promptReason }

  // Precondition (a): screen must stay static for >= 1s (two spaced identical snapshots).
  const sleep = options.sleep ?? defaultSleep
  const waitMs = Math.max(
    0,
    options.staticWaitMs ?? DEFAULT_REST_STATIC_WAIT_MS,
  )
  await sleep(waitMs)

  if (options.isProtected?.(address))
    return { rested: false, reason: 'protected' }
  const afterScreen = await client.readScreen(address)
  if (afterScreen.text !== beforeScreen.text) {
    return { rested: false, reason: 'screen_active' }
  }

  // Re-verify shell state and child processes after the 1s static window.
  const latest = await client.get(address)
  if (
    latest.state !== 'live' ||
    latest.machine !== null ||
    isRestingTerminal(latest) ||
    !resolveRestorableShellArgv(latest) ||
    (latest.pid !== null &&
      latest.foreground?.pid !== undefined &&
      latest.foreground.pid !== latest.pid)
  ) {
    return { rested: false, reason: 'state_changed' }
  }
  const procsAfter = await listProcessTable(options.psRunner)
  if (!procsAfter || findActiveShellChildren(procsAfter, shellPid).length > 0) {
    return { rested: false, reason: 'active_child_process' }
  }

  const scriptPath = ensureVelaRestScript(options.scriptDir)
  if (
    normalizeHerdrEngine(shellArgv[0]) === 'fish' &&
    scriptPath.includes("'")
  ) {
    return { rested: false, reason: 'unsafe_script_path' }
  }
  const command = buildRestExecCommand(scriptPath, shellArgv)
  await writeToTerminalViaAttach(client, address, latest, command)

  const confirmMs = options.confirmTimeoutMs ?? REST_CONFIRM_TIMEOUT_MS
  const pollMs = Math.max(10, options.pollMs ?? REST_POLL_MS)
  for (let waited = 0; waited < confirmMs; waited += pollMs) {
    await sleep(pollMs)
    try {
      const now = await client.get(address)
      if (isRestingTerminal(now)) {
        return { rested: true, scriptPath }
      }
    } catch {
      // Continue polling until deadline.
    }
  }
  return { rested: false, reason: 'rest_not_confirmed' }
}

/**
 * Wakes a resting `/bin/sh` terminal back into its original login shell in-place
 * by sending a keystroke (`\r`) and waiting for the shell foreground to return.
 */
export async function wakeRestingShell(
  client: ShellRestClient,
  address: string,
  options?: {
    timeoutMs?: number
    pollMs?: number
    sleep?: (ms: number) => Promise<void>
  },
): Promise<WakeShellResult> {
  const terminal = await client.get(address)
  if (!isRestingTerminal(terminal)) return { wasResting: false }

  const sleep = options?.sleep ?? defaultSleep
  const timeoutMs = options?.timeoutMs ?? WAKE_SHELL_TIMEOUT_MS
  const pollMs = Math.max(10, options?.pollMs ?? REST_POLL_MS)

  await writeToTerminalViaAttach(client, address, terminal, '\r')

  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    await sleep(pollMs)
    try {
      const now = await client.get(address)
      if (
        now.state === 'live' &&
        !isRestingTerminal(now) &&
        resolveRestorableShellArgv(now) !== null
      ) {
        return { wasResting: true, restored: true }
      }
    } catch {
      // Keep polling until deadline.
    }
  }
  return {
    wasResting: true,
    restored: false,
    reason: 'shell_wake_timeout',
  }
}
