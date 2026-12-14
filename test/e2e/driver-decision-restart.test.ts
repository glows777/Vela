import { expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectRuntime } from '@glows777/vela'
import { tempDir } from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import type { LarkCard } from '../../packages/vela/src/lark/cards.ts'
import { listRuntimeSessionMessages } from '../../packages/vela/src/runtime/messages.ts'

async function until<T>(read: () => T | undefined, label: string) {
  const end = Date.now() + 7000
  while (Date.now() < end) {
    const result = read()
    if (result) return result
    await Bun.sleep(15)
  }
  throw Error(`Timed out waiting for ${label}`)
}
for (const driver of ['claude-code', 'codex', 'pi'])
  for (const crash of [
    'before click',
    'after decision commit',
    'before acknowledgement',
  ])
    test.concurrent(`${driver} resumes the original card after SIGKILL ${crash}`, async () => {
      const dir = tempDir('vela-native-restart-')
      const ledger = join(dir.path, 'peer.jsonl')
      const fixture = join(import.meta.dir, '../fixtures/driver-turns.mjs')
      writeFileSync(
        join(dir.path, 'config.json'),
        JSON.stringify({
          lark: { owners: ['ou_owner'], chats: ['oc_group'] },
          drivers: {
            [driver]: {
              command: process.execPath,
              args: [fixture, driver, ledger],
              env: {
                HOME: dir.path,
                VELA_DIR: dir.path,
                VELA_TEST_ROOT: dir.path,
              },
            },
          },
        }),
      )
      const records = (path: string) =>
        existsSync(path)
          ? readFileSync(path, 'utf8')
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((l) => JSON.parse(l))
          : []
      let daemon: ChildProcess | undefined
      let client: Awaited<ReturnType<typeof connectRuntime>> | undefined
      async function start(behavior = 'normal') {
        daemon = spawn(
          process.execPath,
          [
            join(import.meta.dir, '../fixtures/recovery/lark-card-daemon.ts'),
            dir.path,
            behavior,
            '[]',
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: dir.path,
              TMPDIR: process.env.TMPDIR,
            },
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          },
        )
        await once(daemon, 'message')
        client = await connectRuntime({ agentDir: dir.path, autoStart: false })
        return client
      }
      async function kill() {
        await client?.dispose()
        client = undefined
        if (daemon && daemon.exitCode === null && !daemon.signalCode) {
          const exit = once(daemon, 'exit')
          daemon.kill('SIGKILL')
          expect(await exit).toEqual([null, 'SIGKILL'])
        }
      }
      const wire = () => records(join(dir.path, 'transport.jsonl'))
      try {
        let rt = await start(
          crash === 'after decision commit' ? 'kill-on-decision' : 'normal',
        )
        const project = await rt.projects.create({
          name: 'crash',
          cwd: dir.path,
          defaultDriver: driver,
        })
        const id = project.hubSessionId!
        await rt.bindings.upsert({
          channel: 'lark',
          kind: 'direct',
          sessionId: id,
          externalId: 'oc_dm',
        })
        await rt.prompt(id, {
          text:
            crash === 'before acknowledgement'
              ? 'native decision hold acknowledgement'
              : 'native decision',
        })
        await rt.waitForIdle(id)
        const card = await until(
          () => wire().find((r) => r.type === 'card' && r.uuid),
          'original card',
        )
        const value = (card.card as LarkCard).body.elements
          .flatMap((e) => e.columns ?? [])
          .flatMap((c) => c.elements)
          .flatMap((b) => b.behaviors)
          .map((b) => b.value)
          .find(
            (v) => v.choice === (driver === 'claude-code' ? 'allow' : 'once'),
          )
        expect(value).toBeTruthy()
        const saved = (await rt.sessions.get(id))?.externalSessionId
        const pid = records(ledger).find((r) => r.launch).pid
        const action = {
          operator: { open_id: 'ou_owner', name: 'Owner' },
          context: { open_chat_id: 'oc_dm', open_message_id: card.id },
          action: { value },
        }
        if (crash === 'after decision commit') {
          const exit = once(daemon!, 'exit')
          daemon!.send({ click: action })
          expect(await exit).toEqual([null, 'SIGKILL'])
          await client?.dispose()
          client = undefined
        } else {
          if (crash === 'before acknowledgement') {
            expect(await click()).toBe('success')
            await until(
              () => records(ledger).find((r) => r.decision),
              'live protocol response',
            )
          }
          await kill()
        }
        await until(() => {
          try {
            process.kill(pid, 0)
          } catch {
            return true
          }
        }, 'original adapter exit')
        rt = await start()
        async function click() {
          const response = once(daemon!, 'message')
          daemon!.send({ click: action })
          return (await response)[0].toast.type
        }
        if (crash === 'before click') {
          expect((await rt.sessions.get(id))?.state).toBe('waiting_human')
          expect(await click()).toBe('success')
        }
        expect(await click()).toBe('info')
        await rt.waitForIdle(id)
        const peer = records(ledger)
        const launches = peer.filter((r) => r.launch)
        if (driver !== 'pi' && crash === 'before acknowledgement') {
          expect(launches).toHaveLength(1)
          expect(peer.filter((r) => r.decision)).toHaveLength(1)
          expect(
            (await rt.events.list({ sessionId: id }))
              .filter((e) => e.type === 'run_finished')
              .at(-1),
          ).toMatchObject({ status: 'interrupted' })
          expect(
            (await rt.sessions.messages({ sessionId: id })).messages.filter(
              (m) => m.role === 'assistant',
            ),
          ).toHaveLength(0)
          expect(await rt.approvals.list(id)).toHaveLength(0)
          await rt.prompt(id, { text: 'fresh input' })
          await rt.waitForIdle(id)
          const resumed = records(ledger).filter((r) => r.pid !== pid)
          if (driver === 'claude-code') {
            expect(resumed.find((r) => r.launch).args).toContain(saved)
            expect(
              resumed
                .filter((r) => r.req?.type === 'user')
                .map((r) => r.req.message.content[0].text),
            ).toEqual(['fresh input'])
            return
          }
          expect(
            resumed.find((r) => r.req?.method === 'thread/resume').req.params
              .threadId,
          ).toBe(saved)
          expect(
            resumed
              .filter((r) => r.req?.method === 'turn/start')
              .map((r) => r.req.params.input[0].text),
          ).toEqual(['fresh input'])
          return
        }
        expect(launches).toHaveLength(2)
        expect(launches[1].pid).not.toBe(pid)
        if (driver === 'pi') expect(launches[1].args).toContain(saved)
        else if (driver === 'codex')
          expect(
            peer.find((r) => r.req?.method === 'thread/resume').req.params
              .threadId,
          ).toBe(saved)
        else expect(launches[1].args).toContain(saved)
        const continuation = peer.filter(
          (r) =>
            r.pid === launches[1].pid &&
            (r.req?.type === 'user' ||
              r.req?.method === 'turn/start' ||
              r.req?.type === 'prompt'),
        )
        expect(continuation).toHaveLength(1)
        expect(JSON.stringify(continuation)).toContain(
          driver === 'claude-code' ? 'allow' : 'once',
        )
        if (crash === 'before acknowledgement') {
          expect(JSON.stringify(continuation)).toContain('unconfirmed')
          expect(
            (await rt.events.list({ sessionId: id })).some(
              (e) => e.type === 'notify' && e.level === 'warning',
            ),
          ).toBe(true)
        }
        const db = openDatabase({
          path: join(dir.path, 'vela.db'),
          readonly: true,
        })
        try {
          const assistant = listRuntimeSessionMessages(db, {
            sessionId: id,
          }).messages.filter((m) => m.role === 'assistant')
          expect(assistant).toHaveLength(1)
          expect(
            db.all(
              'SELECT message_id,input_tokens,output_tokens FROM usage_records WHERE session_id=?',
              id,
            ),
          ).toEqual([
            {
              message_id: assistant[0]!.id,
              input_tokens: 12,
              output_tokens: 3,
            },
          ])
          expect(
            db.all(
              "SELECT status FROM inbox_events WHERE session_id=? AND source='approval'",
              id,
            ),
          ).toEqual([{ status: 'done' }])
          expect(
            db.all(
              "SELECT id FROM outbox WHERE session_id=? AND json_extract(payload_json,'$.assistantMessageId')=?",
              id,
              assistant[0]!.id,
            ),
          ).toHaveLength(1)
        } finally {
          db.close()
        }
        expect(await rt.projects.usage(project.id)).toMatchObject({
          runs: 1,
          records: 1,
          inputTokens: 12,
          outputTokens: 3,
        })
        expect(
          (await rt.events.list({ sessionId: id })).filter(
            (e) => e.type === 'run_finished' && e.status === 'completed',
          ),
        ).toHaveLength(1)
      } finally {
        await kill()
        dir.cleanup()
      }
    }, 20000)
