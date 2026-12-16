import { expect, spyOn, test } from 'bun:test'
import type { LanguageModelUsage } from 'ai'
import { openDatabase } from '../../../../src/db/sqlite.ts'
import { persistAssistantStepTx } from '../../../../src/driver/driver-step.ts'
import {
  hydrateTrackerUsageFromDb,
  insertUsageRecord,
} from '../../../../src/driver/session/db-store.ts'
import { SessionStore } from '../../../../src/driver/session/index.ts'
import { ToolRegistry } from '../../../../src/driver/tools/registry.ts'
import {
  CONTEXT_WINDOW,
  compactUsageForStorage,
  normalizeUsage,
  TokenTracker,
} from '../../../../src/driver/usage/tracker.ts'

test('normalizes AI SDK usage detail fields', () => {
  const usage: LanguageModelUsage = {
    inputTokens: 100,
    inputTokenDetails: {
      noCacheTokens: 60,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
    },
    outputTokens: 7,
    outputTokenDetails: {
      textTokens: 7,
      reasoningTokens: undefined,
    },
    totalTokens: 107,
  }

  expect(normalizeUsage(usage)).toEqual({
    inputTokens: 60,
    outputTokens: 7,
    cacheReadTokens: 30,
    cacheWriteTokens: 10,
  })
})

test('records cumulative usage per step', () => {
  const tracker = new TokenTracker()
  tracker.record('mock-model', {
    inputTokens: 60,
    cacheReadTokens: 30,
    cacheWriteTokens: 10,
    outputTokens: 7,
  })

  expect(tracker.totals().steps).toBe(1)
  expect(tracker.totals().inputTokens).toBe(60)
  expect(tracker.totals().cacheReadTokens).toBe(30)
  expect(tracker.totals().cacheWriteTokens).toBe(10)
})

const sampleUsage = {
  inputTokens: 60,
  cacheReadTokens: 30,
  cacheWriteTokens: 10,
  outputTokens: 7,
}

test('a model without a known price has no cost', () => {
  const tracker = new TokenTracker()
  const record = tracker.record('some-unpriced-model', sampleUsage)

  expect(record.cost).toBeUndefined()
  const totals = tracker.totals()
  expect(totals.inputTokens).toBe(60)
  expect(totals.cost).toBeUndefined()
  expect(totals.baselineCost).toBeUndefined()
  expect(totals.savedCost).toBeUndefined()
})

test('the mock model keeps its demo price', () => {
  const tracker = new TokenTracker()
  expect(tracker.record('mock-model', sampleUsage).cost).toBeGreaterThan(0)
  expect(tracker.totals().cost).toBeGreaterThan(0)
})

