import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeWebhookNotifier } from '../src/bridge/notify-webhook.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import { HerdrNotificationController } from '../src/main/herdr/notifications.ts'
import { prepareScreen } from '../src/main/herdr/screen-state/prepared.ts'
import {
  parseRateLimitText,
  parseScreenRateLimitPrepared,
} from '../src/main/herdr/snooze-parse.ts'
import {
  type HerdrSnoozeClient,
  HerdrSnoozeService,
  SNOOZE_BOUNCE_GUARD_MS,
  SNOOZE_RESET_MARGIN_MS,
  SNOOZE_UNKNOWN_BACKOFF_MS,
} from '../src/main/herdr/snooze-service.ts'
import { detectHerdrUsageLimit } from '../src/renderer/herdr/herdr-usage-limit.tsx'
import type {
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'vela-snooze-test-'): string {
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
    argv: ['claude'],
    cwd: '/repo/vela',
    created_ms: 1_000,
    pid: 100,
    rows: 36,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/repo/vela',
    },
    identity: `id-${address}`,
    ...overrides,
  })
}

function makeFakeClient(initialTerminals: HerdrTerminal[]) {
  let snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/fake.sock',
    version: '0.1.24',
    coreName: 'fake',
    features: ['automatic_input'],
    terminals: initialTerminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
  const screens = new Map<string, string>()
  const sentPrompts: Array<{ address: string; text: string }> = []
  const sentKeys: Array<{ address: string; keys: string[] }> = []

  const client: HerdrSnoozeClient = {
    getSnapshot: () => snapshot,
    get: async (addr) => {
      const t = snapshot.terminals.find((item) => item.address === addr)
      if (!t) throw new Error(`not found: ${addr}`)
      return t
    },
    send: async (address, text) => {
      sentPrompts.push({ address, text })
      return { turn: 2, started: true, status: 'working' }
    },
    keys: async (address, keys) => {
      sentKeys.push({ address, keys })
      // Simulate Esc dismissing the Claude limit menu.
      if (keys.includes('Escape')) screens.set(address, '❯ ')
      return { turn: 2, status: 'idle' }
    },
    readScreen: async (address) => ({
      text: screens.get(address) ?? '',
      complete: true,
      how: 'screen',
      why: null,
    }),
    setSnoozed: (next: Readonly<Record<string, HerdrSnoozeState>>) => {
      snapshot = {
        ...snapshot,
        snoozed: Object.keys(next).length > 0 ? { ...next } : undefined,
      }
    },
  }

  return {
    client,
    screens,
    sentPrompts,
    sentKeys,
    getSnapshot: () => snapshot,
    setTerminals: (terminals: HerdrTerminal[]) => {
      snapshot = { ...snapshot, terminals }
    },
  }
}

