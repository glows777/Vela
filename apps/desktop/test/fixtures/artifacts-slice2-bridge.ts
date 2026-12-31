/**
 * Renderer `window.vela` bridge seed for `artifacts-stage-ui.test.ts` and
 * `artifacts-pan-zoom-ui.test.ts`, combining real `vela-artifact://` IPC with
 * realistic Herdr (local + remote) and Project transcripts layered onto `installBaseHerdrBridge`.
 */

import type {
  Message,
  Project,
  Session,
  SettingsState,
} from '../../src/shared/bridge.ts'
import type {
  HerdrMachine,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
  makeTranscriptState,
} from '../support/fixtures.ts'
import type { BaseHerdrBridgeSeed } from '../support/herdr-ui-bridge.ts'

export type Slice2InitArgs = {
  baseSettings: SettingsState
  localCwd: string
  htmlContent: string
  mdContent: string
  svgContent: string
}

export function makeSlice2BaseSeed({
  baseSettings,
  localCwd,
  htmlContent,
}: Slice2InitArgs): BaseHerdrBridgeSeed {
  const makeTerm = (
    address: string,
    title: string,
    cwd: string,
    machine: string | null,
    spaceId: string,
  ) =>
    makeBaseTerminal(address, {
      machine,
      title,
      cwd,
      rows: 36,
      turn: 3,
      status: { state: 'idle', app: 'claude' },
      foreground: { pid: 1001, name: 'claude', argv: ['claude'], cwd },
      labels: {
        'herdr.space': spaceId,
        'git.branch': 'main',
        'vela.title': title,
      },
    })

  const emptyAgent = makeTerm(
    't-empty',
    'Plain Chat',
    localCwd,
    null,
    'sp-vela',
  )
  const richAgent = makeTerm(
    't-artifacts',
    'Release Dashboard',
    localCwd,
    null,
    'sp-vela',
  )
  const remoteAgent = makeTerm(
    'rohan/t-remote',
    'Remote Build',
    '/remote/repo',
    'rohan',
    'sp-remote',
  )

  const richMessages: Message[] = [
    {
      id: 'u1',
      sessionId: 'sess-rich',
      role: 'user',
      text: 'Diagram the pipeline and build our interactive launch readiness board plus vector schematic.',
      createdAt: '2026-12-20T10:00:00.000Z',
    },
    {
      id: 'a1',
      sessionId: 'sess-rich',
      role: 'assistant',
      createdAt: '2026-12-20T10:00:08.000Z',
      text: [
        'Here is the end-to-end rendering flow:',
        '',
        '```mermaid',
        '%% title: Artifact Render Flow',
        'flowchart LR',
        '  A[Agent Turn] --> B[Card & Diagram]',
        '  B --> C[Preview Stage]',
        '  C --> D[Feedback Loop]',
        '```',
        '',
        'I also created the interactive prototype and updated the workspace deliverables:',
        '',
        '```html',
        htmlContent,
        '```',
      ].join('\n'),
      tools: [
        {
          id: 'tool-1',
          name: 'Write',
          input: { file_path: `${localCwd}/demo/board.html` },
          status: 'done',
        },
        {
          id: 'tool-2',
          name: 'Write',
          input: { file_path: `${localCwd}/assets/isolation.svg` },
          status: 'done',
        },
        {
          id: 'tool-3',
          name: 'Write',
          input: { file_path: `${localCwd}/docs/summary.pdf` },
          status: 'done',
        },
      ],
    },
    {
      id: 'u2',
      sessionId: 'sess-rich',
      role: 'user',
      text: 'Polish the board spacing and save a second revision.',
      createdAt: '2026-12-20T10:00:45.000Z',
    },
    {
      id: 'a2',
      sessionId: 'sess-rich',
      role: 'assistant',
      createdAt: '2026-12-20T10:01:02.000Z',
      text: 'Polished the board spacing and saved a second revision.',
      tools: [
        {
          id: 'tool-4',
          name: 'Edit',
          input: { file_path: `${localCwd}/demo/board.html` },
          status: 'done',
        },
      ],
    },
  ]

  const projMessages: Message[] = [
    {
      id: 'pu1',
      sessionId: 'sess-proj-main',
      role: 'user',
      text: 'Build the release readiness board.',
      createdAt: '2026-12-20T10:05:00.000Z',
    },
    {
      id: 'pa1',
      sessionId: 'sess-proj-main',
      role: 'assistant',
      createdAt: '2026-12-20T10:05:05.000Z',
      text: `Built the interactive board:\n\n\`\`\`html\n${htmlContent}\n\`\`\``,
    },
  ]

  const project: Project = {
    channel: 'local',
    id: 'proj-vela',
    name: 'Vela Workbench',
    cwd: localCwd,
    hubSessionId: 'sess-proj-main',
  }

  const projSession = {
    channel: 'local',
    sessionId: 'sess-proj-main',
    chatId: 'proj-vela',
    chatKind: 'direct',
    projectId: 'proj-vela',
    isHub: true,
    workspaceCwd: localCwd,
    location: { environment: 'local', cwd: localCwd },
    task: 'Main session',
    state: 'done',
    requester: { id: 'u1', name: 'Liam' },
    updatedAt: '2026-12-20T10:00:00.000Z',
    hasActivity: true,
  } as unknown as Session

  const transcripts: Record<string, HerdrTranscriptState<Message>> = {
    't-artifacts': makeTranscriptState('t-artifacts', {
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-rich',
        source: 'label',
      },
      messages: richMessages,
    }),
    't-empty': makeTranscriptState('t-empty', {
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-empty',
        source: 'label',
      },
      messages: [
        {
          id: 'eu1',
          sessionId: 'sess-empty',
          role: 'user',
          text: 'Hi there',
          createdAt: '2026-12-20T10:00:00.000Z',
        },
        {
          id: 'ea1',
          sessionId: 'sess-empty',
          role: 'assistant',
          text: 'Hello! How can I help?',
          createdAt: '2026-12-20T10:00:01.000Z',
        },
      ],
    }),
    'rohan/t-remote': makeTranscriptState('rohan/t-remote', {
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-remote',
        source: 'label',
      },
      messages: [
        {
          id: 'ra1',
          sessionId: 'sess-remote',
          role: 'assistant',
          text: 'Remote workspace is ready.',
          createdAt: '2026-12-20T10:00:01.000Z',
        },
      ],
    }),
  }

  return {
    settings: baseSettings,
    snapshot: makeBaseSnapshot([emptyAgent, richAgent, remoteAgent], {
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: ['v1'],
      machines: [
        { name: 'rohan', status: 'online' } as unknown as HerdrMachine,
      ],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-vela',
              name: 'Vela',
              folder: localCwd,
              tabs: [
                { id: 'tab-1', name: '1', terminals: ['t-empty'] },
                { id: 'tab-2', name: '2', terminals: ['t-artifacts'] },
              ],
            },
          ],
        },
        rohan: {
          machine: 'rohan',
          version: 1,
          spaces: [
            {
              id: 'sp-remote',
              name: 'Remote App',
              folder: '/remote/repo',
              tabs: [
                { id: 'tab-r1', name: '1', terminals: ['rohan/t-remote'] },
              ],
            },
          ],
        },
      },
    }),
    transcripts,
    legacyProjects: [project],
    sessions: [projSession],
    messagesBySession: { 'sess-proj-main': projMessages },
    withDefaultWorkspaceInspector: true,
    clearSidebarCollapsed: false,
  }
}