test('totals add up only the priced requests', () => {
  const tracker = new TokenTracker()
  tracker.setModel(CONTEXT_WINDOW, {
    input: 1_000_000,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
  tracker.record('priced', {
    inputTokens: 3,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })
  tracker.setModel(CONTEXT_WINDOW, undefined)
  tracker.record('unpriced', {
    inputTokens: 5,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })

  const totals = tracker.totals()
  expect(totals.inputTokens).toBe(8)
  expect(totals.cost).toBeCloseTo(3)
  expect(totals.baselineCost).toBeCloseTo(3)
})

test('the reported prompt size anchors the context until that model is replaced', () => {
  const tracker = new TokenTracker()
  expect(tracker.reportedContextTokens).toBeUndefined()

  tracker.updateFromAPI(1_000)
  tracker.addMessage({ role: 'user', content: 'x'.repeat(400) })
  expect(tracker.reportedContextTokens).toBe(1_100)

  tracker.setEstimatedTokens(500)
  expect(tracker.reportedContextTokens).toBeUndefined()

  tracker.updateFromAPI(1_000)
  tracker.setModel(8_000, undefined)
  expect(tracker.reportedContextTokens).toBeUndefined()
  expect(tracker.contextWindow).toBe(8_000)
})

test('usage_records compacts raw_json across persistence sites', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const now = new Date().toISOString()
    db.run(
      'INSERT INTO sessions (id, kind, driver, archived, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
      's1',
      'chat',
      'vela',
      now,
      now,
    )
    db.run(
      'INSERT INTO runs (id, session_id, trigger, status, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      'r1',
      's1',
      'user',
      'running',
      now,
      now,
    )
    const hugeAttribution = {
      inputTokens: 100,
      outputTokens: 7,
      totalTokens: 107,
      inputTokenDetails: {
        noCacheTokens: 60,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
      },
      outputTokenDetails: { textTokens: 5, reasoningTokens: 2 },
      raw: {
        input_tokens: 100,
        output_tokens: 7,
        input_tokens_details: { cached_tokens: 30 },
        attribution: {
          items: Array.from({ length: 200 }, (_, i) => ({
            id: i,
            text: 'a'.repeat(500),
          })),
        },
      },
    }

    insertUsageRecord(
      db,
      's1',
      {
        ts: Date.now(),
        model: 'gpt-5',
        inputTokens: 60,
        outputTokens: 7,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
        cost: 0.01,
        usage: hugeAttribution,
      },
      { runId: 'r1', messageId: 'm-insert' },
    )
    const inserted = db.get<{ raw_json: string | null }>(
      'SELECT raw_json FROM usage_records WHERE message_id = ?',
      'm-insert',
    )!.raw_json
    expect(inserted).not.toBeNull()
    expect(Buffer.byteLength(inserted!, 'utf8')).toBeLessThanOrEqual(4096)
    expect(inserted!).not.toContain('attribution')
    expect(JSON.parse(inserted!)).toMatchObject({
      inputTokens: 100,
      outputTokens: 7,
      totalTokens: 107,
      inputTokenDetails: {
        noCacheTokens: 60,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
      },
      outputTokenDetails: { textTokens: 5, reasoningTokens: 2 },
      raw: { input_tokens: 100, input_tokens_details: { cached_tokens: 30 } },
    })

    const store = new SessionStore('s1', db)
    await store.loadSaved()
    const { entry } = persistAssistantStepTx({
      db,
      store,
      registry: new ToolRegistry(),
      sessionId: 's1',
      runId: 'r1',
      producer: 'vela',
      assistant: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      responseMessages: [],
      clientCalls: [],
      stepRecord: {
        ts: Date.now(),
        model: 'gpt-5',
        inputTokens: 60,
        outputTokens: 7,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
      },
      rawUsage: hugeAttribution,
    })
    const stepRaw = db.get<{ raw_json: string | null }>(
      'SELECT raw_json FROM usage_records WHERE message_id = ?',
      entry.id,
    )!.raw_json
    expect(stepRaw).not.toBeNull()
    expect(Buffer.byteLength(stepRaw!, 'utf8')).toBeLessThanOrEqual(4096)
    expect(stepRaw!).not.toContain('attribution')

    insertUsageRecord(
      db,
      's1',
      {
        ts: Date.now(),
        model: 'codex',
        inputTokens: 50,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usage: {
          inputTokens: 50,
          raw: {
            driver: 'codex',
            source: 'native',
            input_tokens: 50,
            dump: 'x'.repeat(20_000),
          },
        },
      },
      { runId: 'r1', messageId: 'm-bulky' },
    )
    const bulkyRaw = db.get<{ raw_json: string | null }>(
      'SELECT raw_json FROM usage_records WHERE message_id = ?',
      'm-bulky',
    )!.raw_json!
    expect(Buffer.byteLength(bulkyRaw, 'utf8')).toBeLessThanOrEqual(4096)
    expect(JSON.parse(bulkyRaw)).toEqual({
      inputTokens: 50,
      raw: { driver: 'codex', source: 'native', input_tokens: 50 },
    })

    insertUsageRecord(
      db,
      's1',
      {
        ts: Date.now(),
        model: 'gpt-5',
        inputTokens: 12,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usage: {
          inputTokens: 12,
          raw: Object.fromEntries(
            Array.from({ length: 500 }, (_, i) => [`k${i}`, i]),
          ),
        },
      },
      { runId: 'r1', messageId: 'm-many-keys' },
    )
    const manyRaw = db.get<{ raw_json: string | null }>(
      'SELECT raw_json FROM usage_records WHERE message_id = ?',
      'm-many-keys',
    )!.raw_json!
    expect(Buffer.byteLength(manyRaw, 'utf8')).toBeLessThanOrEqual(4096)
    expect(JSON.parse(manyRaw)).toEqual({ inputTokens: 12 })

    insertUsageRecord(
      db,
      's1',
      {
        ts: Date.now(),
        model: 'codex',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usage: {
          inputTokenDetails: { noCacheTokens: undefined },
          outputTokenDetails: {},
          raw: { driver: 'codex', source: 'unreported', report: {} },
        },
      },
      { runId: 'r1', messageId: 'm-unreported' },
    )
    const unreportedRaw = db.get<{ raw_json: string | null }>(
      'SELECT raw_json FROM usage_records WHERE message_id = ?',
      'm-unreported',
    )!.raw_json!
    expect(JSON.parse(unreportedRaw)).toEqual({
      raw: { driver: 'codex', source: 'unreported', report: {} },
    })

    insertUsageRecord(
      db,
      's1',
      {
        ts: Date.now(),
        model: 'gpt-5',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usage: {},
      },
      { runId: 'r1', messageId: 'm-empty' },
    )
    expect(
      db.get<{ raw_json: string | null }>(
        'SELECT raw_json FROM usage_records WHERE message_id = ?',
        'm-empty',
      )!.raw_json,
    ).toBeNull()

    expect(compactUsageForStorage(undefined)).toBeNull()
    expect(compactUsageForStorage(null)).toBeNull()
    expect(compactUsageForStorage([1, 2, 3])).toBeNull()
    expect(compactUsageForStorage('raw')).toBeNull()
    const loop: Record<string, unknown> = {}
    loop.self = loop
    expect(compactUsageForStorage({ inputTokens: 9, raw: loop })).toBe(
      '{"inputTokens":9}',
    )
    expect(
      compactUsageForStorage({
        inputTokens: 9,
        note: 'z'.repeat(5000),
      }),
    ).toBe('{"inputTokens":9}')
    expect(compactUsageForStorage({ inputTokens: 12345 }, 8)).toBeNull()
  } finally {
    db.close()
  }
})

