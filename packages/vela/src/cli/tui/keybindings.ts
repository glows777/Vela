import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isKeyRelease,
  isKeyRepeat,
  type Terminal,
} from '@earendil-works/pi-tui'
import { cliSessions } from '../../daemon/cli-sessions.ts'
import type { ThinkingLevel } from '../../driver/index.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import {
  clipboardFilesText,
  clipboardImageText,
  readClipboardFilePaths,
  readClipboardImage,
  readClipboardText,
} from '../clipboard.ts'
import type { CliSessionClient } from '../runtime-client.ts'
import { backgroundRunning } from './background.ts'
import type { ChatLog } from './chat-log.ts'
import { errorMessage } from './components.ts'
import type { VelaEditor } from './editor.ts'
import { saveHideThinkingBlock } from './preferences.ts'
import { treeCommand } from './session-tree.ts'
import type { InteractiveOptions, LogLevel } from './types.ts'

export interface InteractiveKeyHost {
  readonly runtime: VelaRuntime
  submissionPaused?(): boolean
  readonly editor: VelaEditor
  readonly log: ChatLog
  readonly options: InteractiveOptions
  getSession(): CliSessionClient | undefined
  getWaitingRunId(): string | undefined
  readonly terminal: Terminal
  readonly cleanups: (() => void)[]
  sessionSignal(): AbortSignal
  treeHost(): Parameters<typeof treeCommand>[0]
  isShuttingDown(): boolean
  getClipboardDir(): string | undefined
  setClipboardDir(dir: string): void
  getLastCtrlC(): number
  setLastCtrlC(ts: number): void
  addNotice(text: string, level?: LogLevel | 'dim', raw?: boolean): void
  updateBorder(): void
  restoreQueue(options?: { abort?: boolean }): Promise<number>
  shutdown(): Promise<void>
  setThinking(level: ThinkingLevel): Promise<void>
  selectModel(): Promise<void>
  cycleModel(direction: 1 | -1): void
  requestRender(): void
}

/** Wires keyboard actions (submit, interrupt, dequeue, paste, model/thinking cycles, background). */
export function wireInteractiveKeys(
  host: InteractiveKeyHost,
  submit: (text: string) => void,
): void {
  const { editor } = host
  editor.onSubmit = submit
  editor.getQuestion = () => host.getSession()?.displayedQuestion
  editor.pinQuestion = (question, submitting) => {
    const session = host.getSession()
    if (!session) return
    // Enter keeps a prior arrow selection bound to the question it came from.
    if (submitting && session.draftQuestion?.source === 'picker') return
    session.draftQuestion = { source: 'picker', question }
  }
  let bashMode = false
  let editing = false
  editor.onChange = (text) => {
    const session = host.getSession()
    if (!editing && text && session)
      session.draftQuestion = {
        source: 'editor',
        question: session.displayedQuestion,
      }
    editing = Boolean(text)
    editor.pauseSubmission(!!host.submissionPaused?.(), text)
    const next = text.trimStart().startsWith('!')
    if (next === bashMode) return
    bashMode = next
    host.updateBorder()
  }
  const idleEscape = wireIdleEscape(host)
  const actions = editor.actions
  actions.set('interrupt', () => {
    const session = host.getSession()
    if (!session) return
    if (session.isBashRunning) {
      void host.runtime.sessions.abortBash(session.id).catch(() => {})
    } else if (session.isRunning) {
      void host
        .restoreQueue({ abort: true })
        .catch((error) => host.addNotice(errorMessage(error), 'error'))
    } else if (editor.getText().trimStart().startsWith('!')) {
      editor.setText('')
    } else {
      const targetRunId = host.getWaitingRunId()
      if (!targetRunId) return idleEscape(session)
      void host.runtime
        .stop(session.id, 'Stopped by user', { expectedRunId: targetRunId })
        .catch((error) => host.addNotice(errorMessage(error), 'error'))
    }
  })
  actions.set('dequeue', () => {
    void host
      .restoreQueue()
      .then((moved) => {
        if (!moved) host.addNotice('No queued messages', 'dim')
      })
      .catch((error) => host.addNotice(errorMessage(error), 'error'))
  })
  actions.set('clear', () => {
    const now = Date.now()
    if (now - host.getLastCtrlC() < 500) void host.shutdown()
    else {
      editor.setText('')
      host.setLastCtrlC(now)
    }
  })
  actions.set('exit', () => void host.shutdown())
  actions.set('pasteImage', () => void pasteClipboardIntoEditor(host))
  actions.set('background', () => {
    const session = host.getSession()
    if (session) void backgroundRunning(session, host.addNotice.bind(host))
  })
  actions.set('cycleThinking', () => {
    const session = host.getSession()
    if (!session) return
    const levels = session.availableThinkingLevels
    if (levels.length < 2) {
      host.addNotice(
        'This model has no thinking levels to cycle through',
        'dim',
      )
      return
    }
    const next =
      levels[(levels.indexOf(session.thinkingLevel) + 1) % levels.length]!
    void host
      .setThinking(next)
      .catch((error) => host.addNotice(errorMessage(error), 'error'))
  })
  actions.set('selectModel', () => {
    void host
      .selectModel()
      .catch((error) => host.addNotice(errorMessage(error), 'error'))
  })
  actions.set('cycleModelForward', () => host.cycleModel(1))
  actions.set('cycleModelBackward', () => host.cycleModel(-1))
  actions.set('expandTools', () => host.log.toggleExpanded())
  actions.set('toggleThinking', () => {
    const hideThinkingBlock = host.log.toggleThinking()
    const status = `Thinking blocks ${hideThinkingBlock ? 'hidden' : 'visible'}`
    try {
      saveHideThinkingBlock(host.runtime.agentDir, hideThinkingBlock)
      host.addNotice(status, 'dim')
    } catch (error) {
      host.addNotice(
        `${status} in this terminal. Could not save display preference: ${errorMessage(error)}`,
        'warning',
      )
    }
  })
}

