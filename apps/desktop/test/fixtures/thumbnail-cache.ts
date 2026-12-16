import { mock } from 'bun:test'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'

let resizeCount = 0
let resizedByteSize = 64

mock.module('electron', () => ({
  nativeImage: {
    createFromBuffer(bytes: Buffer) {
      const width = bytes.readUInt32BE(16)
      const height = bytes.readUInt32BE(20)
      return {
        isEmpty: () => false,
        getSize: () => ({ width, height }),
        resize() {
          resizeCount += 1
          const tag = createHash('sha256')
            .update(bytes)
            .digest('hex')
            .slice(0, 8)
          const payload = 'A'.repeat(resizedByteSize)
          return {
            toDataURL: () => `data:image/png;base64,thumb_${tag}_${payload}`,
          }
        },
      }
    },
  },
}))

const { readImage } = await import('../../src/main/image-thumbnails.ts')

function makePng(width: number, height: number, seed: number): Buffer {
  const buf = Buffer.alloc(36, 0)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf.writeUInt32BE(seed, 32)
  return buf
}

function makeRuntime(
  blobs: Map<
    string,
    { bytes: Buffer; direction: 'inbound' | 'outbound'; sessionId?: string }
  >,
) {
  const listeners = new Set<(event: RuntimeEvent) => void>()
  const reads: string[] = []
  let activeBranch = true
  let navigateDuringRead = false
  let currentRowBlob = 'b0'
  let role: 'user' | 'assistant' = 'user'
  const navigate = () => {
    for (const fn of listeners) {
      fn({
        type: 'branch_changed',
        sessionId: 's1',
        navigation: true,
      } as RuntimeEvent)
    }
  }
  const rt = {
    sessions: {
      get: async () => ({
        id: 's1',
        kind: 'work',
        location: { environment: 'local', cwd: '/proj' },
      }),
      messages: async ({ aroundMessageId }: { aroundMessageId?: string }) => {
        if (!activeBranch) {
          throw new Error(
            'This message is no longer on the active session branch. Search again.',
          )
        }
        return {
          messages: [
            role === 'user'
              ? {
                  id: aroundMessageId,
                  sessionId: 's1',
                  role: 'user',
                  kind: 'message',
                  content: '',
                  details: {
                    attachments: [
                      {
                        blobId: currentRowBlob,
                        name: `${currentRowBlob}.png`,
                        mimeType: 'image/png',
                      },
                    ],
                  },
                }
              : {
                  id: aroundMessageId,
                  sessionId: 's1',
                  role: 'assistant',
                  kind: 'message',
                  content: '',
                  details: {
                    tools: [
                      {
                        id: 'call-1',
                        name: 'imageGeneration',
                        output: [{ type: 'image-ref', blobId: currentRowBlob }],
                      },
                    ],
                  },
                },
          ],
        }
      },
    },
    channels: { list: async () => [] },
    bindings: { list: async () => [] },
    projects: { list: async () => [] },
    events: {
      subscribe: (fn: (event: RuntimeEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
    blobs: {
      get: async (id: string) => {
        const entry = blobs.get(id)
        if (!entry) return null
        return {
          id,
          sessionId: entry.sessionId ?? 's1',
          messageId: null,
          direction: entry.direction,
          mimeType: 'image/png',
          sizeBytes: entry.bytes.length,
          sha256: createHash('sha256').update(entry.bytes).digest('hex'),
        }
      },
      read: async (id: string) => {
        reads.push(id)
        if (navigateDuringRead) {
          navigateDuringRead = false
          navigate()
        }
        return blobs.get(id)!.bytes
      },
    },
  } as unknown as VelaRuntime
  return {
    rt,
    reads,
    setActiveBranch: (v: boolean) => {
      activeBranch = v
    },
    setNavigateDuringRead: (v: boolean) => {
      navigateDuringRead = v
    },
    setBlob: (id: string, nextRole: 'user' | 'assistant' = 'user') => {
      currentRowBlob = id
      role = nextRole
    },
  }
}

const blobs = new Map<
  string,
  { bytes: Buffer; direction: 'inbound' | 'outbound' }
>()
for (let i = 0; i < 40; i++) {
  blobs.set(`b${i}`, { bytes: makePng(1000, 800, i), direction: 'inbound' })
}
blobs.set('small', { bytes: makePng(120, 90, 999), direction: 'inbound' })
blobs.set('bomb', {
  bytes: makePng(10_000, 10_000, 1000),
  direction: 'inbound',
})
blobs.set('out0', { bytes: makePng(1200, 900, 2000), direction: 'outbound' })

const first = makeRuntime(blobs)
const userReq = {
  sessionId: 's1',
  messageId: 'm0',
  index: 0,
  thumbnail: true as const,
}
const fullReq = { sessionId: 's1', messageId: 'm0', index: 0 }

const t1 = await readImage(first.rt, userReq, ['/proj'], () => true)
const t2 = await readImage(first.rt, userReq, ['/proj'], () => true)
const readsAfterHit = first.reads.length
const resizesAfterHit = resizeCount

const revoked = await readImage(first.rt, userReq, [], () => true)

first.setActiveBranch(false)
const offBranch = await readImage(first.rt, userReq, ['/proj'], () => true)
first.setActiveBranch(true)

const full = await readImage(first.rt, fullReq, ['/proj'], () => true)
const fullMatchesOriginal =
  full === `data:image/png;base64,${blobs.get('b0')!.bytes.toString('base64')}`

// Mid-read branch navigation must discard result and not populate cache.
first.setBlob('b39')
first.setNavigateDuringRead(true)
const midNav = await readImage(
  first.rt,
  { sessionId: 's1', messageId: 'm39', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
const readsBeforeRetry = first.reads.filter((id) => id === 'b39').length
const afterNavRetry = await readImage(
  first.rt,
  { sessionId: 's1', messageId: 'm39', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
const readsAfterRetry = first.reads.filter((id) => id === 'b39').length

// Small image (<= 480) stays unresized and caches without re-reading blob.
const resizesBeforeSmall = resizeCount
first.setBlob('small')
const small1 = await readImage(
  first.rt,
  { sessionId: 's1', messageId: 'ms', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
const small2 = await readImage(
  first.rt,
  { sessionId: 's1', messageId: 'ms', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
const smallReads = first.reads.filter((id) => id === 'small').length
const smallResized = resizeCount - resizesBeforeSmall

// > 32 MP guard: never calls nativeImage.createFromBuffer and does not cache.
const resizesBeforeBomb = resizeCount
first.setBlob('bomb')
await readImage(
  first.rt,
  { sessionId: 's1', messageId: 'mb', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
await readImage(
  first.rt,
  { sessionId: 's1', messageId: 'mb', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
const bombReads = first.reads.filter((id) => id === 'bomb').length
const bombResized = resizeCount - resizesBeforeBomb

// Output image blob caching + revocation.
first.setBlob('out0', 'assistant')
const outReq = {
  sessionId: 's1',
  ref: { kind: 'native' as const, messageId: 'mo', callId: 'call-1', item: 0 },
  thumbnail: true as const,
}
const out1 = await readImage(first.rt, outReq, ['/proj'], () => true)
const out2 = await readImage(first.rt, outReq, ['/proj'], () => true)
const outReads = first.reads.filter((id) => id === 'out0').length
const outRevoked = await readImage(first.rt, outReq, [], () => true)

// New VelaRuntime instance does not share the WeakMap cache.
const second = makeRuntime(blobs)
const secondT1 = await readImage(second.rt, userReq, ['/proj'], () => true)
const secondReads = second.reads.length

// 32-entry LRU eviction + recency refresh on touch.
const lruRt = makeRuntime(blobs)
for (let i = 0; i < 32; i++) {
  lruRt.setBlob(`b${i}`)
  await readImage(
    lruRt.rt,
    { sessionId: 's1', messageId: `m${i}`, index: 0, thumbnail: true },
    ['/proj'],
    () => true,
  )
}
// Refresh b0 to MRU, then insert b32 -> b1 should be evicted, b0 kept.
lruRt.setBlob('b0')
await readImage(
  lruRt.rt,
  { sessionId: 's1', messageId: 'm0', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
lruRt.setBlob('b32')
await readImage(
  lruRt.rt,
  { sessionId: 's1', messageId: 'm32', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
lruRt.setBlob('b0')
await readImage(
  lruRt.rt,
  { sessionId: 's1', messageId: 'm0', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
lruRt.setBlob('b1')
await readImage(
  lruRt.rt,
  { sessionId: 's1', messageId: 'm1', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
const lruB0Reads = lruRt.reads.filter((id) => id === 'b0').length
const lruB1Reads = lruRt.reads.filter((id) => id === 'b1').length

// 16 MiB byte-bounded LRU eviction.
resizedByteSize = 6 * 1024 * 1024
const byteRt = makeRuntime(blobs)
for (const i of [0, 1, 2]) {
  byteRt.setBlob(`b${i}`)
  await readImage(
    byteRt.rt,
    { sessionId: 's1', messageId: `mb${i}`, index: 0, thumbnail: true },
    ['/proj'],
    () => true,
  )
}
byteRt.setBlob('b0')
await readImage(
  byteRt.rt,
  { sessionId: 's1', messageId: 'mb0', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
byteRt.setBlob('b2')
await readImage(
  byteRt.rt,
  { sessionId: 's1', messageId: 'mb2', index: 0, thumbnail: true },
  ['/proj'],
  () => true,
)
const byteB0Reads = byteRt.reads.filter((id) => id === 'b0').length
const byteB2Reads = byteRt.reads.filter((id) => id === 'b2').length

console.log(
  JSON.stringify({
    hitEqual: t1 === t2 && typeof t1 === 'string' && t1.includes('thumb_'),
    readsAfterHit,
    resizesAfterHit,
    revoked,
    offBranch,
    fullMatchesOriginal,
    midNav,
    readsBeforeRetry,
    afterNavRetry: Boolean(afterNavRetry),
    readsAfterRetry,
    smallEqual: small1 === small2 && Boolean(small1),
    smallReads,
    smallResized,
    bombReads,
    bombResized,
    outEqual: out1 === out2 && Boolean(out1),
    outReads,
    outRevoked,
    secondEqual: secondT1 === t1,
    secondReads,
    lruB0Reads,
    lruB1Reads,
    byteB0Reads,
    byteB2Reads,
  }),
)
