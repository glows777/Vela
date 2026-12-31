import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeClaudeCwd } from '../src/main/herdr/parsers/normalize.ts'
import { HerdrTranscriptSearchService } from '../src/main/herdr/transcript-search.ts'
import {
  evaluateFindAutoPage,
  parseMergedReadingIds,
  resolveAnchoredFindMatchIndex,
} from '../src/renderer/components/session-find-anchor.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import {
  createTempDirTracker,
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

const dirs = createTempDirTracker()
afterEach(() => dirs.cleanup())

describe('P2-9: In Agent Chats search hit anchor metadata', () => {
  test('returns a hit anchor with messageId/byteOffset/excerpt for early matches in long transcripts', async () => {
    const home = dirs.makeTempDir('vela-search-anchor-', { realpath: true })
    const cwd = join(home, 'repo')
    const sid = '11111111-2222-3333-4444-555555555555'
    const dir = join(home, '.claude', 'projects', encodeClaudeCwd(cwd))
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, `${sid}.jsonl`)

    const rows: unknown[] = [
      {
        type: 'user',
        uuid: 'msg-early-anchor',
        message: {
          role: 'user',
          content: 'Investigate needle_alpha_early_hit in auth middleware',
        },
      },
    ]
    for (let i = 0; i < 60; i++) {
      rows.push({
        type: 'assistant',
        uuid: `msg-filler-${i}`,
        message: {
          role: 'assistant',
          content: `Routine turn ${i} discussing unrelated details.`,
        },
      })
    }
    writeFileSync(
      filePath,
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    )

    const terminal: HerdrTerminal = makeBaseTerminal({
      address: 't-search-1',
      title: 'Long Claude Chat',
      cwd,
      state: 'live',
      engine: 'claude',
      argv: ['claude'],
      foreground: { pid: 100, name: 'claude', argv: ['claude'], cwd },
    })
    const snapshot: HerdrSnapshot = makeBaseSnapshot([terminal], {
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      features: [],
    })

    const svc = new HerdrTranscriptSearchService({
      client: {
        getSnapshot: () => snapshot,
        fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        machineExec: async () => {
          throw new Error('local search should not call machineExec')
        },
      },
      resolveActiveBinding: async () => ({
        terminal,
        homeDir: home,
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: sid,
          path: filePath,
          source: 'label',
        },
      }),
      homeDir: home,
    })

    const res = await svc.search({ query: 'needle_alpha_early_hit' })
    expect(res.hits).toHaveLength(1)
    const hit = res.hits[0]! as (typeof res.hits)[0] & {
      anchor?: {
        messageId?: string
        byteOffset?: number
        excerpt?: string
      }
    }
    expect(hit.anchor).toBeDefined()
    expect(hit.anchor?.excerpt).toContain('needle_alpha_early_hit')
    expect(typeof hit.anchor?.byteOffset).toBe('number')
    expect(hit.anchor?.messageId).toBe('msg-early-anchor')
    svc.dispose()
  })

  test('resolveAnchoredFindMatchIndex selects anchored message over later tail decoy and returns -1 until loaded', () => {
    const tailOnly = [
      {
        readingId: 'claude:sid:L90',
        hostText: 'Later unrelated mention of auth middleware at the tail.',
      },
    ]
    const anchor = {
      messageId: 'msg-early-anchor',
      excerpt: 'Investigate needle_alpha_early_hit in auth middleware',
    }
    // Tail decoy must not match the early anchor while earlier pages remain unloaded.
    expect(resolveAnchoredFindMatchIndex(tailOnly, anchor)).toBe(-1)

    // Once earlier pages are prepended, excerpt matching resolves the exact early hit even when parser IDs are line-based.
    const withEarlier = [
      {
        readingId: 'claude:sid:L1',
        hostText: 'Investigate needle_alpha_early_hit in auth middleware',
      },
      ...tailOnly,
    ]
    expect(resolveAnchoredFindMatchIndex(withEarlier, anchor)).toBe(0)

    // Direct/merged/suffixed reading ID matching resolves exact turn across engines (e.g. pi/vela).
    const merged = [
      {
        readingId: 'pi:sid:step-2',
        mergedReadingIds: parseMergedReadingIds(
          JSON.stringify(['pi:sid:step-1', 'pi:sid:step-2']),
        ),
        hostText: 'First occurrence of keyword',
      },
      {
        readingId: 'pi:sid:step-9',
        hostText: 'Later occurrence of keyword',
      },
    ]
    expect(resolveAnchoredFindMatchIndex(merged, { messageId: 'step-1' })).toBe(
      0,
    )
  })

  test('evaluateFindAutoPage pages backward while missing and halts cleanly on match, exhaustion, stall, cancel, or timeout', () => {
    const base = {
      active: true,
      open: true,
      hasEarlier: true,
      loadingEarlier: false,
      hasLoadEarlier: true,
      matchCount: 0,
      anchoredIndex: -1,
      hasAnchor: true,
      pagesLoaded: 1,
      stalls: 0,
      elapsedMs: 200,
    }
    expect(evaluateFindAutoPage({ ...base, matchCount: 1 })).toBe('load')
    expect(evaluateFindAutoPage({ ...base, loadingEarlier: true })).toBe('wait')
    expect(
      evaluateFindAutoPage({ ...base, matchCount: 2, anchoredIndex: 0 }),
    ).toBe('found')
    expect(evaluateFindAutoPage({ ...base, elapsedMs: 8_500 })).toBe('stop')
    expect(evaluateFindAutoPage({ ...base, pagesLoaded: 20 })).toBe('stop')
    expect(evaluateFindAutoPage({ ...base, stalls: 2 })).toBe('stop')
    expect(evaluateFindAutoPage({ ...base, active: false })).toBe('stop')

    // Uncached conversation still hydrating initial transcript: hasEarlier is temporarily false,
    // so auto-paging must wait (retaining target anchor) instead of stopping prematurely.
    expect(
      evaluateFindAutoPage({
        ...base,
        loadingInitial: true,
        hasEarlier: false,
        pagesLoaded: 0,
      }),
    ).toBe('wait')
    // Timeout still bounds initial hydration waits so a stuck load cannot spin forever.
    expect(
      evaluateFindAutoPage({
        ...base,
        loadingInitial: true,
        hasEarlier: false,
        pagesLoaded: 0,
        elapsedMs: 8_500,
      }),
    ).toBe('stop')
    // Once hydration completes with no earlier pages and no match, stop cleanly.
    expect(
      evaluateFindAutoPage({
        ...base,
        loadingInitial: false,
        hasEarlier: false,
        pagesLoaded: 0,
      }),
    ).toBe('stop')
  })
})
