import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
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
      'codex-acp.mjs',
    ])
    const notices = readFileSync(join(dir, 'NOTICE.txt'), 'utf8')
    expect(notices).toContain('@anthropic-ai/claude-agent-sdk@')
    expect(notices).not.toContain('@openai/codex@')
    const native = join(dir, 'native fixture')
    writeFileSync(
      native,
      '#!/bin/sh\ntest -z "$ELECTRON_RUN_AS_NODE" && echo "$1"\n',
      { mode: 0o755 },
    )
    for (const [name, variable, flag] of [
      ['claude-agent-acp', 'CLAUDE_CODE_EXECUTABLE', '--cli'],
      ['codex-acp', 'CODEX_PATH', 'cli'],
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
      for (const file of [
        'claude-agent-acp.mjs',
        'codex-acp.mjs',
        'runtime-control.mjs',
      ]) {
        expect(agentAsset(file)).toBe(join(dir, 'agents', file))
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
