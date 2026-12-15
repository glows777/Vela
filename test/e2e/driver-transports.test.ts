import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'

for (const driver of ['claude-code', 'codex'])
  test(`${driver} commits only confirmed SDK modes and never exposes a pending change`, async () => {
    const claude = driver === 'claude-code'
    const dir = mkdtempSync(join(tmpdir(), 'vela-driver-mode-'))
    const log = join(dir, 'requests.jsonl')
    const gate = join(dir, 'release')
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        drivers: {
          [driver]: {
            command: process.execPath,
            args: [
              join(import.meta.dir, '../fixtures/driver-turns.mjs'),
              driver,
              log,
            ],
          },
        },
      }),
    )
    const start = () =>
      createRuntime({
        agentDir: dir,
        hostEnv: { HOME: dir, TEST_MODE_GATE: gate },
      })
    let rt = start()
    const records = () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    const modes = () =>
      claude
        ? records()
            .filter((r) => r.launch)
            .map((r) => r.args[r.args.indexOf('--permission-mode') + 1])
        : records()
            .filter(
              (r) =>
                r.req?.method === 'thread/resume' ||
                (r.req?.method === 'thread/start' && !r.req.params.ephemeral),
            )
            .map((r) => r.req.params.permissions ?? r.req.params.sandbox)
    try {
      const { id } = await rt.sessions.create({
        driver,
        location: { environment: 'local', cwd: dir },
      })
      const send = async (text: string) => {
        await rt.prompt(id, { text })
        await rt.waitForIdle(id)
        expect(
          (await rt.sessions.messages({ sessionId: id })).messages.at(-1)?.role,
        ).toBe('assistant')
      }
      await expect(
        rt.sessions.setMode(id, 'bypassPermissions'),
      ).rejects.toThrow('Unsupported')
      if (claude) await rt.sessions.setMode(id, 'default')
      expect(existsSync(log)).toBe(false)
      await send('first')
      const identity = (await rt.sessions.get(id))!.externalSessionId
      expect(modes()).toEqual([claude ? 'default' : ':danger-full-access'])
      if (claude) await rt.sessions.setMode(id, 'plan')
      const pending = rt.sessions.setMode(
        id,
        claude ? 'dontAsk' : 'workspace-write',
      )
      const deadline = Date.now() + 3000
      while (
        !records().some((r) =>
          claude
            ? r.req?.request?.mode === 'dontAsk'
            : r.req?.params?.sandbox === 'workspace-write',
        )
      ) {
        if (Date.now() >= deadline)
          throw Error(`${driver} never received the mode request`)
        await Bun.sleep(10)
      }
      try {
        await expect(rt.prompt(id, { text: 'overlap' })).rejects.toThrow(
          'in progress',
        )
        await expect(rt.sessions.setMode(id, 'default')).rejects.toThrow('busy')
        expect(
          records().filter(
            (r) => r.req?.type === 'user' || r.req?.method === 'turn/start',
          ),
        ).toHaveLength(1)
      } finally {
        writeFileSync(gate, 'release')
        await expect(pending).rejects.toThrow(
          claude ? 'permission mode' : 'Codex rejected thread/resume',
        )
      }
      await send('after rejection')
      await rt.dispose()
      rt = start()
      await send('after restart')
      const history = claude
        ? ['default', 'plan', 'plan']
        : [
            ':danger-full-access',
            'workspace-write',
            ':danger-full-access',
            ':danger-full-access',
          ]
      expect(modes()).toEqual(history)
      await rt.dispose()
      rt = start()
      await rt.sessions.setMode(id, claude ? 'acceptEdits' : 'read-only')
      await send('after cold change')
      expect(modes()).toEqual([
        ...history,
        claude ? 'acceptEdits' : ':read-only',
      ])
      if (!claude) {
        await expect(
          rt.sessions.setMode(id, 'workspace-write'),
        ).rejects.toThrow('Codex rejected thread/resume')
        await send('prior restriction')
        await rt.dispose()
        rt = start()
        await send('prior restriction after restart')
        expect(modes().slice(-3)).toEqual([
          'workspace-write',
          ':read-only',
          ':read-only',
        ])
      }
      expect((await rt.sessions.get(id))!.externalSessionId).toBe(identity)
    } finally {
      await rt.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15000)

