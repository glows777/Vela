import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VelaExtension } from '@glows777/vela/extension-api'
import { z } from 'zod'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

/** The `<tools>` section of a system prompt, or '' when it has none */
function toolsSection(system: string): string {
  const start = system.indexOf('<tools>')
  const end = system.indexOf('</tools>')
  return start === -1 || end === -1 ? '' : system.slice(start, end)
}

async function previewSystem(
  t: ReturnType<typeof createTestVela>,
): Promise<string> {
  await t.ready()
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    previewPrompt: true,
  })
  return snap.promptSnapshot!.systemPrompt
}

test.each(['topic', 'work'] as const)(
  'a %s child keeps its structured decision guidance across a wait and its resolution',
  async (kind) => {
    const question = 'Which region should host the preview?'
    const option = { id: 'eu-west', label: 'Western Europe' }
    const t = createTestVela({
      responses: [
        fauxToolCall('wait_for_input', { question, options: [option] }),
        fauxText(question),
        fauxText('Region selected'),
      ],
    })
    await t.ready()
    const project = await t.runtime.projects.getByCwd(t.cwd)
    const { id } = await t.runtime.sessions.create({
      projectId: project!.id,
      kind,
    })
    await t.runtime.prompt(id, { text: 'Configure the preview' })
    await t.runtime.waitForIdle(id)
    const [pending] = await t.runtime.approvals.list(id)
    await t.runtime.approvals.resolve({
      approvalId: pending!.id,
      decision: 'approved',
      optionId: option.id,
    })
    await t.runtime.waitForIdle(id)

    const [first, waiting, resumed] = t.model.calls
    expect(first!.system).toContain(
      'Use wait_for_input only for a direct human reply or choice in the current chat or Desktop thread.',
    )
    expect(first!.system).toContain(
      'Ask one clear question, include options when useful, and end the turn.',
    )
    expect(first!.system).toContain(
      'For GitHub issues, PR reviews, CI, or other external events, set up subscriptions and end the turn normally.',
    )
    expect(waiting!.system).toBe(first!.system)
    expect(resumed!.system).toBe(first!.system)
    expect(resumed!.system).not.toContain(question)
    expect(resumed!.system).not.toContain(option.id)
    expect(resumed!.lastUserText).toContain(option.id)
  },
)

test('the prompt lists exactly the tools the session can call, and no rule names another', async () => {
  const t = createTestVela({
    session: { tools: ['read', 'bash'] },
    responses: [fauxText('ok')],
  })
  await t.run('hello')
  const system = t.model.calls[0]!.system
  const tools = toolsSection(system)
  expect(tools).toContain('- read:')
  expect(tools).toContain('- bash:')
  for (const absent of ['edit', 'write', 'tool_search']) {
    expect(tools).not.toContain(absent)
    // No section advises a tool the model does not have
    expect(system).not.toContain(`${absent} with`)
  }
  expect(system).not.toContain('<deferred_tools>')
  expect(system).not.toContain('Read a file before you change it.')
})

test('the intro describes the file and shell capabilities of each session', async () => {
  const intro = (prompt: string) => prompt.split('\n\n')[0]!
  const narrow = createTestVela({ session: { tools: ['read'] } })
  const narrowed = await previewSystem(narrow)
  expect(intro(narrowed)).toContain('inspect files')
  expect(intro(narrowed)).not.toMatch(/run shell commands|modify files/)
  expect(toolsSection(narrowed)).toContain('- read:')

  const empty = await previewSystem(
    createTestVela({ session: { noTools: true } }),
  )
  expect(intro(empty)).toBe('You are Vela, an AI assistant.')
  expect(toolsSection(empty)).toContain('(none)')
  const full = createTestVela()
  const system = await previewSystem(full)
  expect(intro(system)).toMatch(
    /inspect files, run shell commands, and modify files/,
  )
  expect(system).toContain('- bash: Run shell commands (ls, rg, find)')
  expect(system).toContain('- edit: Make precise file edits')
  expect(system).toContain('- write: Create or overwrite a file')
})