function wireIdleEscape(host: InteractiveKeyHost) {
  let pending: { time: number; signal: AbortSignal } | undefined
  let previous: typeof pending
  let repeat = false
  const canOpenTree = (session: CliSessionClient) =>
    !host.editor.getText() &&
    !session.displayedQuestion &&
    !host.submissionPaused?.()

  function isIdleEditor() {
    const session = host.getSession()
    return (
      session &&
      host.editor.focused &&
      !host.editor.isShowingAutocomplete() &&
      !session.isBashRunning &&
      !session.isRunning &&
      !host.getWaitingRunId() &&
      canOpenTree(session)
    )
  }

  // pi-tui consumes viewport keys before application input listeners run.
  // Advance on every press, but only arm the next press from the idle handler.
  const { terminal } = host
  const start = terminal.start
  terminal.start = (onInput, onResize) => {
    const dispatch = (key: string) => {
      if (!isKeyRelease(key)) {
        previous = pending
        pending = undefined
        repeat = isKeyRepeat(key)
      }
      onInput(key)
    }
    start.call(
      terminal,
      (data) => {
        // Legacy Alt+Esc shares these bytes. Preserve it outside the idle gesture.
        if (data === '\x1b\x1b' && isIdleEditor()) {
          dispatch('\x1b')
          dispatch('\x1b')
        } else dispatch(data)
      },
      onResize,
    )
  }
  host.cleanups.push(() => {
    terminal.start = start
  })

  return (session: CliSessionClient) => {
    if (repeat || !canOpenTree(session)) return
    const time = performance.now()
    const signal = host.sessionSignal()
    if (
      !previous ||
      previous.signal !== signal ||
      time - previous.time >= 500
    ) {
      pending = { time, signal }
      return
    }
    // Keep /tree's session access check without submitting a history entry.
    void cliSessions(host.runtime)
      .check(session.id)
      .then(() => {
        if (!signal.aborted) return treeCommand(host.treeHost())
      })
      .catch((error) => host.addNotice(errorMessage(error), 'error'))
  }
}

async function pasteClipboardIntoEditor(
  host: InteractiveKeyHost,
): Promise<void> {
  if (host.isShuttingDown()) return
  try {
    const files = await (
      host.options.readClipboardFilePaths ?? readClipboardFilePaths
    )()
    const bytes = files?.length
      ? undefined
      : await (host.options.readClipboardImage ?? readClipboardImage)()
    if (host.isShuttingDown()) return
    const { line, col } = host.editor.getCursor()
    const current = host.editor.getLines()[line] ?? ''
    const before = current.slice(0, col)
    let dir = host.getClipboardDir()
    if (!dir && bytes?.length) {
      dir = mkdtempSync(join(tmpdir(), 'vela-clipboard-'))
      host.setClipboardDir(dir)
    }
    const pasted = files?.length
      ? clipboardFilesText(files, {
          bash: host.editor.getText().trimStart().startsWith('!'),
          before,
          after: current.slice(col),
        })
      : bytes?.length && dir
        ? clipboardImageText(bytes, dir, before)
        : await (host.options.readClipboardText ?? readClipboardText)()
    if (!pasted) return
    host.editor.insertTextAtCursor(pasted)
    host.requestRender()
  } catch (error) {
    if (host.isShuttingDown()) return
    host.addNotice(`Clipboard paste failed: ${errorMessage(error)}`, 'warning')
  }
}
