import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveSessionBinding,
  resolveSessionIdentityWithBinding,
} from '../../src/main/herdr/binding.ts'
import { HerdrClient } from '../../src/main/herdr/client.ts'
import { encodeClaudeCwd } from '../../src/main/herdr/parsers/normalize.ts'
import type {
  SessionBinding,
  TranscriptIO,
} from '../../src/main/herdr/parsers/types.ts'
import { resumeHerdrTerminal } from '../../src/main/herdr/resume-terminal.ts'
import {
  ensurePersistedSessionIdentity,
  formatVelaSessionLabel,
  type IdentityClaim,
  resolveSessionIdentity,
  resolveTerminalSessionIdentity,
  SESSION_IDENTITY_TIER_RANK,
  shouldUpgradeSessionIdentity,
} from '../../src/main/herdr/session-identity.ts'
import { resolveSleepSessionRef } from '../../src/main/herdr/sleep-helpers.ts'
import { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import { resolveHerdrSocket } from '../../src/main/herdr/socket.ts'
import { HerdrTranscriptService } from '../../src/main/herdr/transcript-service.ts'
import { buildAppPaletteItems } from '../../src/renderer/frame/app-palette.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'

const UUID_1 = '11111111-2222-4333-8444-555555555551'
const UUID_2 = '22222222-3333-4444-8555-666666666662'
const UUID_3 = '33333333-4444-4555-8666-777777777773'
const UUID_4 = '44444444-5555-4666-8777-888888888884'
const UUID_5 = '55555555-6666-4777-8888-999999999995'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'vela-h2-identity-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't-ext',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'claude',
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 4100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_001_000,
    records: {},
    foreground: {
      pid: 4100,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    first_message: null,
    template: null,
    identity: 'id-t-ext',
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/hc.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
}

function makeLocalIO(homeDir: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    async readLines() {
      return { text: '', first: 1, last: 0, lines: 0 }
    },
    async readLocalFile(filePath) {
      try {
        return await Bun.file(filePath).text()
      } catch {
        return null
      }
    },
    async exec() {
      return { code: 1, stdout: '', stderr: '' }
    },
  }
}

