import { afterEach, expect, test } from 'bun:test'
import {
  createFauxModel,
  fauxError,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

const checkpoint = `## Goal
Finish the alpha and beta checks.

## Constraints & Preferences
Keep the failure reason.

## Progress
### Done
- [x] Alpha passed; report.txt was written.
### In Progress
- [ ] Repair beta.
### Blocked
- Beta validation exits with code 7.

## Key Decisions
- Repair beta before running the final check.

## Next Steps
1. Fix beta validation, then run the final check.

## Critical Context
- beta exit 7: validation failed.`

const replies = () => Array.from({ length: 4 }, () => fauxText('noted'))

async function activeSummary(t: ReturnType<typeof createTestVela>) {
  const { branch } = await t.runtime.sessions.tree(t.sessionId)
  const comp = [...branch].reverse().find((e) => e.type === 'compaction')
  return comp?.type === 'compaction' ? comp.summary : ''
}

test('free-text checkpoint appends tool-derived file lists and reaches a resumed where-were-we turn', async () => {
  const t = createTestVela({
    files: { 'alpha.txt': 'alpha', 'beta.txt': 'beta' },
    responses: [
      [
        fauxToolCall('read', { path: 'beta.txt' }),
        fauxToolCall('read', { path: 'alpha.txt' }),
        fauxToolCall('read', { path: 'alpha.txt' }),
      ],
      fauxToolCall('edit', {
        path: 'beta.txt',
        edits: [{ oldText: 'beta', newText: 'fixed beta' }],
      }),
      fauxToolCall('write', {
        path: 'report.txt',
        content: 'alpha passed',
      }),
      fauxText('Alpha passed; report.txt written. Beta still exits 7.'),
      ...replies(),
    ],
    generate: [fauxText(checkpoint)],
  })
  await t.run('Check alpha and beta, keep the reason beta failed.')
  for (let i = 0; i < 3; i++) await t.run(`Recent question ${i}`)
  await t.runtime.sessions.compact(
    t.sessionId,
    'Keep the beta failure and what to do next',
  )
  const summary = await activeSummary(t)
  expect(summary).toContain(checkpoint)
  expect(summary).toContain('<read-files>\nalpha.txt\n</read-files>')
  expect(summary).toContain(
    '<modified-files>\nbeta.txt\nreport.txt\n</modified-files>',
  )
  expect(summary).not.toContain('Earlier tool output:')
  expect(summary).not.toContain('/snapshots/through-')
  expect(await t.readFile('report.txt')).toBe('alpha passed')
  const generated = t.model.calls.find((call) => call.kind === 'generate')!
  expect(generated.responseFormat?.type).not.toBe('json')
  expect(generated.lastUserText).toContain(
    'Keep the beta failure and what to do next',
  )
  expect(generated.lastUserText).toContain('## Next Steps')
  expect(generated.tools).toEqual([])
  // Recompact after another turn: prior files are still computed from recorded calls.
  await t.run('Keep going')
  t.model.pushGenerate(fauxText(checkpoint))
  await t.runtime.sessions.compact(t.sessionId)
  const again = await activeSummary(t)
  expect(again).toContain('<read-files>\nalpha.txt\n</read-files>')
  expect(again).toContain(
    '<modified-files>\nbeta.txt\nreport.txt\n</modified-files>',
  )
  expect(again).not.toContain('Earlier tool output:')
  const resumed = createTestVela({
    cwd: t.cwd,
    responses: [fauxText('Repair beta next.')],
  })
  await resumed.ready()
  await resumed.run('where were we?')
  const request = resumed.model.calls[0]!
  expect(request.lastUserText).toBe('where were we?')
  const context = JSON.stringify(request.prompt)
  expect(context).toContain('## Progress')
  expect(context).toContain('Alpha passed; report.txt was written.')
  expect(context).toContain('## Next Steps')
  expect(context).toContain('Fix beta validation, then run the final check.')
  expect(context).toContain('<modified-files>')
})

for (const nestedBranch of [false, true]) {
  test(`computed file lists survive ${nestedBranch ? 'nested branch summaries' : 'a branch summary'}, resume and later compaction`, async () => {
    const t = createTestVela({
      files: { 'reference.txt': 'reference' },
      responses: [
        fauxToolCall('write', { path: 'x.txt', content: 'finished' }),
        fauxText('x.txt written'),
        ...(nestedBranch
          ? [
              fauxToolCall('read', { path: 'reference.txt' }),
              fauxText('reference read'),
            ]
          : []),
      ],
      generate: [
        fauxText(checkpoint),
        ...(nestedBranch ? [fauxText(checkpoint)] : []),
      ],
    })
    await t.run('Write x.txt')
    const rootQuestion = (
      await t.runtime.sessions.tree(t.sessionId)
    ).entries.find((entry) => entry.type === 'message')!
    await t.runtime.sessions.navigateTree(t.sessionId, rootQuestion.id, {
      summarize: true,
    })
    const branchSummary = (
      await t.runtime.sessions.tree(t.sessionId)
    ).entries.find((entry) => entry.type === 'branch_summary')!
    expect(
      branchSummary.type === 'branch_summary' && branchSummary.summary,
    ).toContain('<modified-files>\nx.txt\n</modified-files>')
    if (nestedBranch) {
      await t.run('Read reference.txt')
      // Leaving the new branch must carry the file calls behind its earlier summary too.
      await t.runtime.sessions.navigateTree(t.sessionId, rootQuestion.id, {
        summarize: true,
      })
      const latest = (await t.runtime.sessions.tree(t.sessionId)).entries
        .filter((entry) => entry.type === 'branch_summary')
        .at(-1)!
      expect(latest.type === 'branch_summary' && latest.summary).toContain(
        '<modified-files>\nx.txt\n</modified-files>',
      )
    }
    const resumed = createTestVela({
      cwd: t.cwd,
      responses: [
        ...Array.from({ length: 4 }, () => fauxText('noted')),
        fauxText('Repair beta next.'),
      ],
      generate: [fauxText(checkpoint), fauxText(checkpoint)],
    })
    await resumed.ready()
    for (let i = 0; i < 3; i++) await resumed.run(`Recent question ${i}`)
    await resumed.runtime.sessions.compact(resumed.sessionId)
    const first = await activeSummary(resumed)
    expect(first).toContain('<modified-files>\nx.txt\n</modified-files>')
    if (nestedBranch)
      expect(first).toContain('<read-files>\nreference.txt\n</read-files>')
    expect(first).not.toContain('Earlier tool output:')
    // A compaction entry must keep the branch-summary provenance on the next compaction.
    await resumed.run('Continue')
    await resumed.runtime.sessions.compact(resumed.sessionId)
    expect(await activeSummary(resumed)).toContain(
      '<modified-files>\nx.txt\n</modified-files>',
    )
    await resumed.run('where were we?')
    expect(JSON.stringify(resumed.model.calls.at(-1)!.prompt)).toContain(
      '<modified-files>',
    )
  })
}

for (const copy of ['clone', 'fork'] as const) {
  test(`${copy} preserves branch-summary files through resumed compaction`, async () => {
    const t = createTestVela({
      files: { 'reference.txt': 'reference' },
      responses: [
        fauxToolCall('read', { path: 'reference.txt' }),
        fauxToolCall('write', { path: 'x.txt', content: 'finished' }),
        fauxText('done'),
        fauxText('new branch'),
        fauxText('next turn'),
      ],
      generate: [fauxText(checkpoint)],
    })
    await t.run('Read reference and write x.txt')
    const root = (await t.runtime.sessions.tree(t.sessionId)).entries.find(
      (e) => e.type === 'message',
    )!
    await t.runtime.sessions.navigateTree(t.sessionId, root.id, {
      summarize: true,
    })
    await t.run('Continue on this branch')
    await t.run('Fork here')
    const question = (await t.runtime.sessions.tree(t.sessionId)).entries.find(
      (e) => e.type === 'message' && e.message.content === 'Fork here',
    )!
    if (copy === 'clone')
      await t.runtime.sessions.clone(t.sessionId, { sessionId: 'copied' })
    else
      await t.runtime.sessions.fork(t.sessionId, question.id, {
        sessionId: 'copied',
      })
    const resumed = createTestVela({
      cwd: t.cwd,
      sessionId: 'copied',
      responses: [...replies(), fauxText('continue with x.txt')],
      generate: [fauxText(checkpoint), fauxText(checkpoint)],
    })
    await resumed.ready()
    for (let i = 0; i < 3; i++) await resumed.run(`Recent ${i}`)
    await resumed.runtime.sessions.compact(resumed.sessionId)
    await resumed.run('Continue')
    await resumed.runtime.sessions.compact(resumed.sessionId)
    expect(await activeSummary(resumed)).toContain(
      '<read-files>\nreference.txt\n</read-files>',
    )
    expect(await activeSummary(resumed)).toContain(
      '<modified-files>\nx.txt\n</modified-files>',
    )
    await resumed.run('where were we?')
    expect(JSON.stringify(resumed.model.calls.at(-1)!.prompt)).toContain(
      'x.txt',
    )
  })
}

for (const [label, response, error] of [
  [
    'provider error',
    fauxError('503 summary provider unavailable'),
    'summary provider unavailable',
  ],
  [
    'partial output',
    fauxText(checkpoint, { finishReason: 'length' }),
    'not fully generated',
  ],
  ['empty output', fauxText(''), 'not fully generated'],
  [
    'tool call',
    fauxToolCall('write', { path: 'oops.txt', content: 'oops' }),
    'tool calls',
  ],
] as const) {
  test(`a ${label} surfaces the failure and preserves live and saved history`, async () => {
    const t = createTestVela({ responses: replies(), generate: [response] })
    for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)
    const messages = JSON.stringify(t.messages)
    const { entries } = await t.runtime.sessions.tree(t.sessionId)
    const saved = entries.length
    await expect(t.runtime.sessions.compact(t.sessionId)).rejects.toThrow(error)
    await t.refreshMessages()
    expect(JSON.stringify(t.messages)).toBe(messages)
    const after = (await t.runtime.sessions.tree(t.sessionId)).entries
    expect(after).toEqual(entries)
    expect(after).toHaveLength(saved)
    expect(await activeSummary(t)).toBe('')
    expect(t.eventsOf('compaction_failed').at(-1)).toMatchObject({
      reason: 'manual',
      aborted: false,
      willRetry: false,
      errorMessage: expect.stringContaining(error),
    })
    expect(
      t.model.calls.filter((call) => call.kind === 'generate'),
    ).toHaveLength(1)
  })
}

