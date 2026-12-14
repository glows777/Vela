import { afterEach } from 'bun:test'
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
  Error.prepareStackTrace = formatter
  Error.stackTraceLimit = stackLimit
  if (!pending) return
  pending = false
  Bun.gc(true)
})