test('the default tools carry their own rules, and hiding one drops its rule', async () => {
  const t = createTestVela({
    responses: [fauxText('one')],
  })
  await t.run('hello')
  const withDefaults = t.model.calls[0]!.system
  expect(withDefaults).toContain('- edit:')
  const request = t.model.calls[0]!
  expect(request.tools).not.toContain('tool_search')
  expect(withDefaults).not.toContain('tool_search')
  for (const name of request.tools)
    expect(toolsSection(withDefaults)).toContain(`- ${name}: `)
  expect(withDefaults).toContain(
    'Use todo to track multi-step edits or investigations',
  )
  expect(withDefaults.match(/<memory>(.*?)<\/memory>/s)?.[1]).not.toContain(
    'grep',
  )
  expect(withDefaults).toContain('- Read a file before you change it.')
  expect(withDefaults).toContain('- Use read instead of `cat` or `sed`')

  const other = createTestVela({
    session: { tools: ['-edit', '-todo'] },
    responses: [fauxText('ok')],
  })
  await other.run('hello')
  const withoutEdit = other.model.calls[0]!.system
  expect(toolsSection(withoutEdit)).not.toContain('edit')
  expect(withoutEdit).not.toContain('Read a file before you change it.')
  expect(withoutEdit).not.toContain('Use todo')
  // write keeps its own rule
  expect(withoutEdit).toContain('- write:')
})

test('deferred tools are named only while tool_search can load them', async () => {
  const deferred: VelaExtension = (api) => {
    api.registerTool({
      name: 'later_tool',
      description: 'A deferred tool',
      inputSchema: z.object({}),
      exposure: 'deferred',
      execute: async () => 'later',
    })
  }
  const t = createTestVela({
    extensions: [deferred],
    responses: [fauxText('ok')],
  })
  await t.run('what can you do')
  const system = t.model.calls[0]!.system
  expect(system).toContain('<deferred_tools>')
  expect(system).toContain('later_tool')
  expect(toolsSection(system)).toContain('- tool_search:')
  expect(t.model.calls[0]!.tools).toContain('tool_search')

  const hidden = createTestVela({
    extensions: [deferred],
    session: { tools: ['-tool_search'] },
    responses: [fauxText('ok')],
  })
  await hidden.run('what can you do')
  expect(hidden.model.calls[0]!.system).not.toContain('<deferred_tools>')
})

test('systemPrompt replaces the intro, tools, rules and docs and keeps the other sections', async () => {
  const t = createTestVela({
    files: { 'AGENTS.md': 'Always use bun.' },
    session: {
      systemPrompt: 'You are Exact.',
      appendSystemPrompt: 'Answer in French.',
    },
  })
  const system = await previewSystem(t)
  expect(system.startsWith('You are Exact.\n\n<addendum>')).toBe(true)
  for (const tag of ['<tools>', '<rules>', '<docs>'])
    expect(system).not.toContain(tag)
  expect(system).toContain('<addendum>\nAnswer in French.\n</addendum>')
  expect(system).toContain('<project_context>')
  expect(system).toContain('<model>\nYou are powered by the model ')
  expect(system).toContain('<cwd>')
  expect(system.indexOf('<model>')).toBeLessThan(system.indexOf('<cwd>'))
  expect(system).not.toContain('<env>')
})

test('a before_agent_start handler reads the current prompt and can replace it for one turn', async () => {
  let seen: string | undefined
  let turns = 0
  const replace: VelaExtension = (api) => {
    api.on('before_agent_start', (event) => {
      seen = event.systemPrompt
      // A section an earlier handler wrote is already in the prompt the next handler sees
      event.sections.probe = 'probe text'
      // Only the first turn is replaced
      if (turns++ === 0) return { systemPrompt: `Custom for: ${event.prompt}` }
    })
  }
  let second: string | undefined
  const later: VelaExtension = (api) => {
    api.on('before_agent_start', (event) => {
      second = event.systemPrompt
    })
  }
  const t = createTestVela({
    extensions: [replace, later],
    responses: [fauxText('first'), fauxText('second')],
  })
  await t.run('go')
  expect(seen).toContain('<tools>')
  expect(seen).toContain('<rules>')
  // The next handler sees the replacement an earlier one returned
  expect(second).toBe('Custom for: go')
  expect(t.model.calls[0]!.system).toBe('Custom for: go')

  // The next turn has no replacement of its own: the built prompt comes back, with its section
  await t.run('again')
  const built = t.model.calls[1]!.system
  expect(built).toContain('<tools>')
  expect(built).not.toBe('Custom for: again')
  expect(built).toContain('<probe>\nprobe text\n</probe>')
  expect(second).toBe(built)
})

