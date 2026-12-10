import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'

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
      await send('first')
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
      if (driver !== 'pi') {
        expect(await rt.sessions.setMode(id, 'plan')).toBe('plan')
        expect(
          calls('session/set_config_option').map((r) => r.req.params.configId),
        ).toEqual(['choice-0', 'choice-1', 'choice-2'])
      }
      await hold('hold')
      await rt.steer(id, 'adjust')
      await rt.waitForIdle(id)
      expect((await finishes(id)).at(-1)).toBe('completed')
      await hold('idle-race')
      await rt.steer(id, 'next turn')
      await rt.waitForIdle(id)
      if (driver !== 'pi') {
        expect(calls('session/prompt').at(-1)?.req.params.prompt).toEqual([
          { type: 'text', text: 'next turn' },
        ])
        expect(
          calls('_session/steering').at(-1)?.req.params._meta.steering
            .idleBehavior,
        ).toBe('promptRequired')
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
      expect(records().filter((row) => row.launch)).toHaveLength(1)
      if (driver === 'pi') {
        for (const result of [
          await rt.sessions.clone(id),
          await rt.sessions.fork(id, 'native-entry'),
        ]) {
          expect(result.cancelled).toBe(false)
          const child = await rt.sessions.get(result.sessionId!)
          expect(child?.parentSessionId).toBe(id)
          expect(child?.externalSessionId).not.toBe(identity)
        }
        expect((await rt.sessions.get(id))?.externalSessionId).toBe(identity)
      }
      if (driver === 'claude-code') {
        await rt.bindings.upsert({
          projectId: project.id,
          channel: 'fixture',
          kind: 'group',
          externalId: 'group',
        })
        await send('from channel')
        expect(
          records()
            .filter((row) => row.launch)
            .map((row) => [row.args, row.token]),
        ).toEqual([
          [[], 'fixture-only'],
          [['--hide-claude-auth'], undefined],
        ])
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
      else {
        expect(calls('session/resume').at(-1)?.req.params.sessionId).toBe(
          identity,
        )
        expect(calls('session/new')).toHaveLength(1)
      }
      await send('exit')
      expect((await finishes(id)).at(-1)).toBe('failed')
      await send('retry')
      expect((await finishes(id)).at(-1)).toBe('completed')
    } finally {
      await rt.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
}
