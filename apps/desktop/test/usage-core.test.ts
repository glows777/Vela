import { afterEach, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import ts from 'typescript'
import { createHostServiceRouter } from '../src/main/protocol-router/index.ts'
import { formatLocalDay } from '../src/main/usage/aggregate.ts'
import {
  normalizeModelCandidates,
  UsagePricer,
} from '../src/main/usage/pricing.ts'
import {
  parseAgyUsageOutput,
  parseClaudeOAuthUsagePayload,
  parseCodexRateLimitsFromLines,
  UsageQuotasService,
} from '../src/main/usage/quotas.ts'
import { registerUsageDomain } from '../src/main/usage/router-domain.ts'
import {
  createUsageService,
  type UsageService,
} from '../src/main/usage/service.ts'
import { recordAuxUsage, UsageStore } from '../src/main/usage/store.ts'
import type { RemoteMachineExec } from '../src/main/usage/types.ts'
import { USAGE_METHODS, USAGE_REQUEST } from '../src/shared/usage.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '..')

const tempDirs: string[] = []
const openServices: UsageService[] = []
const openStores: UsageStore[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function trackService(service: UsageService): UsageService {
  openServices.push(service)
  return service
}

function trackStore(store: UsageStore): UsageStore {
  openStores.push(store)
  return store
}

function writeJsonl(filePath: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const text = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n')
  writeFileSync(filePath, `${text}\n`, 'utf8')
}

function createVelaDb(
  agentDir: string,
  rows: ReadonlyArray<{
    id: string
    sessionId: string
    cwd?: string
    kind?: string
    model: string
    input: number
    output: number
    cacheRead?: number
    cacheWrite?: number
    costUsd?: number | null
    createdAt: string
  }>,
): string {
  mkdirSync(agentDir, { recursive: true })
  const dbPath = join(agentDir, 'vela.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY NOT NULL,
        location_json TEXT
      );
      CREATE TABLE IF NOT EXISTS usage_records (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT,
        project_id TEXT,
        run_id TEXT,
        message_id TEXT,
        kind TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL,
        duration_ms INTEGER,
        raw_json TEXT,
        created_at TEXT NOT NULL
      );
    `)
    const insSession = db.prepare(
      'INSERT OR REPLACE INTO sessions (id, location_json) VALUES (?, ?)',
    )
    const insUsage = db.prepare(
      `INSERT OR REPLACE INTO usage_records (
        id, session_id, kind, model, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, cost_usd, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const r of rows) {
      if (r.cwd) {
        insSession.run(
          r.sessionId,
          JSON.stringify({ environment: 'local', cwd: r.cwd }),
        )
      }
      insUsage.run(
        r.id,
        r.sessionId,
        r.kind ?? 'main',
        r.model,
        r.input,
        r.output,
        r.cacheRead ?? 0,
        r.cacheWrite ?? 0,
        r.costUsd ?? null,
        r.createdAt,
      )
    }
  } finally {
    db.close()
  }
  return dbPath
}

function collectTransitiveElectronImports(entryPaths: string[]): string[] {
  const visited = new Set<string>()
  const violations: string[] = []
  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const { importedFiles } = ts.preProcessFile(
      readFileSync(abs, 'utf8'),
      true,
      true,
    )
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        violations.push(`${abs} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const target = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
      ].find((candidate) => existsSync(candidate))
      if (target) visit(target)
    }
  }
  for (const entry of entryPaths) visit(entry)
  return violations
}

afterEach(() => {
  for (const s of openServices.splice(0)) s.dispose()
  for (const st of openStores.splice(0)) st.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slice 1: Usage data core, 5-engine parsers, pricing, quotas, remote sync, and router', () => {
  test('all non-IPC usage core modules stay Electron-free and < 550 lines', () => {
    const coreFiles = [
      'src/main/usage/types.ts',
      'src/main/usage/store-sql.ts',
      'src/main/usage/store.ts',
      'src/main/usage/parsers.ts',
      'src/main/usage/pricing.ts',
      'src/main/usage/project-roots.ts',
      'src/main/usage/vela-sync.ts',
      'src/main/usage/scanner.ts',
      'src/main/usage/remote-sync.ts',
      'src/main/usage/remote-sync-script.ts',
      'src/main/usage/quotas-parsers.ts',
      'src/main/usage/quotas.ts',
      'src/main/usage/time-window.ts',
      'src/main/usage/aggregate.ts',
      'src/main/usage/service.ts',
      'src/main/usage/router-domain.ts',
      'src/shared/protocol/usage-contract.ts',
      'src/shared/usage.ts',
    ].map((rel) => resolve(DESKTOP_ROOT, rel))

    expect(collectTransitiveElectronImports(coreFiles)).toEqual([])
    for (const file of coreFiles) {
      const raw = readFileSync(file, 'utf8')
      const lines = raw.endsWith('\n')
        ? raw.split('\n').length - 1
        : raw.split('\n').length
      expect(lines, `${file} should stay < 550 lines`).toBeLessThan(550)
    }
  })

  test('parses all 5 engines with exact dedup/subset/inheritance rules + merges aux_usage_events + attributes projects', async () => {
    const home = makeTempDir('vela-usage-5eng-')
    const userDataDir = join(home, 'userdata')
    const agentDir = join(home, '.vela')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    // 1. Claude main + subagent with streaming duplicate message.id (must keep max output = 120, never sum 10+40+120).
    writeJsonl(
      join(home, '.claude', 'projects', '-repo-alpha', 'sess-c1.jsonl'),
      [
        {
          type: 'assistant',
          sessionId: 'sess-c1',
          cwd: '/work/alpha/sub',
          timestamp: '2026-12-28T03:00:00.000Z',
          message: {
            id: 'msg_dup_1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 100,
              output_tokens: 10,
              cache_read_input_tokens: 500,
              cache_creation_input_tokens: 200,
            },
          },
        },
        {
          type: 'assistant',
          sessionId: 'sess-c1',
          cwd: '/work/alpha/sub',
          timestamp: '2026-12-28T03:00:01.000Z',
          message: {
            id: 'msg_dup_1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 100,
              output_tokens: 120,
              cache_read_input_tokens: 500,
              cache_creation_input_tokens: 200,
              output_tokens_details: { thinking_tokens: 30 },
            },
          },
        },
        {
          type: 'assistant',
          sessionId: 'sess-c1',
          cwd: '/work/alpha/sub',
          timestamp: '2026-12-28T03:00:02.000Z',
          message: {
            id: 'msg_dup_1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 100,
              output_tokens: 40,
              cache_read_input_tokens: 500,
              cache_creation_input_tokens: 200,
            },
          },
        },
      ],
    )
    writeJsonl(
      join(
        home,
        '.claude',
        'projects',
        '-repo-alpha',
        'sess-c1',
        'subagents',
        'agent-1.jsonl',
      ),
      [
        {
          type: 'assistant',
          isSidechain: true,
          sessionId: 'sess-c1',
          cwd: '/work/alpha',
          timestamp: '2026-12-28T03:05:00.000Z',
          message: {
            id: 'msg_sub_1',
            model: 'flashway/claude-sonnet-5-5:medium',
            usage: {
              input_tokens: 50,
              output_tokens: 25,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 0,
            },
          },
        },
      ],
    )

    // 2a. Codex modern file: token_usage_record (cached_input_tokens is subset of input_tokens!) + event_msg.token_count ignored.
    writeJsonl(
      join(
        home,
        '.codex',
        'sessions',
        '2026',
        '12',
        '28',
        'rollout-modern.jsonl',
      ),
      [
        {
          type: 'session_meta',
          timestamp: '2026-12-28T04:00:00Z',
          payload: { id: 'codex-s1', cwd: '/work/alpha' },
        },
        {
          type: 'token_usage_record',
          timestamp: '2026-12-28T04:01:00Z',
          payload: {
            session_id: 'codex-s1',
            response_id: 'resp_1',
            model: 'gpt-6.3-astra',
            usage: {
              input_tokens: 83352,
              cached_input_tokens: 83047,
              cache_write_input_tokens: 0,
              output_tokens: 200,
              reasoning_output_tokens: 50,
            },
          },
        },
        {
          type: 'event_msg',
          timestamp: '2026-12-28T04:01:01Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 83352,
                cached_input_tokens: 83047,
                output_tokens: 200,
                total_tokens: 83552,
              },
            },
          },
        },
      ],
    )

    // 2b. Codex legacy fallback file (NO token_usage_record): monotonic delta + duplicate frame skip + turn_context model.
    writeJsonl(
      join(home, '.codex', 'archived_sessions', 'rollout-legacy.jsonl'),
      [
        {
          type: 'session_meta',
          timestamp: '2026-12-28T04:10:00Z',
          payload: { id: 'codex-legacy', cwd: '/work/beta' },
        },
        {
          type: 'turn_context',
          timestamp: '2026-12-28T04:10:01Z',
          payload: { model: 'gpt-5.4' },
        },
        {
          type: 'event_msg',
          timestamp: '2026-12-28T04:11:00Z',
          ordinal: 1,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 700,
                output_tokens: 100,
                total_tokens: 1100,
              },
            },
          },
        },
        // Duplicate identical token_count frame must be skipped!
        {
          type: 'event_msg',
          timestamp: '2026-12-28T04:11:05Z',
          ordinal: 2,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 700,
                output_tokens: 100,
                total_tokens: 1100,
              },
            },
          },
        },
        // Next turn delta: +500 input (+400 cached -> 100 uncached), +50 output.
        {
          type: 'event_msg',
          timestamp: '2026-12-28T04:12:00Z',
          ordinal: 3,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1500,
                cached_input_tokens: 1100,
                output_tokens: 150,
                total_tokens: 1650,
              },
            },
          },
        },
      ],
    )

    // 3. Agy: PLANNER_RESPONSE sets model, CHECKPOINT with model: null inherits it; pending step skipped.
    writeJsonl(
      join(
        home,
        '.gemini',
        'antigravity-cli',
        'brain',
        'conv-agy-1',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      [
        {
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          model: 'gemini-4-neon-xhigh',
          created_at: '2026-12-28T05:00:00Z',
          input_tokens: 4000,
          cache_read_tokens: 50000,
          output_tokens: 500,
        },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 3,
          status: 'RUNNING',
          model: 'gemini-4-neon-xhigh',
          created_at: '2026-12-28T05:01:00Z',
          input_tokens: 99999,
          cache_read_tokens: 0,
          output_tokens: 10,
        },
        {
          type: 'CHECKPOINT',
          step_index: 4,
          status: 'DONE',
          model: null,
          created_at: '2026-12-28T05:05:00Z',
          input_tokens: 2000,
          cache_read_tokens: 40000,
          output_tokens: 600,
        },
      ],
    )

    // 4. Pi: native usage.cost.total preserved, 0-token placeholder skipped.
    writeJsonl(join(home, '.pi', 'agent', 'sessions', 'proj', 's1.jsonl'), [
      { type: 'session', id: 'pi-s1', cwd: '/work/alpha' },
      {
        type: 'message',
        id: 'empty-0',
        timestamp: '2026-12-28T06:00:00Z',
        message: {
          role: 'assistant',
          provider: 'magpie',
          model: 'codex/gpt-6.2-sol',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0 },
          },
        },
      },
      {
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-28T06:01:00Z',
        message: {
          role: 'assistant',
          provider: 'magpie',
          model: 'codex/gpt-6.2-sol',
          usage: {
            input: 1000,
            output: 200,
            cacheRead: 9000,
            cacheWrite: 0,
            reasoning: 40,
            cost: { total: 0.0125, totalFromProvider: false },
          },
        },
      },
    ])

    // 5. Vela DB: read-only incremental sync from usage_records + sessions.location_json.
    createVelaDb(agentDir, [
      {
        id: 'v-1',
        sessionId: 'vs-1',
        cwd: '/work/alpha',
        kind: 'main',
        model: 'deepseek/deepseek-flash',
        input: 500,
        output: 100,
        cacheRead: 2000,
        cacheWrite: 0,
        costUsd: 0.0025,
        createdAt: '2026-12-28T07:00:00.000Z',
      },
    ])

    const service = trackService(
      createUsageService({
        userDataDir,
        homeDir: home,
        velaAgentDir: agentDir,
        timeZone: 'UTC',
        now: () => nowMs,
        resolveProjectSlug: (cwd) => {
          if (!cwd) return null
          if (cwd === '/work/alpha' || cwd.startsWith('/work/alpha/')) {
            return 'alpha'
          }
          return null
        },
      }),
    )

    // 6. Aux event via exported helper + service wrapper.
    recordAuxUsage(service.store, {
      id: 'aux-summary-1',
      purpose: 'toolgroupsummary',
      model: 'claude-haiku-4-5',
      projectSlug: 'alpha',
      tsMs: Date.parse('2026-12-28T08:00:00Z'),
      inputTokens: 300,
      outputTokens: 50,
      cacheReadTokens: 0,
    })

    const refresh = await service.refresh({ includeRemote: false })
    expect(refresh.scannedFiles).toBe(6)
    expect(refresh.velaAddedEvents).toBe(1)

    const stats = await service.getStats({ period: 'day' })
    const byEngine = new Map(stats.byEngine.map((e) => [e.engine, e]))

    // Claude: 2 unique messages (1 main deduped + 1 subagent)
    const claude = byEngine.get('claude')!
    expect(claude.turns).toBe(2)
    expect(claude.inputTokens).toBe(150)
    expect(claude.outputTokens).toBe(145)
    expect(claude.cacheReadTokens).toBe(600)
    expect(claude.cacheWriteTokens).toBe(200)
    expect(claude.reasoningTokens).toBe(30)

    // Codex: 1 modern (305 uncached + 83047 cached + 200 out) + 2 legacy deltas (400 uncached + 1100 cached + 150 out)
    const codex = byEngine.get('codex')!
    expect(codex.turns).toBe(3)
    expect(codex.inputTokens).toBe(305 + 300 + 100)
    expect(codex.cacheReadTokens).toBe(83047 + 700 + 400)
    expect(codex.outputTokens).toBe(200 + 100 + 50)

    // Agy: PLANNER_RESPONSE + CHECKPOINT both attributed to inherited gemini-4-neon-xhigh
    const agy = byEngine.get('agy')!
    expect(agy.turns).toBe(2)
    expect(agy.inputTokens).toBe(6000)
    expect(agy.cacheReadTokens).toBe(90000)
    expect(agy.outputTokens).toBe(1100)
    const agyModels = stats.byModel.filter((m) => m.engine === 'agy')
    expect(agyModels).toHaveLength(1)
    expect(agyModels[0]!.model).toBe('gemini-4-neon-xhigh')
    expect(agyModels[0]!.costUsd).toBeGreaterThan(0)

    // Pi: 1 non-zero message with exact native cost
    const pi = byEngine.get('pi')!
    expect(pi.turns).toBe(1)
    expect(pi.costUsd).toBeCloseTo(0.0125, 6)

    // Vela: 1 row with exact native cost
    const vela = byEngine.get('vela')!
    expect(vela.turns).toBe(1)
    expect(vela.costUsd).toBeCloseTo(0.0025, 6)

    // Aux: merged into stats and filterable
    const aux = byEngine.get('aux')!
    expect(aux.turns).toBe(1)
    expect(aux.inputTokens).toBe(300)
    expect(aux.outputTokens).toBe(50)
    expect(aux.costUsd).toBeGreaterThan(0)

    const auxOnly = await service.getStats({ period: 'day', engine: 'aux' })
    expect(auxOnly.summary.turns).toBe(1)
    expect(auxOnly.summary.totalTokens).toBe(350)

    // Project attribution: /work/alpha & /work/alpha/sub -> alpha; /work/beta & agy -> standalone
    const projects = new Map(stats.byProject.map((p) => [p.projectSlug, p]))
    expect(projects.get('alpha')?.turns).toBe(6)
    expect(projects.get('standalone')?.turns).toBe(4)

    // Hot rescan skips unchanged files and Vela DB
    const hot = await service.refresh({ includeRemote: false })
    expect(hot.scannedFiles).toBe(0)
    expect(hot.addedEvents).toBe(0)
    expect(hot.velaAddedEvents).toBe(0)
  })

  test('groups events strictly by local calendar day so East-of-UTC morning usage never lands on yesterday', async () => {
    const dir = makeTempDir('vela-usage-tz-')
    const utcMorningTs = Date.parse('2026-12-27T16:30:00Z') // 2026-12-28 00:30 Asia/Shanghai; 2026-12-27 16:30 UTC
    const utcLateMorningTs = Date.parse('2026-12-28T01:30:00Z') // 2026-12-28 09:30 Asia/Shanghai; 2026-12-27 17:30 America/Los_Angeles

    expect(formatLocalDay(utcMorningTs, 'Asia/Shanghai')).toBe('2026-12-28')
    expect(formatLocalDay(utcMorningTs, 'UTC')).toBe('2026-12-27')
    expect(formatLocalDay(utcLateMorningTs, 'Asia/Shanghai')).toBe('2026-12-28')
    expect(formatLocalDay(utcLateMorningTs, 'America/Los_Angeles')).toBe(
      '2026-12-27',
    )

    const dbPath = join(dir, 'tz.sqlite')
    const store = trackStore(new UsageStore(dbPath))
    store.applyBatchDeltas({
      events: [
        {
          id: 'claude:s:1',
          host: 'local',
          engine: 'claude',
          sourceKind: 'main',
          sessionId: 's',
          filePath: null,
          cwd: null,
          projectSlug: null,
          model: 'claude-sonnet-4-6',
          tsMs: utcMorningTs,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: 0.01,
        },
        {
          id: 'claude:s:2',
          host: 'local',
          engine: 'claude',
          sourceKind: 'main',
          sessionId: 's',
          filePath: null,
          cwd: null,
          projectSlug: null,
          model: 'claude-sonnet-4-6',
          tsMs: utcLateMorningTs,
          inputTokens: 200,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: 0.02,
        },
      ],
    })
    store.setMeta('last_sync_ms', String(utcLateMorningTs))
    store.close()

    const shanghai = trackService(
      createUsageService({
        dbPath,
        homeDir: dir,
        timeZone: 'Asia/Shanghai',
        now: () => utcLateMorningTs,
      }),
    )
    const shanghaiDay = await shanghai.getStats({
      period: 'day',
      date: '2026-12-28',
    })
    expect(shanghaiDay.summary.turns).toBe(2)
    expect(shanghaiDay.summary.totalTokens).toBe(400)
    expect(shanghaiDay.byDate.map((b) => b.date)).toEqual(['2026-12-28'])

    const la = trackService(
      createUsageService({
        dbPath,
        homeDir: dir,
        timeZone: 'America/Los_Angeles',
        now: () => utcLateMorningTs,
      }),
    )
    const laDay27 = await la.getStats({ period: 'day', date: '2026-12-27' })
    expect(laDay27.summary.turns).toBe(2)
    const laDay28 = await la.getStats({ period: 'day', date: '2026-12-28' })
    expect(laDay28.summary.turns).toBe(0)
  })

  test('incremental tail reading carries over partial UTF-8 lines and resets cleanly on truncation or inode change', async () => {
    const home = makeTempDir('vela-usage-incr-')
    const userDataDir = join(home, 'ud')
    const filePath = join(home, '.claude', 'projects', 'p1', 'sess.jsonl')
    mkdirSync(dirname(filePath), { recursive: true })

    const line1 = JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      timestamp: '2026-12-28T01:00:00Z',
      message: {
        id: 'm1',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    })
    const line2Full = JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      timestamp: '2026-12-28T01:01:00Z',
      message: {
        id: 'm2',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 200, output_tokens: 30 },
        content: [{ type: 'text', text: '你好世界 UTF-8 split check' }],
      },
    })
    const splitAt = Math.floor(line2Full.length / 2)
    writeFileSync(filePath, `${line1}\n${line2Full.slice(0, splitAt)}`, 'utf8')

    const service = trackService(
      createUsageService({
        userDataDir,
        homeDir: home,
        timeZone: 'UTC',
        now: () => Date.parse('2026-12-28T12:00:00Z'),
      }),
    )

    // Pass 1: parses line 1 only; holds byteOffset before partial line 2.
    await service.refresh({ includeRemote: false })
    let stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(1)
    expect(stats.summary.inputTokens).toBe(100)

    // Append completion of line 2 + newline.
    appendFileSync(filePath, `${line2Full.slice(splitAt)}\n`, 'utf8')
    await service.refresh({ includeRemote: false })
    stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(2)
    expect(stats.summary.inputTokens).toBe(300)
    expect(stats.summary.outputTokens).toBe(50)

    // Truncate file (smaller than previous byteOffset) -> old events cleared and rescanned from 0.
    const lineShort = JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      timestamp: '2026-12-28T01:02:00Z',
      message: {
        id: 'm3',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })
    writeFileSync(filePath, `${lineShort}\n`, 'utf8')
    await service.refresh({ includeRemote: false })
    stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(1)
    expect(stats.summary.inputTokens).toBe(10)

    // Replace file with a brand-new inode (rename over) -> detected and rescanned cleanly.
    const replacement = `${filePath}.new`
    const lineNewInode = JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      timestamp: '2026-12-28T01:03:00Z',
      message: {
        id: 'm4',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 777, output_tokens: 111 },
      },
    })
    writeFileSync(replacement, `${lineNewInode}\n`, 'utf8')
    renameSync(replacement, filePath)
    await service.refresh({ includeRemote: false })
    stats = await service.getStats({ period: 'day' })
    expect(stats.summary.turns).toBe(1)
    expect(stats.summary.inputTokens).toBe(777)
    expect(stats.summary.outputTokens).toBe(111)
  })

  test('3-state pricing normalizes model names, applies models.json overrides, honors includedEngines, and counts unknown models', async () => {
    const dir = makeTempDir('vela-usage-price-')
    const agentDir = join(dir, 'agent')
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          custom: {
            models: [
              {
                id: 'override-model',
                cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
              },
            ],
          },
        },
      }),
      'utf8',
    )

    expect(
      normalizeModelCandidates('flashway/claude-sonnet-5-5:medium'),
    ).toContain('claude-sonnet-5-5')
    expect(normalizeModelCandidates('gemini-4-neon-xhigh')).toContain(
      'gemini-4-neon',
    )
    expect(normalizeModelCandidates('gemini-4-hydrogen-tiered-high')).toContain(
      'gemini-4-hydrogen',
    )
    expect(normalizeModelCandidates('~openai/gpt-6.3-astra-high')).toContain(
      'gpt-6.3-astra',
    )

    const pricer = new UsagePricer({ agentDir })

    // Built-in catalog hit via normalized model name
    const sonnet = pricer.priceEvent(
      {
        engine: 'claude',
        model: 'flashway/claude-sonnet-4-6:high',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsdRaw: null,
      },
      {},
    )
    expect(sonnet.status).toBe('priced')
    expect(sonnet.costUsd).toBeCloseTo(3, 4)

    // Custom models.json override hit
    const custom = pricer.priceEvent(
      {
        engine: 'vela',
        model: 'custom/override-model',
        inputTokens: 500_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsdRaw: null,
      },
      {},
    )
    expect(custom.status).toBe('priced')
    expect(custom.costUsd).toBeCloseTo(2, 4)

    // Included subscription toggle wins over catalog AND raw cost
    const included = pricer.priceEvent(
      {
        engine: 'codex',
        model: 'gpt-6.3-astra',
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsdRaw: 12.34,
      },
      { codex: true },
    )
    expect(included).toEqual({ costUsd: 0, status: 'included' })

    // Unknown local model -> cost 0, status 'unknown'
    const unknown = pricer.priceEvent(
      {
        engine: 'pi',
        model: 'local/my-private-gguf-7b',
        inputTokens: 5000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsdRaw: null,
      },
      {},
    )
    expect(unknown).toEqual({ costUsd: 0, status: 'unknown' })
  })

  test('Live Quotas parses agy usage, Codex rate_limits (skipping null blocks), Claude OAuth gating, and missing binaries', async () => {
    const agySample = [
      'Gemini Models\tWeekly Limit Remaining\t44%\t2026-12-31T07:18:25Z',
      'Gemini Models\tFive Hour Limit Remaining\t78%\t2026-12-28T11:00:08Z',
      'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-28T11:55:25Z',
      'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
    ].join('\n')
    const agyCard = parseAgyUsageOutput(agySample, 1_700_000_000_000)
    expect(agyCard).not.toBeNull()
    expect(agyCard!.engine).toBe('agy')
    expect(agyCard!.windows).toHaveLength(3)
    expect(agyCard!.windows[0]!.label).toBe('Claude & GPT · Weekly')
    expect(agyCard!.windows[0]!.remainingPercent).toBe(0)
    expect(agyCard!.windows[1]!.label).toBe('Gemini · 5h')
    expect(agyCard!.windows[1]!.remainingPercent).toBe(78)
    expect(agyCard!.windows[1]!.usedPercent).toBe(22)
    expect(agyCard!.windows[2]!.label).toBe('Gemini · Weekly')

    // Codex: trailing rate_limits has primary=null, secondary=null -> must skip and pick earlier valid block!
    const codexLines = [
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-27T11:58:30Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            plan_type: 'plus',
            primary: {
              used_percent: 97,
              window_minutes: 300,
              resets_at: 1798377314,
            },
            secondary: {
              used_percent: 23,
              window_minutes: 10080,
              resets_at: 1798944132,
            },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-27T11:58:36Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'premium',
            plan_type: 'plus',
            primary: null,
            secondary: null,
          },
        },
      }),
    ]
    const codexCard = parseCodexRateLimitsFromLines(
      codexLines,
      1_700_000_000_000,
    )
    expect(codexCard).not.toBeNull()
    expect(codexCard!.planLabel).toBe('ChatGPT Plus')
    expect(codexCard!.windows[0]!.remainingPercent).toBe(3)
    expect(codexCard!.windows[1]!.remainingPercent).toBe(77)
    expect(codexCard!.windows[0]!.resetsAt).toBe(
      new Date(1798377314 * 1000).toISOString(),
    )

    // Claude OAuth parser
    const claudeCard = parseClaudeOAuthUsagePayload(
      {
        five_hour: { utilization: 35, resets_at: '2026-12-28T15:00:00Z' },
        seven_day: { utilization: 12, resets_at: '2027-01-02T00:00:00Z' },
      },
      1_700_000_000_000,
    )
    expect(claudeCard?.windows.map((w) => w.remainingPercent)).toEqual([65, 88])

    // Service omits missing agy binary and skips Claude when custom ANTHROPIC_BASE_URL is set.
    const home = makeTempDir('vela-usage-quotas-')
    writeJsonl(
      join(home, '.codex', 'sessions', '2026', '12', '28', 'r.jsonl'),
      codexLines,
    )
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok-123' } }),
      'utf8',
    )

    let fetchCalled = 0
    const quotasSvc = new UsageQuotasService({
      homeDir: home,
      env: { ANTHROPIC_BASE_URL: 'https://proxy.example.test' },
      execFileFn: async () => {
        throw new Error('ENOENT: agy not found')
      },
      fetchFn: (async () => {
        fetchCalled++
        return new Response('{}', { status: 200 })
      }) as typeof fetch,
    })

    const res = await quotasSvc.getQuotas()
    expect(fetchCalled).toBe(0)
    expect(res.cards.map((c) => c.engine)).toEqual(['codex'])
  })

  test('Remote 1-RTT sync executes Python scanner incrementally and degrades gracefully on offline / no_python / error', async () => {
    const localHome = makeTempDir('vela-usage-rem-local-')
    const remoteHome = makeTempDir('vela-usage-rem-host-')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    writeJsonl(join(remoteHome, '.claude', 'projects', 'p1', 'r1.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'rs-1',
        cwd: '/srv/proj',
        timestamp: '2026-12-28T05:00:00Z',
        message: {
          id: 'rm1',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 500,
            output_tokens: 100,
            cache_read_input_tokens: 1000,
          },
        },
      },
    ])

    let callsToBoxOk = 0
    const fakeRemoteExec: RemoteMachineExec = async ({ on, argv, input }) => {
      if (on === 'box-offline') {
        return {
          stdout: '',
          stderr: 'SSH connection timed out',
          code: 255,
          timedOut: true,
        }
      }
      if (on === 'box-nopy') {
        return { stdout: '', stderr: 'python3: command not found', code: 127 }
      }
      if (on === 'box-err') {
        return { stdout: '{not-json', stderr: '', code: 0 }
      }
      callsToBoxOk++
      return await new Promise((resolveExec) => {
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

    let clock = nowMs
    const service = trackService(
      createUsageService({
        userDataDir: join(localHome, 'ud'),
        homeDir: localHome,
        remoteExec: fakeRemoteExec,
        getConnectedHosts: () => [
          'box-ok',
          'box-offline',
          'box-nopy',
          'box-err',
        ],
        remoteCooldownMs: 60_000,
        timeZone: 'UTC',
        now: () => clock,
      }),
    )

    const r1 = await service.refresh({ includeRemote: true })
    const statusByHost = new Map(r1.remoteHosts.map((h) => [h.host, h.status]))
    expect(statusByHost.get('box-ok')).toBe('ok')
    expect(statusByHost.get('box-offline')).toBe('offline')
    expect(statusByHost.get('box-nopy')).toBe('no_python')
    expect(statusByHost.get('box-err')).toBe('error')
    expect(callsToBoxOk).toBe(1)

    const stats = await service.getStats({ period: 'day' })
    expect(stats.byMachine.find((m) => m.host === 'box-ok')?.totalTokens).toBe(
      1600,
    )

    // Within 60s cooldown, box-ok is skipped unless forceRemote is true.
    clock += 10_000
    await service.refresh({ includeRemote: true })
    expect(callsToBoxOk).toBe(1)

    // Force remote rescan runs 1-RTT again and sees 0 new events due to persisted watermark.
    const rForce = await service.refresh({
      includeRemote: true,
      forceRemote: true,
    })
    expect(callsToBoxOk).toBe(2)
    expect(rForce.addedEvents).toBe(0)
  })

  test('HostServiceRouter + preload usage proxy enforce exposure, validation, and preferences round-trip', async () => {
    const dir = makeTempDir('vela-usage-router-')
    const service = trackService(
      createUsageService({
        userDataDir: join(dir, 'ud'),
        homeDir: dir,
        quotasOptions: {
          execFileFn: async () => {
            throw new Error('no agy')
          },
        },
      }),
    )
    const router = createHostServiceRouter()
    const handle = registerUsageDomain(router, service)

    // Preferences round-trip through Bridge caller
    const updated = (await router.dispatch(
      'usage',
      {
        method: 'setIncludedEngines',
        includedEngines: { codex: true, agy: true },
      },
      { caller: 'bridge' },
    )) as { includedEngines: Record<string, boolean> }
    expect(updated.includedEngines).toEqual({ codex: true, agy: true })

    const readBack = (await router.dispatch(
      'usage',
      { method: 'getPreferences' },
      { caller: 'local-electron-only' },
    )) as { includedEngines: Record<string, boolean> }
    expect(readBack.includedEngines).toEqual({ codex: true, agy: true })

    // Scoped project-token caller fails closed with unauthorized
    await expect(
      router.dispatch(
        'usage',
        { method: 'getStats' },
        { caller: 'project-token', projectId: 'proj_1' },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' })

    // Boundary validation rejects bad date format and control characters
    await expect(
      router.dispatch(
        'usage',
        { method: 'getStats', date: '2026/12/28' },
        { caller: 'bridge' },
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(
      router.dispatch(
        'usage',
        { method: 'getStats', host: 'bad\x00host' },
        { caller: 'bridge' },
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' })

    // Verify preload/usage.ts proxy forwards all 5 USAGE_METHODS over USAGE_REQUEST
    const preloadPath = resolve(DESKTOP_ROOT, 'src/preload/usage.ts')
    const script = `
      import { mock } from 'bun:test';
      const calls = [];
      mock.module('electron', () => ({
        ipcRenderer: {
          invoke: async (channel, payload) => {
            calls.push({ channel, payload });
            return payload;
          },
        },
      }));
      const { createUsageBridge } = await import(${JSON.stringify(preloadPath)});
      const bridge = createUsageBridge();
      const methods = Object.keys(bridge);
      await bridge.getStats({ period: 'week', engine: 'claude' });
      await bridge.getQuotas({ force: true });
      await bridge.refresh({ includeRemote: false });
      await bridge.getPreferences();
      await bridge.setIncludedEngines({ codex: true });
      console.log(JSON.stringify({ methods, calls }));
    `
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: DESKTOP_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode, stderr).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as {
      methods: string[]
      calls: Array<{ channel: string; payload: Record<string, unknown> }>
    }
    expect(parsed.methods).toEqual([...USAGE_METHODS])
    expect(parsed.calls).toEqual([
      {
        channel: USAGE_REQUEST,
        payload: { method: 'getStats', period: 'week', engine: 'claude' },
      },
      { channel: USAGE_REQUEST, payload: { method: 'getQuotas', force: true } },
      {
        channel: USAGE_REQUEST,
        payload: { method: 'refresh', includeRemote: false },
      },
      { channel: USAGE_REQUEST, payload: { method: 'getPreferences' } },
      {
        channel: USAGE_REQUEST,
        payload: {
          method: 'setIncludedEngines',
          includedEngines: { codex: true },
        },
      },
    ])

    handle.dispose()
  })
})
