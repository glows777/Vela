import { lstatSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { assertSocketOwnership } from '../../packages/vela/src/daemon/paths.ts'
import {
  isPidAlive,
  readPidRecord,
  verifyDaemonIdentity,
} from '../../packages/vela/src/daemon/probe.ts'
import {
  createNdjsonParser,
  type DaemonHello,
  encodeWireLine,
} from '../../packages/vela/src/daemon/protocol.ts'

// Recovery must never reconnect between checking the identity and requesting
// shutdown. A replacement may bind the same path immediately after hello.
export async function recoverDaemon(expected: DaemonHello) {
  const { agentDir, socketPath, pid, instanceId } = expected
  assertSocketOwnership(socketPath)
  const socket = createConnection(socketPath)
  try {
    await new Promise<void>((resolve, reject) => {
      let verified = false
      socket.setTimeout(1500, () => reject(Error(`Timeout at ${socketPath}`)))
      socket.once('error', reject)
      socket.once('close', () => {
        if (verified) resolve()
        else reject(Error(`Closed before handshake at ${socketPath}`))
      })
      socket.once('connect', () =>
        socket.write(
          encodeWireLine({ type: 'req', id: 1, method: 'daemon.hello' }),
        ),
      )
      socket.on(
        'data',
        createNdjsonParser(
          (msg) => {
            if (msg.type !== 'res') return
            if (!msg.ok)
              return reject(Error(`Failed daemon RPC at ${socketPath}`))
            if (verified && msg.id === 2) return resolve()
            if (verified || msg.id !== 1) return
            try {
              const hello = msg.result as DaemonHello
              verifyDaemonIdentity(hello, agentDir, socketPath)
              const record = readPidRecord(join(agentDir, 'daemon.pid'))
              if (
                hello.pid !== pid ||
                hello.instanceId !== instanceId ||
                hello.environment !== expected.environment ||
                hello.startedAt !== expected.startedAt ||
                record?.pid !== pid ||
                record.instanceId !== instanceId ||
                record.socketPath !== socketPath
              )
                throw Error(`Changed daemon identity at ${socketPath}`)
              verified = true
              socket.write(
                encodeWireLine({ type: 'req', id: 2, method: 'daemon.stop' }),
              )
            } catch (error) {
              reject(error)
            }
          },
          (error) => {
            reject(error)
            return false
          },
        ),
      )
    })
  } finally {
    socket.destroy()
  }
  const deadline = Date.now() + 3000
  while (isPidAlive(pid) && Date.now() < deadline) await Bun.sleep(25)
  if (isPidAlive(pid) || lstatSync(socketPath, { throwIfNoEntry: false }))
    throw Error(`Daemon ${instanceId} still present at ${socketPath}`)
}
