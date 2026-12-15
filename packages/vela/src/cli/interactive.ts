import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type Component,
  Container,
  ProcessTerminal,
  type SelectItem,
  Spacer,
  TruncatedText,
  type TuiAltScreen,
} from '@earendil-works/pi-tui'
import { createBinaryResolver, type ImageContent } from '../driver/index.ts'
import { createCliDispatcher } from './dispatcher.ts'
import type { CliSessionClient } from './runtime-client.ts'
import { formatContextFileList, headerSessionLabel } from './status-display.ts'
import {
  copyLastAnswerInTui,
  notifyResumedApprovalsInTui,
  notifyWaitingHumanInTui,
  promptToolApprovalInTui,
} from './tui/approval-prompt.ts'
import { runUserBashInTui } from './tui/background.ts'
import { ChatLog } from './tui/chat-log.ts'
import { submitInteractiveInput } from './tui/command-router.ts'
import { commandCompletions, HOTKEYS } from './tui/commands.ts'
import { errorMessage, oneLine } from './tui/components.ts'
import { keyLabel, VelaEditor } from './tui/editor.ts'
import {
  type InteractiveEventHost,
  renderSessionBranchHistory,
} from './tui/event-bridge.ts'
import { Footer } from './tui/footer.ts'
import { inputDialog, selectDialog } from './tui/input-dialogs.ts'
import { wireInteractiveKeys } from './tui/keybindings.ts'
import { larkSetup } from './tui/lark-setup.ts'
import { createInteractiveTui } from './tui/layout.ts'
import { StartupHeader } from './tui/logo.ts'
import { captureCliLogs } from './tui/logs.ts'
import { isModelUsable } from './tui/model-availability.ts'
import {
  cycleModel,
  pickModel,
  selectModel,
  selectThinking,
  setThinking,
} from './tui/model-selector.ts'
import { readHideThinkingBlock } from './tui/preferences.ts'
import { TerminalProgramStatus } from './tui/program-status.ts'
import {
  connectInteractiveView,
  handleConnectionInput,
} from './tui/reconnect.ts'
import {
  pickSavedSessionInTui,
  prepareInteractiveSession,
} from './tui/session-open.ts'
import { setupWizard } from './tui/setup-wizard.ts'
import { StatusLine } from './tui/status-line.ts'
import { registerInteractiveSignalHandlers } from './tui/terminal-signals.ts'
import { editorTheme, theme } from './tui/theme.ts'
import type { InteractiveOptions, LogLevel } from './tui/types.ts'
import { interactiveUpdate } from './tui/update.ts'
import type { TuiConnection } from './tui-connection.ts'

export type { InteractiveOptions } from './tui/types.ts'

const BUSY =
  'A task is running; press Esc to interrupt or wait for it to finish'

/**
 * Interactive mode (TUI, like pi's interactive mode): pi-tui provides components and rendering.
 * Layout: the transcript (banner, chat log, queued messages, status line) over the editor and footer.
 */
export async function runInteractive(
  options: InteractiveOptions,
): Promise<void> {
  const mode = new InteractiveMode(options)
  await mode.start().catch(async (error) => {
    await mode.shutdown().catch(() => {})
    throw error
  })
  if (options.setupOnly && mode.setupSummary)
    process.stdout.write(`${mode.setupSummary}\n`)
  if (mode.stopped) return mode.exited
  for (const [index, message] of (options.messages ?? []).entries()) {
    await mode.submit(message, index === 0 ? options.images : undefined)
  }
  return mode.exited
}

export class InteractiveMode {
  get stopped(): boolean {
    return this.shuttingDown
  }
  private readonly setupAbort = new AbortController()
  private readonly updates = interactiveUpdate(this, this.setupAbort.signal)
  private sessionDialogAbort = new AbortController()
  private waitingRunId?: string
  setupSummary?: string
  readonly tui: TuiAltScreen
  private readonly programStatus: TerminalProgramStatus
  private readonly connection: TuiConnection
  private get runtime() {
    return this.connection.runtime
  }
  private readonly options: InteractiveOptions
  private fdPath?: string
  private refreshCompletion?: () => void
  private session?: CliSessionClient

