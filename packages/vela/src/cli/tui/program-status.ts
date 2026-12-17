import { spawn } from 'node:child_process'
import type { TuiAltScreen } from '@earendil-works/pi-tui'
import type { VelaLogger } from '../../driver/index.ts'
import type { RunEndStatus, RuntimeEvent } from '../../runtime/events.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'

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

/**
 * Maps the session shown in this TUI onto pi-tui's OSC 7501 reporting. pi-tui owns the probe and
 * only writes to terminals that answer it; the terminal's root record belongs to this TUI.
 */
export class TerminalProgramStatus {
  private sessionId?: string
  private state?: ProgramState
  private reported?: ProgramState
  private revision = 0
  private lastOutcome?: ProgramState
  private labeledSessionId?: string

  constructor(
    private readonly tui: TuiAltScreen,
    private runtime: VelaRuntime,
    private readonly logger?: VelaLogger,
    private readonly spawnCommand: typeof spawn = spawn,
  ) {}

  start(): void {
    if (this.sessionId) this.refreshSession(this.sessionId)
  }

  showSession(sessionId: string, runtime = this.runtime): void {
    if (this.sessionId !== sessionId) this.lastOutcome = undefined
    this.runtime = runtime
    this.sessionId = sessionId
    this.syncHerdrSessionLabel(sessionId)
    this.refreshSession(sessionId)
  }

  private syncHerdrSessionLabel(sessionId: string): void {
    const terminalId = process.env.HC_TERMINAL_ID?.trim()
    if (!terminalId || this.labeledSessionId === sessionId) return
    this.labeledSessionId = sessionId
    try {
      const child = this.spawnCommand(
        'hc',
        ['label', terminalId, `vela.session=vela:id:${sessionId}`],
        { stdio: 'ignore' },
      )
      child.on('error', (error) => {
        this.logger?.warn(`Failed to label Herdr terminal: ${error.message}`)
      })
      child.on('close', (code) => {
        if (code !== null && code !== 0) {
          this.logger?.warn(`hc label exited with code ${code}`)
        }
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger?.warn(`Failed to label Herdr terminal: ${message}`)
    }
  }

  handleEvent(event: RuntimeEvent): void {
    if (event.sessionId !== this.sessionId) return
    switch (event.type) {
      case 'run_started':
        this.lastOutcome = undefined
        this.setState('working')
        break
      case 'approval_requested':
        this.setState('blocked')
        break
      case 'approval_resolved':
        this.refreshSession(event.sessionId)
        break
      case 'run_finished':
        this.lastOutcome = RUN_OUTCOME[event.status]
        this.setState(this.lastOutcome)
        break
      case 'session_reset':
        this.lastOutcome = undefined
        this.setState('idle')
        break
    }
  }

  markDisconnected(): void {
    this.setState('error')
  }

  stop(): void {
    this.sessionId = undefined
    this.revision++
    if (this.reported === undefined) return
    this.reported = undefined
    // A root clear releases all records in this pane, per the protocol.
    this.tui.terminal.setProgramStatus({ state: 'clear' })
  }

  private refreshSession(sessionId: string): void {
    const revision = ++this.revision
    this.state = undefined
    void this.runtime.sessions
      .status(sessionId)
      .then((status) => {
        // A newer session selection or live event owns the terminal record.
        if (this.revision === revision) {
          const state = sessionProgramState(status)
          this.setState(
            state === 'idle' && this.lastOutcome !== 'blocked'
              ? (this.lastOutcome ?? state)
              : state,
          )
        }
      })
      .catch(() => {})
  }

  private setState(state: ProgramState): void {
    this.revision++
    this.state = state
    this.report()
  }

  private report(): void {
    if (!this.state || this.state === this.reported) return
    this.tui.terminal.setProgramStatus({ state: this.state, app: 'vela' })
    this.reported = this.state
  }
}
