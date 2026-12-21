import { afterEach, describe, expect, test } from 'bun:test'
import {
  type FakeDaemon,
  startFakeDaemon,
} from '@openartifactsai/harness-kit/testing'
import { shouldAllowFrameNavigation } from '../src/main/artifacts/handler.ts'
import { OpenArtifactsClient } from '../src/main/artifacts/open-artifacts-client.ts'
import { createDesktopWakeHandlers } from '../src/main/artifacts/open-artifacts-mappers.ts'
import {
  dispatchOpenArtifactsRequest,
  isAllowedOpenArtifactsSubframeUrl,
  isAllowedShellUrl,
  isValidRemoteOrigin,
  MAX_WAKE_TEXT_BYTES,
  type OpenArtifactsWakeRoute,
  validateOpenArtifactsRequest,
  validateWakeText,
} from '../src/main/artifacts/open-artifacts-security.ts'
import type { HerdrSnapshot } from '../src/shared/herdr.ts'
import {
  formatHerdrOpenArtifactsSession,
  formatVelaOpenArtifactsSession,
  type OpenArtifactsEvent,
  parseOpenArtifactsSession,
} from '../src/shared/open-artifacts.ts'

describe('OpenArtifacts security boundaries, wake sanitization, and IPC validation', () => {
  const clients: OpenArtifactsClient[] = []
  const daemons: FakeDaemon[] = []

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

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.dispose()
    }
    while (daemons.length > 0) {
      await daemons.pop()!.close()
    }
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

  test('rejects empty, oversized, NUL, Ctrl-C/Ctrl-D, ANSI/OSC, and C1 control wake payloads', async () => {
    // Pure validator checks.
    expect(validateWakeText('')).toBeNull()
    expect(validateWakeText('   \t\r\n  ')).toBeNull()
    expect(validateWakeText('a'.repeat(MAX_WAKE_TEXT_BYTES + 1))).toBeNull()
    expect(validateWakeText('hello\u0000world')).toBeNull()
    expect(validateWakeText('abort\u0003now')).toBeNull()
    expect(validateWakeText('eof\u0004now')).toBeNull()
    expect(validateWakeText('\u001b]52;c;SGVsbG8=\u0007')).toBeNull()
    expect(validateWakeText('\u001b[31mred\u001b[0m')).toBeNull()
    expect(validateWakeText('clear\u009b2J')).toBeNull()
    expect(validateWakeText('osc\u009d52;c;abc')).toBeNull()
    expect(validateWakeText('Line 1\n\tLine 2\r\n中文 ✅')).toBe(
      'Line 1\n\tLine 2\r\n中文 ✅',
    )

    // End-to-end rejection through fake daemon wake.deliver (callbacks must NEVER run).
    const fake = await trackDaemon()
    const delivered: string[] = []
    const client = trackClient(
      new OpenArtifactsClient({
        home: fake.home,
        env: {},
        onWakeVelaSession: (_id, text) => {
          delivered.push(text)
          return 'resumed'
        },
        onWakeHerdrTerminal: (_addr, text) => {
          delivered.push(text)
          return 'delivered'
        },
      }),
    )
    await client.start()

    const herdrKey = formatHerdrOpenArtifactsSession('t1')
    const velaKey = formatVelaOpenArtifactsSession('s1')
    await client.attachSession({ session: herdrKey, workspace: '/repo/h' })
    await client.attachSession({ session: velaKey, workspace: '/repo/v' })

    const maliciousPayloads = [
      '',
      '   \n\t ',
      'x'.repeat(MAX_WAKE_TEXT_BYTES + 10),
      'null\u0000byte',
      'interrupt\u0003',
      'eof\u0004',
      '\u001b]52;c;cHduZWQ=\u0007',
      '\u001b[2J\u001b[H',
      'c1-csi\u009b2J',
    ]
    for (const payload of maliciousPayloads) {
      expect(await fake.wake({ session: herdrKey, text: payload })).toEqual({
        status: 'failed',
      })
      expect(await fake.wake({ session: velaKey, text: payload })).toEqual({
        status: 'failed',
      })
    }
    expect(delivered).toHaveLength(0)

    // Clean multiline wake still delivers normally.
    const validText = 'Update slide 2:\n\t- Fix contrast\n\t- Keep paper tone'
    expect(await fake.wake({ session: herdrKey, text: validText })).toEqual({
      status: 'delivered',
    })
    expect(delivered).toEqual([validText])
  })

  test('routes wakes to Vela Project sessions and real Herdr live/finished/blocked states with trust guards', async () => {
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

    // Production desktop wake handlers: real Herdr states (`live` / `finished`, `finished_ms`, `blocked`) + owner check.
    const submittedVela: string[] = []
    const sentHerdr: string[] = []
    let terminalState: {
      state: 'live' | 'finished'
      finished_ms: number | null
      statusState: 'idle' | 'working' | 'blocked'
    } = { state: 'live', finished_ms: null, statusState: 'idle' }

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
                state: terminalState.state,
                finished_ms: terminalState.finished_ms,
                status: { state: terminalState.statusState },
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

    // Finished terminal (`state: 'finished'`, `finished_ms: 12345`) MUST be rejected.
    terminalState = {
      state: 'finished',
      finished_ms: 12345,
      statusState: 'idle',
    }
    expect(
      await desktopHandlers.onWakeHerdrTerminal('t1', 'Hi', ownerRoute),
    ).toBe('failed')

    // Terminal with non-null `finished_ms` MUST be rejected even if state says `live`.
    terminalState = { state: 'live', finished_ms: 12345, statusState: 'idle' }
    expect(
      await desktopHandlers.onWakeHerdrTerminal('t1', 'Hi', ownerRoute),
    ).toBe('failed')

    // Blocked live terminal MUST be rejected.
    terminalState = { state: 'live', finished_ms: null, statusState: 'blocked' }
    expect(
      await desktopHandlers.onWakeHerdrTerminal('t1', 'Hi', ownerRoute),
    ).toBe('failed')

    // Control-bearing text is also rejected directly at desktop handlers.
    terminalState = { state: 'live', finished_ms: null, statusState: 'idle' }
    expect(
      await desktopHandlers.onWakeHerdrTerminal(
        't1',
        'bad\u001b]52;c;abc\u0007',
        ownerRoute,
      ),
    ).toBe('failed')
    expect(
      await desktopHandlers.onWakeVelaSession(
        'sess-42',
        'bad\u0003ctrl-c',
        ownerRoute,
      ),
    ).toBe('failed')
    expect(sentHerdr).toHaveLength(0)
    expect(submittedVela).toHaveLength(0)

    // Live unblocked terminal + valid owner text succeeds.
    expect(
      await desktopHandlers.onWakeHerdrTerminal('t1', 'Hi', ownerRoute),
    ).toBe('resumed')
    expect(
      await desktopHandlers.onWakeVelaSession('sess-42', 'Hi', ownerRoute),
    ).toBe('resumed')
    expect(sentHerdr).toEqual(['t1:Hi'])
    expect(submittedVela).toEqual(['sess-42:Hi'])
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

  test('authorizes nested Open Artifacts type/frame subframes while strictly confining vela-artifact:// and blocking other ports (#1103)', () => {
    const daemonOrigin = 'http://127.0.0.1:4800'
    const initialAllowlist = {
      origins: [daemonOrigin],
      entries: [
        { origin: daemonOrigin, kind: 'daemon' as const, remote: false },
      ],
    }
    const expandedAllowlist = {
      origins: [
        daemonOrigin,
        'http://127.0.0.1:61758',
        'http://*.frame.localhost:61758',
        'http://slides.type.localhost:4800',
        'http://*.frame.localhost:4800',
      ],
      entries: [
        { origin: daemonOrigin, kind: 'daemon' as const, remote: false },
        {
          origin: 'http://127.0.0.1:61758',
          kind: 'server' as const,
          remote: false,
        },
        {
          pattern: 'http://*.frame.localhost:61758',
          kind: 'frame' as const,
          remote: false,
        },
        {
          origin: 'http://slides.type.localhost:4800',
          kind: 'server' as const,
          remote: false,
        },
        {
          pattern: 'http://*.frame.localhost:4800',
          kind: 'frame' as const,
          remote: false,
        },
      ],
    }

    const allowWith = (allowlist: typeof initialAllowlist | null) => ({
      allowOpenArtifactsFrame: (
        input: Parameters<typeof shouldAllowFrameNavigation>[0],
      ) =>
        isAllowedOpenArtifactsSubframeUrl(
          input.url,
          input,
          allowlist,
          new Set(),
          allowlist ? daemonOrigin : null,
        ),
    })

    // Shell iframe mounts nested slides.type.localhost:<daemonPort> even BEFORE async embed/origins arrives.
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://slides.type.localhost:4800/slides/abc123/',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: '',
          initiatorUrl: 'http://127.0.0.1:4800/a/art_1',
          parentFrameUrl: 'http://127.0.0.1:4800/a/art_1',
        },
        allowWith(initialAllowlist),
      ),
    ).toBe(true)

    // Nested frame.localhost:<daemonPort> and dynamically advertised server ports are allowed inside Shell.
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://art1.frame.localhost:4800/index.html',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: '',
          initiatorUrl: 'http://slides.type.localhost:4800/slides/abc123/',
          parentFrameUrl: 'http://slides.type.localhost:4800/slides/abc123/',
        },
        allowWith(initialAllowlist),
      ),
    ).toBe(true)
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://art1.frame.localhost:61758/index.html',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: '',
          initiatorUrl: 'http://127.0.0.1:4800/a/art_1',
          parentFrameUrl: 'http://127.0.0.1:4800/a/art_1',
        },
        allowWith(expandedAllowlist),
      ),
    ).toBe(true)

    // CRITICAL: untrusted vela-artifact://<token> iframe MUST NEVER navigate itself or a child frame
    // to the Open Artifacts daemon or *.type.localhost / *.frame.localhost.
    const sandboxOrigin =
      'vela-artifact://0123456789abcdef0123456789abcdef/index.html'
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://slides.type.localhost:4800/slides/abc123/',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: sandboxOrigin,
          initiatorUrl: sandboxOrigin,
          parentFrameUrl: null,
        },
        allowWith(expandedAllowlist),
      ),
    ).toBe(false)
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://127.0.0.1:4800/a/art_1',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: '',
          initiatorUrl: sandboxOrigin,
          parentFrameUrl: sandboxOrigin,
        },
        allowWith(expandedAllowlist),
      ),
    ).toBe(false)

    // Shell MUST NOT navigate to other local ports (Vela bridge/daemon/Magpie), external hosts, or file://.
    for (const forbidden of [
      'http://127.0.0.1:8787/',
      'http://127.0.0.1:4747/',
      'http://slides.type.localhost:4747/',
      'http://evil.localhost:4800/',
      'https://evil.example.com/',
      'file:///etc/passwd',
    ]) {
      expect(
        shouldAllowFrameNavigation(
          {
            url: forbidden,
            isMainFrame: false,
            isInitiatedByMainFrame: false,
            frameUrl: '',
            initiatorUrl: 'http://127.0.0.1:4800/a/art_1',
            parentFrameUrl: 'http://127.0.0.1:4800/a/art_1',
          },
          allowWith(expandedAllowlist),
        ),
      ).toBe(false)
    }

    // Disconnected/missing allowlist fails closed.
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://slides.type.localhost:4800/slides/abc123/',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: '',
          initiatorUrl: 'http://127.0.0.1:4800/a/art_1',
          parentFrameUrl: 'http://127.0.0.1:4800/a/art_1',
        },
        allowWith(null),
      ),
    ).toBe(false)

    // Control characters, initiator-less/all-blank context, about:blank grandchild, and
    // approved remote origins from untrusted vela-artifact:// MUST all be rejected.
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://slides.type.localhost:4800/slides/abc\n123/',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: '',
          initiatorUrl: 'http://127.0.0.1:4800/a/art_1',
          parentFrameUrl: 'http://127.0.0.1:4800/a/art_1',
        },
        allowWith(expandedAllowlist),
      ),
    ).toBe(false)
    expect(
      shouldAllowFrameNavigation(
        {
          url: 'http://slides.type.localhost:4800/slides/abc/',
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: 'about:blank',
          initiatorUrl: '',
          parentFrameUrl: null,
        },
        allowWith(expandedAllowlist),
      ),
    ).toBe(false)
    expect(
      isAllowedOpenArtifactsSubframeUrl(
        'https://approved.example.com/page',
        {
          isInitiatedByMainFrame: false,
          frameUrl: sandboxOrigin,
          initiatorUrl: sandboxOrigin,
          parentFrameUrl: null,
        },
        {
          origins: ['https://approved.example.com'],
          entries: [
            {
              origin: 'https://approved.example.com',
              kind: 'url',
              remote: true,
            },
          ],
        },
        new Set(['https://approved.example.com']),
        daemonOrigin,
      ),
    ).toBe(false)
  })

  test('routes external-engine wake payloads via exact unique workspace fallback only while rejecting ancestor paths, malformed tokens, and invalid nativeBinding (#1103, #1112)', async () => {
    const fake = await trackDaemon()
    const delivered: Array<{ address: string; text: string }> = []
    const client = trackClient(
      new OpenArtifactsClient({
        home: fake.home,
        env: {},
        onWakeHerdrTerminal: (address, text) => {
          delivered.push({ address, text })
          return 'delivered'
        },
      }),
    )
    await client.start()
    await client.attachSession({
      session: formatHerdrOpenArtifactsSession('t1'),
      workspace: '/repo/vela',
    })

    // Exact workspace match falls back cleanly when uniquely attached.
    const extWake = await fake.wake({
      session: '95e5fe04-646e-44d1-866f-a04ab3060c45',
      workspace: '/repo/vela',
      text: '[Artifact comment sent to agent] Split slide 3 into two slides',
    })
    expect(extWake).toEqual({ status: 'delivered', session: 'herdr:t1' })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.address).toBe('t1')

    // Ancestor workspace (`cwd = /Users/glows777`) MUST NOT hijack wakes from nested repos.
    await client.attachSession({
      session: formatHerdrOpenArtifactsSession('t13d'),
      workspace: '/Users/glows777',
    })
    const ancestorWake = await fake.wake({
      session: null,
      workspace: '/Users/glows777/codes/wcg/Vela',
      text: 'Must never wake home-cwd terminal',
    })
    expect(ancestorWake).toEqual({ status: 'failed' })
    expect(delivered).toHaveLength(1)

    // Malformed Vela/Herdr session tokens still fail closed without falling back to workspace.
    for (const bad of ['vela:', 'herdr:']) {
      const res = await fake.wake({
        session: bad,
        workspace: '/repo/vela',
        text: 'Should be rejected',
      })
      expect(res).toEqual({ status: 'failed' })
    }

    // Ambiguous two-session match on the same workspace fails closed.
    await client.attachSession({
      session: formatHerdrOpenArtifactsSession('t2'),
      workspace: '/repo/vela',
    })
    const ambiguous = await fake.wake({
      session: '95e5fe04-646e-44d1-866f-a04ab3060c45',
      workspace: '/repo/vela',
      text: 'Ambiguous wake',
    })
    expect(ambiguous).toEqual({ status: 'failed' })
    expect(delivered).toHaveLength(1)

    // IPC validation enforces allowlisted nativeBinding harnesses and rejects injection/control chars.
    expect(
      validateOpenArtifactsRequest({
        method: 'attachSession',
        caller: {
          session: 'herdr:t1',
          workspace: '/repo/vela',
          nativeBinding: { harness: 'claude-code', sessionId: 'uuid-123' },
        },
      }),
    ).toEqual({
      method: 'attachSession',
      caller: {
        session: 'herdr:t1',
        workspace: '/repo/vela',
        nativeBinding: { harness: 'claude-code', sessionId: 'uuid-123' },
      },
    })
    for (const badBinding of [
      { harness: 'cursor', sessionId: 'uuid-123' },
      { harness: '../evil', sessionId: 'uuid-123' },
      { harness: 'claude-code', sessionId: '' },
      { harness: 'claude-code', sessionId: '   ' },
      { harness: 'claude-code', sessionId: 'bad\nid' },
    ]) {
      expect(() =>
        validateOpenArtifactsRequest({
          method: 'attachSession',
          caller: { session: 'herdr:t1', nativeBinding: badBinding },
        }),
      ).toThrow()
    }
  })
})
