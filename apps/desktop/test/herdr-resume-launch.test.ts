import { afterEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON } from '../src/main/herdr/adapters/claude/telemetry-hook.ts'
import { getHerdrEngineAdapter } from '../src/main/herdr/adapters/registry.ts'
import { listCandidates } from '../src/main/herdr/binding.ts'
import { VELA_DESKTOP_HOST_CONTEXT } from '../src/main/herdr/host-context.ts'
import { prepareRunParams } from '../src/main/herdr/model.ts'
import {
  encodeClaudeCwd,
  encodePiCwd,
  readLocalFileNoFollow,
} from '../src/main/herdr/parsers/normalize.ts'
import type {
  SessionBinding,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import {
  type ResumeTerminalClient,
  resumeHerdrTerminal,
} from '../src/main/herdr/resume-terminal.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import {
  buildAppPaletteItems,
  resumeHerdrAgentFromPalette,
} from '../src/renderer/frame/app-palette.ts'
import { formatBindCandidateDisplay } from '../src/renderer/herdr/herdr-bind-banner.tsx'
import { HerdrFinishedBar } from '../src/renderer/herdr/herdr-finished-bar.tsx'
import { applyLocalePreference } from '../src/renderer/i18n.tsx'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrAppDoc,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import { hasResumableHerdrSession } from '../src/shared/herdr-resume.ts'

const UUID_CODEX = '11111111-2222-4333-8444-555555555551'
const UUID_CLAUDE = '22222222-3333-4444-8555-666666666662'
const UUID_AGY = '33333333-4444-4555-8666-777777777773'
const UUID_PI = '44444444-5555-4666-8777-888888888884'
const UUID_ALT = '55555555-6666-4777-8888-999999999995'

const tempDirs: string[] = []
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-resume-test-'))
  tempDirs.push(dir)
  return dir
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  'window',
)

afterEach(() => {
  applyLocalePreference('en', 'en', false)
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor)
  } else {
    Reflect.deleteProperty(globalThis, 'window')
  }
})

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
    engine: 'codex',
    name: null,
    title: '',
    labels: {},
    argv: ['codex'],
    cwd: '/work/vela',
    state: 'finished',
    created_ms: 1_700_000_000_000,
    finished_ms: 1_700_000_010_000,
    pid: 1234,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: 'exited',
    exit_code: 0,
    signal: null,
    turn: 2,
    reported: false,
    status: null,
    status_ms: 1_700_000_009_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeSnapshot(
  terminals: HerdrTerminal[],
  docs: Record<string, HerdrAppDoc> = {},
): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/isolated-resume-test.sock',
    version: '0.1',
    coreName: 'test',
    features: [],
    terminals,
    machines: [],
    docs,
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
}

function makeFakeClient(snapshot: HerdrSnapshot) {
  const runCalls: HerdrRunInput[] = []
  const client: ResumeTerminalClient = {
    getSnapshot: () => snapshot,
    get: async (addr) =>
      snapshot.terminals.find((t) => t.address === addr) ?? makeTerminal(addr),
    label: async (addr, labels) => makeTerminal(addr, { labels }),
    run: async (input) => {
      runCalls.push(input)
      const addr = input.on ? `${input.on}/t-resumed` : 't-resumed'
      return makeTerminal(addr, {
        state: 'live',
        argv: input.argv ?? [],
        cwd: input.cwd ?? '',
        labels: input.labels ?? {},
      })
    },
  }
  return { client, runCalls }
}

function makeLocalIO(homeDir: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    readLocalFile: async (p, maxBytes) => readLocalFileNoFollow(p, maxBytes),
    exec: async () => ({ code: 1, stdout: '', stderr: '' }),
    readLines: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
  }
}

