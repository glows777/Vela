import { expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDaemon, startDaemonServer } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'

mock.module('electron', () => ({ app: {}, BrowserWindow: {}, dialog: {} }))
const { createManagedDaemonClient } = await import(
  '../src/main/runtime-connection.ts'
)

test('Desktop startup and reconnect keep a compatible daemon and recover its messages', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-desktop-ipc-'))
  const before = {
    VELA_DIR: process.env.VELA_DIR,
    VELA_DAEMON_SOCKET: process.env.VELA_DAEMON_SOCKET,
  }
  process.env.VELA_DIR = agentDir
  delete process.env.VELA_DAEMON_SOCKET
  try {
    const daemon = await startDaemonServer({
      agentDir,
      hostEnv: {},
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
      appVersion: '0.12.1',
      defaultModel: createFauxModel({ responses: [fauxText('Saved reply')] }),
    })
    try {
      const client = await createManagedDaemonClient(
        () => {},
        () => {},
      )
      try {
        const first = client.runtime()
        const { id } = await first.sessions.create({})
        await first.dispose()
        await daemon.runtime.prompt(id, { text: 'While disconnected' })
        await daemon.runtime.waitForIdle(id)
        const next = await client.reconnect({ force: true })
        expect(next).not.toBe(first)
        const { messages } = await next.sessions.messages({ sessionId: id })
        expect(messages.map((message) => message.text)).toContain('Saved reply')
        expect(await startDaemon({ agentDir })).toEqual(daemon.hello)
      } finally {
        await client.dispose()
      }
    } finally {
      await daemon.close()
    }
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(agentDir, { recursive: true, force: true })
  }
})
