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

    // Live Codex explicit resume argv also beats stale vela.session.
    const liveArgv = makeTerminal('t-live-argv', {
      engine: 'codex',
      state: 'live',
      argv: ['codex', 'resume', UUID_ALT],
      labels: { 'vela.session': `codex:id:${UUID_CODEX}` },
    })
    const argvClient = makeFakeClient(makeSnapshot([finOld, finNew, liveArgv]))
    expect(
      await resumeHerdrTerminal(argvClient.client, 't-fin-new', {
        launchOptions: { home: makeTempHome(), env: {} },
      }),
    ).toEqual({ resumed: true, terminal: liveArgv, reused: true })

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
})