test('hydrateTrackerUsageFromDb skips selecting and parsing raw_json', () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const now = new Date().toISOString()
    db.run(
      'INSERT INTO sessions (id, kind, driver, archived, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
      's1',
      'chat',
      'vela',
      now,
      now,
    )
    db.run(
      'INSERT INTO usage_records (id, session_id, kind, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, raw_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'u-bad',
      's1',
      'main',
      'gpt-5',
      3,
      4,
      1,
      0,
      '{not-valid-json',
      now,
    )
    db.run(
      'INSERT INTO usage_records (id, session_id, kind, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, raw_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'u-huge',
      's1',
      'summary',
      'gpt-5',
      10,
      2,
      0,
      0,
      JSON.stringify({ huge: 'y'.repeat(50_000) }),
      now,
    )
    const parseSpy = spyOn(JSON, 'parse')
    try {
      const tracker = new TokenTracker()
      hydrateTrackerUsageFromDb(db, 's1', tracker)
      expect(parseSpy).not.toHaveBeenCalled()
      expect(tracker.totals()).toMatchObject({
        steps: 2,
        inputTokens: 13,
        outputTokens: 6,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
      })
      expect(tracker.recent(2).every((rec) => rec.usage === undefined)).toBe(
        true,
      )
    } finally {
      parseSpy.mockRestore()
    }
  } finally {
    db.close()
  }
})
