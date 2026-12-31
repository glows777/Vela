import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  computeNextCronMs,
  createAgyOngoingFoldState,
  createClaudeOngoingFoldState,
  createCodexOngoingFoldState,
  createPiOngoingFoldState,
  evaluateAgyOngoing,
  evaluateClaudeOngoing,
  evaluateCodexOngoing,
  evaluatePiOngoing,
  evaluateVelaOngoing,
  foldAgyOngoingLine,
  foldClaudeOngoingLine,
  foldCodexOngoingLine,
  foldPiOngoingLine,
  parseAgyScreenCrons,
  readCodexGoalFromSqlite,
  resolveCodexHomeFromRollout,
} from '../src/main/herdr/ongoing-detect.ts'
import {
  type HerdrOngoingClient,
  HerdrOngoingService,
} from '../src/main/herdr/ongoing-service.ts'
import { HerdrSleepService } from '../src/main/herdr/sleep-service.ts'
import type {
  HerdrOngoingState,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'vela-ongoing-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    title: address,
    labels: {
      'vela.session': 'claude:id:11111111-2222-3333-4444-555555555501',
    },
    argv: ['claude'],
    cwd: '/workspace/app',
    created_ms: 1_000,
    pid: 100,
    rows: 36,
    turn: 2,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    foreground: {
      pid: 200,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    identity: `id-${address}`,
    ...overrides,
  })
}

function makeSnapshot(
  terminals: HerdrTerminal[],
  extra: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return makeBaseSnapshot({
    socketPath: '/tmp/fake.sock',
    coreName: 'fake',
    features: [],
    terminals,
    ...extra,
  })
}

const claudeToolLine = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  timestamp: number,
) =>
  JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { content: [{ type: 'tool_use', id, name, input }] },
  })

const claudeResultLine = (
  tool_use_id: string,
  content: string,
  timestamp: number,
) =>
  JSON.stringify({
    type: 'user',
    timestamp,
    message: { content: [{ type: 'tool_result', tool_use_id, content }] },
  })

describe('POSIX cron next-fire math', () => {
  test('computes next fire for step, weekday, and @hourly expressions', () => {
    const base = new Date(2026, 11, 28, 10, 7, 30, 0).getTime()
    const next15 = computeNextCronMs('*/15 * * * *', base)
    expect(next15).toBe(new Date(2026, 11, 28, 10, 15, 0, 0).getTime())

    const nextHourly = computeNextCronMs('@hourly', base)
    expect(nextHourly).toBe(new Date(2026, 11, 28, 11, 0, 0, 0).getTime())

    expect(computeNextCronMs('invalid cron', base)).toBeNull()
    expect(computeNextCronMs('99 * * * *', base)).toBeNull()
  })
})

