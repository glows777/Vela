import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeClaudeCwd } from '../src/main/herdr/parsers/normalize.ts'
import {
  formatLocalizedPtyExhaustedError,
  isPtyExhaustedError,
  PtyExhaustedError,
  readPtyUsage,
  runWithPtyReclamation,
  selectReclaimableSleepingTabs,
} from '../src/main/herdr/pty-headroom.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import { HcReplyError } from '../src/main/herdr/transport.ts'
import {
  extractLatestAssistantErrorCandidate,
  HerdrTransportRetryService,
} from '../src/main/herdr/transport-retry.ts'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
  HerdrTransportRetryState,
} from '../src/shared/herdr.ts'
import {
  CHAT_MISS_GRACE_MS,
  classifyTransportError,
  computePtyHeadroom,
  computePtyReserve,
  computePtysToFree,
  DEFAULT_MACOS_PTMX_MAX,
  evaluateChatMissGrace,
  MAX_TRANSPORT_RETRIES,
  TRANSPORT_RETRY_DELAYS_MS,
} from '../src/shared/herdr-ops.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const UUID_1 = '11111111-2222-3333-4444-555555555511'

const tempDirs: string[] = []
const activeCores: FakeHerdrCore[] = []
const activeRuntimes: HerdrRuntime[] = []
function makeTempDir(prefix = 'vela-c3-ops-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const rt of activeRuntimes.splice(0)) rt.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: {},
    argv: ['/bin/zsh', '-l'],
    cwd: '/workspace/a',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 80,
    rows: 24,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_000,
    records: {},
    foreground: {
      pid: 200,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/a',
    },
    first_message: null,
    template: null,
    identity: '',
    ...overrides,
  }
}

function makeSnapshot(
  terminals: HerdrTerminal[],
  overrides: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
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
    ...overrides,
  }
}