  private readonly banner = new Container()
  private readonly transcript = new Container()
  private readonly log = new ChatLog(() => this.tui.requestRender())
  private readonly pendingBash = new Container()
  private readonly pending = new Container()
  private readonly status = new Container()
  private readonly editorArea = new Container()
  private readonly footer: Footer
  private readonly editor: VelaEditor
  private readonly dispatch: ReturnType<typeof createCliDispatcher>
  private readonly statusLine: StatusLine
  private readonly bashOutputListeners = new Map<
    string,
    (chunk: string) => void
  >()

  private lastCtrlC = 0
  private shownError?: string
  private dialogs = Promise.resolve()
  private restoreLogs?: () => void
  private readonly cleanups: (() => void)[] = []
  private shuttingDown = false
  private clipboardDir?: string
  private resolveExit!: () => void
  readonly exited = new Promise<void>((resolve) => {
    this.resolveExit = resolve
  })

  constructor(options: InteractiveOptions) {
    this.options = options
    this.footer = new Footer(options.cwd, () => this.session)
    this.tui = createInteractiveTui(
      options.terminal ?? new ProcessTerminal(),
      this.transcript,
      this.editorArea,
      this.footer,
    )
    this.programStatus = new TerminalProgramStatus(this.tui, options.runtime)
    this.editor = new VelaEditor(this.tui, editorTheme, { paddingX: 1 })
    this.dispatch = createCliDispatcher(options.runtime)
    this.statusLine = new StatusLine(this.tui, this.status)
    this.connection = connectInteractiveView({
      runtime: options.runtime,
      open: options.reconnect,
      host: this.eventHost(),
      editor: this.editor,
      programStatus: this.programStatus,
      bashListeners: this.bashOutputListeners,
      session: () => this.session,
      resetDialogs: () => {
        this.waitingRunId = undefined
        this.sessionDialogAbort.abort()
        this.sessionDialogAbort = new AbortController()
      },
      setWaitingRun: (id) => {
        this.waitingRunId = id
      },
      refreshView: () => {
        this.updatePending()
        this.updateBorder()
      },
    })
    for (const child of [
      this.banner,
      this.log.container,
      this.pendingBash,
      this.pending,
      this.status,
    ])
      this.transcript.addChild(child)
    this.editorArea.addChild(this.editor)
    this.setupKeys()
  }

  private eventHost(): InteractiveEventHost {
    return {
      log: this.log,
      statusLine: this.statusLine,
      requestRender: () => this.tui.requestRender(),
      addNotice: this.addNotice.bind(this),
      setShownError: (err) => {
        this.shownError = err
      },
      movePendingBash: this.movePendingBash.bind(this),
      onRunStarted: () => {
        this.waitingRunId = undefined
      },
      onRunFinished: (event) => {
        if (!this.session || this.shuttingDown) return
        const session = this.session
        this.waitingRunId =
          event.status === 'waiting_human' ? event.runId : undefined
        void this.session
          .refresh()
          .then(async () => {
            if (this.shuttingDown || this.session !== session) return
            this.updatePending()
            if (event.status === 'waiting_human') {
              await notifyWaitingHumanInTui(
                session,
                event.runId,
                () =>
                  !this.shuttingDown &&
                  this.session === session &&
                  this.waitingRunId === event.runId,
                this.addNotice.bind(this),
              )
            }
            this.tui.requestRender()
          })
          .catch(() => {})
      },
      onApprovalRequested: (event) => {
        void promptToolApprovalInTui(
          {
            runtime: this.runtime,
            abortSignal: this.sessionDialogAbort.signal,
            getSession: () => this.session,
            isShuttingDown: () => this.shuttingDown,
            select: this.select.bind(this),
            addNotice: this.addNotice.bind(this),
          },
          event,
        )
      },
    }
  }

