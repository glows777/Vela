import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { entryEnvironment } from '../../../src/shared/environment.ts'
import {
  cancelUpdate,
  readUpdate,
  runUpdate,
  type UpdatePlan,
} from '../../../src/updates/coordinator.ts'

function journalDbPath(): string {
  const home =
    entryEnvironment && entryEnvironment.name !== 'Vela'
      ? entryEnvironment.agentDir
      : homedir()
  const dir = join(home, '.local', 'state', 'vela', 'updates')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, 'operations.db')
}

function makePlan(
  overrides: Partial<UpdatePlan> & { versionRef?: { current: string } } = {},
): UpdatePlan {
  const versionRef = overrides.versionRef ?? { current: '1.0.0' }
  return {
    installationId: `install-${crypto.randomUUID()}`,
    candidateId: 'sha256-candidate-a',
    fromVersion: '1.0.0',
    targetVersion: '1.1.0',
    async verify() {},
    async install() {
      versionRef.current = '1.1.0'
    },
    async installedVersion() {
      return versionRef.current
    },
    ...overrides,
  }
}

test('runUpdate completes verify -> beforeStop -> install -> verifyTarget and persists receipt', async () => {
  const order: string[] = []
  const versionRef = { current: '1.0.0' }
  const plan = makePlan({
    versionRef,
    async verify() {
      order.push('verify')
    },
    async beforeStop() {
      order.push('beforeStop')
    },
    async install() {
      order.push('install')
      versionRef.current = '1.1.0'
    },
    async isTargetInstalled() {
      order.push('isTargetInstalled')
      return versionRef.current === '1.1.0'
    },
  })

  const status = await runUpdate(plan)
  expect(order).toEqual([
    'verify',
    'beforeStop',
    'install',
    'isTargetInstalled',
  ])
  expect(status).toMatchObject({
    installationId: plan.installationId,
    candidateId: plan.candidateId,
    targetVersion: '1.1.0',
    phase: 'completed',
    installed: '1.1.0',
  })
  expect(readUpdate(plan.installationId)).toMatchObject({
    id: status.id,
    phase: 'completed',
    installed: '1.1.0',
  })
})

test('runUpdate aborts before beforeStop when installed version changed underneath', async () => {
  let touched = false
  const plan = makePlan({
    versionRef: { current: '1.0.9' },
    async beforeStop() {
      touched = true
    },
    async install() {
      touched = true
    },
  })

  const status = await runUpdate(plan)
  expect(status.phase).toBe('failed')
  expect(status.message).toContain('installed version changed')
  expect(status.intervention).toBeUndefined()
  expect(touched).toBe(false)
})

test('cancelUpdate during waiting cancels cleanly before install runs', async () => {
  let installed = false
  const plan = makePlan({
    async beforeStop() {
      const current = readUpdate(plan.installationId)
      expect(current?.phase).toBe('waiting')
      expect(cancelUpdate(plan.installationId, current!.id)).toBe(true)
    },
    async install() {
      installed = true
    },
  })

  const status = await runUpdate(plan)
  expect(status.phase).toBe('cancelled')
  expect(installed).toBe(false)
  expect(cancelUpdate(plan.installationId, status.id)).toBe(false)
})

test('runUpdate rolls back on install failure and sets intervention when rollback fails', async () => {
  const versionRef = { current: '1.0.0' }
  const restoredPlan = makePlan({
    versionRef,
    async install() {
      versionRef.current = '1.1.0-partial'
      throw new Error('disk full')
    },
    async rollback() {
      versionRef.current = '1.0.0'
    },
  })
  const restored = await runUpdate(restoredPlan)
  expect(restored.phase).toBe('failed')
  expect(restored.message).toContain('disk full')
  expect(restored.message).toContain('Previous installation restored.')
  expect(restored.installed).toBe('1.0.0')
  expect(restored.intervention).toBeUndefined()

  const brokenRef = { current: '1.0.0' }
  const brokenPlan = makePlan({
    versionRef: brokenRef,
    async install() {
      brokenRef.current = '1.1.0-partial'
      throw new Error('swap failed')
    },
    async rollback() {
      throw new Error('backup missing')
    },
  })
  const broken = await runUpdate(brokenPlan)
  expect(broken.phase).toBe('failed')
  expect(broken.message).toContain('Cannot restore previous installation')
  expect(broken.intervention).toContain('reinstall')
})

test('runUpdate deduplicates active live claims, rejects conflicting versions, and recovers dead workers', async () => {
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const versionRef = { current: '1.0.0' }
  const plan = makePlan({
    versionRef,
    async beforeStop() {
      entered.resolve()
      await gate.promise
    },
  })

  const firstRun = runUpdate(plan)
  await entered.promise
  const dup = await runUpdate(plan)
  expect(dup.phase).toBe('waiting')
  await expect(
    runUpdate({ ...plan, candidateId: 'different-candidate' }),
  ).rejects.toThrow('Another version is being installed')
  gate.resolve()
  expect((await firstRun).phase).toBe('completed')

  // Simulate a dead worker interrupted mid-install (using a verified dead PID).
  const dead = Bun.spawn([process.execPath, '-e', 'process.exit(0)'])
  await dead.exited
  const deadId = `install-dead-${crypto.randomUUID()}`
  const db = new DatabaseSync(journalDbPath())
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS operations (installation TEXT PRIMARY KEY, data TEXT NOT NULL);',
    )
    // Include legacy fields (`running`) to prove backward-compatible parsing of v0.17.6 receipts.
    db.prepare('INSERT OR REPLACE INTO operations VALUES (?, ?)').run(
      deadId,
      JSON.stringify({
        id: 'legacy-op-1',
        installationId: deadId,
        candidateId: 'sha256-dead',
        fromVersion: '1.0.0',
        targetVersion: '1.1.0',
        phase: 'installing',
        message: 'Installing',
        pid: dead.pid,
        cancel: false,
        running: ['/tmp/legacy-daemon'],
      }),
    )
  } finally {
    db.close()
  }

  expect(readUpdate(deadId)).toMatchObject({
    id: 'legacy-op-1',
    phase: 'interrupted',
  })

  await expect(
    runUpdate(
      makePlan({
        installationId: deadId,
        candidateId: 'sha256-other',
      }),
    ),
  ).rejects.toThrow('Reconcile the interrupted release')

  const recovered = await runUpdate(
    makePlan({
      installationId: deadId,
      candidateId: 'sha256-dead',
      versionRef: { current: '1.1.0' },
      async install() {
        throw new Error('must not reinstall during recovery verification')
      },
    }),
  )
  expect(recovered.phase).toBe('completed')
  expect(recovered.installed).toBe('1.1.0')
})