const toolLoop = {
  files: { 'a.txt': 'alpha', 'b.txt': 'beta', 'c.txt': 'gamma' },
  limits: { summaryThreshold: 5_000 },
  responses: [
    fauxToolCall('read', { path: 'a.txt' }, { usage: { input: 100 } }),
    fauxToolCall('read', { path: 'b.txt' }, { usage: { input: 5_000 } }),
  ],
}

test('a later tool result can trigger another threshold summary in the same run', async () => {
  const t = createTestVela({
    ...toolLoop,
    responses: [
      ...toolLoop.responses,
      fauxToolCall('read', { path: 'c.txt' }, { usage: { input: 5_000 } }),
      fauxText('finished', { usage: { input: 100 } }),
    ],
    generate: [fauxText('Checked A.'), fauxText('Checked A and B.')],
  })
  await t.run('Check all files')
  expect(t.model.calls.map((call) => call.kind)).toEqual([
    'stream',
    'stream',
    'generate',
    'stream',
    'generate',
    'stream',
  ])
  expect(t.model.calls[3]!.lastUserText).toContain('Checked A.')
  expect(t.model.calls[4]!.lastUserText).toContain('<previous-summary>')
  expect(t.model.calls[5]!.lastUserText).toContain('Checked A and B.')
  expect(t.model.calls[5]!.toolResults[0]!.output).toContain('gamma')
  expect(t.eventsOf('run_started')).toHaveLength(1)
  expect(t.eventsOf('compaction_finished').map((e) => e.reason)).toEqual([
    'threshold',
    'threshold',
  ])
})