  async start(): Promise<void> {
    const { runtime, options } = this
    this.tui.start()
    this.tui.setFocus(this.editor)
    this.restoreLogs = captureCliLogs((text, level) =>
      this.addNotice(text, level),
    )
    this.registerSignalHandlers()
    this.programStatus.start()
    options.attachLogger?.((level, message) => this.addNotice(message, level))

    this.connection.subscribe()
    const unsubscribe = options.registerDisconnectHandler?.(
      this.connection.disconnected,
    )
    if (unsubscribe) this.cleanups.push(unsubscribe)

    let sessionId = options.sessionId
    let resume = options.resume
    if (options.pick) {
      const picked = await this.pickSession()
      if (picked) {
        sessionId = picked
        resume = true
      }
    }
    try {
      await runtime.ready()
    } catch (error) {
      this.addNotice(errorMessage(error), 'error')
    }

    const resolveFd = createBinaryResolver({
      binDir: options.agentDir ? join(options.agentDir, 'bin') : undefined,
      offline: options.offline,
    })
    resolveFd('fd')
      .then((fdPath) => {
        this.fdPath = fdPath
        this.refreshCompletion?.()
      })
      .catch((error) =>
        this.addNotice(
          `@ file completion is off: ${errorMessage(error)}`,
          'warning',
        ),
      )

    const modelOk = await this.openSession(sessionId, resume, true)
    if ((options.setupOnly || !modelOk) && options.agentDir && this.session) {
      try {
        const withSetupSignal = (signal?: AbortSignal) =>
          signal
            ? AbortSignal.any([signal, this.setupAbort.signal])
            : this.setupAbort.signal
        const wizardHost: Parameters<typeof setupWizard>[0] = {
          runtime: this.runtime,
          session: this.session,
          agentDir: options.agentDir,
          projectSettingsPath: options.projectSettingsPath,
          select: (title, choices, selected, signal) =>
            this.select(title, choices, selected, withSetupSignal(signal)),
          input: (title, placeholder, signal, secret, allowEmpty) =>
            this.input(
              title,
              placeholder,
              withSetupSignal(signal),
              secret,
              allowEmpty,
            ),
          addNotice: this.addNotice.bind(this),
          openBrowser: options.openBrowser,
          signal: this.setupAbort.signal,
          onConfigured: () => options.onConfigured?.(),
          pickModel: async (models, current) =>
            (
              await pickModel({ dialog: this.dialog.bind(this) }, models, {
                current,
                signal: this.setupAbort.signal,
              })
            )?.value,
          setSummary: (summary) => {
            this.setupSummary = summary
          },
        }
        const saved =
          options.setupTarget === 'lark'
            ? await larkSetup(wizardHost)
            : await setupWizard(wizardHost)
        if (!this.shuttingDown) this.renderBanner(saved || modelOk)
      } catch (error) {
        if (this.shuttingDown) return
        this.addNotice(`Setup failed: ${errorMessage(error)}`, 'error')
        this.renderBanner(modelOk)
      }
      if (options.setupOnly) {
        await this.shutdown()
        return
      }
    }
    if (this.shuttingDown) return
    this.updates.discover(options)
    this.tui.requestRender()
  }

  private async openSession(id: string, resume: boolean, startup = false) {
    const displaySession = await this.connection.prepareSession(id)
    const { session, inspection, resumed, resumeFailure, setupNext } =
      await prepareInteractiveSession(
        this.runtime,
        this.options,
        id,
        resume,
        startup,
      )
    this.waitingRunId = undefined
    this.sessionDialogAbort.abort()
    this.sessionDialogAbort = new AbortController()
    this.session = session
    displaySession()
    session.trackSubmissions = !!this.options.reconnect
    this.programStatus.showSession(session.id)
    this.resetChat()
    if (resumeFailure) {
      this.addNotice(`Failed to resume session: ${resumeFailure}`, 'error')
    }
    if (inspection.extensionErrors.length > 0 && startup) {
      for (const err of inspection.extensionErrors) {
        this.addNotice(err, 'error')
      }
    }
    const modelOk = isModelUsable(session, this.options.hasUsableModel)
    this.refreshCompletion = () =>
      this.editor.setAutocompleteProvider(
        commandCompletions(session, inspection, this.fdPath),
      )
    this.refreshCompletion()
    if (startup) {
      try {
        this.log.setHideThinking(readHideThinkingBlock(this.runtime.agentDir))
      } catch (error) {
        this.addNotice(
          `Could not read thinking visibility: ${errorMessage(error)}`,
          'warning',
        )
      }
      const contextFiles = formatContextFileList(
        inspection.resources.contextFiles,
        {
          cwd: inspection.cwd,
          homeDir: homedir(),
          agentDir: this.options.agentDir,
        },
      )
      if (contextFiles) this.addNotice(`[context] ${contextFiles}`)
    }
    this.renderBanner(modelOk || setupNext)
    if (resumed) {
      renderSessionBranchHistory(this.log, inspection)
      this.addNotice(
        `Resumed session ${inspection.name ?? inspection.sessionId}, ${inspection.entries.length} entries`,
        'dim',
      )
      this.waitingRunId = await notifyResumedApprovalsInTui(
        session,
        () => !this.shuttingDown && this.session?.id === session.id,
        this.addNotice.bind(this),
      )
    } else if (inspection.parentSession && inspection.branch.length) {
      renderSessionBranchHistory(this.log, inspection)
      this.addNotice(
        `Session ${inspection.sessionId}, copied from ${inspection.parentSession}`,
        'dim',
      )
    }
    if (process.env.VELA_DEBUG === '1') {
      const debugSnap = await session.refresh({ previewPrompt: true })
      const lines = (debugSnap.promptSnapshot?.stages ?? []).map(
        ({ name, chars }) =>
          `  ${name}: ${chars === null ? '[OFF]' : `[ON] ${chars} chars`}`,
      )
      this.addNotice(['Prompt PipeLine Debug', ...lines].join('\n'), 'dim')
    }
    this.updatePending()
    this.updateBorder()
    return modelOk
  }

