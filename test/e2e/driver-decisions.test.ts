import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { tempDir } from '@glows777/vela/testing'

for (const driver of ['claude-code', 'codex', 'pi']) {
  test(`${driver} commits the chosen option before answering its live child`, async () => {
    const dir = tempDir('vela-driver-decision-')
    const log = join(dir.path, 'peer.jsonl')
    writeFileSync(
      join(dir.path, 'config.json'),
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
    const rt = createRuntime({
      agentDir: dir.path,
      hostEnv: { HOME: dir.path },
    })
    try {
      const project = await rt.projects.create({
        name: 'decisions',
        cwd: dir.path,
        defaultDriver: driver,
      })
      const id = project.hubSessionId!
      if (driver !== 'pi') await rt.sessions.setMode(id, 'default')
      await rt.prompt(id, { text: 'native decision' })
      await rt.waitForIdle(id)
      expect((await rt.sessions.get(id))?.state).toBe('waiting_human')
      const [card] = await rt.approvals.list(id)
      if (driver !== 'pi') {
        await expect(
          rt.sessions.setMode(id, driver === 'codex' ? 'read-only' : 'plan'),
        ).rejects.toThrow('Session is busy')
        expect(await rt.approvals.list(id)).toEqual([card!])
      }
      expect(card?.summary).toContain(
        driver === 'claude-code' ? 'Allow Claude to use Read' : 'Choose',
      )
      if (driver === 'claude-code') {
        // A prompt can reach the daemon before the CLI has rendered its picker.
        await expect(rt.prompt(id, { text: 'please allow' })).rejects.toThrow(
          'Choose a listed permission option',
        )
        expect(await rt.approvals.list(id)).toEqual([card!])
      }
      await rt.approvals.resolve({
        approvalId: card!.id,
        decision: 'approved',
        optionId: driver === 'claude-code' ? 'allow' : 'once',
      })
      await rt.waitForIdle(id)
      expect((await rt.sessions.get(id))?.state).toBe('idle')
      const records = existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : []
      expect(records.filter((r) => r.launch)).toHaveLength(1)
      expect(records.filter((r) => r.decision)).toHaveLength(1)
      expect(records.find((r) => r.decision)?.decision).toEqual(
        driver === 'pi'
          ? { value: 'once' }
          : driver === 'codex'
            ? { action: 'accept', content: { choice: 'once' } }
            : { behavior: 'allow', updatedInput: { path: 'fixture' } },
      )
      const events = await rt.events.list({ sessionId: id })
      expect(
        events.filter(
          (e) => e.type === 'run_finished' && e.status === 'completed',
        ),
      ).toHaveLength(1)
      const messages = (await rt.sessions.messages({ sessionId: id })).messages
      expect(
        messages.some(
          (m) => m.role === 'assistant' && m.text.includes('decision received'),
        ),
      ).toBe(true)
      expect(await rt.projects.usage(project.id)).toMatchObject({
        records: 1,
        inputTokens: 12,
        outputTokens: 3,
      })
      if (driver !== 'pi') {
        await rt.prompt(id, { text: 'native decision two fields' })
        await rt.waitForIdle(id)
        const [choice] = await rt.approvals.list(id)
        await rt.approvals.resolve({
          approvalId: choice!.id,
          decision: 'approved',
          optionId: 'other',
        })
        const [quantity] = await rt.approvals.list(id)
        expect(quantity?.summary).toContain('Quantity')
        const fieldAnswers = async () =>
          (await rt.sessions.messages({ sessionId: id })).messages
            .filter(
              (message) =>
                message.runId === choice!.runId && message.role === 'user',
            )
            .map((message) => message.text)
        expect(await fieldAnswers()).toEqual([
          'native decision two fields',
          'other',
        ])
        await expect(
          rt.approvals.resolve({
            approvalId: quantity!.id,
            decision: 'approved',
            reason: '9',
          }),
        ).rejects.toThrow('numeric range')
        await rt.prompt(id, { text: '3' })
        await rt.waitForIdle(id)
        const answers = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
          .filter((r) => r.decision)
        expect(await fieldAnswers()).toEqual([
          'native decision two fields',
          'other',
          '3',
        ])
        expect(answers.at(-1)?.decision).toEqual({
          action: 'accept',
          content: { choice: 'other', quantity: 3 },
        })
        expect(await rt.projects.usage(project.id)).toMatchObject({
          runs: 2,
          records: 2,
        })
      }
      for (const decision of ['denied', 'cancelled'] as const) {
        await rt.prompt(id, { text: 'native decision' })
        await rt.waitForIdle(id)
        const [next] = await rt.approvals.list(id)
        await rt.approvals.resolve({ approvalId: next!.id, decision })
        await rt.waitForIdle(id)
        expect((await rt.sessions.get(id))?.state).toBe('idle')
        const last = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
          .filter((r) => r.decision)
          .at(-1)?.decision
        expect(last).toEqual(
          driver === 'pi'
            ? { cancelled: true }
            : driver === 'codex'
              ? { action: decision === 'denied' ? 'decline' : 'cancel' }
              : {
                  behavior: 'deny',
                  message: 'Permission was not granted by the user.',
                },
        )
      }
      await rt.prompt(id, { text: 'native decision' })
      await rt.waitForIdle(id)
      await rt.stop(id)
      expect(await rt.approvals.list(id)).toEqual([])
      await rt.prompt(id, { text: 'after stop' })
      await rt.waitForIdle(id)
      expect(
        (await rt.events.list({ sessionId: id }))
          .filter((e) => e.type === 'run_finished')
          .at(-1),
      ).toMatchObject({ status: 'completed' })
    } finally {
      await rt.dispose()
      dir.cleanup()
    }
  }, 15000)
}
