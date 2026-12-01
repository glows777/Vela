import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../../src/db/sqlite.ts'
import type { ChannelAdapter } from '../../../src/runtime/channels.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
} from '../../../src/testing/core/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Condition C: channel steerInboxEvent reuses its existing inbox row without creating a second row or duplicating inspect().queuedSteering', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-s5b-lark-steer-'))
  dirs.push(agentDir)
  let ctxRef: Parameters<ChannelAdapter['start']>[0] | undefined
  let firstCallStarted = false
  const model = createFauxModel({
    responses: [
      () => {
        firstCallStarted = true
        return fauxHang('thinking')
      },
      fauxText('done'),
    ],
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: 'faux/test',
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text'] }],
        createModel: () => model,
      },
    },
  })
  await runtime.ready()
  await runtime.registerChannel({
    name: 'lark',
    async start(ctx) {
      ctxRef = ctx
    },
    async stop() {},
    async deliver() {
      return { externalMessageId: 'out' }
    },
  })
  try {
    const project = await runtime.projects.create({
      name: 'lark-group',
      cwd: agentDir,
      hubSessionId: true,
    })
    await runtime.bindings.upsert({
      projectId: project.id,
      sessionId: project.hubSessionId!,
      channel: 'lark',
      externalId: 'oc_group',
      kind: 'group',
      enabled: true,
    })
    const receipt = await ctxRef!.ingestWithReceipt!({
      channel: 'lark',
      dedupeKey: 'lark:om_1',
      externalChatId: 'oc_group',
      kind: 'group',
      messageId: 'om_1',
      senderId: 'ou_1',
      senderName: 'Alice',
      text: 'Initial task',
      mentioned: true,
      timestamp: new Date().toISOString(),
    })
    const sessionId = receipt.sessionId!
    while (!firstCallStarted) await Bun.sleep(5)

    // Ingest a second message with wake=false (like Lark thread/card steer) and steer it via steerInboxEvent
    const steerReceipt = await ctxRef!.ingestWithReceipt!({
      channel: 'lark',
      dedupeKey: 'lark:om_2',
      externalChatId: 'oc_group',
      kind: 'group',
      messageId: 'om_2',
      senderId: 'ou_1',
      senderName: 'Alice',
      text: 'LARK_STEER_ONCE',
      mentioned: true,
      wake: false,
      timestamp: new Date().toISOString(),
    })
    expect(steerReceipt.inboxEventId).toBeDefined()
    const steered = await ctxRef!.steerInboxEvent!(
      sessionId,
      steerReceipt.inboxEventId!,
      'LARK_STEER_ONCE',
    )
    expect(steered).toBe(true)

    const db = openDatabase({ path: join(agentDir, 'vela.db'), readonly: true })
    try {
      const rows = db.all<{ id: string; source: string; status: string }>(
        `SELECT id, source, status FROM inbox_events WHERE session_id = ? AND payload_json LIKE '%LARK_STEER_ONCE%'`,
        sessionId,
      )
      expect(rows).toHaveLength(1)
      expect(rows[0]!.id).toBe(steerReceipt.inboxEventId!)
      expect(rows[0]!.source).toBe('channel')
      expect(rows[0]!.status).toBe('pending')
    } finally {
      db.close()
    }

    const snap = await runtime.sessions.inspect(sessionId)
    // Channel steers do not show up in queuedSteering (source='channel'), and must not be duplicated via liveSteering
    expect(snap.queuedSteering).toEqual([])
    await runtime.stop(sessionId)
    await runtime.waitForIdle(sessionId)
  } finally {
    await runtime.dispose()
  }
})
