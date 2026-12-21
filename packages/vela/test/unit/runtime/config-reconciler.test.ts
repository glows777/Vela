import { expect, test } from 'bun:test'
import {
  createPeerConfigReconciler,
  diffPeerConfig,
  normalizePeerEffort,
  resolveCompatibleThinkingLevel,
} from '../../../src/driver/external/config-reconciler.ts'

test('PeerConfigReconciler normalizes Codex off->none (#936), skips unchanged diffs, and keeps observed strictly from confirmations (#887)', async () => {
  expect(normalizePeerEffort('codex', 'off')).toBe('none')
  expect(normalizePeerEffort('codex', 'high')).toBe('high')
  expect(normalizePeerEffort('claude-code', 'off')).toBe('off')

  expect(resolveCompatibleThinkingLevel('medium', ['low', 'high'], false)).toBe(
    'high',
  )
  expect(resolveCompatibleThinkingLevel('max', ['low', 'high'], false)).toBe(
    'high',
  )
  expect(() =>
    resolveCompatibleThinkingLevel('medium', ['low', 'high'], true),
  ).toThrow('Unsupported Codex effort')

  const reconciler = createPeerConfigReconciler('codex', {
    model: 'gpt-5',
    effort: 'none',
  })

  // Unchanged normalized effort ('off' == 'none') does not call apply (#887)
  let applyCalls = 0
  const skipped = await reconciler.reconcile(
    { model: 'gpt-5', effort: 'off' },
    async () => {
      applyCalls++
      return {}
    },
  )
  expect(skipped.changed).toBe(false)
  expect(applyCalls).toBe(0)
  expect(reconciler.desired.effort).toBe('off')

  // Failed apply must not mutate observed or desired (#887)
  await expect(
    reconciler.reconcile({ model: 'gpt-5-mini', effort: 'high' }, async () => {
      throw Error('rejected')
    }),
  ).rejects.toThrow('rejected')
  expect(reconciler.observed).toEqual({ model: 'gpt-5', effort: 'none' })
  expect(reconciler.desired.model).toBe('gpt-5')
  expect(reconciler.desired.effort).toBe('off')

  // Confirmed apply updates observed strictly from confirmation payload
  const applied = await reconciler.reconcile(
    { model: 'gpt-5-mini', effort: 'high' },
    async (diff) => {
      expect(diff).toEqual({ model: 'gpt-5-mini', effort: 'high' })
      return { model: 'gpt-5-mini', effort: 'high' }
    },
  )
  expect(applied.changed).toBe(true)
  expect(reconciler.observed).toEqual({ model: 'gpt-5-mini', effort: 'high' })

  expect(
    diffPeerConfig(
      { model: 'gpt-5-mini', effort: 'high', permissionMode: 'plan' },
      { model: 'gpt-5-mini', effort: 'high', permissionMode: 'default' },
      'claude-code',
    ),
  ).toEqual({ permissionMode: 'default' })
})

test('PeerConfigReconciler serializes config reconciliation with turn admission per peer (#900)', async () => {
  const reconciler = createPeerConfigReconciler('claude-code', {
    permissionMode: 'default',
  })
  const order: string[] = []
  const gate = Promise.withResolvers<void>()

  const updating = reconciler.reconcile(
    { permissionMode: 'plan' },
    async () => {
      order.push('reconcile:start')
      await gate.promise
      order.push('reconcile:end')
      return { permissionMode: 'plan' }
    },
  )

  expect(reconciler.reconciling).toBe(true)
  const admitting = reconciler.admitTurn(() => {
    order.push('turn:admitted')
    return 'ok'
  })

  await Promise.resolve()
  expect(order).toEqual(['reconcile:start'])

  gate.resolve()
  expect(await updating).toMatchObject({
    changed: true,
    observed: { permissionMode: 'plan' },
  })
  expect(await admitting).toBe('ok')
  expect(order).toEqual(['reconcile:start', 'reconcile:end', 'turn:admitted'])
  expect(reconciler.reconciling).toBe(false)
})

test('PeerConfigReconciler releases mutex cleanly for queued admitTurn when apply fails (#900, #887)', async () => {
  const reconciler = createPeerConfigReconciler('codex', {
    model: 'm1',
    effort: 'low',
  })
  const order: string[] = []
  const gate = Promise.withResolvers<void>()

  const failed = reconciler
    .reconcile({ model: 'm2' }, async () => {
      order.push('reconcile:start')
      await gate.promise
      order.push('reconcile:throw')
      throw new Error('apply failed')
    })
    .catch((err: Error) => {
      order.push(`reconcile:caught:${err.message}`)
    })

  const turn = reconciler.admitTurn(() => {
    order.push('turn:admitted')
    return 'turn-ok'
  })

  gate.resolve()
  await failed
  expect(await turn).toBe('turn-ok')
  expect(order).toEqual([
    'reconcile:start',
    'reconcile:throw',
    'turn:admitted',
    'reconcile:caught:apply failed',
  ])
  expect(reconciler.reconciling).toBe(false)
  expect(reconciler.observed).toEqual({ model: 'm1', effort: 'low' })
})
