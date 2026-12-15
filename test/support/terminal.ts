import { stripTerminalSequences, type Terminal } from '@earendil-works/pi-tui'
import {
  InteractiveMode,
  type InteractiveOptions,
} from '../../packages/vela/src/cli/interactive.ts'
import type { VelaRuntime } from '../../packages/vela/src/runtime-sdk-types.ts'

// Seed the CLI target before TestVela.ready() creates its default Project thread.
export async function seedCliSession(t: {
  runtime: VelaRuntime
  cwd: string
  sessionId: string
}) {
  await t.runtime.sessions.create({
    id: t.sessionId,
    location: { environment: 'local', cwd: t.cwd },
  })
}

/** Fake implementation of pi-tui's Terminal interface: writes nothing and sends keys straight to the TUI. */
class FakeTerminal implements Terminal {
  private onInput?: (data: string) => void
  columns = 100
  rows = 40
  kittyProtocolActive = false

  private onResize?: () => void
  capture?: (data: string) => void
  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput
    this.onResize = onResize
  }
  resize(columns: number, rows: number) {
    this.columns = columns
    this.rows = rows
    this.onResize?.()
  }
  stop(): void {
    this.onInput = undefined
  }
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.capture?.(data)
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}

  type(text: string): void {
    for (const char of text) this.onInput?.(char)
  }
  press(key: string): void {
    this.onInput?.(key)
  }
}

export const KEYS = {
  enter: '\r',
  escape: '\x1b',
  altEnter: '\x1b\r',
  altUp: '\x1b[1;3A',
  up: '\x1b[A',
  down: '\x1b[B',
  shiftTab: '\x1b[Z',
  ctrlB: '\x02',
  ctrlC: '\x03',
  ctrlD: '\x04',
  ctrlL: '\x0c',
  ctrlO: '\x0f',
  ctrlP: '\x10',
  ctrlEnd: '\x1b[8^',
  pageUp: '\x1b[5~',
}

const started: InteractiveMode[] = []

/** Call in afterEach: shuts down every started TUI (stops spinner timers, restores console) */
export async function stopTuis(): Promise<void> {
  await Promise.all(started.splice(0).map((mode) => mode.shutdown()))
}

type TuiTarget = VelaRuntime | { runtime: VelaRuntime; cwd: string }

function isRuntime(target: TuiTarget): target is VelaRuntime {
  return 'events' in target && 'sessions' in target && 'agentDir' in target
}

/**
 * Starts interactive mode in a fake terminal.
 */
export async function startTui(
  target: TuiTarget,
  options: {
    cwd?: string
    sessionId?: string
    resume?: boolean
    pick?: boolean
    newSessionId?: () => string
    copyToClipboard?: (text: string) => Promise<void>
    readClipboardImage?: () => Promise<Uint8Array | undefined>
    readClipboardFilePaths?: () => Promise<string[] | undefined>
    readClipboardText?: () => Promise<string | undefined>
    openBrowser?: (url: string) => void
    enabledModels?: string[]
    configure?: InteractiveOptions['configure']
    hasUsableModel?: () => boolean
    agentDir?: string
  } = {},
) {
  const runtime = isRuntime(target) ? target : target.runtime
  const cwd = options.cwd ?? (isRuntime(target) ? process.cwd() : target.cwd)
  const terminal = new FakeTerminal()
  let exited = false
  let ids = 0
  const mode = new InteractiveMode({
    runtime,
    cwd,
    sessionId: options.sessionId ?? 'tui',
    resume: options.resume ?? false,
    pick: options.pick ?? false,
    newSessionId: options.newSessionId ?? (() => `tui-new-${++ids}`),
    configure: options.configure ?? (() => true),
    copyToClipboard: options.copyToClipboard,
    readClipboardImage: options.readClipboardImage,
    readClipboardFilePaths:
      options.readClipboardFilePaths ??
      (options.readClipboardImage || options.readClipboardText
        ? async () => undefined
        : undefined),
    readClipboardText: options.readClipboardText,
    openBrowser: options.openBrowser ?? (() => {}),
    enabledModels: options.enabledModels,
    hasUsableModel: options.hasUsableModel,
    agentDir: options.agentDir,
    onExit: async () => {
      exited = true
    },
    terminal,
  })
  started.push(mode)
  const ready = mode.start()
  const app = mode as unknown as {
    transcript: { render(width: number): string[] }
    editorArea: { render(width: number): string[] }
    footer: { render(width: number): string[] }
  }
  const lines = () =>
    [
      ...app.transcript.render(terminal.columns),
      ...app.editorArea.render(terminal.columns),
      ...app.footer.render(terminal.columns),
      ...(mode.tui.hasOverlay() ? mode.tui.getScreenLines() : []),
    ].map((line) => stripTerminalSequences(line).trimEnd())
  const screen = () => lines().join('\n')
  /**
   * The rows of the last rendered frame: what the viewport actually shows. `screen()` renders every
   * component regardless of the viewport, so it cannot tell whether a line has scrolled out of view.
   */
  const viewport = () =>
    mode.tui
      .getScreenLines()
      .map((line) => stripTerminalSequences(line).trimEnd())
  const until = async (
    condition: string | (() => boolean),
    timeoutMs = 2000,
  ) => {
    const check =
      typeof condition === 'string'
        ? () => screen().includes(condition)
        : condition
    const deadline = Date.now() + timeoutMs
    while (!check()) {
      if (Date.now() > deadline)
        throw new Error(
          `Timed out waiting for: ${typeof condition === 'string' ? condition : 'condition'}\n${screen()}`,
        )
      await Bun.sleep(1)
    }
  }
  /** Wait for a rendered frame (not a component render) to reach `condition`. */
  const viewportUntil = async (
    condition: string | ((rows: string[]) => boolean),
    timeoutMs = 2000,
  ) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const rows = viewport()
      const check =
        typeof condition === 'string'
          ? rows.join('\n').includes(condition)
          : condition(rows)
      if (check) return
      if (Date.now() > deadline)
        throw new Error(
          `Timed out waiting for the viewport: ${typeof condition === 'string' ? condition : 'condition'}\n${rows.join('\n')}`,
        )
      mode.tui.requestRender()
      await Bun.sleep(2)
    }
  }
  return {
    mode,
    terminal,
    started: ready,
    screen,
    viewport,
    viewportUntil,
    until,
    exited: () => exited,
    submit: (text: string) => {
      terminal.type(text)
      terminal.press(KEYS.enter)
    },
  }
}
