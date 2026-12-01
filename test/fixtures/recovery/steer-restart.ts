import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { BlobStore } from '../../../packages/vela/src/runtime/blobs.ts'
import {
  createTestVela,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../packages/vela/src/testing/core/index.ts'

// Start modes reach a deterministic crash point and wait for the parent's SIGKILL:
// - `start-ack-kill`: steer() resolves while the model request hangs, before step consumption.
// - `start-consumed-kill`: steer() is consumed into the transcript and sent in request 2, which hangs.
// - `start-stop-kill`: steer() resolves, then stop() aborts the run and settles before SIGKILL.
// - `start-image-unacked-kill`: image steer inserts the pending row, then stalls inside BlobStore.storeInbound before steer() resolves.
// `resume` reopens the same database, runs startup recovery, and waits for idle.
const [cwd, mode] = process.argv.slice(2) as [string, string]
const ready = join(cwd, 'crash-ready')
const requestsLog = join(cwd, 'resume-requests.jsonl')
const origStoreInbound = BlobStore.prototype.storeInbound

if (mode === 'start-image-unacked-kill') {
  BlobStore.prototype.storeInbound = async () => {
    writeFileSync(ready, '')
    return await new Promise<never>(() => {})
  }
}

const t = createTestVela({
  cwd,
  allowPendingResponses: true,
  dataDir: join(cwd, 'agent'),
  sessionId: 'steer-restart',
  files: { 'a.txt': 'file body' },
  responses:
    mode === 'start-consumed-kill'
      ? [
          () => {
            void t.runtime.steer(t.sessionId, 'STEER_CONSUMED')
            return fauxToolCall('read', { path: 'a.txt' })
          },
          (request) => {
            writeFileSync(
              join(cwd, 'consumed-request.json'),
              JSON.stringify(request),
            )
            writeFileSync(ready, '')
            return fauxHang('hanging after consume')
          },
        ]
      : mode === 'resume' || mode === 'resume-prompt'
        ? [
            (request) => {
              appendFileSync(requestsLog, `${JSON.stringify(request)}\n`)
              return fauxText('Settled 1')
            },
            (request) => {
              appendFileSync(requestsLog, `${JSON.stringify(request)}\n`)
              return fauxText('Settled 2')
            },
          ]
        : [
            () => {
              writeFileSync(join(cwd, 'stream-started'), '')
              return fauxHang('hanging on first request')
            },
          ],
})

const keepAlive = setInterval(() => {}, 1000)
try {
  if (mode === 'resume' || mode === 'resume-prompt') {
    await t.ready()
    if (mode === 'resume') {
      await t.runtime.recover()
      await t.runtime.waitForIdle(t.sessionId)
    } else {
      await t.run('New prompt after unacked crash')
    }
    const snap = await t.runtime.sessions.inspect(t.sessionId, {
      includeEntries: true,
    })
    await t.refreshMessages()
    writeFileSync(
      join(cwd, 'resume-result.json'),
      JSON.stringify({
        queuedSteering: snap.queuedSteering,
        messages: t.messages,
        callCount: t.model.calls.length,
      }),
    )
    console.log('RECOVERED')
  } else if (mode === 'start-ack-kill') {
    void t.run('First question')
    while (!existsSync(join(cwd, 'stream-started'))) await Bun.sleep(5)
    while (!t.streamedText()) await Bun.sleep(5)
    await t.runtime.steer(t.sessionId, 'STEER_BEFORE_KILL')
    console.log('CRASH_READY')
    await new Promise(() => {})
  } else if (mode === 'start-consumed-kill') {
    void t.run('Read file first')
    while (!existsSync(ready)) await Bun.sleep(5)
    console.log('CRASH_READY')
    await new Promise(() => {})
  } else if (mode === 'start-stop-kill') {
    const running = t.run('Think slowly')
    while (!existsSync(join(cwd, 'stream-started'))) await Bun.sleep(5)
    while (!t.streamedText()) await Bun.sleep(5)
    await t.runtime.steer(t.sessionId, 'STEER_AFTER_STOP')
    await t.runtime.stop(t.sessionId)
    await running
    console.log('CRASH_READY')
    await new Promise(() => {})
  } else if (mode === 'start-image-unacked-kill') {
    void t.run('Wait for image steer')
    while (!existsSync(join(cwd, 'stream-started'))) await Bun.sleep(5)
    while (!t.streamedText()) await Bun.sleep(5)
    const imgData = readFileSync(
      new URL('../images/blue.png', import.meta.url),
    ).toString('base64')
    void t.runtime.steer(t.sessionId, 'IMAGE_UNACKED', [
      { data: imgData, mimeType: 'image/png' },
    ])
    while (!existsSync(ready)) await Bun.sleep(5)
    console.log('CRASH_READY')
    await new Promise(() => {})
  } else {
    throw new Error(`Unknown mode: ${mode}`)
  }
} finally {
  BlobStore.prototype.storeInbound = origStoreInbound
  clearInterval(keepAlive)
  await t.cleanup({ keepDir: true })
}
