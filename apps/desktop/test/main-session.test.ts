import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  RuntimeEvent,
  RuntimeMessageRecord,
  SessionRecord,
  VelaRuntime,
} from '@glows777/vela'
import { connectRuntime, startDaemonServer } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import {
  handleMainSessionRequest,
  isMainSessionRequest,
  type MainSessionOps,
} from '../src/main/main-session.ts'
import { publishDesktopRuntimeEvent } from '../src/main/runtime-events.ts'
import { DesktopClientIdTracker } from '../src/main/runtime-history.ts'
import { VelaSessionHost } from '../src/main/session-host.ts'
import {
  applyLarkSessionResetState,
  initialSnapshot,
} from '../src/renderer/store-state.ts'
import type { Event, Message, Session } from '../src/shared/bridge.ts'
import type { PreviousMainConversationPage } from '../src/shared/main-session.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix = 'vd-ms-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => {})
  }
})

function fakeRuntime(larkEnabled = true): VelaRuntime {
  return {
    bindings: { list: async () => [] },
    sessions: { get: async () => undefined },
    settings: {
      get: async () =>
        ({ lark: { enabled: larkEnabled } }) as Awaited<
          ReturnType<VelaRuntime['settings']['get']>
        >,
    },
    channels: {
      list: async () => [
        { name: 'lark', enabled: larkEnabled, connected: true },
      ],
    },
  } as unknown as VelaRuntime
}

function stubSession(id: string): SessionRecord {
  return {
    id,
    projectId: 'p1',
    worktreeId: null,
    kind: 'hub',
    driver: 'vela',
    externalSessionId: null,
    name: null,
    archived: false,
    model: null,
    thinkingLevel: null,
    location: null,
    leafMessageId: null,
    discoveredTools: [],
    parentSessionId: null,
    state: 'idle',
    waitingReason: null,
    followupStreak: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  }
}

test('isMainSessionRequest identifies the four main-session bridge methods', () => {
  expect(
    isMainSessionRequest({ method: 'mainSessionPreflight', sessionId: 'h' }),
  ).toBe(true)
  expect(
    isMainSessionRequest({
      method: 'restartMainSession',
      sessionId: 'h',
      expectedFingerprint: 'fp',
    }),
  ).toBe(true)
  expect(
    isMainSessionRequest({
      method: 'listPreviousMainConversations',
      sessionId: 'h',
    }),
  ).toBe(true)
  expect(
    isMainSessionRequest({
      method: 'readPreviousMainConversation',
      input: { sessionId: 'h', rootId: 'r' },
    }),
  ).toBe(true)
  expect(isMainSessionRequest({ method: 'projects' })).toBe(false)
})

test('handleMainSessionRequest single-flights restartMainSession per runtime and session', async () => {
  const rt = fakeRuntime()
  let restartCalls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const restartedIds: string[] = []
  const ops: MainSessionOps = {
    preflight: async () => {
      throw new Error('unused')
    },
    restart: async (sessionId) => {
      restartCalls += 1
      await gate
      return {
        restarted: true,
        session: stubSession(sessionId),
        resetAt: '2026-12-16T10:00:00Z',
        droppedInboxCount: 1,
        droppedInboxIds: ['in-1'],
        heldInboxCount: 0,
        heldInboxIds: [],
      }
    },
    listPrevious: async () => {
      throw new Error('unused')
    },
    readPrevious: async () => {
      throw new Error('unused')
    },
  }

  const p1 = handleMainSessionRequest(
    rt,
    {
      method: 'restartMainSession',
      sessionId: 'hub-1',
      expectedFingerprint: 'fp',
    },
    ops,
    (sid) => restartedIds.push(sid),
  )
  const p2 = handleMainSessionRequest(
    rt,
    {
      method: 'restartMainSession',
      sessionId: 'hub-1',
      expectedFingerprint: 'fp',
    },
    ops,
    (sid) => restartedIds.push(sid),
  )
  await Bun.sleep(10)
  expect(restartCalls).toBe(1)
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  expect(r1).toEqual(r2)
  expect(r1).toMatchObject({
    restarted: true,
    sessionId: 'hub-1',
    droppedInboxCount: 1,
    droppedInboxIds: ['in-1'],
  })
  expect(restartedIds).toEqual(['hub-1'])

  // After completion, a subsequent call runs a fresh RPC
  await handleMainSessionRequest(
    rt,
    {
      method: 'restartMainSession',
      sessionId: 'hub-1',
      expectedFingerprint: 'fp2',
    },
    ops,
  )
  expect(restartCalls).toBe(2)
})

