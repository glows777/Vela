import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

const REVIEW = {
  name: 'review',
  description: 'Review a change',
  body: 'Read the diff, then list risks.',
}

test('the model sees the skills index and loads a skill itself with read', async () => {
  const t = createTestVela({
    skills: [REVIEW],
    responses: [
      fauxToolCall('read', { path: '.skills/review/SKILL.md' }),
      fauxText('Following the review skill'),
    ],
  })
  await t.run('Review my change')
  const [first, second] = t.model.calls
  expect(first!.system).toContain('<available_skills>')
  expect(first!.system).toContain(
    `<location>${join(t.cwd, '.skills/review/SKILL.md')}</location>`,
  )
  expect(first!.system).not.toContain(REVIEW.body)
  expect(JSON.stringify(second!.toolResults)).toContain(
    'Read the diff, then list risks.',
  )
})

test('/skill:<name> args sends the skill body as the user message (SDK, without the CLI)', async () => {
  const t = createTestVela({ skills: [REVIEW], responses: [fauxText('ok')] })
  await t.run('/skill:review focus on tests')
  const text = t.model.calls[0]!.lastUserText
  expect(text).toStartWith(
    `<skill name="review" location="${join(t.cwd, '.skills/review/SKILL.md')}">`,
  )
  expect(text).toContain('Read the diff, then list risks.')
  expect(text).toEndWith('</skill>\n\nfocus on tests')
  // The system prompt stays the same: no per-session "active" state
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    previewPrompt: true,
  })
  expect(t.model.calls[0]!.system).toBe(snap.promptSnapshot!.systemPrompt)
})

test('a manual-only skill is not listed to the model but /skill:<name> still runs it', async () => {
  const t = createTestVela({
    skills: [{ ...REVIEW, disableModelInvocation: true }],
    responses: [fauxText('ok')],
  })
  await t.run('/skill:review')
  expect(t.model.calls[0]!.system).not.toContain('<available_skills>')
  expect(t.model.calls[0]!.lastUserText).toContain('Read the diff')
})

test('prompt templates from .vela/prompts expand with arguments; unknown /names go to the model unchanged', async () => {
  const t = createTestVela({
    files: {
      '.vela/prompts/fix.md':
        // biome-ignore lint/suspicious/noTemplateCurlyInString: ${@:2} is prompt-template placeholder syntax in this test fixture
        '---\ndescription: Fix a bug\n---\nFix $1 in ${@:2}',
    },
    responses: [fauxText('fixed'), fauxText('unknown')],
  })
  await t.run('/fix "the crash" a.ts b.ts')
  expect(t.model.calls[0]!.lastUserText).toBe('Fix the crash in a.ts b.ts')
  await t.run('/nothing here')
  expect(t.model.calls[1]!.lastUserText).toBe('/nothing here')
})

test('templates expand when queued into inbox during an active turn or steered on idle', async () => {
  const t = createTestVela({
    files: { '.vela/prompts/next.md': 'Then do $1' },
    responses: [
      () => {
        void t.runtime.prompt(t.sessionId, { text: '/next cleanup' })
        return fauxText('first')
      },
      fauxText('done'),
    ],
  })
  await t.run('start')
  const deadline = Date.now() + 3000
  while (t.model.calls.length < 2 && Date.now() < deadline) {
    await Bun.sleep(5)
  }
  await t.runtime.waitForIdle(t.sessionId)
  expect(t.model.calls[1]!.lastUserText).toBe('Then do cleanup')
})

test('AGENTS.md and skills go into the system prompt in pi order', async () => {
  const t = createTestVela({
    files: { 'AGENTS.md': 'Always use bun.' },
    skills: [REVIEW],
  })
  await t.ready()
  const system = (
    await t.runtime.sessions.inspect(t.sessionId, { previewPrompt: true })
  ).promptSnapshot!.systemPrompt
  expect(system).toContain(
    `<project_instructions path="${join(t.cwd, 'AGENTS.md')}">\nAlways use bun.\n</project_instructions>`,
  )
  const order = ['<rules>', '<project_context>', '<skills>', '<cwd>'].map(
    (tag) => system.indexOf(tag),
  )
  expect(order).toEqual([...order].sort((a, b) => a - b))
  expect(order.every((i) => i >= 0)).toBe(true)
  expect(system).not.toContain('[Tool call history]')
})

test('SDK options: noContextFiles loads none, appendSystemPrompt adds an <addendum>', async () => {
  const t = createTestVela({ files: { 'AGENTS.md': 'Always use bun.' } })
  const agentDir = tempDir('vela-res-agent-')
  const runtime = createRuntime({
    agentDir: agentDir.path,
    hostEnv: {},
    mcp: false,
    defaultModel: t.model,
    appendSystemPrompt: 'Answer in French.',
    trustOverride: () => true,
  })
  try {
    await runtime.ready()
    const s = await runtime.sessions.create({
      location: { environment: 'local', cwd: t.cwd },
    })
    await runtime.sessions.configure(s.id, { noContextFiles: true })
    const system = (
      await runtime.sessions.inspect(s.id, { previewPrompt: true })
    ).promptSnapshot!.systemPrompt
    expect(system).not.toContain('Always use bun.')
    expect(system).toContain('<addendum>\nAnswer in French.\n</addendum>')
  } finally {
    await runtime.dispose()
    agentDir.cleanup()
  }
})
