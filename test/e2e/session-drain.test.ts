import { afterEach, expect, test } from 'bun:test'
import {
  fauxHang,
  fauxSummary,
  fauxText,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

for (const operation of ['compact', 'summarized tree'] as const) {
  test(`running turn and disposed runtime reject ${operation} without a summary model request or branch change`, async () => {
    const t = createTestVela({
      responses: [
        ...Array.from({ length: 4 }, (_, i) => fauxText(`answer ${i}`)),
        fauxHang('busy'),
      ],
      generate: [fauxSummary()],
      allowPendingResponses: true,
    })
    for (let i = 0; i < 4; i++) await t.run(`question ${i}`)
    const treeBefore = await t.runtime.sessions.tree(t.sessionId)
    const target = treeBefore.entries.find(
      (entry) => entry.type === 'message' && entry.message.role === 'user',
    )!

    t.clearEvents()
    const running = t.run('hold session')
    while (!t.streamedText()) await Bun.sleep(1)
    const callsWhileBusy = t.model.calls.length
    const leafWhileBusy = (await t.runtime.sessions.tree(t.sessionId)).leafId

    await expect(
      operation === 'compact'
        ? t.runtime.sessions.compact(t.sessionId)
        : t.runtime.sessions.navigateTree(t.sessionId, target.id, {
            summarize: true,
          }),
    ).rejects.toThrow(/running/i)
    expect(t.model.calls).toHaveLength(callsWhileBusy)
    expect((await t.runtime.sessions.tree(t.sessionId)).leafId).toBe(
      leafWhileBusy,
    )

    await t.runtime.stop(t.sessionId)
    await running
    const leafAfterStop = (await t.runtime.sessions.tree(t.sessionId)).leafId

    await t.runtime.dispose()
    await expect(
      operation === 'compact'
        ? t.runtime.sessions.compact(t.sessionId)
        : t.runtime.sessions.navigateTree(t.sessionId, target.id, {
            summarize: true,
          }),
    ).rejects.toThrow()
    expect(t.model.calls).toHaveLength(callsWhileBusy)
    expect(leafAfterStop).toBeDefined()
  })
}