test('readPreviousMainConversation formats external-driver mirrors, folds cross-page tool results, and handles legacy tipId=null', async () => {
  const rt = fakeRuntime()
  const page1Rows: RuntimeMessageRecord[] = [
    {
      id: 'm1',
      sessionId: 'hub-1',
      runId: 'r1',
      seq: 1,
      kind: 'message',
      role: 'user',
      text: 'Check status',
      content: [{ type: 'text', text: 'Check status' }],
      createdAt: '2026-12-16T09:00:00Z',
    },
    {
      id: 'm2',
      sessionId: 'hub-1',
      runId: 'r1',
      seq: 2,
      kind: 'message',
      role: 'assistant',
      text: 'Running tool',
      content: [
        { type: 'text', text: 'Running tool' },
        {
          type: 'tool_call',
          toolCallId: 'tc-1',
          toolName: 'read',
          input: { path: 'a.ts' },
        },
      ],
      createdAt: '2026-12-16T09:00:01Z',
    },
  ]
  const page2Rows: RuntimeMessageRecord[] = [
    {
      id: 'm3',
      sessionId: 'hub-1',
      runId: 'r1',
      seq: 3,
      kind: 'message',
      role: 'tool',
      text: '',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'tc-1',
          toolName: 'read',
          output: { type: 'text', value: 'file-contents' },
        },
      ],
      createdAt: '2026-12-16T09:00:02Z',
    },
    {
      id: 'm4',
      sessionId: 'hub-1',
      runId: 'r1',
      seq: 4,
      kind: 'message',
      role: 'assistant',
      text: 'External finish',
      content: [{ type: 'text', text: 'External finish' }],
      details: {
        nativePart: { final: true },
        durationMs: 315,
      },
      createdAt: '2026-12-16T09:00:03Z',
    },
  ]
  const ops: MainSessionOps = {
    preflight: async () => {
      throw new Error('unused')
    },
    restart: async () => {
      throw new Error('unused')
    },
    listPrevious: async () => {
      throw new Error('unused')
    },
    readPrevious: async (input) => {
      if (input.rootId === 'legacy') {
        return {
          rootId: 'legacy',
          tipId: null,
          recordedTipId: null,
          hasRecordedTip: false,
          branches: [
            {
              tipId: 'la',
              label: null,
              messageCount: 1,
              firstAt: '2026-12-15T00:00:00Z',
              lastAt: '2026-12-15T00:00:00Z',
              preview: 'Branch A',
              isRecordedTip: false,
            },
          ],
          messages: [],
        }
      }
      if (!input.cursor) {
        return {
          rootId: 'm1',
          tipId: 'm4',
          recordedTipId: 'm4',
          hasRecordedTip: true,
          branches: [],
          messages: page1Rows,
          nextCursor: '2',
        }
      }
      return {
        rootId: 'm1',
        tipId: 'm4',
        recordedTipId: 'm4',
        hasRecordedTip: true,
        branches: [],
        messages: page2Rows,
      }
    },
  }

  const page = (await handleMainSessionRequest(
    rt,
    {
      method: 'readPreviousMainConversation',
      input: { sessionId: 'hub-1', rootId: 'm1' },
    },
    ops,
  )) as PreviousMainConversationPage<Message>
  expect(page.messages).toHaveLength(2)
  expect(page.messages[1]?.tools?.[0]?.status).toBe('done')
  expect(page.messages[1]?.tools?.[0]?.output).toContain('file-contents')

  const nextPage = (await handleMainSessionRequest(
    rt,
    {
      method: 'readPreviousMainConversation',
      input: {
        sessionId: 'hub-1',
        rootId: 'm1',
        tipId: 'm4',
        cursor: page.nextCursor,
      },
    },
    ops,
  )) as PreviousMainConversationPage<Message>
  expect(nextPage.messages).toHaveLength(1)
  expect(nextPage.messages[0]?.nativePart).toMatchObject({ final: true })
  expect(nextPage.messages[0]?.durationMs).toBe(315)

  const legacy = (await handleMainSessionRequest(
    rt,
    {
      method: 'readPreviousMainConversation',
      input: { sessionId: 'hub-1', rootId: 'legacy' },
    },
    ops,
  )) as PreviousMainConversationPage<Message>
  expect(legacy.tipId).toBeNull()
  expect(legacy.hasRecordedTip).toBe(false)
  expect(legacy.messages).toEqual([])
})