describe('snooze-parse multi-engine rate-limit & timezone parser', () => {
  test('parses Claude IANA timezone clock reset (Asia/Shanghai)', () => {
    // 2026-12-28 07:00:00 UTC == 15:00:00 Asia/Shanghai
    const nowMs = Date.UTC(2026, 11, 28, 7, 0, 0)
    const parsed = parseRateLimitText(
      "You've hit your 5-hour limit · resets 5pm (Asia/Shanghai)",
      nowMs,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.resetAtMs).toBe(Date.UTC(2026, 11, 28, 9, 0, 0))
    expect(parsed!.windowKind).toBe('five_hour')
    expect(parsed!.billingQuotaWithoutReset).toBe(false)
  })

  test('rolls Claude IANA timezone clock forward to next day when time already passed', () => {
    // 2026-12-28 10:00:00 UTC == 18:00:00 Asia/Shanghai -> 5pm is tomorrow 09:00 UTC
    const nowMs = Date.UTC(2026, 11, 28, 10, 0, 0)
    const parsed = parseRateLimitText(
      "You've hit your limit · resets 5pm (Asia/Shanghai)",
      nowMs,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.resetAtMs).toBe(Date.UTC(2026, 11, 29, 9, 0, 0))
  })

  test('parses Claude weekly limit with Month Day + timezone', () => {
    const nowMs = Date.UTC(2026, 11, 28, 8, 0, 0)
    const parsed = parseRateLimitText(
      'Weekly limit reached · resets Jan 5, 3:30pm (UTC)',
      nowMs,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.windowKind).toBe('weekly')
    expect(parsed!.resetAtMs).toBe(Date.UTC(2027, 0, 5, 15, 30, 0))
  })

  test('parses relative resets in duration across Codex / Agy / Pi / Vela', () => {
    const nowMs = Date.UTC(2026, 11, 28, 8, 0, 0)
    const agy = parseRateLimitText(
      'Quota exceeded for this model. Try again in 2h 15m.',
      nowMs,
    )
    expect(agy).not.toBeNull()
    expect(agy!.resetAtMs).toBe(nowMs + (2 * 60 + 15) * 60_000)

    const retryAfter = parseRateLimitText(
      'HTTP 429 Too Many Requests (Retry-After: 180)',
      nowMs,
    )
    expect(retryAfter).not.toBeNull()
    expect(retryAfter!.resetAtMs).toBe(nowMs + 180_000)

    const jsonResets = parseRateLimitText(
      '{"error":"rate_limit_exceeded","resets_in_seconds":600}',
      nowMs,
      true,
    )
    expect(jsonResets).not.toBeNull()
    expect(jsonResets!.resetAtMs).toBe(nowMs + 600_000)
  })

  test('marks billing/credits exhaustion without reset as billingQuotaWithoutReset', () => {
    const nowMs = Date.UTC(2026, 11, 28, 8, 0, 0)
    const parsed = parseRateLimitText(
      'Your credit balance is too low to access the Anthropic API.',
      nowMs,
      true,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.billingQuotaWithoutReset).toBe(true)
    expect(parsed!.resetAtMs).toBeNull()
  })

  test('rejects normal code/prose mentioning HTTP 429 or rate limiting', () => {
    const nowMs = Date.UTC(2026, 11, 28, 8, 0, 0)
    const codeReply =
      'Here is how to handle HTTP 429 rate limit responses:\n```ts\nif (res.status === 429) retry()\n```'
    expect(parseRateLimitText(codeReply, nowMs)).toBeNull()
    const longProse = `${'This paragraph explains retry middleware. '.repeat(25)} HTTP 429 rate limit handling.`
    expect(parseRateLimitText(longProse, nowMs)).toBeNull()
  })

  test('parses Claude live PTY limit menu screen', () => {
    const nowMs = Date.UTC(2026, 11, 28, 7, 0, 0)
    const screen = [
      'What do you want to do?',
      "You've hit your limit · resets 5pm (Asia/Shanghai)",
      '❯ 1. Stop and wait for limit to reset',
      '  2. Switch to extra usage',
    ].join('\n')
    expect(
      parseScreenRateLimitPrepared(prepareScreen(screen), nowMs)?.resetAtMs,
    ).toBe(Date.UTC(2026, 11, 28, 9, 0, 0))
  })

  test('parses Agy Gemini Individual/Ultra quota notices and compact Go durations without spaces', () => {
    const nowMs = Date.UTC(2026, 11, 29, 3, 30, 44)

    const individual = parseRateLimitText(
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h54m5s.',
      nowMs,
      true,
    )
    expect(individual).not.toBeNull()
    expect(individual!.resetAtMs).toBe(nowMs + (1 * 3600 + 54 * 60 + 5) * 1000)
    expect(individual!.billingQuotaWithoutReset).toBe(false)

    const modelQuota = parseRateLimitText(
      'Model quota reached. Resets in 2h30m.',
      nowMs,
      false,
    )
    expect(modelQuota).not.toBeNull()
    expect(modelQuota!.resetAtMs).toBe(nowMs + (2 * 3600 + 30 * 60) * 1000)

    const thirdParty = parseRateLimitText(
      '5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h49m30s.',
      nowMs,
      true,
    )
    expect(thirdParty).not.toBeNull()
    expect(thirdParty!.windowKind).toBe('five_hour')
    expect(thirdParty!.resetAtMs).toBe(nowMs + (4 * 3600 + 49 * 60 + 30) * 1000)

    const fullCompact = parseRateLimitText(
      'Individual quota reached. Resets in 1d2h3m4s.',
      nowMs,
      true,
    )
    expect(fullCompact?.resetAtMs).toBe(
      nowMs + (86_400 + 2 * 3600 + 3 * 60 + 4) * 1000,
    )

    const agyScreen = [
      "⚠ You've reached your Google AI Ultra quota limit. Resets 4:12 PM.",
      'You are subscribed to the best Google AI plan.',
      'Add AI credits:',
      'https://antigravity.google/g1-credits',
      'Error ID: 177ff265-0f6f-411f-b961-7be67b28c1ce-224',
    ].join('\n')
    const screenParsed = parseScreenRateLimitPrepared(
      prepareScreen(agyScreen),
      nowMs,
    )
    expect(screenParsed?.resetAtMs ?? null).not.toBeNull()
    expect(screenParsed?.billingQuotaWithoutReset).toBe(false)

    // Ensure "ms" is not misparsed as minutes, and unrelated "retry limit" prose does not match.
    const msOnly = parseRateLimitText(
      'Individual quota reached. Resets in 5 ms.',
      nowMs,
      true,
    )
    expect(msOnly?.resetAtMs).toBeNull()
    expect(
      parseRateLimitText("You've reached your retry limit.", nowMs, false),
    ).toBeNull()

    // Renderer fallback usage-limit banner detects the same Agy Gemini quota notices.
    expect(
      detectHerdrUsageLimit(
        {
          state: 'live',
          turn: 43,
          status: {
            state: 'error',
            app: 'antigravity',
            msg: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h54m5s.',
          },
        },
        null,
      ),
    ).not.toBeNull()
    expect(
      detectHerdrUsageLimit(
        {
          state: 'live',
          turn: 12,
          status: {
            state: 'error',
            app: 'antigravity',
            msg: "You've reached your Google AI Ultra quota limit. Resets 1:24 PM.",
          },
        },
        null,
      ),
    ).not.toBeNull()
  })
})