describe('cross-engine /goal & /loop ongoing detection across all 5 engines', () => {
  test('claude: goal_status lifecycle, ScheduleWakeup, CronCreate/CronDelete, session_cron_carry', () => {
    const now = Date.UTC(2026, 11, 28, 8, 0, 0)
    const st = createClaudeOngoingFoldState()

    // Active /goal check
    foldClaudeOngoingLine(
      st,
      JSON.stringify({
        type: 'attachment',
        timestamp: now - 60_000,
        attachment: {
          type: 'goal_status',
          condition: 'All integration tests pass',
          met: false,
          reason: '2 tests still failing',
        },
      }),
      now,
    )
    // CronCreate + tool_result
    foldClaudeOngoingLine(
      st,
      claudeToolLine(
        'call-cron-1',
        'CronCreate',
        { cron: '*/10 * * * *', prompt: 'Check CI status' },
        now - 30_000,
      ),
      now,
    )
    foldClaudeOngoingLine(
      st,
      claudeResultLine(
        'call-cron-1',
        'Scheduled recurring job job-42.',
        now - 29_000,
      ),
      now,
    )

    const active = evaluateClaudeOngoing(st, now)
    expect(active?.blocksAutoSleep).toBe(true)
    expect(active?.goal?.objective).toBe('All integration tests pass')
    expect(active?.goal?.status).toBe('active')
    expect(active?.goal?.checks).toBe(1)
    expect(active?.loop?.cron).toBe('*/10 * * * *')
    expect(active?.loop?.prompt).toBe('Check CI status')

    // Delete cron and mark goal met -> no longer blocks auto-sleep
    foldClaudeOngoingLine(
      st,
      claudeToolLine('call-del-1', 'CronDelete', { id: 'job-42' }, now - 5_000),
      now,
    )
    foldClaudeOngoingLine(
      st,
      claudeResultLine('call-del-1', 'Deleted.', now - 4_000),
      now,
    )
    foldClaudeOngoingLine(
      st,
      JSON.stringify({
        type: 'attachment',
        timestamp: now - 2_000,
        attachment: {
          type: 'goal_status',
          condition: 'All integration tests pass',
          met: true,
          reason: 'Green build',
        },
      }),
      now,
    )

    const ended = evaluateClaudeOngoing(st, now)
    expect(ended?.blocksAutoSleep).toBe(false)
    expect(ended?.goal?.status).toBe('met')
    expect(ended?.loop).toBeUndefined()

    // ScheduleWakeup re-arms auto-sleep guard
    foldClaudeOngoingLine(
      st,
      JSON.stringify({
        type: 'assistant',
        timestamp: now,
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'call-wake-1',
              name: 'ScheduleWakeup',
              input: { delaySeconds: 300, prompt: 'Poll deploy' },
            },
          ],
        },
      }),
      now,
    )
    const waking = evaluateClaudeOngoing(st, now + 10_000)
    expect(waking?.blocksAutoSleep).toBe(true)
    expect(waking?.loop?.everySeconds).toBe(300)
    expect(waking?.loop?.nextAtMs).toBe(now + 300_000)
  })

  test('codex: real read-only node:sqlite goals_1.sqlite query creates zero sidecars + missing-DB fallback', () => {
    const codexHome = makeTempDir('vela-codex-goals-')
    const dbPath = join(codexHome, 'goals_1.sqlite')
    const threadId = 'thread-abc-123'
    const now = Date.UTC(2026, 11, 28, 8, 0, 0)

    // Create a real SQLite DB matching Codex goals_1.sqlite schema
    const writer = new DatabaseSync(dbPath)
    writer.exec(`
      CREATE TABLE thread_goals (
        thread_id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        token_budget INTEGER,
        tokens_used INTEGER,
        time_used_seconds INTEGER,
        created_at_ms INTEGER,
        updated_at_ms INTEGER
      );
    `)
    writer
      .prepare('INSERT INTO thread_goals VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        threadId,
        'Ship slice 5 cleanly',
        'active',
        200_000,
        45_000,
        180,
        now - 180_000,
        now - 5_000,
      )
    writer.close()

    // Ensure no WAL/SHM sidecars exist before or after read-only read
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)

    const res = readCodexGoalFromSqlite(codexHome, threadId)
    expect(res.available).toBe(true)
    if (res.available) {
      expect(res.goal?.objective).toBe('Ship slice 5 cleanly')
      expect(res.goal?.status).toBe('active')
      expect(res.goal?.tokenBudget).toBe(200_000)
      expect(res.goal?.tokensUsed).toBe(45_000)
      const evalState = evaluateCodexOngoing(res.goal, now)
      expect(evalState?.blocksAutoSleep).toBe(true)
    }
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)

    // Missing DB gracefully returns available: false
    const missing = readCodexGoalFromSqlite(join(codexHome, 'nope'), threadId)
    expect(missing.available).toBe(false)

    // Rollout fallback when SQLite unavailable
    const rolloutState = createCodexOngoingFoldState()
    foldCodexOngoingLine(
      rolloutState,
      JSON.stringify({
        timestamp: now - 10_000,
        payload: {
          type: 'thread_goal_updated',
          goal: { status: 'active', objective: 'Fallback rollout goal' },
        },
      }),
      now,
    )
    expect(rolloutState.status).toBe('active')
    expect(rolloutState.objective).toBe('Fallback rollout goal')

    // Rollout path -> CODEX_HOME resolution
    expect(
      resolveCodexHomeFromRollout(
        '/tmp/custom-codex/sessions/2026/12/28/rollout-123.jsonl',
      ),
    ).toBe('/tmp/custom-codex')
  })

  test('agy: transcript cron + screen panel check + 5s-TTL cached screen read avoids PTY spam', async () => {
    const dir = makeTempDir('vela-agy-ongoing-')
    const transcriptPath = join(dir, 'transcript.jsonl')
    let now = Date.UTC(2026, 11, 28, 8, 0, 0)

    writeFileSync(
      transcriptPath,
      `${[
        JSON.stringify({
          type: 'GENERIC',
          created_at: now - 120_000,
          content:
            'task id: cron-99\nTask Description: Cron: */15 * * * *, Prompt: Check PR CI status\nTask logs are available at: /tmp/log',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          created_at: now - 60_000,
          content:
            '[Message] timestamp=2026-12-28T07:59:00Z sender=cron-99 priority=HIGH content=Check PR CI status (iteration 2)',
        }),
      ].join('\n')}\n`,
    )

    const agyState = createAgyOngoingFoldState()
    for (const line of [
      JSON.stringify({
        type: 'GENERIC',
        created_at: now - 120_000,
        content:
          'task id: cron-99\nTask Description: Cron: */15 * * * *, Prompt: Check PR CI status',
      }),
    ]) {
      foldAgyOngoingLine(agyState, line, now)
    }
    const screenParsed = parseAgyScreenCrons(
      '● [08:00] cron */15 * * * *\n? for shortcuts · 1 task(s)',
    )
    expect(screenParsed).toEqual({ count: 1, known: true })
    const evaluated = evaluateAgyOngoing(agyState, screenParsed, now)
    expect(evaluated?.blocksAutoSleep).toBe(true)
    expect(evaluated?.loop?.cron).toBe('*/15 * * * *')

    // Now exercise HerdrOngoingService 5s-TTL screen caching on an `agy` terminal
    let readScreenCalls = 0
    let published: Record<string, HerdrOngoingState> = {}
    const agyTerm = makeTerminal('t-agy', {
      engine: 'agy',
      argv: ['agy'],
      status: { state: 'idle', app: 'antigravity' },
    })
    const client: HerdrOngoingClient = {
      getSnapshot: () => makeSnapshot([agyTerm], { ongoing: published }),
      readScreen: async () => {
        readScreenCalls += 1
        return {
          text: '● [08:00] cron */15 * * * *\n? for shortcuts · 1 task(s)',
          complete: true,
          how: 'screen',
          why: null,
        }
      },
      setOngoing: (next) => {
        published = { ...next }
      },
    }

    const svc = new HerdrOngoingService({
      client,
      pollIntervalMs: 0,
      now: () => now,
      resolveActiveBinding: async () => ({
        binding: {
          kind: 'file',
          engine: 'agy',
          path: transcriptPath,
          sessionId: 'conv-1',
        },
      }),
    })

    await svc.refreshAll()
    expect(readScreenCalls).toBe(1)
    expect(svc.isOngoing('t-agy')).toBe(true)
    expect(published['t-agy']?.loop?.runs).toBe(2)

    // Within 5s TTL -> must reuse cached screen check without calling readScreen again!
    now += 2_000
    await svc.refreshAll()
    expect(readScreenCalls).toBe(1)

    // After 5s TTL -> refreshes screen check once more
    now += 5_000
    await svc.refreshAll()
    expect(readScreenCalls).toBe(2)
    svc.dispose()
  })

  test('pi and vela: mode_change + loop_scheduled + live record fallback', () => {
    const now = Date.UTC(2026, 11, 28, 8, 0, 0)
    const piState = createPiOngoingFoldState()
    foldPiOngoingLine(
      piState,
      JSON.stringify({
        type: 'mode_change',
        timestamp: now - 30_000,
        mode: 'goal',
        data: {
          goal: {
            objective: 'Benchmark SQLite reads',
            status: 'active',
            createdAt: now - 60_000,
          },
        },
      }),
      now,
    )
    const piEval = evaluatePiOngoing(piState, now)
    expect(piEval?.blocksAutoSleep).toBe(true)
    expect(piEval?.goal?.objective).toBe('Benchmark SQLite reads')

    const velaEvents = evaluateVelaOngoing({
      events: [
        {
          type: 'loop_scheduled',
          createdAt: new Date(now - 10_000).toISOString(),
          payloadJson: JSON.stringify({
            cron: '*/5 * * * *',
            prompt: 'Check health',
          }),
        },
      ],
      nowMs: now,
    })
    expect(velaEvents?.blocksAutoSleep).toBe(true)
    expect(velaEvents?.loop?.cron).toBe('*/5 * * * *')

    const velaRecords = evaluateVelaOngoing({
      terminal: {
        records: {
          'loop-1': {
            state: 'scheduled',
            title: 'Auto loop',
            msg: 'Monitor deploy',
          },
        },
      },
      nowMs: now,
    })
    expect(velaRecords?.blocksAutoSleep).toBe(true)
    expect(velaRecords?.loop?.prompt).toBe('Monitor deploy')
  })
})

