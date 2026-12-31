import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseCodexAppServerRateLimits,
  parseCodexRateLimitsFromLines,
  UsageQuotasService,
} from '../src/main/usage/quotas.ts'
import { createTempDirTracker } from './support/fixtures.ts'

const dirs = createTempDirTracker()
afterEach(() => dirs.cleanup())
const makeTempDir = (prefix: string) => dirs.makeTempDir(prefix)

function writeJsonl(filePath: string, rows: unknown[]): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(
    filePath,
    `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8',
  )
}

describe('Codex live quotas reset expiration, record-timestamp ordering, CODEX_HOME, and force probe (P2-4)', () => {
  test('treats expired resets_at <= nowMs windows as 100% left while preserving active windows', () => {
    const nowMs = Date.parse('2026-12-31T12:00:00Z')
    const expiredEpochSec = Math.floor(
      Date.parse('2026-12-31T11:30:00Z') / 1000,
    )
    const futureEpochSec = Math.floor(Date.parse('2027-01-04T12:00:00Z') / 1000)

    const card = parseCodexRateLimitsFromLines(
      [
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-31T10:00:00Z',
          payload: {
            type: 'token_count',
            rate_limits: {
              plan_type: 'pro',
              primary: {
                used_percent: 100,
                window_minutes: 300,
                resets_at: expiredEpochSec,
              },
              secondary: {
                used_percent: 42,
                window_minutes: 10080,
                resets_at: futureEpochSec,
              },
            },
          },
        }),
      ],
      nowMs,
    )

    expect(card).not.toBeNull()
    expect(card!.windows[0]!.remainingPercent).toBe(100)
    expect(card!.windows[0]!.usedPercent).toBe(0)
    expect(card!.windows[1]!.remainingPercent).toBe(58)
    expect(card!.windows[1]!.usedPercent).toBe(42)
  })

  test('picks latest Codex rate-limit event by record timestamp rather than file mtimeMs and respects CODEX_HOME', async () => {
    const home = makeTempDir('vela-codex-quota-home-')
    const customCodexHome = join(home, 'custom-codex')
    const nowMs = Date.parse('2026-12-31T12:00:00Z')
    const futureReset = Math.floor(Date.parse('2026-12-31T16:00:00Z') / 1000)

    // File A has an OLDER rate-limit record timestamp, but NEWER file mtimeMs (e.g., old session re-opened).
    const oldSessionTouched = join(
      customCodexHome,
      'sessions',
      '2026',
      '12',
      '20',
      'rollout-old.jsonl',
    )
    writeJsonl(oldSessionTouched, [
      {
        type: 'event_msg',
        timestamp: '2026-12-20T09:00:00Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            plan_type: 'plus',
            primary: {
              used_percent: 95,
              window_minutes: 300,
              resets_at: futureReset,
            },
          },
        },
      },
    ])

    // File B has TODAY's newer rate-limit record timestamp, but slightly older file mtimeMs.
    const newerSession = join(
      customCodexHome,
      'sessions',
      '2026',
      '12',
      '31',
      'rollout-today.jsonl',
    )
    writeJsonl(newerSession, [
      {
        type: 'event_msg',
        timestamp: '2026-12-31T11:50:00Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            plan_type: 'plus',
            primary: {
              used_percent: 15,
              window_minutes: 300,
              resets_at: futureReset,
            },
          },
        },
      },
    ])

    const newerMtime = nowMs / 1000
    const olderMtime = newerMtime - 300
    utimesSync(newerSession, olderMtime, olderMtime)
    utimesSync(oldSessionTouched, newerMtime, newerMtime)

    const svc = new UsageQuotasService({
      homeDir: home,
      env: { CODEX_HOME: customCodexHome },
      execFileFn: async () => {
        throw new Error('ENOENT: agy')
      },
      now: () => nowMs,
    })

    const res = await svc.getQuotas()
    const codex = res.cards.find((c) => c.engine === 'codex')
    expect(codex).toBeDefined()
    expect(codex!.windows[0]!.remainingPercent).toBe(85)
    expect(codex!.fetchedAtMs).toBe(Date.parse('2026-12-31T11:50:00Z'))
  })

  test('on force refresh probes live Codex rate limits via codex app-server and falls back to files on failure', async () => {
    const home = makeTempDir('vela-codex-force-')
    const nowMs = Date.parse('2026-12-31T12:00:00Z')
    const futureReset = Math.floor(Date.parse('2026-12-31T16:00:00Z') / 1000)

    const filePath = join(
      home,
      '.codex',
      'sessions',
      '2026',
      '12',
      '31',
      'rollout-cached.jsonl',
    )
    writeJsonl(filePath, [
      {
        type: 'event_msg',
        timestamp: '2026-12-31T10:00:00Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            plan_type: 'plus',
            primary: {
              used_percent: 80,
              window_minutes: 300,
              resets_at: futureReset,
            },
          },
        },
      },
    ])

    // 1. Successful live probe overrides stale transcript file on force=true.
    let probeCalls = 0
    const svcLive = new UsageQuotasService({
      homeDir: home,
      env: {},
      execFileFn: async () => {
        throw new Error('ENOENT: agy')
      },
      now: () => nowMs,
      probeCodexRateLimits: async () => {
        probeCalls++
        return {
          engine: 'codex' as const,
          label: 'Codex',
          planLabel: 'ChatGPT Plus',
          source: 'cli' as const,
          fetchedAtMs: nowMs,
          windows: [
            {
              id: 'primary',
              label: '5h',
              remainingPercent: 92,
              usedPercent: 8,
              windowMinutes: 300,
              resetsAt: new Date(futureReset * 1000).toISOString(),
            },
          ],
        }
      },
    })

    const nonForced = await svcLive.getQuotas({ force: false })
    expect(probeCalls).toBe(0)
    expect(
      nonForced.cards.find((c) => c.engine === 'codex')?.windows[0]
        ?.remainingPercent,
    ).toBe(20)

    const forced = await svcLive.getQuotas({ force: true })
    expect(probeCalls).toBe(1)
    expect(
      forced.cards.find((c) => c.engine === 'codex')?.windows[0]
        ?.remainingPercent,
    ).toBe(92)

    // 2. Failing live probe falls back cleanly to local rollout file.
    const svcFallback = new UsageQuotasService({
      homeDir: home,
      env: {},
      execFileFn: async () => {
        throw new Error('ENOENT: agy')
      },
      now: () => nowMs,
      probeCodexRateLimits: async () => {
        throw new Error('codex app-server timed out')
      },
    })
    const fallbackRes = await svcFallback.getQuotas({ force: true })
    expect(
      fallbackRes.cards.find((c) => c.engine === 'codex')?.windows[0]
        ?.remainingPercent,
    ).toBe(20)
  })

  test('parses codex app-server camelCase account/rateLimits/read payloads and resets expired windows to 100%', () => {
    const nowMs = Date.parse('2026-12-31T12:00:00Z')
    const expiredSec = Math.floor(Date.parse('2026-12-31T11:00:00Z') / 1000)
    const futureSec = Math.floor(Date.parse('2027-01-03T12:00:00Z') / 1000)

    const card = parseCodexAppServerRateLimits(
      {
        rateLimits: {
          limitId: null,
          planType: 'pro',
          primary: null,
          secondary: null,
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            planType: 'pro',
            primary: {
              usedPercent: 88,
              windowDurationMins: 300,
              resetsAt: expiredSec,
            },
            secondary: {
              usedPercent: 19,
              windowDurationMins: 10080,
              resetsAt: futureSec,
            },
          },
        },
      },
      nowMs,
    )

    expect(card).not.toBeNull()
    expect(card!.source).toBe('cli')
    expect(card!.planLabel).toBe('ChatGPT Pro')
    expect(card!.windows[0]).toEqual({
      id: 'primary',
      label: '5h',
      remainingPercent: 100,
      usedPercent: 0,
      windowMinutes: 300,
    })
    expect(card!.windows[1]).toEqual({
      id: 'secondary',
      label: '7d',
      remainingPercent: 81,
      usedPercent: 19,
      windowMinutes: 10080,
      resetsAt: new Date(futureSec * 1000).toISOString(),
    })
  })

  test('handles async stdin EPIPE when codex app-server closes stdin after initialize and falls back to transcript', async () => {
    const home = makeTempDir('vela-codex-epipe-')
    const binDir = join(home, 'bin')
    mkdirSync(binDir, { recursive: true })
    const stubCodex = join(binDir, 'codex')
    writeFileSync(
      stubCodex,
      [
        '#!/bin/sh',
        'IFS= read -r _line',
        'exec 0<&-',
        'printf \'{"jsonrpc":"2.0","id":1,"result":{}}\\n\'',
        'sleep 0.2',
      ].join('\n'),
      'utf8',
    )
    chmodSync(stubCodex, 0o755)

    const nowMs = Date.parse('2026-12-31T12:00:00Z')
    const futureReset = Math.floor(Date.parse('2026-12-31T16:00:00Z') / 1000)
    writeJsonl(
      join(
        home,
        '.codex',
        'sessions',
        '2026',
        '12',
        '31',
        'rollout-epipe.jsonl',
      ),
      [
        {
          type: 'event_msg',
          timestamp: '2026-12-31T11:30:00Z',
          payload: {
            type: 'token_count',
            rate_limits: {
              plan_type: 'plus',
              primary: {
                used_percent: 30,
                window_minutes: 300,
                resets_at: futureReset,
              },
            },
          },
        },
      ],
    )

    const svc = new UsageQuotasService({
      homeDir: home,
      env: { PATH: `${binDir}:/usr/bin:/bin` },
      execFileFn: async () => {
        throw new Error('ENOENT: agy')
      },
      now: () => nowMs,
    })

    const res = await svc.getQuotas({ force: true })
    const codex = res.cards.find((c) => c.engine === 'codex')
    expect(codex?.source).toBe('transcript')
    expect(codex?.windows[0]?.remainingPercent).toBe(70)
  })
})