describe('buildResumeArgv and prepareRunParams across all 5 engines', () => {
  test('prepares codex, claude, agy, pi, and vela resume argv cleanly with bypassPermissions and telemetry hooks and zero duplicate session IDs', () => {
    const piExt = '/tmp/vela-pi-telemetry.mjs'
    const piFile = `/tmp/.pi/agent/sessions/--work--/2026-01-01_${UUID_PI}.jsonl`

    const codexArgv = getHerdrEngineAdapter('codex')!.buildResumeArgv!({
      sessionId: UUID_CODEX,
    })
    expect(codexArgv).toEqual(['codex', 'resume', UUID_CODEX])
    const codexPrep = prepareRunParams({
      argv: codexArgv,
      bypassPermissions: true,
      injectHostContext: true,
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    expect(codexPrep.argv).toEqual([
      'codex',
      '--no-daemon',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      `developer_instructions=${JSON.stringify(VELA_DESKTOP_HOST_CONTEXT)}`,
      'resume',
      UUID_CODEX,
    ])
    expect(
      (codexPrep.labels as Record<string, string>)[HERDR_GUI_LAUNCH_LABEL],
    ).toBe('1')

    const claudeArgv = getHerdrEngineAdapter('claude')!.buildResumeArgv!({
      sessionId: UUID_CLAUDE,
    })
    expect(claudeArgv).toEqual(['claude', '--resume', UUID_CLAUDE])
    const claudePrep = prepareRunParams(
      {
        argv: claudeArgv,
        bypassPermissions: true,
        labels: { 'vela.session': `claude:id:${UUID_CLAUDE}` },
      },
      { idGenerator: () => UUID_ALT },
    )
    expect(claudePrep.argv).toEqual([
      'claude',
      '--dangerously-skip-permissions',
      '--settings',
      CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
      '--resume',
      UUID_CLAUDE,
    ])
    expect(claudePrep.argv as string[]).not.toContain('--session-id')

    const agyArgv = getHerdrEngineAdapter('agy')!.buildResumeArgv!({
      sessionId: UUID_AGY,
    })
    expect(agyArgv).toEqual(['agy', '--resume', UUID_AGY])
    const agyPrep = prepareRunParams({
      argv: agyArgv,
      bypassPermissions: true,
      labels: { 'vela.session': `agy:id:${UUID_AGY}` },
    })
    expect(agyPrep.argv).toEqual([
      'agy',
      '--dangerously-skip-permissions',
      '--resume',
      UUID_AGY,
    ])

    const piArgv = getHerdrEngineAdapter('pi')!.buildResumeArgv!({
      sessionId: UUID_PI,
      path: piFile,
    })
    expect(piArgv).toEqual(['pi', '--session', piFile])
    const piPrep = prepareRunParams(
      {
        argv: piArgv,
        labels: { 'vela.session': `pi:id:${UUID_PI}` },
      },
      { piTelemetryExtensionPath: piExt, idGenerator: () => UUID_ALT },
    )
    expect(piPrep.argv).toEqual(['pi', '-e', piExt, '--session', piFile])
    expect(piPrep.argv as string[]).not.toContain('--session-id')
    expect(
      getHerdrEngineAdapter('pi')!.buildResumeArgv!({ sessionId: UUID_PI }),
    ).toEqual(['pi', '--session', UUID_PI])

    const velaArgv = getHerdrEngineAdapter('vela')!.buildResumeArgv!({
      sessionId: 'sess-vela-42',
    })
    expect(velaArgv).toEqual(['vela', '--session', 'sess-vela-42'])
    const velaPrep = prepareRunParams(
      {
        argv: velaArgv,
        labels: { 'vela.session': 'vela:id:sess-vela-42' },
      },
      { idGenerator: () => 'should-not-use' },
    )
    expect(velaPrep.argv).toEqual(['vela', '--session', 'sess-vela-42'])
  })
})

describe('resumeHerdrTerminal deduplication, launch, and security guards', () => {
  test('reuses an existing live terminal matching (machine, engine, sessionId) via label, argv, or cached runtime binding', async () => {
    const finished = makeTerminal('t-old', {
      engine: 'codex',
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    const liveMatch = makeTerminal('t-live', {
      engine: 'codex',
      state: 'live',
      labels: { 'vela.session': `codex:id:${UUID_ALT}` },
    })
    const remoteMatch = makeTerminal('gpu/t-remote', {
      engine: 'codex',
      state: 'live',
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    const { client, runCalls } = makeFakeClient(
      makeSnapshot([finished, liveMatch, remoteMatch]),
    )
    const cached: Record<string, SessionBinding> = {
      't-live': {
        kind: 'file',
        engine: 'codex',
        sessionId: UUID_CODEX,
        path: '/tmp/rollout.jsonl',
        source: 'pid',
      },
    }
    const res = await resumeHerdrTerminal(client, 't-old', {
      transcriptService: {
        resolveActiveBinding: async () => null,
        getCachedBinding: (addr) => cached[addr] ?? null,
      },
    })
    expect(res).toEqual({ resumed: true, terminal: liveMatch, reused: true })
    expect(runCalls).toEqual([])

    // Remote live terminal with same sessionId does NOT deduplicate a local finished terminal.
    const localOnly = makeFakeClient(makeSnapshot([finished, remoteMatch]))
    const resSpawn = await resumeHerdrTerminal(localOnly.client, 't-old', {
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(resSpawn.resumed).toBe(true)
    if (resSpawn.resumed) expect(resSpawn.reused).toBe(false)
    expect(localOnly.runCalls).toHaveLength(1)
  })

  test('preserves cwd, machine, parent-inherited spaceId, custom title, bypassPermissions, and vela.session', async () => {
    const parent = makeTerminal('gpu/t-parent', {
      state: 'live',
      labels: { [HERDR_SPACE_LABEL]: 'sp-api' },
    })
    const finished = makeTerminal('gpu/t-fin', {
      parent: 'gpu/t-parent',
      engine: 'claude',
      cwd: '/srv/api',
      labels: {
        'vela.session': `claude:id:${UUID_CLAUDE}`,
        [HERDR_TITLE_LABEL]: 'Fix OAuth redirect',
      },
    })
    const docs: Record<string, HerdrAppDoc> = {
      gpu: {
        machine: 'gpu',
        version: 1,
        spaces: [{ id: 'sp-api', name: 'api', folder: '/srv/api', tabs: [] }],
      },
    }
    const { client, runCalls } = makeFakeClient(
      makeSnapshot([parent, finished], docs),
    )
    const res = await resumeHerdrTerminal(client, 'gpu/t-fin', {
      getSettings: () => ({
        bypassPermissionsByDefault: true,
        injectHostContext: false,
      }),
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(res.resumed).toBe(true)
    if (res.resumed) {
      expect(res.reused).toBe(false)
      expect(res.terminal.address).toBe('gpu/t-resumed')
    }
    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]).toMatchObject({
      on: 'gpu',
      cwd: '/srv/api',
      keep: true,
      labels: {
        [HERDR_SPACE_LABEL]: 'sp-api',
        'vela.session': `claude:id:${UUID_CLAUDE}`,
        [HERDR_TITLE_LABEL]: 'Fix OAuth redirect',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(runCalls[0]!.argv).toContain('--dangerously-skip-permissions')
    expect(runCalls[0]!.argv).toContain('--resume')
    expect(runCalls[0]!.argv).toContain(UUID_CLAUDE)
  })

  test('validates local pi transcript path (rejects symlink/hardlink/outside root) and falls back gracefully for shell/unbound/invalid IDs', async () => {
    const home = makeTempHome()
    const piDir = join(home, '.pi', 'agent', 'sessions', encodePiCwd('/repo'))
    mkdirSync(piDir, { recursive: true })
    const piGood = join(piDir, `2026-01-01_${UUID_PI}.jsonl`)
    writeFileSync(piGood, '{"type":"session","cwd":"/repo"}\n')

    const piHardSrc = join(piDir, `2026-01-01_${UUID_ALT}.jsonl`)
    writeFileSync(piHardSrc, '{"type":"session","cwd":"/repo"}\n')
    const piHardAlias = join(home, 'hard-alias.jsonl')
    linkSync(piHardSrc, piHardAlias)

    const outside = join(home, 'outside.jsonl')
    writeFileSync(outside, '{}\n')
    const piLink = join(piDir, `2026-01-01_${UUID_CODEX}.jsonl`)
    symlinkSync(outside, piLink)

    const goodTerm = makeTerminal('t-pi-good', {
      engine: 'pi',
      argv: ['pi'],
      labels: { 'pi.session_file': piGood },
    })
    const goodClient = makeFakeClient(makeSnapshot([goodTerm]))
    await resumeHerdrTerminal(goodClient.client, 't-pi-good', {
      launchOptions: {
        home,
        env: {},
        piTelemetryExtensionPath: '/tmp/ext.mjs',
      },
    })
    expect(goodClient.runCalls[0]!.argv).toContain(piGood)

    // Hardlink (nlink === 2) must fall back to sessionId rather than passing the aliased file path.
    const hardTerm = makeTerminal('t-pi-hard', {
      engine: 'pi',
      argv: ['pi'],
      labels: { 'pi.session_file': piHardSrc },
    })
    const hardClient = makeFakeClient(makeSnapshot([hardTerm]))
    await resumeHerdrTerminal(hardClient.client, 't-pi-hard', {
      launchOptions: {
        home,
        env: {},
        piTelemetryExtensionPath: '/tmp/ext.mjs',
      },
    })
    expect(hardClient.runCalls[0]!.argv).toContain(UUID_ALT)
    expect(hardClient.runCalls[0]!.argv).not.toContain(piHardSrc)

    // Pure shell, missing terminal, and malicious/flag-like labels return structured { resumed: false }.
    const shell = makeTerminal('t-shell', {
      engine: 'zsh',
      argv: ['/bin/zsh', '-li'],
      labels: {},
    })
    const evil = makeTerminal('t-evil', {
      engine: 'claude',
      argv: ['claude'],
      labels: { 'vela.session': 'claude:id:../../etc/passwd' },
    })
    const flagId = makeTerminal('t-flag', {
      engine: 'codex',
      argv: ['codex'],
      labels: { 'vela.session': 'codex:id:--last' },
    })
    const shellClient = makeFakeClient(makeSnapshot([shell, evil, flagId]))
    expect(await resumeHerdrTerminal(shellClient.client, 't-shell')).toEqual({
      resumed: false,
      reason: 'no_session',
    })
    expect(await resumeHerdrTerminal(shellClient.client, 'missing')).toEqual({
      resumed: false,
      reason: 'not_found',
    })
    expect(await resumeHerdrTerminal(shellClient.client, 't-evil')).toEqual({
      resumed: false,
      reason: 'no_session',
    })
    expect(await resumeHerdrTerminal(shellClient.client, 't-flag')).toEqual({
      resumed: false,
      reason: 'no_session',
    })
    expect(shellClient.runCalls).toEqual([])
  })

  test('coalesces concurrent in-flight resume requests and matches UUIDs case-insensitively', async () => {
    const finA = makeTerminal('t-fin-a', {
      engine: 'codex',
      labels: { 'vela.session': `codex:id:${UUID_CODEX.toUpperCase()}` },
    })
    const finB = makeTerminal('t-fin-b', {
      engine: 'codex',
      labels: { 'vela.session': `codex:id:${UUID_CODEX.toLowerCase()}` },
    })
    let releaseRun!: () => void
    const runGate = new Promise<void>((r) => {
      releaseRun = r
    })
    let runCount = 0
    const snapshot = makeSnapshot([finA, finB])
    const client: ResumeTerminalClient = {
      getSnapshot: () => snapshot,
      get: async (addr) =>
        snapshot.terminals.find((t) => t.address === addr) ??
        makeTerminal(addr),
      label: async (addr, labels) => makeTerminal(addr, { labels }),
      run: async (input) => {
        runCount += 1
        await runGate
        return makeTerminal('t-coalesced', {
          state: 'live',
          argv: input.argv ?? [],
          cwd: input.cwd ?? '',
          labels: input.labels ?? {},
        })
      },
    }

    const p1 = resumeHerdrTerminal(client, 't-fin-a', {
      launchOptions: { home: makeTempHome(), env: {} },
    })
    const p2 = resumeHerdrTerminal(client, 't-fin-b', {
      launchOptions: { home: makeTempHome(), env: {} },
    })
    await Promise.resolve()
    releaseRun()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(runCount).toBe(1)
    expect(r1).toEqual(r2)

    // Case-insensitive UUID dedup against an already-live terminal.
    const liveUpper = makeTerminal('t-live-upper', {
      engine: 'codex',
      state: 'live',
      labels: { 'vela.session': `codex:id:${UUID_CODEX.toUpperCase()}` },
    })
    const dedupClient = makeFakeClient(makeSnapshot([finB, liveUpper]))
    const resDedup = await resumeHerdrTerminal(dedupClient.client, 't-fin-b', {
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(resDedup).toEqual({
      resumed: true,
      terminal: liveUpper,
      reused: true,
    })
    expect(dedupClient.runCalls).toEqual([])
  })

  test('prioritizes live Codex OSC 7577 and resume argv over stale vela.session and rejects stale cached bindings', async () => {
    const finOld = makeTerminal('t-fin-old', {
      engine: 'codex',
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    const finNew = makeTerminal('t-fin-new', {
      engine: 'codex',
      labels: { 'vela.session': `codex:id:${UUID_ALT}` },
    })
    // Live Codex terminal started with UUID_CODEX, then ran `/resume UUID_ALT` in TUI (OSC 7577 updated).
    const liveOsc = makeTerminal('t-live-osc', {
      engine: 'codex',
      state: 'live',
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
      records: {
        '7577': { state: 'idle', msg: `codex resume ${UUID_ALT}` },
      },
    })
    const oscClient = makeFakeClient(makeSnapshot([finOld, finNew, liveOsc]))
    const staleCache: Record<string, SessionBinding> = {
      't-live-osc': {
        kind: 'file',
        engine: 'codex',
        sessionId: UUID_CODEX,
        path: '/tmp/old.jsonl',
        source: 'pid',
      },
    }
    const tsMock = {
      resolveActiveBinding: async () => null,
      getCachedBinding: (addr: string) => staleCache[addr] ?? null,
    }
    // Must NOT falsely match finOld as liveOsc!
    const resOld = await resumeHerdrTerminal(oscClient.client, 't-fin-old', {
      transcriptService: tsMock,
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(resOld.resumed).toBe(true)
    if (resOld.resumed) expect(resOld.reused).toBe(false)
    // MUST match finNew to liveOsc!
    const resNew = await resumeHerdrTerminal(oscClient.client, 't-fin-new', {
      transcriptService: tsMock,
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(resNew).toEqual({
      resumed: true,
      terminal: liveOsc,
      reused: true,
    })

    // Canonical P3 > P4: persisted vela.session beats stale launch argv, while unlabeled live argv still deduplicates via P4.
    const liveWithPersistedAndArgv = makeTerminal('t-live-persisted', {
      engine: 'codex',
      state: 'live',
      argv: ['codex', 'resume', UUID_ALT],
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    const persistedArgvClient = makeFakeClient(
      makeSnapshot([finOld, finNew, liveWithPersistedAndArgv]),
    )
    expect(
      await resumeHerdrTerminal(persistedArgvClient.client, 't-fin-old', {
        launchOptions: { home: makeTempHome(), env: {} },
      }),
    ).toEqual({
      resumed: true,
      terminal: liveWithPersistedAndArgv,
      reused: true,
    })

    const liveArgvOnly = makeTerminal('t-live-argv', {
      engine: 'codex',
      state: 'live',
      argv: ['codex', 'resume', UUID_ALT],
      labels: {},
    })
    const argvClient = makeFakeClient(
      makeSnapshot([finOld, finNew, liveArgvOnly]),
    )
    expect(
      await resumeHerdrTerminal(argvClient.client, 't-fin-new', {
        launchOptions: { home: makeTempHome(), env: {} },
      }),
    ).toEqual({ resumed: true, terminal: liveArgvOnly, reused: true })

    // Stale Codex OSC 7577 record on a terminal now running another CLI must be ignored.
    const liveSwitched = makeTerminal('t-live-claude', {
      engine: 'claude',
      state: 'live',
      argv: ['claude'],
      foreground: {
        pid: 42,
        name: 'claude',
        argv: ['claude'],
        cwd: '/repo',
      },
      labels: { 'vela.session': `claude:id:${UUID_CLAUDE}` },
      records: {
        '7577': { state: 'idle', msg: `codex resume ${UUID_ALT}` },
      },
    })
    const switchedClient = makeFakeClient(makeSnapshot([finNew, liveSwitched]))
    const resSwitched = await resumeHerdrTerminal(
      switchedClient.client,
      't-fin-new',
      { launchOptions: { home: makeTempHome(), env: {} } },
    )
    expect(resSwitched.resumed).toBe(true)
    if (resSwitched.resumed) expect(resSwitched.reused).toBe(false)
    expect(switchedClient.runCalls).toHaveLength(1)

    // Finished Codex terminal: stale auto vela.session=A + final OSC 7577=B resumes B.
    const finSwitchedAuto = makeTerminal('t-fin-osc-auto', {
      engine: 'codex',
      state: 'finished',
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
      records: {
        '7577': { state: 'idle', msg: `codex resume ${UUID_ALT}` },
      },
    })
    const autoFinClient = makeFakeClient(makeSnapshot([finSwitchedAuto]))
    const resAutoFin = await resumeHerdrTerminal(
      autoFinClient.client,
      't-fin-osc-auto',
      {
        transcriptService: {
          resolveActiveBinding: async () => ({
            terminal: finSwitchedAuto,
            binding: {
              kind: 'file',
              engine: 'codex',
              sessionId: UUID_CODEX,
              path: `/tmp/${UUID_CODEX}.jsonl`,
              source: 'label',
            },
            homeDir: makeTempHome(),
          }),
        },
        launchOptions: { home: makeTempHome(), env: {} },
      },
    )
    expect(resAutoFin.resumed).toBe(true)
    expect(autoFinClient.runCalls[0]!.argv).toContain(UUID_ALT)
    expect(autoFinClient.runCalls[0]!.argv).not.toContain(UUID_CODEX)
    expect(autoFinClient.runCalls[0]!.labels?.['vela.session']).toBe(
      `codex:id:${UUID_ALT}`,
    )

    // Finished shell-launched Codex terminal (engine/status/fg empty, OSC 7577 present) also resumes B.
    const finShellCodex = makeTerminal('t-fin-shell-codex', {
      engine: null,
      state: 'finished',
      argv: ['/bin/zsh', '-l'],
      foreground: null,
      status: null,
      labels: {},
      records: {
        '7577': { state: 'idle', msg: `codex resume ${UUID_ALT}` },
      },
    })
    expect(hasResumableHerdrSession(finShellCodex)).toBe(true)
    const shellCodexClient = makeFakeClient(makeSnapshot([finShellCodex]))
    await resumeHerdrTerminal(shellCodexClient.client, 't-fin-shell-codex', {
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(shellCodexClient.runCalls[0]!.argv).toContain(UUID_ALT)

    // Finished Codex terminal: explicit manual binding=A overrides OSC 7577=B.
    const manualFinClient = makeFakeClient(makeSnapshot([finSwitchedAuto]))
    const resManualFin = await resumeHerdrTerminal(
      manualFinClient.client,
      't-fin-osc-auto',
      {
        transcriptService: {
          resolveActiveBinding: async () => ({
            terminal: finSwitchedAuto,
            binding: {
              kind: 'file',
              engine: 'codex',
              sessionId: UUID_CODEX,
              path: `/tmp/${UUID_CODEX}.jsonl`,
              source: 'manual',
            },
            homeDir: makeTempHome(),
          }),
        },
        launchOptions: { home: makeTempHome(), env: {} },
      },
    )
    expect(resManualFin.resumed).toBe(true)
    expect(manualFinClient.runCalls[0]!.argv).toContain(UUID_CODEX)
    expect(manualFinClient.runCalls[0]!.argv).not.toContain(UUID_ALT)
    expect(manualFinClient.runCalls[0]!.labels?.['vela.session']).toBe(
      `codex:id:${UUID_CODEX}`,
    )

    // HerdrTranscriptService.getCachedBinding rejects stale cache once terminal labels/title change.
    const home = makeTempHome()
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '24')
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(
      join(codexDir, `rollout-2026-12-24T00-00-00-${UUID_CODEX}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { cwd: '/repo' } })}\n`,
    )
    let liveTerm = makeTerminal('t-svc', {
      engine: 'codex',
      state: 'live',
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    const svc = new HerdrTranscriptService({
      homeDir: home,
      io: makeLocalIO(home),
      client: {
        getSnapshot: () => makeSnapshot([liveTerm]),
        subscribe: () => () => {},
        fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        machineExec: async () => ({
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 0,
        }),
      },
    })
    try {
      await svc.getTranscript('t-svc', false, true)
      expect(svc.getCachedBinding('t-svc')).toMatchObject({
        kind: 'file',
        sessionId: UUID_CODEX,
      })
      liveTerm = {
        ...liveTerm,
        labels: { 'vela.session': `codex:id:${UUID_ALT}` },
      }
      expect(svc.getCachedBinding('t-svc')).toBeNull()
    } finally {
      svc.dispose()
    }
  })

  test('resolves unwatched live agy runtime bindings before deduplicating against stale vela.session', async () => {
    const finA = makeTerminal('t-fin-agy-a', {
      engine: 'agy',
      argv: ['agy'],
      labels: { 'vela.session': `agy:id:${UUID_AGY}` },
    })
    const finB = makeTerminal('t-fin-agy-b', {
      engine: 'agy',
      argv: ['agy'],
      labels: { 'vela.session': `agy:id:${UUID_ALT}` },
    })
    // Unwatched live agy started in UUID_AGY, then ran `/resume UUID_ALT` in TUI.
    const liveAgy = makeTerminal('t-live-agy', {
      engine: 'agy',
      state: 'live',
      argv: ['agy'],
      labels: { 'vela.session': `agy:id:${UUID_AGY}` },
    })
    const liveShell = makeTerminal('t-live-shell', {
      engine: 'zsh',
      state: 'live',
      argv: ['/bin/zsh', '-li'],
      labels: {},
    })
    const probedAddresses: string[] = []
    const makeTs = (liveSessionId: string) => ({
      resolveActiveBinding: async (address: string) => {
        if (address === 't-live-agy') {
          probedAddresses.push(address)
          return {
            terminal: liveAgy,
            binding: {
              kind: 'file' as const,
              engine: 'agy' as const,
              sessionId: liveSessionId,
              path: `/tmp/${liveSessionId}.jsonl`,
              source: 'lock' as const,
            },
            homeDir: makeTempHome(),
          }
        }
        return null
      },
      getCachedBinding: () => null,
    })

    // Live agy is actually running B (UUID_ALT) despite stale label A (UUID_AGY):
    // resuming A spawns fresh (does NOT reuse liveAgy), resuming B reuses liveAgy.
    const clientA = makeFakeClient(
      makeSnapshot([finA, finB, liveAgy, liveShell]),
    )
    const resA = await resumeHerdrTerminal(clientA.client, 't-fin-agy-a', {
      transcriptService: makeTs(UUID_ALT),
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(resA.resumed).toBe(true)
    if (resA.resumed) expect(resA.reused).toBe(false)
    expect(clientA.runCalls).toHaveLength(1)
    expect(clientA.runCalls[0]!.argv).toContain(UUID_AGY)
    expect(probedAddresses).toEqual(['t-live-agy'])

    const clientB = makeFakeClient(
      makeSnapshot([finA, finB, liveAgy, liveShell]),
    )
    const resB = await resumeHerdrTerminal(clientB.client, 't-fin-agy-b', {
      transcriptService: makeTs(UUID_ALT),
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(resB).toEqual({ resumed: true, terminal: liveAgy, reused: true })
    expect(clientB.runCalls).toEqual([])

    // Unwatched live agy whose runtime binding resolves to A: resuming A reuses it.
    const clientMatch = makeFakeClient(makeSnapshot([finA, liveAgy, liveShell]))
    const resMatch = await resumeHerdrTerminal(
      clientMatch.client,
      't-fin-agy-a',
      {
        transcriptService: makeTs(UUID_AGY),
        launchOptions: { home: makeTempHome(), env: {} },
      },
    )
    expect(resMatch).toEqual({ resumed: true, terminal: liveAgy, reused: true })
    expect(clientMatch.runCalls).toEqual([])

    // Runtime probe error on candidate is caught cleanly without crashing or reusing stale label.
    const clientErr = makeFakeClient(makeSnapshot([finA, liveAgy, liveShell]))
    const resErr = await resumeHerdrTerminal(clientErr.client, 't-fin-agy-a', {
      transcriptService: {
        resolveActiveBinding: async (address: string) => {
          if (address === 't-live-agy') throw new Error('lsof failed')
          return null
        },
        getCachedBinding: () => null,
      },
      launchOptions: { home: makeTempHome(), env: {} },
    })
    expect(resErr.resumed).toBe(true)
    if (resErr.resumed) expect(resErr.reused).toBe(false)
    expect(clientErr.runCalls).toHaveLength(1)
  })

  test('hasResumableHerdrSession rejects invalid file: labels without valid session IDs', () => {
    expect(
      hasResumableHerdrSession(
        makeTerminal('t-bad-file', {
          engine: 'codex',
          labels: { 'vela.session': 'codex:file:/etc/passwd' },
        }),
      ),
    ).toBe(false)
    expect(
      hasResumableHerdrSession(
        makeTerminal('t-bad-pi', {
          engine: 'pi',
          labels: { 'pi.session_file': '/tmp/not-a-uuid.txt' },
        }),
      ),
    ).toBe(false)
    expect(
      hasResumableHerdrSession(
        makeTerminal('t-good-pi', {
          engine: 'pi',
          labels: {
            'pi.session_file': `/home/u/.pi/agent/sessions/--r--/2026-01-01_${UUID_PI}.jsonl`,
          },
        }),
      ),
    ).toBe(true)
  })
})

describe('listCandidates real session titles via extractSessionTitleForBinding', () => {
  test('returns real titles and cwd hints for codex, agy, claude, and pi', async () => {
    const home = makeTempHome()
    const io = makeLocalIO(home)

    // Codex: session_index.jsonl + session_meta.cwd
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '24')
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(
      join(home, '.codex', 'session_index.jsonl'),
      `${JSON.stringify({ id: UUID_CODEX, thread_name: 'Refactor sidebar sorting' })}\n`,
    )
    writeFileSync(
      join(codexDir, `rollout-2026-12-24T00-00-00-${UUID_CODEX}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { cwd: '/Users/dev/Vela' } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fallback prompt' } })}\n`,
    )
    const codexItems = await listCandidates(
      makeTerminal('t-codex', {
        engine: 'codex',
        argv: ['codex'],
        foreground: {
          pid: 1,
          name: 'codex',
          argv: ['codex'],
          cwd: '/Users/dev/Vela',
        },
      }),
      io,
    )
    expect(codexItems[0]).toMatchObject({
      engine: 'codex',
      sessionId: UUID_CODEX,
      title: 'Refactor sidebar sorting',
      cwd: '/Users/dev/Vela',
    })

    // Agy: .pbtxt UTF-8 octal escaped title (中文)
    const agyAnnDir = join(home, '.gemini', 'antigravity-cli', 'annotations')
    const agyLogDir = join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      UUID_AGY,
      '.system_generated',
      'logs',
    )
    mkdirSync(agyAnnDir, { recursive: true })
    mkdirSync(agyLogDir, { recursive: true })
    writeFileSync(
      join(agyAnnDir, `${UUID_AGY}.pbtxt`),
      'title: "\\344\\277\\256\\345\\244\\215\\346\\227\\245\\345\\277\\227"\n',
    )
    writeFileSync(
      join(agyLogDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'USER_INPUT', content: 'fallback agy input' })}\n`,
    )
    const agyItems = await listCandidates(
      makeTerminal('t-agy', {
        engine: 'agy',
        argv: ['agy'],
        foreground: {
          pid: 2,
          name: 'agy',
          argv: ['agy'],
          cwd: '/Users/dev/Vela',
        },
      }),
      io,
    )
    expect(agyItems[0]).toMatchObject({
      engine: 'agy',
      sessionId: UUID_AGY,
      title: '修复日志',
    })

    // Claude: tail custom-title wins over head user prompt + cwd extracted
    const claudeDir = join(
      home,
      '.claude',
      'projects',
      encodeClaudeCwd('/Users/dev/api'),
    )
    mkdirSync(claudeDir, { recursive: true })
    writeFileSync(
      join(claudeDir, `${UUID_CLAUDE}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          cwd: '/Users/dev/api',
          message: { role: 'user', content: 'initial prompt' },
        }),
        'x'.repeat(200),
        JSON.stringify({
          type: 'custom-title',
          customTitle: 'Audit auth middleware',
        }),
      ].join('\n'),
    )
    const claudeItems = await listCandidates(
      makeTerminal('t-claude', {
        engine: 'claude',
        argv: ['claude'],
        foreground: {
          pid: 3,
          name: 'claude',
          argv: ['claude'],
          cwd: '/Users/dev/api',
        },
      }),
      io,
    )
    expect(claudeItems[0]).toMatchObject({
      engine: 'claude',
      sessionId: UUID_CLAUDE,
      title: 'Audit auth middleware',
      cwd: '/Users/dev/api',
    })

    // Pi: tail session_info.name wins over head user message + session header cwd
    const piDir = join(
      home,
      '.pi',
      'agent',
      'sessions',
      encodePiCwd('/Users/dev/web'),
    )
    mkdirSync(piDir, { recursive: true })
    writeFileSync(
      join(piDir, `2026-12-24_${UUID_PI}.jsonl`),
      [
        JSON.stringify({ type: 'session', cwd: '/Users/dev/web' }),
        JSON.stringify({
          type: 'message',
          message: { role: 'user', content: 'head prompt' },
        }),
        JSON.stringify({
          type: 'session_info',
          name: 'Polish palette layout',
        }),
      ].join('\n'),
    )
    const piItems = await listCandidates(
      makeTerminal('t-pi', {
        engine: 'pi',
        argv: ['pi'],
        foreground: {
          pid: 4,
          name: 'pi',
          argv: ['pi'],
          cwd: '/Users/dev/web',
        },
      }),
      io,
    )
    expect(piItems[0]).toMatchObject({
      engine: 'pi',
      sessionId: UUID_PI,
      title: 'Polish palette layout',
      cwd: '/Users/dev/web',
    })
  })

  test('reads local transcript > 16 KiB head directly for cwd without falling back to io.readLines', async () => {
    const home = makeTempHome()
    let readLinesCalls = 0
    const io: TranscriptIO = {
      ...makeLocalIO(home),
      async readLines() {
        readLinesCalls += 1
        return { text: '', first: 1, last: 0, lines: 0 }
      },
    }
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '24')
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(
      join(home, '.codex', 'session_index.jsonl'),
      `${JSON.stringify({ id: UUID_CODEX, thread_name: 'Large local rollout' })}\n`,
    )
    writeFileSync(
      join(codexDir, `rollout-2026-12-24T00-00-00-${UUID_CODEX}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { cwd: '/Users/dev/BigRepo' } })}\n${'x'.repeat(24 * 1024)}\n`,
    )
    const items = await listCandidates(
      makeTerminal('t-codex-big', {
        engine: 'codex',
        argv: ['codex'],
        foreground: {
          pid: 1,
          name: 'codex',
          argv: ['codex'],
          cwd: '/Users/dev/BigRepo',
        },
      }),
      io,
    )
    expect(items[0]).toMatchObject({
      sessionId: UUID_CODEX,
      title: 'Large local rollout',
      cwd: '/Users/dev/BigRepo',
    })
    expect(readLinesCalls).toBe(0)
  })
})

describe('app-palette routing, HerdrFinishedBar Resume button, and HerdrBindBanner compact rows', () => {
  test('routes live agents to openAgent and finished agents to resumeAgent with fallback on failure', async () => {
    const opened: string[] = []
    const resumed: string[] = []
    const noop = () => {}
    const live = makeTerminal('t-live', {
      state: 'live',
      engine: 'codex',
      title: 'Live Codex',
    })
    const finished = makeTerminal('t-fin', {
      state: 'finished',
      engine: 'agy',
      title: 'Past Agy',
      labels: { 'vela.session': `agy:id:${UUID_AGY}` },
    })
    const items = buildAppPaletteItems({
      locale: 'en',
      projects: [],
      sessions: {},
      herdrSnapshot: makeSnapshot([live, finished]),
      hasSessionsRail: false,
      panelOpen: false,
      sidebarCollapsed: false,
      canInspect: false,
      inspectorOpen: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      openProjectPage: noop,
      openSession: noop,
      openAgent: (addr) => opened.push(addr),
      resumeAgent: (addr) => resumed.push(addr),
      newSession: noop,
      openNewProject: noop,
      goHome: noop,
      goRoutines: noop,
      goMemory: noop,
      toggleSidebar: noop,
      togglePanel: noop,
      toggleInspector: noop,
      openProjectSettings: noop,
      openGeneralSettings: noop,
      openSettingsSection: noop,
      setTheme: noop,
    })
    items.find((i) => i.id === 'agent:t-live')!.onSelect()
    const finItem = items.find((i) => i.id === 'agent:t-fin')!
    expect(finItem.keywords).toContain('resume')
    finItem.onSelect()
    expect(opened).toEqual(['t-live'])
    expect(resumed).toEqual(['t-fin'])

    const navEvents: Array<{ addr: string; notice?: string }> = []
    const resumedTerms: Array<{ addr: string; reused: boolean }> = []
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        vela: {
          herdr: {
            resumeTerminal: async (addr: string) => {
              if (addr === 't-ok') {
                return {
                  resumed: true,
                  terminal: makeTerminal('t-new', { state: 'live' }),
                  reused: false,
                }
              }
              if (addr === 't-slow') {
                await slowGate
                return {
                  resumed: true,
                  terminal: makeTerminal('t-stale', { state: 'live' }),
                  reused: false,
                }
              }
              if (addr === 't-err')
                throw new Error('Timed out waiting for Herdr.app')
              return { resumed: false, reason: 'no_session' }
            },
          },
        },
      },
    })
    await resumeHerdrAgentFromPalette(
      't-ok',
      (a, opts) =>
        navEvents.push({
          addr: a,
          ...(opts?.notice ? { notice: opts.notice } : {}),
        }),
      (term, reused) => resumedTerms.push({ addr: term.address, reused }),
    )
    await resumeHerdrAgentFromPalette('t-none', (a, opts) =>
      navEvents.push({
        addr: a,
        ...(opts?.notice ? { notice: opts.notice } : {}),
      }),
    )
    await resumeHerdrAgentFromPalette('t-err', (a, opts) =>
      navEvents.push({
        addr: a,
        ...(opts?.notice ? { notice: opts.notice } : {}),
      }),
    )
    expect(resumedTerms).toEqual([{ addr: 't-new', reused: false }])
    expect(navEvents).toEqual([
      { addr: 't-none' },
      { addr: 't-err', notice: 'Timed out waiting for Herdr.app' },
    ])

    // Mid-flight navigation change cancels palette navigation hijack.
    let current = true
    const slowPromise = resumeHerdrAgentFromPalette(
      't-slow',
      (a) => navEvents.push({ addr: a }),
      (term, reused) => resumedTerms.push({ addr: term.address, reused }),
      () => current,
    )
    current = false
    releaseSlow()
    await slowPromise
    expect(resumedTerms).toEqual([{ addr: 't-new', reused: false }])
    expect(navEvents).toEqual([
      { addr: 't-none' },
      { addr: 't-err', notice: 'Timed out waiting for Herdr.app' },
    ])
  })

  test('HerdrFinishedBar shows Resume session only when resumable and HerdrBindBanner formats compact metadata', () => {
    const boundTerm = makeTerminal('t-bound', {
      engine: 'codex',
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    const shellTerm = makeTerminal('t-shell', {
      engine: 'zsh',
      argv: ['/bin/zsh', '-li'],
      labels: {},
    })
    const boundEn = renderToStaticMarkup(
      createElement(HerdrFinishedBar, {
        terminal: boundTerm,
        onResumeTerminal: () => {},
        onNewAgent: () => {},
      }),
    )
    expect(boundEn).toContain('Resume session')
    applyLocalePreference('zh-Hans', 'zh-Hans', false)
    const boundZh = renderToStaticMarkup(
      createElement(HerdrFinishedBar, {
        terminal: boundTerm,
        onResumeTerminal: () => {},
        onNewAgent: () => {},
      }),
    )
    expect(boundZh).toContain('恢复此会话')
    applyLocalePreference('en', 'en', false)

    const shellEn = renderToStaticMarkup(
      createElement(HerdrFinishedBar, {
        terminal: shellTerm,
        onResumeTerminal: () => {},
        onNewAgent: () => {},
      }),
    )
    expect(shellEn).not.toContain('Resume session')

    const row = formatBindCandidateDisplay({
      engine: 'codex',
      sessionId: UUID_CODEX,
      path: `/home/dev/.codex/sessions/rollout-${UUID_CODEX}.jsonl`,
      title: 'Fix OAuth login loop',
      cwd: '/Users/dev/Vela/',
    })
    expect(row.primary).toBe('Fix OAuth login loop')
    expect(row.meta).toBe('11111111 · Vela')
    expect(row.meta).not.toContain(UUID_CODEX)
    expect(row.tooltip).toContain(UUID_CODEX)
    expect(row.tooltip).toContain(
      `/home/dev/.codex/sessions/rollout-${UUID_CODEX}.jsonl`,
    )

    const untitled = formatBindCandidateDisplay({
      engine: 'agy',
      sessionId: UUID_AGY,
      path: `/home/dev/.gemini/antigravity-cli/brain/${UUID_AGY}/.system_generated/logs/transcript.jsonl`,
    })
    expect(untitled.primary).toBe('33333333')
    expect(untitled.meta).toBe('')
    expect(untitled.tooltip).toContain(UUID_AGY)
  })

  test('Issue #1186: finished unlabeled Codex terminal binds and resumes from screen hint or watched cache', async () => {
    const { extractCodexScreenResumeSessionId } = await import(
      '../src/main/herdr/adapters/codex/index.ts'
    )
    const { HerdrTranscriptService } = await import(
      '../src/main/herdr/transcript-service.ts'
    )
    const { execFileSync } = await import('node:child_process')
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import(
      'node:fs'
    )
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    // 1. Pure parser: both --no-daemon ("To continue this session, run:") and default
    // managed-daemon ("To reconnect, run:") exit banners, narrow wrap, colon-SGR/OSC,
    // uppercase normalization, bottommost precedence, and negative controls.
    const olderId = '01a2a701-fe2b-7350-851a-b46ff9d447b6'
    const finalId = '01a2a705-ac46-77f1-86ac-a345a15dae8c'
    expect(
      extractCodexScreenResumeSessionId(
        [
          `› Why did codex resume ${olderId} fail earlier?`,
          `  codex resume ${olderId}`,
          'To continue this session, run:',
          `  \x1b[38:2:120:200:255mcodex resume ${finalId.toUpperCase()}\x1b[0m`,
          'Or run codex resume --all and select Say MARKER_OSCAR.',
        ].join('\n'),
      ),
    ).toBe(finalId)
    expect(
      extractCodexScreenResumeSessionId(
        `To continue this session, run:\n  codex resume 01a2a705-ac46-77f1-86ac-\na345a15dae8c\nOr run codex resume --all`,
      ),
    ).toBe(finalId)
    expect(
      extractCodexScreenResumeSessionId(
        `Disconnected. No turn is running.\nTo reconnect, run:\ncodex resume 01a2a705-ac46-77f1-86ac-a345a15d\nae8c`,
      ),
    ).toBe(finalId)
    expect(
      extractCodexScreenResumeSessionId(
        [
          'To continue this session, run:',
          `  codex resume ${olderId}`,
          'Disconnected. No turn is running.',
          'To reconnect, run:',
          `codex resume ${finalId}`,
        ].join('\n'),
      ),
    ).toBe(finalId)
    expect(
      extractCodexScreenResumeSessionId(
        `› Ask about codex resume ${olderId} inline without exiting`,
      ),
    ).toBeNull()

    // 2. Unwatched finished Codex (t10), watched-then-SIGKILL'd Codex (t12), nonexistent UUID, and finished shell.
    const home = mkdtempSync(join(tmpdir(), 'vela-1186-unit-'))
    try {
      const sessionsDir = join(home, '.codex', 'sessions', '2026', '12', '24')
      mkdirSync(sessionsDir, { recursive: true })
      const mikeRollout = join(
        sessionsDir,
        `rollout-2026-12-24T10-00-00-${olderId}.jsonl`,
      )
      const oscarRollout = join(
        sessionsDir,
        `rollout-2026-12-24T10-05-00-${finalId}.jsonl`,
      )
      writeFileSync(
        mikeRollout,
        `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Say MARKER_MIKE' } })}\n`,
      )
      writeFileSync(
        oscarRollout,
        `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Say MARKER_OSCAR' } })}\n`,
      )
      const lockDir = join(home, '.codex', 'thread-writer-locks')
      mkdirSync(lockDir, { recursive: true })
      const oscarLock = join(lockDir, `${finalId}.lock`)
      writeFileSync(oscarLock, '')

      let t12State: 'live' | 'finished' = 'live'
      const persistedLabelsByAddr = new Map<string, Record<string, string>>()
      const getTerminals = (): HerdrTerminal[] => [
        makeTerminal('t10', {
          state: 'finished',
          engine: 'codex',
          argv: ['codex', '--no-alt-screen'],
          labels: { ...(persistedLabelsByAddr.get('t10') ?? {}) },
          title: '',
          pid: null,
        }),
        makeTerminal('t12', {
          state: t12State,
          engine: 'codex',
          argv: ['codex', '--no-daemon', '--no-alt-screen'],
          labels: {
            ...(t12State === 'live' ? {} : { 'herdr.seen': '1' }),
            ...(persistedLabelsByAddr.get('t12') ?? {}),
          },
          title: t12State === 'live' ? 'Say MARKER_OSCAR | work' : '',
          pid: t12State === 'live' ? process.pid : null,
        }),
        makeTerminal('t-bogus', {
          state: 'finished',
          engine: 'codex',
          argv: ['codex'],
          labels: { ...(persistedLabelsByAddr.get('t-bogus') ?? {}) },
          title: '',
          pid: null,
        }),
        makeTerminal('t-shell', {
          state: 'finished',
          engine: 'zsh',
          argv: ['/bin/zsh', '-li'],
          labels: {},
          title: '',
          pid: null,
        }),
      ]
      const spawned: unknown[] = []
      const client = {
        getSnapshot: (): HerdrSnapshot => ({
          connection: 'connected',
          socketPath: '/tmp/hc.sock',
          herdrAppAvailable: false,
          machines: [],
          terminals: getTerminals(),
          templates: [],
          docs: {},
        }),
        subscribe: () => () => {},
        async fileRead(opts: { path: string }) {
          const text = await Bun.file(opts.path).text()
          const lines = text.split('\n').length
          return { text, first: 1, last: lines, lines }
        },
        async machineExec() {
          return { code: 1, stdout: '', stderr: '' }
        },
        async readScreen(terminal: string) {
          if (terminal === 't10') {
            return {
              text: `To continue this session, run:\n  codex resume ${olderId}\n`,
              complete: true,
              how: 'screen',
              why: null,
            }
          }
          if (terminal === 't-bogus') {
            return {
              text: '  codex resume 99999999-9999-7999-8999-999999999999\n',
              complete: true,
              how: 'screen',
              why: null,
            }
          }
          return { text: '', complete: true, how: 'screen', why: null }
        },
        async run(opts: { argv: string[]; labels?: Record<string, string> }) {
          spawned.push(opts)
          return { address: `t-resumed-${spawned.length}` }
        },
        async get(addr: string) {
          return makeTerminal(addr, { state: 'live', engine: 'codex' })
        },
        async label(addr: string, labels: Record<string, string>) {
          persistedLabelsByAddr.set(addr, {
            ...(persistedLabelsByAddr.get(addr) ?? {}),
            ...labels,
          })
        },
      }
      const service = new HerdrTranscriptService({ client, homeDir: home })
      try {
        const makePalette = () =>
          buildAppPaletteItems({
            locale: 'en',
            projects: [],
            sessions: {},
            herdrSnapshot: client.getSnapshot(),
            hasSessionsRail: false,
            panelOpen: false,
            sidebarCollapsed: false,
            canInspect: false,
            inspectorOpen: false,
            mod: 'Ctrl+',
            shiftMod: 'Ctrl+Shift+',
            openProjectPage: () => {},
            openSession: () => {},
            openAgent: () => {},
            resumeAgent: () => {},
            newSession: () => {},
            openNewProject: () => {},
            goHome: () => {},
            goRoutines: () => {},
            goMemory: () => {},
            toggleSidebar: () => {},
            togglePanel: () => {},
            toggleInspector: () => {},
            openProjectSettings: () => {},
            openGeneralSettings: () => {},
            openSettingsSection: () => {},
            setTheme: () => {},
          })

        // Zero Codex UI hardcoding: unlabeled finished Codex agents do NOT falsely show resume keywords before persistence.
        expect(
          makePalette().find((item) => item.id === 'agent:t-bogus')?.keywords,
        ).not.toContain('resume')

        // Unwatched t10 binds from P4 exit screen banner -> unconditionally persists vela.session -> palette gets resume cleanly!
        const t10Transcript = await service.getTranscript('t10')
        expect(t10Transcript.binding).toMatchObject({
          kind: 'file',
          engine: 'codex',
          sessionId: olderId,
        })
        expect(persistedLabelsByAddr.get('t10')?.['vela.session']).toBe(
          `codex:id:${olderId}`,
        )
        expect(
          makePalette().find((item) => item.id === 'agent:t10')?.keywords,
        ).toContain('resume')
        const t10Bar = renderToStaticMarkup(
          createElement(HerdrFinishedBar, {
            terminal: getTerminals()[0]!,
            canResume: t10Transcript.binding.kind === 'file',
            onResumeTerminal: () => {},
          }),
        )
        expect(t10Bar).toContain('Resume session')
        const resT10 = await resumeHerdrTerminal(client, 't10', {
          transcriptService: service,
          launchOptions: { home },
        })
        expect(resT10).toMatchObject({ resumed: true, reused: false })
        expect(spawned[0]).toMatchObject({
          argv: expect.arrayContaining(['codex', 'resume', olderId]),
          labels: expect.objectContaining({
            'vela.session': `codex:id:${olderId}`,
          }),
        })

        // Nonexistent UUID on screen fails closed; finished shell does not resume.
        expect((await service.getTranscript('t-bogus')).binding.kind).toBe(
          'unbound',
        )
        expect(
          await resumeHerdrTerminal(client, 't-bogus', {
            transcriptService: service,
            launchOptions: { home },
          }),
        ).toEqual({ resumed: false, reason: 'no_session' })
        expect(
          await resumeHerdrTerminal(client, 't-shell', {
            transcriptService: service,
            launchOptions: { home },
          }),
        ).toEqual({ resumed: false, reason: 'no_session' })

        // Watched live t12 bound automatically retains its cached binding if SIGKILL'd with empty screen.
        const { resolveActiveTerminalBinding, resolveBindingForLoad } =
          await import('../src/main/herdr/transcript-load.ts')
        const emptyScreenService = new HerdrTranscriptService({
          client: {
            ...client,
            async readScreen() {
              return { text: '', complete: true, how: 'screen', why: null }
            },
          },
          homeDir: home,
        })
        t12State = 'finished'
        const cachedAuto = {
          bindingKey: `file:codex:${finalId}:${oscarRollout}:pid`,
          bindingSig: 'live-sig',
          manualKey: null,
          binding: {
            kind: 'file' as const,
            engine: 'codex' as const,
            sessionId: finalId,
            path: oscarRollout,
            source: 'pid' as const,
          },
          state: {
            terminal: 't12',
            binding: {
              kind: 'file' as const,
              engine: 'codex' as const,
              sessionId: finalId,
              source: 'pid' as const,
            },
            messages: [],
            hasEarlier: false,
            totalLines: 1,
          },
        }
        const finishedT12 = getTerminals()[1]!
        const emptyIo = {
          homeDir: home,
          isLocal: () => true,
          async readLines() {
            return { text: '', first: 0, last: 0, lines: 0 }
          },
          async readLocalFile() {
            return null
          },
          async exec() {
            return { code: 1, stdout: '', stderr: '' }
          },
          async readScreen() {
            return ''
          },
        }
        expect(
          (
            await resolveBindingForLoad({
              terminal: finishedT12,
              cached: cachedAuto,
              manual: undefined,
              watchMode: 'refresh',
              forceRebind: true,
              io: emptyIo,
            })
          ).binding,
        ).toMatchObject({
          kind: 'file',
          engine: 'codex',
          sessionId: finalId,
        })
        expect(
          (
            await resolveActiveTerminalBinding({
              terminal: finishedT12,
              cached: cachedAuto,
              manual: undefined,
              io: emptyIo,
            })
          ).binding,
        ).toMatchObject({
          kind: 'file',
          engine: 'codex',
          sessionId: finalId,
        })
        emptyScreenService.dispose()

        // Normal exit on t12 also binds fresh from screen hint via HerdrTranscriptService.
        const serviceAuto = new HerdrTranscriptService({
          client: {
            ...client,
            async readScreen() {
              return {
                text: `  codex resume ${finalId}\n`,
                complete: true,
                how: 'screen',
                why: null,
              }
            },
          },
          homeDir: home,
        })
        const t12After = await serviceAuto.getTranscript('t12')
        expect(t12After.binding).toMatchObject({
          kind: 'file',
          engine: 'codex',
          sessionId: finalId,
        })
        const resT12 = await resumeHerdrTerminal(client, 't12', {
          transcriptService: serviceAuto,
          launchOptions: { home },
        })
        expect(resT12).toMatchObject({ resumed: true, reused: false })
        serviceAuto.dispose()

        // Remote SSH finished Codex (`rohan/t10`) reads `rohan/t10` screen and resumes with `on: 'rohan'`.
        const remoteTerminal = makeTerminal('rohan/t10', {
          machine: 'rohan',
          state: 'finished',
          engine: 'codex',
          cwd: '/home/remote/work',
          argv: ['codex', '--no-alt-screen'],
          labels: {},
          title: '',
          pid: null,
        })
        const remoteSpawned: unknown[] = []
        const remoteScreenReads: string[] = []
        const remotePath = `.codex/sessions/2026/12/24/rollout-2026-12-24T10-05-00-${finalId}.jsonl`
        const remoteClient = {
          getSnapshot: (): HerdrSnapshot => ({
            connection: 'connected',
            socketPath: '/tmp/hc.sock',
            herdrAppAvailable: false,
            machines: [],
            terminals: [remoteTerminal],
            templates: [],
            docs: {},
          }),
          subscribe: () => () => {},
          async fileRead() {
            const text = `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Remote OSCAR' } })}\n`
            return { text, first: 1, last: 1, lines: 1 }
          },
          async machineExec(opts: { on: string; argv: string[] }) {
            if (
              opts.on === 'rohan' &&
              opts.argv[0] === 'find' &&
              opts.argv.includes(`rollout-*-${finalId}.jsonl`)
            ) {
              return { code: 0, stdout: `${remotePath}\n`, stderr: '' }
            }
            return { code: 0, stdout: '', stderr: '' }
          },
          async readScreen(term: string) {
            remoteScreenReads.push(term)
            return {
              text: `Disconnected. No turn is running.\nTo reconnect, run:\ncodex resume ${finalId}\n`,
              complete: true,
              how: 'screen',
              why: null,
            }
          },
          async run(opts: unknown) {
            remoteSpawned.push(opts)
            return { address: 'rohan/t11' }
          },
          async get(addr: string) {
            return makeTerminal(addr, {
              machine: 'rohan',
              state: 'live',
              engine: 'codex',
              cwd: '/home/remote/work',
            })
          },
          async label() {},
        }
        const remoteService = new HerdrTranscriptService({
          client: remoteClient,
          homeDir: home,
        })
        try {
          const remoteState = await remoteService.getTranscript('rohan/t10')
          expect(remoteScreenReads).toEqual(['rohan/t10'])
          expect(remoteState.binding).toMatchObject({
            kind: 'file',
            engine: 'codex',
            sessionId: finalId,
          })
          const remoteResumed = await resumeHerdrTerminal(
            remoteClient,
            'rohan/t10',
            {
              transcriptService: remoteService,
              launchOptions: { home },
            },
          )
          expect(remoteResumed).toMatchObject({ resumed: true, reused: false })
          expect(remoteSpawned[0]).toMatchObject({
            on: 'rohan',
            argv: expect.arrayContaining(['codex', 'resume', finalId]),
          })
        } finally {
          remoteService.dispose()
        }
      } finally {
        service.dispose()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }

    // 3. Real installed codex + isolated hc normal /quit unlabeled journey (#1186 live binary proof).
    const codexBin = Bun.which('codex')
    const hcBin = Bun.which('hc')
    if (codexBin && hcBin) {
      const root = mkdtempSync(join(tmpdir(), 'vela-1186-live-'))
      const cwd = join(root, 'work')
      const codexHome = join(root, '.codex')
      const sock = join(root, 'hc.sock')
      mkdirSync(cwd, { recursive: true })
      mkdirSync(codexHome, { recursive: true })
      mkdirSync(join(root, 'tmp'), { recursive: true })
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch() {
          const item = {
            type: 'message',
            id: 'msg_1186',
            role: 'assistant',
            phase: 'final_answer',
            status: 'completed',
            content: [
              { type: 'output_text', text: 'REPLY_MIKE_1186', annotations: [] },
            ],
          }
          const response = {
            id: crypto.randomUUID(),
            object: 'response',
            created_at: Math.floor(Date.now() / 1000),
            model: 'gpt-5.4',
            status: 'completed',
            output: [item],
            usage: { input_tokens: 16, output_tokens: 16, total_tokens: 32 },
          }
          const events = [
            {
              type: 'response.created',
              response: { ...response, status: 'in_progress', output: [] },
            },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { ...item, status: 'in_progress', content: [] },
            },
            {
              type: 'response.output_text.delta',
              output_index: 0,
              content_index: 0,
              item_id: item.id,
              delta: 'REPLY_MIKE_1186',
            },
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response },
          ]
          const sse = events
            .map(
              (ev, sequence_number) =>
                `event: ${ev.type}\ndata: ${JSON.stringify({ ...ev, sequence_number })}\n\n`,
            )
            .join('')
          return new Response(sse, {
            headers: { 'content-type': 'text/event-stream' },
          })
        },
      })
      writeFileSync(
        join(codexHome, 'config.toml'),
        `model_provider="mock"\nmodel="gpt-5.4"\ncheck_for_update_on_startup=false\n[features]\nplugins=false\n[analytics]\nenabled=false\n[model_providers.mock]\nname="mock"\nbase_url="http://127.0.0.1:${server.port}/v1"\nwire_api="responses"\n[projects."${cwd}"]\ntrust_level="trusted"\n`,
      )
      const hcEnv = {
        ...process.env,
        HOME: root,
        CODEX_HOME: codexHome,
        HC_SOCKET: sock,
        TMPDIR: join(root, 'tmp'),
        XDG_CONFIG_HOME: join(root, 'cfg'),
        XDG_STATE_HOME: join(root, 'state'),
        XDG_DATA_HOME: join(root, 'data'),
        XDG_RUNTIME_DIR: join(root, 'run'),
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        all_proxy: '',
      }
      const hc = (...args: string[]) =>
        execFileSync(hcBin, args, { cwd, env: hcEnv, encoding: 'utf8' })
      try {
        hc('server', 'start')
        const { address } = JSON.parse(
          hc(
            'run',
            '--bg',
            '--no-parent',
            '--',
            codexBin,
            '--no-daemon',
            '--no-alt-screen',
            'Say MARKER_MIKE_1186',
          ),
        )
        const replyDeadline = Date.now() + 20_000
        while (
          Date.now() < replyDeadline &&
          !hc('read', '--lines', '0', address).includes('REPLY_MIKE_1186')
        ) {
          await Bun.sleep(150)
        }
        expect(hc('read', '--lines', '0', address)).toContain('REPLY_MIKE_1186')
        await Bun.sleep(250)
        hc('send', address, '/quit')
        let finishedInfo: HerdrTerminal | undefined
        const exitDeadline = Date.now() + 10_000
        while (Date.now() < exitDeadline) {
          const raw = JSON.parse(hc('get', address))
          if (raw.state === 'finished') {
            finishedInfo = makeTerminal(address, {
              state: 'finished',
              engine: 'codex',
              cwd,
              argv: raw.argv,
              labels: raw.labels ?? {},
              title: raw.title ?? '',
              pid: null,
              exit_code: raw.exit_code,
            })
            break
          }
          await Bun.sleep(150)
        }
        expect(finishedInfo).toBeDefined()
        expect(finishedInfo!.labels['vela.session']).toBeUndefined()

        const spawnedLive: {
          argv: string[]
          labels?: Record<string, string>
        }[] = []
        const liveClient = {
          getSnapshot: (): HerdrSnapshot => ({
            connection: 'connected',
            socketPath: sock,
            herdrAppAvailable: false,
            machines: [],
            terminals: [finishedInfo!],
            templates: [],
            docs: {},
          }),
          subscribe: () => () => {},
          async fileRead(opts: { path: string }) {
            const text = await Bun.file(opts.path).text()
            const lines = text.split('\n').length
            return { text, first: 1, last: lines, lines }
          },
          async machineExec() {
            return { code: 1, stdout: '', stderr: '' }
          },
          async readScreen(term: string) {
            return {
              text: hc('read', '--lines', '0', term),
              complete: true,
              how: 'screen',
              why: null,
            }
          },
          async run(opts: { argv: string[]; labels?: Record<string, string> }) {
            spawnedLive.push(opts)
            return { address: 't-live-resumed' }
          },
          async get(addr: string) {
            return makeTerminal(addr, { state: 'live', engine: 'codex', cwd })
          },
          async label() {},
        }
        const liveService = new HerdrTranscriptService({
          client: liveClient,
          homeDir: root,
        })
        try {
          const state = await liveService.getTranscript(address)
          expect(state.binding.kind).toBe('file')
          expect(
            state.messages.some((m) => m.text.includes('REPLY_MIKE_1186')),
          ).toBe(true)
          const resumed = await resumeHerdrTerminal(liveClient, address, {
            transcriptService: liveService,
            launchOptions: { home: root },
          })
          expect(resumed).toMatchObject({ resumed: true, reused: false })
          expect(spawnedLive[0]?.argv).toContain('resume')
        } finally {
          liveService.dispose()
        }
      } finally {
        try {
          for (const t of JSON.parse(hc('ls', '--all')).terminals) {
            if (t.state === 'live') hc('kill', t.address)
            hc('rm', t.address)
          }
          hc('server', 'stop')
        } catch {}
        await server.stop(true)
        rmSync(root, { recursive: true, force: true })
      }
    }
  }, 35_000)
})