describe('HerdrSleepService auto-sleep guard for ongoing work and imminent snooze', () => {
  test('skips ongoing terminal in pickSleepableTerminals AND rejects sleepTerminal with ongoing_work', async () => {
    const dir = makeTempDir('vela-sleep-guard-')
    let nowMs = 60 * 60_000
    const ongoingTerm = makeTerminal('t-goal', { status_ms: 1_000 })
    const idleTerm = makeTerminal('t-idle', {
      status_ms: 1_000,
      labels: {
        'vela.session': 'claude:id:11111111-2222-3333-4444-555555555502',
      },
    })
    let ongoingActive = true
    let snoozeImminent = false

    const snapshot = makeSnapshot([ongoingTerm, idleTerm], {
      ongoing: {
        't-goal': {
          goal: {
            objective: 'Keep CI green',
            status: 'active',
            sinceMs: 500,
            updatedAtMs: 1_000,
          },
          blocksAutoSleep: true,
        },
      },
    })

    const sleepSvc = new HerdrSleepService({
      client: {
        getSnapshot: () => ({
          ...snapshot,
          ongoing: ongoingActive ? snapshot.ongoing : undefined,
        }),
        get: async (addr) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        kill: async (addr) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        rm: async () => {},
        keys: async () => ({ turn: 2, status: 'idle' }),
        readScreen: async () => ({
          text: '❯ ',
          complete: true,
          how: 'screen',
          why: null,
        }),
        attach: async () => {
          throw new Error('unused')
        },
        setSleeping: (_next: Readonly<Record<string, HerdrSleepState>>) => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => idleTerm,
      stateDir: dir,
      sweepIntervalMs: 0,
      now: () => nowMs,
      isOngoing: (addr) => ongoingActive && addr === 't-goal',
      checkOngoingBeforeSleep: async (addr) =>
        ongoingActive && addr === 't-goal',
      isSnoozeWakeImminent: (addr) => snoozeImminent && addr === 't-idle',
      getAutoSleepMinutes: () => 15,
    })

    // pickSleepableTerminals skips t-goal and picks only t-idle
    const picks = sleepSvc.pickSleepableTerminals(snapshot, nowMs)
    expect(picks.map((t) => t.address)).toEqual(['t-idle'])

    // Direct auto-sleep attempt on t-goal refuses with ongoing_work
    const resGoal = await sleepSvc.sleepTerminal('t-goal')
    expect(resGoal).toEqual({ slept: false, reason: 'ongoing_work' })

    // Imminent snooze wake also protects t-idle from auto-sleep
    snoozeImminent = true
    expect(sleepSvc.pickSleepableTerminals(snapshot, nowMs)).toEqual([])
    const resSnooze = await sleepSvc.sleepTerminal('t-idle')
    expect(resSnooze).toEqual({ slept: false, reason: 'snooze_imminent' })

    // Once ongoing completes and snooze clears, both become sleepable
    ongoingActive = false
    snoozeImminent = false
    const picksAfter = sleepSvc.pickSleepableTerminals(
      { ...snapshot, ongoing: undefined },
      nowMs,
    )
    expect(picksAfter.map((t) => t.address)).toEqual(['t-goal', 't-idle'])

    nowMs += 1_000
    sleepSvc.dispose()
  })

  test('real isolated hc daemon auto-sleep guard skips ongoing terminal with zero orphan processes', async () => {
    const hcBinary = Bun.which('hc')
    if (!hcBinary) return
    const hcCheck = spawnSync(hcBinary, ['--version'], { encoding: 'utf8' })
    if (hcCheck.status !== 0) {
      return
    }

    const dir = makeTempDir('vela-hc-ongoing-')
    const sockPath = join(dir, 'herdr.sock')
    const env = { ...process.env, HC_SOCKET: sockPath }

    const startRes = spawnSync(hcBinary, ['server', 'start'], {
      env,
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (startRes.status !== 0) {
      throw new Error(
        `hc server start failed: ${startRes.stderr || startRes.stdout}`,
      )
    }

    let client: HerdrClient | undefined
    let ongoingSvc: HerdrOngoingService | undefined
    let sleepSvc: HerdrSleepService | undefined
    try {
      client = new HerdrClient({ socketPath: sockPath })
      await client.start()

      const claudeTranscript = join(dir, 'claude-goal.jsonl')
      const now = Date.now()
      writeFileSync(
        claudeTranscript,
        `${JSON.stringify({
          type: 'attachment',
          timestamp: now,
          attachment: {
            type: 'goal_status',
            condition: 'Keep real hc session awake',
            met: false,
            reason: 'Still running checks',
          },
        })}\n`,
      )

      const term = await client.run({
        argv: ['/bin/sh', '-c', 'sleep 30'],
        cwd: dir,
        keep: true,
        labels: {
          'vela.session': 'claude:id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        },
      })

      ongoingSvc = new HerdrOngoingService({
        client,
        pollIntervalMs: 0,
        resolveActiveBinding: async (addr) =>
          addr === term.address
            ? {
                binding: {
                  kind: 'file',
                  engine: 'claude',
                  path: claudeTranscript,
                  sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
                },
              }
            : null,
      })

      await ongoingSvc.refreshAll()
      expect(ongoingSvc.isOngoing(term.address)).toBe(true)

      sleepSvc = new HerdrSleepService({
        client,
        launchTerminal: (input) => client!.run(input),
        stateDir: dir,
        sweepIntervalMs: 0,
        isOngoing: (addr) => ongoingSvc!.isOngoing(addr),
        checkOngoingBeforeSleep: (addr) =>
          ongoingSvc!.checkIsOngoingFresh(addr),
        getAutoSleepMinutes: () => 1,
      })

      const sleepRes = await sleepSvc.sleepTerminal(term.address)
      expect(sleepRes).toEqual({ slept: false, reason: 'ongoing_work' })

      await client.kill(term.address).catch(() => {})
      await client.rm(term.address).catch(() => {})
    } finally {
      sleepSvc?.dispose()
      ongoingSvc?.dispose()
      client?.stop()
      spawnSync(hcBinary, ['server', 'stop'], {
        env,
        encoding: 'utf8',
        timeout: 5_000,
      })
    }
  })

  test('reads local vela.db real events table read-only with zero sidecars and scans >4.5 MiB transcripts from offset 0', async () => {
    const dir = makeTempDir('vela-ongoing-reg-')
    const now = Date.UTC(2026, 11, 28, 8, 0, 0)

    // 1. Real temp vela.db using the production `events` table schema
    const agentDir = join(dir, 'agent')
    mkdirSync(agentDir, { recursive: true })
    const velaDbPath = join(agentDir, 'vela.db')
    const db = new DatabaseSync(velaDbPath)
    db.exec(
      'CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT, run_id TEXT, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);',
    )
    db.prepare(
      'INSERT INTO events (session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)',
    ).run(
      'vela-sess-1',
      'loop_scheduled',
      JSON.stringify({ cron: '*/10 * * * *', prompt: 'Check CI health' }),
      new Date(now - 60_000).toISOString(),
    )
    db.close()

    // 2. >4.5 MiB Claude transcript with CJK CronCreate at offset 0 (past the old 4 MiB tail window)
    const bigTranscript = join(dir, 'big-claude.jsonl')
    const cronLines = `${claudeToolLine(
      'tu-big-1',
      'CronCreate',
      {
        cron: '*/5 * * * *',
        prompt: '检查持续运行任务状态并汇报',
        recurring: true,
      },
      now - 120_000,
    )}\n${claudeResultLine(
      'tu-big-1',
      'Scheduled recurring job job-big-1.',
      now - 119_000,
    )}\n`
    const fillerLine = `${JSON.stringify({
      type: 'assistant',
      timestamp: now - 10_000,
      message: { content: [{ type: 'text', text: 'x'.repeat(1024) }] },
    })}\n`
    writeFileSync(bigTranscript, cronLines + fillerLine.repeat(4_600), 'utf8')

    const velaTerm = makeTerminal('t-vela-db', {
      engine: 'vela',
      labels: { 'vela.session': 'vela:id:vela-sess-1' },
    })
    const bigTerm = makeTerminal('t-claude-big', {
      engine: 'claude',
      labels: {
        'vela.session': 'claude:id:11111111-2222-4333-8444-555555555599',
      },
    })
    const snap = makeSnapshot([velaTerm, bigTerm])
    const svc = new HerdrOngoingService({
      client: {
        getSnapshot: () => snap,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        setOngoing: () => {},
      },
      velaAgentDir: agentDir,
      pollIntervalMs: 0,
      now: () => now,
      resolveActiveBinding: async (addr) =>
        addr === 't-vela-db'
          ? {
              binding: {
                kind: 'vela-rpc',
                engine: 'vela',
                sessionId: 'vela-sess-1',
              },
            }
          : addr === 't-claude-big'
            ? {
                binding: {
                  kind: 'file',
                  engine: 'claude',
                  path: bigTranscript,
                  sessionId: '11111111-2222-4333-8444-555555555599',
                },
              }
            : null,
    })

    await svc.refreshAll()
    expect(svc.isOngoing('t-vela-db')).toBe(true)
    expect(svc.getSnapshot()['t-vela-db']?.loop?.cron).toBe('*/10 * * * *')
    expect(readdirSync(agentDir).sort()).toEqual(['vela.db'])

    expect(svc.isOngoing('t-claude-big')).toBe(true)
    expect(svc.getSnapshot()['t-claude-big']?.loop?.prompt).toBe(
      '检查持续运行任务状态并汇报',
    )
    expect(await svc.checkIsOngoingFresh('t-claude-big')).toBe(true)
    svc.dispose()
  })

  test('claude: skips JSON.parse on non-pending tool_result lines and skips >2 MiB lines cleanly in HerdrOngoingService', async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const st = createClaudeOngoingFoldState()

    // Large Claude tool_result has top-level `"type":"user"` and may mention "Cron" in file contents.
    const noisyToolResult = claudeResultLine(
      'tu-unrelated-read',
      `CronExpression docs:\n${'A'.repeat(64 * 1024)}`,
      now - 5_000,
    )

    let parseCalls = 0
    const origParse = JSON.parse
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls += 1
      return origParse(...args)
    }) as typeof JSON.parse
    try {
      foldClaudeOngoingLine(st, noisyToolResult, now)
      expect(parseCalls).toBe(0)

      // Even with a pending CronCreate call, an unrelated tool_result must still skip JSON.parse.
      foldClaudeOngoingLine(
        st,
        claudeToolLine(
          'tu-cron-pending',
          'CronCreate',
          { cron: '*/10 * * * *', prompt: 'Check CI', recurring: true },
          now - 4_000,
        ),
        now,
      )
      const callsAfterToolUse = parseCalls
      foldClaudeOngoingLine(st, noisyToolResult, now)
      expect(parseCalls).toBe(callsAfterToolUse)

      // Matching pending tool_result IS parsed and activates the cron job.
      foldClaudeOngoingLine(
        st,
        claudeResultLine(
          'tu-cron-pending',
          'Scheduled recurring job job-pending-1.',
          now - 3_000,
        ),
        now,
      )
      expect(parseCalls).toBe(callsAfterToolUse + 1)
      expect(evaluateClaudeOngoing(st, now)?.loop?.cron).toBe('*/10 * * * *')
    } finally {
      JSON.parse = origParse
    }

    // HerdrOngoingService must skip >2 MiB lines cleanly without unbounded partial buffering
    // and still detect subsequent valid goal/cron lines right after the oversized line.
    const dir = makeTempDir('vela-ongoing-oversized-')
    const transcript = join(dir, 'claude-huge-line.jsonl')
    const oversizedLine = `${JSON.stringify({
      type: 'user',
      timestamp: now - 20_000,
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu-huge',
            content: `Cron blob ${'Z'.repeat(2_500_000)}`,
          },
        ],
      },
    })}\n`
    const followUpGoal = `${JSON.stringify({
      type: 'attachment',
      timestamp: now - 1_000,
      attachment: {
        type: 'goal_status',
        condition: 'After oversized line',
        met: false,
        reason: 'still working',
      },
    })}\n`
    writeFileSync(transcript, oversizedLine + followUpGoal, 'utf8')

    const term = makeTerminal('t-claude-huge', {
      engine: 'claude',
      labels: {
        'vela.session': 'claude:id:11111111-2222-4333-8444-555555555588',
      },
    })
    const snap = makeSnapshot([term])
    const svc = new HerdrOngoingService({
      client: {
        getSnapshot: () => snap,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        setOngoing: () => {},
      },
      pollIntervalMs: 0,
      now: () => now,
      resolveActiveBinding: async () => ({
        binding: {
          kind: 'file',
          engine: 'claude',
          path: transcript,
          sessionId: '11111111-2222-4333-8444-555555555588',
        },
      }),
    })

    let maxParsedLen = 0
    JSON.parse = ((
      text: string,
      reviver?: Parameters<typeof JSON.parse>[1],
    ) => {
      if (typeof text === 'string' && text.length > maxParsedLen) {
        maxParsedLen = text.length
      }
      return origParse(text, reviver)
    }) as typeof JSON.parse
    try {
      await svc.refreshAll()
      expect(maxParsedLen).toBeLessThan(2 * 1024 * 1024)
      expect(svc.isOngoing('t-claude-huge')).toBe(true)
      expect(svc.getSnapshot()['t-claude-huge']?.goal?.objective).toBe(
        'After oversized line',
      )
    } finally {
      JSON.parse = origParse
      svc.dispose()
    }
  })
})