test('a failed mid-turn summary reports the error and lets a fitting request proceed', async () => {
  const t = createTestVela({
    ...toolLoop,
    responses: [
      ...toolLoop.responses,
      fauxText('finished', { usage: { input: 100 } }),
    ],
    generate: [fauxError('summary unavailable')],
  })
  await t.run('Check two files')
  expect(t.eventsOf('compaction_failed')).toMatchObject([
    {
      reason: 'threshold',
      aborted: false,
      errorMessage: expect.stringContaining('summary unavailable'),
    },
  ])
  expect(t.model.calls.map((call) => call.kind)).toEqual([
    'stream',
    'stream',
    'generate',
    'stream',
  ])
  const prompt = JSON.stringify(t.model.calls.at(-1)!.prompt)
  expect(prompt).toContain('alpha')
  expect(prompt).toContain('beta')
  expect(await activeSummary(t)).toBe('')
  expect(t.lastAssistantText()).toBe('finished')
})

test('stopping a mid-turn summary cancels the next request', async () => {
  const t = createTestVela({ ...toolLoop, generate: [fauxHang()] })
  const running = t.run('Check two files')
  const deadline = Date.now() + 3_000
  while (t.model.calls.at(-1)?.kind !== 'generate' && Date.now() < deadline)
    await Bun.sleep(5)
  await t.runtime.stop(t.sessionId)
  await running
  expect(t.model.calls.map((call) => call.kind)).toEqual([
    'stream',
    'stream',
    'generate',
  ])
  expect(t.eventsOf('compaction_failed')).toMatchObject([
    { reason: 'threshold', aborted: true },
  ])
  expect(t.eventsOf('run_finished').at(-1)?.status).toBe('stopped')
  expect(await activeSummary(t)).toBe('')
})

