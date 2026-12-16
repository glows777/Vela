import { mock } from 'bun:test'
import { startDaemon, startDaemonServer } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'

// Only this child needs Electron's main-process exports. The renderer tests
// require the real package in the parent to locate the Electron executable.
mock.module('electron', () => ({
  app: {},
  BrowserWindow: {},
  dialog: {},
  powerMonitor: { on: () => {}, off: () => {} },
}))
const { createManagedDaemonClient } = await import(
  '../../src/main/runtime-connection.ts'
)

const agentDir = process.env.VELA_DIR
if (!agentDir) throw new Error('Expected a disposable VELA_DIR')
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
    const { messages } = await next.sessions.messages({ sessionId: id })
    console.log(
      JSON.stringify({
        reconnected: next !== first,
        messages: messages.map((message) => message.text),
        original: daemon.hello,
        running: await startDaemon({ agentDir }),
      }),
    )
  } finally {
    await client.dispose()
  }
} finally {
  await daemon.close()
}
