import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRuntime } from '@glows777/vela'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/execution/local.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'
import { silentLogger } from '../../packages/vela/src/shared/logger.ts'

function fixture(policy: object) {
  const dir = tempDir()
  const agentDir = join(dir.path, 'owner')
  const cwd = join(dir.path, 'workspace')
  mkdirSync(agentDir)
  mkdirSync(join(cwd, '.vela'), { recursive: true })
  const location = { environment: 'dev', cwd }
  const environments = createEnvironmentRegistryForTest({
    dataDir: agentDir,
    environments: { dev: { image: 'fixture', ...policy } },
    openDocker: async () => createLocalExecutionEnv({ cwd }),
  })
  return { dir, agentDir, cwd, location, environments }
}

test('owner prompt selection expands text and keeps trusted workspace precedence', async () => {
  const { agentDir, cwd, dir, environments, location } = fixture({
    network: 'off',
    prompts: ['plan', 'shared', 'alias', 'escape', 'missing'],
  })
  const owner = join(agentDir, 'prompts')
  const workspace = join(cwd, '.vela/prompts')
  mkdirSync(owner)
  mkdirSync(workspace)
  writeFileSync(join(agentDir, 'AGENTS.md'), 'owner instructions marker')
  writeFileSync(join(owner, 'plan.md'), 'owner plan for $1')
  writeFileSync(join(owner, 'shared.md'), 'owner shared')
  writeFileSync(join(owner, 'private.md'), 'private template')
  symlinkSync('plan.md', join(owner, 'alias.md'))
  symlinkSync('../AGENTS.md', join(owner, 'escape.md'))
  writeFileSync(join(workspace, 'shared.md'), 'workspace shared')
  writeFileSync(join(workspace, 'work.md'), 'workspace only')
  writeFileSync(
    join(cwd, '.vela/config.json'),
    JSON.stringify({ environments: { dev: { prompts: ['private'] } } }),
  )
  const turns = [
    ['/plan release', 'owner plan for release'],
    ['/alias docs', 'owner plan for docs'],
    ['/shared', 'workspace shared'],
    ['/work', 'workspace only'],
    ['/private', '/private'],
    ['/escape', '/escape'],
  ] as const
  const model = createFauxModel({
    responses: turns.map(() => fauxText('done')),
  })
  const runtime = createRuntime({
    agentDir,
    environments,
    defaultModel: model,
    trustOverride: () => true,
  })
  try {
    const session = await runtime.sessions.create({ location })
    const { resources } = await runtime.sessions.inspect(session.id)
    expect(resources.promptTemplates.map((t) => t.name).sort()).toEqual([
      'alias',
      'plan',
      'shared',
      'work',
    ])
    for (const [text, expected] of turns) {
      await runtime.prompt(session.id, { text })
      await runtime.waitForIdle(session.id)
      expect(model.calls.at(-1)?.lastUserText).toBe(expected)
    }
    const prefix = model.calls[0]!.system
    expect(prefix).not.toContain('owner instructions marker')
    expect(prefix).not.toContain(agentDir)
    for (const call of model.calls) expect(call.system).toBe(prefix)
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test('explicit SDK prompt templates replace owner file discovery in a non-local session', async () => {
  const { agentDir, dir, environments, location } = fixture({
    prompts: ['owner'],
  })
  mkdirSync(join(agentDir, 'prompts'))
  writeFileSync(join(agentDir, 'prompts/owner.md'), 'owner template')
  const model = createFauxModel({ responses: [fauxText('done')] })
  const runtime = createRuntime({
    agentDir,
    environments,
    defaultModel: model,
    trustOverride: () => false,
    promptTemplates: [
      {
        name: 'sdk',
        content: 'inline $1',
        description: 'inline',
        filePath: 'inline.md',
      },
    ],
  })
  try {
    const { id } = await runtime.sessions.create({ location })
    expect(
      (await runtime.sessions.inspect(id)).resources.promptTemplates.map(
        (t) => t.name,
      ),
    ).toEqual(['sdk'])
    await runtime.prompt(id, { text: '/sdk argument' })
    await runtime.waitForIdle(id)
    expect(model.calls[0]?.lastUserText).toBe('inline argument')
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

const echoServer = fileURLToPath(
  new URL('../fixtures/mcp-echo-server.ts', import.meta.url),
)
function echo(label: string) {
  return {
    command: process.execPath,
    args: [echoServer],
    exposure: 'direct',
    env: { ECHO_PREFIX: label, PID_FILE: `${label}.pid` },
  }
}

for (const [label, network, mcp, enabled] of [
  ['online', 'on', ['issue-api', 'workspace'], true],
  ['restricted', 'restricted', ['issue-api', 'workspace'], true],
  ['offline', 'off', ['issue-api', 'workspace'], false],
  ['omitted', 'on', undefined, false],
  ['empty', 'on', [], false],
] as const) {
  test(`non-local ${label} MCP policy controls host stdio and blocks trusted workspace servers`, async () => {
    const { agentDir, cwd, dir, environments, location } = fixture({
      network,
      mcp,
    })
    writeFileSync(
      join(agentDir, 'config.json'),
      JSON.stringify({
        mcpServers: {
          'issue-api': echo('owner'),
          private: echo('private'),
        },
      }),
    )
    writeFileSync(
      join(cwd, '.vela/config.json'),
      JSON.stringify({
        mcpServers: {
          'issue-api': echo('shadow'),
          workspace: echo('workspace'),
        },
      }),
    )
    const model = createFauxModel({
      responses: enabled
        ? [
            fauxToolCall('mcp__issue_api__echo', { text: '-hello' }),
            fauxText('done'),
          ]
        : [fauxText('done')],
    })
    const notices: string[] = []
    const runtime = createRuntime({
      agentDir,
      environments,
      defaultModel: model,
      trustOverride: () => true,
      logger: { ...silentLogger, warn: (msg) => notices.push(msg) },
    })
    try {
      const session = await runtime.sessions.create({ location })
      await runtime.prompt(session.id, { text: 'hello' })
      await runtime.waitForIdle(session.id)
      expect(
        model.calls[0]?.tools.filter((name) => name.startsWith('mcp__')),
      ).toEqual(enabled ? ['mcp__issue_api__echo'] : [])
      if (enabled)
        expect(model.calls[1]?.toolResults[0]?.output).toContain('owner-hello')
      expect(existsSync(join(agentDir, 'owner.pid'))).toBe(enabled)
      for (const base of [agentDir, cwd]) {
        for (const server of ['shadow', 'workspace', 'private'])
          expect(existsSync(join(base, `${server}.pid`))).toBe(false)
      }
      if (network === 'off')
        expect(notices.join('\n')).toMatch(/\[mcp\].*disabled.*network.*off/)
    } finally {
      await runtime.dispose()
      dir.cleanup()
    }
  })
}
