import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { InstallationService as UpdateService } from '../daemon/installation-registry.ts'
import { readOwnerRecord } from '../daemon/owner-lock.ts'
import { daemonOwnerLockPath, resolveDaemonPaths } from '../daemon/paths.ts'
import {
  isPidAlive,
  probeDaemonHello,
  readPidRecord,
  rpcOnce,
  sleep,
} from '../daemon/probe.ts'
import {
  DAEMON_PROTOCOL_VERSION,
  type DaemonHello,
} from '../daemon/protocol.ts'
import { fencedInstance, type UpdateReceipt } from '../daemon/update-fence.ts'
import { SCHEMA_VERSION } from '../db/schema.ts'
import { openDatabase } from '../db/sqlite.ts'
import { canonicalLocalPath } from '../db/trust.ts'
import { errorMessage } from '../shared/logger.ts'
import { record } from './operation.ts'

export type { UpdateService }

// In-place updates across protocol bumps rely on wire compatibility of the
// minimal NDJSON control plane (daemon.hello, update.*, daemon.stop) while
// pinning hello.protocolVersion to the verified expected protocol version.
function verifyHello(
  service: UpdateService,
  hello: DaemonHello,
  version: string,
  protocolVersion = DAEMON_PROTOCOL_VERSION,
) {
  const owner = readOwnerRecord(daemonOwnerLockPath(service.agentDir))
  if (
    !hello.instanceId ||
    hello.instanceId !== owner?.instanceId ||
    hello.pid !== owner.pid ||
    !isPidAlive(hello.pid) ||
    hello.agentDir !== service.agentDir ||
    hello.socketPath !== service.socketPath ||
    hello.appVersion !== version ||
    hello.protocolVersion !== protocolVersion
  )
    throw Error(
      `Cannot verify daemon identity or version for ${service.agentDir}`,
    )
}

export function assertStopped(service: UpdateService) {
  const path = daemonOwnerLockPath(service.agentDir)
  const owner = readOwnerRecord(path)
  if (
    (service.hello && isPidAlive(service.hello.pid)) ||
    (existsSync(path) && (!owner?.pid || isPidAlive(owner.pid)))
  )
    throw Error(`Cannot confirm daemon exit for ${service.agentDir}`)
}

export function validate(
  services: UpdateService[],
  op: UpdateReceipt,
  recover: boolean,
  expected: { version?: string; protocolVersion?: number } = {},
) {
  const seen = new Set<string>()
  for (const s of services) {
    if (
      s.manager !== 'vela' ||
      s.installationId !== op.installationId ||
      !s.socketPath ||
      !s.agentDir ||
      canonicalLocalPath(s.agentDir) !== s.agentDir ||
      seen.has(s.agentDir) ||
      typeof s.running !== 'boolean' ||
      s.running !== !!s.hello
    )
      throw Error(`Ambiguous or externally managed service at ${s.agentDir}`)
    seen.add(s.agentDir)
    if (s.hello)
      verifyHello(
        s,
        s.hello,
        expected.version ?? op.fromVersion,
        expected.protocolVersion ?? DAEMON_PROTOCOL_VERSION,
      )
    else assertStopped(s)
  }
  if (recover && op.previous.some((dir) => !seen.has(dir)))
    throw Error('Missing service in verified recovery inventory')
}

// Never open a writable Vela connection or apply migrations from the updater.
export function checkRollback(
  services: UpdateService[],
  requireDatabase = false,
) {
  for (const s of services) {
    assertStopped(s)
    const path = join(s.agentDir, 'vela.db')
    if (!existsSync(path) && !s.running && !requireDatabase) continue
    openDatabase({ path, readonly: true, mustExist: true }).close()
  }
}

function call<T>(s: UpdateService, id: string, action: string) {
  return rpcOnce<T>(
    s.socketPath,
    `update.${action}`,
    { id, instance: s.hello?.instanceId },
    3000,
  )
}

export async function release(services: UpdateService[], id: string) {
  await Promise.all(services.map((s) => call(s, id, 'release')))
}

export async function drain(
  services: UpdateService[],
  op: UpdateReceipt,
  waitMs: number,
  pollMs: number,
) {
  const deadline = Date.now() + waitMs
  for (;;) {
    const held: UpdateService[] = []
    let waiting = ''
    try {
      for (const s of services) {
        held.push(s)
        const reply = await call<{
          prepared: boolean
          busy?: string
          channels: string[]
          webhooks: boolean
        }>(s, op.id, 'prepare')
        if (reply.busy) {
          waiting = `${s.agentDir}: ${reply.busy}`
          break
        }
        if (
          reply.prepared !== true ||
          !Array.isArray(reply.channels) ||
          typeof reply.webhooks !== 'boolean'
        )
          throw Error('Daemon does not support safe updates')
        op.required[s.agentDir] = {
          pid: s.hello!.pid,
          channels: reply.channels,
          webhooks: reply.webhooks,
        }
      }
      if (!waiting) return
    } finally {
      if (waiting) await release(held, op.id)
    }
    if (Date.now() >= deadline)
      throw Error(`Update deferred while busy at ${waiting}`)
    record(op, 'waiting', waiting)
    await sleep(pollMs)
  }
}