  private async switchSession(id: string, resume: boolean): Promise<void> {
    if (!this.session) return
    if (this.session.isRunning) {
      this.addNotice(BUSY, 'warning')
      return
    }
    const previous = this.session
    if (id === previous.id) return
    await this.openSession(id, resume)
    previous.dispose()
  }

  private pickSession(): Promise<string | undefined> {
    return pickSavedSessionInTui({
      runtime: this.runtime,
      cwd: this.options.cwd,
      addNotice: this.addNotice.bind(this),
      select: this.select.bind(this),
    })
  }

  private resetChat(): void {
    this.log.clear()
    this.pendingBash.clear()
    this.statusLine.stop()
  }

  /** Rebuild the banner, the transcript's first block: a session switch shows the new id and a model change drops the warning. */
  private renderBanner(modelOk: boolean): void {
    if (!this.session) return
    this.banner.clear()
    const lines = [
      `${theme.bold('Vela')} ${theme.fg('dim', headerSessionLabel(this.session.id))}`,
      theme.fg(
        'dim',
        `${keyLabel('interrupt')} interrupt · ${keyLabel('clear')} clear · ${keyLabel('exit')} exit · / commands · /hotkeys for more`,
      ),
    ]
    if (!modelOk)
      lines.push(
        theme.fg(
          'yellow',
          'No model available: pick one with /model provider/id',
        ),
      )
    this.banner.addChild(new Spacer(1))
    this.banner.addChild(new StartupHeader(() => lines, this.tui))
  }

  private movePendingBash(): void {
    for (const child of [...this.pendingBash.children]) this.log.add(child)
    this.pendingBash.clear()
  }

  private runBash(command: string, excludeFromContext: boolean): Promise<void> {
    return runUserBashInTui({
      session: this.session,
      command,
      excludeFromContext,
      log: this.log,
      pendingBash: this.pendingBash,
      bashOutputListeners: this.bashOutputListeners,
      requestRender: () => this.tui.requestRender(),
      addNotice: this.addNotice.bind(this),
    })
  }

  addNotice(text: string, level: LogLevel | 'dim' = 'info', raw = false): void {
    this.log.addNotice(text, level, raw)
  }

  private updatePending(): void {
    this.pending.clear()
    const steering = this.session?.snapshot?.queuedSteering ?? []
    if (!steering.length) return
    this.pending.addChild(new Spacer(1))
    for (const text of steering)
      this.pending.addChild(
        new TruncatedText(theme.fg('dim', `Steering: ${oneLine(text)}`), 1, 0),
      )
    this.pending.addChild(
      new TruncatedText(
        theme.fg('dim', `↳ ${keyLabel('dequeue')} to edit queued messages`),
        1,
        0,
      ),
    )
  }

  private updateBorder(): void {
    this.editor.borderColor = this.editor.getText().trimStart().startsWith('!')
      ? theme.bashBorder
      : theme.thinkingBorder(this.session?.thinkingLevel ?? 'medium')
    this.tui.requestRender()
  }

