import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { copyFileSync } from 'node:fs'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import {
  boundIntelligentUiId,
  buildFixInChatPrompt,
  resolveIntelligentUiInstanceId,
  resolveIntelligentUiScope,
} from '../src/renderer/intelligent-ui/intelligent-ui-lifecycle.ts'
import type { VelaUiErrorCode } from '../src/shared/intelligent-ui/types.ts'

const INTERNAL_JARGON_DENYLIST = [
  'quickjs',
  'sucrase',
  'sandbox trace',
  'autoclosed',
  'wasm',
  'worker_threads',
  'vnode',
  'hookstates',
  'emscripten',
  'javascriptcore',
] as const

interface E2eState {
  mode?:
    | 'markdown'
    | 'herdr-5'
    | 'herdr-handoff'
    | 'preview-isolation'
    | 'project-provider'
    | 'showcase'
  markdown?: string
  historicalMarkdown?: string
  handoffStage?: 'preview' | 'committed'
  ptySoftWrap?: boolean
  live?: boolean
  allowLiveMotion?: boolean
  sessionId?: string
  messageId?: string
  blockKey?: string
  runId?: string
  disabled?: boolean
  theme?: 'light' | 'dark'
  herdrEngine?: 'claude' | 'codex' | 'pi' | 'agy' | 'vela'
  herdrIsLive?: boolean
  herdrIsGuiChat?: boolean
  herdrBusy?: boolean
  projectChannel?: 'local' | 'lark'
  projectArchived?: boolean
  projectDisabled?: boolean
  resetLogs?: boolean
}

declare global {
  interface Window {
    __iuiE2eRender?: (state: E2eState) => void
    __iuiE2eUnmount?: () => void
    __iuiE2eSent?: string[]
    __iuiE2eHerdrSent?: Array<{ engine: string; text: string }>
    __iuiE2eSubmitCalls?: Array<{ channel: string; text: string }>
    __iuiE2eErrors?: string[]
    __iuiE2eSavedSlider?: HTMLInputElement | null
    __iuiHost?: {
      setDisabled: (disabled: boolean) => Promise<void>
      getCopied: () => Promise<string[]>
      clearCopied: () => Promise<void>
      getDisposeCalls: () => Promise<string[]>
      clearDisposeCalls: () => Promise<void>
    }
  }
}

describe('Intelligent UI lifecycle & identity helpers', () => {
  test('bounds long IDs below 200 chars deterministically and preserves live-to-committed handoff', () => {
    const shortId = boundIntelligentUiId('iui:s1:m:m1:["",0]:0')
    expect(shortId).toBe('iui:s1:m:m1:["",0]:0')

    const longA = boundIntelligentUiId(`iui:${'a'.repeat(240)}:0`)
    const longB = boundIntelligentUiId(`iui:${'a'.repeat(240)}:1`)
    expect(longA.length).toBeLessThanOrEqual(160)
    expect(longB.length).toBeLessThanOrEqual(160)
    expect(longA).not.toBe(longB)
    expect(boundIntelligentUiId(`iui:${'a'.repeat(240)}:0`)).toBe(longA)

    expect(resolveIntelligentUiScope('herdr:local/claude', undefined)).toBe(
      'herdr:local/claude',
    )
    expect(
      resolveIntelligentUiScope(undefined, {
        sessionId: 'sess-1',
        live: false,
        blockKey: '["",0]',
      }),
    ).toBe('session:sess-1')

    const liveId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'handoff-s1',
        runId: 'run-42',
        live: true,
        blockKey: '["",0]',
      },
      12,
      'session:handoff-s1',
      ':r1:',
    )
    const committedId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'handoff-s1',
        runId: 'run-42',
        messageId: 'msg-99',
        live: false,
        blockKey: '["",0]',
      },
      12,
      'session:handoff-s1',
      ':r2:',
    )
    expect(committedId).toBe(liveId)
    // StrictMode replay on the committed message keeps the same adopted instanceId.
    const replayedId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'handoff-s1',
        runId: 'run-42',
        messageId: 'msg-99',
        live: false,
        blockKey: '["",0]',
      },
      12,
      'session:handoff-s1',
      ':r3:',
    )
    expect(replayedId).toBe(liveId)
  })

  test('Fix in chat prompts stay actionable and jargon-free across all error codes', () => {
    const codes: VelaUiErrorCode[] = [
      'compile_error',
      'security_error',
      'timeout',
      'memory_limit',
      'node_limit',
      'depth_limit',
      'runtime_error',
      'worker_crashed',
    ]
    for (const code of codes) {
      const prompt = buildFixInChatPrompt({ code, message: 'QuickJS-NG WASM' })
      expect(prompt).toContain('vela-ui')
      const lower = prompt.toLowerCase()
      for (const word of INTERNAL_JARGON_DENYLIST) {
        expect(lower).not.toContain(word)
      }
    }
  })
})

