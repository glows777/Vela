import '../../scripts/preload-vela-internal.ts'
import { afterAll, afterEach, beforeEach } from 'bun:test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// SIGKILL cannot be caught by the supervisor. Stop producing new resources
// before the next supervisor reconciles this run. Never signal a recorded PID.
const parent = Number(process.env.VELA_TEST_PARENT)
const guard = setInterval(() => {
  try {
    process.kill(parent, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    // The POSIX supervisor starts this worker as a detached group leader.
    // Only the live leader can release the entire group without PID reuse.
    if (process.platform !== 'win32') process.kill(-process.pid, 'SIGKILL')
    process.exit(1)
  }
}, 100)
guard.unref()

// Lightweight registry for module-level singletons (e.g. desktop main i18n
// locale) to register deterministic between-test reset hooks without forcing
// non-desktop unit tests to import desktop/Electron modules.
const TEST_RESET_HOOKS_KEY = Symbol.for('vela.test.afterEachResetHooks')
const resetGlobal = globalThis as Record<symbol, Set<() => void> | undefined>
let resetHooks = resetGlobal[TEST_RESET_HOOKS_KEY]
if (!resetHooks) {
  resetHooks = new Set<() => void>()
  resetGlobal[TEST_RESET_HOOKS_KEY] = resetHooks
}

// When running under the managed test runner, enforce fail-closed defaults so
// tests cannot accidentally reach the developer's host herdr-core / Open
// Artifacts / ~/.vela state, and restore in-process process.env mutations
// between tests so sibling tests under --parallel stay hermetic.
const testRoot = process.env.VELA_TEST_ROOT
if (testRoot) {
  if (!process.env.VELA_HERDR_SOCKET) process.env.VELA_HERDR_SOCKET = 'off'
  if (!process.env.VELA_OPEN_ARTIFACTS) process.env.VELA_OPEN_ARTIFACTS = 'off'
  if (!process.env.HC_SOCKET) {
    process.env.HC_SOCKET =
      process.platform === 'win32'
        ? join(testRoot, 'hc-disabled.sock')
        : '/dev/null/hc-disabled.sock'
  }
}

function snapshotEnv(): Record<string, string | undefined> {
  return { ...process.env }
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) {
      delete process.env[key]
    }
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key]
    } else if (process.env[key] !== value) {
      process.env[key] = value
    }
  }
}

const workerEnvBaseline = testRoot ? snapshotEnv() : undefined
let caseEnvSnapshot: Record<string, string | undefined> | undefined

beforeEach(() => {
  if (testRoot) caseEnvSnapshot = snapshotEnv()
})

// Bun's node:sqlite has no StatementSync.finalize or dispose. close_v2
// leaves the file open until the last unreachable statement is finalized.
// Only collect at a test boundary after closing a file-backed database.
const close = DatabaseSync.prototype.close
let pending = false
DatabaseSync.prototype.close = function () {
  if (this.isOpen && this.location()) pending = true
  close.call(this)
}
// Several config suites load Jiti. Its Babel stack formatter breaks the
// follow-redirects error constructor when Lark is loaded in the same worker.
const formatter = Error.prepareStackTrace
const stackLimit = Error.stackTraceLimit
afterEach(() => {
  if (caseEnvSnapshot) {
    restoreEnv(caseEnvSnapshot)
    caseEnvSnapshot = undefined
  }
  for (const reset of resetHooks) {
    reset()
  }
  Error.prepareStackTrace = formatter
  Error.stackTraceLimit = stackLimit
  if (!pending) return
  pending = false
  Bun.gc(true)
})

afterAll(() => {
  if (workerEnvBaseline) restoreEnv(workerEnvBaseline)
})
