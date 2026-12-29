import { afterEach, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHostServiceRouter } from '../src/main/protocol-router/index.ts'
import {
  parseClaudeOAuthUsagePayload,
  parseCodexRateLimitsFromLines,
  UsageQuotasService,
} from '../src/main/usage/quotas.ts'
import { registerUsageDomain } from '../src/main/usage/router-domain.ts'
import {
  createUsageService,
  type UsageService,
} from '../src/main/usage/service.ts'
import type { RemoteMachineExec } from '../src/main/usage/types.ts'

const tempDirs: string[] = []
const openServices: UsageService[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function trackService(service: UsageService): UsageService {
  openServices.push(service)
  return service
}

function writeJsonl(filePath: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const text = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n')
  writeFileSync(filePath, `${text}\n`, 'utf8')
}

function makePythonRemoteExec(remoteHome: string): RemoteMachineExec {
  return async ({ argv, input }) =>
    await new Promise((resolveExec) => {
      const child = execFile(
        argv[0]!,
        argv.slice(1),
        { env: { ...process.env, HOME: remoteHome } },
        (err, stdout, stderr) => {
          resolveExec({
            stdout: String(stdout),
            stderr: String(stderr),
            code: err ? 1 : 0,
          })
        },
      )
      child.stdin?.end(input ?? '')
    })
}

afterEach(() => {
  for (const s of openServices.splice(0)) s.dispose()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slice 1 adversarial review regressions (B1-B7 + polish)', () => {
  test('B1: remote maxEvents stops at exact per-line byte offset with 0 dropped events on next sync', async () => {
    const localHome = makeTempDir('vela-b1-local-')
    const remoteHome = makeTempDir('vela-b1-remote-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    writeJsonl(
      join(remoteHome, '.claude', 'projects', 'p1', 'many.jsonl'),
      [1, 2, 3, 4].map((n) => ({
        type: 'assistant',
        sessionId: 'rs-b1',
        timestamp: `2026-12-28T05:0${n}:00Z`,
        message: {
          id: `m-${n}`,
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100 * n, output_tokens: 10 * n },
        },
      })),
    )

    const service = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        remoteExec: makePythonRemoteExec(remoteHome),
        getConnectedHosts: () => ['box-b1'],
        maxRemoteEventsPerHost: 2,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )

    const r1 = await service.refresh({ includeRemote: true, forceRemote: true })
    expect(r1.addedEvents).toBe(2)
    let stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(2)
    expect(stats.summary.inputTokens).toBe(300) // 100 + 200

    // Follow-up sync resumes right at line 2's end offset and collects lines 3 & 4.
    const r2 = await service.refresh({ includeRemote: true, forceRemote: true })
    expect(r2.addedEvents).toBe(2)
    stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(4)
    expect(stats.summary.inputTokens).toBe(1000) // 100 + 200 + 300 + 400
    expect(stats.summary.outputTokens).toBe(100) // 10 + 20 + 30 + 40

    // Third sync sees 0 remaining events.
    const r3 = await service.refresh({ includeRemote: true, forceRemote: true })
    expect(r3.addedEvents).toBe(0)
  })

  test('B2: remote spec passed via stdin (not argv), non-SSH timed_out -> timeout, truncated -> error without advancing watermarks', async () => {
    const localHome = makeTempDir('vela-b2-local-')
    const remoteHome = makeTempDir('vela-b2-remote-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')
    writeJsonl(join(remoteHome, '.claude', 'projects', 'p1', 'r.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'rs-b2',
        timestamp: '2026-12-28T05:00:00Z',
        message: {
          id: 'mb2',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 250, output_tokens: 25 },
        },
      },
    ])

    const seenArgv: string[][] = []
    const seenInput: Array<string | Uint8Array | undefined> = []
    let simulateTruncated = true
    const pyExec = makePythonRemoteExec(remoteHome)

    const exec: RemoteMachineExec = async (req) => {
      seenArgv.push(req.argv)
      seenInput.push(req.input)
      if (req.on === 'box-timeout') {
        return { stdout: '', stderr: '', code: null, timed_out: true }
      }
      const real = await pyExec(req)
      if (req.on === 'box-trunc' && simulateTruncated) {
        return { ...real, truncated: true }
      }
      return real
    }

    const service = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        remoteExec: exec,
        getConnectedHosts: () => ['box-timeout', 'box-trunc'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )

    const r1 = await service.refresh({ includeRemote: true, forceRemote: true })
    // Verify argv carries ONLY ['python3', '-c', script], never specJson.
    for (const argv of seenArgv) {
      expect(argv).toHaveLength(3)
      expect(argv[0]).toBe('python3')
      expect(argv[1]).toBe('-c')
    }
    for (const inp of seenInput) {
      expect(typeof inp).toBe('string')
      expect(() => JSON.parse(String(inp))).not.toThrow()
    }

    const byHost = new Map(r1.remoteHosts.map((h) => [h.host, h.status]))
    expect(byHost.get('box-timeout')).toBe('timeout')
    expect(byHost.get('box-trunc')).toBe('error')
    expect(service.store.listWatermarks('box-trunc').size).toBe(0)

    // Next non-truncated sync succeeds and ingests the full file because watermark was not advanced.
    simulateTruncated = false
    const r2 = await service.refresh({ includeRemote: true, forceRemote: true })
    expect(r2.remoteHosts.find((h) => h.host === 'box-trunc')?.status).toBe(
      'ok',
    )
    const stats = await service.getStats({ period: 'day' })
    expect(stats.summary.inputTokens).toBe(250)
  })

  test('B3: symlinked intermediate directories are rejected in both local and remote scanners', async () => {
    const home = makeTempDir('vela-b3-home-')
    const outside = makeTempDir('vela-b3-outside-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    // Put real transcript outside home, then symlink intermediate dirs inside home.
    writeJsonl(join(outside, 'logs', 'transcript.jsonl'), [
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        model: 'gemini-4-neon',
        created_at: '2026-12-28T05:00:00Z',
        input_tokens: 9999,
        output_tokens: 999,
      },
    ])
    writeJsonl(join(outside, 'secret.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'leak',
        timestamp: '2026-12-28T05:00:00Z',
        message: {
          id: 'leak-1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 8888, output_tokens: 888 },
        },
      },
    ])

    const brainConv = join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      'conv-sym',
    )
    mkdirSync(brainConv, { recursive: true })
    symlinkSync(outside, join(brainConv, '.system_generated'))

    const claudeProjects = join(home, '.claude', 'projects')
    mkdirSync(claudeProjects, { recursive: true })
    symlinkSync(outside, join(claudeProjects, 'proj-sym'))

    // Local scanner rejects both symlink chains.
    const localSvc = trackService(
      createUsageService({
        userDataDir: join(home, 'ud-local'),
        homeDir: home,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    const rLocal = await localSvc.refresh({ includeRemote: false })
    expect(rLocal.scannedFiles).toBe(0)
    expect((await localSvc.getStats({ period: 'day' })).summary.turns).toBe(0)

    // Remote Python scanner rejects both symlink chains too.
    const hostHome = makeTempDir('vela-b3-host-')
    const remoteSvc = trackService(
      createUsageService({
        userDataDir: join(hostHome, 'ud-rem'),
        homeDir: hostHome,
        remoteExec: makePythonRemoteExec(home),
        getConnectedHosts: () => ['box-sym'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    const rRem = await remoteSvc.refresh({
      includeRemote: true,
      forceRemote: true,
    })
    expect(rRem.addedEvents).toBe(0)
    expect((await remoteSvc.getStats({ period: 'day' })).summary.turns).toBe(0)
  })

  test('B4: Codex token_count before token_usage_record never double-counts (multi-batch >2000 lines, incremental local, incremental remote)', async () => {
    const nowMs = Date.parse('2026-12-28T10:00:00Z')
    const tcLine = {
      type: 'event_msg',
      timestamp: '2026-12-28T04:00:01Z',
      ordinal: 1,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 400,
            output_tokens: 100,
            total_tokens: 1100,
          },
        },
      },
    }
    const turLine = {
      type: 'token_usage_record',
      timestamp: '2026-12-28T04:00:02Z',
      payload: {
        session_id: 'cs-b4',
        response_id: 'resp-b4',
        model: 'gpt-6.3-astra',
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 400,
          output_tokens: 100,
        },
      },
    }

    // (a) Single-file multi-batch (>2,000 lines separating token_count and token_usage_record).
    const homeBatch = makeTempDir('vela-b4-batch-')
    const filler = Array.from({ length: 2050 }, () => ({ type: 'noop' }))
    writeJsonl(
      join(homeBatch, '.codex', 'sessions', '2026', '12', '28', 'big.jsonl'),
      [
        {
          type: 'session_meta',
          timestamp: '2026-12-28T04:00:00Z',
          payload: { id: 'cs-b4' },
        },
        tcLine,
        ...filler,
        turLine,
      ],
    )
    const svcBatch = trackService(
      createUsageService({
        userDataDir: join(homeBatch, 'ud'),
        homeDir: homeBatch,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await svcBatch.refresh({ includeRemote: false })
    const batchStats = await svcBatch.getStats({ period: 'day' })
    expect(batchStats.summary.turns).toBe(1)
    expect(batchStats.summary.inputTokens).toBe(600)
    expect(batchStats.summary.cacheReadTokens).toBe(400)
    expect(batchStats.summary.outputTokens).toBe(100)

    // (b) Two-pass incremental local scan: pass 1 sees token_count, pass 2 appends token_usage_record.
    const homeInc = makeTempDir('vela-b4-inc-')
    const incFile = join(
      homeInc,
      '.codex',
      'sessions',
      '2026',
      '12',
      '28',
      'inc.jsonl',
    )
    writeJsonl(incFile, [
      {
        type: 'session_meta',
        timestamp: '2026-12-28T04:00:00Z',
        payload: { id: 'cs-b4' },
      },
      tcLine,
    ])
    const svcInc = trackService(
      createUsageService({
        userDataDir: join(homeInc, 'ud'),
        homeDir: homeInc,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await svcInc.refresh({ includeRemote: false })
    expect((await svcInc.getStats({ period: 'day' })).summary.turns).toBe(1)

    appendFileSync(incFile, `${JSON.stringify(turLine)}\n`, 'utf8')
    await svcInc.refresh({ includeRemote: false })
    const incStats = await svcInc.getStats({ period: 'day' })
    expect(incStats.summary.turns).toBe(1)
    expect(incStats.summary.inputTokens).toBe(600)
    expect(incStats.summary.cacheReadTokens).toBe(400)

    // (c) Two-pass incremental remote scan: pass 1 fallback, pass 2 purges fallback cleanly.
    const localHost = makeTempDir('vela-b4-remlocal-')
    const remoteHost = makeTempDir('vela-b4-remhost-')
    const remFile = join(
      remoteHost,
      '.codex',
      'sessions',
      '2026',
      '12',
      '28',
      'rem.jsonl',
    )
    writeJsonl(remFile, [
      {
        type: 'session_meta',
        timestamp: '2026-12-28T04:00:00Z',
        payload: { id: 'cs-b4-rem' },
      },
      tcLine,
    ])
    const svcRem = trackService(
      createUsageService({
        userDataDir: join(localHost, 'ud'),
        homeDir: localHost,
        remoteExec: makePythonRemoteExec(remoteHost),
        getConnectedHosts: () => ['box-b4'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await svcRem.refresh({ includeRemote: true, forceRemote: true })
    expect((await svcRem.getStats({ period: 'day' })).summary.turns).toBe(1)

    appendFileSync(remFile, `${JSON.stringify(turLine)}\n`, 'utf8')
    await svcRem.refresh({ includeRemote: true, forceRemote: true })
    const remStats = await svcRem.getStats({ period: 'day' })
    expect(remStats.summary.turns).toBe(1)
    expect(remStats.summary.inputTokens).toBe(600)
    expect(remStats.summary.cacheReadTokens).toBe(400)
  })

  test('B5: Agy rewind reusing step_index preserves both turns in local and remote scanners', async () => {
    const home = makeTempDir('vela-b5-home-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')
    writeJsonl(
      join(
        home,
        '.gemini',
        'antigravity-cli',
        'brain',
        'conv-rewind',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      [
        {
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          model: 'gemini-4-neon',
          cwd: '/work/proj-a',
          created_at: '2026-12-28T05:00:00.123456789Z',
          input_tokens: 1000,
          output_tokens: 100,
        },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          model: 'gemini-4-neon',
          cwd: '/work/proj-a',
          created_at: '2026-12-28T05:02:00.987654321Z',
          input_tokens: 2000,
          output_tokens: 200,
        },
      ],
    )

    const localSvc = trackService(
      createUsageService({
        userDataDir: join(home, 'ud'),
        homeDir: home,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await localSvc.refresh({ includeRemote: false })
    const localStats = await localSvc.getStats({ period: 'day' })
    expect(localStats.summary.turns).toBe(2)
    expect(localStats.summary.inputTokens).toBe(3000)
    expect(localStats.summary.outputTokens).toBe(300)

    // Remote Python scanner parses nanosecond timestamps & preserves both rewound turns + cwd.
    const hostHome = makeTempDir('vela-b5-host-')
    const remSvc = trackService(
      createUsageService({
        userDataDir: join(hostHome, 'ud'),
        homeDir: hostHome,
        remoteExec: makePythonRemoteExec(home),
        getConnectedHosts: () => ['box-b5'],
        resolveProjectSlug: (cwd) => (cwd === '/work/proj-a' ? 'proj-a' : null),
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await remSvc.refresh({ includeRemote: true, forceRemote: true })
    const remStats = await remSvc.getStats({ period: 'day' })
    expect(remStats.summary.turns).toBe(2)
    expect(remStats.summary.inputTokens).toBe(3000)
    expect(
      remStats.byProject.find((p) => p.projectSlug === 'proj-a')?.turns,
    ).toBe(2)
  })

  test('B6: concurrent refresh upgrades local-only to includeRemote AND dispose mid-refresh exits without throwing', async () => {
    const localHome = makeTempDir('vela-b6-local-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    // Create 25 files so local scan yields via setImmediate during refresh.
    for (let i = 0; i < 25; i++) {
      writeJsonl(join(localHome, '.claude', 'projects', 'p1', `s-${i}.jsonl`), [
        {
          type: 'assistant',
          sessionId: `s-${i}`,
          timestamp: '2026-12-28T05:00:00Z',
          message: {
            id: `m-${i}`,
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ])
    }

    let remoteCalls = 0
    let releaseRemote: (() => void) | null = null
    const service = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        getConnectedHosts: () => ['box-b6'],
        remoteExec: async () => {
          remoteCalls++
          return {
            stdout: JSON.stringify({
              events: [],
              watermarks: [],
              resetFiles: [],
            }),
            stderr: '',
            code: 0,
          }
        },
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )

    // Fire local-only refresh, then concurrently request includeRemote: true.
    const pLocal = service.refresh({ includeRemote: false })
    const pRemote = service.refresh({ includeRemote: true, forceRemote: true })
    await Promise.all([pLocal, pRemote])
    expect(remoteCalls).toBe(1)

    // Now test dispose() mid-flight while remoteExec is blocked -> must NOT throw 'UsageStore is closed'.
    const service2 = createUsageService({
      userDataDir: join(localHome, 'ud2'),
      homeDir: localHome,
      getConnectedHosts: () => ['box-slow'],
      remoteExec: async () =>
        await new Promise((resolveExec) => {
          releaseRemote = () =>
            resolveExec({
              stdout: JSON.stringify({
                events: [],
                watermarks: [],
                resetFiles: [],
              }),
              stderr: '',
              code: 0,
            })
        }),
      timeZone: 'UTC',
      now: () => nowMs,
    })

    const inFlight = service2.refresh({
      includeRemote: true,
      forceRemote: true,
    })
    // Wait until remoteExec is active, then dispose while in-flight.
    while (!releaseRemote) {
      await new Promise((r) => setTimeout(r, 5))
    }
    service2.dispose()
    ;(releaseRemote as () => void)()
    const res = await inFlight
    expect(res.remoteHosts).toEqual([])
  })

  test('B7: usage contract rejects impossible calendar dates and accepts valid leap days', async () => {
    const dir = makeTempDir('vela-b7-')
    const service = trackService(
      createUsageService({
        userDataDir: join(dir, 'ud'),
        homeDir: dir,
      }),
    )
    const router = createHostServiceRouter()
    const handle = registerUsageDomain(router, service)

    for (const badDate of [
      '2026-00-01',
      '2026-02-30',
      '2026-02-29',
      '2026-13-01',
    ]) {
      await expect(
        router.dispatch(
          'usage',
          { method: 'getStats', date: badDate },
          { caller: 'bridge' },
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
    }

    const ok = await router.dispatch(
      'usage',
      { method: 'getStats', date: '2024-02-29' },
      { caller: 'bridge' },
    )
    expect(ok).toBeDefined()
    handle.dispose()
  })

  test('Polish: quota rounding identity, settings.local.json gating, single-flight getQuotas, remote vela cwd + claude costUSD, and homeDir env isolation', async () => {
    // 1. Quota rounding identity: usedPercent + remainingPercent === 100 for fractional inputs.
    const codexCard = parseCodexRateLimitsFromLines(
      [
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              plan_type: 'plus',
              primary: { used_percent: 33.5, window_minutes: 300 },
            },
          },
        }),
      ],
      1_700_000_000_000,
    )
    expect(
      codexCard!.windows[0]!.usedPercent +
        codexCard!.windows[0]!.remainingPercent,
    ).toBe(100)

    const claudeCard = parseClaudeOAuthUsagePayload(
      { five_hour: { utilization: 33.5, resets_at: '2026-12-28T15:00:00Z' } },
      1_700_000_000_000,
    )
    expect(
      claudeCard!.windows[0]!.usedPercent +
        claudeCard!.windows[0]!.remainingPercent,
    ).toBe(100)

    // 2. settings.local.json custom ANTHROPIC_BASE_URL gates Claude OAuth + single-flight agy exec.
    const qHome = makeTempDir('vela-polish-q-')
    mkdirSync(join(qHome, '.claude'), { recursive: true })
    writeFileSync(
      join(qHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok-local' } }),
      'utf8',
    )
    writeFileSync(
      join(qHome, '.claude', 'settings.local.json'),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'https://relay.example.test' },
      }),
      'utf8',
    )
    let agyCalls = 0
    let claudeFetches = 0
    const quotasSvc = new UsageQuotasService({
      homeDir: qHome,
      env: {},
      execFileFn: async () => {
        agyCalls++
        await new Promise((r) => setTimeout(r, 15))
        return {
          stdout:
            'Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-28T11:00:00Z\n',
          stderr: '',
        }
      },
      fetchFn: (async () => {
        claudeFetches++
        return new Response('{}', { status: 200 })
      }) as typeof fetch,
    })
    const [q1, q2] = await Promise.all([
      quotasSvc.getQuotas({ force: true }),
      quotasSvc.getQuotas({ force: true }),
    ])
    expect(agyCalls).toBe(1)
    expect(claudeFetches).toBe(0)
    expect(q1.cards.map((c) => c.engine)).toEqual(['agy'])
    expect(q2.cards.map((c) => c.engine)).toEqual(['agy'])

    // 3. Remote vela.db sessions.location_json cwd join + remote claude costUSD.
    const localHome = makeTempDir('vela-polish-loc-')
    const remoteHome = makeTempDir('vela-polish-rem#1-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')
    mkdirSync(join(remoteHome, '.vela'), { recursive: true })
    const db = new DatabaseSync(join(remoteHome, '.vela', 'vela.db'))
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, location_json TEXT);
        CREATE TABLE usage_records (
          id TEXT PRIMARY KEY, session_id TEXT, kind TEXT, model TEXT,
          input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
          cache_write_tokens INTEGER, cost_usd REAL, created_at TEXT
        );
      `)
      db.prepare('INSERT INTO sessions VALUES (?, ?)').run(
        'vs-rem',
        JSON.stringify({ cwd: '/srv/app' }),
      )
      db.prepare(
        'INSERT INTO usage_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'vr-1',
        'vs-rem',
        'main',
        'deepseek/deepseek-flash',
        100,
        50,
        0,
        0,
        0.0042,
        '2026-12-28T05:00:00Z',
      )
    } finally {
      db.close()
    }
    writeJsonl(join(remoteHome, '.claude', 'projects', 'p', 'c.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'cs-1',
        cwd: '/srv/app',
        costUSD: 0.1234,
        timestamp: '2026-12-28T05:01:00Z',
        message: {
          id: 'cm-1',
          model: 'unknown-custom-claude-gateway',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ])

    const remSvc = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        remoteExec: makePythonRemoteExec(remoteHome),
        getConnectedHosts: () => ['box-hash'],
        resolveProjectSlug: (cwd) => (cwd === '/srv/app' ? 'srv-app' : null),
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await remSvc.refresh({ includeRemote: true, forceRemote: true })
    const stats = await remSvc.getStats({ period: 'day' })
    expect(
      stats.byProject.find((p) => p.projectSlug === 'srv-app')?.turns,
    ).toBe(2)
    expect(stats.summary.costUsd).toBeCloseTo(0.1276, 4)

    // 4. Explicit homeDir isolates from process.env.VELA_AGENT_DIR / ANTIGRAVITY_APP_DATA_DIR.
    const prevVelaEnv = process.env.VELA_AGENT_DIR
    const prevAgyEnv = process.env.ANTIGRAVITY_APP_DATA_DIR
    process.env.VELA_AGENT_DIR = join(remoteHome, '.vela')
    process.env.ANTIGRAVITY_APP_DATA_DIR = remoteHome
    try {
      const isoHome = makeTempDir('vela-polish-iso-')
      const isoSvc = trackService(
        createUsageService({
          userDataDir: join(isoHome, 'ud'),
          homeDir: isoHome,
          timeZone: 'UTC',
          now: () => nowMs,
        }),
      )
      const isoRefresh = await isoSvc.refresh({ includeRemote: false })
      expect(isoRefresh.velaAddedEvents).toBe(0)
      expect(isoRefresh.scannedFiles).toBe(0)
    } finally {
      if (prevVelaEnv === undefined) delete process.env.VELA_AGENT_DIR
      else process.env.VELA_AGENT_DIR = prevVelaEnv
      if (prevAgyEnv === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAgyEnv
    }
  })

  test('R2-B1: remote file exceeding maxFileDeltaBytes resumes on pass 2 and hot-skips on pass 3', async () => {
    const localHome = makeTempDir('vela-r2b1-local-')
    const remoteHome = makeTempDir('vela-r2b1-remote-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')
    const pad = 'x'.repeat(45_000)

    // ~90 KiB total (> 65,536 byte maxFileDeltaBytes floor) with 2 events < max_events.
    writeJsonl(join(remoteHome, '.claude', 'projects', 'p1', 'large.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'rs-r2b1',
        timestamp: '2026-12-28T05:00:00Z',
        message: {
          id: 'big-1',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: pad }],
          usage: { input_tokens: 111, output_tokens: 11 },
        },
      },
      {
        type: 'assistant',
        sessionId: 'rs-r2b1',
        timestamp: '2026-12-28T05:01:00Z',
        message: {
          id: 'big-2',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: pad }],
          usage: { input_tokens: 222, output_tokens: 22 },
        },
      },
    ])

    const pyExec = makePythonRemoteExec(remoteHome)
    const emittedWmCounts: number[] = []
    const cappedExec: RemoteMachineExec = async (req) => {
      const spec = JSON.parse(String(req.input ?? '{}')) as Record<
        string,
        unknown
      >
      spec.maxFileDeltaBytes = 65_536
      const res = await pyExec({ ...req, input: JSON.stringify(spec) })
      if (res.code === 0) {
        const parsed = JSON.parse(res.stdout) as { watermarks?: unknown[] }
        emittedWmCounts.push(parsed.watermarks?.length ?? 0)
      }
      return res
    }

    const service = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        remoteExec: cappedExec,
        getConnectedHosts: () => ['box-r2b1'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )

    // Pass 1 reads chunk 1 (event 1 only) and records wm_size = consumed_off < st.st_size.
    const r1 = await service.refresh({ includeRemote: true, forceRemote: true })
    expect(r1.addedEvents).toBe(1)
    let stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(1)
    expect(stats.summary.inputTokens).toBe(111)

    // Pass 2 resumes at consumed_off, ingests event 2, and advances wm_size to st.st_size.
    const r2 = await service.refresh({ includeRemote: true, forceRemote: true })
    expect(r2.addedEvents).toBe(1)
    stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(2)
    expect(stats.summary.inputTokens).toBe(333)
    expect(stats.summary.outputTokens).toBe(33)

    // Pass 3 hot-skips the completed file completely (0 events, 0 watermarks emitted).
    const r3 = await service.refresh({ includeRemote: true, forceRemote: true })
    expect(r3.addedEvents).toBe(0)
    expect(emittedWmCounts).toEqual([1, 1, 0])
  })

  test('Codex P1: corrupt local vela.db fails loudly without advancing last_sync_ms, while absent vela.db succeeds cleanly', async () => {
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    // Absent optional vela.db succeeds cleanly and updates last_sync_ms.
    const cleanHome = makeTempDir('vela-p1-absent-')
    const cleanSvc = trackService(
      createUsageService({
        userDataDir: join(cleanHome, 'ud'),
        homeDir: cleanHome,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    const cleanRes = await cleanSvc.refresh({ includeRemote: false })
    expect(cleanRes.velaAddedEvents).toBe(0)
    expect(cleanSvc.store.getMeta('last_sync_ms')).toBe(String(nowMs))

    // Existing corrupt vela.db throws actionable error and does NOT set last_sync_ms.
    const corruptHome = makeTempDir('vela-p1-corrupt-')
    mkdirSync(join(corruptHome, '.vela'), { recursive: true })
    writeFileSync(
      join(corruptHome, '.vela', 'vela.db'),
      'not a valid sqlite database file at all',
      'utf8',
    )
    const corruptSvc = trackService(
      createUsageService({
        userDataDir: join(corruptHome, 'ud'),
        homeDir: corruptHome,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await expect(corruptSvc.refresh({ includeRemote: false })).rejects.toThrow(
      /Failed to sync Vela database at .*vela\.db/,
    )
    expect(corruptSvc.store.getMeta('last_sync_ms')).toBeNull()
  })

  test('Codex P1: corrupt remote vela.db surfaces host error without dropping already-parsed remote JSONL events', async () => {
    const localHome = makeTempDir('vela-p1-remloc-')
    const remoteHome = makeTempDir('vela-p1-remhost-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    writeJsonl(join(remoteHome, '.claude', 'projects', 'p1', 'ok.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'rs-ok',
        timestamp: '2026-12-28T05:00:00Z',
        message: {
          id: 'ok-1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 420, output_tokens: 42 },
        },
      },
    ])
    mkdirSync(join(remoteHome, '.vela'), { recursive: true })
    writeFileSync(
      join(remoteHome, '.vela', 'vela.db'),
      'corrupt-remote-sqlite-bytes',
      'utf8',
    )

    const svc = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        remoteExec: makePythonRemoteExec(remoteHome),
        getConnectedHosts: () => ['box-corrupt-vela'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )

    const res = await svc.refresh({ includeRemote: true, forceRemote: true })
    const hostMeta = res.remoteHosts.find((h) => h.host === 'box-corrupt-vela')
    expect(hostMeta?.status).toBe('error')
    expect(hostMeta?.error).toContain('vela.db')
    // Already-parsed Claude JSONL event from the same remote host was still persisted.
    const stats = await svc.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(1)
    expect(stats.summary.inputTokens).toBe(420)
  })

  test('Codex P2: remote oversized JSONL line (> maxFileDeltaBytes) is skipped in O(1) memory for Cases A, B, and C', async () => {
    const nowMs = Date.parse('2026-12-28T10:00:00Z')
    const hugeUserLine = JSON.stringify({
      type: 'user',
      sessionId: 'rs-huge',
      timestamp: '2026-12-28T05:00:00Z',
      message: { role: 'user', content: 'u'.repeat(100_000) },
    })
    const makeAssistant = (id: string, input: number, output: number) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: 'rs-huge',
        timestamp: '2026-12-28T05:01:00Z',
        message: {
          id,
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: input, output_tokens: output },
        },
      })

    const makeCappedExec = (
      remoteHome: string,
      emittedWmCounts: number[],
    ): RemoteMachineExec => {
      const pyExec = makePythonRemoteExec(remoteHome)
      return async (req) => {
        const spec = JSON.parse(String(req.input ?? '{}')) as Record<
          string,
          unknown
        >
        spec.maxFileDeltaBytes = 65_536
        const res = await pyExec({ ...req, input: JSON.stringify(spec) })
        if (res.code === 0) {
          const parsed = JSON.parse(res.stdout) as { watermarks?: unknown[] }
          emittedWmCounts.push(parsed.watermarks?.length ?? 0)
        }
        return res
      }
    }

    // Case A: [100 KiB complete line \n][valid assistant line \n] -> single pass skips oversized line & emits event.
    const locA = makeTempDir('vela-p2-locA-')
    const remA = makeTempDir('vela-p2-remA-')
    writeJsonl(join(remA, '.claude', 'projects', 'p1', 'caseA.jsonl'), [
      hugeUserLine,
      makeAssistant('a-1', 150, 15),
    ])
    const wmA: number[] = []
    const svcA = trackService(
      createUsageService({
        userDataDir: join(locA, 'ud'),
        homeDir: locA,
        remoteExec: makeCappedExec(remA, wmA),
        getConnectedHosts: () => ['box-a'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    const a1 = await svcA.refresh({ includeRemote: true, forceRemote: true })
    expect(a1.addedEvents).toBe(1)
    expect((await svcA.getStats({ period: 'day' })).summary.inputTokens).toBe(
      150,
    )
    const a2 = await svcA.refresh({ includeRemote: true, forceRemote: true })
    expect(a2.addedEvents).toBe(0)
    expect(wmA).toEqual([1, 0])

    // Case B: [valid 1 \n][100 KiB complete line \n][valid 2 \n] -> pass 1 gets 1, pass 2 skips huge & gets 2, pass 3 hot-skips.
    const locB = makeTempDir('vela-p2-locB-')
    const remB = makeTempDir('vela-p2-remB-')
    writeJsonl(join(remB, '.claude', 'projects', 'p1', 'caseB.jsonl'), [
      makeAssistant('b-1', 100, 10),
      hugeUserLine,
      makeAssistant('b-2', 200, 20),
    ])
    const wmB: number[] = []
    const svcB = trackService(
      createUsageService({
        userDataDir: join(locB, 'ud'),
        homeDir: locB,
        remoteExec: makeCappedExec(remB, wmB),
        getConnectedHosts: () => ['box-b'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    expect(
      (await svcB.refresh({ includeRemote: true, forceRemote: true }))
        .addedEvents,
    ).toBe(1)
    expect(
      (await svcB.refresh({ includeRemote: true, forceRemote: true }))
        .addedEvents,
    ).toBe(1)
    const statsB = await svcB.getStats({ period: 'day' })
    expect(statsB.summary.turns).toBe(2)
    expect(statsB.summary.inputTokens).toBe(300)
    expect(statsB.summary.outputTokens).toBe(30)
    expect(
      (await svcB.refresh({ includeRemote: true, forceRemote: true }))
        .addedEvents,
    ).toBe(0)
    expect(wmB).toEqual([1, 1, 0])

    // Case C: [100 KiB incomplete line without \n] -> hot-skips while unchanged, then ingests appended valid line.
    const locC = makeTempDir('vela-p2-locC-')
    const remC = makeTempDir('vela-p2-remC-')
    const fileC = join(remC, '.claude', 'projects', 'p1', 'caseC.jsonl')
    mkdirSync(dirname(fileC), { recursive: true })
    writeFileSync(fileC, hugeUserLine, 'utf8') // intentionally NO trailing newline
    const wmC: number[] = []
    const svcC = trackService(
      createUsageService({
        userDataDir: join(locC, 'ud'),
        homeDir: locC,
        remoteExec: makeCappedExec(remC, wmC),
        getConnectedHosts: () => ['box-c'],
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    expect(
      (await svcC.refresh({ includeRemote: true, forceRemote: true }))
        .addedEvents,
    ).toBe(0)
    // Unchanged incomplete oversized line hot-skips cleanly (0 watermarks emitted, no infinite loop).
    expect(
      (await svcC.refresh({ includeRemote: true, forceRemote: true }))
        .addedEvents,
    ).toBe(0)
    expect(wmC).toEqual([1, 0])

    // Once newline + valid assistant line arrive, next scan skips oversized line and ingests event.
    appendFileSync(fileC, `\n${makeAssistant('c-1', 333, 33)}\n`, 'utf8')
    expect(
      (await svcC.refresh({ includeRemote: true, forceRemote: true }))
        .addedEvents,
    ).toBe(1)
    const statsC = await svcC.getStats({ period: 'day' })
    expect(statsC.summary.turns).toBe(1)
    expect(statsC.summary.inputTokens).toBe(333)
    expect(statsC.summary.outputTokens).toBe(33)
  })

  test('Issue #1315: remote scanner prioritizes newest mtime, respects timeBudgetSec/hasMore, pumps background catch-up, and separates timeout vs offline', async () => {
    const localHome = makeTempDir('vela-1315-local-')
    const remoteHome = makeTempDir('vela-1315-remote-')
    const nowMs = Date.parse('2026-12-29T01:30:00Z') // 09:30 Asia/Shanghai

    // Oldest file (lexicographically first: aaa-old.jsonl) vs newest file (zzz-new.jsonl).
    const oldFile = join(
      remoteHome,
      '.claude',
      'projects',
      'p1',
      'aaa-old.jsonl',
    )
    const newFile = join(
      remoteHome,
      '.claude',
      'projects',
      'p1',
      'zzz-new.jsonl',
    )
    writeJsonl(oldFile, [
      {
        type: 'assistant',
        sessionId: 'rs-old',
        timestamp: '2026-12-20T04:00:00Z',
        message: {
          id: 'm-old',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 111, output_tokens: 11 },
        },
      },
    ])
    writeJsonl(newFile, [
      {
        type: 'assistant',
        sessionId: 'rs-new',
        timestamp: '2026-12-29T01:15:00Z', // 09:15 Asia/Shanghai
        message: {
          id: 'm-new-1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 500, output_tokens: 50 },
        },
      },
      {
        type: 'assistant',
        sessionId: 'rs-new',
        timestamp: '2026-12-29T00:05:00Z', // 08:05 Asia/Shanghai
        message: {
          id: 'm-new-2',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 300, output_tokens: 30 },
        },
      },
    ])
    utimesSync(
      oldFile,
      new Date('2026-12-20T04:00:00Z'),
      new Date('2026-12-20T04:00:00Z'),
    )
    utimesSync(
      newFile,
      new Date('2026-12-29T01:15:00Z'),
      new Date('2026-12-29T01:15:00Z'),
    )

    const pyExec = makePythonRemoteExec(remoteHome)
    let execCalls = 0
    const exec: RemoteMachineExec = async (req) => {
      execCalls++
      if (req.on === 'box-rpc-timeout') {
        throw new Error('herdr-core machine.exec timed out after 15000ms')
      }
      return pyExec(req)
    }

    const svc = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        remoteExec: exec,
        getConnectedHosts: () => ['box-fast', 'box-rpc-timeout'],
        getKnownMachines: () => [
          { name: 'box-fast', state: 'connected' },
          { name: 'box-rpc-timeout', state: 'connected' },
          { name: 'box-down', state: 'disconnected', why: 'SSH exited' },
        ],
        maxRemoteEventsPerHost: 2,
        remoteCatchUpDelayMs: 25,
        timeZone: 'Asia/Shanghai',
        now: () => nowMs,
      }),
    )

    // Batch 1 hits maxRemoteEventsPerHost=2 and MUST pick newest file (zzz-new.jsonl) first.
    const r1 = await svc.refresh({ includeRemote: true, forceRemote: true })
    const statuses1 = new Map(r1.remoteHosts.map((h) => [h.host, h.status]))
    expect(statuses1.get('box-fast')).toBe('syncing')
    expect(statuses1.get('box-rpc-timeout')).toBe('timeout')
    expect(statuses1.get('box-down')).toBe('offline')

    // Today's 24-hour local breakdown (Asia/Shanghai) is already populated after batch 1.
    const dayStats = await svc.getStats({ period: 'day' })
    expect(dayStats.summary.turns).toBe(2)
    expect(dayStats.summary.inputTokens).toBe(800)
    expect(dayStats.byHour).toHaveLength(24)
    expect(dayStats.byHour?.[8]?.inputTokens).toBe(300)
    expect(dayStats.byHour?.[9]?.inputTokens).toBe(500)
    expect(dayStats.byHour?.[0]?.turns).toBe(0)

    // Month period omits byHour to keep payloads lean.
    const monthBefore = await svc.getStats({ period: 'month' })
    expect(monthBefore.byHour).toBeUndefined()

    // Background catch-up pump automatically finishes aaa-old.jsonl and settles box-fast to 'ok'.
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline) {
      const s = await svc.getStats({ period: 'month' })
      if (
        s.syncMeta.remoteHosts.find((h) => h.host === 'box-fast')?.status ===
          'ok' &&
        s.summary.turns === 3
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }
    const finalStats = await svc.getStats({ period: 'month' })
    expect(
      finalStats.syncMeta.remoteHosts.find((h) => h.host === 'box-fast')
        ?.status,
    ).toBe('ok')
    expect(finalStats.summary.turns).toBe(3)
    expect(finalStats.summary.inputTokens).toBe(911)
    expect(execCalls).toBeGreaterThanOrEqual(3)
  })

  test('Issue #1315 review regressions: exact-cap vela.db hasMore, unchanged hot-skip avoids extra round, max-rounds pause, restart resume, concurrent local refresh, and host pruning/disconnect/reconnect', async () => {
    const nowMs = Date.parse('2026-12-29T01:30:00Z')

    // 1. Exact maxEvents JSONL + unimported vela.db row => Batch 1 hasMore=true, Batch 2 imports vela.db.
    const loc1 = makeTempDir('vela-1315-r1-loc-')
    const rem1 = makeTempDir('vela-1315-r1-rem-')
    writeJsonl(join(rem1, '.claude', 'projects', 'p1', 'two.jsonl'), [
      {
        type: 'assistant',
        sessionId: 's1',
        timestamp: '2026-12-29T01:00:00Z',
        message: {
          id: 'c1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
      {
        type: 'assistant',
        sessionId: 's1',
        timestamp: '2026-12-29T01:01:00Z',
        message: {
          id: 'c2',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 200, output_tokens: 20 },
        },
      },
    ])
    mkdirSync(join(rem1, '.vela'), { recursive: true })
    const vdb = new DatabaseSync(join(rem1, '.vela', 'vela.db'))
    try {
      vdb.exec(`
        CREATE TABLE usage_records (
          id TEXT PRIMARY KEY, session_id TEXT, kind TEXT, model TEXT,
          input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
          cache_write_tokens INTEGER, cost_usd REAL, created_at TEXT
        );
      `)
      vdb
        .prepare(
          'INSERT INTO usage_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'vr-cap',
          'vs-1',
          'main',
          'deepseek/deepseek-flash',
          300,
          30,
          0,
          0,
          0.001,
          '2026-12-29T01:02:00Z',
        )
    } finally {
      vdb.close()
    }
    const svc1 = trackService(
      createUsageService({
        userDataDir: join(loc1, 'ud'),
        homeDir: loc1,
        remoteExec: makePythonRemoteExec(rem1),
        getConnectedHosts: () => ['box-vcap'],
        maxRemoteEventsPerHost: 2,
        remoteCatchUpDelayMs: 25,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    const r1 = await svc1.refresh({ includeRemote: true, forceRemote: true })
    expect(r1.addedEvents).toBe(2)
    expect(r1.remoteHosts.find((h) => h.host === 'box-vcap')?.status).toBe(
      'syncing',
    )
    const wait1 = Date.now() + 3_000
    while (Date.now() < wait1) {
      const s = await svc1.getStats({ period: 'day' })
      if (
        s.syncMeta.remoteHosts.find((h) => h.host === 'box-vcap')?.status ===
          'ok' &&
        s.summary.turns === 3
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 30))
    }
    const s1 = await svc1.getStats({ period: 'day' })
    expect(s1.summary.turns).toBe(3)
    expect(s1.summary.inputTokens).toBe(600)

    // 2. Unchanged older file after exact maxEvents on newer file MUST NOT trigger false hasMore=true.
    const loc2 = makeTempDir('vela-1315-r2-loc-')
    const rem2 = makeTempDir('vela-1315-r2-rem-')
    const oldF = join(rem2, '.claude', 'projects', 'p1', 'aaa-synced.jsonl')
    writeJsonl(oldF, [
      {
        type: 'assistant',
        sessionId: 'so',
        timestamp: '2026-12-20T01:00:00Z',
        message: {
          id: 'mo1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 50, output_tokens: 5 },
        },
      },
    ])
    utimesSync(
      oldF,
      new Date('2026-12-20T01:00:00Z'),
      new Date('2026-12-20T01:00:00Z'),
    )
    const svc2 = trackService(
      createUsageService({
        userDataDir: join(loc2, 'ud'),
        homeDir: loc2,
        remoteExec: makePythonRemoteExec(rem2),
        getConnectedHosts: () => ['box-hotskip'],
        maxRemoteEventsPerHost: 2,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await svc2.refresh({ includeRemote: true, forceRemote: true })
    // Add newer file with exact maxEvents=2 while older file is unchanged -> 1 batch settles directly to 'ok'.
    const newF = join(rem2, '.claude', 'projects', 'p1', 'zzz-new.jsonl')
    writeJsonl(newF, [
      {
        type: 'assistant',
        sessionId: 'sn',
        timestamp: '2026-12-29T01:00:00Z',
        message: {
          id: 'mn1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
      {
        type: 'assistant',
        sessionId: 'sn',
        timestamp: '2026-12-29T01:01:00Z',
        message: {
          id: 'mn2',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 200, output_tokens: 20 },
        },
      },
    ])
    utimesSync(
      newF,
      new Date('2026-12-29T01:05:00Z'),
      new Date('2026-12-29T01:05:00Z'),
    )
    const rHot = await svc2.refresh({ includeRemote: true, forceRemote: true })
    expect(rHot.addedEvents).toBe(2)
    expect(rHot.remoteHosts.find((h) => h.host === 'box-hotskip')?.status).toBe(
      'ok',
    )

    // 3. Max catch-up rounds pauses cleanly (timeout instead of infinite syncing), and restart resumes persisted syncing.
    const loc3 = makeTempDir('vela-1315-r3-loc-')
    const rem3 = makeTempDir('vela-1315-r3-rem-')
    writeJsonl(
      join(rem3, '.claude', 'projects', 'p1', 'five.jsonl'),
      [1, 2, 3, 4, 5].map((n) => ({
        type: 'assistant',
        sessionId: 's5',
        timestamp: `2026-12-29T01:0${n}:00Z`,
        message: {
          id: `m5-${n}`,
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      })),
    )
    const ud3 = join(loc3, 'ud')
    const svc3a = trackService(
      createUsageService({
        userDataDir: ud3,
        homeDir: loc3,
        remoteExec: makePythonRemoteExec(rem3),
        getConnectedHosts: () => ['box-cap'],
        maxRemoteEventsPerHost: 1,
        remoteCatchUpDelayMs: 15,
        remoteCatchUpMaxRounds: 1,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    await svc3a.refresh({ includeRemote: true, forceRemote: true })
    const waitPause = Date.now() + 3_000
    while (Date.now() < waitPause) {
      const s = await svc3a.getStats({ period: 'day' })
      if (
        s.syncMeta.remoteHosts.find((h) => h.host === 'box-cap')?.status ===
        'timeout'
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    const paused = await svc3a.getStats({ period: 'day' })
    const pausedMeta = paused.syncMeta.remoteHosts.find(
      (h) => h.host === 'box-cap',
    )
    expect(pausedMeta?.status).toBe('timeout')
    expect(pausedMeta?.error).toContain('Paused background catch-up')
    expect(paused.summary.turns).toBe(2)

    // Simulate restart with a persisted 'syncing' host -> fresh UsageService getStats() auto-resumes to 'ok'!
    svc3a.store.setRemoteHostStatuses([
      { host: 'box-cap', status: 'syncing', syncedAtMs: nowMs },
    ])
    svc3a.dispose()
    const svc3b = trackService(
      createUsageService({
        userDataDir: ud3,
        homeDir: loc3,
        remoteExec: makePythonRemoteExec(rem3),
        getConnectedHosts: () => ['box-cap'],
        maxRemoteEventsPerHost: 2,
        remoteCatchUpDelayMs: 15,
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    const afterRestart = await svc3b.getStats({ period: 'day' })
    expect(afterRestart.syncMeta.scanning).toBe(true)
    // Concurrently run local-only refresh during catch-up -> must NOT stall catch-up!
    await svc3b.refresh({ includeRemote: false })
    const waitResume = Date.now() + 3_000
    while (Date.now() < waitResume) {
      const s = await svc3b.getStats({ period: 'day' })
      if (
        s.syncMeta.remoteHosts.find((h) => h.host === 'box-cap')?.status ===
          'ok' &&
        s.summary.turns === 5
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    const resumed = await svc3b.getStats({ period: 'day' })
    expect(
      resumed.syncMeta.remoteHosts.find((h) => h.host === 'box-cap')?.status,
    ).toBe('ok')
    expect(resumed.summary.turns).toBe(5)

    // 4. Removed host pruning, herdr disconnect downgrade, and reconnecting host bypassing 60s cooldown.
    const loc4 = makeTempDir('vela-1315-r4-loc-')
    let clock = nowMs
    let connected = ['box-stay', 'box-gone']
    let known: Array<{ name: string; state: string; why?: string }> | null = [
      { name: 'box-stay', state: 'connected' },
      { name: 'box-gone', state: 'connected' },
    ]
    let stayCalls = 0
    let stayHasMore = false
    const svc4 = trackService(
      createUsageService({
        userDataDir: join(loc4, 'ud'),
        homeDir: loc4,
        remoteCooldownMs: 60_000,
        remoteCatchUpDelayMs: 5_000,
        getConnectedHosts: () => connected,
        getKnownMachines: () => known,
        remoteExec: async ({ on }) => {
          if (on === 'box-stay') stayCalls++
          return {
            stdout: JSON.stringify({
              events: [],
              watermarks: [],
              resetFiles: [],
              hasMore: on === 'box-stay' && stayHasMore,
            }),
            stderr: '',
            code: 0,
          }
        },
        timeZone: 'UTC',
        now: () => clock,
      }),
    )
    await svc4.refresh({ includeRemote: true, forceRemote: true })
    expect(stayCalls).toBe(1)

    // Remove box-gone + disconnect box-stay -> box-gone pruned, box-stay marked offline & cooldown cleared.
    connected = []
    known = [{ name: 'box-stay', state: 'disconnected', why: 'link down' }]
    const rOff = await svc4.refresh({ includeRemote: true, forceRemote: false })
    expect(rOff.remoteHosts.map((h) => h.host)).toEqual(['box-stay'])
    expect(rOff.remoteHosts[0]?.status).toBe('offline')

    // Reconnect box-stay only 5s later (< 60s cooldown) -> non-forced refresh syncs immediately!
    clock += 5_000
    connected = ['box-stay']
    known = [{ name: 'box-stay', state: 'connected' }]
    stayHasMore = true
    const rRecon = await svc4.refresh({
      includeRemote: true,
      forceRemote: false,
    })
    expect(stayCalls).toBe(2)
    expect(rRecon.remoteHosts[0]?.status).toBe('syncing')

    // herdr-core daemon disconnects (known === null) -> syncing host downgrades to offline without being pruned.
    connected = []
    known = null
    const rHerdrDown = await svc4.refresh({
      includeRemote: true,
      forceRemote: false,
    })
    expect(rHerdrDown.remoteHosts).toHaveLength(1)
    expect(rHerdrDown.remoteHosts[0]?.host).toBe('box-stay')
    expect(rHerdrDown.remoteHosts[0]?.status).toBe('offline')

    // 5. Structured command timeout (timed_out: true, code: null) stays 'timeout' even when stderr mentions 'ssh'.
    const loc5 = makeTempDir('vela-1315-r5-loc-')
    const svc5 = trackService(
      createUsageService({
        userDataDir: join(loc5, 'ud'),
        homeDir: loc5,
        getConnectedHosts: () => ['box-ssh-banner-to'],
        remoteExec: async () => ({
          stdout: '',
          stderr: 'Warning: ssh multiplex channel slow',
          code: null,
          timed_out: true,
        }),
        timeZone: 'UTC',
        now: () => nowMs,
      }),
    )
    const rBannerTo = await svc5.refresh({
      includeRemote: true,
      forceRemote: true,
    })
    expect(rBannerTo.remoteHosts[0]?.status).toBe('timeout')
  })
})