export async function stopIdle(
  s: UpdateService,
  op: UpdateReceipt,
  timeout: number,
) {
  const deadline = Date.now() + timeout
  for (;;) {
    const reply = await call<{ stopping: boolean; busy?: string }>(
      s,
      op.id,
      'stop',
    )
    if (reply.stopping === true) break
    if (!reply.busy || Date.now() >= deadline)
      throw Error(
        `Unable to stop ${s.agentDir}: ${reply.busy ?? 'unknown state'}`,
      )
    await sleep(50)
  }
  while (isPidAlive(s.hello!.pid)) {
    if (Date.now() >= deadline)
      throw Error(
        `Still waiting for PID ${s.hello!.pid} to exit. Installation deferred.`,
      )
    await sleep(50)
  }
  assertStopped(s)
}

async function stopReplacement(
  s: UpdateService,
  op: UpdateReceipt,
  timeout: number,
) {
  const ownerPath = daemonOwnerLockPath(s.agentDir)
  const pidPath = resolveDaemonPaths(s.agentDir, s.socketPath).pidPath
  const started = Date.now()
  const deadline = started + timeout
  const unverifiedDeadline = started + Math.min(timeout, 1000)
  const gracefulMs =
    timeout > 2000 ? Math.min(timeout - 2000, 5000) : Math.floor(timeout * 0.7)
  let stopRequested = false
  let signalled = false
  let matchedInstance: string | undefined
  const clearStalePid = () => {
    if (
      matchedInstance &&
      readPidRecord(pidPath)?.instanceId === matchedInstance
    ) {
      rmSync(pidPath, { force: true })
    }
  }
  for (;;) {
    if (!existsSync(ownerPath)) {
      clearStalePid()
      return
    }
    const owner = readOwnerRecord(ownerPath)
    if (!owner?.pid) {
      if (Date.now() >= unverifiedDeadline)
        throw Error(`Cannot confirm daemon exit for ${s.agentDir}`)
      await sleep(50)
      continue
    }
    if (!isPidAlive(owner.pid)) {
      clearStalePid()
      return
    }
    const instance = fencedInstance(s.agentDir, op.id)
    if (owner.instanceId && instance === owner.instanceId) {
      matchedInstance = instance
      const remaining = Math.max(1, deadline - Date.now())
      if (!stopRequested) {
        const hello = await probeDaemonHello(
          s.socketPath,
          Math.min(500, remaining),
        )
        if (hello?.instanceId === instance && hello.pid === owner.pid) {
          stopRequested = true
          await rpcOnce(
            s.socketPath,
            'daemon.stop',
            undefined,
            Math.min(5000, remaining),
          ).catch(() => {
            // The daemon may exit before acknowledging the stop request.
          })
        }
      }
      if (!existsSync(ownerPath) || !isPidAlive(owner.pid)) {
        clearStalePid()
        return
      }
      if (Date.now() >= deadline)
        throw Error(`Cannot confirm daemon exit for ${s.agentDir}`)
      const waitBeforeSignal = stopRequested
        ? gracefulMs
        : Math.min(timeout, 500)
      if (!signalled && Date.now() - started >= waitBeforeSignal) {
        const latest = readOwnerRecord(ownerPath)
        if (
          latest?.pid === owner.pid &&
          latest.instanceId === instance &&
          owner.pid !== process.pid
        ) {
          try {
            process.kill(owner.pid, 'SIGTERM')
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
          }
          signalled = true
        }
      }
      await sleep(50)
      continue
    }
    if (Date.now() >= unverifiedDeadline)
      throw Error(
        `Cannot stop unverified daemon owner (pid ${owner.pid}) at ${s.agentDir}`,
      )
    await sleep(50)
  }
}

export async function stopReplacements(
  services: UpdateService[],
  op: UpdateReceipt,
  timeout: number,
) {
  const errors: string[] = []
  for (const s of services) {
    try {
      await stopReplacement(s, op, timeout)
      op.running = op.running.filter((dir) => dir !== s.agentDir)
    } catch (error) {
      errors.push(errorMessage(error))
    }
  }
  if (errors.length) throw Error(errors.join(', '))
}

export async function ready(
  s: UpdateService,
  op: UpdateReceipt,
  version: string,
  timeout: number,
  protocolVersion = DAEMON_PROTOCOL_VERSION,
) {
  const deadline = Date.now() + timeout
  const required = op.required[s.agentDir]
  if (!required) throw Error(`Missing readiness requirements for ${s.agentDir}`)
  for (;;) {
    try {
      const r = await call<{
        ready: boolean
        reason?: string
        hello: DaemonHello
        schema: number
        channels: string[]
        webhooks: boolean
      }>(s, op.id, 'ready')
      if (r.ready !== true) throw Error(r.reason ?? 'Service is starting')
      verifyHello(s, r.hello, version, protocolVersion)
      if (
        !Number.isInteger(r.schema) ||
        r.schema < SCHEMA_VERSION ||
        required.channels.some((c) => !r.channels.includes(c)) ||
        (required.webhooks && !r.webhooks)
      )
        throw Error('Database or configured channels are not ready')
      return
    } catch (error) {
      if (Date.now() >= deadline)
        throw Error(
          `Service not ready at ${s.agentDir}: ${errorMessage(error)}`,
        )
      await sleep(100)
    }
  }
}
