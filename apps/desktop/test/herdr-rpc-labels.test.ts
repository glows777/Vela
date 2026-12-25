import { afterEach, describe, expect, test } from 'bun:test'
import { CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON } from '../src/main/herdr/adapters/claude/telemetry-hook.ts'
import { HcReplyError, HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import {
  isTerminalPinned,
  isTerminalUnread,
  SeenTracker,
} from '../src/main/herdr/labels.ts'
import { prepareRunParams } from '../src/main/herdr/model.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_MAX_PUT_BYTES,
  HERDR_TITLE_LABEL,
  type HerdrAttachEvent,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  type FakeCoreConnection,
  FakeHerdrCore,
  HANDLED,
  makeTerminalRecord,
  type RpcCall,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []

function trackCore(core: FakeHerdrCore): FakeHerdrCore {
  activeCores.push(core)
  return core
}

function trackClient(client: HerdrClient): HerdrClient {
  activeClients.push(client)
  return client
}

afterEach(async () => {
  for (const client of activeClients.splice(0)) client.stop()
  for (const core of activeCores.splice(0)) await core.close()
})

describe('HerdrClient RPCs, labels, and IPC dispatch', () => {
  test('injects codex --no-daemon, enforces readScreen lines:0, put <= 8 MiB, HcReplyError, and NUL-safe machineExec', async () => {
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set('t1', makeTerminalRecord('t1'))
    await core.listen()

    const client = trackClient(new HerdrClient({ socketPath: core.socketPath }))
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    await client.run({ argv: ['codex', 'fix'] })
    await client.run({ argv: ['/opt/homebrew/bin/codex', '--no-daemon', 'ok'] })
    await client.run({ argv: ['claude', 'hi'] })
    const runs = core.calls.filter((c) => c.method === 'terminal.run')
    expect(runs[0]!.params.argv).toEqual(['codex', '--no-daemon', 'fix'])
    expect(runs[0]!.params.labels).toEqual({
      'herdr.seen': '0',
      [HERDR_GUI_LAUNCH_LABEL]: '1',
    })
    expect(runs[1]!.params.argv).toEqual([
      '/opt/homebrew/bin/codex',
      '--no-daemon',
      'ok',
    ])
    expect(runs[1]!.params.labels).toEqual({
      'herdr.seen': '0',
      [HERDR_GUI_LAUNCH_LABEL]: '1',
    })
    const claudeArgv = runs[2]!.params.argv as string[]
    expect(claudeArgv[0]).toBe('claude')
    expect(claudeArgv[1]).toBe('--session-id')
    expect(claudeArgv[3]).toBe('--settings')
    expect(claudeArgv[4]).toBe(CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON)
    expect(claudeArgv[5]).toBe('hi')
    expect(runs[2]!.params.labels).toEqual({
      'herdr.seen': '0',
      'vela.session': `claude:id:${claudeArgv[2]}`,
      [HERDR_GUI_LAUNCH_LABEL]: '1',
    })

    await client.readScreen('t1')
    const readCall = core.calls.find((c) => c.method === 'terminal.read')
    expect(readCall?.params).toEqual({ terminal: 't1', lines: 0 })

    // Valid put passes; 8 MiB + 1 byte rejects locally without sending RPC.
    const okPut = await client.put(
      't1',
      'img.png',
      Buffer.from('abc').toString('base64'),
    )
    expect(okPut.bytes).toBe(3)
    const tooBig = Buffer.alloc(HERDR_MAX_PUT_BYTES + 1).toString('base64')
    await expect(client.put('t1', 'big.bin', tooBig)).rejects.toThrow(
      RangeError,
    )
    expect(core.calls.filter((c) => c.method === 'terminal.put')).toHaveLength(
      1,
    )

    // HcReplyError preserves kind, message, and hint.
    try {
      await client.get('missing')
      throw new Error('expected rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(HcReplyError)
      const replyErr = error as HcReplyError
      expect(replyErr.kind).toBe('not_found')
      expect(replyErr.hint).toBe('check hc ls')
    }

    // Main-only fileRead and base64-decoded, NUL- & binary-preserving machineExec.
    const file = await client.fileRead({ path: 'a.jsonl', offset: 1, limit: 2 })
    expect(file.lines).toBe(2)
    const exec = await client.machineExec({
      argv: ['git', 'status', '-z'],
      input: new Uint8Array([1, 0, 2]),
    })
    const execCall = core.calls.find((c) => c.method === 'machine.exec')
    expect(execCall?.params.input).toBe(
      Buffer.from([1, 0, 2]).toString('base64'),
    )
    expect([...exec.stdoutBytes]).toEqual([0x61, 0x00, 0x62, 0xff, 0x00])
    expect(Buffer.isBuffer(exec.stdoutBytes)).toBe(true)
    expect(exec.stdoutBase64).toBe(
      Buffer.from([0x61, 0x00, 0x62, 0xff, 0x00]).toString('base64'),
    )
    expect(exec.stderr).toBe('warn\n')
    expect(exec.stdout.includes('\0')).toBe(true)

    // Other RPC helpers.
    const sent = await client.send('t1', 'hello', { force: true })
    expect(sent.started).toBe(true)
    expect((await client.keys('t1', ['1', 'enter'])).turn).toBe(1)
    expect((await client.interrupt('t1')).outcome).toBe('interrupted')
    expect((await client.label('t1', { foo: 'bar' })).labels.foo).toBe('bar')
    expect((await client.machineConnect('rohan')).state).toBe('connected')

    // Remote machine lifecycle RPCs (machine.add / machine.rename / machine.rm) refresh metadata.
    const added = await client.machineAdd({
      target: 'dev@gpu-box',
      name: 'gpu',
      session: 'work',
      temporary: true,
    })
    expect(added.name).toBe('gpu')
    expect(added.target).toBe('dev@gpu-box')
    expect(added.session).toBe('work')
    expect(added.temporary).toBe(true)
    expect(client.getSnapshot().machines.some((m) => m.name === 'gpu')).toBe(
      true,
    )

    const renamedMachine = await client.machineRename('gpu', 'gpu-a100')
    expect(renamedMachine.name).toBe('gpu-a100')
    expect(
      client.getSnapshot().machines.some((m) => m.name === 'gpu-a100'),
    ).toBe(true)

    await client.machineRm('gpu-a100')
    expect(
      client.getSnapshot().machines.some((m) => m.name === 'gpu-a100'),
    ).toBe(false)

    expect((await client.kill('t1')).state).toBe('finished')
    await client.rm('t1')
    expect(core.terminals.has('t1')).toBe(false)
  })

  test('SeenTracker and unread/pinned semantics match herdr-app labels.md', async () => {
    expect(
      isTerminalUnread({ labels: {}, turn: 5, status: { state: 'idle' } }),
    ).toBe(false)
    expect(
      isTerminalUnread({
        labels: { 'herdr.seen': '2' },
        turn: 5,
        status: { state: 'idle' },
      }),
    ).toBe(true)
    expect(
      isTerminalUnread({
        labels: { 'herdr.seen': '5' },
        turn: 5,
        status: { state: 'done' },
      }),
    ).toBe(false)
    for (const state of ['blocked', 'error', 'working']) {
      expect(
        isTerminalUnread({
          labels: { 'herdr.seen': '0' },
          turn: 5,
          status: { state },
        }),
      ).toBe(false)
    }
    expect(isTerminalPinned({ labels: {} })).toBe(false)
    expect(isTerminalPinned({ labels: { 'herdr.pinned': '' } })).toBe(false)
    expect(isTerminalPinned({ labels: { 'herdr.pinned': '1' } })).toBe(true)

    const writes: Array<[string, Record<string, string>]> = []
    const tracker = new SeenTracker(async (terminal, labels) => {
      writes.push([terminal, labels])
    })

    // Initializes missing label at turn 0 once.
    expect(await tracker.markSeen({ address: 't1', turn: 0, labels: {} })).toBe(
      true,
    )
    expect(await tracker.markSeen({ address: 't1', turn: 0, labels: {} })).toBe(
      false,
    )
    expect(writes).toEqual([['t1', { 'herdr.seen': '0' }]])

    // Advances strictly upward on turn 3.
    expect(
      await tracker.markSeen({
        address: 't1',
        turn: 3,
        labels: { 'herdr.seen': '0' },
      }),
    ).toBe(true)
    // Never lowers when label is already >= turn.
    expect(
      await tracker.markSeen({
        address: 't1',
        turn: 3,
        labels: { 'herdr.seen': '4' },
      }),
    ).toBe(false)

    // Remote client marks unread (herdr.seen=2) while screen sits untouched -> passive markSeen does NOT overwrite.
    expect(
      await tracker.markSeen({
        address: 't1',
        turn: 3,
        labels: { 'herdr.seen': '2' },
      }),
    ).toBe(false)
    // Explicitly returning (`again = true`) raises it back to 3.
    expect(
      await tracker.markSeen(
        { address: 't1', turn: 3, labels: { 'herdr.seen': '2' } },
        true,
      ),
    ).toBe(true)

    // markUnread is no-op at turn 0, writes turn - 1 otherwise, and passive markSeen doesn't undo it.
    expect(
      await tracker.markUnread({ address: 't2', turn: 0, labels: {} }),
    ).toBe(false)
    expect(
      await tracker.markUnread({
        address: 't1',
        turn: 3,
        labels: { 'herdr.seen': '3' },
      }),
    ).toBe(true)
    expect(
      await tracker.markSeen({
        address: 't1',
        turn: 3,
        labels: { 'herdr.seen': '2' },
      }),
    ).toBe(false)

    // setPinned writes '1' or ''.
    await tracker.setPinned('t1', true)
    await tracker.setPinned('t1', false)
    expect(writes).toEqual([
      ['t1', { 'herdr.seen': '0' }],
      ['t1', { 'herdr.seen': '3' }],
      ['t1', { 'herdr.seen': '3' }],
      ['t1', { 'herdr.seen': '2' }],
      ['t1', { 'herdr.pinned': '1' }],
      ['t1', { 'herdr.pinned': '' }],
    ])
  })

  test('IPC dispatcher blocks fileRead/machineExec/doc.set and validates inputs', async () => {
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set('t1', makeTerminalRecord('t1'))
    await core.listen()

    const client = trackClient(new HerdrClient({ socketPath: core.socketPath }))
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    const seen = new SeenTracker<HerdrTerminal>((t, l) => client.label(t, l))
    const registry = new HerdrAttachRegistry()
    const events: HerdrAttachEvent[] = []
    const sender: HerdrIpcSender = {
      id: 7,
      isDestroyed: () => false,
      sendEvent: (_id, ev) => events.push(ev),
    }

    for (const method of [
      'fileRead',
      'file.read',
      'machineExec',
      'machine.exec',
      'doc.set',
      'docSet',
    ]) {
      await expect(
        dispatchHerdrRequest(client, seen, registry, sender, { method }),
      ).rejects.toThrow(/Unsupported Herdr IPC method/)
    }
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'get',
        terminal: '',
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'get',
        terminal: 'bad\x00id',
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'put',
        terminal: 't1',
        name: '../escape',
        dataBase64: 'AA==',
      }),
    ).rejects.toThrow(TypeError)

    const snap = (await dispatchHerdrRequest(client, seen, registry, sender, {
      method: 'getSnapshot',
    })) as HerdrSnapshot
    expect(snap.connection).toBe('connected')

    const renamed = (await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      {
        method: 'rename',
        terminal: 't1',
        title: '  Renamed via IPC  ',
      },
    )) as HerdrTerminal
    expect(renamed.labels[HERDR_TITLE_LABEL]).toBe('Renamed via IPC')

    const nudged: string[] = []
    await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      { method: 'send', terminal: 't1', text: 'ping' },
      {
        notifySent: (addr: string) => nudged.push(addr),
      } as never,
    )
    expect(nudged).toEqual(['t1'])

    await dispatchHerdrRequest(client, seen, registry, sender, {
      method: 'attach',
      streamId: 's1',
      opts: { terminal: 't1', cols: 80, rows: 24 },
    })
    expect(() =>
      registry.control(7, { type: 'ack', streamId: 's1', bytes: -1 }),
    ).toThrow(RangeError)
    registry.control(7, { type: 'ack', streamId: 's1', bytes: 4 })
    registry.closeSender(7)
    expect(events.length).toBe(0)

    // Machine management IPC dispatch & strict input validation.
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'machineAdd',
        input: {},
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'machineAdd',
        input: { target: 'user@host', via: ['ssh', 'host'] },
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'machineAdd',
        input: { target: 'user@host', name: 'bad/name' },
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'machineRename',
        input: { machine: 'a', newName: 'a' },
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'saveSettings',
        patch: { mutedTerminals: ['-bad'] },
      }),
    ).rejects.toThrow(TypeError)

    const addedViaIpc = (await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      {
        method: 'machineAdd',
        input: { via: 'docker exec -i devbox', name: 'devbox' },
      },
    )) as { name: string; via: boolean }
    expect(addedViaIpc.name).toBe('devbox')
    expect(addedViaIpc.via).toBe(true)
    await dispatchHerdrRequest(client, seen, registry, sender, {
      method: 'machineRename',
      input: { machine: 'devbox', newName: 'devbox2' },
    })
    await dispatchHerdrRequest(client, seen, registry, sender, {
      method: 'machineRm',
      machine: 'devbox2',
    })
    expect(
      client.getSnapshot().machines.some((m) => m.name === 'devbox2'),
    ).toBe(false)
  })

  test('multiplexes concurrent channel-0 RPCs with out-of-order replies and timeout', async () => {
    let held: { call: RpcCall; conn: FakeCoreConnection } | undefined
    const core = trackCore(
      new FakeHerdrCore({
        onRpc: (call, conn) => {
          if (
            call.method === 'terminal.get' &&
            call.params.terminal === 'slow'
          ) {
            held = { call, conn }
            return HANDLED
          }
          if (
            call.method === 'terminal.get' &&
            call.params.terminal === 'hang'
          ) {
            return HANDLED
          }
          return undefined
        },
      }),
    )
    core.terminals.set('fast', makeTerminalRecord('fast', { title: 'Fast' }))
    await core.listen()

    const client = trackClient(
      new HerdrClient({ socketPath: core.socketPath, rpcTimeoutMs: 60 }),
    )
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    const order: string[] = []
    const slowP = client.get('slow').then((t) => {
      order.push(t.address)
      return t
    })
    const fastP = client.get('fast').then((t) => {
      order.push(t.address)
      return t
    })
    expect((await fastP).title).toBe('Fast')
    await waitFor(() => held !== undefined)
    held!.conn.sendRpcResult(
      held!.call.id,
      makeTerminalRecord('slow', { title: 'Slow' }),
    )
    expect((await slowP).title).toBe('Slow')
    expect(order).toEqual(['fast', 'slow'])

    await expect(client.get('hang')).rejects.toThrow(/timed out/)
  })

  test('prepareRunParams pre-binds claude/pi/vela, marks AI engines with vela.gui=1, and leaves shells/templates clean', () => {
    const fixedId = '11111111-2222-4333-8444-555555555555'
    const opts = {
      idGenerator: () => fixedId,
      piTelemetryExtensionPath: '/tmp/vela-pi-telemetry.mjs',
    }

    // Claude inserts --session-id + session-scoped --settings hook before `--` prompt and sets vela.session + vela.gui.
    expect(
      prepareRunParams({ argv: ['claude', '--', '--resume later'] }, opts),
    ).toEqual({
      argv: [
        'claude',
        '--session-id',
        fixedId,
        '--settings',
        CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
        '--',
        '--resume later',
      ],
      labels: {
        'herdr.seen': '0',
        'vela.session': `claude:id:${fixedId}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })

    // Claude respects existing --resume / --session-id / -c without duplicating.
    expect(
      prepareRunParams({ argv: ['claude', '--resume', 'existing'] }, opts),
    ).toEqual({
      argv: [
        'claude',
        '--settings',
        CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
        '--resume',
        'existing',
      ],
      labels: { 'herdr.seen': '0', [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })
    expect(
      prepareRunParams({ argv: ['claude', '--session-id=abc'] }, opts),
    ).toEqual({
      argv: [
        'claude',
        '--settings',
        CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
        '--session-id=abc',
      ],
      labels: { 'herdr.seen': '0', [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })

    // pi inserts --session-id + -e <telemetry-ext> before `--` prompt on local launches and sets pi:id:<uuid> + vela.gui.
    expect(
      prepareRunParams({ argv: ['pi', '--', 'Check diff'] }, opts),
    ).toEqual({
      argv: [
        'pi',
        '--session-id',
        fixedId,
        '-e',
        '/tmp/vela-pi-telemetry.mjs',
        '--',
        'Check diff',
      ],
      labels: {
        'herdr.seen': '0',
        'vela.session': `pi:id:${fixedId}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(prepareRunParams({ argv: ['pi', '--no-session'] }, opts)).toEqual({
      argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs', '--no-session'],
      labels: { 'herdr.seen': '0', [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })

    // vela inserts --session and sets vela:id:<uuid> + vela.gui for both local and remote launches.
    expect(prepareRunParams({ argv: ['vela', 'Summarize'] }, opts)).toEqual({
      argv: ['vela', '--session', fixedId, 'Summarize'],
      labels: {
        'herdr.seen': '0',
        'vela.session': `vela:id:${fixedId}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(
      prepareRunParams({ argv: ['vela', 'Summarize'], on: 'buildbox' }, opts),
    ).toEqual({
      argv: ['vela', '--session', fixedId, 'Summarize'],
      on: 'buildbox',
      labels: {
        'herdr.seen': '0',
        'vela.session': `vela:id:${fixedId}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(
      prepareRunParams(
        { argv: ['vela', '--', '- Check logs'], on: 'buildbox' },
        opts,
      ),
    ).toEqual({
      argv: ['vela', '--session', fixedId, '--', '- Check logs'],
      on: 'buildbox',
      labels: {
        'herdr.seen': '0',
        'vela.session': `vela:id:${fixedId}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(
      prepareRunParams({ argv: ['vela', '--fork', 'prev'] }, opts),
    ).toEqual({
      argv: ['vela', '--fork', 'prev'],
      labels: { 'herdr.seen': '0', [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })

    // codex injects --no-daemon (never -c) + vela.gui; agy sets vela.gui only.
    expect(
      prepareRunParams({ argv: ['codex', '--', 'Fix bug'] }, opts),
    ).toEqual({
      argv: ['codex', '--no-daemon', '--', 'Fix bug'],
      labels: { 'herdr.seen': '0', [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })
    expect(
      prepareRunParams({ argv: ['agy', '--prompt-interactive=Hi'] }, opts),
    ).toEqual({
      argv: ['agy', '--prompt-interactive=Hi'],
      labels: { 'herdr.seen': '0', [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })

    // Shell and unknown custom templates get neither session injection nor vela.gui.
    expect(prepareRunParams({ argv: ['zsh'] }, opts)).toEqual({
      argv: ['zsh'],
      labels: { 'herdr.seen': '0' },
    })
    expect(
      prepareRunParams({ argv: ['custom-template', 'review'] }, opts),
    ).toEqual({
      argv: ['custom-template', 'review'],
      labels: { 'herdr.seen': '0' },
    })

    // Preserves caller-provided vela.session label.
    expect(
      prepareRunParams(
        {
          argv: ['claude'],
          labels: { 'vela.session': 'claude:id:custom-1' },
        },
        opts,
      ),
    ).toEqual({
      argv: [
        'claude',
        '--session-id',
        fixedId,
        '--settings',
        CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
      ],
      labels: {
        'herdr.seen': '0',
        'vela.session': 'claude:id:custom-1',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
  })

  test('prepareRunParams injects permission-bypass flags ONLY when bypassPermissions === true for claude/codex/agy, deduplicates before --, and never affects pi/vela/shells/templates', () => {
    const fixedId = '11111111-2222-4333-8444-555555555555'
    const opts = {
      idGenerator: () => fixedId,
      piTelemetryExtensionPath: '/tmp/vela-pi-telemetry.mjs',
    }

    // bypassPermissions: false never injects flags for any engine.
    expect(
      prepareRunParams(
        { argv: ['claude', '--', 'Check diff'], bypassPermissions: false },
        opts,
      ),
    ).toEqual({
      argv: [
        'claude',
        '--session-id',
        fixedId,
        '--settings',
        CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
        '--',
        'Check diff',
      ],
      labels: {
        'herdr.seen': '0',
        'vela.permission_mode': 'ask',
        'vela.session': `claude:id:${fixedId}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(
      prepareRunParams(
        { argv: ['codex', '--', 'Fix bug'], bypassPermissions: false },
        opts,
      ),
    ).toEqual({
      argv: ['codex', '--no-daemon', '--', 'Fix bug'],
      labels: {
        'herdr.seen': '0',
        'vela.permission_mode': 'ask',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(
      prepareRunParams(
        { argv: ['agy', '--prompt-interactive=Hi'], bypassPermissions: false },
        opts,
      ),
    ).toEqual({
      argv: ['agy', '--prompt-interactive=Hi'],
      labels: {
        'herdr.seen': '0',
        'vela.permission_mode': 'ask',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })

    // Claude: injects --dangerously-skip-permissions before `--` even if a permission flag appears after `--`, and strips bypassPermissions from wire params.
    const claudePrepared = prepareRunParams(
      {
        argv: ['claude', '--', '--permission-mode', 'plan'],
        bypassPermissions: true,
      },
      opts,
    )
    expect(claudePrepared).toEqual({
      argv: [
        'claude',
        '--session-id',
        fixedId,
        '--dangerously-skip-permissions',
        '--settings',
        CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
        '--',
        '--permission-mode',
        'plan',
      ],
      labels: {
        'herdr.seen': '0',
        'vela.permission_mode': 'bypass',
        'vela.session': `claude:id:${fixedId}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect('bypassPermissions' in claudePrepared).toBe(false)
    // Idempotent when passed back into prepareRunParams.
    expect(
      prepareRunParams(
        { argv: claudePrepared.argv as string[], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual(claudePrepared.argv)
    // Injects alongside --resume.
    expect(
      prepareRunParams(
        { argv: ['claude', '--resume', 'existing'], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual([
      'claude',
      '--dangerously-skip-permissions',
      '--settings',
      CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
      '--resume',
      'existing',
    ])
    // Respects existing Claude permission flags before `--`.
    for (const existing of [
      ['--dangerously-skip-permissions'],
      ['--allow-dangerously-skip-permissions'],
      ['--permission-mode', 'plan'],
      ['--permission-mode=acceptEdits'],
    ]) {
      expect(
        prepareRunParams(
          { argv: ['claude', ...existing], bypassPermissions: true },
          opts,
        ).argv,
      ).toEqual([
        'claude',
        '--session-id',
        fixedId,
        '--settings',
        CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
        ...existing,
      ])
    }

    // Codex: injects --dangerously-bypass-approvals-and-sandbox alongside --no-daemon (never -c), even if --yolo appears after `--`.
    const codexPrepared = prepareRunParams(
      { argv: ['codex', '--', '--yolo'], bypassPermissions: true },
      opts,
    )
    expect(codexPrepared).toEqual({
      argv: [
        'codex',
        '--no-daemon',
        '--dangerously-bypass-approvals-and-sandbox',
        '--',
        '--yolo',
      ],
      labels: {
        'herdr.seen': '0',
        'vela.permission_mode': 'bypass',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(codexPrepared.argv).not.toContain('-c')
    // Coexists cleanly with caller-provided --no-daemon and is idempotent.
    expect(
      prepareRunParams(
        { argv: ['codex', '--no-daemon', '--', 'Hi'], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual([
      'codex',
      '--dangerously-bypass-approvals-and-sandbox',
      '--no-daemon',
      '--',
      'Hi',
    ])
    expect(
      prepareRunParams(
        { argv: codexPrepared.argv as string[], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual(codexPrepared.argv)
    // Respects all existing Codex permission/sandbox flags before `--`.
    for (const existing of [
      ['--dangerously-bypass-approvals-and-sandbox'],
      ['--yolo'],
      ['-a', 'on-request'],
      ['--ask-for-approval', 'never'],
      ['--ask-for-approval=untrusted'],
      ['-s', 'workspace-write'],
      ['--sandbox', 'read-only'],
      ['--sandbox=danger-full-access'],
      ['--full-auto'],
      ['--approve-for-me'],
    ]) {
      expect(
        prepareRunParams(
          { argv: ['codex', ...existing], bypassPermissions: true },
          opts,
        ).argv,
      ).toEqual(['codex', '--no-daemon', ...existing])
    }

    // agy: injects --dangerously-skip-permissions keeping --prompt-interactive intact, dedupes before `--`, and ignores after `--`.
    const agyPrepared = prepareRunParams(
      {
        argv: [
          'agy',
          '--prompt-interactive=Check --dangerously-skip-permissions',
        ],
        bypassPermissions: true,
      },
      opts,
    )
    expect(agyPrepared).toEqual({
      argv: [
        'agy',
        '--dangerously-skip-permissions',
        '--prompt-interactive=Check --dangerously-skip-permissions',
      ],
      labels: {
        'herdr.seen': '0',
        'vela.permission_mode': 'bypass',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    expect(
      prepareRunParams(
        { argv: agyPrepared.argv as string[], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual(agyPrepared.argv)
    expect(
      prepareRunParams(
        {
          argv: ['agy', '--', '--dangerously-skip-permissions'],
          bypassPermissions: true,
        },
        opts,
      ).argv,
    ).toEqual([
      'agy',
      '--dangerously-skip-permissions',
      '--',
      '--dangerously-skip-permissions',
    ])
    expect(
      prepareRunParams(
        { argv: ['agy', '--sandbox'], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual(['agy', '--sandbox'])

    // pi, vela, zsh, and custom templates NEVER receive permission-bypass flags.
    expect(
      prepareRunParams(
        { argv: ['pi', '--', 'Inspect diff'], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual([
      'pi',
      '--session-id',
      fixedId,
      '-e',
      '/tmp/vela-pi-telemetry.mjs',
      '--',
      'Inspect diff',
    ])
    expect(
      prepareRunParams(
        { argv: ['vela', 'Summarize'], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual(['vela', '--session', fixedId, 'Summarize'])
    expect(
      prepareRunParams({ argv: ['zsh'], bypassPermissions: true }, opts).argv,
    ).toEqual(['zsh'])
    expect(
      prepareRunParams(
        { argv: ['custom-template', 'review'], bypassPermissions: true },
        opts,
      ).argv,
    ).toEqual(['custom-template', 'review'])
  })
})
