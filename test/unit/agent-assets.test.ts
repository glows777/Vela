import { expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildAgents } from '../../scripts/build-agents.ts'

test('standalone ACP assets delegate to the host CLIs without leaking Electron Node mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-agent-assets-'))
  try {
    await buildAgents(dir)
    expect(readdirSync(dir).sort()).toEqual([
      'NOTICE.txt',
      'claude-agent-acp.mjs',
      'claude-history.mjs',
    ])
    const notices = readFileSync(join(dir, 'NOTICE.txt'), 'utf8')
    expect(notices).toContain('@anthropic-ai/claude-agent-sdk@0.3.341')
    expect(notices).toContain('Anthropic PBC')
    expect(notices).not.toContain('@openai/codex@')
    const native = join(dir, 'native fixture')
    writeFileSync(
      native,
      '#!/bin/sh\ntest -z "$ELECTRON_RUN_AS_NODE" && echo "$1"\n',
      { mode: 0o755 },
    )
    for (const [name, variable, flag] of [
      ['claude-agent-acp', 'CLAUDE_CODE_EXECUTABLE', '--cli'],
    ] as const) {
      expect(notices).toContain(`@agentclientprotocol/${name}@`)
      const output = execFileSync(
        'node',
        [join(dir, `${name}.mjs`), flag, 'delegated'],
        {
          cwd: dir,
          env: {
            HOME: dir,
            PATH: process.env.PATH,
            ELECTRON_RUN_AS_NODE: '1',
            [variable]: native,
          },
          timeout: 5000,
        },
      )
      expect(output.toString().trim()).toBe('delegated')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

test('both unpacked Desktop entry points resolve sibling agents, including the pi extension', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela desktop assets-')))
  try {
    for (const entry of ['cli.mjs', 'daemon.mjs']) {
      await Bun.build({
        entrypoints: [
          join(
            import.meta.dir,
            '../../packages/vela/src/driver/external/assets.ts',
          ),
        ],
        target: 'node',
        format: 'esm',
        outdir: dir,
        naming: entry,
      })
      const { agentAsset } = await import(pathToFileURL(join(dir, entry)).href)
      for (const file of ['claude-agent-acp.mjs', 'runtime-control.mjs']) {
        expect(agentAsset(file)).toBe(join(dir, 'agents', file))
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the standalone Claude helper verifies durable forks with no CLI, credentials or parent mutation', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-history-')))
  try {
    const source = join(dir, 'source')
    const target = join(dir, 'target')
    const project = join(dir, 'projects', source.replace(/[^a-zA-Z0-9]/g, '-'))
    for (const path of [source, target, project])
      mkdirSync(path, { recursive: true })
    await buildAgents(dir)
    const id = randomUUID()
    const user = randomUUID()
    const answer = randomUUID()
    const later = randomUUID()
    const rows = [
      {
        type: 'user',
        uuid: user,
        parentUuid: null,
        message: { role: 'user', content: 'first' },
      },
      {
        type: 'assistant',
        uuid: answer,
        parentUuid: user,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'reply' }],
        },
      },
      {
        type: 'user',
        uuid: later,
        parentUuid: answer,
        message: { role: 'user', content: 'excluded' },
      },
    ]
    const transcript = `${rows.map((row) => JSON.stringify({ ...row, sessionId: id, cwd: source, isSidechain: false, timestamp: new Date().toISOString() })).join('\n')}\n`
    const parent = join(project, `${id}.jsonl`)
    writeFileSync(parent, transcript)
    const node = Bun.which('node')
    if (!node)
      throw Error('Node is required to test the standalone Claude helper')
    const helper = (session: string, fork: boolean, entry?: string) =>
      spawnSync(node, [join(dir, 'claude-history.mjs')], {
        cwd: target,
        env: {
          HOME: dir,
          CLAUDE_CONFIG_DIR: dir,
          VELA_DIR: join(dir, 'vela'),
          VELA_TEST_ROOT: dir,
          PATH: target,
        },
        encoding: 'utf8',
        input: JSON.stringify({ id: session, dir: source, fork, entry }),
        timeout: 5000,
      })
    for (const entry of [
      `before:${user}`,
      `after:${randomUUID()}`,
      `after:${user}`,
    ]) {
      const rejected = helper(id, true, entry)
      expect(rejected.status).toBe(1)
      expect(rejected.stdout).toContain('history verification failed')
    }
    expect(readdirSync(project)).toEqual([`${id}.jsonl`])
    for (const entry of [`after:${answer}`, `before:${later}`]) {
      const fork = helper(id, true, entry)
      expect(fork.status).toBe(0)
      const child = JSON.parse(fork.stdout).sessionId
      expect(child).not.toBe(id)
      expect(JSON.parse(helper(child, false).stdout)).toEqual({ found: true })
      const copied = readFileSync(join(project, `${child}.jsonl`), 'utf8')
      expect(copied).toContain('reply')
      expect(copied).not.toContain('excluded')
      const second = helper(child, true)
      expect(second.status).toBe(0)
      expect(JSON.parse(second.stdout).sessionId).not.toBe(child)
    }
    expect(readFileSync(parent, 'utf8')).toBe(transcript)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 15000)