test('Lark session_reset emits session_reset without clearing the group timeline', () => {
  const published: Event[] = []
  const session: Session = {
    channel: 'lark',
    sessionId: 'hub-lark',
    chatId: 'oc_1',
    chatKind: 'group',
    projectId: 'p-lark',
    task: '',
    state: 'done',
    requester: { id: 'lark', name: 'Lark' },
    updatedAt: '2026-12-16T10:00:00Z',
  }
  const event: RuntimeEvent = {
    seq: 10,
    sessionId: 'hub-lark',
    projectId: 'p-lark',
    timestamp: '2026-12-16T10:00:00Z',
    type: 'session_reset',
  }
  publishDesktopRuntimeEvent({
    event,
    info: { session, chatId: 'oc_1', channel: 'lark' },
    clientIdTracker: new DesktopClientIdTracker(),
    retryTimersBySession: new Map(),
    isDisposed: () => false,
    publish: (ev) => published.push(ev),
  })
  expect(
    published.some((e) => e.type === 'session_reset' && e.channel === 'lark'),
  ).toBe(true)
  expect(published.some((e) => e.type === 'local')).toBe(false)

  const timelineMsg: Message = {
    id: 'om_1',
    sessionId: 'hub-lark',
    role: 'user',
    text: 'Keep me in group timeline',
    createdAt: '2026-12-16T09:00:00Z',
  }
  const snap = {
    ...initialSnapshot,
    messages: { 'hub-lark': [timelineMsg] },
    statuses: { 'hub-lark': 'Running tool' },
    failures: { 'hub-lark': { message: 'Old failure' } },
  }
  const patch = applyLarkSessionResetState(snap, 'hub-lark')
  expect(patch.messages).toBeUndefined()
  expect(patch.statuses?.['hub-lark']).toBeUndefined()
  expect(patch.failures?.['hub-lark']).toBeUndefined()
})

test('built SDK and internal desktop-main-session share one WeakMap across daemon IPC and survive reconnect', async () => {
  const { desktopMainSession } = (await import(
    '../../../packages/vela/dist/daemon/desktop-main-session.js' as string
  )) as { desktopMainSession: (rt: VelaRuntime) => MainSessionOps }

  const dir = makeTempDir('vd-dist-')
  const server = await startDaemonServer({
    agentDir: dir,
    registerSignalHandlers: false,
    enableWebhooks: false,
    enableLark: false,
    defaultModel: createFauxModel({
      responses: [fauxText('Hello before reopen')],
    }),
  })
  cleanups.push(() => server.close('test'))

  const client = await connectRuntime({
    agentDir: dir,
    socketPath: server.socketPath,
    autoStart: false,
  })
  const project = await client.projects.create({ name: 'ReopenProj', cwd: dir })
  const hubId = project.hubSessionId!
  await client.prompt(hubId, { text: 'Persist before reopen' })
  await client.waitForIdle(hubId)

  const ops = desktopMainSession(client)
  const pre = (await handleMainSessionRequest(
    client,
    { method: 'mainSessionPreflight', sessionId: hubId },
    ops,
  )) as { fingerprint: string }
  await handleMainSessionRequest(
    client,
    {
      method: 'restartMainSession',
      sessionId: hubId,
      expectedFingerprint: pre.fingerprint,
    },
    ops,
  )
  await client.dispose()

  // Simulate Desktop reopen (new IPC client against same daemon)
  const reopened = await connectRuntime({
    agentDir: dir,
    socketPath: server.socketPath,
    autoStart: false,
  })
  cleanups.push(() => reopened.dispose())
  const ops2 = desktopMainSession(reopened)
  const list = (await handleMainSessionRequest(
    reopened,
    { method: 'listPreviousMainConversations', sessionId: hubId },
    ops2,
  )) as {
    isActiveEmpty: boolean
    latestResetAt: string | null
    conversations: Array<{ rootId: string }>
  }
  expect(list.isActiveEmpty).toBe(true)
  expect(list.latestResetAt).toBeTruthy()
  expect(list.conversations).toHaveLength(1)
  const page = (await handleMainSessionRequest(
    reopened,
    {
      method: 'readPreviousMainConversation',
      input: { sessionId: hubId, rootId: list.conversations[0]!.rootId },
    },
    ops2,
  )) as PreviousMainConversationPage<Message>
  expect(page.messages.map((m) => m.text)).toContain('Persist before reopen')
}, 15_000)