  private setupKeys(): void {
    const mode = this
    wireInteractiveKeys(
      {
        get runtime() {
          return mode.runtime
        },
        submissionPaused: () => this.connection.offline,
        editor: this.editor,
        log: this.log,
        options: this.options,
        getSession: () => this.session,
        getWaitingRunId: () => this.waitingRunId,
        terminal: this.tui.terminal,
        cleanups: this.cleanups,
        sessionSignal: () => this.sessionDialogAbort.signal,
        treeHost: () => this.treeHost(),
        isShuttingDown: () => this.shuttingDown,
        getClipboardDir: () => this.clipboardDir,
        setClipboardDir: (dir) => {
          this.clipboardDir = dir
        },
        getLastCtrlC: () => this.lastCtrlC,
        setLastCtrlC: (ts) => {
          this.lastCtrlC = ts
        },
        addNotice: this.addNotice.bind(this),
        updateBorder: this.updateBorder.bind(this),
        restoreQueue: this.restoreQueue.bind(this),
        shutdown: () => this.shutdown(),
        setThinking: (level) => setThinking(this.modelHost(), level),
        selectModel: () => selectModel(this.modelHost()),
        cycleModel: (direction) => void cycleModel(this.modelHost(), direction),
        requestRender: () => this.tui.requestRender(),
      },
      (text) => {
        if (text.trim() === '/update') return this.updates.review()
        void this.submit(text).catch((error) => {
          if (!this.shuttingDown) this.addNotice(errorMessage(error), 'error')
        })
      },
    )
  }

  private async restoreQueue(
    options: { abort?: boolean } = {},
  ): Promise<number> {
    if (!this.session) return 0
    const { steering } = await this.runtime.sessions.clearQueue(this.session.id)
    if (steering.length) {
      const text = [...steering, this.editor.getText()]
        .filter((t) => t.trim())
        .join('\n\n')
      this.editor.setText(text)
    }
    await this.session.refresh().catch(() => {})
    this.updatePending()
    if (options.abort) {
      await this.runtime.stop(this.session.id).catch(() => {})
    }
    this.tui.requestRender()
    return steering.length
  }

  async submit(raw: string, images?: ImageContent[]): Promise<void> {
    if (handleConnectionInput(this.connection, this.editor, raw)) return
    await submitInteractiveInput(
      {
        runtime: this.runtime,
        session: this.session,
        sessionAbortSignal: this.sessionDialogAbort.signal,
        isShuttingDown: () => this.shuttingDown,
        cwd: this.options.cwd,
        agentDir: this.options.agentDir,
        newSessionId: this.options.newSessionId,
        shownError: this.shownError,
        dispatch: this.dispatch,
        addNotice: this.addNotice.bind(this),
        busyNotice: this.busyNotice.bind(this),
        describeError: this.describeError.bind(this),
        commandOutput: this.commandOutput.bind(this),
        editorAddHistory: (t) => this.editor.addToHistory(t),
        editorSetText: (t) => this.editor.setText(t),
        requestRender: () => this.tui.requestRender(),
        runBash: this.runBash.bind(this),
        shutdown: () => this.shutdown(),
        copyLastAnswer: this.copyLastAnswer.bind(this),
        pickSession: this.pickSession.bind(this),
        switchSession: this.switchSession.bind(this),
        selectModel: () => selectModel(this.modelHost()),
        selectThinking: () => selectThinking(this.modelHost()),
        updateBorder: this.updateBorder.bind(this),
        updatePending: this.updatePending.bind(this),
        startLoader: (t) => this.statusLine.start(t),
        stopLoader: () => this.statusLine.stop(),
        select: this.select.bind(this),
        authHost: () => this.authHost(),
        treeHost: () => this.treeHost(),
        hotkeys: () => HOTKEYS,
      },
      raw,
      images,
    )
  }

  private busyNotice(): boolean {
    if (!this.session?.isRunning) return false
    this.addNotice(BUSY, 'warning')
    return true
  }