describe('Slice C3: macOS PTY Headroom Monitor & ENXIO/ENOSPC Reclamation', () => {
  test('computes reserve max(floor(max/5), 96) and reads live macOS kern.tty.ptmx_max + fallback 511', async () => {
    expect(computePtyReserve(511)).toBe(102)
    expect(computePtyReserve(256)).toBe(96)
    expect(computePtyReserve(1_000)).toBe(200)
    expect(computePtyReserve(128)).toBe(64)
    expect(computePtysToFree(420, 511)).toBe(11)
    expect(computePtysToFree(300, 511)).toBe(0)
    expect(computePtyHeadroom(450, 511)).toEqual({
      used: 450,
      max: 511,
      free: 61,
      reserve: 102,
      low: true,
    })

    // Live macOS read when running on darwin.
    if (process.platform === 'darwin') {
      const live = await readPtyUsage()
      expect(live).not.toBeNull()
      expect(live!.max).toBeGreaterThan(0)
      expect(live!.used).toBeGreaterThanOrEqual(0)
      expect(live!.headroom.reserve).toBe(computePtyReserve(live!.max))
    }

    // Fallback to DEFAULT_MACOS_PTMX_MAX (511) when sysctl returns null.
    const fallback = await readPtyUsage({
      platform: 'darwin',
      readMacOsMax: async () => null,
      readMacOsUsed: async () => 450,
    })
    expect(fallback).toEqual({
      used: 450,
      max: DEFAULT_MACOS_PTMX_MAX,
      headroom: computePtyHeadroom(450, DEFAULT_MACOS_PTMX_MAX),
    })
  }, 15_000)

  test('detects ENXIO/ENOSPC errors and formats localized en & zh-Hans actionable messages', () => {
    expect(
      isPtyExhaustedError(new Error('Device not configured (os error 6)')),
    ).toBe(true)
    expect(
      isPtyExhaustedError(
        new HcReplyError('spawn_failed', 'ENXIO: out of PTYs'),
      ),
    ).toBe(true)
    expect(
      isPtyExhaustedError(new Error('ENOSPC: no space left on device')),
    ).toBe(true)
    expect(isPtyExhaustedError(new Error('os error 28'))).toBe(true)
    expect(isPtyExhaustedError(new PtyExhaustedError('pty', null))).toBe(true)
    expect(isPtyExhaustedError(new Error('EACCES: permission denied'))).toBe(
      false,
    )

    const sample = {
      used: 511,
      max: 511,
      headroom: computePtyHeadroom(511, 511),
    }
    expect(formatLocalizedPtyExhaustedError(sample, 'en')).toContain(
      '511 of 511',
    )
    expect(formatLocalizedPtyExhaustedError(sample, 'zh-Hans')).toContain('511')
    expect(formatLocalizedPtyExhaustedError(null, 'en')).toContain('pseudo')
    expect(formatLocalizedPtyExhaustedError(null, 'zh-Hans')).toContain('终端')
  })

  test('selectReclaimableSleepingTabs enforces ALL protection invariants and caps at 32 per sweep', () => {
    const makeSleepingTab = (
      address: string,
      ws: string,
      extra: Partial<HerdrTerminal> = {},
    ) =>
      makeTerminal({
        address,
        cwd: ws,
        status: null,
        foreground: { pid: 100, name: 'zsh', argv: ['-zsh'], cwd: ws },
        ...extra,
      })

    // Space A has 3 sleeping tabs (a1 oldest, a2 middle, a3 newest):
    // must keep at least 1 tab in Space A -> max 2 reclaimed (a1, a2)!
    // Space B has 1 sleeping tab (b1): LAST remaining tab -> NEVER reclaimed!
    // Space C has viewed (c-view), draft (c-draft), queued (c-queue), working (c-work),
    // busy op (c-op), remote (box/r1), and one clean reclaimable (c-ok) + anchor (c-anchor).
    const terminals: HerdrTerminal[] = [
      makeSleepingTab('a1', '/ws/a'),
      makeSleepingTab('a2', '/ws/a'),
      makeSleepingTab('a3', '/ws/a'),
      makeSleepingTab('b1', '/ws/b'),
      makeSleepingTab('c-view', '/ws/c'),
      makeSleepingTab('c-draft', '/ws/c'),
      makeSleepingTab('c-queue', '/ws/c'),
      makeSleepingTab('c-work', '/ws/c', {
        status: { state: 'working', app: 'claude-code' },
      }),
      makeSleepingTab('c-op', '/ws/c'),
      makeSleepingTab('c-ok', '/ws/c'),
      makeSleepingTab('c-anchor', '/ws/c'),
      makeSleepingTab('box/r1', '/ws/c', { machine: 'box' }),
    ]
    const sleeping = terminals.map((t, idx) => ({
      address: t.address,
      sleptAtMs: 1_000 + idx * 100,
      lastActiveMs: 1_000 + idx * 100,
      asleep: t.address !== 'c-anchor',
    }))

    const snapshot = makeSnapshot(terminals, {
      queues: {
        'c-queue': {
          terminal: 'c-queue',
          paused: false,
          items: [
            { id: 'q1', text: 'wait', createdAt: 10, attachmentCount: 0 },
          ],
        },
      },
    })

    const picks = selectReclaimableSleepingTabs({
      snapshot,
      sleeping,
      need: 20,
      isViewed: (a) => a === 'c-view',
      hasDraftOrTyping: (a) => a === 'c-draft',
      isBusyOp: (a) => a === 'c-op',
    })

    // Only a1, a2 (leaving a3 in /ws/a), and c-ok are reclaimable!
    expect(picks).toEqual(['a1', 'a2', 'c-ok'])

    // Verify 32-per-sweep hard cap even when 50 tabs are reclaimable.
    const bulkTerms = Array.from({ length: 50 }, (_, i) =>
      makeTerminal({
        address: `bulk-${String(i).padStart(2, '0')}`,
        cwd: '/ws/bulk',
        status: null,
      }),
    )
    const bulkPicks = selectReclaimableSleepingTabs({
      snapshot: makeSnapshot(bulkTerms),
      sleeping: bulkTerms.map((t, i) => ({
        address: t.address,
        sleptAtMs: 100 + i,
        lastActiveMs: 100 + i,
        asleep: true,
      })),
      need: 50,
      isViewed: () => false,
      hasDraftOrTyping: () => false,
      isBusyOp: () => false,
    })
    expect(bulkPicks).toHaveLength(32)
  })

  test('runWithPtyReclamation reclaims and retries up to 5 times, then throws localized PtyExhaustedError', async () => {
    let attempts = 0
    let reclaimedCalls = 0
    const result = await runWithPtyReclamation(
      async () => {
        attempts += 1
        if (attempts <= 2) {
          throw new HcReplyError(
            'spawn_failed',
            'Device not configured (os error 6)',
          )
        }
        return 'spawned-ok'
      },
      {
        reclaimForLaunch: async () => {
          reclaimedCalls += 1
          return 2
        },
        readUsage: async () => ({
          used: 505,
          max: 511,
          headroom: computePtyHeadroom(505, 511),
        }),
      },
    )
    expect(result).toBe('spawned-ok')
    expect(attempts).toBe(3)
    expect(reclaimedCalls).toBe(2)

    // Bounded cap = 5 retries (6 total attempts), then throws PtyExhaustedError.
    let failAttempts = 0
    let failReclaims = 0
    let caught: unknown
    try {
      await runWithPtyReclamation(
        async () => {
          failAttempts += 1
          throw new Error('ENXIO: Device not configured')
        },
        {
          reclaimForLaunch: async () => {
            failReclaims += 1
            return 1
          },
          readUsage: async () => ({
            used: 511,
            max: 511,
            headroom: computePtyHeadroom(511, 511),
          }),
          locale: () => 'en',
        },
      )
    } catch (error) {
      caught = error
    }
    expect(failAttempts).toBe(6)
    expect(failReclaims).toBe(5)
    expect(caught).toBeInstanceOf(PtyExhaustedError)
    expect((caught as PtyExhaustedError).message).toContain('511 of 511')
  })
})

