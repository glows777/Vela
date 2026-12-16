// Production component replay for reading-replay.mjs. Keep the same inputs on both revisions.
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import '../src/styles/base.css'
import { Conversation } from '../src/renderer/components/conversation.tsx'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import { MessageView } from '../src/renderer/components/message.tsx'
import { start, useStoreSelector } from '../src/renderer/store.ts'
import type { Message } from '../src/shared/bridge.ts'

const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
async function settle() {
  await frame()
  await frame()
}
const sessionId = 'fixture'
const paragraph =
  '## Heading\n\nA **rich** reply with `code` and [a link](https://example.invalid).\n\n- First\n- Second\n\n|name|count|\n|---|---|\n|A|2|\n\n```ts\nconst n = 23\n```\n\n'
const text = `${paragraph.repeat(69)}End marker`
const tools = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `call${i}`,
    name: 'read',
    input: { path: `fixture${i}` },
    output: 'complete',
    status: 'done' as const,
  }))
const rows: Message[] = tools(418).map((tool, i) => ({
  id: `old${i}`,
  sessionId,
  role: 'assistant',
  text: '',
  tools: [tool],
  createdAt: '2026-12-01T00:00:00Z',
}))
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const images = Array.from({ length: 96 }, (_, i) => `image${i}`)
async function sha256(text: string) {
  const data = new TextEncoder().encode(text)
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('')
}
async function digest(node: Element) {
  return sha256(node.textContent!)
}
// Answer body and code content only; toolbar labels are UI chrome, not reply content.
const answerSelector = 'h1,h2,h3,h4,h5,h6,p,li,th,td,pre > code'
function answerContent(node: Element) {
  return Array.from(
    node.querySelectorAll(answerSelector),
    (el) => `${el.tagName.toLowerCase()}:${el.textContent ?? ''}`,
  )
}
async function contentDigest(node: Element) {
  return sha256(JSON.stringify(answerContent(node)))
}
async function contentControls(node: Element, baseline: string) {
  const clone = () => node.cloneNode(true) as Element
  const relabeled = clone()
  for (const button of relabeled.querySelectorAll('button'))
    button.textContent = 'Relabeled'
  const changed = clone()
  const code = changed.querySelector('pre > code')
  if (code) code.textContent = `${code.textContent ?? ''}changed`
  const missing = clone()
  missing.querySelector('pre > code')?.remove()
  return {
    independentOfToolbar: (await contentDigest(relabeled)) === baseline,
    changedRejected: (await contentDigest(changed)) !== baseline,
    missingRejected: (await contentDigest(missing)) !== baseline,
    missingCount: answerContent(missing).length,
  }
}
const integrated = location.search === '?app'
const root = integrated ? null : createRoot(document.querySelector('#root')!)
let latest = ''
let run = 0
const emit = (type: string, extra = {}) =>
  window.receive({
    type: 'stream',
    channel: 'local',
    value: { type, sessionId, runId: String(run), ...extra },
  })
function Demo({
  history = false,
  commit,
  place,
}: {
  history?: boolean
  commit?: Message
  place: string
}) {
  const stream = useStoreSelector((state) => state.streams[sessionId])
  latest = stream?.text ?? ''
  return (
    <Conversation label="fixture" centered place={place}>
      {history ? (
        <>
          <div>
            {images.map((id) => (
              <img key={id} alt="" src={image} width="180" height="115" />
            ))}
          </div>
          {rows.map((row) => (
            <MessageView key={row.id} message={row} />
          ))}
        </>
      ) : null}
      {commit ? (
        <MessageView message={commit} />
      ) : (
        <LiveStreamTurn stream={stream} sessionId={sessionId} />
      )}
    </Conversation>
  )
}
const section = () =>
  document.querySelector<HTMLElement>(
    integrated ? '[aria-label="Session messages"]' : 'section',
  )!