test('an extension section named like a built-in one does not replace it', async () => {
  const collide: VelaExtension = (api) => {
    api.on('before_agent_start', (event) => {
      event.sections.rules = 'Use the project conventions.'
    })
  }
  const t = createTestVela({
    extensions: [collide],
    responses: [fauxText('ok')],
  })
  await t.run('go')
  const system = t.model.calls[0]!.system
  // The built-in rules stay: the tool guideline and the standing rules
  expect(system).toContain('- Read a file before you change it.')
  expect(system).toContain('- Be concise in your responses.')
  // The extension's section is added after them, under its own tag
  expect(system).toContain('<rules>\nUse the project conventions.\n</rules>')
  expect(system.match(/<rules>/g)).toHaveLength(2)
})

test('a preview rebuilds the prompt instead of inheriting the last forced one', async () => {
  const marker = 'APPEND_MARKER'
  const append: VelaExtension = (api) => {
    api.on('before_agent_start', (event) => ({
      systemPrompt: `${event.systemPrompt}\n${marker}`,
    }))
  }
  const t = createTestVela({
    extensions: [append],
    responses: [fauxText('one'), fauxText('two')],
  })
  await t.run('first')
  const preview = (
    await t.runtime.sessions.inspect(t.sessionId, { previewPrompt: true })
  ).promptSnapshot!
  await t.run('second')
  const second = t.model.calls[1]!.system
  // The preview builds the base prompt without inheriting the previous forced override;
  // the next request applies the marker once on top of that base prompt.
  expect(preview.systemPrompt).not.toContain(marker)
  expect(second.split(marker)).toHaveLength(2)
  expect(`${preview.systemPrompt}\n${marker}`).toBe(second)
})

test('inspect returns the exact prompt the next request carries', async () => {
  const t = createTestVela({
    files: { 'AGENTS.md': 'Always use bun.' },
    responses: [fauxText('ok')],
  })
  await t.run('hello')
  const inspection = (
    await t.runtime.sessions.inspect(t.sessionId, { previewPrompt: true })
  ).promptSnapshot!
  expect(inspection.systemPrompt).toBe(t.model.calls[0]!.system)
  expect(inspection.systemPromptChars).toBe(inspection.systemPrompt.length)
})

test('<docs> points at the folders that exist and stays off without them', async () => {
  const dir = tempDir()
  try {
    const docs = join(dir.path, 'docs')
    mkdirSync(docs)
    writeFileSync(join(docs, 'extensions.md'), '# Extensions')
    writeFileSync(join(dir.path, 'README.md'), '# Vela')
    const withDocs = createTestVela({
      docs: {
        docs,
        readme: join(dir.path, 'README.md'),
        examples: join(dir.path, 'missing-examples'),
      },
    })
    const system = await previewSystem(withDocs)
    expect(system).toContain('<docs>')
    expect(system).toContain(
      `- Main documentation: ${join(dir.path, 'README.md')}`,
    )
    expect(system).toContain(`- Additional docs: ${docs}`)
    expect(system).not.toContain('Examples:')
    expect(system).toContain('not the current working directory')

    const without = createTestVela({
      docs: { docs: join(dir.path, 'missing-docs') },
    })
    expect(await previewSystem(without)).not.toContain('<docs>')
  } finally {
    dir.cleanup()
  }
})

test('extension sections are tagged, so a channel session can read its own section', async () => {
  const section: VelaExtension = (api) => {
    api.on('before_agent_start', (event) => {
      event.sections.memory = 'How to use memory'
    })
  }
  const t = createTestVela({
    extensions: [section],
    responses: [fauxToolCall('read', { path: 'a.txt' }), fauxText('ok')],
    files: { 'a.txt': 'content' },
  })
  await t.run('hello')
  const system = t.model.calls[0]!.system
  expect(system).toContain('<memory>\nHow to use memory\n</memory>')
  expect(system.indexOf('<memory>')).toBeGreaterThan(system.indexOf('<cwd>'))
})