describe('Slice C3: Controlled Exponential-Backoff Transport Auto-Retry', () => {
  test('strict exclusion matrix NEVER retries rate-limit, auth/login, client 4xx, billing/credits, or context-length errors', () => {
    expect([...TRANSPORT_RETRY_DELAYS_MS]).toEqual([
      2_000, 5_000, 15_000, 30_000, 60_000,
    ])
    expect(MAX_TRANSPORT_RETRIES).toBe(5)

    // Strictly excluded cases — even when combined with transient keywords like "timed out" / "503"!
    const mustNeverRetry = [
      'API Error: 429 Too Many Requests',
      'Error: rate_limit_exceeded (503 timed out)',
      'Error: too many requests per minute',
      'Error: please run /login to re-authenticate',
      'API Error: 401 Unauthorized',
      'API Error: 403 Forbidden - invalid_api_key',
      'API Error: 400 Bad Request',
      'API Error: 402 Payment Required',
      'API Error: 404 model_not_found',
      'API Error: 413 Payload Too Large',
      'API Error: 422 Unprocessable Entity',
      'API Error: insufficient_quota - out of credits',
      'Error: prompt is too long (210000 tokens)',
      'Error: context_length_exceeded',
      'Error: maximum context length reached (timed out)',
    ]
    for (const msg of mustNeverRetry) {
      expect(classifyTransportError(msg).retryable).toBe(false)
      expect(
        classifyTransportError(msg, { fromStatusError: true }).retryable,
      ).toBe(false)
    }
    // Normal assistant prose mentioning a 503 error must NOT retry without error lead!
    expect(
      classifyTransportError(
        'Done! I fixed the 503 error handler in server.ts.',
      ).retryable,
    ).toBe(false)

    // Retryable transient network / 5xx / stream drops.
    const mustRetry = [
      'API Error: 503 Service Unavailable',
      'API Error: 502 Bad Gateway',
      'API Error: 500 Internal Server Error',
      'API Error: 504 Gateway Timeout',
      'API Error: 529 overloaded_error',
      'Stream disconnected: ECONNRESET',
      'Network error: socket hang up',
      'Connection dropped: unexpected end of stream',
      'Fetch failed: ETIMEDOUT',
    ]
    for (const msg of mustRetry) {
      expect(classifyTransportError(msg).retryable).toBe(true)
    }

    expect(
      extractLatestAssistantErrorCandidate([
        {
          id: 'u1',
          role: 'user',
          text: 'hi',
          timestamp: 1,
        } as Message,
        {
          id: 'a1',
          role: 'assistant',
          text: 'API Error: 503 Service Unavailable',
          timestamp: 2,
        } as Message,
      ]),
    ).toBe('API Error: 503 Service Unavailable')
  })

  test('retries on backoff schedule up to cap 5, cancels immediately (including mid-flight), and never overrides status exclusions', async () => {
    let snapshot = makeSnapshot([
      makeTerminal({
        address: 't1',
        turn: 1,
        status: { state: 'working', app: 'claude-code' },
      }),
    ])
    let assistantText: string | null = 'API Error: 503 Service Unavailable'
    const delivered: Array<{ address: string; prompt: string }> = []
    const published: Array<Record<string, HerdrTransportRetryState>> = []

    const retry = new HerdrTransportRetryService({
      getSnapshot: () => snapshot,
      setTransportRetries: (next) => published.push({ ...next }),
      readLatestAssistantText: async () => assistantText,
      deliverRetryPrompt: async (address, prompt) => {
        delivered.push({ address, prompt })
      },
      delaysMs: [10, 15, 20],
    })

    // Seed initial working state.
    retry.observeSnapshot(snapshot)

    // Fail 3 times across turns -> 3 retries delivered, 4th stop escalates to exhausted!
    for (let i = 1; i <= 3; i++) {
      snapshot = makeSnapshot([
        makeTerminal({
          address: 't1',
          turn: i,
          status: { state: 'idle', app: 'claude-code' },
        }),
      ])
      retry.observeSnapshot(snapshot)
      await Bun.sleep(40)
      expect(delivered.length).toBe(i)
      // Simulate agent resuming working for next attempt.
      snapshot = makeSnapshot([
        makeTerminal({
          address: 't1',
          turn: i + 1,
          status: { state: 'working', app: 'claude-code' },
        }),
      ])
      retry.observeSnapshot(snapshot)
    }

    // 4th transient failure hits cap -> exhausted: true, zero extra delivery.
    snapshot = makeSnapshot([
      makeTerminal({
        address: 't1',
        turn: 4,
        status: { state: 'idle', app: 'claude-code' },
      }),
    ])
    retry.observeSnapshot(snapshot)
    await Bun.sleep(40)
    expect(delivered.length).toBe(3)
    expect(retry.getStateSnapshot().t1).toMatchObject({
      attempt: 3,
      maxAttempts: 3,
      exhausted: true,
      nextRetryAtMs: null,
    })

    // User cancels -> clears cleanly.
    retry.cancel('t1')
    expect(retry.getStateSnapshot().t1).toBeUndefined()

    // Mid-flight cancel while readLatestAssistantText is still resolving MUST NOT schedule retry!
    let resolveSlowRead!: (v: string | null) => void
    const slowRetry = new HerdrTransportRetryService({
      getSnapshot: () => snapshot,
      setTransportRetries: () => {},
      readLatestAssistantText: () =>
        new Promise((resolve) => {
          resolveSlowRead = resolve
        }),
      deliverRetryPrompt: async (address, prompt) => {
        delivered.push({ address, prompt })
      },
      delaysMs: [5],
    })
    snapshot = makeSnapshot([
      makeTerminal({
        address: 't1',
        turn: 10,
        status: { state: 'working', app: 'claude-code' },
      }),
    ])
    slowRetry.observeSnapshot(snapshot)
    snapshot = makeSnapshot([
      makeTerminal({
        address: 't1',
        turn: 10,
        status: { state: 'idle', app: 'claude-code' },
      }),
    ])
    slowRetry.observeSnapshot(snapshot)
    slowRetry.cancel('t1')
    resolveSlowRead('API Error: 503 Service Unavailable')
    await Bun.sleep(25)
    expect(delivered.length).toBe(3)
    expect(slowRetry.getStateSnapshot().t1).toBeUndefined()

    // Status error with strict exclusion (429) MUST NOT fall back to old 503 transcript text!
    assistantText = 'API Error: 503 Service Unavailable'
    snapshot = makeSnapshot([
      makeTerminal({
        address: 't1',
        turn: 20,
        status: { state: 'working', app: 'claude-code' },
      }),
    ])
    retry.observeSnapshot(snapshot)
    snapshot = makeSnapshot([
      makeTerminal({
        address: 't1',
        turn: 20,
        status: { state: 'error', app: 'claude-code', msg: '429 rate_limit' },
      }),
    ])
    retry.observeSnapshot(snapshot)
    await Bun.sleep(30)
    expect(delivered.length).toBe(3)
    expect(retry.getStateSnapshot().t1).toBeUndefined()

    retry.dispose()
    slowRetry.dispose()
  })
})