describe('HerdrSnoozeService scheduling, bounce guard, persistence & wake', () => {
  test('schedules known reset time at resetAt + 30s and persists atomically', () => {
    const dir = makeTempDir()
    let nowMs = Date.UTC(2026, 11, 28, 7, 0, 0)
    const fake = makeFakeClient([makeTerminal('t-claude')])
    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
    })

    const limit = parseRateLimitText(
      "You've hit your limit · resets 5pm (Asia/Shanghai)",
      nowMs,
    )!
    const state = svc.observeRateLimit('t-claude', limit)
    expect(state).not.toBeNull()
    expect(state!.resumeAtMs).toBe(
      Date.UTC(2026, 11, 28, 9, 0, 0) + SNOOZE_RESET_MARGIN_MS,
    )
    expect(svc.isSnoozed('t-claude')).toBe(true)

    const storeFile = join(dir, 'herdr-snoozed.json')
    expect(existsSync(storeFile)).toBe(true)
    expect(readdirSync(dir).filter((f) => f.includes('.tmp.'))).toEqual([])
    const persisted = JSON.parse(readFileSync(storeFile, 'utf8')) as {
      items: HerdrSnoozeState[]
    }
    expect(persisted.items).toHaveLength(1)
    expect(persisted.items[0]!.terminal).toBe('t-claude')

    // Reload into a fresh service instance (simulating app restart).
    svc.dispose()
    nowMs += 10_000
    const reloaded = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
    })
    expect(reloaded.isSnoozed('t-claude')).toBe(true)
    expect(reloaded.getSnapshot()['t-claude']?.resumeAtMs).toBe(
      Date.UTC(2026, 11, 28, 9, 0, 0) + SNOOZE_RESET_MARGIN_MS,
    )
    reloaded.dispose()
  })

  test('enforces tiered [5m, 15m, 30m] max-3 backoff, 60s bounce guard, and incident dedup', async () => {
    const dir = makeTempDir()
    let nowMs = 10_000_000
    const fake = makeFakeClient([makeTerminal('t-codex', { engine: 'codex' })])
    const delivered: Array<{ addr: string; text: string }> = []
    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
      deliverPrompt: async (addr, text) => {
        delivered.push({ addr, text })
      },
    })

    // Billing quota without reset must never auto-snooze.
    const billing = parseRateLimitText(
      'Credit balance is too low.',
      nowMs,
      true,
    )!
    expect(svc.observeRateLimit('t-codex', billing)).toBeNull()

    // Attempt 1 (unknown reset -> 5m)
    const inc1 = parseRateLimitText(
      'Rate limit reached. Try again later.',
      nowMs,
      true,
    )!
    const s1 = svc.observeRateLimit('t-codex', inc1)
    expect(s1?.resumeAtMs).toBe(nowMs + SNOOZE_UNKNOWN_BACKOFF_MS[0])
    expect(s1?.attempt).toBe(1)
    expect(s1?.maxAttempts).toBe(3)

    // Fire attempt 1
    nowMs += SNOOZE_UNKNOWN_BACKOFF_MS[0] + 100
    svc.checkDue()
    await new Promise((r) => setTimeout(r, 15))
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.text).toBe('continue')
    expect(svc.isSnoozed('t-codex')).toBe(false)

    // Same incident key is deduplicated and not re-armed.
    expect(svc.observeRateLimit('t-codex', inc1)).toBeNull()

    // Simulate 60s bounce guard: terminal briefly goes `working`, then hits another limit 20s after wake.
    expect(SNOOZE_BOUNCE_GUARD_MS).toBe(60_000)
    nowMs += 10_000
    svc.cancelBecauseWorking('t-codex')
    nowMs += 10_000
    const inc2 = parseRateLimitText(
      'Usage limit exceeded — resets in 1m',
      nowMs,
      true,
    )!
    // Even though inc2 gives a 1m reset, 60s bounce guard forces escalated backoff (15m, attempt 2/3)!
    const s2 = svc.observeRateLimit('t-codex', inc2)
    expect(s2?.resumeAtMs).toBe(nowMs + SNOOZE_UNKNOWN_BACKOFF_MS[1])
    expect(s2?.attempt).toBe(2)

    // Fire attempt 2
    nowMs += SNOOZE_UNKNOWN_BACKOFF_MS[1] + 100
    svc.checkDue()
    await new Promise((r) => setTimeout(r, 15))
    expect(delivered).toHaveLength(2)

    // Attempt 3 -> 30m
    nowMs += 10_000
    const inc3 = parseRateLimitText(
      'HTTP 429 too many requests (3)',
      nowMs,
      true,
    )!
    const s3 = svc.observeRateLimit('t-codex', inc3)
    expect(s3?.resumeAtMs).toBe(nowMs + SNOOZE_UNKNOWN_BACKOFF_MS[2])
    expect(s3?.attempt).toBe(3)

    // Fire attempt 3
    nowMs += SNOOZE_UNKNOWN_BACKOFF_MS[2] + 100
    svc.checkDue()
    await new Promise((r) => setTimeout(r, 15))
    expect(delivered).toHaveLength(3)

    // Attempt 4 exceeds max 3 attempts -> returns null to surface manual attention.
    nowMs += 10_000
    const inc4 = parseRateLimitText(
      'HTTP 429 too many requests (4)',
      nowMs,
      true,
    )!
    expect(svc.observeRateLimit('t-codex', inc4)).toBeNull()
    svc.dispose()
  })

  test('wake dismisses Claude limit menu via Esc, wakes sleeping terminal, and sends continue', async () => {
    const dir = makeTempDir()
    const nowMs = Date.UTC(2026, 11, 28, 7, 0, 0)
    const fake = makeFakeClient([makeTerminal('t-claude')])
    fake.screens.set(
      't-claude',
      [
        'What do you want to do?',
        '❯ 1. Stop and wait for limit to reset',
        '  2. Switch to extra usage',
      ].join('\n'),
    )
    const woke: string[] = []
    const delivered: Array<{ addr: string; text: string }> = []
    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
      sleep: async () => {},
      ensureAwakeForSend: async (addr) => {
        woke.push(addr)
        return addr
      },
      deliverPrompt: async (addr, text) => {
        delivered.push({ addr, text })
      },
    })

    const limit = parseRateLimitText(
      "You've hit your limit · resets 5pm (Asia/Shanghai)",
      nowMs,
    )!
    svc.observeRateLimit('t-claude', limit)

    const resumed = await svc.resumeSnoozedNow('t-claude')
    expect(resumed).toBe(true)
    expect(woke).toEqual(['t-claude'])
    expect(fake.sentKeys).toEqual([{ address: 't-claude', keys: ['Escape'] }])
    expect(delivered).toEqual([{ addr: 't-claude', text: 'continue' }])
    expect(svc.isSnoozed('t-claude')).toBe(false)
    svc.dispose()
  })

  test('IPC dispatch routes snoozeTerminal / resumeSnoozedNow / cancelSnooze and manual send cancels snooze', async () => {
    const dir = makeTempDir()
    const nowMs = Date.UTC(2026, 11, 28, 7, 0, 0)
    const fake = makeFakeClient([makeTerminal('t-1')])
    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
      deliverPrompt: async () => {},
    })

    const fakeDispatchClient = {
      ...fake.client,
      run: async () => makeTerminal('t-1'),
      kill: async () => makeTerminal('t-1'),
      rm: async () => {},
      label: async () => makeTerminal('t-1'),
      rename: async () => makeTerminal('t-1'),
      markSeen: async () => {},
      markUnread: async () => {},
      setPinned: async () => {},
      put: async () => ({ path: '/tmp/a', bytes: 1 }),
      interrupt: async () => ({ outcome: 'sent' as const, key: 'ctrl+c' }),
      machineConnect: async () => {
        throw new Error('unused')
      },
      machineAdd: async () => {
        throw new Error('unused')
      },
      machineRename: async () => {
        throw new Error('unused')
      },
      machineRm: async () => {},
      reconnect: async () => fake.getSnapshot(),
    } as unknown as Parameters<typeof dispatchHerdrRequest>[0]
    const seenTracker = new SeenTracker<HerdrTerminal>()
    const registry = new HerdrAttachRegistry()
    const sender = { id: 1, send: () => {}, isDestroyed: () => false }

    const created = (await dispatchHerdrRequest(
      fakeDispatchClient,
      seenTracker,
      registry,
      sender,
      {
        method: 'snoozeTerminal',
        input: {
          terminal: 't-1',
          untilMs: nowMs + 600_000,
          prompt: 'resume work',
        },
      },
      undefined,
      { snoozeService: svc },
    )) as HerdrSnoozeState
    expect(created.terminal).toBe('t-1')
    expect(created.reason).toBe('manual')
    expect(svc.isSnoozed('t-1')).toBe(true)

    const cancelled = await dispatchHerdrRequest(
      fakeDispatchClient,
      seenTracker,
      registry,
      sender,
      {
        method: 'cancelSnooze',
        terminal: 't-1',
      },
      undefined,
      { snoozeService: svc },
    )
    expect(cancelled).toBe(true)
    expect(svc.isSnoozed('t-1')).toBe(false)

    // Re-snooze and verify manual send clears it.
    svc.snoozeTerminal({ terminal: 't-1', untilMs: nowMs + 600_000 })
    expect(svc.isSnoozed('t-1')).toBe(true)
    svc.cancelOnManualInput('t-1')
    expect(svc.isSnoozed('t-1')).toBe(false)
    svc.dispose()
  })

  test('suppresses Desktop HUD and Mobile Bridge push alerts while terminal is snoozed', async () => {
    const dir = makeTempDir()
    const nowMs = Date.UTC(2026, 11, 28, 7, 0, 0)
    const termWorking = makeTerminal('t-limit', {
      status: { state: 'working', app: 'claude-code' },
    })
    const termError = makeTerminal('t-limit', {
      status: {
        state: 'error',
        app: 'claude-code',
        msg: "You've hit your limit · resets 5pm (Asia/Shanghai)",
      },
    })
    const fake = makeFakeClient([termWorking])
    const shownHud: string[] = []
    const dismissedHud: string[] = []
    let snoozeSvc!: HerdrSnoozeService

    const notifications = new HerdrNotificationController({
      present: (payload) => {
        shownHud.push(`${payload.address}:${payload.state}`)
        return () => {
          dismissedHud.push(payload.address)
        }
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      isTerminalSnoozed: (addr) => snoozeSvc.isSnoozed(addr),
      awaitSnoozeCheck: (addr) => snoozeSvc.awaitPendingEvaluation(addr),
    })
    snoozeSvc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
      onSnoozed: (addr) => {
        dismissedHud.push(addr)
        notifications.dismissTerminal(addr)
      },
    })

    // Working -> error with rate-limit message
    snoozeSvc.observeSnapshot(fake.getSnapshot())
    notifications.observeSnapshot(fake.getSnapshot())
    fake.setTerminals([termError])
    snoozeSvc.observeSnapshot(fake.getSnapshot())
    notifications.observeSnapshot(fake.getSnapshot())

    await new Promise((r) => setTimeout(r, 30))
    expect(snoozeSvc.isSnoozed('t-limit')).toBe(true)
    expect(dismissedHud).toContain('t-limit')
    expect(shownHud).toEqual([])

    // Mobile Bridge webhook push also suppresses snoozed error/blocked transitions.
    const fetchedUrls: string[] = []
    const webhook = new BridgeWebhookNotifier({
      serverName: () => 'Test Mac',
      getNotificationSettings: () => ({
        notifyOnTurnComplete: true,
        bark: {
          enabled: true,
          url: 'https://api.day.app/testkey',
          group: null,
        },
        lark: { enabled: false, url: null, hasSecret: false },
      }),
      getHerdrSettings: () => ({
        suppressWhenHerdrFrontmost: false,
        bypassPermissionsByDefault: false,
        injectHostContext: false,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      }),
      isHerdrFrontmost: async () => false,
      isTerminalSnoozed: (addr) => snoozeSvc.isSnoozed(addr),
      awaitSnoozeCheck: (addr) => snoozeSvc.awaitPendingEvaluation(addr),
      fetchFn: (async (url: string | URL) => {
        fetchedUrls.push(String(url))
        return new Response('ok', { status: 200 })
      }) as typeof fetch,
    })

    webhook.observeSnapshot({
      ...fake.getSnapshot(),
      terminals: [termWorking],
      snoozed: undefined,
    })
    webhook.observeSnapshot(fake.getSnapshot())
    await new Promise((r) => setTimeout(r, 30))
    expect(fetchedUrls).toEqual([])
    webhook.dispose()

    snoozeSvc.dispose()
    notifications.dispose()
  })

  test('escalates identical unknown-reset HTTP 429 across attempts 1->2->3->stop and known-reset 60s bounce', async () => {
    const dir = makeTempDir()
    let nowMs = 20_000_000
    const fake = makeFakeClient([
      makeTerminal('t-http429', { engine: 'codex' }),
    ])
    const delivered: string[] = []
    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
      deliverPrompt: async (_addr, text) => {
        delivered.push(text)
      },
    })

    // Exact same unknown-reset error string across attempts 1 -> 2 -> 3 -> 4 (stop)
    const msg = 'HTTP 429 Too Many Requests'
    for (let i = 0; i < SNOOZE_UNKNOWN_BACKOFF_MS.length; i++) {
      const parsed = parseRateLimitText(msg, nowMs, true)!
      const state = svc.observeRateLimit('t-http429', parsed)
      expect(state).not.toBeNull()
      expect(state!.attempt).toBe(i + 1)
      expect(state!.maxAttempts).toBe(3)
      expect(state!.resumeAtMs).toBe(nowMs + SNOOZE_UNKNOWN_BACKOFF_MS[i]!)

      // Fire attempt i+1
      nowMs += SNOOZE_UNKNOWN_BACKOFF_MS[i]! + 100
      svc.checkDue()
      await new Promise((r) => setTimeout(r, 15))
      expect(delivered).toHaveLength(i + 1)

      // Stale pre-wake observation on the same turn stays deduped
      expect(svc.observeRateLimit('t-http429', parsed)).toBeNull()

      // Terminal resumes working briefly, then fails with the exact same HTTP 429 within 60s
      nowMs += 5_000
      svc.cancelBecauseWorking('t-http429')
      nowMs += 5_000
    }

    // Attempt 4 exceeds maxAttempts (3) -> returns null and surfaces to user
    const parsed4 = parseRateLimitText(msg, nowMs, true)!
    expect(svc.observeRateLimit('t-http429', parsed4)).toBeNull()

    // Known-reset bounce with identical reset notice within 60s escalates instead of dropping
    let t2Now = Date.UTC(2026, 11, 28, 7, 0, 0)
    const fake2 = makeFakeClient([
      makeTerminal('t-known', { engine: 'claude' }),
    ])
    const svc2 = new HerdrSnoozeService({
      client: fake2.client,
      userDataDir: makeTempDir(),
      now: () => t2Now,
      deliverPrompt: async () => {},
    })
    const knownLimit = parseRateLimitText(
      "You've hit your limit · resets 5pm (Asia/Shanghai)",
      t2Now,
    )!
    const k1 = svc2.observeRateLimit('t-known', knownLimit)!
    expect(k1.resumeAtMs).toBe(knownLimit.resetAtMs! + SNOOZE_RESET_MARGIN_MS)
    t2Now = k1.resumeAtMs + 100
    svc2.checkDue()
    await new Promise((r) => setTimeout(r, 15))
    t2Now += 3_000
    svc2.cancelBecauseWorking('t-known')
    t2Now += 5_000
    const k2 = svc2.observeRateLimit('t-known', knownLimit)
    expect(k2).not.toBeNull()
    expect(k2!.resumeAtMs).toBe(t2Now + SNOOZE_UNKNOWN_BACKOFF_MS[1])
    expect(k2!.attempt).toBe(2)

    svc.dispose()
    svc2.dispose()
  })

  test('retains sleeping-only snoozed terminals and carries autoRuns across relaunched addresses', async () => {
    const dir = makeTempDir()
    let nowMs = 30_000_000
    const fake = makeFakeClient([makeTerminal('t-old', { engine: 'codex' })])
    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
      ensureAwakeForSend: async () => 't-new',
      deliverPrompt: async () => {},
    })

    const limit = parseRateLimitText('HTTP 429 Too Many Requests', nowMs, true)!
    const s1 = svc.observeRateLimit('t-old', limit)!
    expect(s1.attempt).toBe(1)

    // Sleeping relaunch-tab terminal transiently missing from terminals[] but present in sleeping{}
    svc.observeSnapshot({
      ...fake.getSnapshot(),
      terminals: [],
      sleeping: {
        't-old': {
          address: 't-old',
          agent: 'codex',
          mode: 'relaunch-tab',
          resting: false,
          sleptAtMs: nowMs,
        },
      },
    })
    expect(svc.isSnoozed('t-old')).toBe(true)

    // Wake relaunches t-old -> t-new and carries autoRuns bounce guard to t-new
    nowMs = s1.resumeAtMs + 100
    svc.checkDue()
    await new Promise((r) => setTimeout(r, 15))
    nowMs += 5_000
    svc.cancelBecauseWorking('t-new')
    nowMs += 5_000
    const s2 = svc.observeRateLimit('t-new', limit)
    expect(s2?.attempt).toBe(2)
    expect(s2?.resumeAtMs).toBe(nowMs + SNOOZE_UNKNOWN_BACKOFF_MS[1])
    svc.dispose()
  })

  test('preserves active snooze deadline, backoff attempt, and user cancellation across transient working -> error flickers', async () => {
    const dir = makeTempDir()
    let nowMs = Date.UTC(2026, 11, 29, 3, 30, 44)
    const msg =
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h54m5s.'
    const makeSwarmTerm = (state: 'working' | 'error' | 'done', ms: number) =>
      makeTerminal('t-swarm', {
        engine: 'agy',
        turn: 43,
        status:
          state === 'error'
            ? { state: 'error', app: 'antigravity', msg }
            : { state, app: 'antigravity' },
        status_ms: ms,
      })

    const fake = makeFakeClient([makeSwarmTerm('working', nowMs - 1_000)])
    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
      deliverPrompt: async () => {},
    })

    // 1. Enter error -> snoozed until original resetAt + 30s
    svc.observeSnapshot(fake.getSnapshot())
    fake.setTerminals([makeSwarmTerm('error', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())
    const initial = svc.getSnapshot()['t-swarm']
    expect(initial).toBeDefined()
    const originalResumeAt = initial!.resumeAtMs
    expect(originalResumeAt).toBe(
      nowMs + (1 * 3600 + 54 * 60 + 5) * 1000 + SNOOZE_RESET_MARGIN_MS,
    )

    // 2. 12 minutes later, background swarm monitor flickers `working` for 1s and returns to the same error (even with a ticked-down countdown)
    nowMs += 12 * 60_000
    fake.setTerminals([makeSwarmTerm('working', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())
    expect(svc.isSnoozed('t-swarm')).toBe(false)

    nowMs += 1_000
    fake.setTerminals([
      makeTerminal('t-swarm', {
        engine: 'agy',
        turn: 43,
        status: {
          state: 'error',
          app: 'antigravity',
          msg: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h42m4s.',
        },
        status_ms: nowMs,
      }),
    ])
    svc.observeSnapshot(fake.getSnapshot())
    const restored = svc.getSnapshot()['t-swarm']
    expect(restored).toBeDefined()
    expect(restored!.resumeAtMs).toBe(originalResumeAt)

    // 3. User cancels snooze -> another 1s monitor flicker back to the same error (even with ticked countdown) must NOT re-arm snooze
    expect(svc.cancelSnooze('t-swarm')).toBe(true)
    expect(svc.isSnoozed('t-swarm')).toBe(false)

    nowMs += 3 * 60_000
    fake.setTerminals([makeSwarmTerm('working', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())
    nowMs += 1_000
    fake.setTerminals([
      makeTerminal('t-swarm', {
        engine: 'agy',
        turn: 43,
        status: {
          state: 'error',
          app: 'antigravity',
          msg: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h39m3s.',
        },
        status_ms: nowMs,
      }),
    ])
    svc.observeSnapshot(fake.getSnapshot())
    expect(svc.isSnoozed('t-swarm')).toBe(false)

    // 4. Genuine recovery (`working` -> `done`) clears cancelled/suspended memory so a real later error can snooze again
    nowMs += 5_000
    fake.setTerminals([makeSwarmTerm('working', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())
    nowMs += 2_000
    fake.setTerminals([makeSwarmTerm('done', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())

    nowMs += 5_000
    fake.setTerminals([makeSwarmTerm('error', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())
    expect(svc.isSnoozed('t-swarm')).toBe(true)

    // 4b. Sustained work (>= 10s) before hitting a new error clears suspended state and schedules fresh from current time
    const prevResume = svc.getSnapshot()['t-swarm']!.resumeAtMs
    nowMs += 5_000
    fake.setTerminals([makeSwarmTerm('working', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())
    nowMs += 15_000
    fake.setTerminals([makeSwarmTerm('error', nowMs)])
    svc.observeSnapshot(fake.getSnapshot())
    expect(svc.getSnapshot()['t-swarm']!.resumeAtMs).toBeGreaterThan(prevResume)

    // 5. Unknown-reset backoff at attempt 2/3 keeps attempt=2 across a 1s flicker (never resets to 1/3)
    const unknownMsg = 'HTTP 429 Too Many Requests'
    const fake2 = makeFakeClient([
      makeTerminal('t-backoff', {
        engine: 'agy',
        turn: 10,
        status: { state: 'error', app: 'antigravity', msg: unknownMsg },
        status_ms: nowMs,
      }),
    ])
    const svc2 = new HerdrSnoozeService({
      client: fake2.client,
      userDataDir: makeTempDir(),
      now: () => nowMs,
      deliverPrompt: async () => {},
    })
    const l1 = parseRateLimitText(unknownMsg, nowMs, true)!
    const a1 = svc2.observeRateLimit('t-backoff', l1)!
    expect(a1.attempt).toBe(1)
    nowMs = a1.resumeAtMs + 100
    svc2.checkDue()
    await new Promise((r) => setTimeout(r, 15))
    nowMs += 5_000
    svc2.cancelBecauseWorking('t-backoff')
    nowMs += 5_000
    const a2 = svc2.observeRateLimit(
      't-backoff',
      parseRateLimitText(unknownMsg, nowMs, true)!,
    )!
    expect(a2.attempt).toBe(2)
    const a2ResumeAt = a2.resumeAtMs

    // 3 minutes later (> 60s bounce guard), 1s working flicker back to same error keeps attempt=2 and original resumeAt
    nowMs += 3 * 60_000
    fake2.setTerminals([
      makeTerminal('t-backoff', {
        engine: 'agy',
        turn: 10,
        status: { state: 'working', app: 'antigravity' },
        status_ms: nowMs,
      }),
    ])
    svc2.observeSnapshot(fake2.getSnapshot())
    nowMs += 1_000
    fake2.setTerminals([
      makeTerminal('t-backoff', {
        engine: 'agy',
        turn: 10,
        status: { state: 'error', app: 'antigravity', msg: unknownMsg },
        status_ms: nowMs,
      }),
    ])
    svc2.observeSnapshot(fake2.getSnapshot())
    const afterFlicker = svc2.getSnapshot()['t-backoff']
    expect(afterFlicker?.attempt).toBe(2)
    expect(afterFlicker?.resumeAtMs).toBe(a2ResumeAt)

    svc.dispose()
    svc2.dispose()
  })

  test('never loops on in-flight auto-wake working snapshots and re-snoozes after resumeSnoozedNow or manual input', async () => {
    let nowMs = Date.UTC(2026, 11, 29, 4, 0, 0)
    const msg =
      "You've reached your Gemini 2.5 Pro quota limit. Resets in 2h5m."
    expect(parseRateLimitText(msg, nowMs, true)?.resetAtMs).toBe(
      nowMs + (2 * 3600 + 5 * 60) * 1000,
    )

    // 1. In-flight auto-wake broadcasts `working` BEFORE performWake resolves, then bounces back to error 1s later.
    let wakeCalls = 0
    const fake = makeFakeClient([
      makeTerminal('t-wake', {
        engine: 'agy',
        turn: 10,
        status: { state: 'error', app: 'antigravity', msg },
        status_ms: nowMs,
      }),
    ])
    let svc!: HerdrSnoozeService
    svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: makeTempDir(),
      now: () => nowMs,
      deliverPrompt: async () => {
        wakeCalls += 1
        // Simulate real herdr-core pushing `working` before deliverPrompt resolves.
        fake.setTerminals([
          makeTerminal('t-wake', {
            engine: 'agy',
            turn: 10,
            status: { state: 'working', app: 'antigravity' },
            status_ms: nowMs,
          }),
        ])
        svc.observeSnapshot(fake.getSnapshot())
      },
    })

    svc.observeSnapshot(fake.getSnapshot())
    const initial = svc.getSnapshot()['t-wake']!
    expect(initial).toBeDefined()

    // Trigger wake when due -> deliverPrompt emits working mid-flight.
    nowMs = initial.resumeAtMs + 100
    svc.checkDue()
    await new Promise((r) => setTimeout(r, 20))
    expect(wakeCalls).toBe(1)

    // 1s post-wake bounce back to same quota error MUST back off (not restore overdue snooze & re-fire at 0ms).
    nowMs += 1_000
    fake.setTerminals([
      makeTerminal('t-wake', {
        engine: 'agy',
        turn: 10,
        status: { state: 'error', app: 'antigravity', msg },
        status_ms: nowMs,
      }),
    ])
    svc.observeSnapshot(fake.getSnapshot())
    await new Promise((r) => setTimeout(r, 20))
    expect(wakeCalls).toBe(1)
    const backedOff = svc.getSnapshot()['t-wake']
    expect(backedOff?.attempt).toBe(2)
    expect(backedOff?.resumeAtMs).toBeGreaterThan(nowMs)

    // 2. resumeSnoozedNow & cancelOnManualInput -> working -> <10s quota error MUST re-snooze.
    const verifyResnoozeOnQuickError = (
      turn: number,
      includeWorkingStep: boolean,
    ) => {
      if (includeWorkingStep) {
        nowMs += 500
        fake.setTerminals([
          makeTerminal('t-wake', {
            engine: 'agy',
            turn,
            status: { state: 'working', app: 'antigravity' },
            status_ms: nowMs,
          }),
        ])
        svc.observeSnapshot(fake.getSnapshot())
      }
      nowMs += 2_000
      fake.setTerminals([
        makeTerminal('t-wake', {
          engine: 'agy',
          turn,
          status: { state: 'error', app: 'antigravity', msg },
          status_ms: nowMs,
        }),
      ])
      svc.observeSnapshot(fake.getSnapshot())
      expect(svc.isSnoozed('t-wake')).toBe(true)
    }

    expect(await svc.resumeSnoozedNow('t-wake')).toBe(true)
    expect(svc.isSnoozed('t-wake')).toBe(false)
    verifyResnoozeOnQuickError(11, false)

    svc.cancelOnManualInput('t-wake')
    verifyResnoozeOnQuickError(12, true)

    svc.dispose()
  })

  test('auto-clears snooze when a snoozed terminal enters a real non-rate-limit blocked approval and restores notifications', async () => {
    const dir = makeTempDir()
    let nowMs = Date.UTC(2026, 11, 29, 10, 0, 0)
    const term = makeTerminal('t-approval', {
      engine: 'claude',
      turn: 3,
      status: { state: 'idle', app: 'claude-code' },
      status_ms: nowMs,
    })
    const fake = makeFakeClient([term])
    const presented: Array<{ address: string; state: string }> = []
    let notifyCtrl!: HerdrNotificationController
    const baseSetSnoozed = fake.client.setSnoozed
    fake.client.setSnoozed = (next) => {
      baseSetSnoozed(next)
      notifyCtrl?.observeSnapshot(fake.getSnapshot())
    }

    const svc = new HerdrSnoozeService({
      client: fake.client,
      userDataDir: dir,
      now: () => nowMs,
    })
    notifyCtrl = new HerdrNotificationController({
      present: (payload) => {
        presented.push({ address: payload.address, state: payload.state })
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isDedupEnabled: () => false,
      isTerminalSnoozed: (address) => svc.isSnoozed(address),
      awaitSnoozeCheck: (address) => svc.awaitPendingEvaluation(address),
    })

    // Seed baseline snapshot and snooze the terminal.
    notifyCtrl.observeSnapshot(fake.getSnapshot())
    svc.observeSnapshot(fake.getSnapshot())
    svc.snoozeTerminal({ terminal: 't-approval', untilMs: nowMs + 15 * 60_000 })
    expect(svc.isSnoozed('t-approval')).toBe(true)

    // 1. Entering a Claude rate-limit menu keeps snooze armed.
    nowMs += 5_000
    fake.screens.set(
      't-approval',
      [
        'What do you want to do?',
        "You've hit your limit · resets 5pm (Asia/Shanghai)",
        '❯ 1. Stop and wait for limit to reset',
        '  2. Switch to extra usage',
      ].join('\n'),
    )
    fake.setTerminals([
      makeTerminal('t-approval', {
        engine: 'claude',
        turn: 3,
        status: { state: 'blocked', kind: 'question', app: 'claude-code' },
        status_ms: nowMs,
      }),
    ])
    svc.observeSnapshot(fake.getSnapshot())
    notifyCtrl.observeSnapshot(fake.getSnapshot())
    await svc.awaitPendingEvaluation('t-approval')
    expect(svc.isSnoozed('t-approval')).toBe(true)
    expect(presented).toHaveLength(0)

    // 1b. Transient empty/blank screen on generic blocked status preserves snooze for retry.
    nowMs += 2_000
    fake.screens.set('t-approval', '   ')
    fake.setTerminals([
      makeTerminal('t-approval', {
        engine: 'claude',
        turn: 4,
        status: { state: 'blocked', kind: 'permission', app: 'claude-code' },
        status_ms: nowMs,
      }),
    ])
    svc.observeSnapshot(fake.getSnapshot())
    await svc.awaitPendingEvaluation('t-approval')
    expect(svc.isSnoozed('t-approval')).toBe(true)

    // 2. Entering a real non-rate-limit blocked approval clears snooze and restores notifications!
    nowMs += 5_000
    fake.screens.set(
      't-approval',
      [
        'Bash command',
        '  git push origin main',
        'Do you want to proceed?',
        '❯ 1. Yes',
        '  2. No',
      ].join('\n'),
    )
    fake.setTerminals([
      makeTerminal('t-approval', {
        engine: 'claude',
        turn: 4,
        status: {
          state: 'blocked',
          kind: 'permission',
          app: 'claude-code',
          msg: 'Allow Bash?',
        },
        status_ms: nowMs,
      }),
    ])
    svc.observeSnapshot(fake.getSnapshot())
    notifyCtrl.observeSnapshot(fake.getSnapshot())
    await svc.awaitPendingEvaluation('t-approval')
    await new Promise((r) => setTimeout(r, 20))

    expect(svc.isSnoozed('t-approval')).toBe(false)
    expect(fake.getSnapshot().snoozed?.['t-approval']).toBeUndefined()
    expect(presented).toEqual([{ address: 't-approval', state: 'blocked' }])

    notifyCtrl.dispose()
    svc.dispose()
  })
})
