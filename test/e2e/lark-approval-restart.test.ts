import { expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { VelaRuntime } from '@glows777/vela'
import {
  fauxHang,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import type {
  LarkCard,
  LarkCardAction,
  LarkCardResponse,
} from '../../packages/vela/src/lark/cards.ts'
import { larkMessageUuid } from '../../packages/vela/src/lark/message-uuid.ts'
import type { LarkMessageEvent } from '../../packages/vela/src/lark/transport.ts'
import type { FauxResponse } from '../../packages/vela/src/testing/core/faux.ts'

type Wire = {
  type: string
  card: LarkCard
  id: string
  uuid?: string
  chatId?: string
  text?: string
  replyToId?: string
}
const question = 'Which day?'
const ask = fauxToolCall('wait_for_input', {
  question,
  options: [
    { id: 'fri', label: 'Friday' },
    { id: 'mon', label: 'Monday' },
  ],
})
const final = 'Saved the decision'
const script = fileURLToPath(
  new URL('../fixtures/recovery/lark-card-daemon.ts', import.meta.url),
)

// SQLite commits do not have a transport notification.
async function untilStored<T>(read: () => T | undefined, label: string) {
  const end = Date.now() + 10_000
  while (Date.now() < end) {
    const result = read()
    if (result) return result
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function fixture(approvalForRead = false) {
  const dir = tempDir('vela-lark-cards-')
  writeFileSync(
    join(dir.path, 'config.json'),
    JSON.stringify({ lark: { owners: ['ou_owner'], chats: ['oc_group'] } }),
  )
  if (approvalForRead) {
    mkdirSync(join(dir.path, 'extensions'))
    writeFileSync(
      join(dir.path, 'extensions', 'approval.js'),
      `export default (vela) => {
      vela.on('tool_call', (event) => {
        if (event.toolName === 'read') return {approval: {summary: 'Allow reading the fixture?'}}
      })
    }`,
    )
    writeFileSync(
      join(dir.path, 'fixture.txt'),
      'Only the approved tool reads this',
    )
  }
  let daemon: ChildProcess | undefined
  let nextReqId = 1
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  const ledger = join(dir.path, 'transport.jsonl')
  const wire = (): Wire[] =>
    existsSync(ledger)
      ? readFileSync(ledger, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  async function until<T>(read: () => T | undefined, label: string) {
    const deadline = AbortSignal.timeout(10_000)
    for (;;) {
      const result = read()
      if (result) return result
      try {
        await once(daemon!.stdout!, 'data', { signal: deadline })
      } catch (cause) {
        throw new Error(`Waiting for ${label}`, { cause })
      }
    }
  }
  function rejectPending(reason: string) {
    for (const [id, entry] of pending) {
      pending.delete(id)
      entry.reject(new Error(reason))
    }
  }
  function request(payload: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!daemon) return reject(new Error('Fixture host not running'))
      const reqId = nextReqId++
      pending.set(reqId, { resolve, reject })
      daemon.send({ reqId, ...payload })
    })
  }
  const rpcCall = <T>(method: string, ...args: unknown[]) =>
    request({ rpc: { method, args } }) as Promise<T>
  const makeClient = () => ({
    sessions: {
      create: (...args: Parameters<VelaRuntime['sessions']['create']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['sessions']['create']>>>(
          'sessions.create',
          ...args,
        ),
      get: (...args: Parameters<VelaRuntime['sessions']['get']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['sessions']['get']>>>(
          'sessions.get',
          ...args,
        ),
      inspect: (...args: Parameters<VelaRuntime['sessions']['inspect']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['sessions']['inspect']>>>(
          'sessions.inspect',
          ...args,
        ),
    },
    bindings: {
      upsert: (...args: Parameters<VelaRuntime['bindings']['upsert']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['bindings']['upsert']>>>(
          'bindings.upsert',
          ...args,
        ),
      list: (...args: Parameters<VelaRuntime['bindings']['list']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['bindings']['list']>>>(
          'bindings.list',
          ...args,
        ),
      setEnabled: (
        ...args: Parameters<VelaRuntime['bindings']['setEnabled']>
      ) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['bindings']['setEnabled']>>>(
          'bindings.setEnabled',
          ...args,
        ),
    },
    approvals: {
      list: (...args: Parameters<VelaRuntime['approvals']['list']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['approvals']['list']>>>(
          'approvals.list',
          ...args,
        ),
      resolve: (...args: Parameters<VelaRuntime['approvals']['resolve']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['approvals']['resolve']>>>(
          'approvals.resolve',
          ...args,
        ),
    },
    events: {
      list: (...args: Parameters<VelaRuntime['events']['list']>) =>
        rpcCall<Awaited<ReturnType<VelaRuntime['events']['list']>>>(
          'events.list',
          ...args,
        ),
    },
    prompt: (...args: Parameters<VelaRuntime['prompt']>) =>
      rpcCall<Awaited<ReturnType<VelaRuntime['prompt']>>>('prompt', ...args),
    waitForIdle: (...args: Parameters<VelaRuntime['waitForIdle']>) =>
      rpcCall<Awaited<ReturnType<VelaRuntime['waitForIdle']>>>(
        'waitForIdle',
        ...args,
      ),
  })
  async function kill() {
    rejectPending('Fixture host killed')
    if (!daemon?.pid || daemon.exitCode !== null || daemon.signalCode !== null)
      return
    const exited = once(daemon, 'exit')
    daemon.kill('SIGKILL')
    expect(await exited).toEqual([null, 'SIGKILL'])
    daemon = undefined
  }
  async function start(responses: FauxResponse[], behavior = 'normal') {
    daemon = spawn(
      process.execPath,
      [script, dir.path, behavior, JSON.stringify(responses)],
      {
        env: {
          PATH: process.env.PATH,
          HOME: dir.path,
          TMPDIR: process.env.TMPDIR,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    )
    let diagnostic = ''
    daemon.stderr!.on('data', (data) => {
      diagnostic += data
    })
    await new Promise<void>((resolve, reject) => {
      daemon!.once('message', () => resolve())
      daemon!.once('exit', () =>
        reject(new Error(`Fixture host exited: ${diagnostic}`)),
      )
      daemon!.once('error', reject)
    })
    daemon.on(
      'message',
      (reply: {
        reqId?: number
        ok?: boolean
        result?: unknown
        error?: string
      }) => {
        if (reply.reqId === undefined) return
        const entry = pending.get(reply.reqId)
        if (!entry) return
        pending.delete(reply.reqId)
        if (reply.ok) entry.resolve(reply.result)
        else entry.reject(new Error(reply.error ?? 'Fixture RPC failed'))
      },
    )
    daemon.once('exit', () => rejectPending('Fixture host exited'))
    return makeClient()
  }
  async function send(command: {
    advanceTo?: number
    message?: LarkMessageEvent
    click?: LarkCardAction
  }) {
    return (await request(command)) as LarkCardResponse
  }
  async function inbound(
    kind: 'group' | 'direct' | 'topic',
    text: string,
    messageId = crypto.randomUUID(),
  ) {
    const direct = kind === 'direct'
    return send({
      message: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: messageId,
          chat_id: direct ? 'oc_dm' : 'oc_group',
          chat_type: direct ? 'p2p' : 'group',
          message_type: 'text',
          create_time: String(Date.now()),
          content: JSON.stringify({ text }),
          mentions: direct
            ? []
            : [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
          ...(kind === 'topic'
            ? { thread_id: 'thread', root_id: 'om_root' }
            : {}),
        },
      },
    })
  }
  const db = () =>
    openDatabase({ path: join(dir.path, 'vela.db'), readonly: true })
  const close = async () => {
    try {
      await kill()
    } finally {
      dir.cleanup()
    }
  }
  return {
    start,
    kill,
    close,
    wire,
    until,
    inbound,
    send,
    db,
    agentDir: dir.path,
  }
}

function button(card: LarkCard, action: string, choice?: string) {
  const buttons = card.body.elements
    .flatMap((e) => e.columns ?? [])
    .flatMap((c) => c.elements)
    .flatMap((b) => b.behaviors)
    .map((b) => b.value)
  return buttons.find((b) => b.action === action && b.choice === choice)!
}
function click(
  row: Wire,
  value: unknown,
  actor = 'ou_member',
  chat = 'oc_group',
) {
  return {
    operator: { open_id: actor, name: 'Member' },
    context: { open_chat_id: chat, open_message_id: row.id },
    action: { value },
  }
}
function rows(db: ReturnType<typeof openDatabase>) {
  return db.all<{
    id: string
    session_id: string
    run_id: string
    status: string
    external_message_id: string | null
    payload_json: string
  }>("SELECT * FROM outbox WHERE kind='reply' ORDER BY rowid")
}

test.concurrent('a shared session sends and resolves the card only in the originating chat', async () => {
  const f = fixture()
  const { until } = f
  try {
    const rpc = await f.start([ask, fauxText(question), fauxText(final)])
    const session = await rpc.sessions.create({ kind: 'chat' })
    await rpc.bindings.upsert({
      channel: 'other',
      kind: 'direct',
      externalId: 'oldest',
      sessionId: session.id,
    })
    for (const externalId of ['oc_other', 'oc_dm']) {
      await rpc.bindings.upsert({
        channel: 'lark',
        kind: 'direct',
        externalId,
        sessionId: session.id,
      })
    }
    const messageId = crypto.randomUUID()
    await f.inbound('direct', 'Ask', messageId)
    const visible = await until(
      () => f.wire().find((r) => r.type === 'card' && r.uuid),
      'card for original chat',
    )
    expect(visible.chatId).toBe('oc_dm')
    const choice = button(visible.card, 'approval', 'fri')
    expect(
      (await f.send({ click: click(visible, choice, 'ou_owner', 'oc_other') }))
        .toast.type,
    ).toBe('info')
    expect(
      (await f.send({ click: click(visible, choice, 'ou_owner', 'oc_dm') }))
        .toast.type,
    ).toBe('success')
    const answer = await until(
      () => f.wire().find((r) => r.type === 'text' && r.text?.includes(final)),
      'reply to original chat',
    )
    if (answer.replyToId) expect(answer.replyToId).toBe(messageId)
    else expect(answer.chatId).toBe('oc_dm')
    const patch = await until(
      () => f.wire().find((r) => r.type === 'patch' && r.id === visible.id),
      'winning choice on the original shared-session card',
    )
    expect(JSON.stringify(patch.card)).toContain('Friday')
    expect(f.wire().filter((r) => r.type === 'card' && r.uuid)).toHaveLength(1)
    expect(f.wire().filter((r) => r.type === 'text')).toHaveLength(1)
  } finally {
    await f.close()
  }
}, 30_000)

test.concurrent.each(['create', 'reply'] as const)(
  'SIGKILL after interactive %s acceptance retries one row and patches the unclicked card',
  async (method) => {
    const f = fixture()
    const { until } = f
    try {
      const client = await f.start(
        [ask, fauxText(question), fauxText(final)],
        'lose-receipt',
      )
      if (method === 'reply') await f.inbound('topic', 'Ask')
      else {
        const dm = await client.sessions.create({ kind: 'chat' })
        await client.bindings.upsert({
          channel: 'lark',
          kind: 'direct',
          externalId: 'oc_dm',
          sessionId: dm.id,
        })
        await client.prompt(dm.id, { text: 'Ask' })
      }
      const card = await until(
        () => f.wire().find((r) => r.type === 'card' && r.uuid),
        'external card acceptance',
      )
      const db = f.db()
      try {
        const [row] = rows(db)
        expect(rows(db)).toHaveLength(1)
        expect(row).toMatchObject({
          status: 'sending',
          external_message_id: null,
        })
        expect(f.wire().filter((r) => r.type === 'text')).toHaveLength(0)
        const [wait] = await client.approvals.list(row!.session_id)
        expect((await client.sessions.get(row!.session_id))?.state).toBe(
          'waiting_human',
        )
        const answer = {
          approvalId: wait!.id,
          decision: 'approved',
          optionId: 'fri',
          reason: 'End of week',
        } as const
        if (method === 'reply') await client.approvals.resolve(answer)
        expect(
          f.wire().some((r) => r.type === 'patch' && r.id === card.id),
        ).toBe(false)
        await f.kill()
        const restarted = await f.start([fauxText(final)])
        if (method === 'create') {
          await untilStored(
            () => rows(db)[0]?.status === 'sent',
            'recovered receipt',
          )
          await restarted.approvals.resolve(answer)
        }
        await until(
          () => f.wire().find((r) => r.type === 'patch' && r.id === card.id),
          'original card patch',
        )
        await until(
          () =>
            f.wire().find((r) => r.type === 'text' && r.text?.includes(final)),
          'continuation delivered',
        )
        const attempts = f.wire().filter((r) => r.type === 'attempt' && r.uuid)
        expect(attempts.map((r) => [r.uuid, r.id])).toEqual([
          [card.uuid, card.id],
          [card.uuid, card.id],
        ])
        expect(
          f.wire().filter((r) => r.type === 'card' && r.uuid),
        ).toHaveLength(1)
        const stored = rows(db)
        expect(stored).toHaveLength(2)
        expect(stored[0]).toMatchObject({
          id: row!.id,
          status: 'sent',
          external_message_id: card.id,
        })
        expect(card.uuid).toBe(
          larkMessageUuid(row!.id, method === 'reply' ? 'reply' : 'send'),
        )
        const patch = f
          .wire()
          .find((r) => r.type === 'patch' && r.id === card.id)!
        for (const word of ['Friday', 'End of week', 'Desktop / SDK'])
          expect(JSON.stringify(patch.card)).toContain(word)
        expect(
          (await restarted.events.list({ sessionId: row!.session_id })).filter(
            (e) => e.type === 'approval_resolved',
          ),
        ).toHaveLength(1)
      } finally {
        db.close()
      }
    } finally {
      await f.close()
    }
  },
  30_000,
)

test.concurrent('after SIGKILL a group member and authenticated RPC race for one decision and one continuation', async () => {
  const f = fixture()
  const { until } = f
  try {
    await f.start([ask, fauxText(question)])
    await f.inbound('topic', 'Choose a day')
    const visible = await until(
      () => f.wire().find((r) => r.type === 'card' && r.uuid),
      'decision',
    )
    const db = f.db()
    try {
      await untilStored(() => rows(db)[0]?.status === 'sent', 'stored receipt')
      const { session_id: sid } = rows(db)[0]!
      const value = button(visible.card, 'approval', 'fri')
      await f.kill()
      const rpc = await f.start([fauxText(final)])
      const valid = click(visible, value)
      for (const invalid of [
        {
          ...valid,
          context: { ...valid.context, open_message_id: 'another-topic-card' },
        },
        {
          ...valid,
          context: { ...valid.context, open_chat_id: 'another-chat' },
        },
        { ...valid, operator: {} },
        click(visible, { ...value, choice: 'unknown' }),
      ])
        expect((await f.send({ click: invalid })).toast.type).toBe('info')
      const binding = (await rpc.bindings.list({ channel: 'lark' })).find(
        (b) => b.sessionId === sid,
      )!
      await rpc.bindings.setEnabled(binding.id, false)
      expect((await f.send({ click: valid })).toast.type).toBe('info')
      await rpc.bindings.setEnabled(binding.id, true)
      expect((await rpc.approvals.list(sid))[0]!.status).toBe('pending')
      expect(
        db.all("SELECT id FROM inbox_events WHERE source='approval'"),
      ).toHaveLength(0)
      const [ack, other] = await Promise.all([
        f.send({ click: valid }),
        rpc.approvals
          .resolve({
            approvalId: value.token,
            decision: 'approved',
            optionId: 'mon',
            decidedBy: 'SDK user',
          })
          .then(
            () => true,
            () => false,
          ),
      ])
      expect(Number(ack.toast.type === 'success') + Number(other)).toBe(1)
      expect((await f.send({ click: valid })).toast.type).toBe('info')
      await until(
        () =>
          f.wire().find((r) => r.type === 'text' && r.text?.includes(final)),
        'one final',
      )
      const events = await rpc.events.list({ sessionId: sid })
      expect(events.filter((e) => e.type === 'approval_resolved')).toHaveLength(
        1,
      )
      expect(events.filter((e) => e.type === 'run_started')).toHaveLength(2)
      expect(
        db.all("SELECT id FROM inbox_events WHERE source='approval'"),
      ).toHaveLength(1)
      expect(f.wire().filter((r) => r.type === 'text')).toHaveLength(1)
      const patch = await until(
        () => f.wire().find((r) => r.type === 'patch' && r.id === visible.id),
        'winner patch',
      )
      expect(JSON.stringify(patch.card)).toContain(
        other ? 'SDK user' : 'Member',
      )
    } finally {
      db.close()
    }
  } finally {
    await f.close()
  }
}, 30_000)

test.concurrent('DM decisions require an owner, open-ended waits and ordinary answers use text', async () => {
  const f = fixture()
  const { until } = f
  try {
    await f.start([ask, fauxText(question)])
    await f.inbound('direct', 'Ask')
    const card = await until(
      () => f.wire().find((r) => r.type === 'card' && r.uuid),
      'DM card',
    )
    const value = button(card.card, 'approval', 'fri')
    const db = f.db()
    try {
      await untilStored(() => rows(db)[0]?.status === 'sent', 'DM receipt')
      await f.kill()
      await f.start([
        fauxText(final),
        fauxToolCall('wait_for_input', { reason: 'Tell me more' }),
        fauxText('Tell me more'),
        fauxText('Thanks'),
      ])
      expect(
        (await f.send({ click: click(card, value, 'ou_member', 'oc_dm') }))
          .toast.type,
      ).toBe('info')
      expect(
        db.all("SELECT id FROM approvals WHERE status='pending'"),
      ).toHaveLength(1)
      expect(
        (await f.send({ click: click(card, value, 'ou_owner', 'oc_dm') })).toast
          .type,
      ).toBe('success')
      await until(
        () =>
          f.wire().find((r) => r.type === 'text' && r.text?.includes(final)),
        'DM continuation',
      )
      await f.inbound('direct', 'Ask an open question')
      await until(
        () =>
          f
            .wire()
            .find((r) => r.type === 'text' && r.text?.includes('Tell me more')),
        'plain question',
      )
      await f.inbound('direct', 'More detail')
      await until(
        () =>
          f.wire().find((r) => r.type === 'text' && r.text?.includes('Thanks')),
        'ordinary reply',
      )
      expect(f.wire().filter((r) => r.type === 'card' && r.uuid)).toHaveLength(
        1,
      )
      expect(f.wire().filter((r) => r.type === 'text')).toHaveLength(3)
    } finally {
      db.close()
    }
  } finally {
    await f.close()
  }
}, 30_000)

test.concurrent.each(['queue', 'steer', 'stop'] as const)(
  'an original %s button operates on its still-running turn after SIGKILL',
  async (action) => {
    const f = fixture()
    const { until } = f
    try {
      await f.start([
        fauxToolCall('read', { path: 'missing-fixture-file' }),
        fauxHang('busy'),
      ])
      await f.inbound('group', 'Start a long task')
      await until(
        () => f.wire().filter((r) => r.type === 'model').length === 2,
        'checkpoint before interruption',
      )
      await f.inbound('group', 'A queued instruction')
      const visible = await until(
        () => f.wire().find((r) => r.type === 'card' && button(r.card, action)),
        'control card',
      )
      const value = button(visible.card, action)
      const db = f.db()
      try {
        const key = `channel_state:lark:control_card:${value.token}`
        const state = () =>
          JSON.parse(
            db.get<{ value_json: string }>(
              'SELECT value_json FROM kv_meta WHERE key=?',
              key,
            )?.value_json ?? 'null',
          )
        const control = await untilStored(
          () => state()?.cardMessageId && state(),
          'stored control receipt',
        )
        await f.kill()
        const rpc = await f.start([fauxHang('resumed')])
        await until(
          () => f.wire().filter((r) => r.type === 'model').length === 3,
          'same run recovered',
        )
        expect(state()).toEqual(control)
        const valid = click(visible, value)
        expect(
          (
            await f.send({
              click: {
                ...valid,
                context: { ...valid.context, open_message_id: 'another-card' },
              },
            })
          ).toast.type,
        ).toBe('info')
        expect(state()).toEqual(control)
        expect((await f.send({ click: valid })).toast.type).toBe('success')
        expect((await f.send({ click: valid })).toast.type).toBe('info')
        const patch = await until(
          () => f.wire().find((r) => r.type === 'patch' && r.id === visible.id),
          'retired control',
        )
        expect(patch.card.header.title.content).toBe(
          { queue: 'Queued', steer: 'Steered', stop: 'Stopped' }[action],
        )
        expect(state()).toBeNull()
        if (action === 'steer') {
          const snapshot = await rpc.sessions.inspect(control.sessionId)
          expect(snapshot.queuedSteering.join(' ')).toContain(
            'A queued instruction',
          )
        }
        expect(
          db.get<{ status: string }>(
            'SELECT status FROM inbox_events WHERE id=?',
            control.inboxEventId,
          )?.status,
        ).toBe(action === 'stop' ? 'done' : 'pending')
      } finally {
        db.close()
      }
    } finally {
      await f.close()
    }
  },
  30_000,
)

test.concurrent('an expired unclicked card exhausts bounded patch retries across restart while its answer stays committed', async () => {
  const f = fixture()
  const { until } = f
  try {
    const rpc = await f.start(
      [ask, fauxText(question), fauxText(final)],
      'expired',
    )
    await f.inbound('topic', 'Ask')
    const visible = await until(
      () => f.wire().find((r) => r.type === 'card' && r.uuid),
      'decision',
    )
    const value = button(visible.card, 'approval', 'mon')
    const db = f.db()
    try {
      await untilStored(() => rows(db)[0]?.status === 'sent', 'receipt')
      await f.inbound('topic', 'Next Wednesday')
      await until(
        () => f.wire().find((r) => r.type === 'patchFailure'),
        'patch failure',
      )
      await until(
        () =>
          f.wire().find((r) => r.type === 'text' && r.text?.includes(final)),
        'topic-text continuation',
      )
      expect(await rpc.approvals.list(rows(db)[0]!.session_id)).toHaveLength(0)
      await f.kill()
      const state = () =>
        JSON.parse(
          db.get<{ value_json: string }>(
            'SELECT value_json FROM kv_meta WHERE key=?',
            `channel_state:lark:approval_card:${value.token}`,
          )!.value_json,
        )
      let previousDeadline = state().nextRetryAt
      await f.start([], 'expired-restart')
      for (let attempt = 2; attempt <= 3; attempt++) {
        previousDeadline = await untilStored(() => {
          const current = state()
          return (
            current.attempts === attempt &&
            current.nextRetryAt > previousDeadline &&
            current.nextRetryAt
          )
        }, `retry after attempt ${attempt}`)
        await f.send({ advanceTo: previousDeadline })
      }
      await untilStored(
        () => state().patch === 'failed',
        'terminal patch error',
      )
      expect(state()).toMatchObject({
        attempts: 4,
        error: 'Fixture card expired',
        cardMessageId: visible.id,
      })
      expect(f.wire().filter((r) => r.type === 'patchFailure')).toHaveLength(4)
      expect(
        db.get(
          'SELECT status,decided_by FROM approvals WHERE id=?',
          value.token,
        ),
      ).toEqual({ status: 'approved', decided_by: 'Owner' })
    } finally {
      db.close()
    }
  } finally {
    await f.close()
  }
}, 30_000)

test.concurrent.each(['decision', 'tool'] as const)(
  'skip_reply keeps a pending %s available to the owner without posting a reply',
  async (kind) => {
    const f = fixture(kind === 'tool')
    try {
      const wait =
        kind === 'tool'
          ? [fauxToolCall('read', { path: join(f.agentDir, 'fixture.txt') })]
          : [ask, fauxText(question)]
      const rpc = await f.start([fauxToolCall('skip_reply', {}), ...wait])
      await f.inbound('topic', 'Consider this')
      const db = f.db()
      try {
        const run = await untilStored(
          () =>
            db.get<{ session_id: string }>(
              "SELECT session_id FROM runs WHERE status = 'waiting_human'",
            ),
          'committed silent wait',
        )
        await rpc.waitForIdle(run.session_id)
        expect(await rpc.approvals.list(run.session_id)).toHaveLength(1)
        expect(rows(db)).toHaveLength(0)
        expect(
          f
            .wire()
            .filter((r) => r.type === 'text' || (r.type === 'card' && r.uuid)),
        ).toHaveLength(0)
        const events = await rpc.events.list({ sessionId: run.session_id })
        const finished = events.find((e) => e.type === 'run_finished')
        expect(finished).toMatchObject({
          status: 'waiting_human',
          silent: true,
        })
        expect(finished).not.toHaveProperty('replyPending')
      } finally {
        db.close()
      }
    } finally {
      await f.close()
    }
  },
  30_000,
)

test.concurrent('a textless extension wait survives SIGKILL and a member approves the original card once', async () => {
  const f = fixture(true)
  const { until } = f
  try {
    await f.start([
      fauxToolCall('read', { path: join(f.agentDir, 'fixture.txt') }),
    ])
    await f.inbound('topic', 'Read the fixture')
    const card = await until(
      () => f.wire().find((r) => r.type === 'card' && r.uuid),
      'tool approval card',
    )
    const db = f.db()
    try {
      await untilStored(
        () => rows(db)[0]?.status === 'sent',
        'tool card receipt',
      )
      expect(rows(db)).toHaveLength(1)
      const [row] = rows(db)
      expect(JSON.parse(row!.payload_json)).toMatchObject({
        text: 'Allow reading the fixture?',
        approvalCard: { cardKind: 'tool', toolName: 'read' },
      })
      expect(
        db.get(
          'SELECT status FROM vela_tool_calls WHERE run_id=?',
          row!.run_id,
        ),
      ).toMatchObject({ status: 'awaiting_approval' })
      expect(f.wire().filter((r) => r.type === 'text')).toHaveLength(0)
      await f.kill()
      const rpc = await f.start([fauxText(final)])
      const callback = click(card, button(card.card, 'approval', 'approved'))
      expect((await f.send({ click: callback })).toast.type).toBe('success')
      expect((await f.send({ click: callback })).toast.type).toBe('info')
      await until(
        () =>
          f.wire().find((r) => r.type === 'text' && r.text?.includes(final)),
        'tool continuation',
      )
      await rpc.waitForIdle(row!.session_id)
      expect(
        db.all(
          'SELECT status FROM vela_tool_calls WHERE run_id=?',
          row!.run_id,
        ),
      ).toEqual([{ status: 'completed' }])
      expect(
        db.all("SELECT id FROM inbox_events WHERE source='approval'"),
      ).toHaveLength(1)
      expect(f.wire().filter((r) => r.type === 'text')).toHaveLength(1)
      expect(
        JSON.stringify(
          f.wire().find((r) => r.type === 'patch' && r.id === card.id)?.card,
        ),
      ).toContain('Member')
    } finally {
      db.close()
    }
  } finally {
    await f.close()
  }
}, 30_000)
