import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readOwnerRecord } from '../daemon/owner-lock.ts'
import { daemonOwnerLockPath } from '../daemon/paths.ts'
import { isPidAlive, rpcOnce, sleep } from '../daemon/probe.ts'
import {
  DAEMON_PROTOCOL_VERSION,
  type DaemonHello,
} from '../daemon/protocol.ts'
import type { UpdateReceipt } from '../daemon/update-fence.ts'
import { SCHEMA_VERSION } from '../db/schema.ts'
import { openDatabase } from '../db/sqlite.ts'
import { canonicalLocalPath } from '../db/trust.ts'
import { errorMessage } from '../shared/logger.ts'
import { record } from './operation.ts'

export interface UpdateService {
  agentDir: string
  socketPath: string
  installationId: string
  manager: 'vela' | 'external'
  running: boolean
  hello?: DaemonHello
}

function verifyHello(
  service: UpdateService,
  hello: DaemonHello,
  version: string,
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
    hello.protocolVersion !== DAEMON_PROTOCOL_VERSION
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
      verifyHello(s, s.hello, recover ? s.hello.appVersion : op.fromVersion)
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

export async function ready(
  s: UpdateService,
  op: UpdateReceipt,
  version: string,
  timeout: number,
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
      verifyHello(s, r.hello, version)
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
