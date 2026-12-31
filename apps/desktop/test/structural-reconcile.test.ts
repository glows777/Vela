import { describe, expect, test } from 'bun:test'
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
  forwardParamsObject,
} from '../src/preload/contract-proxy.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import { buildHerdrSidebarTree } from '../src/shared/herdr-projectors/sidebar-tree.ts'
import {
  applyHerdrSnapshotDelta,
  diffHerdrSnapshot,
  reconcileHerdrSnapshot,
} from '../src/shared/herdr-snapshot-delta.ts'
import {
  hasOwnKeys,
  isEqualJson,
  reconcileKeyedArray,
  reconcileRecord,
  reconcileValue,
  sameStringArray,
} from '../src/shared/structural-reconcile.ts'
import { makeSnapshot, makeTerminal } from './support/fixtures.ts'

describe('structural-reconcile primitives', () => {
  test('sameStringArray and hasOwnKeys handle empty, equal, and mutated inputs', () => {
    const arr = ['a', 'b']
    expect(sameStringArray(arr, arr)).toBe(true)
    expect(sameStringArray(arr, ['a', 'b'])).toBe(true)
    expect(sameStringArray(arr, ['a', 'c'])).toBe(false)
    expect(sameStringArray(arr, ['a'])).toBe(false)
    expect(sameStringArray([], [])).toBe(true)

    expect(hasOwnKeys(undefined)).toBe(false)
    expect(hasOwnKeys(null)).toBe(false)
    expect(hasOwnKeys({})).toBe(false)
    expect(hasOwnKeys({ a: undefined })).toBe(true)
    expect(hasOwnKeys({ a: 1 })).toBe(true)
  })

  test('isEqualJson handles primitives, NaN, -0/+0, null vs undefined, omitted keys, nesting, and prototype keys', () => {
    expect(isEqualJson(1, 1)).toBe(true)
    expect(isEqualJson(-0, 0)).toBe(true)
    expect(isEqualJson(Number.NaN, Number.NaN)).toBe(true)
    expect(isEqualJson(Number.NaN, 0)).toBe(false)
    expect(isEqualJson(null, null)).toBe(true)
    expect(isEqualJson(null, undefined)).toBe(false)
    expect(isEqualJson(undefined, undefined)).toBe(true)
    expect(isEqualJson({}, [])).toBe(false)
    expect(isEqualJson([], {})).toBe(false)
    expect(isEqualJson([1, 2], [1, 2, 3])).toBe(false)
    expect(
      isEqualJson([1, Number.NaN, { a: 2 }], [1, Number.NaN, { a: 2 }]),
    ).toBe(true)

    // Explicit `undefined` object properties compare equal to omitted keys.
    expect(isEqualJson({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(isEqualJson({ a: 1 }, { a: 1, b: undefined })).toBe(true)
    expect(isEqualJson({ a: undefined }, {})).toBe(true)
    expect(isEqualJson({ a: null }, { a: undefined })).toBe(false)
    expect(isEqualJson({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
    expect(isEqualJson({ a: 1, b: 2 }, { a: 1 })).toBe(false)
    expect(isEqualJson({ a: 1 }, { a: 1, b: 2 })).toBe(false)

    // Prototype properties must never falsely match own properties.
    expect(isEqualJson({ toString: 'custom' }, {})).toBe(false)
    expect(isEqualJson({ toString: Object.prototype.toString }, {})).toBe(false)
    expect(isEqualJson({}, { constructor: Object })).toBe(false)
  })

  test('reconcileValue preserves === identity on unchanged subtrees and selectively shares changed trees', () => {
    const leafA = { id: 'a', tags: ['x', 'y'], score: Number.NaN }
    const leafB = { id: 'b', nested: { count: 1, flag: true } }
    const prev = { a: leafA, b: leafB, list: [{ k: 1 }, { k: 2 }] }

    // Deep clone with identical data returns exact `prev` reference.
    const identicalClone = {
      a: { id: 'a', tags: ['x', 'y'], score: Number.NaN, extra: undefined },
      b: { id: 'b', nested: { count: 1, flag: true } },
      list: [{ k: 1 }, { k: 2 }],
    }
    expect(reconcileValue(prev, identicalClone)).toBe(prev)

    // Mutating only `b.nested.count` preserves `prev.a` and `prev.list` references.
    const partialNext = {
      a: { id: 'a', tags: ['x', 'y'], score: Number.NaN },
      b: { id: 'b', nested: { count: 2, flag: true } },
      list: [{ k: 1 }, { k: 2 }],
    }
    const merged = reconcileValue(prev, partialNext)
    expect(merged).not.toBe(prev)
    expect(merged.a).toBe(prev.a)
    expect(merged.list).toBe(prev.list)
    expect(merged.b).not.toBe(prev.b)
    expect(merged.b.nested.count).toBe(2)

    // Array shrink/grow/empty and type-flips preserve unchanged prefix elements.
    const arrPrev = [{ id: 1 }, { id: 2 }, { id: 3 }]
    const shrunk = reconcileValue(arrPrev, [{ id: 1 }, { id: 2 }])
    expect(shrunk).toHaveLength(2)
    expect(shrunk[0]).toBe(arrPrev[0])
    expect(shrunk[1]).toBe(arrPrev[1])

    const grown = reconcileValue(arrPrev, [
      { id: 1 },
      { id: 2 },
      { id: 3 },
      { id: 4 },
    ])
    expect(grown).toHaveLength(4)
    expect(grown[0]).toBe(arrPrev[0])
    expect(grown[2]).toBe(arrPrev[2])
    expect(grown[3]).toEqual({ id: 4 })

    const emptyPrev: unknown[] = []
    expect(reconcileValue(emptyPrev, [])).toBe(emptyPrev)
    expect(reconcileValue(arrPrev, [])).toEqual([])
    expect(reconcileValue({ a: 1 } as unknown, [1] as unknown)).toEqual([1])
    expect(reconcileValue([1] as unknown, { a: 1 } as unknown)).toEqual({
      a: 1,
    })
    expect(reconcileValue({ a: 1 } as unknown, null as unknown)).toBeNull()
  })

  test('reconcileKeyedArray preserves refs across no-ops, updates, reorders, adds, deletes, and custom reconcilers', () => {
    type Row = { id: string; v: number; meta?: { ok: boolean } }
    const r1: Row = { id: '1', v: 10, meta: { ok: true } }
    const r2: Row = { id: '2', v: 20 }
    const r3: Row = { id: '3', v: 30 }
    const prev = [r1, r2, r3]
    const keyOf = (r: Row) => r.id

    // Identical clone returns exact array reference.
    expect(
      reconcileKeyedArray(
        prev,
        [
          { id: '1', v: 10, meta: { ok: true } },
          { id: '2', v: 20 },
          { id: '3', v: 30 },
        ],
        keyOf,
      ),
    ).toBe(prev)

    // Single-item update reuses untouched sibling references and returns candidate for changed item.
    const changedR2: Row = { id: '2', v: 21 }
    const updated = reconcileKeyedArray(
      prev,
      [{ id: '1', v: 10, meta: { ok: true } }, changedR2, { id: '3', v: 30 }],
      keyOf,
    )
    expect(updated).not.toBe(prev)
    expect(updated[0]).toBe(r1)
    expect(updated[1]).toBe(changedR2)
    expect(updated[2]).toBe(r3)

    // Pure reorder allocates a new array but preserves every item reference.
    const reordered = reconcileKeyedArray(
      prev,
      [
        { id: '3', v: 30 },
        { id: '1', v: 10, meta: { ok: true } },
        { id: '2', v: 20 },
      ],
      keyOf,
    )
    expect(reordered).not.toBe(prev)
    expect(reordered[0]).toBe(r3)
    expect(reordered[1]).toBe(r1)
    expect(reordered[2]).toBe(r2)

    // Delete + add preserves surviving item references.
    const addedAndDeleted = reconcileKeyedArray(
      prev,
      [
        { id: '1', v: 10, meta: { ok: true } },
        { id: '4', v: 40 },
      ],
      keyOf,
    )
    expect(addedAndDeleted).toHaveLength(2)
    expect(addedAndDeleted[0]).toBe(r1)
    expect(addedAndDeleted[1]).toEqual({ id: '4', v: 40 })

    // Custom `reconcileItem` runs even when `prev` is empty (supports pointer rebinding).
    const bound = reconcileKeyedArray(
      [],
      [{ id: '1', v: 1 }],
      keyOf,
      (_prevItem, nextItem, multiplier: number) => ({
        ...nextItem,
        v: nextItem.v * multiplier,
      }),
      10,
    )
    expect(bound).toEqual([{ id: '1', v: 10 }])

    const emptyPrev: Row[] = []
    expect(reconcileKeyedArray(emptyPrev, [], keyOf)).toBe(emptyPrev)
    expect(reconcileKeyedArray(prev, [], keyOf)).toEqual([])
  })

  test('reconcileRecord preserves untouched values, handles deletion, and honors omitEmpty', () => {
    const a = { count: 1 }
    const b = { count: 2 }
    const prev: Record<string, { count: number }> = { a, b }

    expect(reconcileRecord(prev, { a: { count: 1 }, b: { count: 2 } })).toBe(
      prev,
    )

    // Deleting a key returns a new record reusing the surviving value reference.
    const deleted = reconcileRecord(prev, { a: { count: 1 } })
    expect(deleted).not.toBe(prev)
    expect(deleted?.a).toBe(a)
    expect(deleted && 'b' in deleted).toBe(false)

    // Partial update reuses untouched entry.
    const nextB = { count: 99 }
    const updated = reconcileRecord(prev, { a: { count: 1 }, b: nextB })
    expect(updated).not.toBe(prev)
    expect(updated?.a).toBe(a)
    expect(updated?.b).toBe(nextB)

    // `omitEmpty` collapses empty records to `undefined`.
    expect(reconcileRecord({}, {}, true)).toBeUndefined()
    expect(reconcileRecord(undefined, {}, true)).toBeUndefined()
    expect(reconcileRecord(prev, {}, true)).toBeUndefined()
    expect(reconcileRecord(prev, undefined, true)).toBeUndefined()
  })

  test('reconcileHerdrSnapshot + delta round-trip handles keyed reorder, delete, and optional record clearing', () => {
    const t1 = makeTerminal({ address: 't1', title: 'Alpha', turn: 1 })
    const t2 = makeTerminal({ address: 't2', title: 'Beta', turn: 2 })
    const t3 = makeTerminal({ address: 't3', title: 'Gamma', turn: 3 })
    const withTree = (snap: HerdrSnapshot): HerdrSnapshot => ({
      ...snap,
      sidebarTree: buildHerdrSidebarTree(snap),
    })

    const s1 = withTree(
      makeSnapshot({
        terminals: [t1, t2, t3],
        queues: {
          t1: [{ id: 'q1', text: 'hi', createdAt: 1, attachments: [] }],
        },
        ptyHeadroom: {
          limit: 512,
          used: 100,
          reserved: 50,
          remaining: 362,
          severity: 'ok',
        },
        error: 'transient',
      }),
    )

    // Reorder [t3, t1], delete t2, clear optional `queues` and `error`.
    const s2Raw = withTree(
      makeSnapshot({
        terminals: [structuredClone(t3), structuredClone(t1)],
        queues: {},
        ptyHeadroom: {
          limit: 512,
          used: 100,
          reserved: 50,
          remaining: 362,
          severity: 'ok',
        },
      }),
    )

    const reconciled = reconcileHerdrSnapshot(s1, s2Raw)
    expect(reconciled.terminals.map((t: HerdrTerminal) => t.address)).toEqual([
      't3',
      't1',
    ])
    expect(reconciled.terminals[0]).toBe(s1.terminals[2])
    expect(reconciled.terminals[1]).toBe(s1.terminals[0])
    expect(reconciled.ptyHeadroom).toBe(s1.ptyHeadroom)
    expect(reconciled.queues).toBeUndefined()
    expect(reconciled.error).toBeUndefined()

    const delta = diffHerdrSnapshot(s1, s2Raw)
    expect(delta).not.toBeNull()
    expect(delta?.lists?.terminals?.remove).toEqual(['t2'])
    expect(delta?.lists?.terminals?.order).toEqual(['t3', 't1'])
    expect(delta?.unset).toContain('queues')
    expect(delta?.unset).toContain('error')

    const applied = applyHerdrSnapshotDelta(s1, delta!)
    expect(applied).not.toBeNull()
    expect(applied!.terminals[0]).toBe(s1.terminals[2])
    expect(applied!.terminals[1]).toBe(s1.terminals[0])
    expect(applied!.queues).toBeUndefined()
    expect(applied!.error).toBeUndefined()
    expect(applied!.ptyHeadroom).toBe(s1.ptyHeadroom)
  })
})

describe('preload contract-proxy helpers', () => {
  test('createContractMethodProxy maps positional, pickFromLast, custom, and forwardParamsObject specs', async () => {
    const calls: unknown[] = []
    type Api = {
      ping(): Promise<string>
      setFlag(id: string, enabled?: boolean): Promise<string>
      save(
        input: { k: string },
        opts?: { verify?: boolean; ignored?: number },
      ): Promise<string>
      query(params?: { limit?: number }): Promise<string>
      custom(a: string, b: number): Promise<string>
    }
    const api = createContractMethodProxy<Api>(
      async (req) => {
        calls.push(req)
        return 'ok'
      },
      {
        ping: [],
        setFlag: ['id', 'enabled'],
        save: { args: ['input'], pickFromLast: ['verify'] },
        query: forwardParamsObject,
        custom: (a, b) => ({ a, doubled: Number(b) * 2 }),
      },
    )

    await api.ping()
    await api.setFlag('f1')
    await api.setFlag('f2', true)
    await api.save({ k: 'v' }, { verify: true, ignored: 9 })
    await api.save({ k: 'v2' })
    await api.query({ limit: 5 })
    await api.query(undefined)
    await api.custom('x', 3)

    expect(calls).toEqual([
      { method: 'ping' },
      { method: 'setFlag', id: 'f1' },
      { method: 'setFlag', id: 'f2', enabled: true },
      { method: 'save', input: { k: 'v' }, verify: true },
      { method: 'save', input: { k: 'v2' } },
      { method: 'query', limit: 5 },
      { method: 'query' },
      { method: 'custom', a: 'x', doubled: 6 },
    ])
  })

  test('createIpcEventSubscriber forwards payloads and removes listeners cleanly on unsubscribe', () => {
    const handlers = new Map<string, Set<(...args: unknown[]) => void>>()
    const fakeIpc = {
      on(channel: string, fn: (...args: unknown[]) => void) {
        const set = handlers.get(channel) ?? new Set()
        set.add(fn)
        handlers.set(channel, set)
      },
      off(channel: string, fn: (...args: unknown[]) => void) {
        handlers.get(channel)?.delete(fn)
      },
    }

    const received: number[] = []
    const subscribe = createIpcEventSubscriber<number>(fakeIpc, 'demo:event')
    const unsub = subscribe((n) => received.push(n))
    for (const fn of handlers.get('demo:event') ?? []) fn({}, 42)
    expect(received).toEqual([42])

    unsub()
    expect(handlers.get('demo:event')?.size ?? 0).toBe(0)
    for (const fn of handlers.get('demo:event') ?? []) fn({}, 99)
    expect(received).toEqual([42])
  })
})
