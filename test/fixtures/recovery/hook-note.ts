import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VelaExtension } from '../../../packages/vela/src/driver/extensions/types.ts'
import {
  createTestVela,
  fauxText,
} from '../../../packages/vela/src/testing/core/index.ts'

// `start` commits the user message, then hangs inside `before_agent_start` so the parent can SIGKILL
// before the hook's note commits. `resume` reopens the same database and sends a normal follow-up,
// which first finishes the interrupted run.
const [cwd, mode] = process.argv.slice(2) as [string, string]
const note: VelaExtension = (api) => {
  api.on('before_agent_start', async () => {
    if (mode === 'start') {
      writeFileSync(join(cwd, 'hook-entered'), '')
      await new Promise(() => {})
    }
    return {
      message: { customType: 'probe', content: 'HOOK_NOTE', display: false },
    }
  })
}
const t = createTestVela({
  cwd,
  allowPendingResponses: true,
  dataDir: join(cwd, 'agent'),
  sessionId: 'hook-note',
  extensions: [note],
  responses:
    mode === 'start'
      ? []
      : [
          (request) => {
            writeFileSync(join(cwd, 'request.json'), JSON.stringify(request))
            return fauxText('Interrupted run settled')
          },
          fauxText('Follow-up answered'),
        ],
})
const keepAlive = setInterval(() => {}, 1000)
try {
  if (mode === 'start') {
    void t.run('Answer once')
    while (!existsSync(join(cwd, 'hook-entered'))) await Bun.sleep(5)
    console.log('CRASH_READY')
    await new Promise(() => {})
  } else {
    await t.runtime.ready()
    await t.ready()
    await t.run('Anything else?')
    console.log('RECOVERED')
  }
} finally {
  clearInterval(keepAlive)
  await t.cleanup({ keepDir: true })
}