describe('Slice C3: 10s chatMissGrace Disconnect Anti-Blanking', () => {
  test('evaluateChatMissGrace enforces 10s window, transient reason allowlist, and immediate explicit-close bypass', () => {
    expect(CHAT_MISS_GRACE_MS).toBe(10_000)
    expect(
      evaluateChatMissGrace({
        hasValidContent: true,
        explicitlyClosed: false,
        reason: 'terminal_not_found',
        missSinceMs: 1_000,
        nowMs: 6_000,
      }),
    ).toEqual({ keep: true, missSinceMs: 1_000, remainingMs: 5_000 })

    expect(
      evaluateChatMissGrace({
        hasValidContent: true,
        explicitlyClosed: false,
        reason: 'pane_not_found',
        missSinceMs: 1_000,
        nowMs: 11_000,
      }),
    ).toEqual({ keep: false, missSinceMs: 1_000, remainingMs: 0 })

    // Non-transient shell_terminal and explicit close MUST clear immediately.
    expect(
      evaluateChatMissGrace({
        hasValidContent: true,
        explicitlyClosed: false,
        reason: 'shell_terminal',
        missSinceMs: null,
        nowMs: 1_000,
      }).keep,
    ).toBe(false)
    expect(
      evaluateChatMissGrace({
        hasValidContent: true,
        explicitlyClosed: true,
        reason: 'terminal_not_found',
        missSinceMs: null,
        nowMs: 1_000,
      }).keep,
    ).toBe(false)
  })

  test('HerdrTranscriptService retains transcript during disconnect/miss grace, recovers on reconnect, expires after grace, and clears immediately on explicit close', async () => {
    const home = makeTempDir('vela-c3-grace-')
    const cwd = join(home, 'grace-repo')
    mkdirSync(cwd, { recursive: true })
    const sessionDir = join(home, '.claude', 'projects', encodeClaudeCwd(cwd))
    mkdirSync(sessionDir, { recursive: true })
    const jsonlContent = `${[
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-12-25T00:00:00.000Z',
        message: { role: 'user', content: 'Keep me visible' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-12-25T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Visible across reconnect' }],
        },
      }),
    ].join('\n')}\n`
    writeFileSync(join(sessionDir, `${UUID_1}.jsonl`), jsonlContent, 'utf8')

    const terminal = makeTerminal({
      address: 't-grace',
      cwd,
      labels: { 'vela.session': `claude:id:${UUID_1}` },
      foreground: { pid: 200, name: 'claude', argv: ['claude'], cwd },
    })
    let snap = makeSnapshot([terminal])
    let failFileRead = false
    const listeners = new Set<(s: HerdrSnapshot) => void>()
    const emitSnap = (next: HerdrSnapshot) => {
      snap = next
      for (const fn of listeners) fn(next)
    }

    const service = new HerdrTranscriptService({
      client: {
        getSnapshot: () => snap,
        subscribe: (fn) => {
          listeners.add(fn)
          return () => void listeners.delete(fn)
        },
        fileRead: async ({ offset = 1, limit = 200 }) => {
          if (failFileRead) throw new Error('pane_not_found: read_failed')
          const rows = jsonlContent.trimEnd().split('\n')
          const end = Math.min(rows.length, offset + limit - 1)
          return {
            text: `${rows.slice(offset - 1, end).join('\n')}\n`,
            first: offset,
            last: end,
            lines: rows.length,
          }
        },
        machineExec: async () => {
          throw new Error('local only')
        },
      },
      homeDir: home,
      missGraceMs: 80,
    })

    const updates: Array<HerdrTranscriptState<Message>> = []
    service.onUpdate((s) => updates.push(s))

    const loaded = await service.getTranscript('t-grace', true)
    expect(loaded.error).toBeUndefined()
    expect(loaded.binding.kind).toBe('file')
    expect(loaded.messages.map((m) => m.text)).toEqual([
      'Keep me visible',
      'Visible across reconnect',
    ])

    // Transient read_failed / pane_not_found during refresh MUST NOT blank chat!
    failFileRead = true
    emitSnap(makeSnapshot([{ ...terminal, turn: 2 }]))
    await Bun.sleep(25)
    expect(
      updates.some((u) => Boolean(u.error) || u.messages.length === 0),
    ).toBe(false)
    failFileRead = false
    emitSnap(makeSnapshot([{ ...terminal, turn: 3 }]))
    await Bun.sleep(20)
    expect(service.hasPendingMissGrace('t-grace')).toBe(false)

    // Transient herdr-core disconnect (terminals = []) MUST NOT blank chat!
    emitSnap(
      makeSnapshot([], { connection: 'disconnected', error: 'socket closed' }),
    )
    await Bun.sleep(25)
    expect(service.hasPendingMissGrace('t-grace')).toBe(true)
    expect(updates.some((u) => u.binding.kind === 'unbound')).toBe(false)
    const duringGrace = await service.getTranscript('t-grace', true)
    expect(duringGrace.messages.map((m) => m.text)).toEqual([
      'Keep me visible',
      'Visible across reconnect',
    ])

    // Reconnect before grace expires — even with transient `foreground: null` right after hc restart — MUST NOT blank chat!
    emitSnap(makeSnapshot([{ ...terminal, engine: 'zsh', foreground: null }]))
    await Bun.sleep(20)
    expect(updates.some((u) => u.binding.kind === 'unbound')).toBe(false)

    // Once foreground probe settles back to claude, pending miss grace clears cleanly!
    emitSnap(makeSnapshot([terminal]))
    await Bun.sleep(20)
    expect(service.hasPendingMissGrace('t-grace')).toBe(false)
    expect(updates.some((u) => u.binding.kind === 'unbound')).toBe(false)

    // Persistent miss beyond graceMs expires and emits terminal_not_found.
    emitSnap(makeSnapshot([], { connection: 'disconnected' }))
    await Bun.sleep(130)
    expect(updates.at(-1)?.binding).toEqual({
      kind: 'unbound',
      engine: 'unknown',
      reason: 'disconnected',
    })

    // Re-watch, then explicit close bypasses grace IMMEDIATELY!
    emitSnap(makeSnapshot([terminal]))
    const rewatched = await service.getTranscript('t-grace', true)
    expect(rewatched.messages).toHaveLength(2)
    updates.length = 0
    service.markTerminalClosed('t-grace')
    expect(service.hasPendingMissGrace('t-grace')).toBe(false)
    expect(updates.at(-1)?.binding).toEqual({
      kind: 'unbound',
      engine: 'unknown',
      reason: 'terminal_not_found',
    })

    service.dispose()
  })

  test('HerdrRuntime cleans up sleep/retry on removed & archiveTerminal, enforces GUI Composer draft protection, and redirects viewed relaunch-tab wakes', async () => {
    const dir = makeTempDir('vela-c3-rt-')
    const socketPath = join(dir, 'hc.sock')
    const sentCalls: Array<{ terminal: string; text: string }> = []
    const putCalls: Array<{ terminal: string; name: string }> = []
    const navigated: string[] = []

    const core = new FakeHerdrCore({
      socketPath,
      onRpc: (call) => {
        if (call.method === 'terminal.keys') {
          const addr = String(call.params.terminal ?? '')
          const existing = core.terminals.get(addr)
          if (existing) {
            existing.state = 'finished'
            existing.status = null
          }
          return { sent: true }
        }
        if (call.method === 'terminal.put') {
          const addr = String(call.params.terminal ?? '')
          const name = String(call.params.name ?? '')
          putCalls.push({ terminal: addr, name })
          return { path: `/tmp/${name}`, bytes: 4 }
        }
        if (call.method === 'terminal.send') {
          const addr = String(call.params.terminal ?? '')
          const text = String(call.params.text ?? '')
          sentCalls.push({ terminal: addr, text })
          return { sent: true }
        }
        return undefined
      },
    })
    activeCores.push(core)

    const mkLive = (addr: string, cwd: string) =>
      makeTerminalRecord(addr, {
        cwd,
        pid: 300,
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        status: { state: 'idle', app: 'claude-code' },
        status_ms: 1_000,
        created_ms: 1_000,
        foreground: {
          pid: 300,
          name: 'claude',
          argv: ['claude', '--model', 'opus'],
          cwd,
        },
      })

    core.terminals.set('t-draft', mkLive('t-draft', '/ws/draft'))
    core.terminals.set('t-peer', mkLive('t-peer', '/ws/draft'))
    core.terminals.set('t-archive', mkLive('t-archive', '/ws/arch'))
    core.terminals.set('t-remove', mkLive('t-remove', '/ws/rem'))
    core.terminals.set('t-relaunch', mkLive('t-relaunch', '/ws/rel'))
    await core.listen()

    const runtime = createHerdrRuntime(
      { socketPath, home: dir, snapshotCoalesceMs: 5 },
      {
        userDataDir: dir,
        notifications: {
          present: () => undefined,
          onNavigateTerminal: (addr) => navigated.push(addr),
          isWindowFocused: () => true,
        },
        sleepOptions: {
          sweepIntervalMs: 0,
          psRunner: async () => '  300 1 01:00:00 claude --model opus\n',
          pollMs: 1,
          quitGraceMs: 10,
        },
        retryOptions: {
          delaysMs: [60_000],
        },
      },
    )
    activeRuntimes.push(runtime)

    await waitFor(
      () =>
        runtime.client.getSnapshot().connection === 'connected' &&
        runtime.client.getSnapshot().terminals.length === 5,
      3_000,
      'runtime connected with 5 terminals',
    )

    const sender = {
      id: 7,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    // 1. GUI Composer draft protects `t-draft` from both auto-sleep and PTY reclamation.
    await runtime.handleRequest(sender, {
      method: 'setDraftTerminals',
      terminals: ['t-draft'],
    })
    const pickWithDraft = runtime.sleepService
      .pickSleepableTerminals(runtime.client.getSnapshot(), 60 * 60_000, 60_000)
      .map((t) => t.address)
    expect(pickWithDraft).not.toContain('t-draft')
    expect(pickWithDraft).toContain('t-peer')

    // Put `t-draft` to sleep manually, then verify PTY reclamation STILL refuses it while draft is present.
    expect(
      (await runtime.sleepService.sleepTerminal('t-draft', { manual: true }))
        .slept,
    ).toBe(true)
    expect(await runtime.sleepService.reclaimIdleSleepingPtys(1, 'test')).toBe(
      0,
    )
    expect(runtime.sleepService.isSleeping('t-draft')).toBe(true)

    // Disconnecting the client clears its draft protection -> PTY reclamation can now reclaim `t-draft`.
    runtime.disconnectClient(sender.id)
    expect(await runtime.sleepService.reclaimIdleSleepingPtys(1, 'test')).toBe(
      1,
    )
    expect(runtime.sleepService.isSleeping('t-draft')).toBe(false)

    // 2. Authoritative `removed` event clears both sleepService and transportRetryService.
    const armTransportRetry = async (addr: string) => {
      const rec = core.terminals.get(addr)!
      rec.status = { state: 'working', app: 'claude-code' }
      core.latestConnection().sendEvent({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          seq: ++core.seq,
          type: 'status',
          terminal: addr,
          data: { status: rec.status },
        },
      })
      await waitFor(
        () =>
          runtime.client.getSnapshot().terminals.find((t) => t.address === addr)
            ?.status?.state === 'working',
        2_000,
        `${addr} entered working`,
      )
      rec.status = {
        state: 'error',
        app: 'claude-code',
        msg: 'API Error: 503 Service Unavailable',
      }
      core.latestConnection().sendEvent({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          seq: ++core.seq,
          type: 'status',
          terminal: addr,
          data: { status: rec.status },
        },
      })
      await waitFor(
        () => Boolean(runtime.transportRetryService.getStateSnapshot()[addr]),
        2_000,
        `${addr} armed transport retry`,
      )
    }

    await armTransportRetry('t-remove')
    const removeRec = core.terminals.get('t-remove')!
    removeRec.status = { state: 'idle', app: 'claude-code' }
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't-remove',
        data: { status: removeRec.status },
      },
    })
    await waitFor(
      () =>
        runtime.client
          .getSnapshot()
          .terminals.find((t) => t.address === 't-remove')?.status?.state ===
        'idle',
      2_000,
      't-remove idle',
    )
    expect(
      (await runtime.sleepService.sleepTerminal('t-remove', { manual: true }))
        .slept,
    ).toBe(true)
    expect(runtime.sleepService.isSleeping('t-remove')).toBe(true)
    expect(
      runtime.transportRetryService.getStateSnapshot()['t-remove'],
    ).toBeDefined()
    core.terminals.delete('t-remove')
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: { seq: ++core.seq, type: 'removed', terminal: 't-remove' },
    })
    await waitFor(
      () =>
        !runtime.sleepService.isSleeping('t-remove') &&
        !runtime.transportRetryService.getStateSnapshot()['t-remove'],
      2_000,
      'sleep and retry state cleared on authoritative removed',
    )

    // 3. `archiveTerminal` clears sleepService and transportRetryService cleanly.
    await armTransportRetry('t-archive')
    const archRec = core.terminals.get('t-archive')!
    archRec.status = { state: 'idle', app: 'claude-code' }
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't-archive',
        data: { status: archRec.status },
      },
    })
    await waitFor(
      () =>
        runtime.client
          .getSnapshot()
          .terminals.find((t) => t.address === 't-archive')?.status?.state ===
        'idle',
      2_000,
      't-archive idle',
    )
    expect(
      (await runtime.sleepService.sleepTerminal('t-archive', { manual: true }))
        .slept,
    ).toBe(true)
    expect(runtime.sleepService.isSleeping('t-archive')).toBe(true)
    expect(
      runtime.transportRetryService.getStateSnapshot()['t-archive'],
    ).toBeDefined()
    await runtime.handleRequest(sender, {
      method: 'archiveTerminal',
      terminal: 't-archive',
    })
    expect(runtime.sleepService.isSleeping('t-archive')).toBe(false)
    expect(
      runtime.transportRetryService.getStateSnapshot()['t-archive'],
    ).toBeUndefined()

    // 4. Viewed `relaunch-tab` wake: `put('t-relaunch')` -> `send('t-relaunch')` both deliver to the new tab
    // AND navigate the active viewer via `onNavigateTerminal`.
    await runtime.handleRequest(sender, {
      method: 'setActiveTerminal',
      terminal: 't-relaunch',
    })
    expect(
      (await runtime.sleepService.sleepTerminal('t-relaunch', { manual: true }))
        .slept,
    ).toBe(true)
    await runtime.handleRequest(sender, {
      method: 'put',
      terminal: 't-relaunch',
      name: 'note.txt',
      dataBase64: Buffer.from('test').toString('base64'),
    })
    await runtime.handleRequest(sender, {
      method: 'send',
      terminal: 't-relaunch',
      text: 'follow up after put',
    })
    expect(putCalls).toHaveLength(1)
    expect(sentCalls).toHaveLength(1)
    expect(putCalls[0]!.terminal).not.toBe('t-relaunch')
    expect(sentCalls[0]!.terminal).toBe(putCalls[0]!.terminal)
    expect(navigated).toEqual([putCalls[0]!.terminal])
  })
})