describe('Hardening Slice H2: Single Session Identity Arbiter (session-identity.ts)', () => {
  test('enforces strict monotonic tier ordering P0 > P1 > P2 > P3 > P4 independent of claim order', () => {
    expect(SESSION_IDENTITY_TIER_RANK).toEqual({
      P0: 0,
      P1: 1,
      P2: 2,
      P3: 3,
      P4: 4,
    })

    const p0: IdentityClaim = {
      engine: 'codex',
      sessionId: UUID_1,
      tier: 'P0',
      source: 'manual_override',
    }
    const p1: IdentityClaim = {
      engine: 'codex',
      sessionId: UUID_2,
      tier: 'P1',
      source: 'live_osc_7577',
    }
    const p2: IdentityClaim = {
      engine: 'codex',
      sessionId: UUID_3,
      tier: 'P2',
      source: 'live_writable_fd',
      path: `/tmp/${UUID_3}.jsonl`,
    }
    const p3: IdentityClaim = {
      engine: 'codex',
      sessionId: UUID_4,
      tier: 'P3',
      source: 'persisted_hc_label',
      labelKey: 'vela.session',
    }
    const p4: IdentityClaim = {
      engine: 'codex',
      sessionId: UUID_5,
      tier: 'P4',
      source: 'launch_argv',
    }

    // Reverse input order still selects strictly highest tier.
    expect(resolveSessionIdentity([p4, p3, p2, p1, p0])).toMatchObject({
      engine: 'codex',
      sessionId: UUID_1,
      tier: 'P0',
      source: 'manual_override',
      shouldPersistLabel: false,
    })
    expect(resolveSessionIdentity([p4, p3, p2, p1])).toMatchObject({
      engine: 'codex',
      sessionId: UUID_2,
      tier: 'P1',
      source: 'live_osc_7577',
      shouldPersistLabel: true,
    })
    expect(resolveSessionIdentity([p4, p3, p2])).toMatchObject({
      engine: 'codex',
      sessionId: UUID_3,
      tier: 'P2',
      source: 'live_writable_fd',
      path: `/tmp/${UUID_3}.jsonl`,
      shouldPersistLabel: true,
    })
    expect(resolveSessionIdentity([p4, p3])).toMatchObject({
      engine: 'codex',
      sessionId: UUID_4,
      tier: 'P3',
      source: 'persisted_hc_label',
      shouldPersistLabel: false,
    })
    expect(resolveSessionIdentity([p4])).toMatchObject({
      engine: 'codex',
      sessionId: UUID_5,
      tier: 'P4',
      source: 'launch_argv',
      shouldPersistLabel: true,
    })

    // Same-session lower-tier claim enriches winner with confirmed path, and exact matching P3 suppresses redundant write.
    const enriched = resolveSessionIdentity([
      {
        engine: 'codex',
        sessionId: UUID_2,
        tier: 'P1',
        source: 'live_osc_7577',
        pending: true,
      },
      {
        engine: 'codex',
        sessionId: UUID_2,
        tier: 'P3',
        source: 'persisted_hc_label',
        labelKey: 'vela.session',
        path: `/tmp/rollout-${UUID_2}.jsonl`,
      },
    ])
    expect(enriched).toMatchObject({
      engine: 'codex',
      sessionId: UUID_2,
      tier: 'P1',
      path: `/tmp/rollout-${UUID_2}.jsonl`,
      pending: false,
      shouldPersistLabel: false,
    })

    // Invalid / flag-like / traversal IDs are ignored across all engines.
    expect(
      resolveSessionIdentity([
        {
          engine: 'codex',
          sessionId: '--last',
          tier: 'P1',
          source: 'live_osc_7577',
        },
        {
          engine: 'claude',
          sessionId: '../../etc/passwd',
          tier: 'P2',
          source: 'live_pid_session',
        },
        {
          engine: 'vela',
          sessionId: 'bad.vela.id',
          tier: 'P3',
          source: 'persisted_hc_label',
        },
      ]),
    ).toBeNull()
  })

  test('shouldUpgradeSessionIdentity enforces monotonic upgrades, protects P0, rejects downgrades, and permits live /resume switches', () => {
    const id = (
      tier: 'P0' | 'P1' | 'P2' | 'P3' | 'P4',
      sessionId: string,
      pending = false,
    ) => ({
      engine: 'codex' as const,
      sessionId,
      tier,
      pending,
    })

    // Monotonic upgrades: null -> P4 -> P3 -> P2 -> P1 -> P0.
    expect(shouldUpgradeSessionIdentity(null, id('P4', UUID_1))).toBe(true)
    expect(
      shouldUpgradeSessionIdentity(id('P4', UUID_1), id('P3', UUID_2)),
    ).toBe(true)
    expect(
      shouldUpgradeSessionIdentity(id('P3', UUID_2), id('P2', UUID_3)),
    ).toBe(true)
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3), id('P1', UUID_4)),
    ).toBe(true)
    expect(
      shouldUpgradeSessionIdentity(id('P1', UUID_4), id('P0', UUID_5)),
    ).toBe(true)

    // Downgrades are strictly rejected.
    expect(shouldUpgradeSessionIdentity(id('P2', UUID_3), null)).toBe(false)
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3), id('P3', UUID_2)),
    ).toBe(false)
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3), id('P4', UUID_1)),
    ).toBe(false)
    expect(
      shouldUpgradeSessionIdentity(id('P3', UUID_2), id('P4', UUID_1)),
    ).toBe(false)
    expect(
      shouldUpgradeSessionIdentity(id('P0', UUID_5), id('P1', UUID_4)),
    ).toBe(false)
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3), id('P2', UUID_4, true)),
    ).toBe(false)

    // Same-tier pending -> confirmed promotion & live in-TUI `/resume` switches are permitted.
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3, true), id('P2', UUID_3)),
    ).toBe(true)
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3), id('P2', UUID_3)),
    ).toBe(false)
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3), id('P2', UUID_4), {
        isLive: true,
      }),
    ).toBe(true)
    expect(
      shouldUpgradeSessionIdentity(id('P1', UUID_3), id('P1', UUID_4), {
        isLive: true,
      }),
    ).toBe(true)
    expect(
      shouldUpgradeSessionIdentity(id('P2', UUID_3), id('P2', UUID_4), {
        isLive: false,
      }),
    ).toBe(false)
  })

  test('ensurePersistedSessionIdentity writes through unconditionally for non-GUI terminals across all 5 engines while protecting P0 and P3', async () => {
    const writes: Array<[string, Record<string, string>]> = []
    const labelFn = async (addr: string, labels: Record<string, string>) => {
      writes.push([addr, labels])
    }
    const persisted = new Set<string>()

    // Non-GUI terminal (ZERO `vela.gui` label!) persists P2, P1, and P4 (when `vela.session` absent) across all 5 engines.
    for (const [engine, sessionId, tier, source] of [
      ['claude', UUID_1, 'P2', 'live_pid_session'],
      ['codex', UUID_2, 'P1', 'live_osc_7577'],
      ['agy', UUID_3, 'P2', 'live_lock'],
      ['pi', UUID_4, 'P4', 'launch_argv'],
      ['vela', 'sess_ext_99', 'P4', 'launch_argv'],
    ] as const) {
      const address = `ext-${engine}`
      const identity = resolveSessionIdentity([
        { engine, sessionId, tier, source },
      ])
      const res = await ensurePersistedSessionIdentity({
        terminal: { address, labels: {} },
        identity,
        labelFn,
        persisted,
      })
      expect(res).toEqual({
        written: true,
        label: formatVelaSessionLabel(engine, sessionId),
        reason: 'persisted',
      })
    }
    expect(writes).toEqual([
      ['ext-claude', { 'vela.session': `claude:id:${UUID_1}` }],
      ['ext-codex', { 'vela.session': `codex:id:${UUID_2}` }],
      ['ext-agy', { 'vela.session': `agy:id:${UUID_3}` }],
      ['ext-pi', { 'vela.session': `pi:id:${UUID_4}` }],
      ['ext-vela', { 'vela.session': 'vela:id:sess_ext_99' }],
    ])

    // Duplicate write is deduplicated; identical existing label is already_persisted.
    const dup = await ensurePersistedSessionIdentity({
      terminal: { address: 'ext-claude', labels: {} },
      identity: resolveSessionIdentity([
        {
          engine: 'claude',
          sessionId: UUID_1,
          tier: 'P2',
          source: 'live_pid_session',
        },
      ]),
      labelFn,
      persisted,
    })
    expect(dup.reason).toBe('deduplicated')
    expect(writes).toHaveLength(5)

    const already = await ensurePersistedSessionIdentity({
      terminal: {
        address: 'ext-claude',
        labels: { 'vela.session': `claude:id:${UUID_1}` },
      },
      identity: resolveSessionIdentity([
        {
          engine: 'claude',
          sessionId: UUID_1,
          tier: 'P2',
          source: 'live_pid_session',
        },
      ]),
      labelFn,
      persisted,
    })
    expect(already.reason).toBe('already_persisted')

    // P4 MUST NOT overwrite an existing valid P3 `vela.session` label.
    const p4Blocked = await ensurePersistedSessionIdentity({
      terminal: {
        address: 'ext-codex',
        labels: { 'vela.session': `codex:id:${UUID_2}` },
      },
      identity: resolveSessionIdentity([
        {
          engine: 'codex',
          sessionId: UUID_5,
          tier: 'P4',
          source: 'launch_argv',
        },
      ]),
      labelFn,
      persisted,
    })
    expect(p4Blocked).toEqual({
      written: false,
      label: null,
      reason: 'not_persistable',
    })

    // P0 manual override MUST NEVER be overwritten by lower-tier claims.
    const p0Blocked = await ensurePersistedSessionIdentity({
      terminal: { address: 'ext-codex', labels: {} },
      identity: resolveSessionIdentity([
        {
          engine: 'codex',
          sessionId: UUID_3,
          tier: 'P1',
          source: 'live_osc_7577',
        },
      ]),
      hasManualOverride: true,
      labelFn,
      persisted,
    })
    expect(p0Blocked).toEqual({
      written: false,
      label: null,
      reason: 'manual_override',
    })

    // Transient RPC failure clears dedup entry so the next attempt retries cleanly.
    let failOnce = true
    const retryPersisted = new Set<string>()
    const flakyLabelFn = async (
      addr: string,
      labels: Record<string, string>,
    ) => {
      if (failOnce) {
        failOnce = false
        throw new Error('hc socket temporarily busy')
      }
      writes.push([addr, labels])
    }
    const idRetry = resolveSessionIdentity([
      {
        engine: 'codex',
        sessionId: UUID_3,
        tier: 'P2',
        source: 'live_writable_fd',
      },
    ])
    expect(
      (
        await ensurePersistedSessionIdentity({
          terminal: { address: 't-flaky', labels: {} },
          identity: idRetry,
          labelFn: flakyLabelFn,
          persisted: retryPersisted,
        })
      ).reason,
    ).toBe('write_failed')
    expect(
      (
        await ensurePersistedSessionIdentity({
          terminal: { address: 't-flaky', labels: {} },
          identity: idRetry,
          labelFn: flakyLabelFn,
          persisted: retryPersisted,
        })
      ).reason,
    ).toBe('persisted')
  })

  test('non-GUI Claude terminal writes through on initial bind and /resume, then recovers O(1) after exit and cache eviction', async () => {
    const home = makeTempDir('vela-h2-claude-')
    const sessionsDir = join(home, '.claude', 'sessions')
    const projDir = join(
      home,
      '.claude',
      'projects',
      encodeClaudeCwd('/workspace/app'),
    )
    mkdirSync(sessionsDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })

    const writeClaudeJsonl = (id: string, prompt: string) => {
      writeFileSync(
        join(projDir, `${id}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          uuid: `u-${id}`,
          timestamp: '2026-12-26T10:00:00.000Z',
          message: { role: 'user', content: prompt },
        })}\n`,
      )
    }
    writeClaudeJsonl(UUID_1, 'Initial external hc run prompt')
    writeClaudeJsonl(UUID_2, 'Resumed after /resume inside external TUI')
    writeFileSync(
      join(sessionsDir, '4100.json'),
      JSON.stringify({ pid: 4100, sessionId: UUID_1, cwd: '/workspace/app' }),
    )

    // External `hc run claude`: NO `vela.gui=1`, NO `vela.session`!
    let term = makeTerminal({
      address: 't-ext-claude',
      labels: {},
      pid: 4100,
      foreground: {
        pid: 4100,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/app',
      },
    })
    const listeners = new Set<(s: HerdrSnapshot) => void>()
    const labelWrites: Array<[string, Record<string, string>]> = []
    const client = {
      getSnapshot: () => makeSnapshot([term]),
      subscribe: (fn: (s: HerdrSnapshot) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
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
      label: async (addr: string, labels: Record<string, string>) => {
        labelWrites.push([addr, labels])
        if (addr === term.address) {
          term = { ...term, labels: { ...term.labels, ...labels } }
        }
      },
    }

    const svc1 = new HerdrTranscriptService({
      client,
      homeDir: home,
      io: makeLocalIO(home),
    })
    try {
      // 1. Initial bind on non-GUI terminal writes `vela.session=claude:id:UUID_1`.
      const s1 = await svc1.getTranscript('t-ext-claude', false, true)
      expect(s1.binding).toMatchObject({
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_1,
        source: 'pid',
      })
      expect(term.labels['vela.session']).toBe(`claude:id:${UUID_1}`)
      expect(labelWrites).toEqual([
        ['t-ext-claude', { 'vela.session': `claude:id:${UUID_1}` }],
      ])

      // 2. User runs `/resume UUID_2` in TUI -> PID session file updates -> write-through updates `vela.session`.
      writeFileSync(
        join(sessionsDir, '4100.json'),
        JSON.stringify({ pid: 4100, sessionId: UUID_2, cwd: '/workspace/app' }),
      )
      const s2 = await svc1.getTranscript('t-ext-claude', false, true)
      expect(s2.binding).toMatchObject({
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_2,
        source: 'pid',
      })
      expect(term.labels['vela.session']).toBe(`claude:id:${UUID_2}`)
    } finally {
      svc1.dispose()
    }

    // 3. Process exits (PID file gone, state finished) + fresh service (0 cache, simulates host restart):
    //    O(1) recovery from persisted `vela.session` label!
    rmSync(join(sessionsDir, '4100.json'))
    term = {
      ...term,
      state: 'finished',
      pid: null,
      foreground: null,
      status: null,
      finished_ms: 1_700_000_050_000,
    }
    const svc2 = new HerdrTranscriptService({
      client,
      homeDir: home,
      io: makeLocalIO(home),
    })
    try {
      const recovered = await svc2.getTranscript('t-ext-claude', false, true)
      expect(recovered.binding).toEqual({
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_2,
        source: 'label',
      })
      expect(recovered.messages.map((m) => m.text)).toEqual([
        'Resumed after /resume inside external TUI',
      ])
    } finally {
      svc2.dispose()
    }

    // 4. Finished shell-hosted terminal (`/bin/zsh -l`) with persisted `vela.session` also recovers cleanly.
    const finishedShellHosted = await resolveSessionIdentityWithBinding({
      terminal: {
        address: 't-shell-hosted',
        machine: null,
        cwd: '/workspace/app',
        argv: ['/bin/zsh', '-l'],
        state: 'finished',
        labels: { 'vela.session': `claude:id:${UUID_2}` },
        pid: null,
        foreground: null,
        status: null,
        turn: 2,
      },
      io: makeLocalIO(home),
    })
    expect(finishedShellHosted.identity).toMatchObject({
      engine: 'claude',
      sessionId: UUID_2,
      tier: 'P3',
      source: 'persisted_hc_label',
    })
    expect(finishedShellHosted.binding).toMatchObject({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_2,
      source: 'label',
    })
  })

  test('sleep & resume flows enforce P0 > P1 > P2 > P3 > P4 and persist vela.session for non-GUI terminals', async () => {
    const dir = makeTempDir('vela-h2-sleep-')
    const sleepLabelWrites: Array<[string, Record<string, string>]> = []
    let term = makeTerminal({
      address: 't-ext-codex',
      engine: 'codex',
      argv: ['codex', '--no-daemon'],
      labels: {}, // Non-GUI, no `vela.gui=1`, no `vela.session`!
      pid: 300,
      foreground: {
        pid: 300,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/workspace/app',
      },
      status: { state: 'idle', app: 'codex' },
      records: { '7577': { state: 'idle', msg: `codex resume ${UUID_2}` } },
    })

    // P0 manual override beats P1 OSC 7577 on sleep resolution (fixes prior inversion!).
    const manualSleepRef = await resolveSleepSessionRef(term, async () => ({
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: UUID_1,
        path: `/tmp/${UUID_1}.jsonl`,
        source: 'manual',
      },
    }))
    expect(manualSleepRef).toEqual({
      engine: 'codex',
      sessionId: UUID_1,
      path: `/tmp/${UUID_1}.jsonl`,
    })

    // Sleeping an unlabeled non-GUI terminal writes `vela.session` unconditionally before quitting!
    const launches: Array<{
      argv?: string[]
      labels?: Record<string, string>
    }> = []
    const sleepSvc = new HerdrSleepService({
      client: {
        getSnapshot: () => makeSnapshot([term]),
        get: async () => term,
        keys: async () => {
          term = { ...term, state: 'finished', status: null }
          return { sent: true }
        },
        kill: async () => term,
        rm: async () => {},
        readScreen: async () => ({ text: 'idle', cols: 80, rows: 24 }),
        label: async (addr, labels) => {
          sleepLabelWrites.push([addr, labels])
          term = { ...term, labels: { ...term.labels, ...labels } }
        },
        attach: async () => {
          throw new Error('unexpected attach')
        },
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async (input) => {
        launches.push({ argv: input.argv, labels: input.labels })
        return makeTerminal({
          address: 't-ext-codex-awake',
          engine: 'codex',
          labels: input.labels ?? {},
        })
      },
      resolveActiveBinding: async () => ({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: UUID_3,
          path: `/tmp/${UUID_3}.jsonl`,
          source: 'pid',
        },
      }),
      stateDir: dir,
      psRunner: async () => '  300 1 00:05:00 codex --no-daemon\n',
      sleep: async () => {},
      pollMs: 1,
      quitGraceMs: 10,
    })

    try {
      const slept = await sleepSvc.sleepTerminal('t-ext-codex')
      expect(slept.slept).toBe(true)
      // P1 OSC 7577 (UUID_2) beat P2 pid (UUID_3) and wrote through `vela.session=codex:id:UUID_2`!
      expect(sleepLabelWrites).toEqual([
        ['t-ext-codex', { 'vela.session': `codex:id:${UUID_2}` }],
      ])
      expect(term.labels['vela.session']).toBe(`codex:id:${UUID_2}`)

      const woken = await sleepSvc.wakeTerminal('t-ext-codex')
      expect(woken.woken).toBe(true)
      expect(launches[0]?.argv).toContain(UUID_2)
      expect(launches[0]?.labels?.['vela.session']).toBe(`codex:id:${UUID_2}`)
    } finally {
      sleepSvc.dispose()
    }

    // Resume on an unlabeled finished external terminal writes through `vela.session` onto the finished terminal too!
    const finishedUnlabeled = makeTerminal({
      address: 't-fin-ext',
      engine: 'codex',
      state: 'finished',
      labels: {},
      argv: ['codex', 'resume', UUID_4],
      foreground: null,
      pid: null,
      status: null,
    })
    const resumeLabelWrites: Array<[string, Record<string, string>]> = []
    const resumed = await resumeHerdrTerminal(
      {
        getSnapshot: () => makeSnapshot([finishedUnlabeled]),
        run: async () => ({ address: 't-fin-ext-resumed' }),
        get: async (addr) =>
          makeTerminal({
            address: addr,
            engine: 'codex',
            state: 'live',
            labels: { 'vela.session': `codex:id:${UUID_4}` },
          }),
        label: async (addr, labels) => {
          resumeLabelWrites.push([addr, labels])
        },
      },
      't-fin-ext',
      { launchOptions: { home: dir, env: {} } },
    )
    expect(resumed.resumed).toBe(true)
    expect(resumeLabelWrites).toContainEqual([
      't-fin-ext',
      { 'vela.session': `codex:id:${UUID_4}` },
    ])
  })

  test('app-palette has zero Codex UI special-casing and relies solely on canonical resumable identity', () => {
    const finCodexUnlabeled = makeTerminal({
      address: 't-codex-unlabeled',
      engine: 'codex',
      state: 'finished',
      argv: ['codex', '--no-daemon'],
      labels: {},
      foreground: null,
      pid: null,
      status: null,
    })
    const finCodexLabeled = makeTerminal({
      address: 't-codex-labeled',
      engine: 'codex',
      state: 'finished',
      argv: ['codex', '--no-daemon'],
      labels: { 'vela.session': `codex:id:${UUID_1}` },
      foreground: null,
      pid: null,
      status: null,
    })
    const finClaudeUnlabeled = makeTerminal({
      address: 't-claude-unlabeled',
      engine: 'claude',
      state: 'finished',
      argv: ['claude'],
      labels: {},
      foreground: null,
      pid: null,
      status: null,
    })

    const noop = () => {}
    const items = buildAppPaletteItems({
      locale: 'en',
      projects: [],
      sessions: {},
      herdrSnapshot: makeSnapshot([
        finCodexUnlabeled,
        finCodexLabeled,
        finClaudeUnlabeled,
      ]),
      hasSessionsRail: false,
      panelOpen: false,
      sidebarCollapsed: false,
      canInspect: false,
      inspectorOpen: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      openProjectPage: noop,
      openSession: noop,
      openAgent: noop,
      resumeAgent: noop,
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

    expect(
      items.find((i) => i.id === 'agent:t-codex-unlabeled')?.keywords,
    ).not.toContain('resume')
    expect(
      items.find((i) => i.id === 'agent:t-claude-unlabeled')?.keywords,
    ).not.toContain('resume')
    expect(
      items.find((i) => i.id === 'agent:t-codex-labeled')?.keywords,
    ).toContain('resume')
  })

  test('resolveTerminalSessionIdentity merges active binding, cached binding, and static claims via one arbiter', () => {
    const terminal = makeTerminal({
      address: 't-merge',
      engine: 'codex',
      argv: ['codex', '--no-daemon'],
      foreground: {
        pid: 4100,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/workspace/app',
      },
      status: { state: 'idle', app: 'codex' },
      labels: { 'vela.session': `codex:id:${UUID_1}` },
      records: { '7577': { state: 'idle', msg: `codex resume ${UUID_2}` } },
    })
    const pidBinding: SessionBinding = {
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_3,
      path: `/tmp/${UUID_3}.jsonl`,
      source: 'pid',
    }
    const manualBinding: SessionBinding = {
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_4,
      path: `/tmp/${UUID_4}.jsonl`,
      source: 'manual',
    }

    // P1 OSC 7577 beats P2 pid binding and P3 label.
    expect(
      resolveTerminalSessionIdentity({
        terminal,
        activeBinding: pidBinding,
      }),
    ).toMatchObject({
      engine: 'codex',
      sessionId: UUID_2,
      tier: 'P1',
      shouldPersistLabel: true,
    })

    // P0 manual binding beats P1 OSC 7577.
    expect(
      resolveTerminalSessionIdentity({
        terminal,
        activeBinding: manualBinding,
      }),
    ).toMatchObject({
      engine: 'codex',
      sessionId: UUID_4,
      tier: 'P0',
      shouldPersistLabel: false,
    })
  })

  test('resume dedup keeps pending/unbound cached bindings on the live-probe path instead of reusing stale vela.session', async () => {
    const home = makeTempDir('vela-h2-cache-probe-')
    const finA = makeTerminal({
      address: 't-fin-a',
      engine: 'codex',
      state: 'finished',
      argv: ['codex', '--no-daemon'],
      labels: { 'vela.session': `codex:id:${UUID_1}` },
      foreground: null,
      pid: null,
      status: null,
    })
    const finB = makeTerminal({
      address: 't-fin-b',
      engine: 'codex',
      state: 'finished',
      argv: ['codex', '--no-daemon'],
      labels: { 'vela.session': `codex:id:${UUID_2}` },
      foreground: null,
      pid: null,
      status: null,
    })
    // Live Codex terminal still carries stale `vela.session=UUID_1`, cached binding is pending/unbound,
    // and live runtime proof is `UUID_2`.
    const liveCodex = makeTerminal({
      address: 't-live-codex',
      engine: 'codex',
      state: 'live',
      argv: ['codex', '--no-daemon'],
      foreground: {
        pid: 4200,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/workspace/app',
      },
      status: { state: 'idle', app: 'codex' },
      labels: { 'vela.session': `codex:id:${UUID_1}` },
    })

    for (const unresolvedCache of [
      {
        kind: 'pending' as const,
        engine: 'codex',
        reason: 'awaiting_transcript' as const,
      },
      {
        kind: 'unbound' as const,
        engine: 'codex',
        reason: 'no_session_proof',
      },
    ]) {
      const probed: string[] = []
      const runCalls: Array<{ argv: string[] }> = []
      const ts = {
        getCachedBinding: (addr: string) =>
          addr === 't-live-codex' ? unresolvedCache : null,
        resolveActiveBinding: async (addr: string) => {
          if (addr === 't-live-codex') {
            probed.push(addr)
            return {
              terminal: liveCodex,
              binding: {
                kind: 'file' as const,
                engine: 'codex' as const,
                sessionId: UUID_2,
                path: `/tmp/rollout-${UUID_2}.jsonl`,
                source: 'pid' as const,
              },
              homeDir: home,
            }
          }
          return null
        },
      }
      const client = {
        getSnapshot: () => makeSnapshot([finA, finB, liveCodex]),
        run: async (opts: { argv: string[] }) => {
          runCalls.push(opts)
          return { address: 't-spawned-a' }
        },
        get: async (addr: string) =>
          makeTerminal({ address: addr, engine: 'codex', state: 'live' }),
        label: async () => {},
      }

      // Resuming A MUST probe liveCodex, see live UUID_2, and spawn a fresh tab for A (NOT reuse liveCodex).
      const resA = await resumeHerdrTerminal(client, 't-fin-a', {
        transcriptService: ts,
        launchOptions: { home, env: {} },
      })
      expect(probed).toEqual(['t-live-codex'])
      expect(resA.resumed).toBe(true)
      if (resA.resumed) expect(resA.reused).toBe(false)
      expect(runCalls).toHaveLength(1)
      expect(runCalls[0]?.argv).toContain(UUID_1)

      // Resuming B MUST reuse liveCodex (matched live UUID_2).
      const resB = await resumeHerdrTerminal(client, 't-fin-b', {
        transcriptService: ts,
        launchOptions: { home, env: {} },
      })
      expect(resB).toEqual({
        resumed: true,
        terminal: liveCodex,
        reused: true,
      })
    }

    // Also verify when resolveActiveBinding returns `pending` for liveCodex, dedup does NOT fall back to stale label A.
    const spawnOnPending: Array<{ argv: string[] }> = []
    const resPending = await resumeHerdrTerminal(
      {
        getSnapshot: () => makeSnapshot([finA, liveCodex]),
        run: async (opts: { argv: string[] }) => {
          spawnOnPending.push(opts)
          return { address: 't-spawned-pending' }
        },
        get: async (addr: string) =>
          makeTerminal({ address: addr, engine: 'codex', state: 'live' }),
        label: async () => {},
      },
      't-fin-a',
      {
        transcriptService: {
          getCachedBinding: () => null,
          resolveActiveBinding: async (addr: string) =>
            addr === 't-live-codex'
              ? {
                  terminal: liveCodex,
                  binding: {
                    kind: 'pending' as const,
                    engine: 'codex',
                    sessionId: UUID_2,
                    reason: 'awaiting_transcript' as const,
                  },
                  homeDir: home,
                }
              : null,
        },
        launchOptions: { home, env: {} },
      },
    )
    expect(resPending.resumed).toBe(true)
    if (resPending.resumed) expect(resPending.reused).toBe(false)
    expect(spawnOnPending).toHaveLength(1)
  })

  test('pi.session_file only enriches a winning pi identity when its embedded session ID matches', async () => {
    const home = makeTempDir('vela-h2-pi-mismatch-')
    const piDir = join(home, '.pi', 'agent', 'sessions', '--repo--')
    mkdirSync(piDir, { recursive: true })
    const fileA = join(piDir, `2026-12-26T10-00-00_${UUID_1}.jsonl`)
    const fileB = join(piDir, `2026-12-26T10-05-00_${UUID_2}.jsonl`)
    writeFileSync(fileA, '{"type":"session"}\n')
    writeFileSync(fileB, '{"type":"session"}\n')

    // Mismatched stale `pi.session_file` (UUID_1) with updated `vela.session` (UUID_2):
    // MUST NOT attach UUID_1's file path to UUID_2!
    const mismatchedPi = makeTerminal({
      address: 't-pi-switch',
      engine: 'pi',
      state: 'finished',
      argv: ['pi'],
      foreground: null,
      pid: null,
      status: null,
      labels: {
        'vela.session': `pi:id:${UUID_2}`,
        'pi.session_file': fileA,
      },
    })
    const mismatchedId = resolveTerminalSessionIdentity({
      terminal: mismatchedPi,
    })
    expect(mismatchedId).toMatchObject({
      engine: 'pi',
      sessionId: UUID_2,
      tier: 'P3',
    })
    expect(mismatchedId?.path).toBeUndefined()

    const sleepRef = await resolveSleepSessionRef(mismatchedPi)
    expect(sleepRef).toEqual({ engine: 'pi', sessionId: UUID_2 })

    const runCalls: Array<{ argv: string[]; labels?: Record<string, string> }> =
      []
    const resumed = await resumeHerdrTerminal(
      {
        getSnapshot: () => makeSnapshot([mismatchedPi]),
        run: async (opts) => {
          runCalls.push({ argv: opts.argv, labels: opts.labels })
          return { address: 't-pi-resumed' }
        },
        get: async (addr) =>
          makeTerminal({ address: addr, engine: 'pi', state: 'live' }),
        label: async () => {},
      },
      't-pi-switch',
      { launchOptions: { home, env: {} } },
    )
    expect(resumed.resumed).toBe(true)
    expect(runCalls[0]?.argv).toContain(UUID_2)
    expect(runCalls[0]?.argv).not.toContain(fileA)
    expect(runCalls[0]?.labels?.['vela.session']).toBe(`pi:id:${UUID_2}`)

    // Matching `pi.session_file` (UUID_2) with `vela.session` (UUID_2) DOES enrich path cleanly.
    const matchedPi = makeTerminal({
      ...mismatchedPi,
      labels: {
        'vela.session': `pi:id:${UUID_2}`,
        'pi.session_file': fileB,
      },
    })
    expect(
      resolveTerminalSessionIdentity({ terminal: matchedPi }),
    ).toMatchObject({
      engine: 'pi',
      sessionId: UUID_2,
      tier: 'P3',
      path: fileB,
    })
    expect(await resolveSleepSessionRef(matchedPi)).toEqual({
      engine: 'pi',
      sessionId: UUID_2,
      path: fileB,
    })
  })

  test('real isolated hc daemon: external non-GUI `hc run` writes through vela.session across /resume and recovers O(1) after exit', async () => {
    const hcBin = Bun.which('hc')
    if (!hcBin) return

    const root = makeTempDir('vela-h2-real-hc-')
    const stateHome = join(root, 'st')
    const home = join(root, 'h')
    const cwd = join(root, 'w')
    const sessionsDir = join(home, '.claude', 'sessions')
    const projDir = join(home, '.claude', 'projects', encodeClaudeCwd(cwd))
    mkdirSync(stateHome, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    writeFileSync(
      join(projDir, `${UUID_1}.jsonl`),
      `${JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-12-26T10:00:00.000Z',
        message: { role: 'user', content: 'External non-GUI turn 1' },
      })}\n`,
    )
    writeFileSync(
      join(projDir, `${UUID_2}.jsonl`),
      `${JSON.stringify({
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-12-26T10:05:00.000Z',
        message: { role: 'user', content: 'Switched via /resume to UUID_2' },
      })}\n`,
    )

    // Minimal fake `claude` executable so external `hc run --bg --keep` spawns a real PTY
    // without `vela.gui=1` and holds a real live PID for `.claude/sessions/<pid>.json`.
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const fakeClaude = join(binDir, 'claude')
    writeFileSync(fakeClaude, '#!/bin/sh\ntrap "exit 0" TERM INT\nsleep 30\n', {
      mode: 0o755,
    })

    const hcEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      XDG_STATE_HOME: stateHome,
      XDG_CONFIG_HOME: join(root, 'cfg'),
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    }
    delete hcEnv.XDG_RUNTIME_DIR
    delete hcEnv.HC_SOCKET
    delete hcEnv.HC_SESSION
    delete hcEnv.VELA_HERDR_SOCKET

    let client: HerdrClient | null = null
    let svc1: HerdrTranscriptService | null = null
    let svc2: HerdrTranscriptService | null = null
    let address = ''
    try {
      const startRes = spawnSync(hcBin, ['ls', '--json'], {
        env: hcEnv,
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(startRes.status).toBe(0)

      const sockRes = resolveHerdrSocket({ env: hcEnv, home })
      expect(sockRes.kind).toBe('socket')
      const socketPath = sockRes.kind === 'socket' ? sockRes.path : ''

      // Launch external non-GUI terminal via real `hc run --bg --keep --json` (ZERO `vela.gui` or `vela.session` labels!).
      const runOut = spawnSync(
        hcBin,
        ['run', '--bg', '--keep', '--json', '--cwd', cwd, '--', fakeClaude],
        { env: hcEnv, encoding: 'utf8', timeout: 10_000 },
      )
      expect(runOut.status).toBe(0)
      const parsedRun = JSON.parse(runOut.stdout) as { address?: string }
      address = parsedRun.address?.trim() ?? ''
      expect(address.length).toBeGreaterThan(0)

      client = new HerdrClient({ socketPath, home, env: hcEnv })
      client.start()
      const connectDeadline = Date.now() + 8_000
      while (Date.now() < connectDeadline) {
        const snap = client.getSnapshot()
        const found = snap.terminals.find((t) => t.address === address)
        if (
          snap.connection === 'connected' &&
          found &&
          found.state === 'live' &&
          found.pid
        ) {
          break
        }
        await Bun.sleep(40)
      }
      const liveTerm = await client.get(address)
      expect(liveTerm.labels['vela.gui']).toBeUndefined()
      expect(liveTerm.labels['vela.session']).toBeUndefined()
      const targetPid = liveTerm.foreground?.pid ?? liveTerm.pid
      expect(typeof targetPid).toBe('number')

      // Write real `.claude/sessions/<pid>.json` for UUID_1 and bind via HerdrTranscriptService.
      writeFileSync(
        join(sessionsDir, `${targetPid}.json`),
        JSON.stringify({ pid: targetPid, sessionId: UUID_1, cwd }),
      )

      svc1 = new HerdrTranscriptService({ client, homeDir: home })
      const firstState = await svc1.getTranscript(address, false, true)
      expect(firstState.binding).toMatchObject({
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_1,
        source: 'pid',
      })

      // Wait for real `hc label` write-through to land on the real `hc` daemon.
      const waitForLabel = async (expected: string) => {
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          const cur = await client!.get(address)
          if (cur.labels['vela.session'] === expected) return cur
          await Bun.sleep(40)
        }
        return client!.get(address)
      }
      const afterFirst = await waitForLabel(`claude:id:${UUID_1}`)
      expect(afterFirst.labels['vela.session']).toBe(`claude:id:${UUID_1}`)
      expect(afterFirst.labels['vela.gui']).toBeUndefined()

      // Simulate in-TUI `/resume` switching live PID session file to UUID_2.
      writeFileSync(
        join(sessionsDir, `${targetPid}.json`),
        JSON.stringify({ pid: targetPid, sessionId: UUID_2, cwd }),
      )
      const secondState = await svc1.getTranscript(address, false, true)
      expect(secondState.binding).toMatchObject({
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_2,
        source: 'pid',
      })
      const afterResume = await waitForLabel(`claude:id:${UUID_2}`)
      expect(afterResume.labels['vela.session']).toBe(`claude:id:${UUID_2}`)

      svc1.dispose()
      svc1 = null

      // Kill process and remove PID file so only real `hc` persisted `vela.session` remains.
      await client.kill(address)
      rmSync(join(sessionsDir, `${targetPid}.json`), { force: true })
      const exitDeadline = Date.now() + 5_000
      while (Date.now() < exitDeadline) {
        const cur = client
          .getSnapshot()
          .terminals.find((t) => t.address === address)
        if (cur && cur.state !== 'live') break
        await Bun.sleep(40)
      }

      // Brand-new HerdrTranscriptService (0 memory cache) recovers UUID_2 in O(1) from real `hc` label!
      svc2 = new HerdrTranscriptService({ client, homeDir: home })
      const recovered = await svc2.getTranscript(address, false, true)
      expect(recovered.binding).toEqual({
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_2,
        source: 'label',
      })
      expect(recovered.messages.map((m) => m.text)).toEqual([
        'Switched via /resume to UUID_2',
      ])

      // Verify direct `resolveSessionBinding` matches `O(1)` recovery on the finished real `hc` terminal.
      const finishedFromHc = await client.get(address)
      const directBound = await resolveSessionBinding({
        terminal: finishedFromHc,
        io: makeLocalIO(home),
      })
      expect(directBound).toMatchObject({
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_2,
        source: 'label',
      })
    } finally {
      svc1?.dispose()
      svc2?.dispose()
      if (address) await client?.kill(address).catch(() => {})
      client?.stop()
      spawnSync(hcBin, ['server', 'stop'], {
        env: hcEnv,
        encoding: 'utf8',
        timeout: 5_000,
      })
    }
  }, 20_000)
})