describe('Intelligent UI real Electron 45 end-to-end chat wiring', () => {
  let scratch = ''
  let app: ElectronApplication | undefined
  let page: Page | undefined
  const pageErrors: string[] = []

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'vela-iui-e2e-'))
    const desktopRoot = resolve(import.meta.dir, '..')
    const req = createRequire(import.meta.url)
    const quickjsWasm = req.resolve(
      '@jitl/quickjs-ng-wasmfile-release-sync/wasm',
    )
    copyFileSync(quickjsWasm, join(scratch, 'quickjs-ng.wasm'))

    await symlink(
      join(desktopRoot, 'node_modules'),
      join(scratch, 'node_modules'),
    )

    // 1. Build real QuickJS-NG sandbox worker bundle beside quickjs-ng.wasm.
    await $`bun build ./src/main/intelligent-ui/sandbox-worker.ts --target=node --format=esm --outfile=${join(scratch, 'intelligent-ui-worker.mjs')}`
      .cwd(desktopRoot)
      .quiet()

    // 2. Build real Electron main process using setupIntelligentUiIpc + real BrowserWindow.
    const mainEntryTs = join(scratch, 'main-entry.ts')
    await Bun.write(
      mainEntryTs,
      `
import { app, BrowserWindow, ipcMain } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setupIntelligentUiIpc, type IntelligentUiIpcController } from ${JSON.stringify(join(desktopRoot, 'src/main/intelligent-ui/ipc.ts'))}
import { REQUEST } from ${JSON.stringify(join(desktopRoot, 'src/shared/bridge.ts'))}

const mainDir = dirname(fileURLToPath(import.meta.url))
let controller: IntelligentUiIpcController | undefined
const copiedTexts: string[] = []
const disposedIds: string[] = []

function attachController(disabled: boolean): void {
  controller = setupIntelligentUiIpc({ mainDir, disabled })
  const origDispose = controller.pool.disposeInstance.bind(controller.pool)
  controller.pool.disposeInstance = async (instanceId: string) => {
    disposedIds.push(instanceId)
    return origDispose(instanceId)
  }
}

ipcMain.handle(REQUEST, (_event, request: { method?: string; text?: string }) => {
  if (request?.method === 'copyMessageCode') {
    copiedTexts.push(String(request.text ?? ''))
    return undefined
  }
  if (request?.method === 'submit') {
    return { accepted: true }
  }
  return undefined
})

ipcMain.handle('test:iui-set-disabled', async (_event, disabled: boolean) => {
  if (controller) {
    await controller.dispose()
    controller = undefined
  }
  attachController(Boolean(disabled))
})

ipcMain.handle('test:iui-get-copied', () => [...copiedTexts])
ipcMain.handle('test:iui-clear-copied', () => {
  copiedTexts.length = 0
})
ipcMain.handle('test:iui-get-disposed', () => [...disposedIds])
ipcMain.handle('test:iui-clear-disposed', () => {
  disposedIds.length = 0
})

app.on('before-quit', async () => {
  if (controller) {
    const active = controller
    controller = undefined
    await active.dispose()
  }
})

app.whenReady().then(() => {
  attachController(false)
  const win = new BrowserWindow({
    show: process.platform === 'linux',
    width: 1280,
    height: 800,
    useContentSize: true,
    webPreferences: {
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: join(mainDir, 'preload.cjs'),
    },
  })
  return win.loadURL('about:blank')
})
`,
    )
    await $`bun build ${mainEntryTs} --target=node --format=esm --external electron --outfile=${join(scratch, 'electron-main.mjs')}`
      .cwd(desktopRoot)
      .quiet()

    // 3. Build real preload using createIntelligentUiBridge + contextBridge.
    const preloadEntryTs = join(scratch, 'preload-entry.ts')
    await Bun.write(
      preloadEntryTs,
      `
import { contextBridge, ipcRenderer } from 'electron'
import { createIntelligentUiBridge } from ${JSON.stringify(join(desktopRoot, 'src/preload/intelligent-ui.ts'))}
import { REQUEST } from ${JSON.stringify(join(desktopRoot, 'src/shared/bridge.ts'))}

const submitCalls: Array<{ channel: string; text: string }> = []

contextBridge.exposeInMainWorld('vela', {
  intelligentUi: createIntelligentUiBridge(),
  copyMessageCode: (text: string) =>
    ipcRenderer.invoke(REQUEST, { method: 'copyMessageCode', text }),
  openMessageLink: async () => {},
  submit: async (channel: string, message: { text?: string }) => {
    submitCalls.push({ channel, text: String(message?.text ?? '') })
    return { accepted: true, messageId: 'sent-1' }
  },
  __drainSubmitCalls: () => submitCalls.splice(0),
})

contextBridge.exposeInMainWorld('__iuiHost', {
  setDisabled: (disabled: boolean) =>
    ipcRenderer.invoke('test:iui-set-disabled', disabled),
  getCopied: () => ipcRenderer.invoke('test:iui-get-copied'),
  clearCopied: () => ipcRenderer.invoke('test:iui-clear-copied'),
  getDisposeCalls: () => ipcRenderer.invoke('test:iui-get-disposed'),
  clearDisposeCalls: () => ipcRenderer.invoke('test:iui-clear-disposed'),
})
`,
    )
    await $`bun build ${preloadEntryTs} --target=node --format=cjs --external electron --outfile=${join(scratch, 'preload.cjs')}`
      .cwd(desktopRoot)
      .quiet()

    // 4. Build real renderer harness with Tailwind v4 + base.css + ReplyText + CodeBlock + IntelligentUiContext.
    const entryTsx = join(scratch, 'harness.tsx')
    await Bun.write(
      entryTsx,
      `
import ${JSON.stringify(join(desktopRoot, 'src/styles/base.css'))}
import { useMemo, useRef } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { SessionArtifactsContext } from ${JSON.stringify(join(desktopRoot, 'src/renderer/artifacts/artifact-context.tsx'))}
import { discoverSessionArtifacts, matchInlineCodeArtifact } from ${JSON.stringify(join(desktopRoot, 'src/renderer/artifacts/artifact-discovery.ts'))}
import { LiveMotionContext } from ${JSON.stringify(join(desktopRoot, 'src/renderer/components/live-motion-context.ts'))}
import { ReplyText } from ${JSON.stringify(join(desktopRoot, 'src/renderer/components/streaming-markdown.tsx'))}
import {
  IntelligentUiContext,
  ProjectIntelligentUiProvider,
  useHerdrIntelligentUi,
} from ${JSON.stringify(join(desktopRoot, 'src/renderer/intelligent-ui/index.ts'))}
import { previewThemeAppearance } from ${JSON.stringify(join(desktopRoot, 'src/renderer/theme.ts'))}
import type { Message, Project, Session } from ${JSON.stringify(join(desktopRoot, 'src/shared/bridge.ts'))}

const root = createRoot(document.getElementById('root')!)
const seen = new Set<string>()
window.__iuiE2eSent = []
window.__iuiE2eHerdrSent = []
window.__iuiE2eSubmitCalls = []
window.__iuiE2eErrors = []

function HerdrFiveEngineHarness({
  engine,
  isLive,
  isGuiChat,
  busy,
  markdown,
}: {
  engine: 'claude' | 'codex' | 'pi' | 'agy' | 'vela'
  isLive: boolean
  isGuiChat: boolean
  busy: boolean
  markdown: string
}) {
  const address = \`local/\${engine}-1\`
  const activeAddressRef = useRef(address)
  activeAddressRef.current = address
  const iui = useHerdrIntelligentUi({
    address,
    isLive,
    isGuiChat,
    busy,
    activeAddressRef,
    onSend: async (text) => {
      window.__iuiE2eHerdrSent!.push({ engine, text })
      return true
    },
  })
  return (
    <IntelligentUiContext.Provider value={iui}>
      <ReplyText
        text={markdown}
        live={false}
        sessionId={address}
        messageId={\`msg-\${engine}\`}
        blockKey="herdr-0"
      />
    </IntelligentUiContext.Provider>
  )
}

function ProjectProviderHarness({
  channel,
  archived,
  disabled,
  markdown,
}: {
  channel: 'local' | 'lark'
  archived: boolean
  disabled: boolean
  markdown: string
}) {
  const session: Session = useMemo(
    () => ({
      sessionId: \`proj-sess-\${channel}-\${archived ? 'arch' : 'live'}\`,
      channel,
      projectId: 'proj-1',
      task: 'Intelligent UI rollout',
      state: 'idle',
      archived,
      updatedAt: '2026-12-21T16:00:00.000Z',
    }),
    [channel, archived],
  )
  const project: Project = useMemo(
    () =>
      channel === 'lark'
        ? {
            id: 'proj-1',
            channel: 'lark',
            name: 'Vela Team',
            sessionId: session.sessionId,
          }
        : {
            id: 'proj-1',
            channel: 'local',
            name: 'Vela',
            cwd: '/workspace/vela',
            sessionId: session.sessionId,
          },
    [channel, session.sessionId],
  )
  return (
    <ProjectIntelligentUiProvider
      session={session}
      project={project}
      disabled={disabled}
      onError={(msg) => window.__iuiE2eErrors!.push(msg)}
    >
      <ReplyText
        text={markdown}
        live={false}
        sessionId={session.sessionId}
        messageId="proj-msg-1"
        blockKey="proj-0"
      />
    </ProjectIntelligentUiProvider>
  )
}

function MarkdownHarness({ state }: { state: any }) {
  const markdown = state.markdown ?? ''
  const sessionId = state.sessionId ?? 'sess-e2e'
  const messageId = state.messageId
  const blockKey = state.blockKey ?? '["",0]'
  const live = Boolean(state.live)

  const artifacts = useMemo(() => {
    const fakeMessages: Message[] = [
      {
        id: messageId ?? 'msg-coexist',
        sessionId,
        role: 'assistant',
        text: markdown,
        createdAt: '2026-12-21T16:00:00.000Z',
      },
    ]
    return discoverSessionArtifacts(fakeMessages, { sessionId })
  }, [markdown, messageId, sessionId])

  const artifactsCtx = useMemo(
    () => ({
      scope: \`session:\${sessionId}\`,
      artifacts,
      activeArtifactId: null,
      panelOpen: false,
      findInlineArtifact: (opts: { messageId?: string; language: string; source: string }) =>
        matchInlineCodeArtifact(artifacts, opts),
      workspaceArtifactsForMessage: () => [],
      openArtifact: () => {},
      selectArtifact: () => {},
      closeArtifacts: () => {},
      sendFeedbackToChat: () => 'sent' as const,
    }),
    [sessionId, artifacts],
  )

  const iuiCtx = useMemo(
    () => ({
      scope: \`session:\${sessionId}\`,
      disabled: Boolean(state.disabled),
      sendToAgent: state.disabled
        ? undefined
        : (text: string) => {
            window.__iuiE2eSent!.push(text)
          },
    }),
    [sessionId, state.disabled],
  )

  const showChrome = state.mode === 'showcase'

  return (
    <div
      style={{
        height: '100vh',
        overflowY: 'auto',
        display: 'flex',
        background: 'var(--vela-white)',
        color: 'var(--vela-ink)',
      }}
    >
      {showChrome ? (
        <aside
          style={{
            width: 228,
            flexShrink: 0,
            padding: '8px 0 8px 8px',
            display: 'flex',
          }}
        >
          <div
            style={{
              flex: 1,
              background: 'var(--vela-sidebar)',
              border: '1px solid var(--vela-sidebar-edge)',
              borderRadius: 'var(--vela-radius-sidebar)',
              padding: '14px 10px',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 8px 10px' }}>
              <span
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: '50%',
                  background: 'var(--vela-button)',
                  color: 'var(--vela-on-button)',
                  display: 'grid',
                  placeItems: 'center',
                  fontSize: 10,
                  fontWeight: 800,
                }}
              >
                V
              </span>
              <span style={{ fontWeight: 700, fontSize: 14, letterSpacing: '0.1em' }}>VELA</span>
            </div>
            <div style={{ fontSize: 10, fontWeight: 600, letterSpacing: '0.12em', color: 'var(--vela-subtle)', padding: '6px 8px 2px', textTransform: 'uppercase' }}>
              Active Chats
            </div>
            {[
              { name: 'Release Capacity Plan', engine: 'Vela', active: true },
              { name: 'Herdr · Claude Code', engine: 'claude', active: false },
              { name: 'Herdr · Codex', engine: 'codex', active: false },
              { name: 'Herdr · Antigravity', engine: 'agy', active: false },
            ].map((item) => (
              <div
                key={item.name}
                style={{
                  padding: '7px 9px',
                  borderRadius: 8,
                  background: item.active ? 'var(--vela-nav-selected)' : 'transparent',
                  color: item.active ? 'var(--vela-on-nav-selected)' : 'var(--vela-muted)',
                  fontSize: 12.5,
                  fontWeight: item.active ? 600 : 500,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <span>{item.name}</span>
                <span style={{ fontSize: 10, opacity: 0.7 }}>{item.engine}</span>
              </div>
            ))}
          </div>
        </aside>
      ) : null}

      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', height: '100vh' }}>
        {showChrome ? (
          <header
            style={{
              height: 52,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 24px',
              borderBottom: '0.5px solid var(--vela-hairline)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--vela-ink)' }}>
                Release Capacity Plan
              </span>
              <span style={{ fontFamily: 'var(--vela-family-mono)', fontSize: 11, color: 'var(--vela-subtle)' }}>
                ~/codes/vela · main
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--vela-subtle)' }}>Chat</div>
          </header>
        ) : null}

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: showChrome ? '20px 28px 24px' : '20px' }}>
          <div style={{ maxWidth: 760, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
            {showChrome ? (
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <div
                  style={{
                    maxWidth: '75%',
                    padding: '8px 14px',
                    borderRadius: 'var(--vela-radius-bubble)',
                    background: 'var(--vela-bubble)',
                    color: 'var(--vela-ink)',
                    fontSize: 'var(--vela-chat-text-size)',
                    lineHeight: 1.55,
                  }}
                >
                  Model our v0.15 rollout capacity and let me lock the replica count and approval option right here.
                </div>
              </div>
            ) : null}

            <article style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
              {showChrome ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--vela-teal)' }}>Vela</span>
                  <span style={{ fontSize: 11, color: 'var(--vela-subtle)' }}>16:52</span>
                </div>
              ) : null}

              <IntelligentUiContext.Provider value={iuiCtx}>
                <SessionArtifactsContext.Provider value={artifactsCtx}>
                  <ReplyText
                    text={markdown}
                    live={live}
                    inLiveTurn={live}
                    sessionId={sessionId}
                    runId={state.runId}
                    messageId={messageId}
                    blockKey={blockKey}
                  />
                </SessionArtifactsContext.Provider>
              </IntelligentUiContext.Provider>
            </article>
          </div>
        </div>

        {showChrome ? (
          <div style={{ padding: '10px 28px 16px', flexShrink: 0 }}>
            <div
              style={{
                maxWidth: 760,
                margin: '0 auto',
                borderRadius: 14,
                border: '1px solid var(--vela-paper-edge)',
                background: 'var(--vela-paper)',
                padding: '10px 14px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                color: 'var(--vela-subtle)',
                fontSize: 13,
              }}
            >
              <span>Message Vela…</span>
              <span
                style={{
                  fontSize: 11,
                  fontFamily: 'var(--vela-family-mono)',
                  padding: '2px 8px',
                  borderRadius: 6,
                  background: 'var(--vela-fill-quiet)',
                  color: 'var(--vela-muted)',
                }}
              >
                Mono · {state.theme === 'dark' ? 'Dark' : 'Light'}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function HerdrHandoffHarness({
  stage,
  markdown,
  historicalMarkdown,
  ptySoftWrap = false,
  committedMessageId = 'committed-msg-2',
  runId = 'herdr:local/claude-handoff:turn:2',
}: {
  stage: 'preview' | 'committed'
  markdown: string
  historicalMarkdown: string
  ptySoftWrap?: boolean
  committedMessageId?: string
  runId?: string
}) {
  const address = 'local/claude-handoff'
  const boundSessionUuid = '11111111-2222-3333-4444-555555555555'
  const activeAddressRef = useRef(address)
  activeAddressRef.current = address
  const iui = useHerdrIntelligentUi({
    address,
    isLive: true,
    isGuiChat: true,
    busy: false,
    activeAddressRef,
    onSend: async (text) => {
      window.__iuiE2eHerdrSent!.push({ engine: 'claude', text })
      return true
    },
  })
  return (
    <IntelligentUiContext.Provider value={iui}>
      <div data-herdr-history="true">
        <ReplyText
          text={historicalMarkdown}
          live={false}
          sessionId={boundSessionUuid}
          messageId="hist-msg-1"
          blockKey='["",0]'
        />
      </div>
      {stage === 'preview' ? (
        <div data-herdr-live-preview="true">
          <ReplyText
            text={markdown}
            live
            inLiveTurn
            ptySoftWrap={ptySoftWrap}
            sessionId={address}
            runId={runId}
            blockKey="herdr-live-preview"
          />
        </div>
      ) : (
        <div data-herdr-committed="true">
          <ReplyText
            text={markdown}
            live={false}
            inLiveTurn={false}
            sessionId={boundSessionUuid}
            messageId={committedMessageId}
            blockKey='["",0]'
          />
        </div>
      )}
    </IntelligentUiContext.Provider>
  )
}

function PreviewDrawerIsolationHarness({ markdown }: { markdown: string }) {
  const liveCtx = useMemo(
    () => ({
      scope: 'herdr:local/claude-preview',
      disabled: false,
      sendToAgent: (text: string) => {
        window.__iuiE2eSent!.push(text)
      },
    }),
    [],
  )
  return (
    <IntelligentUiContext.Provider value={liveCtx}>
      <div data-preview-drawer="true">
        <IntelligentUiContext.Provider value={undefined}>
          <ReplyText text={markdown} live={false} />
        </IntelligentUiContext.Provider>
      </div>
    </IntelligentUiContext.Provider>
  )
}

window.__iuiE2eRender = (state) => {
  if (state.resetLogs) {
    window.__iuiE2eSent = []
    window.__iuiE2eHerdrSent = []
    window.__iuiE2eErrors = []
    seen.clear()
  }
  previewThemeAppearance({
    theme: state.theme ?? 'light',
    themePreset: 'mono',
  })

  const allowLiveMotion = Boolean(state.allowLiveMotion)
  const motionScope = {
    allowLiveMotion,
    claimToolEnter: (id: string) => {
      if (!allowLiveMotion) {
        seen.add(id)
        return false
      }
      if (seen.has(id)) return false
      seen.add(id)
      return true
    },
  }

  flushSync(() => {
    if (state.mode === 'herdr-5') {
      root.render(
        <LiveMotionContext.Provider value={motionScope}>
          <div style={{ height: '100vh', overflowY: 'auto', padding: 20 }}>
            <HerdrFiveEngineHarness
              engine={state.herdrEngine ?? 'claude'}
              isLive={state.herdrIsLive ?? true}
              isGuiChat={state.herdrIsGuiChat ?? true}
              busy={state.herdrBusy ?? false}
              markdown={state.markdown ?? ''}
            />
          </div>
        </LiveMotionContext.Provider>,
      )
      return
    }
    if (state.mode === 'herdr-handoff') {
      root.render(
        <LiveMotionContext.Provider value={motionScope}>
          <div style={{ height: '100vh', overflowY: 'auto', padding: 20 }}>
            <HerdrHandoffHarness
              stage={state.handoffStage ?? 'preview'}
              markdown={state.markdown ?? ''}
              historicalMarkdown={state.historicalMarkdown ?? ''}
              ptySoftWrap={Boolean(state.ptySoftWrap)}
              committedMessageId={state.messageId}
              runId={state.runId}
            />
          </div>
        </LiveMotionContext.Provider>,
      )
      return
    }
    if (state.mode === 'preview-isolation') {
      root.render(
        <LiveMotionContext.Provider value={motionScope}>
          <div style={{ height: '100vh', overflowY: 'auto', padding: 20 }}>
            <PreviewDrawerIsolationHarness markdown={state.markdown ?? ''} />
          </div>
        </LiveMotionContext.Provider>,
      )
      return
    }
    if (state.mode === 'project-provider') {
      root.render(
        <LiveMotionContext.Provider value={motionScope}>
          <div style={{ height: '100vh', overflowY: 'auto', padding: 20 }}>
            <ProjectProviderHarness
              channel={state.projectChannel ?? 'local'}
              archived={state.projectArchived ?? false}
              disabled={state.projectDisabled ?? false}
              markdown={state.markdown ?? ''}
            />
          </div>
        </LiveMotionContext.Provider>,
      )
      return
    }
    root.render(
      <LiveMotionContext.Provider value={motionScope}>
        <MarkdownHarness state={state} />
      </LiveMotionContext.Provider>,
    )
  })
}

window.__iuiE2eUnmount = () => {
  flushSync(() => {
    root.render(<div data-empty="true" />)
  })
}
`,
    )

    await $`bunx --no-install vite build --config vite.test-renderer.config.mjs --outDir ${scratch} --mode development --logLevel error`
      .cwd(desktopRoot)
      .env({
        ...process.env,
        VELA_TEST_ENTRY: entryTsx,
        VELA_TEST_NAME: 'harness',
      })
      .quiet()

    await Bun.write(
      join(scratch, 'index.html'),
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"></head><body><div id="root"></div><script defer src="./harness.js"></script></body></html>`,
    )

    app = await _electron.launch({
      executablePath: req('electron'),
      env: {
        HOME: scratch,
        TMPDIR: scratch,
        VELA_OFFLINE: '1',
        PATH: process.env.PATH,
      },
      args: [
        ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
        '--force-device-scale-factor=2',
        `--user-data-dir=${join(scratch, 'profile')}`,
        join(scratch, 'electron-main.mjs'),
      ],
    })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1280, height: 800 })
    page.setDefaultTimeout(process.env.CI ? 15_000 : 10_000)
    page.on('pageerror', (err) => pageErrors.push(err.stack ?? err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        pageErrors.push(`console.error: ${msg.text()}`)
      }
    })
    await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
    await page.waitForFunction(
      () => typeof window.__iuiE2eRender === 'function',
    )
  }, 60_000)

  afterAll(async () => {
    try {
      await app?.close()
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true })
    }
  }, 15_000)

  test('1. progressive streaming reveal preserves mid-stream slider drag with 0 snap-back and 0 DOM remount', async () => {
    if (!page) throw new Error('Electron page not ready')

    const chunk1 = [
      'Adjust pods to size the release cluster:',
      '',
      '```vela-ui',
      'const [pods, setPods] = useState(4)',
      'return (',
      '  <Stack gap="md">',
      '    <Metric label="Active Pods" value={pods + " pods"} />',
      '    <Slider label="Parallel Workers" value={pods} min={1} max={12} unit=" pods" onChange={setPods} />',
    ].join('\n')

    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: true,
        allowLiveMotion: true,
        sessionId: 'stream-sess',
        messageId: 'stream-msg-1',
        blockKey: '["",0]',
        resetLogs: true,
      })
    }, chunk1)

    const slider = page.locator('[data-vela-ui="Slider"] input[type="range"]')
    await slider.waitFor()
    expect(await slider.inputValue()).toBe('4')

    // Capture exact DOM identity BEFORE mid-stream drag and remaining chunks.
    await page.evaluate(() => {
      window.__iuiE2eSavedSlider = document.querySelector(
        '[data-vela-ui="Slider"] input[type="range"]',
      )
    })

    // User drags slider mid-stream from 4 -> 9.
    await slider.fill('9')
    await page.waitForFunction(() =>
      document.body.textContent?.includes('9 pods'),
    )

    // Chunk 2 arrives with half-typed JSX attribute -> Last-Known-Good Latch holds value=9.
    const chunk2Partial = `${chunk1}\n    <Card title="Headroom"><Metric label="Peak" va`
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: true,
        allowLiveMotion: true,
        sessionId: 'stream-sess',
        messageId: 'stream-msg-1',
        blockKey: '["",0]',
      })
    }, chunk2Partial)
    await Bun.sleep(100)
    expect(await slider.inputValue()).toBe('9')
    expect(await page.locator('[data-vela-ui-error="true"]').count()).toBe(0)

    // Chunk 3 completes the fence with a live Chart and trailing prose after a blank line.
    const chunk3Complete = [
      'Adjust pods to size the release cluster:',
      '',
      '```vela-ui',
      'const [pods, setPods] = useState(4)',
      'return (',
      '  <Stack gap="md">',
      '    <Metric label="Active Pods" value={pods + " pods"} />',
      '    <Slider label="Parallel Workers" value={pods} min={1} max={12} unit=" pods" onChange={setPods} />',
      '    <Card title="Throughput Forecast">',
      '      <Chart type="bar" xKey="slot" series={[{ key: "rps", label: "RPS", color: "chart1" }]} data={[{ slot: "Now", rps: pods * 180 }, { slot: "+15m", rps: pods * 240 }]} />',
      '    </Card>',
      '  </Stack>',
      ')',
      '```',
      '',
      'Streaming settled cleanly with your selected worker count.',
    ].join('\n')

    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: true,
        allowLiveMotion: true,
        sessionId: 'stream-sess',
        messageId: 'stream-msg-1',
        blockKey: '["",0]',
      })
    }, chunk3Complete)

    await page.locator('[data-vela-ui="Chart"]').waitFor()
    const midStreamCheck = await page.evaluate(() => {
      const currentSlider = document.querySelector<HTMLInputElement>(
        '[data-vela-ui="Slider"] input[type="range"]',
      )
      return {
        sameDomNode: currentSlider === window.__iuiE2eSavedSlider,
        value: currentSlider?.value,
        hasPodsText: document.body.textContent?.includes('9 pods') ?? false,
      }
    })
    expect(midStreamCheck).toEqual({
      sameDomNode: true,
      value: '9',
      hasPodsText: true,
    })

    // Stream settles (`live: true -> false`): slider MUST keep DOM identity and value=9.
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        allowLiveMotion: true,
        sessionId: 'stream-sess',
        messageId: 'stream-msg-1',
        blockKey: '["",0]',
      })
    }, chunk3Complete)
    await Bun.sleep(100)

    const settledCheck = await page.evaluate(() => {
      const currentSlider = document.querySelector<HTMLInputElement>(
        '[data-vela-ui="Slider"] input[type="range"]',
      )
      return {
        sameDomNode: currentSlider === window.__iuiE2eSavedSlider,
        value: currentSlider?.value,
        hasPodsText: document.body.textContent?.includes('9 pods') ?? false,
      }
    })
    expect(settledCheck).toEqual({
      sameDomNode: true,
      value: '9',
      hasPodsText: true,
    })
  })

  test('2. Choice + Button fires direct sendToAgent and copyText with quiet micro feedback, and gates read-only', async () => {
    if (!page) throw new Error('Electron page not ready')

    const decisionMd = [
      'Pick the rollout option to apply:',
      '',
      '```vela-ui',
      'const [pick, setPick] = useState("1A")',
      'return (',
      '  <Stack gap="sm">',
      '    <Choice title="Rollout Strategy" value={pick} onChange={setPick} options={[',
      '      { id: "1A", label: "1A · Direct Canary", badge: "Recommended" },',
      '      { id: "1B", label: "1B · Shadow Replay", description: "Mirror traffic first" },',
      '    ]} />',
      '    <Row gap="sm">',
      '      <Button variant="primary" label="Approve selection" onClick={() => sendToAgent("Approve " + pick + " for rollout")} />',
      '      <Button variant="secondary" label="Copy summary" onClick={() => copyText("Selected " + pick)} />',
      '    </Row>',
      '  </Stack>',
      ')',
      '```',
    ].join('\n')

    await page.evaluate(async (markdown) => {
      await window.__iuiHost?.clearCopied()
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        sessionId: 'decision-sess',
        messageId: 'decision-msg-1',
        blockKey: '["",0]',
        disabled: false,
        resetLogs: true,
      })
    }, decisionMd)

    await page.locator('[data-vela-ui="Choice"]').waitFor()
    await page
      .locator('[data-vela-ui="Choice"]')
      .getByText('1B · Shadow Replay')
      .click()
    await page
      .locator('[data-vela-ui="Button"]')
      .getByText('Approve selection')
      .click()

    await page.waitForFunction(() => (window.__iuiE2eSent?.length ?? 0) === 1)
    expect(await page.evaluate(() => window.__iuiE2eSent)).toEqual([
      'Approve 1B for rollout',
    ])
    expect(
      await page.locator('[data-vela-ui-feedback="true"]').textContent(),
    ).toBe('Sent')

    await page
      .locator('[data-vela-ui="Button"]')
      .getByText('Copy summary')
      .click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-vela-ui-feedback="true"]')
          ?.textContent === 'Copied',
    )
    expect(await page.evaluate(() => window.__iuiHost?.getCopied())).toEqual([
      'Selected 1B',
    ])

    // Read-only / finished surface (`disabled: true`): blocks sendToAgent cleanly.
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        sessionId: 'decision-sess',
        messageId: 'decision-msg-1',
        blockKey: '["",0]',
        disabled: true,
      })
    }, decisionMd)
    await page
      .locator('[data-vela-ui="Button"]')
      .getByText('Approve selection')
      .click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-vela-ui-feedback="true"]')
          ?.textContent === 'Read-only',
    )
    expect(await page.evaluate(() => window.__iuiE2eSent)).toEqual([
      'Approve 1B for rollout',
    ])
  })

  test('3. while(true){} runaway loop interrupts cleanly into jargon-free fallback with View code & Fix in chat', async () => {
    if (!page) throw new Error('Electron page not ready')

    const runawayMd = [
      'Running diagnostics:',
      '',
      '```vela-ui',
      'while (true) {}',
      'return <Text>unreachable</Text>',
      '```',
    ].join('\n')

    const started = performance.now()
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        sessionId: 'loop-sess',
        messageId: 'loop-msg-1',
        blockKey: '["",0]',
        disabled: false,
        resetLogs: true,
      })
    }, runawayMd)

    const errorCard = page.locator('[data-vela-ui-error="true"]')
    await errorCard.waitFor()
    const elapsedMs = performance.now() - started
    expect(elapsedMs).toBeLessThan(2000)
    expect(await errorCard.getAttribute('data-error-code')).toBe('timeout')

    const cardText = (await errorCard.textContent()) ?? ''
    expect(cardText).toContain('Interactive view paused')
    const lower = cardText.toLowerCase()
    for (const forbidden of INTERNAL_JARGON_DENYLIST) {
      expect(lower).not.toContain(forbidden)
    }

    // View code button reveals raw source cleanly and UI toggles back.
    await errorCard.getByRole('button', { name: 'View code' }).click()
    const surface = page.locator('[data-vela-ui-surface="true"]')
    expect(await surface.getAttribute('data-view')).toBe('code')
    expect(await surface.textContent()).toContain('while (true) {}')
    await surface.getByRole('button', { name: 'UI', exact: true }).click()
    await errorCard.waitFor()

    // Fix in chat invokes direct sendToAgent with a clean jargon-free prompt.
    await errorCard.getByRole('button', { name: 'Fix in chat' }).click()
    await page.waitForFunction(() => (window.__iuiE2eSent?.length ?? 0) === 1)
    const sentPrompt =
      (await page.evaluate(() => window.__iuiE2eSent?.[0])) ?? ''
    expect(sentPrompt).toContain('vela-ui')
    expect(sentPrompt.toLowerCase()).toContain('timed out')
    for (const forbidden of INTERNAL_JARGON_DENYLIST) {
      expect(sentPrompt.toLowerCase()).not.toContain(forbidden)
    }

    // When sendToAgent is unavailable (`disabled: true`), Fix in chat is hidden.
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        sessionId: 'loop-sess',
        messageId: 'loop-msg-1',
        blockKey: '["",0]',
        disabled: true,
      })
    }, runawayMd)
    expect(
      await errorCard.getByRole('button', { name: 'Fix in chat' }).count(),
    ).toBe(0)
    expect(
      await errorCard.getByRole('button', { name: 'View code' }).count(),
    ).toBe(1)
  })

  test('4. UI | Code hover toggle preserves slider and choice state across round-trip', async () => {
    if (!page) throw new Error('Electron page not ready')

    const statefulMd = [
      'Tune settings below:',
      '',
      '```vela-ui',
      'const [workers, setWorkers] = useState(4)',
      'const [tier, setTier] = useState("1A")',
      'return (',
      '  <Stack gap="sm">',
      '    <Slider label="Workers" value={workers} min={1} max={12} unit=" pods" onChange={setWorkers} />',
      '    <Choice title="Tier" value={tier} onChange={setTier} options={[{ id: "1A", label: "1A · Standard" }, { id: "1B", label: "1B · Burst" }]} />',
      '  </Stack>',
      ')',
      '```',
    ].join('\n')

    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        sessionId: 'toggle-sess',
        messageId: 'toggle-msg-1',
        blockKey: '["",0]',
        resetLogs: true,
      })
    }, statefulMd)

    const surface = page.locator('[data-vela-ui-surface="true"]')
    const slider = surface.locator(
      '[data-vela-ui="Slider"] input[type="range"]',
    )
    await slider.waitFor()
    await slider.fill('11')
    await surface
      .locator('[data-vela-ui="Choice"]')
      .getByText('1B · Burst')
      .click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-vela-ui="Choice"] label:nth-of-type(2)')
          ?.getAttribute('data-choice-checked') === 'true',
    )

    // Hover and switch to Code, then back to UI -> sandbox VM stays alive!
    await surface.hover()
    await surface.getByRole('button', { name: 'Code', exact: true }).click()
    expect(await surface.getAttribute('data-view')).toBe('code')
    expect(await surface.textContent()).toContain('useState(4)')

    await surface.getByRole('button', { name: 'UI', exact: true }).click()
    expect(await surface.getAttribute('data-view')).toBe('ui')
    await slider.waitFor()
    expect(await slider.inputValue()).toBe('11')
    expect(
      await surface
        .locator('[data-vela-ui="Choice"] label')
        .nth(1)
        .getAttribute('data-choice-checked'),
    ).toBe('true')
  })

  test('5. coexistence: prose + mermaid + vela-ui + html Artifact card render cleanly in one message', async () => {
    if (!page) throw new Error('Electron page not ready')

    const coexistMd = [
      'Here is the complete rollout summary across all three inline surfaces.',
      '',
      '```mermaid',
      'flowchart LR',
      '  Prompt[Prompt] --> VM[Isolated VM]',
      '  VM --> Primitives[Native Primitives]',
      '```',
      '',
      '```vela-ui',
      'const [replicas, setReplicas] = useState(2)',
      'return (',
      '  <Row gap="md" justify="between">',
      '    <Metric label="Replicas" value={replicas + " active"} />',
      '    <Button variant="primary" label="Scale +1" onClick={() => setReplicas((r) => r + 1)} />',
      '  </Row>',
      ')',
      '```',
      '',
      '```html',
      '<!doctype html>',
      '<html>',
      '<head><title>Capacity Report</title></head>',
      '<body>',
      '  <h1>Capacity Report</h1>',
      '  <main><p>Full standalone report preview in Artifacts panel.</p></main>',
      '</body>',
      '</html>',
      '```',
      '',
      'Closing note after all three fenced blocks.',
    ].join('\n')

    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        sessionId: 'coexist-sess',
        messageId: 'coexist-msg-1',
        blockKey: '["",0]',
        resetLogs: true,
      })
    }, coexistMd)

    await page
      .locator('[data-mermaid-figure="true"] svg[data-mermaid-version]')
      .waitFor()
    await page.locator('[data-vela-ui-surface="true"]').waitFor()
    await page.locator('[data-artifact-card]').waitFor()

    // Interactive vela-ui block works alongside Mermaid & Artifact card.
    expect(
      await page.locator('[data-vela-ui="Metric"]').textContent(),
    ).toContain('2 active')
    await page.locator('[data-vela-ui="Button"]').getByText('Scale +1').click()
    await page.waitForFunction(() =>
      document
        .querySelector('[data-vela-ui="Metric"]')
        ?.textContent?.includes('3 active'),
    )

    // Exactly 1 HTML ArtifactCard (vela-ui never collides with Artifact discovery).
    expect(await page.locator('[data-artifact-card]').count()).toBe(1)
    expect(await page.locator('[data-artifact-card]').textContent()).toContain(
      'Capacity Report',
    )
    expect(await page.locator('body').textContent()).toContain(
      'Closing note after all three fenced blocks.',
    )
  })

  test('6. timer onEvent updates live, VELA_INTELLIGENT_UI=off falls back to syntax code block, unmount disposes cleanly, and 5-Engine Herdr + Projects wire sendToAgent', async () => {
    if (!page) throw new Error('Electron page not ready')

    // 6a. Timer-driven onEvent push updates DOM asynchronously.
    const timerMd = [
      '```vela-ui',
      'const [ticks, setTicks] = useState(0)',
      'useEffect(() => {',
      '  const id = setTimeout(() => setTicks(1), 110)',
      '  return () => clearTimeout(id)',
      '}, [])',
      'return <Metric label="Async Ticks" value={"tick-" + ticks} />',
      '```',
    ].join('\n')

    await page.evaluate(async (markdown) => {
      await window.__iuiHost?.clearDisposeCalls()
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        sessionId: 'timer-sess',
        messageId: 'timer-msg-1',
        blockKey: '["",0]',
        resetLogs: true,
      })
    }, timerMd)

    await page.waitForFunction(() =>
      document.body.textContent?.includes('tick-1'),
    )

    // 6b. Unmount invokes real dispose(instanceId) after grace window.
    await page.evaluate(() => window.__iuiE2eUnmount?.())
    await page.waitForFunction(async () => {
      const disposed = (await window.__iuiHost?.getDisposeCalls()) ?? []
      return disposed.some((id) => id.includes('timer-sess'))
    })

    // 6c. VELA_INTELLIGENT_UI=off (`disabled: true` on main pool) -> standard syntax-highlighted CodeBlock.
    await page.evaluate(async () => {
      await window.__iuiHost?.setDisabled(true)
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown:
          '```vela-ui\nconst pods = 4\nreturn <Metric label="Pods" value={pods} />\n```',
        live: false,
        sessionId: 'disabled-sess',
        messageId: 'disabled-msg-1',
        blockKey: '["",0]',
      })
    })
    await page.locator('code[data-language="vela-ui"]').waitFor()
    expect(await page.locator('[data-vela-ui-surface="true"]').count()).toBe(0)
    expect(
      await page
        .locator('code[data-language="vela-ui"] [data-token="kw"]')
        .count(),
    ).toBeGreaterThan(0)
    expect(await page.getByRole('button', { name: 'Wrap' }).count()).toBe(1)
    expect(await page.getByRole('button', { name: 'Copy' }).count()).toBe(1)

    // Re-enable Intelligent UI pool for remaining checks.
    await page.evaluate(async () => {
      await window.__iuiHost?.setDisabled(false)
    })

    // 6d. Herdr 5-Engine direct sendToAgent (`claude`, `codex`, `pi`, `agy`, `vela`) + finished/busy guards.
    const pingMd =
      '```vela-ui\nreturn <Button variant="primary" label="Dispatch Action" onClick={() => sendToAgent("Proceed with step 2")} />\n```'
    const engines = ['claude', 'codex', 'pi', 'agy', 'vela'] as const
    for (const engine of engines) {
      await page.evaluate(
        ({ engine: eng, markdown }) => {
          window.__iuiE2eRender?.({
            mode: 'herdr-5',
            herdrEngine: eng,
            herdrIsLive: true,
            herdrIsGuiChat: true,
            herdrBusy: false,
            markdown,
            resetLogs: eng === 'claude',
          })
        },
        { engine, markdown: pingMd },
      )
      const btn = page
        .locator('[data-vela-ui="Button"]')
        .getByText('Dispatch Action')
      await btn.waitFor()
      await btn.click()
      await page.waitForFunction(
        (expectedEngine) =>
          (window.__iuiE2eHerdrSent ?? []).some(
            (entry) =>
              entry.engine === expectedEngine &&
              entry.text === 'Proceed with step 2',
          ),
        engine,
      )
    }

    // Finished terminal (`isLive: false`) blocks sendToAgent cleanly.
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'herdr-5',
        herdrEngine: 'claude',
        herdrIsLive: false,
        herdrIsGuiChat: true,
        markdown,
      })
    }, pingMd)
    await page
      .locator('[data-vela-ui="Button"]')
      .getByText('Dispatch Action')
      .click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-vela-ui-feedback="true"]')
          ?.textContent === 'Read-only',
    )
    expect(await page.evaluate(() => window.__iuiE2eHerdrSent?.length)).toBe(5)

    // 6e. ProjectIntelligentUiProvider direct send (local session + archived guard).
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'project-provider',
        projectChannel: 'local',
        projectArchived: false,
        projectDisabled: false,
        markdown,
      })
    }, pingMd)
    await page
      .locator('[data-vela-ui="Button"]')
      .getByText('Dispatch Action')
      .click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-vela-ui-feedback="true"]')
          ?.textContent === 'Sent',
    )
    const submitCalls = await page.evaluate(() =>
      (
        window.vela as unknown as {
          __drainSubmitCalls: () => Array<{ channel: string; text: string }>
        }
      ).__drainSubmitCalls(),
    )
    expect(submitCalls).toEqual([
      { channel: 'local', text: 'Proceed with step 2' },
    ])

    // Archived session blocks sendToAgent cleanly.
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'project-provider',
        projectChannel: 'local',
        projectArchived: true,
        projectDisabled: false,
        markdown,
      })
    }, pingMd)
    await page
      .locator('[data-vela-ui="Button"]')
      .getByText('Dispatch Action')
      .click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-vela-ui-feedback="true"]')
          ?.textContent === 'Read-only',
    )

    // 6f. Herdr live-preview (`blockKey="herdr-live-preview"`, `sessionId=terminal.address`, `runId="herdr:..."`)
    //     -> committed `MessageView` (`blockKey='["",0]'`, `sessionId=boundUuid`, `runId=undefined`) preserves slider state
    //     while an earlier historical turn with identical source keeps its own isolated VM.
    const herdrHandoffPreviewMd = [
      'Live sizing preview:',
      '',
      '```vela-ui',
      'const [workers, setWorkers] = useState(4)',
      'return (',
      '  <Stack gap="sm">',
      '    <Metric label="Herdr Pods" value={workers + " pods"} />',
      '    <Slider label="Herdr Workers" value={workers} min={1} max={12} unit=" pods" onChange={setWorkers} />',
    ].join('\n')
    const herdrHandoffCommittedMd = [
      'Live sizing preview:',
      '',
      '```vela-ui',
      'const [workers, setWorkers] = useState(4)',
      'return (',
      '  <Stack gap="sm">',
      '    <Metric label="Herdr Pods" value={workers + " pods"} />',
      '    <Slider label="Herdr Workers" value={workers} min={1} max={12} unit=" pods" onChange={setWorkers} />',
      '    <Badge tone="positive">Committed</Badge>',
      '  </Stack>',
      ')',
      '```',
    ].join('\n')

    await page.evaluate(
      ({ previewMd, histMd }) => {
        window.__iuiE2eRender?.({
          mode: 'herdr-handoff',
          handoffStage: 'preview',
          markdown: previewMd,
          historicalMarkdown: histMd,
          resetLogs: true,
        })
      },
      { previewMd: herdrHandoffPreviewMd, histMd: herdrHandoffCommittedMd },
    )

    const histSlider = page.locator(
      '[data-herdr-history="true"] [data-vela-ui="Slider"] input[type="range"]',
    )
    const liveSlider = page.locator(
      '[data-herdr-live-preview="true"] [data-vela-ui="Slider"] input[type="range"]',
    )
    await histSlider.waitFor()
    await liveSlider.waitFor()
    expect(await histSlider.inputValue()).toBe('4')
    expect(await liveSlider.inputValue()).toBe('4')

    // Drag the live-preview slider to 10 (leaving the identical historical turn at 4).
    await liveSlider.fill('10')
    await page.waitForFunction(() =>
      document
        .querySelector('[data-herdr-live-preview="true"]')
        ?.textContent?.includes('10 pods'),
    )
    expect(await histSlider.inputValue()).toBe('4')

    // Transition from HerdrLivePreviewTurn -> committed MessageView (all 3 scope fields change!).
    await page.evaluate(
      ({ committedMd, histMd }) => {
        window.__iuiE2eRender?.({
          mode: 'herdr-handoff',
          handoffStage: 'committed',
          markdown: committedMd,
          historicalMarkdown: histMd,
        })
      },
      { committedMd: herdrHandoffCommittedMd, histMd: herdrHandoffCommittedMd },
    )

    const committedSlider = page.locator(
      '[data-herdr-committed="true"] [data-vela-ui="Slider"] input[type="range"]',
    )
    await committedSlider.waitFor()
    await page
      .locator('[data-herdr-committed="true"] [data-vela-ui="Badge"]')
      .waitFor()
    expect(await committedSlider.inputValue()).toBe('10')
    expect(
      await page.locator('[data-herdr-committed="true"]').textContent(),
    ).toContain('10 pods')
    // Historical turn stayed isolated at 4.
    expect(await histSlider.inputValue()).toBe('4')

    // 6g. Read-only Markdown preview drawers clear inherited live IntelligentUiContext.
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'preview-isolation',
        markdown,
        resetLogs: true,
      })
    }, pingMd)
    await page
      .locator('[data-preview-drawer="true"] [data-vela-ui="Button"]')
      .getByText('Dispatch Action')
      .click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-vela-ui-feedback="true"]')
          ?.textContent === 'Read-only',
    )
    expect(await page.evaluate(() => window.__iuiE2eSent)).toEqual([])

    // 6h. Rapid A -> B -> A instanceId switch cancels pending work and stays clean with zero stale bleed.
    const mdA =
      '```vela-ui\nreturn <Metric label="Slot" value="Alpha-A" />\n```'
    const mdB = '```vela-ui\nreturn <Metric label="Slot" value="Beta-B" />\n```'
    await page.evaluate(
      ({ a, b }) => {
        window.__iuiE2eRender?.({
          mode: 'markdown',
          markdown: a,
          live: true,
          sessionId: 'switch-sess',
          messageId: 'switch-A',
          blockKey: '["",0]',
        })
        window.__iuiE2eRender?.({
          mode: 'markdown',
          markdown: b,
          live: true,
          sessionId: 'switch-sess',
          messageId: 'switch-B',
          blockKey: '["",0]',
        })
        window.__iuiE2eRender?.({
          mode: 'markdown',
          markdown: a,
          live: false,
          sessionId: 'switch-sess',
          messageId: 'switch-A',
          blockKey: '["",0]',
        })
      },
      { a: mdA, b: mdB },
    )
    await page.waitForFunction(() =>
      document.body.textContent?.includes('Alpha-A'),
    )
    expect(await page.locator('body').textContent()).not.toContain('Beta-B')
  })

  test('7. renders full-window Mono Light and Mono Dark Vela chat showcase with zero overlap or page errors', async () => {
    if (!page) throw new Error('Electron page not ready')

    const showcaseMd = [
      'Here is an interactive rollout sizing model for **v0.15**. Drag **Parallel Workers** to inspect throughput headroom against the 1,800 RPS ceiling, then confirm your rollout option below.',
      '',
      '```vela-ui',
      'const [pods, setPods] = useState(6)',
      'const [profile, setProfile] = useState("steady")',
      'const [option, setOption] = useState("1A")',
      'const peakFactor = profile === "spike" ? 1.35 : 1',
      'const rps = Math.round(pods * 290 * peakFactor)',
      'const p95 = Math.max(24, Math.round(128 - pods * 9 + (profile === "spike" ? 18 : 0)))',
      'const headroom = Math.max(0, Math.round(((1800 - rps) / 1800) * 100))',
      'return (',
      '  <Stack gap="md">',
      '    <Grid cols={3} gap="sm">',
      '      <Metric label="Projected Load" value={rps.toLocaleString() + " rps"} delta={profile === "spike" ? "+35% spike" : "Steady"} tone={rps > 1800 ? "danger" : "positive"} />',
      '      <Metric label="P95 Latency" value={p95 + " ms"} delta={p95 <= 70 ? "Target met" : "Watch"} tone={p95 <= 70 ? "positive" : "warning"} />',
      '      <Metric label="Safety Headroom" value={headroom + "%"} delta={pods + " workers"} tone={headroom < 10 ? "danger" : "neutral"} />',
      '    </Grid>',
      '    <Card title="Workload Simulation" subtitle="Live capacity model">',
      '      <Stack gap="md">',
      '        <Row justify="between" wrap gap="sm">',
      '          <Tabs variant="segmented" value={profile} onChange={setProfile} items={[{ id: "steady", label: "Steady traffic" }, { id: "spike", label: "Launch spike" }]} />',
      '          <Badge tone={rps > 1800 ? "danger" : "positive"}>{rps > 1800 ? "Over ceiling" : "Within budget"}</Badge>',
      '        </Row>',
      '        <Slider label="Parallel Workers" value={pods} min={2} max={12} step={1} unit=" pods" onChange={setPods} />',
      '        <Chart type="bar" xKey="window" height={138} referenceLine={{ value: 1800, label: "1,800 RPS ceiling", tone: "positive" }} series={[{ key: "load", label: "RPS", color: "chart1" }]} data={[',
      '          { window: "T+0m", load: Math.round(rps * 0.68) },',
      '          { window: "T+10m", load: Math.round(rps * 0.86) },',
      '          { window: "T+20m", load: rps, tone: rps > 1800 ? "danger" : "positive" },',
      '          { window: "T+30m", load: Math.round(rps * 0.92) },',
      '        ]} />',
      '      </Stack>',
      '    </Card>',
      '    <Choice title="Rollout Decision" value={option} onChange={setOption} options={[',
      '      { id: "1A", label: "1A · Progressive Canary", description: "Ship 20% -> 100% over 30 minutes with auto-rollback", badge: "Recommended" },',
      '      { id: "1B", label: "1B · Shadow Replay First", description: "Mirror live traffic for 2 hours before switching" },',
      '    ]} />',
      '    <Row gap="sm" justify="end">',
      '      <Button variant="secondary" label="Copy config" onClick={() => copyText(option + ": " + pods + " pods (" + profile + ")")} />',
      '      <Button variant="primary" label={"Approve " + option + " (" + pods + " pods)"} onClick={() => sendToAgent("Approve " + option + " with " + pods + " pods (" + profile + ")")} />',
      '    </Row>',
      '  </Stack>',
      ')',
      '```',
    ].join('\n')

    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate(
        ({ markdown, mode }) => {
          window.__iuiE2eRender?.({
            mode: 'showcase',
            markdown,
            live: false,
            sessionId: 'showcase-sess',
            messageId: 'showcase-msg-1',
            blockKey: '["",0]',
            theme: mode,
            resetLogs: mode === 'light',
          })
        },
        { markdown: showcaseMd, mode: theme },
      )

      await page.locator('[data-vela-ui="Chart"] svg').waitFor()
      await page.locator('[data-vela-ui="Choice"]').waitFor()

      const geometry = await page.evaluate(() => {
        const doc = document.documentElement
        const surface = document.querySelector('[data-vela-ui-surface="true"]')
        const rect = surface?.getBoundingClientRect()
        return {
          theme: doc.dataset.theme,
          bg: getComputedStyle(document.body).backgroundColor,
          ink: getComputedStyle(document.body).color,
          overflowX: doc.scrollWidth > doc.clientWidth,
          surfaceWidth: rect ? Math.round(rect.width) : 0,
          surfaceHeight: rect ? Math.round(rect.height) : 0,
        }
      })
      expect(geometry.theme).toBe(theme)
      expect(geometry.overflowX).toBe(false)
      expect(geometry.surfaceWidth).toBeGreaterThan(500)
      expect(geometry.surfaceHeight).toBeGreaterThan(300)

      const png = await page.screenshot()
      expect(png.byteLength).toBeGreaterThan(20_000)
      expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(1280)
      expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(800)
    }

    expect(pageErrors).toEqual([])
  })

  test('8. full-message streaming MDX renders progressively, preserves slider state across PTY -> committed handoff, and supports Code/Mermaid + UI|Code toggle', async () => {
    if (!page) throw new Error('Electron page not ready')

    // 8a. Live streaming MDX chunk-by-chunk with nested streaming reveal attribute & live slider drag.
    const mdxChunk1 = [
      'For **{qps} QPS**, SQLite WAL stays well under **$20/mo**.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      'const sqCost = Math.round(qps * 0.015)',
      '</vela-js>',
      '',
      '<Slider label="Target QPS" value={qps} min={100} max={5000} step={100} unit=" qps" onChange={setQps} />',
    ].join('\n')

    const mdxFull = [
      mdxChunk1,
      '',
      `Estimated monthly cost: **\${sqCost}/mo**.`,
      '',
      '<vela-js>',
      'const [engine, setEngine] = useState("SQLite WAL")',
      '</vela-js>',
      '',
      '<Choice title="Recommended Store" value={engine} onChange={setEngine} options={["SQLite WAL", "Redis"]} />',
      '',
      '```ts',
      'export const maxQps = 5000',
      '```',
      '',
      '```mermaid',
      'graph LR; App-->SQLite',
      '```',
    ].join('\n')

    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: true,
        allowLiveMotion: true,
        sessionId: 'mdx-live-sess',
        runId: 'run-mdx-1',
        blockKey: '["",0]',
        resetLogs: true,
      })
    }, mdxChunk1)

    const liveSlider = page.locator(
      '[data-vela-ui="Slider"] input[type="range"]',
    )
    await liveSlider.waitFor()
    expect(
      await page
        .locator('[data-vela-ui-surface="true"]')
        .getAttribute('data-vela-ui-mode'),
    ).toBe('mdx')
    expect(
      await page
        .locator('[data-vela-ui-tree="true"]')
        .getAttribute('data-vela-ui-streaming'),
    ).toBe('true')
    expect(await page.locator('body').textContent()).toContain('For 1000 QPS')

    // Drag slider mid-stream to 3200 — reactive Markdown updates live!
    await liveSlider.fill('3200')
    await page.waitForFunction(() =>
      document.body.textContent?.includes('For 3200 QPS'),
    )

    // Settle full message (LiveStreamTurn -> MessageView handoff) with Choice shorthand, TS highlight, and Mermaid.
    await page.evaluate((markdown) => {
      window.__iuiE2eRender?.({
        mode: 'markdown',
        markdown,
        live: false,
        allowLiveMotion: true,
        sessionId: 'mdx-live-sess',
        runId: 'run-mdx-1',
        messageId: 'mdx-msg-1',
        blockKey: '["",0]',
      })
    }, mdxFull)

    await page.locator('[data-vela-ui="Choice"]').waitFor()
    await page
      .locator('code[data-language="ts"] [data-token="kw"]')
      .first()
      .waitFor()
    await page
      .locator('[data-mermaid-figure="true"] svg[data-mermaid-version]')
      .waitFor()

    // Slider stayed locked at 3200 (zero snap-back) and dollar interpolation rendered `$48/mo`!
    expect(await liveSlider.inputValue()).toBe('3200')
    expect(await page.locator('body').textContent()).toContain('$48/mo')
    // History/settled turn removes data-vela-ui-streaming (0ms history gate).
    expect(
      await page
        .locator('[data-vela-ui-tree="true"]')
        .getAttribute('data-vela-ui-streaming'),
    ).toBeNull()

    // Toggle UI | Code to inspect full MDX source and toggle back.
    await page
      .getByRole('button', { name: 'Code', exact: true })
      .first()
      .click()
    await page.locator('code[data-language="mdx"]').waitFor()
    expect(
      await page.locator('code[data-language="mdx"]').textContent(),
    ).toContain('<vela-js>')
    await page.getByRole('button', { name: 'UI', exact: true }).first().click()
    await page.locator('[data-vela-ui="Choice"]').waitFor()

    // 8b. Herdr PTY MDX preview (stripped bold/heading + soft-wrapped prop) -> committed MessageView handoff!
    const ptyMdxPreview = [
      'Workload Sizing',
      '',
      'For {qps} QPS at peak, keep WAL enabled.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(800)',
      '</vela-js>',
      '',
      '<Slider label="Peak\n  QPS" value={qps} min={100} max={4000} step={100} onChange={setQps} />',
    ].join('\n')

    const committedMdx = [
      '## Workload Sizing',
      '',
      'For **{qps} QPS** at peak, keep WAL enabled.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(800)',
      '</vela-js>',
      '',
      '<Slider label="Peak QPS" value={qps} min={100} max={4000} step={100} onChange={setQps} />',
      '<Badge tone="positive">Settled</Badge>',
    ].join('\n')

    await page.evaluate(
      ({ previewMd, histMd }) => {
        window.__iuiE2eRender?.({
          mode: 'herdr-handoff',
          handoffStage: 'preview',
          ptySoftWrap: true,
          runId: 'herdr:local/claude-handoff:turn:9',
          markdown: previewMd,
          historicalMarkdown: histMd,
          resetLogs: true,
        })
      },
      {
        previewMd: ptyMdxPreview,
        histMd: 'Earlier unrelated history message.',
      },
    )

    const ptySlider = page.locator(
      '[data-herdr-live-preview="true"] [data-vela-ui="Slider"] input[type="range"]',
    )
    await ptySlider.waitFor()
    expect(
      await page.locator('[data-herdr-live-preview="true"]').textContent(),
    ).toContain('Peak QPS')
    await ptySlider.fill('2600')
    await page.waitForFunction(() =>
      document
        .querySelector('[data-herdr-live-preview="true"]')
        ?.textContent?.includes('For 2600 QPS'),
    )

    await page.evaluate(
      ({ finalMd, histMd }) => {
        window.__iuiE2eRender?.({
          mode: 'herdr-handoff',
          handoffStage: 'committed',
          messageId: 'committed-mdx-9',
          markdown: finalMd,
          historicalMarkdown: histMd,
        })
      },
      {
        finalMd: committedMdx,
        histMd: 'Earlier unrelated history message.',
      },
    )

    const committedMdxSlider = page.locator(
      '[data-herdr-committed="true"] [data-vela-ui="Slider"] input[type="range"]',
    )
    await committedMdxSlider.waitFor()
    await page
      .locator('[data-herdr-committed="true"] [data-vela-ui="Badge"]')
      .waitFor()
    expect(await committedMdxSlider.inputValue()).toBe('2600')
    expect(
      await page.locator('[data-herdr-committed="true"]').textContent(),
    ).toContain('For 2600 QPS')

    expect(pageErrors).toEqual([])
  })
})