test('a branch checkout in the working tree leaves the request and the history untouched', async () => {
  const t = createTestVela({
    faux: { cache: true },
    responses: [fauxText('one'), fauxText('two'), fauxText('three')],
  })
  const checkout = (branch: string) => {
    mkdirSync(join(t.cwd, '.git'), { recursive: true })
    writeFileSync(join(t.cwd, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`)
  }
  const seen = (call: (typeof t.model.calls)[number]) =>
    call.prompt
      .map((message) =>
        typeof message.content === 'string'
          ? message.content
          : message.content
              .map((part) => (part.type === 'text' ? part.text : ''))
              .join(''),
      )
      .join('\n')

  checkout('main')
  await t.run('one')
  // Something else checks out a branch in this session's working tree, as a topic session does
  checkout('vela/442-prompt-cache')
  await t.run('two')
  await t.run('three')

  const calls = t.model.calls
  // The system prompt is the request's cached prefix: a checkout must not rewrite it, and it names no branch
  expect(calls[0]!.system).not.toContain('git branch')
  expect(calls[1]!.system).toBe(calls[0]!.system)
  expect(calls[2]!.system).toBe(calls[0]!.system)
  // Nothing arrives in the history either: the model asks git for the branch when it needs it
  for (const call of calls) expect(seen(call)).not.toContain('Git branch')

  // The second request reads the first one's prefix instead of paying for it again
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const usage = db.all<{
      cache_read_tokens: number
      cache_write_tokens: number
    }>(
      'SELECT cache_read_tokens, cache_write_tokens FROM usage_records WHERE session_id = ? ORDER BY created_at ASC',
      t.sessionId,
    )
    expect(usage[1]!.cache_read_tokens).toBeGreaterThanOrEqual(
      usage[0]!.cache_write_tokens - 1,
    )
  } finally {
    db.close()
  }
})

test('a date rollover leaves the assembled system prompt byte-identical', async () => {
  const real = Date
  const pin = (iso: string) => {
    const fixed = new real(iso)
    globalThis.Date = new Proxy(real, {
      construct(target, args, newTarget) {
        const used = args.length === 0 ? [fixed.getTime()] : args
        return Reflect.construct(target, used, newTarget)
      },
      get(target, prop, receiver) {
        if (prop === 'now') return () => fixed.getTime()
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as DateConstructor
  }
  try {
    pin('2026-11-17T23:30:00')
    const t = createTestVela({
      responses: [fauxText('one'), fauxText('two')],
    })
    await t.run('one')
    pin('2026-11-18T00:30:00')
    await t.run('two')

    const [first, second] = t.model.calls
    expect(second!.system).toBe(first!.system)
    expect(first!.system).not.toContain('<env>')
    expect(first!.system).not.toContain('Current date:')
    expect(first!.system).not.toContain('\ndate:')
    expect(first!.system).not.toContain('\ntimezone:')
    expect(first!.system).not.toMatch(/\d{2}:\d{2}/)
    for (const call of t.model.calls) {
      const history = call.prompt
        .filter((message) => message.role !== 'system')
        .map((message) =>
          typeof message.content === 'string'
            ? message.content
            : message.content
                .map((part) => (part.type === 'text' ? part.text : ''))
                .join(''),
        )
        .join('\n')
      expect(history).not.toContain('\ndate:')
      expect(history).not.toContain('\ntimezone:')
    }
    await t.cleanup({ keepDir: true })

    // Closing and reopening across midnight must still restore the original session's frozen date
    const reopened = createTestVela({
      cwd: t.cwd,
      dataDir: t.dataDir,
      responses: [fauxText('resumed')],
    })
    await reopened.run('resumed')
    expect(reopened.model.calls[0]!.system).toBe(first!.system)
  } finally {
    globalThis.Date = real
  }
})
