import type { Server } from 'node:net'
import type { ConnectedClient } from './server-handlers.ts'

export const DAEMON_SHUTDOWN_DEADLINE_MS = 30_000
const CLIENT_DRAIN_GRACE_MS = 50

export function abortClientOps(
  client: ConnectedClient,
  reason: string,
  clear = false,
): void {
  const err = new DOMException(reason, 'AbortError')
  for (const active of client.activeLogins.values()) {
    active.controller.abort(err)
    if (clear) {
      for (const pending of [...active.prompts.values()]) {
        pending.reject(new Error(reason))
      }
      active.prompts.clear()
    }
  }
  for (const ctrl of client.activeLogouts.values()) ctrl.abort(err)
  for (const ctrl of client.activeDiscoveries.values()) ctrl.abort(err)
  if (clear) {
    client.activeLogins.clear()
    client.activeLogouts.clear()
    client.activeDiscoveries.clear()
  }
}

function drainClient(client: ConnectedClient): Promise<void> {
  return new Promise<void>((resolve) => {
    if (client.socket.destroyed || !client.socket.writable) {
      client.socket.destroy()
      resolve()
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      client.socket.off('close', finish)
      client.socket.destroy()
      resolve()
    }
    const timer = setTimeout(finish, CLIENT_DRAIN_GRACE_MS)
    timer.unref?.()
    client.socket.once('close', finish)
    client.socket.end(finish)
  })
}

export async function closeIpcServer(
  server: Server,
  clients: Set<ConnectedClient>,
  sessionOverrideOwners: Map<string, ConnectedClient>,
): Promise<void> {
  const serverClosed = server.listening
    ? new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    : Promise.resolve()
  const snapshotClients = [...clients]
  clients.clear()
  sessionOverrideOwners.clear()
  for (const client of snapshotClients) {
    client.disconnected = true
    abortClientOps(client, 'Daemon closing')
  }
  await Promise.all(snapshotClients.map(drainClient))
  await serverClosed
}

export async function stopQuietly(
  fn: () => Promise<unknown> | undefined,
): Promise<void> {
  try {
    await fn()
  } catch {}
}

export async function withShutdownDeadline(
  work: Promise<void>,
  deadlineMs: number,
  onTimeout: () => Error | undefined,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          void work.catch(() => {})
          const error = onTimeout()
          if (error) reject(error)
          else resolve()
        }, deadlineMs)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