test('interrupting an overflow summary preserves history and a later prompt still works', async () => {
  let started!: () => void
  let release!: () => void
  const generating = new Promise<void>((resolve) => {
    started = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const model = createFauxModel({
    responses: [
      ...replies(),
      fauxError('400 prompt is too long: 250000 tokens > 200000 maximum'),
      fauxText('continued'),
    ],
    generate: [fauxText(checkpoint)],
  })
  const generate = model.doGenerate.bind(model)
  model.doGenerate = async (options) => {
    started()
    await held
    return generate(options)
  }
  const t = createTestVela({ model })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)
  const saved = (await t.runtime.sessions.tree(t.sessionId)).entries
  const running = t.run('overflow turn')
  await generating
  const stopping = t.runtime.stop(t.sessionId)
  release()
  await stopping
  await running
  // Only the interrupted turn's user message was added; no partial compaction entry was written
  expect(await activeSummary(t)).toBe('')
  expect(
    (await t.runtime.sessions.tree(t.sessionId)).entries.slice(0, saved.length),
  ).toEqual(saved)
  expect(t.eventsOf('compaction_failed').at(-1)).toMatchObject({
    aborted: true,
    willRetry: false,
  })
  await t.run('continue after interruption')
  expect(t.lastAssistantText()).toBe('continued')
})

for (const mode of ['manual', 'threshold', 'overflow', 'branch'] as const) {
  test(`${mode} summary uses the configured model output limit, independently of thresholds`, async () => {
    const model = createFauxModel({
      responses: [
        ...Array.from({ length: 4 }, (_, i) =>
          fauxText(
            'noted',
            mode === 'threshold' && i === 3 ? { usage: { input: 60000 } } : {},
          ),
        ),
        ...(mode === 'overflow'
          ? [
              fauxError(
                '400 prompt is too long: 250000 tokens > 200000 maximum',
              ),
            ]
          : []),
        ...(mode === 'threshold' || mode === 'overflow'
          ? [fauxText('continued')]
          : []),
      ],
      generate: [fauxText(checkpoint)],
    })
    let outputLimit: number | undefined
    const generate = model.doGenerate.bind(model)
    model.doGenerate = async (options) => {
      outputLimit = options.maxOutputTokens
      return generate(options)
    }
    const t = createTestVela({
      model: 'local/checkpoint',
      providers: {
        local: {
          models: [{ id: 'checkpoint', maxTokens: 32000 }],
          createModel: () => model,
        },
      },
      limits: {
        summaryThreshold: mode === 'threshold' ? 50000 : 1e9,
      },
    })
    for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)
    if (mode === 'threshold') {
      // Post-turn threshold auto-compaction ran at the end of turn 4; next turn continues cleanly.
      await t.run('continue')
    } else if (mode === 'overflow') {
      await t.run('continue')
    } else if (mode === 'branch') {
      const target = (await t.runtime.sessions.tree(t.sessionId)).entries.find(
        (entry) => entry.type === 'message',
      )!
      await t.runtime.sessions.navigateTree(t.sessionId, target.id, {
        summarize: true,
      })
    } else {
      await t.runtime.sessions.compact(t.sessionId)
    }
    expect(outputLimit).toBe(8192)
    expect(model.calls.filter((call) => call.kind === 'generate')).toHaveLength(
      1,
    )
    expect(t.eventsOf('compaction_failed')).toEqual([])
  })
}
