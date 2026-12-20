import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type FakeDaemon,
  startFakeDaemon,
} from '@openartifactsai/harness-kit/testing'
import { OpenArtifactsClient } from '../src/main/artifacts/open-artifacts-client.ts'
import {
  createDesktopWakeHandlers,
  dispatchOpenArtifactsRequest,
  isAllowedShellUrl,
  isOpenArtifactsDisabled,
  isValidRemoteOrigin,
  type OpenArtifactsWakeRoute,
  validateOpenArtifactsRequest,
} from '../src/main/artifacts/open-artifacts-security.ts'
import type { HerdrSnapshot } from '../src/shared/herdr.ts'
import {
  buildVelaHostHello,
  formatHerdrOpenArtifactsSession,
  formatVelaOpenArtifactsSession,
  type OpenArtifactsEvent,
  parseOpenArtifactsSession,
} from '../src/shared/open-artifacts.ts'

async function waitFor<T>(
  predicate: () => T | null | undefined | false,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await Bun.sleep(15)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

describe('OpenArtifactsClient & security boundaries', () => {
  const clients: OpenArtifactsClient[] = []
  const daemons: FakeDaemon[] = []
  const tempDirs: string[] = []

  const trackClient = (client: OpenArtifactsClient) => {
    clients.push(client)
    return client
  }

  const trackDaemon = async (
    options?: Parameters<typeof startFakeDaemon>[0],
  ): Promise<FakeDaemon> => {
    const daemon = await startFakeDaemon(options)
    daemons.push(daemon)
    return daemon
  }

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.dispose()
    }
    while (daemons.length > 0) {
      await daemons.pop()!.close()
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('honors VELA_OPEN_ARTIFACTS disable sentinels without touching any daemon', async () => {
    const fake = await trackDaemon()
    for (const sentinel of ['off', 'disabled', '0', ' OFF ', 'Disabled']) {
      expect(isOpenArtifactsDisabled({ VELA_OPEN_ARTIFACTS: sentinel })).toBe(
        true,
      )
      const client = trackClient(
        new OpenArtifactsClient({
          home: fake.home,
          env: { VELA_OPEN_ARTIFACTS: sentinel },
        }),
      )
      const status = await client.start()
      expect(status).toEqual({
        state: 'disabled',
        version: null,
        daemonUrl: null,
        features: [],
        embedOrigins: [],
      })
      expect(await client.reconnect()).toEqual(status)
      expect(await client.listArtifacts()).toEqual([])
      await expect(client.view('open-artifacts://artifact/a1')).rejects.toThrow(
        /VELA_OPEN_ARTIFACTS/,
      )
      await expect(
        client.attachSession({ session: formatVelaOpenArtifactsSession('s1') }),
      ).rejects.toThrow(/VELA_OPEN_ARTIFACTS/)
      await client.dispose()
    }
    expect(fake.hellos).toHaveLength(0)
    expect(fake.connected).toBe(false)
  })

  test('degrades gracefully when offline with autoStart: false and connects once daemon appears', async () => {
    const isolatedHome = makeTempDir('vela-oa-empty-')
    const client = trackClient(
      new OpenArtifactsClient({
        home: isolatedHome,
        env: {},
        autoStart: false,
        reconnect: { minMs: 50, maxMs: 100 },
      }),
    )

    const initial = await client.start()
    expect(initial.state).toBe('offline')
    expect(initial.daemonUrl).toBeNull()
    expect(initial.version).toBeNull()
    await expect(
      client.view('open-artifacts://artifact/missing'),
    ).rejects.toThrow(/not connected/)

    const stillOffline = await client.reconnect()
    expect(stillOffline.state).toBe('offline')

    // Bring up a fake daemon in the exact same home and explicitly reconnect.
    const fake = await trackDaemon({
      home: isolatedHome,
      version: '0.32.1-test',
    })
    const connected = await client.reconnect()
    expect(connected.state).toBe('connected')
    expect(connected.version).toBe('0.32.1-test')
    expect(connected.daemonUrl).toBe(fake.url)
    expect(connected.embedOrigins).toContain(fake.url)
  })

  test('connects with Electron view-mode caps, reconnects on drop, and re-attaches sessions', async () => {
    const fake = await trackDaemon({ version: '0.32.1' })
    const events: OpenArtifactsEvent[] = []
    const client = trackClient(
      new OpenArtifactsClient({
        home: fake.home,
        env: {},
        reconnect: { minMs: 25, maxMs: 50 },
      }),
    )
    client.subscribe((event) => events.push(event))

    const status = await client.start()
    expect(status.state).toBe('connected')
    expect(fake.hellos).toHaveLength(1)
    expect(fake.hellos[0]!.harness).toBe('vela')
    expect(fake.hellos[0]!.caps?.open).toEqual({
      embed: 'view',
      origins: [],
      remote: 'ask',
    })

    const velaSession = formatVelaOpenArtifactsSession('proj-1')
    const herdrSession = formatHerdrOpenArtifactsSession('rohan/t7')
    const attachedVela = await client.attachSession(
      { session: velaSession, workspace: '/repo/vela' },
      { title: 'Main Chat', status: 'idle' },
    )
    expect(attachedVela.key).toBe(`vela:${velaSession}`)
    await client.attachSession(
      { session: herdrSession, workspace: '/repo/herdr' },
      { title: 'Claude Pane', status: 'running' },
    )
    await client.setSessionStatus({ session: velaSession }, 'running')
    expect(fake.sessions.size).toBe(2)

    // Drop the WebSocket and verify automatic reconnect + session re-attach.
    fake.drop()
    await waitFor(() =>
      events.some((e) => e.type === 'status' && e.status.state === 'offline'),
    )
    await waitFor(() => fake.hellos.length >= 2 && fake.connected)
    await waitFor(
      () =>
        fake.calls.filter(
          (call) => call.method === 'session.attach' && call.connection === 2,
        ).length === 2,
    )
    await waitFor(() => client.getStatusSync().state === 'connected')
    expect(fake.sessions.has(`vela:${velaSession}`)).toBe(true)
    expect(fake.sessions.has(`vela:${herdrSession}`)).toBe(true)
  })

  test('view.open returns ticketed embedUrl and enforces embedOrigins allowlist + fail-closed allowRemote', async () => {
    const fake = await trackDaemon()
    fake.setArtifact({
      id: 'deck-1',
      title: 'Architecture Deck',
      type: 'slides',
    })

    const client = trackClient(
      new OpenArtifactsClient({
        home: fake.home,
        env: {},
      }),
    )
    await client.start()

    const view = await client.view('open-artifacts://artifact/deck-1')
    expect(view.url).toBe('open-artifacts://artifact/deck-1')
    expect(view.viewUrl).toBe(`${fake.url}/a/deck-1`)
    expect(view.view).toBeTruthy()
    expect(view.embedUrl).toBe(`${fake.url}/a/deck-1?oa_view=${view.view}`)
    expect(view.title).toBe('Architecture Deck')

    // Fail-closed: remote open without explicit allowRemote approval MUST be rejected.
    const deniedOpen = await fake.open({
      url: 'open-artifacts://artifact/remote-1',
      view_url: `${fake.url}/a/remote-1`,
      remote: {
        type: 'remote-slides',
        origins: ['https://remote.example.com'],
      },
    })
    expect(deniedOpen).toEqual({ opened: false })

    // Untrusted shell origin outside embedOrigins() MUST be rejected even without remote flag.
    const evilOpen = await fake.open({
      url: 'open-artifacts://artifact/evil-1',
      view_url: 'https://evil.example.com/a/evil-1',
      embed_url: 'https://evil.example.com/a/evil-1?oa_view=abc',
    })
    expect(evilOpen).toEqual({ opened: false })
  })

  test('rejects view.open when daemon returns shell URL outside embedOrigins allowlist', async () => {
    const fake = await trackDaemon({
      handle: (method) => {
        if (method === 'view.open') {
          return {
            url: 'open-artifacts://artifact/spoof',
            view_url: 'http://127.0.0.1:1/a/spoof',
            embed_url: 'http://127.0.0.1:1/a/spoof?oa_view=ticket123',
            view: 'ticket123',
            title: 'Spoofed',
          }
        }
        return undefined
      },
    })
    const client = trackClient(
      new OpenArtifactsClient({ home: fake.home, env: {} }),
    )
    await client.start()

    await expect(
      client.view('open-artifacts://artifact/spoof'),
    ).rejects.toThrow(/embedOrigins allowlist/)
  })

  test('validates remote origins strictly and honors explicit allowRemote approval only', async () => {
    const fake = await trackDaemon()
    const asked: Array<{ origin: string; type: string; title?: string }> = []
    const openEvents: OpenArtifactsEvent[] = []
    const client = trackClient(
      new OpenArtifactsClient({
        home: fake.home,
        env: {},
        allowRemote: async (req) => {
          asked.push(req)
          return req.origin === 'https://approved.example.com'
        },
      }),
    )
    client.subscribe((event) => {
      if (event.type === 'open') openEvents.push(event)
    })
    await client.start()

    // Malformed / credentialed / javascript origins are rejected before reaching callback.
    expect(isValidRemoteOrigin('javascript:alert(1)')).toBe(false)
    expect(isValidRemoteOrigin('file:///etc/passwd')).toBe(false)
    expect(isValidRemoteOrigin('https://user:pass@evil.example.com')).toBe(
      false,
    )
    expect(isValidRemoteOrigin('https://evil.example.com/path')).toBe(false)
    expect(isValidRemoteOrigin('https://approved.example.com')).toBe(true)

    const badSchemeOpen = await fake.open({
      url: 'open-artifacts://artifact/bad-origin',
      view_url: `${fake.url}/a/bad-origin`,
      remote: { type: 'x', origins: ['javascript:alert(1)'] },
    })
    expect(badSchemeOpen).toEqual({ opened: false })
    expect(asked).toHaveLength(0)

    // Denied remote origin is rejected and not cached.
    const denied = await fake.open({
      url: 'open-artifacts://artifact/r1',
      view_url: `${fake.url}/a/r1`,
      title: 'Untrusted',
      remote: { type: 'slides', origins: ['https://untrusted.example.com'] },
    })
    expect(denied).toEqual({ opened: false })
    expect(asked).toHaveLength(1)

    // Explicitly approved remote origin succeeds when Shell URL stays on daemon allowlist.
    const allowed = await fake.open({
      url: 'open-artifacts://artifact/r2',
      view_url: `${fake.url}/a/r2`,
      embed_url: `${fake.url}/a/r2?oa_view=tk-remote`,
      view: 'tk-remote',
      title: 'Approved Remote',
      remote: { type: 'slides', origins: ['https://approved.example.com'] },
    })
    expect(allowed).toEqual({ opened: true })
    expect(openEvents).toHaveLength(1)

    // Remote entry in embed.origins is NEVER auto-trusted without allowRemote approval.
    const allowlist = {
      origins: [
        fake.url,
        'http://*.frame.localhost:4123',
        'https://unapproved-remote.example.com',
      ],
      entries: [
        { origin: fake.url, kind: 'daemon' as const, remote: false },
        {
          pattern: 'http://*.frame.localhost:4123',
          kind: 'frame' as const,
          remote: false,
        },
        {
          origin: 'https://unapproved-remote.example.com',
          kind: 'url' as const,
          remote: true,
        },
      ],
    }
    expect(isAllowedShellUrl(`${fake.url}/a/1`, allowlist, new Set())).toBe(
      true,
    )
    expect(
      isAllowedShellUrl(
        'http://art1.frame.localhost:4123/index.html',
        allowlist,
        new Set(),
      ),
    ).toBe(true)
    expect(
      isAllowedShellUrl(
        'http://frame.localhost:4123/index.html',
        allowlist,
        new Set(),
      ),
    ).toBe(false)
    expect(
      isAllowedShellUrl(
        'https://unapproved-remote.example.com/page',
        allowlist,
        new Set(),
      ),
    ).toBe(false)
    expect(
      isAllowedShellUrl(
        'https://unapproved-remote.example.com/page',
        allowlist,
        new Set(['https://unapproved-remote.example.com']),
      ),
    ).toBe(true)
  })

  test('bridges shell.event <-> shell.command: host_hello, toolbar hide, theme sync, comment_summon, open_browser', async () => {
    const fake = await trackDaemon()
    fake.setArtifact({
      id: 'board-1',
      title: 'Design Board',
      type: 'whiteboard',
    })
    const browserOpens: string[] = []
    const externalOpens: string[] = []
    const shellEvents: OpenArtifactsEvent[] = []

    const client = trackClient(
      new OpenArtifactsClient({
        home: fake.home,
        env: {},
        initialTheme: { scheme: 'light', accent: '#2b6369' },
        onOpenBrowser: (url) => {
          browserOpens.push(url)
        },
        onOpenExternal: (url) => {
          externalOpens.push(url)
        },
      }),
    )
    client.subscribe((event) => {
      if (event.type === 'shell') shellEvents.push(event)
    })
    await client.start()

    const opened = await client.view('open-artifacts://artifact/board-1')
    const viewTicket = opened.view!

    // Shell says hello -> adapter automatically replies with host_hello (toolbar, switcher, browser, theme).
    await fake.shellEvent(viewTicket, {
      openArtifacts: 'shell_hello',
      version: '0.32.1',
      protocol: 1,
      artifact: 'open-artifacts://artifact/board-1',
      id: 'board-1',
      title: 'Design Board',
      type: 'whiteboard',
    })
    await waitFor(() => fake.shellCommands.length >= 1)
    expect(fake.shellCommands[0]).toEqual({
      view: viewTicket,
      command: buildVelaHostHello({ scheme: 'light', accent: '#2b6369' }),
    })

    // Live Vela theme change broadcasts updated host_hello to active views.
    await client.setTheme({ scheme: 'dark', accent: '#0071E3' })
    await waitFor(() => fake.shellCommands.length >= 2)
    expect(fake.shellCommands[1]).toEqual({
      view: viewTicket,
      command: buildVelaHostHello({ scheme: 'dark', accent: '#0071e3' }),
    })

    // Explicit shell.command (goto + custom host_hello) travels over daemon WS.
    await client.sendShellCommand(viewTicket, {
      openArtifacts: 'goto',
      hash: '#element=hero',
    })
    expect(fake.shellCommands.at(-1)).toEqual({
      view: viewTicket,
      command: { openArtifacts: 'goto', hash: '#element=hero' },
    })

    // comment_summon forwards to renderer listeners.
    await fake.shellEvent(viewTicket, {
      openArtifacts: 'comment_summon',
      text: 'Align these two cards',
    })
    await waitFor(() =>
      shellEvents.some(
        (e) => e.type === 'shell' && e.event.openArtifacts === 'comment_summon',
      ),
    )

    // open_browser allows daemon URL and drops untrusted origin.
    await fake.shellEvent(viewTicket, {
      openArtifacts: 'open_browser',
      url: `${fake.url}/a/board-1#element=hero`,
    })
    await fake.shellEvent(viewTicket, {
      openArtifacts: 'open_browser',
      url: 'https://phishing.example.com/a/board-1',
    })
    await waitFor(() => browserOpens.length === 1)
    expect(browserOpens).toEqual([`${fake.url}/a/board-1#element=hero`])

    // open_external allows https and drops javascript/file schemes.
    await fake.shellEvent(viewTicket, {
      openArtifacts: 'open_external',
      url: 'https://docs.example.com/guide',
    })
    await fake.shellEvent(viewTicket, {
      openArtifacts: 'open_external',
      url: 'javascript:alert(1)',
    })
    await fake.shellEvent(viewTicket, {
      openArtifacts: 'open_external',
      url: 'file:///etc/passwd',
    })
    await waitFor(() => externalOpens.length === 1)
    expect(externalOpens).toEqual(['https://docs.example.com/guide'])
  })

  test('getContext returns turn-time user message prompt block and empty string when unset', async () => {
    const fake = await trackDaemon()
    fake.setArtifact({ id: 'deck-ctx', title: 'Pitch Deck', type: 'slides' })
    const client = trackClient(
      new OpenArtifactsClient({ home: fake.home, env: {} }),
    )
    await client.start()

    const empty = await client.getContext('open-artifacts://artifact/deck-ctx')
    expect(empty.promptBlock).toBe('')
    expect(empty.changed).toBe(false)

    fake.setContext('deck-ctx', {
      at: '2026-12-20T12:00:00Z',
      context: { slide: 3, selected: ['heading-1'] },
      changed: true,
    })
    const populated = await client.getContext(
      'open-artifacts://artifact/deck-ctx',
      { session: formatVelaOpenArtifactsSession('s1') },
    )
    expect(populated.changed).toBe(true)
    expect(populated.promptBlock).toContain('Open Artifacts page context:')
    expect(populated.promptBlock).toContain(
      'Artifact: open-artifacts://artifact/deck-ctx',
    )
    expect(populated.promptBlock).toContain('Place: "3"')
    expect(populated.promptBlock).toContain('"heading-1"')
  })

  test('routes wakes cleanly to Vela Project sessions and Herdr terminals with trust guards', async () => {
    const fake = await trackDaemon()
    const velaWakes: Array<{
      sessionId: string
      text: string
      route: OpenArtifactsWakeRoute
    }> = []
    const herdrWakes: Array<{
      address: string
      text: string
      route: OpenArtifactsWakeRoute
    }> = []

    const client = trackClient(
      new OpenArtifactsClient({
        home: fake.home,
        env: {},
        onWakeVelaSession: (sessionId, text, route) => {
          velaWakes.push({ sessionId, text, route })
          return 'resumed'
        },
        onWakeHerdrTerminal: (address, text, route) => {
          herdrWakes.push({ address, text, route })
          return 'delivered'
        },
      }),
    )
    await client.start()

    const velaKey = formatVelaOpenArtifactsSession('sess-42')
    const herdrKey = formatHerdrOpenArtifactsSession('rohan/t7')
    expect(parseOpenArtifactsSession(velaKey)).toEqual({
      kind: 'vela',
      sessionId: 'sess-42',
    })
    expect(parseOpenArtifactsSession(herdrKey)).toEqual({
      kind: 'herdr',
      address: 'rohan/t7',
    })
    expect(parseOpenArtifactsSession('unknown:foo')).toBeNull()

    await client.attachSession({ session: velaKey, workspace: '/repo/vela' })
    await client.attachSession({ session: herdrKey, workspace: '/repo/herdr' })

    const velaRes = await fake.wake({
      session: velaKey,
      workspace: '/repo/vela',
      text: 'Make slide 2 punchier',
    })
    expect(velaRes).toEqual({ status: 'resumed' })
    expect(velaWakes).toHaveLength(1)
    expect(velaWakes[0]!.sessionId).toBe('sess-42')
    expect(velaWakes[0]!.route.isOwner).toBe(true)

    const herdrRes = await fake.wake({
      session: herdrKey,
      workspace: '/repo/herdr',
      text: 'Fix bar chart labels',
    })
    expect(herdrRes).toEqual({ status: 'delivered' })
    expect(herdrWakes).toHaveLength(1)
    expect(herdrWakes[0]!.address).toBe('rohan/t7')

    // Unique workspace match when daemon sends session: null routes to owner and reports session key.
    const byWorkspace = await fake.wake({
      session: null,
      workspace: '/repo/vela/',
      text: 'Update chart title',
    })
    expect(byWorkspace).toEqual({ status: 'resumed', session: velaKey })

    // Unknown session fails cleanly.
    const unknown = await fake.wake({
      session: 'other:999',
      text: 'Should not route',
    })
    expect(unknown).toEqual({ status: 'failed' })

    // Verify desktop wake handler trust guards (non-owner + blocked Herdr terminal).
    const submittedVela: string[] = []
    const sentHerdr: string[] = []
    let herdrState: 'idle' | 'blocked' | 'exited' = 'idle'
    const desktopHandlers = createDesktopWakeHandlers({
      submitVelaSession: async (sessionId, text) => {
        submittedVela.push(`${sessionId}:${text}`)
        return 'resumed'
      },
      getHerdrClient: () => ({
        getSnapshot: () =>
          ({
            connection: 'connected',
            terminals: [
              {
                address: 't1',
                state: herdrState === 'exited' ? 'exited' : 'running',
                status:
                  herdrState === 'blocked'
                    ? { state: 'blocked' }
                    : { state: 'idle' },
              },
            ],
          }) as unknown as HerdrSnapshot,
        send: async (terminal, text) => {
          sentHerdr.push(`${terminal}:${text}`)
          return { turn: 1, started: true, status: 'working' }
        },
      }),
    })

    const collaboratorRoute: OpenArtifactsWakeRoute = {
      rawSession: velaKey,
      workspace: '/repo/vela',
      artifact: 'open-artifacts://artifact/a1',
      artifactId: 'a1',
      title: 'Shared Deck',
      viewUrl: `${fake.url}/a/a1`,
      reason: 'comment',
      from: { kind: 'collaborator', name: 'Guest', role: 'editor' },
      summary: 'Guest comment',
      isOwner: false,
    }
    expect(
      await desktopHandlers.onWakeVelaSession(
        'sess-42',
        'Untrusted collaborator prompt',
        collaboratorRoute,
      ),
    ).toBe('failed')
    expect(
      await desktopHandlers.onWakeHerdrTerminal(
        't1',
        'Untrusted collaborator prompt',
        collaboratorRoute,
      ),
    ).toBe('failed')
    expect(submittedVela).toHaveLength(0)
    expect(sentHerdr).toHaveLength(0)

    const ownerRoute: OpenArtifactsWakeRoute = {
      ...collaboratorRoute,
      from: { kind: 'owner' },
      isOwner: true,
    }
    herdrState = 'blocked'
    expect(
      await desktopHandlers.onWakeHerdrTerminal('t1', 'Hi', ownerRoute),
    ).toBe('failed')
    expect(sentHerdr).toHaveLength(0)

    herdrState = 'idle'
    expect(
      await desktopHandlers.onWakeHerdrTerminal('t1', 'Hi', ownerRoute),
    ).toBe('resumed')
    expect(
      await desktopHandlers.onWakeVelaSession('sess-42', 'Hi', ownerRoute),
    ).toBe('resumed')
    expect(sentHerdr).toEqual(['t1:Hi'])
    expect(submittedVela).toEqual(['sess-42:Hi'])
  })

  test('fans out artifacts/changed events and filters listArtifacts by session and workspace', async () => {
    const fake = await trackDaemon()
    const reports: OpenArtifactsEvent[] = []
    const client = trackClient(
      new OpenArtifactsClient({ home: fake.home, env: {} }),
    )
    client.subscribe((event) => {
      if (event.type === 'artifact') reports.push(event)
    })
    await client.start()

    const sessionA = formatVelaOpenArtifactsSession('s-a')
    const sessionB = formatHerdrOpenArtifactsSession('t-b')
    fake.setArtifact({
      id: 'art-a',
      title: 'Deck A',
      type: 'slides',
      updatedAt: '2026-12-20T10:00:00Z',
      owner: {
        harness: 'vela',
        session: sessionA,
        workspace: '/work/repo-a/subdir',
        live: true,
        status: 'idle',
      },
    })
    fake.setArtifact({
      id: 'art-b',
      title: 'Sheet B',
      type: 'sheets',
      updatedAt: '2026-12-20T11:00:00Z',
      owner: {
        harness: 'vela',
        session: sessionB,
        workspace: '/work/repo-b',
        live: true,
        status: 'idle',
      },
    })

    fake.emit({
      type: 'artifacts/changed',
      id: 'art-a',
      author: 'agent',
      paths: ['slides.json'],
    })
    fake.emit({
      type: 'artifacts/changed',
      id: 'art-b',
      author: 'agent',
    })

    await waitFor(() => reports.length === 2)
    const all = await client.listArtifacts()
    expect(all.map((card) => card.id)).toEqual(['art-b', 'art-a'])
    expect(
      (await client.listArtifacts({ session: sessionA })).map((c) => c.id),
    ).toEqual(['art-a'])
    expect(
      (await client.listArtifacts({ workspace: '/work/repo-a' })).map(
        (c) => c.id,
      ),
    ).toEqual(['art-a'])

    // Removal updates cache and fans out `removed`.
    fake.removeArtifact('art-a')
    fake.emit({ type: 'artifacts/changed', id: 'art-a', removed: true })
    await waitFor(() => reports.length === 3)
    const removed = reports[2]!
    expect(removed.type === 'artifact' && removed.report.change).toBe('removed')
    expect((await client.listArtifacts()).map((c) => c.id)).toEqual(['art-b'])
  })

  test('validates IPC requests strictly and dispatches end-to-end', async () => {
    const fake = await trackDaemon()
    fake.setArtifact({ id: 'ipc-1', title: 'IPC Deck', type: 'slides' })
    const client = trackClient(
      new OpenArtifactsClient({ home: fake.home, env: {} }),
    )
    await client.start()

    const status = await dispatchOpenArtifactsRequest(client, {
      method: 'getStatus',
    })
    expect((status as { state: string }).state).toBe('connected')

    const viewed = await dispatchOpenArtifactsRequest(client, {
      method: 'view',
      url: 'open-artifacts://artifact/ipc-1',
    })
    expect((viewed as { embedUrl: string }).embedUrl).toContain('?oa_view=')

    // Validation rejections
    expect(() => validateOpenArtifactsRequest(null)).toThrow()
    expect(() =>
      validateOpenArtifactsRequest({ method: 'unknownMethod' }),
    ).toThrow(/Unsupported/)
    expect(() =>
      validateOpenArtifactsRequest({
        method: 'view',
        url: 'open-artifacts://artifact/a1\u0000',
      }),
    ).toThrow(/control characters/)
    expect(() =>
      validateOpenArtifactsRequest({
        method: 'attachSession',
        caller: {},
      }),
    ).toThrow(/session or workspace/)
    expect(() =>
      validateOpenArtifactsRequest({
        method: 'setSessionStatus',
        caller: { session: 'vela:s1' },
        status: 'bogus',
      }),
    ).toThrow(/"idle" or "running"/)
    expect(() =>
      validateOpenArtifactsRequest({
        method: 'setTheme',
        theme: { scheme: 'dark', accent: 'not-a-hex' },
      }),
    ).toThrow(/#rrggbb/)
    expect(() =>
      validateOpenArtifactsRequest({
        method: 'sendShellCommand',
        view: 'tk1',
        command: { openArtifacts: 'exec_shell' },
      }),
    ).toThrow(/Unsupported shell command/)
  })

  test('dispose() detaches sessions cleanly, closes WebSocket, and is idempotent', async () => {
    const fake = await trackDaemon()
    const client = trackClient(
      new OpenArtifactsClient({ home: fake.home, env: {} }),
    )
    await client.start()
    const key = formatVelaOpenArtifactsSession('cleanup-1')
    await client.attachSession({ session: key, workspace: '/tmp/ws' })
    expect(fake.sessions.has(`vela:${key}`)).toBe(true)

    await client.dispose()
    await client.dispose()

    expect(fake.sessions.has(`vela:${key}`)).toBe(false)
    await waitFor(() => !fake.connected)
    await expect(client.reconnect()).rejects.toThrow(/disposed/)
    await expect(client.view('open-artifacts://artifact/any')).rejects.toThrow(
      /disposed/,
    )

    // Disposing mid-start must not leave a live connection behind.
    const racing = trackClient(
      new OpenArtifactsClient({ home: fake.home, env: {} }),
    )
    const startPromise = racing.start()
    await racing.dispose()
    await startPromise
    await waitFor(() => !fake.connected)
    expect(racing.getStatusSync().state).not.toBe('connected')
  })
})
