import type { TuiAltScreen } from '@earendil-works/pi-tui'
import type { RunEndStatus, RuntimeEvent } from '../../runtime/events.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'

const PROBE = '\x1b]7501;?\x1b\\'
// ProcessTerminal's StdinBuffer hands the listener complete sequences, separate from keystrokes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: OSC replies start and end with terminal control bytes
const PROBE_REPLY = /^\x1b\]7501;\?(?::[^\x07\x1b]*)?(?:\x07|\x1b\\)$/

type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error'

const RUN_OUTCOME: Record<RunEndStatus, ProgramState> = {
  completed: 'done',
  failed: 'error',
  interrupted: 'error',
  stopped: 'idle',
  waiting_human: 'blocked',
}

type SessionStatus = Awaited<ReturnType<VelaRuntime['sessions']['status']>>

function sessionProgramState(status: SessionStatus): ProgramState {
  if (status.pendingApprovals || status.session.state === 'waiting_human')
    return 'blocked'
  if (status.activeRunId || status.session.state === 'running') return 'working'
  return 'idle'
}

/** The terminal's root status record belongs to the session currently shown in this TUI. */
export class TerminalProgramStatus {
  private removeInputListener?: () => void
  private supported = false
  private sessionId?: string
  private state?: ProgramState
  private reported?: ProgramState
  private revision = 0

  constructor(
    private readonly tui: TuiAltScreen,
    private readonly runtime: VelaRuntime,
  ) {}

  start(): void {
    this.removeInputListener = this.tui.addInputListener((data) => {
      if (!PROBE_REPLY.test(data)) return
      // Startup can keep the reply from being read for a while; a late reply
      // still means the terminal supports the protocol.
      if (!this.supported) {
        this.supported = true
        if (this.state === undefined && this.sessionId)
          this.refreshSession(this.sessionId)
        else this.report()
      }
      return { consume: true }
    })
    this.tui.terminal.write(PROBE)
  }

  showSession(sessionId: string): void {
    this.sessionId = sessionId
    this.refreshSession(sessionId)
  }

  handleEvent(event: RuntimeEvent): void {
    if (event.sessionId !== this.sessionId) return
    switch (event.type) {
      case 'run_started':
        this.setState('working')
        break
      case 'approval_requested':
        this.setState('blocked')
        break
      case 'approval_resolved':
        this.refreshSession(event.sessionId)
        break
      case 'run_finished':
        this.setState(RUN_OUTCOME[event.status])
        break
      case 'session_reset':
        this.setState('idle')
        break
    }
  }

  markDisconnected(): void {
    this.setState('error')
  }

  stop(): void {
    this.removeInputListener?.()
    this.removeInputListener = undefined
    this.supported = false
    this.sessionId = undefined
    this.revision++
    if (this.reported === undefined) return
    this.reported = undefined
    // A root clear releases all records in this pane, per the protocol.
    try {
      this.tui.terminal.write('\x1b]7501;state=clear\x1b\\')
    } catch {}
  }

  private refreshSession(sessionId: string): void {
    const revision = ++this.revision
    this.state = undefined
    if (!this.supported) return
    void this.runtime.sessions
      .status(sessionId)
      .then((status) => {
        // A newer session selection or live event owns the terminal record.
        if (this.revision === revision)
          this.setState(sessionProgramState(status))
      })
      .catch(() => {})
  }

  private setState(state: ProgramState): void {
    this.revision++
    this.state = state
    this.report()
  }

  private report(): void {
    if (!this.supported || !this.state || this.state === this.reported) return
    this.tui.terminal.write(`\x1b]7501;state=${this.state}:app=vela\x1b\\`)
    this.reported = this.state
  }
}