export function installSlice2RendererBridge({
  htmlContent,
  mdContent,
  svgContent,
}: Slice2InitArgs) {
  const api = window.__velaTestBridge!
  const herdrSends: Array<{ address: string; text: string }> = []
  const sessionSubmits: Array<{ sessionId: string; text: string }> = []
  const copiedTexts: string[] = []
  const openPopoutCalls: Array<{ token: string; title?: string }> = []
  const setNetworkCalls: Array<{ token: string; allowNetwork: boolean }> = []
  const openInBrowserCalls: string[] = []
  const saveFileCalls: unknown[] = []
  const copyImageCalls: unknown[] = []

  const w = window as unknown as {
    __s2Log: Record<string, unknown>
    __s2Api: Record<string, unknown>
    __realArtifactsBridge: Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >
    __s2PopoutProbe: () => Promise<{
      count: number
      hasPreloadExposed: boolean
    }>
  }

  w.__s2Log = {
    herdrSends,
    sessionSubmits,
    copiedTexts,
    openPopoutCalls,
    setNetworkCalls,
    openInBrowserCalls,
    saveFileCalls,
    copyImageCalls,
  }

  const realArtifacts = w.__realArtifactsBridge
  const popoutProbe = w.__s2PopoutProbe

  w.__s2Api = {
    setTheme(theme: 'light' | 'dark') {
      document.documentElement.dataset.theme = theme
    },
    async getPopoutCount() {
      return (await popoutProbe()).count
    },
    getPopoutSecurityCheck: () => popoutProbe(),
  }

  const localFiles: Record<
    string,
    { content: string; binary: boolean; size: number }
  > = {
    'docs/architecture.md': {
      content: mdContent,
      binary: false,
      size: mdContent.length,
    },
    'demo/board.html': {
      content: htmlContent,
      binary: false,
      size: htmlContent.length,
    },
    'assets/isolation.svg': {
      content: svgContent,
      binary: false,
      size: svgContent.length,
    },
    'assets/preview.png': { content: '', binary: true, size: 68 },
    'docs/summary.pdf': { content: '', binary: true, size: 320 },
    'src/index.ts': {
      content: 'export const version = "0.14.14"\n',
      binary: false,
      size: 32,
    },
  }

  const remoteFiles: Record<
    string,
    { content: string; binary: boolean; size: number }
  > = {
    'assets/remote-shot.png': { content: '', binary: true, size: 68 },
    'docs/remote-report.pdf': { content: '', binary: true, size: 320 },
    'demo/remote-app.html': {
      content: htmlContent,
      binary: false,
      size: htmlContent.length,
    },
  }

  api.patchHerdr({
    send: async (address: string, text: string) => {
      herdrSends.push({ address, text })
      return { terminal: address, sent: true, bytes: text.length, turn: 4 }
    },
  })

  const baseWorkspaceInspector = api.bridge.workspaceInspector as Record<
    string,
    unknown
  >
  api.patchBridge({
    submit: async (
      _channel: string,
      msg: { sessionId?: string; text?: string },
    ) => {
      sessionSubmits.push({
        sessionId: msg.sessionId ?? '',
        text: msg.text ?? '',
      })
      return { outcome: 'posted', sessionId: msg.sessionId }
    },
    copyMessageCode: async (text: string) => {
      copiedTexts.push(text)
    },
    workspaceInspector: {
      ...baseWorkspaceInspector,
      listDir: async (
        target: { kind: string; address?: string },
        dir?: string,
      ) => {
        const isRemote =
          target.kind === 'herdr' && target.address === 'rohan/t-remote'
        const rootName = isRemote ? 'remote-repo' : 'vela'
        if (isRemote) {
          const entries = !dir
            ? [
                { name: 'assets', path: 'assets', kind: 'dir' },
                { name: 'demo', path: 'demo', kind: 'dir' },
                { name: 'docs', path: 'docs', kind: 'dir' },
              ]
            : dir === 'assets'
              ? [
                  {
                    name: 'remote-shot.png',
                    path: 'assets/remote-shot.png',
                    kind: 'file',
                  },
                ]
              : dir === 'docs'
                ? [
                    {
                      name: 'remote-report.pdf',
                      path: 'docs/remote-report.pdf',
                      kind: 'file',
                    },
                  ]
                : [
                    {
                      name: 'remote-app.html',
                      path: 'demo/remote-app.html',
                      kind: 'file',
                    },
                  ]
          return { rootName, dir: dir ?? '', truncated: false, entries }
        }
        const entries = !dir
          ? [
              { name: 'assets', path: 'assets', kind: 'dir' },
              { name: 'demo', path: 'demo', kind: 'dir' },
              { name: 'docs', path: 'docs', kind: 'dir' },
              { name: 'src', path: 'src', kind: 'dir' },
            ]
          : dir === 'docs'
            ? [
                {
                  name: 'architecture.md',
                  path: 'docs/architecture.md',
                  kind: 'file',
                },
                { name: 'summary.pdf', path: 'docs/summary.pdf', kind: 'file' },
              ]
            : dir === 'assets'
              ? [
                  {
                    name: 'isolation.svg',
                    path: 'assets/isolation.svg',
                    kind: 'file',
                  },
                  {
                    name: 'preview.png',
                    path: 'assets/preview.png',
                    kind: 'file',
                  },
                ]
              : dir === 'demo'
                ? [
                    {
                      name: 'board.html',
                      path: 'demo/board.html',
                      kind: 'file',
                    },
                  ]
                : [{ name: 'index.ts', path: 'src/index.ts', kind: 'file' }]
        return { rootName, dir: dir ?? '', truncated: false, entries }
      },
      readFile: async (
        target: { kind: string; address?: string },
        relPath: string,
      ) => {
        const map =
          target.kind === 'herdr' && target.address === 'rohan/t-remote'
            ? remoteFiles
            : localFiles
        const entry = map[relPath]
        if (!entry) throw new Error(`File not found: ${relPath}`)
        return {
          path: relPath,
          content: entry.content,
          size: entry.size,
          binary: entry.binary,
          truncated: false,
          lineCount: entry.binary ? 0 : entry.content.split('\n').length,
        }
      },
    },
    artifacts: {
      register: (input: unknown) => realArtifacts.register!(input),
      update: (input: unknown) => realArtifacts.update!(input),
      setNetwork: (token: string, allowNetwork: boolean) => {
        setNetworkCalls.push({ token, allowNetwork })
        return realArtifacts.setNetwork!(token, allowNetwork)
      },
      revoke: (token: string) => realArtifacts.revoke!(token),
      revokeScope: (scope: string) => realArtifacts.revokeScope!(scope),
      list: (scope?: string) => realArtifacts.list!(scope),
      openPopout: (token: string, title?: string) => {
        openPopoutCalls.push({ token, title })
        return realArtifacts.openPopout!(token, title)
      },
      openPopoutUrl: (input: unknown) => realArtifacts.openPopoutUrl!(input),
      openMcpAppPopout: (input: unknown) =>
        realArtifacts.openMcpAppPopout!(input),
      openInBrowser: (token: string) => {
        openInBrowserCalls.push(token)
        return realArtifacts.openInBrowser!(token)
      },
      readText: (token: string) => realArtifacts.readText!(token),
      saveFile: (input: unknown) => {
        saveFileCalls.push(input)
        return realArtifacts.saveFile!(input)
      },
      copyImage: (input: unknown) => {
        copyImageCalls.push(input)
        return realArtifacts.copyImage!(input)
      },
    },
  })
}