let stamp = ''
const times = new Map<string, number>()
new PerformanceObserver((list) => {
  for (const e of list.getEntries())
    if (e.identifier && e.renderTime && !times.has(e.identifier))
      times.set(e.identifier, e.renderTime)
}).observe({ type: 'element', buffered: true })
new MutationObserver(() => {
  if (stamp)
    for (const p of document.querySelectorAll(
      '[data-streaming] :is(p,h2,li,code,td):not([elementtiming])',
    ))
      p.setAttribute('elementtiming', stamp)
}).observe(document.body, { childList: true, subtree: true })
if (integrated) {
  window.vela.messages = async () => ({ messages: rows })
  void import('../src/renderer/main.tsx')
}
window.probe = async () => {
  if (integrated) {
    const history = document.createElement('div')
    for (const id of images) {
      const img = new Image(180, 115)
      img.alt = id
      img.src = image
      history.append(img)
    }
    section().prepend(history)
    await settle()
    return {
      tools: section().querySelectorAll('[data-tool-name]').length,
      images: history.childElementCount,
    }
  }
  await start()
  const result = []
  for (const n of [5, 20, 30]) {
    run++
    flushSync(() => {
      emit('run_started')
      root!.render(<Demo place={String(run)} />)
      for (const t of tools(n)) {
        emit('tool_started', {
          toolCallId: t.id,
          toolName: t.name,
          input: t.input,
        })
        emit('tool_finished', {
          toolCallId: t.id,
          toolName: t.name,
          output: t.output,
        })
      }
    })
    await settle()
    for (const button of document.querySelectorAll<HTMLButtonElement>(
      'article button[aria-expanded="false"]',
    ))
      button.click()
    await settle()
    section().scrollTop = section().scrollHeight
    await settle()
    flushSync(() =>
      emit('text_delta', { delta: 'Answer here', contentIndex: n }),
    )
    await settle()
    const box = section().getBoundingClientRect()
    const edge =
      document.querySelector('article p')!.getBoundingClientRect().bottom -
      box.top
    section().scrollTop -= 32
    await settle()
    const top = section().scrollTop
    flushSync(() => emit('text_delta', { delta: ' grows', contentIndex: n }))
    await settle()
    result.push({
      n,
      expanded: document.querySelectorAll('[aria-expanded="true"]').length,
      viewport: box.height,
      edge,
      drift: section().scrollTop - top,
    })
  }
  run++
  flushSync(() => {
    emit('run_started')
    root!.render(<Demo place="tall" />)
    emit('text_delta', { delta: text, contentIndex: 0 })
  })
  await settle()
  const live = document.querySelector('article')!.offsetHeight
  section().scrollTop = 1200
  await settle()
  const before = document.querySelectorAll('h2')[5]!.getBoundingClientRect().top
  flushSync(() =>
    root!.render(
      <Demo place="tall" commit={{ ...rows[0]!, text, tools: [] }} />,
    ),
  )
  await settle()
  return {
    result,
    live,
    committed: document.querySelector('article')!.offsetHeight,
    drift:
      document.querySelectorAll('h2')[5]!.getBoundingClientRect().top - before,
    bytes: text.length,
  }
}
window.bench = async (mode: string, full: boolean) => {
  run++
  flushSync(() => {
    emit('run_started')
    root?.render(<Demo history place="heavy" />)
  })
  await settle()
  section().scrollTop = section().scrollHeight
  await settle()
  const chunks = Array.from({ length: 600 }, (_, i) =>
    text.slice(
      Math.floor((i * text.length) / 600),
      Math.floor(((i + 1) * text.length) / 600),
    ),
  )
  stamp = String(run)
  const sync = [],
    frames: number[] = []
  const frameTimes: number[] = []
  let prev = 0
  let recording = true
  function tick(t: number) {
    if (prev) {
      frames.push(t - prev)
      if (full) frameTimes.push(t)
    }
    prev = t
    if (recording) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  await frame()
  let start = performance.now()
  if (integrated) {
    start =
      (await window.ingress({ chunks, mode, full, runId: stamp })) -
      performance.timeOrigin
  } else
    for (const [i, delta] of chunks.entries()) {
      if (mode === 'spaced' && i) await new Promise((r) => setTimeout(r, 8))
      const t = performance.now()
      emit('text_delta', { delta, contentIndex: 0, seq: i + 1 })
      sync.push(performance.now() - t)
      if (!full && mode === 'spaced' && times.has(stamp)) break
    }
  const received = performance.now()
  await settle()
  if (integrated && full) {
    while (
      !document
        .querySelector('[data-streaming]')
        ?.textContent?.endsWith('End marker')
    ) {
      if (performance.now() - received > 10000)
        throw Error('Final delta never appeared')
      await frame()
    }
  }
  const tail = performance.now() - received
  recording = false
  for (let i = 0; i < 60 && !times.has(stamp); i++) await frame()
  const paint = times.get(stamp)
  stamp = ''
  const live = document.querySelector('[data-streaming]')!
  const hash = full ? await digest(live) : null
  const equal = integrated ? undefined : latest === text
  const t = performance.now()
  if (full)
    flushSync(() =>
      root?.render(
        <Demo
          history
          place="heavy"
          commit={{ ...rows[0]!, text, tools: [] }}
        />,
      ),
    )
  const syncRender = full && !integrated ? performance.now() - t : null
  const answerHash = full ? await contentDigest(live) : null
  const answerCount = full ? answerContent(live).length : null
  const answerControls =
    full && answerHash ? await contentControls(live, answerHash) : null
  const frameProgress = full
    ? frameTimes.map((end) => (end - start) / Math.max(1, received - start))
    : null
  return {
    mode,
    full,
    hash,
    answerHash,
    answerCount,
    answerControls,
    frameProgress,
    equal,
    syncRender,
    tail,
    paint: paint ? +(paint - start).toFixed(2) : null,
    sync: integrated ? undefined : sync.reduce((a, b) => a + b, 0),
    frames,
    ok:
      !full ||
      (live?.textContent?.endsWith('End marker') &&
        live.querySelectorAll('h2').length === 69),
    count: integrated ? undefined : sync.length,
  }
}