test('VelaSessionHost runs headless request dispatch and passive bridge without Electron', async () => {
  const dir = makeTempDir('vd-sh-')
  const published: Event[] = []
  let disposed = false
  let prefsSavedCount = 0
  const fakeRt = {
    agentDir: dir,
    settings: {
      get: async () => ({
        folder: dir,
        homeDir: dir,
        model: null,
        thinkingLevel: 'off',
        models: [],
        providers: [],
        lark: { enabled: false, chats: [] },
        larkEnv: { configured: false },
      }),
    },
    channels: {
      list: async () => [],
      subscribe: () => () => {},
    },
    events: {
      subscribe: () => () => {},
      subscribeDeltas: () => () => {},
    },
    sessions: {
      list: async () => [],
      get: async (id: string) => ({ id, name: 'Headless Session' }),
      getLiveState: async () => ({ durableThroughSeq: 0, liveTurn: null }),
      subscribeLiveState: () => () => {},
    },
    bindings: { list: async () => [] },
    projects: { list: async () => [] },
    models: async () => [
      { ref: 'openai/gpt-5', provider: 'openai', name: 'GPT-5' },
    ],
    dispose: async () => {},
  } as unknown as VelaRuntime

  const host = new VelaSessionHost({
    userDataDir: dir,
    initialPinnedWorkspaces: [],
    getRuntime: () => fakeRt,
    isDisconnected: () => false,
    isDisposed: () => disposed,
    isWindowFocused: () => true,
    getAppInfo: () => ({
      name: 'Vela',
      version: '0.0.0',
      platform: 'darwin',
      arch: 'arm64',
      electronVersion: '0.0.0',
      isPackaged: false,
    }),
    publish: (event) => published.push(event),
    readImage: async () => undefined,
    openExternalUrl: async () => {},
    revealFile: () => {},
    onPreferencesSaved: () => {
      prefsSavedCount += 1
    },
  })

  const unsub = host.bindSubscriptions(fakeRt)
  const settings = (await host.executeRequest(fakeRt, {
    method: 'settings',
  })) as { folder: string }
  expect(settings.folder).toBe(dir)
  expect(host.getLastRuntimeSettings()?.folder).toBe(dir)
  expect(await host.fetchSessionTitle('s-1')).toBe('Headless Session')
  expect(prefsSavedCount).toBe(0)
  expect(published).toEqual([])
  unsub()
  disposed = true
  host.clearCaches()

  const passive = VelaSessionHost.connectPassive({
    retryIntervalMs: 0,
    connectFn: async () =>
      ({ ...fakeRt, ready: async () => {} }) as VelaRuntime,
  })
  await passive.start()
  expect(passive.isConnected()).toBe(true)
  expect(await passive.fetchVelaSessionTitle('s-1')).toBe('Headless Session')
  await passive.dispose()
  expect(passive.isConnected()).toBe(false)
})
