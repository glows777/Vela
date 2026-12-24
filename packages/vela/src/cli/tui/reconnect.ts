import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import type { CliSessionClient } from '../runtime-client.ts'
import { type openReconnectSocket, TuiConnection } from '../tui-connection.ts'
import { notifyResumedApprovalsInTui } from './approval-prompt.ts'
import type { VelaEditor } from './editor.ts'
import {
  handleRuntimeDeltaForTui,
  handleRuntimeEventForTui,
  type InteractiveEventHost,
} from './event-bridge.ts'
import { VelaOsc7599Emitter } from './osc-7599.ts'
import type { TerminalProgramStatus } from './program-status.ts'

export function handleConnectionInput(
  connection: TuiConnection,
  editor: VelaEditor,
  raw: string,
): boolean {
  const text = raw.trim()
  if (text === '/reconnect') {
    void connection.reconnect(true)
    return true
  }
  if (!connection.offline || text === '/quit' || text === '/exit') return false
  editor.setText(raw)
  return true
}

export function connectInteractiveView(options: {
  runtime: VelaRuntime
  open?: ReturnType<typeof openReconnectSocket>
  host: InteractiveEventHost
  editor: VelaEditor
  programStatus: TerminalProgramStatus
  writeTerminal?: (data: string) => void
  bashListeners: Map<string, (chunk: string) => void>
  session(): CliSessionClient | undefined
  resetDialogs(): void
  setWaitingRun(id: string): void
  refreshView(): void
}): TuiConnection {
  const { host, editor, programStatus } = options
  const osc7599 = options.writeTerminal
    ? new VelaOsc7599Emitter(options.writeTerminal)
    : undefined
  const connection = new TuiConnection(options.runtime, {
    open: options.open,
    session: options.session,
    event: (event, recoverAssistant, replay) => {
      const isTerminalBoundary =
        event.type === 'run_finished' || event.type === 'session_reset'
      if (isTerminalBoundary) {
        // Emit OSC 7599 `e` before OSC 7501 `done`/`idle` so observers decode final frames before closing.
        if (!replay) osc7599?.handleEvent(event)
        programStatus.handleEvent(event)
      } else {
        programStatus.handleEvent(event)
        if (!replay) osc7599?.handleEvent(event)
      }
      handleRuntimeEventForTui(
        host,
        event,
        event.sessionId,
        recoverAssistant,
        replay,
      )
    },
    delta: (delta) => {
      osc7599?.handleDelta(delta)
      handleRuntimeDeltaForTui(
        host,
        delta,
        delta.sessionId,
        options.bashListeners,
      )
    },
    offline: () => {
      osc7599?.reset()
      options.resetDialogs()
      options.session()?.markDisconnected()
      host.statusLine.stop()
      programStatus.markDisconnected()
      editor.pauseSubmission(true)
    },
    restored: () => {
      osc7599?.reset()
      editor.pauseSubmission(false)
      const session = options.session()
      if (!session) return
      programStatus.showSession(session.id, session.runtime)
      if (session.isRunning) host.statusLine.start('Thinking…')
      else host.statusLine.stop()
      options.refreshView()
      const runtime = session.runtime
      const current = () =>
        !connection.offline &&
        session.runtime === runtime &&
        options.session() === session
      void notifyResumedApprovalsInTui(session, current, host.addNotice).then(
        (id) => {
          if (id && current()) options.setWaitingRun(id)
        },
      )
    },
    notice: (text) => host.addNotice(text),
    restoreDraft: ({ text, imageCount }, uncertain) => {
      if (imageCount) {
        host.addNotice(
          `Reattach the original ${imageCount === 1 ? 'image' : 'images'} before retrying. To send the image data again, reopen this session with the original @file arguments.`,
          'warning',
        )
      }
      if (!text) return
      if (uncertain || editor.getText()) {
        editor.addToHistory(text)
        host.addNotice(
          `${uncertain ? 'Could not confirm submission' : 'Unsent submission'}. Saved in editor history (Up):\n${text}`,
          'warning',
        )
      } else {
        editor.setText(text)
        host.addNotice(
          'The daemon did not receive your submission. Restored it to the editor.',
          'warning',
        )
      }
    },
  })
  editor.reconnectIfOffline = () => {
    if (!connection.offline) return false
    void connection.reconnect(true)
    return true
  }
  return connection
}
