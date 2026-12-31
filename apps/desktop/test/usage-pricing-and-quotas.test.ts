import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UsagePricer } from '../src/main/usage/pricing.ts'
import { UsageQuotasService } from '../src/main/usage/quotas.ts'
import { createTempDirTracker } from './support/fixtures.ts'

const dirs = createTempDirTracker()
afterEach(() => dirs.cleanup())
const makeTempDir = (prefix: string) => dirs.makeTempDir(prefix)

describe('P3-6: Usage pricing cache fallback & agy/claude transient quota cache retention', () => {
  test('falls back missing cacheRead and cacheWrite unit rates to rate.input while preserving explicit 0', () => {
    const agentDir = makeTempDir('vela-pricing-fallback-')
    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({
        custom: {
          models: [
            {
              id: 'missing-cache-rates',
              cost: { input: 3, output: 15 },
            },
            {
              id: 'explicit-zero-cache',
              cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      }),
      'utf8',
    )

    const pricer = new UsagePricer({ agentDir })
    const missingRate = pricer.lookupRate('custom/missing-cache-rates')
    expect(missingRate).toEqual({
      input: 3,
      output: 15,
      cacheRead: 3,
      cacheWrite: 3,
    })

    const explicitZero = pricer.lookupRate('custom/explicit-zero-cache')
    expect(explicitZero).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0,
      cacheWrite: 0,
    })
  })

  test('retains last valid agy usage cache on transient CLI failure instead of clearing to null', async () => {
    const home = makeTempDir('vela-agy-quota-cache-')
    let nowMs = Date.parse('2026-12-31T12:00:00Z')
    let callCount = 0

    const svc = new UsageQuotasService({
      homeDir: home,
      env: {},
      now: () => nowMs,
      execFileFn: async () => {
        callCount++
        if (callCount === 1) {
          return {
            stdout: [
              'Gemini models\tFive hour limit remaining\t82%\t2026-12-31T14:15:00Z',
            ].join('\n'),
            stderr: '',
          }
        }
        throw new Error('ETIMEDOUT: agy usage transient timeout')
      },
    })

    const first = await svc.getQuotas({ force: true })
    const firstAgy = first.cards.find((c) => c.engine === 'agy')
    expect(firstAgy).toBeDefined()
    expect(firstAgy!.windows[0]!.remainingPercent).toBe(82)

    // Advance past TTL and force a transient CLI failure -> must retain last valid card.
    nowMs += 5 * 60 * 1000
    const second = await svc.getQuotas({ force: true })
    const secondAgy = second.cards.find((c) => c.engine === 'agy')
    expect(secondAgy).toBeDefined()
    expect(secondAgy!.windows[0]!.remainingPercent).toBe(82)
  })

  test('sibling audit: retains last valid Claude OAuth quota cache on transient network/5xx failure, clears on 401', async () => {
    const home = makeTempDir('vela-claude-quota-cache-')
    mkdirSync(join(home, '.claude'), { recursive: true })
    let nowMs = Date.parse('2026-12-31T12:00:00Z')
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'tok-valid',
          expiresAt: nowMs + 24 * 60 * 60 * 1000,
        },
      }),
      'utf8',
    )

    let call = 0
    const svc = new UsageQuotasService({
      homeDir: home,
      env: {},
      now: () => nowMs,
      execFileFn: async () => {
        throw new Error('ENOENT')
      },
      fetchFn: (async () => {
        call++
        if (call === 1) {
          return new Response(
            JSON.stringify({
              five_hour: {
                utilization: 25,
                resets_at: '2026-12-31T16:00:00Z',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (call === 2) {
          throw new Error('network timeout')
        }
        return new Response('unauthorized', { status: 401 })
      }) as unknown as typeof fetch,
    })

    const first = await svc.getQuotas({ force: true })
    expect(
      first.cards.find((c) => c.engine === 'claude')?.windows[0]
        ?.remainingPercent,
    ).toBe(75)

    // Transient network error preserves cached Claude card.
    nowMs += 10 * 60 * 1000
    const afterTransient = await svc.getQuotas({ force: true })
    expect(
      afterTransient.cards.find((c) => c.engine === 'claude')?.windows[0]
        ?.remainingPercent,
    ).toBe(75)

    // Explicit 401 clears cached Claude card.
    nowMs += 10 * 60 * 1000
    const afterAuthError = await svc.getQuotas({ force: true })
    expect(
      afterAuthError.cards.find((c) => c.engine === 'claude'),
    ).toBeUndefined()
  })
})
