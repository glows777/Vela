import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VelaExtension } from '../../../packages/vela/src/driver/extensions/types.ts'
import {
  createTestVela,
  fauxHang,
  fauxText,
} from '../../../packages/vela/src/testing/core/index.ts'

// Each start mode reaches a crash point and waits for the parent's SIGKILL:
// - `start`: the user message is committed, then `before_agent_start` hangs before its note commits.
// - `start-empty`: an empty prompt (no user message), the note commits, then the model request hangs.
// `resume` reopens the same database and sends a normal follow-up, which first finishes the interrupted run.
const [cwd, mode] = process.argv.slice(2) as [string, string]
const ready = join(cwd, 'crash-ready')
let transformedEmptyOnce = false
const note: VelaExtension = (api) => {
  api.on('input', (event) => {
    if (mode === 'start-transformed' && event.text === 'ORIGINAL_TEXT') {
      return { action: 'transform', text: 'TRANSFORMED_TEXT' }
    }
    if (
      mode === 'start-transformed-empty' &&
      !transformedEmptyOnce &&
      event.text === 'ORIGINAL_TEXT'
    ) {
      transformedEmptyOnce = true
      return { action: 'transform', text: '' }
    }
    return undefined
  })
  api.on('before_agent_start', async (event) => {
    if (
      mode === 'start' ||
      mode === 'start-transformed' ||
      mode === 'start-transformed-empty'
    ) {
      writeFileSync(ready, '')
      await new Promise(() => {})
    }
    const content =
      event.prompt === 'TRANSFORMED_TEXT' ||
      event.prompt === 'ORIGINAL_TEXT' ||
      event.prompt === ''
        ? `NOTE:${event.prompt}`
        : 'HOOK_NOTE'
    return {
      message: { customType: 'probe', content, display: false },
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
    mode === 'start' ||
    mode === 'start-transformed' ||
    mode === 'start-transformed-empty'
      ? []
      : mode === 'start-empty'
        ? [
            () => {
              writeFileSync(ready, '')
              return fauxHang()
            },
          ]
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
  if (mode === 'resume') {
    await t.runtime.ready()
    await t.ready()
    await t.run('Anything else?')
    console.log('RECOVERED')
  } else {
    void t.run(
      mode === 'start'
        ? 'Answer once'
        : mode === 'start-transformed' || mode === 'start-transformed-empty'
          ? 'ORIGINAL_TEXT'
          : '',
    )
    while (!existsSync(ready)) await Bun.sleep(5)
    console.log('CRASH_READY')
    await new Promise(() => {})
  }
} finally {
  clearInterval(keepAlive)
  await t.cleanup({ keepDir: true })
}