for (const driver of ['claude-code', 'codex', 'pi']) {
  test(`${driver} streams, steers, cancels, switches options and resumes its saved identity`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-transports-'))
    const log = join(dir, 'requests.jsonl')
    const fixture = join(import.meta.dir, '../fixtures/driver-turns.mjs')
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        drivers: {
          [driver]: { command: process.execPath, args: [fixture, driver, log] },
        },
      }),
    )
    const start = () =>
      createRuntime({
        agentDir: dir,
        hostEnv: { HOME: dir, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-only' },
      })
    let rt = start()
    let forkedChild: string | undefined
    const records = () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    const calls = (method: string) =>
      records().filter((row) => (row.req?.method ?? row.req?.type) === method)
    const finishes = async (id: string) =>
      (await rt.events.list({ sessionId: id }))
        .filter((e) => e.type === 'run_finished')
        .map((e) => e.status)
    try {
      const project = await rt.projects.create({
        name: 'driver',
        cwd: dir,
        defaultDriver: driver,
      })
      const id = project.hubSessionId!
      const deltas: string[] = []
      let release: undefined | (() => void)
      rt.events.subscribeDeltas((e) => {
        if (e.type === 'text_delta' || e.type === 'thinking_delta') {
          deltas.push(e.delta)
          if (e.delta === '🌱') release?.()
        }
      })
      const send = async (text: string) => {
        await rt.prompt(id, { text })
        await rt.waitForIdle(id)
      }
      const hold = async (text: string) => {
        const start = new Promise<void>((done) => {
          release = done
        })
        await rt.prompt(id, { text })
        await start
        release = undefined
      }
      if (driver === 'codex') await rt.sessions.setThinkingLevel(id, 'low')
      await send('first')
      if (driver === 'codex') {
        expect(calls('thread/start').map((r) => r.req.params)).toMatchObject([
          {
            ephemeral: false,
            permissions: ':danger-full-access',
            approvalPolicy: 'never',
          },
        ])
        expect(calls('thread/settings/update')).toHaveLength(0)
      }
      expect(await finishes(id)).toEqual(['completed'])
      for (const [query, role] of [
        ['first', 'user'],
        ['🌱', 'assistant'],
      ]) {
        const hits = await rt.sessions.searchMessages({
          query: query!,
          projectId: project.id,
        })
        expect(
          hits.some((hit) => hit.sessionId === id && hit.role === role),
        ).toBe(true)
      }
      expect(await rt.sessions.searchMessages({ query: 'thought' })).toEqual([])
      expect(deltas).toEqual(
        driver === 'pi' ? ['thought', '🌱', 'retry'] : ['thought', '🌱'],
      )
      const identity = (await rt.sessions.get(id))?.externalSessionId
      expect(identity).toBeTruthy()
      const model = driver === 'pi' ? 'fixture/b' : 'b'
      expect((await rt.sessions.setModel(id, model)).ref).toBe(model)
      expect(await rt.sessions.setThinkingLevel(id, 'high')).toBe('high')
      if (driver === 'codex') {
        expect(await rt.sessions.setMode(id, 'read-only')).toBe('read-only')
        expect(
          calls('thread/settings/update').map((row) => row.req.params),
        ).toEqual([
          { threadId: identity, model: 'b' },
          { threadId: identity, effort: 'high' },
        ])
        expect(calls('thread/resume').at(-1).req.params).toMatchObject({
          threadId: identity,
          permissions: ':read-only',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
        })
      } else if (driver !== 'pi') {
        expect(await rt.sessions.setMode(id, 'plan')).toBe('plan')
        expect(
          calls('control_request')
            .map((row) => row.req.request)
            .slice(-3),
        ).toEqual([
          { subtype: 'set_model', model: 'b' },
          { subtype: 'apply_flag_settings', settings: { effortLevel: 'high' } },
          { subtype: 'set_permission_mode', mode: 'plan' },
        ])
      }
      await hold('hold')
      if (driver !== 'pi')
        await expect(rt.sessions.setMode(id, 'default')).rejects.toThrow(
          'Session is busy',
        )
      await rt.steer(id, 'adjust')
      await rt.waitForIdle(id)
      expect((await finishes(id)).at(-1)).toBe('completed')
      if (driver === 'codex') {
        const replies = (
          await rt.sessions.messages({ sessionId: id })
        ).messages.filter((row) => row.role === 'assistant')
        expect(replies.map((row) => row.text)).toEqual(['🌱', '🌱\n\nadjusted'])
        expect((await rt.projects.usage(project.id)).records).toBe(2)
      }
      await hold('idle-race')
      await rt.steer(id, 'next turn')
      await rt.waitForIdle(id)
      if (driver === 'codex') {
        expect(calls('turn/start').at(-1).req.params.input).toEqual([
          { type: 'text', text: 'next turn', text_elements: [] },
        ])
        expect(
          calls('turn/steer').map((row) => row.req.params.input[0].text),
        ).toEqual(['adjust', 'next turn'])
      } else if (driver !== 'pi') {
        expect(calls('user').map((r) => r.req.message.content[0].text)).toEqual(
          ['first', 'hold', 'adjust', 'idle-race', 'next turn'],
        )
        expect(new Set(calls('user').map((r) => r.req.uuid)).size).toBe(5)
        const parts = (
          await rt.sessions.messages({ sessionId: id })
        ).messages.filter((row) => row.role === 'assistant')
        expect(parts.map((row) => row.text)).toEqual(['🌱', '🌱', '🌱', '🌱'])
      } else {
        expect(calls('prompt').at(-1)?.req.message).toBe('next turn')
        expect(calls('clear_queue')).toHaveLength(1)
        await send('handled')
        expect((await finishes(id)).at(-1)).toBe('completed')
      }
      await hold('hold')
      await rt.stop(id)
      await rt.waitForIdle(id)
      expect((await finishes(id)).at(-1)).toBe('stopped')
      expect(records().filter((row) => row.launch)).toHaveLength(
        driver === 'codex' ? 3 : 1,
      )
      if (driver === 'codex') {
        expect(calls('turn/interrupt')).toHaveLength(1)
        await send('after stop')
        const info = await rt.sessions.branchInfo(id)
        expect(info.canClone).toBe(true)
        const first = info.entries.find((row) => row.role === 'assistant')!
        expect(first.forkPosition).toBe('at')
        const position = 'at' as const
        await expect(
          rt.sessions.fork(id, 'unknown', { position }),
        ).rejects.toThrow('fork point')
        for (const result of [
          await rt.sessions.clone(id),
          await rt.sessions.fork(id, first.id, { position }),
        ]) {
          expect(result.cancelled).toBe(false)
          const child = await rt.sessions.get(result.sessionId!)
          forkedChild = child!.id
          expect(child?.parentSessionId).toBe(id)
          expect(child?.externalSessionId).not.toBe(identity)
        }
        expect(
          calls('thread/resume').map((row) => row.req.params.threadId),
        ).toEqual([identity, identity])
        for (const call of calls('thread/fork'))
          expect(call.req.params).toMatchObject({
            permissions: ':danger-full-access',
            approvalPolicy: 'never',
          })
        const cuts = calls('thread/fork').map(
          (row) => row.req.params.lastTurnId,
        )
        expect(cuts).toHaveLength(2)
        expect(cuts[0]).not.toBe(cuts[1])
        await send('revoke first')
        await expect(
          rt.sessions.fork(id, first.id, { position }),
        ).rejects.toThrow('completed Codex turn')
        expect(calls('thread/fork')).toHaveLength(2)
        await send('reject point')
        const rejected = (await rt.sessions.branchInfo(id)).entries
          .filter((row) => row.role === 'assistant')
          .at(-1)!
        const children = await rt.sessions.list()
        await expect(
          rt.sessions.fork(id, rejected.id, { position }),
        ).rejects.toThrow('Codex rejected thread/fork')
        expect(calls('thread/fork').at(-1).req.params.lastTurnId).toBe(
          'reject point',
        )
        expect((await rt.sessions.list()).map((s) => s.id).sort()).toEqual(
          children.map((s) => s.id).sort(),
        )
      }
      if (driver === 'pi') {
        const info = await rt.sessions.branchInfo(id)
        expect(info.native).toBe(false)
        expect(info.canClone).toBe(true)
        const point = info.entries.find(
          (row) => row.role === 'user' && row.text === 'first',
        )!
        expect(point.forkPosition).toBe('before')
        await expect(rt.sessions.fork(id, 'unknown-cursor')).rejects.toThrow()
        for (const result of [
          await rt.sessions.clone(id),
          await rt.sessions.fork(id, point.id),
        ]) {
          expect(result.cancelled).toBe(false)
          const child = await rt.sessions.get(result.sessionId!)
          forkedChild = child!.id
          expect(child?.parentSessionId).toBe(id)
          expect(child?.externalSessionId).not.toBe(identity)
        }
        expect((await rt.sessions.get(id))?.externalSessionId).toBe(identity)
        expect(calls('fork').at(-1)?.req.entryId).toBe('native-first')
        await send('first')
        const repeated = (await rt.sessions.branchInfo(id)).entries.filter(
          (row) => row.text === 'first',
        )
        expect(repeated).toHaveLength(2)
        await rt.sessions.fork(id, repeated[1]!.id)
        expect(calls('fork').at(-1)?.req.entryId).toMatch(/^native-first-\d+$/)
      }
      if (driver === 'claude-code') {
        await rt.bindings.upsert({
          projectId: project.id,
          channel: 'fixture',
          kind: 'group',
          externalId: 'group',
        })
        await send('from channel')
        const launches = records().filter((row) => row.launch)
        expect(launches.map((r) => r.token)).toEqual([
          'fixture-only',
          undefined,
        ])
        expect(launches[0].args).toContain('bypassPermissions')
        expect(launches[1].args).toContain('plan')
        expect(launches[1].args).not.toContain('bypassPermissions')
        expect(launches[0].args).toContain('--session-id')
        expect(launches[1].args).toContain('--resume')
        expect(launches[1].args).toContain(identity)
        expect(
          calls('control_request').find(
            (r) => r.req.request.subtype === 'interrupt',
          ).req.request.cancel_queued,
        ).toBe(true)
        const info = await rt.sessions.branchInfo(id)
        expect(info.canClone).toBe(true)
        expect(
          info.entries.find((row) => row.role === 'user')?.forkPosition,
        ).toBeUndefined()
        const assistant = info.entries.find((row) => row.role === 'assistant')!
        expect(assistant.forkPosition).toBe('at')
        const fork = await rt.sessions.fork(id, assistant.id, {
          position: 'at',
        })
        expect(fork.cancelled).toBe(false)
        forkedChild = fork.sessionId!
        expect(
          (await rt.sessions.get(forkedChild))?.externalSessionId,
        ).not.toBe(identity)
      }
      await rt.dispose()
      rt = start()
      await send('resume')
      expect((await finishes(id)).at(-1)).toBe('completed')
      if (driver === 'pi')
        expect(
          records()
            .filter((row) => row.launch)
            .at(-1).args,
        ).toContain(identity)
      else if (driver === 'codex') {
        expect(calls('thread/resume').at(-1).req.params.threadId).toBe(identity)
        expect(
          calls('thread/start').filter((r) => !r.req.params.ephemeral),
        ).toHaveLength(1)
        expect(calls('thread/resume').at(-1).req.params.permissions).toBe(
          ':read-only',
        )
        expect(
          calls('thread/settings/update')
            .map((row) => row.req.params.effort)
            .filter(Boolean),
        ).toEqual(['high'])
      } else {
        const launches = records().filter((row) => row.launch)
        expect(launches.at(-1).args).toContain(identity)
        expect(
          launches.filter((r) => r.args.includes('--session-id')),
        ).toHaveLength(1)
      }

      const beforeExit = (await finishes(id)).length
      const sent = () =>
        driver === 'codex'
          ? calls('turn/start').map(({ req }) => [
              req.params.threadId,
              req.params.input[0].text,
            ])
          : calls('user').map(({ req }) => [
              req.session_id,
              req.message.content[0].text,
            ])
      const beforeSend = sent().length
      await send('exit')
      if (driver !== 'pi') {
        expect((await finishes(id)).slice(beforeExit)).toEqual(['interrupted'])
        // Recovery must not replay an accepted input whose outcome is unknown.
        await rt.dispose()
        rt = start()
      } else {
        expect((await finishes(id)).at(-1)).toBe('failed')
      }
      await send('retry')
      if (driver !== 'pi') {
        expect((await finishes(id)).slice(beforeExit)).toEqual([
          'interrupted',
          'completed',
        ])
        expect(sent().slice(beforeSend)).toEqual([
          [identity, 'exit'],
          [identity, 'retry'],
        ])
      } else {
        expect((await finishes(id)).at(-1)).toBe('completed')
      }
      if (forkedChild) {
        const childIdentity = (await rt.sessions.get(forkedChild))!
          .externalSessionId
        await rt.prompt(forkedChild, { text: 'continue child' })
        await rt.waitForIdle(forkedChild)
        expect((await finishes(forkedChild)).at(-1)).toBe('completed')
        if (driver === 'codex')
          expect(calls('thread/resume').at(-1).req.params).toMatchObject({
            threadId: childIdentity,
            permissions: ':danger-full-access',
            approvalPolicy: 'never',
          })
        if (driver === 'claude-code') {
          const child = records()
            .filter((r) => r.launch)
            .at(-1)
          expect(child.args).toContain(childIdentity)
          expect(child.args).toContain('bypassPermissions')
        }
        expect((await rt.sessions.get(forkedChild))?.externalSessionId).toBe(
          childIdentity,
        )
        expect((await rt.sessions.get(id))?.externalSessionId).toBe(identity)
        if (driver !== 'pi') {
          const clone = (await rt.sessions.clone(forkedChild)).sessionId!
          const choice = driver === 'codex' ? 'read-only' : 'dontAsk'
          await rt.sessions.setMode(clone, choice)
          await rt.prompt(clone, { text: 'restricted clone' })
          await rt.waitForIdle(clone)
          expect(await finishes(clone)).toEqual(['completed'])
          if (driver === 'codex')
            expect(calls('thread/resume').at(-1).req.params.permissions).toBe(
              ':read-only',
            )
          else
            expect(
              records()
                .filter((r) => r.launch)
                .at(-1).args,
            ).toContain(choice)
        }
      }
    } finally {
      await rt.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
}