  private treeHost() {
    return {
      session: this.session!,
      options: this.options,
      select: this.select.bind(this),
      input: this.input.bind(this),
      addNotice: this.addNotice.bind(this),
      busyNotice: this.busyNotice.bind(this),
      startLoader: (message: string) => this.statusLine.start(message),
      stopLoader: () => this.statusLine.stop(),
      resetChat: this.resetChat.bind(this),
      renderHistory: renderSessionBranchHistory.bind(null, this.log),
      updateBorder: this.updateBorder.bind(this),
      switchSession: this.switchSession.bind(this),
      editor: this.editor,
      tui: this.tui,
    }
  }

  private copyLastAnswer(): Promise<void> {
    return copyLastAnswerInTui({
      session: this.session,
      options: this.options,
      terminal: this.tui.terminal,
      addNotice: this.addNotice.bind(this),
    })
  }

  private describeError(error: unknown): string {
    return this.options.describeError?.(error) ?? errorMessage(error)
  }

  private commandOutput(): (text: string) => void {
    const lines: string[] = []
    return (text) => {
      if (!lines.length)
        queueMicrotask(() =>
          this.addNotice(lines.splice(0).join('\n'), 'info', true),
        )
      lines.push(text)
    }
  }

  private modelHost() {
    const mode = this
    return {
      runtime: this.runtime,
      get session() {
        return mode.session!
      },
      options: this.options,
      signal: this.sessionDialogAbort.signal,
      addNotice: this.addNotice.bind(this),
      dialog: this.dialog.bind(this),
      renderBanner: this.renderBanner.bind(this),
      updateBorder: this.updateBorder.bind(this),
    }
  }
  private authHost() {
    return {
      runtime: this.runtime,
      options: this.options,
      select: this.select.bind(this),
      input: this.input.bind(this),
      addNotice: this.addNotice.bind(this),
      renderBanner: this.renderBanner.bind(this),
    }
  }

  private dialog<T>(
    build: (done: (value: T) => void) => {
      component: Component
      focus: Component
    },
  ): Promise<T> {
    const run = () =>
      new Promise<T>((resolve) => {
        const { component, focus } = build((value) => {
          this.editorArea.clear()
          this.editorArea.addChild(this.editor)
          this.tui.setFocus(this.editor)
          this.tui.requestRender()
          resolve(value)
        })
        this.editorArea.clear()
        this.editorArea.addChild(component)
        this.tui.setFocus(focus)
        this.tui.requestRender()
      })
    const result = this.dialogs.then(run)
    this.dialogs = result.then(
      () => {},
      () => {},
    )
    return result
  }

  select(
    title: string,
    items: SelectItem[],
    selected?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    return this.dialog((done) =>
      selectDialog(title, items, selected, signal, done),
    )
  }

  input(
    title: string,
    placeholder?: string,
    signal?: AbortSignal,
    ...options: [secret?: boolean, allowEmpty?: boolean]
  ): Promise<string | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    return this.dialog((done) =>
      inputDialog(title, placeholder, signal, done, ...options),
    )
  }

  private registerSignalHandlers(): void {
    registerInteractiveSignalHandlers({
      hasCustomTerminal: Boolean(this.options.terminal),
      onShutdown: () => void this.shutdown({ fromSignal: true }),
      onEmergencyExit: () => this.emergencyExit(),
      onBeforeCrash: () => this.restoreTerminal(),
      cleanups: this.cleanups,
    })
  }

  private restoreTerminal(): void {
    this.programStatus.stop()
    try {
      this.tui.stop()
    } catch {}
    this.restoreLogs?.()
  }

  async shutdown(options: { fromSignal?: boolean } = {}): Promise<void> {
    if (this.shuttingDown) return
    this.shuttingDown = true
    this.connection.stop()
    this.setupAbort.abort()
    this.sessionDialogAbort.abort()
    this.statusLine.stop()
    try {
      if (!options.fromSignal) this.restoreTerminal()
      this.session?.dispose()
      await this.options.onExit(this.runtime)
    } finally {
      if (this.clipboardDir)
        rmSync(this.clipboardDir, { recursive: true, force: true })
      this.clipboardDir = undefined
      if (options.fromSignal) this.restoreTerminal()
      for (const cleanup of this.cleanups.splice(0)) cleanup()
      this.resolveExit()
    }
  }

  private emergencyExit(): never {
    this.shuttingDown = true
    process.exit(129)
  }
}
