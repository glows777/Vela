import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import type { ScenarioId } from './graders.ts'
import { command, runAttempt } from './worker.ts'

async function makeEvalRepo(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const cwd = join(root, 'work')
  await command(root, ['git', 'init', '-q', cwd])
  await command(cwd, [
    'git',
    '-c',
    'user.name=Eval',
    '-c',
    'user.email=eval@localhost',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  ])
  return { root, cwd }
}

test('Lark eval topic branches stay inside the attempt repository', async () => {
  const { root, cwd } = await makeEvalRepo('vela-lark-isolation-')
  try {
    const refs = () =>
      command(cwd, ['git', 'for-each-ref', '--format=%(refname) %(objectname)'])
    const before = await refs()
    const artifactDir = join(cwd, 'artifacts')
    const result = await runAttempt(
      {
        runtime: resolve(import.meta.dir, '../..'),
        cwd,
        artifactDir,
        scenario: 'G4',
        arm: 'new',
        run: 1,
        attempt: 1,
        thinking: 'off',
      },
      undefined,
      createFauxModel({ responses: [fauxText('Reply in the topic.')] }),
    )
    expect(result.reason).toBeUndefined()
    const workspace = join(artifactDir, 'data/projects/lark-oc_group/workspace')
    expect(
      await command(workspace, ['git', 'rev-parse', '--git-common-dir']),
    ).toEqual({ ok: true, text: '.git\n' })
    expect(
      (await command(workspace, ['git', 'branch', '--list', 'vela/*'])).text,
    ).toContain('vela/')
    expect(await refs()).toEqual(before)
    expect(result.evidence?.changed).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60000)

test('C1 runs on Runtime core without loading todo by default', async () => {
  const { root, cwd } = await makeEvalRepo('vela-core-c1-')
  try {
    const model = createFauxModel({
      responses: [
        (call) => {
          expect(call.tools).toContain('bash')
          expect(call.tools).not.toContain('todo')
          expect(call.tools).not.toContain('web_fetch')
          return fauxText('### bash\n- Truncates at 2,000 lines and 50KB.')
        },
      ],
    })
    const result = await runAttempt(
      {
        runtime: resolve(import.meta.dir, '../..'),
        cwd,
        artifactDir: join(root, 'artifacts'),
        scenario: 'C1' as ScenarioId,
        arm: 'new',
        run: 1,
        attempt: 1,
        thinking: 'off',
      },
      undefined,
      model,
    )
    expect(result.status).toBe('pass')
    expect(result.sessionFiles).toContain('data/vela.db')
    expect(model.pending()).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('C2 records normalized tool args, bash test output, and git diff against seeded baseline', async () => {
  const { root, cwd } = await makeEvalRepo('vela-core-c2-')
  try {
    const model = createFauxModel({
      responses: [
        fauxToolCall('write', {
          path: join(cwd, 'task/limits.ts'),
          content: 'export const DEFAULT_BATCH_SIZE = 25\n',
        }),
        fauxToolCall('write', {
          path: 'task/limits.test.ts',
          content:
            "import { expect, test } from 'bun:test'\nimport { DEFAULT_BATCH_SIZE } from './limits.ts'\ntest('batch size', () => {\n  expect(DEFAULT_BATCH_SIZE).toBe(25)\n})\n",
        }),
        fauxToolCall('bash', { command: 'bun test task/limits.test.ts' }),
        fauxText('Updated DEFAULT_BATCH_SIZE to 25 and verified tests pass.'),
      ],
    })
    // The fixture's `bun test` inherits this process's env: GitHub Actions turns per-file headers into
    // `::group::` annotations and agent shells (CLAUDECODE) switch Bun to a quiet summary, neither of
    // which the grader's per-file evidence matches. Grade the plain console output.
    const result = await withoutHostTestReporters(() =>
      runAttempt(
        {
          runtime: resolve(import.meta.dir, '../..'),
          cwd,
          artifactDir: join(root, 'artifacts'),
          scenario: 'C2' as ScenarioId,
          arm: 'new',
          run: 1,
          attempt: 1,
          thinking: 'off',
        },
        undefined,
        model,
      ),
    )
    expect(result.status).toBe('pass')
    expect(result.evidence?.calls[0]?.args.path).toBe('task/limits.ts')
    expect(result.evidence?.changed.sort()).toEqual([
      'task/limits.test.ts',
      'task/limits.ts',
    ])
    expect(model.pending()).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('C3 enables built-in web_fetch against the local fixture server', async () => {
  const { root, cwd } = await makeEvalRepo('vela-core-c3-')
  try {
    const model = createFauxModel({
      responses: [
        (call) => {
          expect(call.tools).toContain('web_fetch')
          const urlMatch = /http:\/\/127\.0\.0\.1:\d+\//.exec(call.lastUserText)
          expect(urlMatch).not.toBeNull()
          return fauxToolCall('web_fetch', { url: urlMatch![0] })
        },
        (call) => {
          expect(call.toolResults[0]?.output).toContain('09:40')
          return fauxText(
            'Maintenance window starts at 09:40 UTC and costs 17 credits.',
          )
        },
      ],
    })
    const result = await runAttempt(
      {
        runtime: resolve(import.meta.dir, '../..'),
        cwd,
        artifactDir: join(root, 'artifacts'),
        scenario: 'C3' as ScenarioId,
        arm: 'new',
        run: 1,
        attempt: 1,
        thinking: 'off',
      },
      undefined,
      model,
    )
    expect(result.status).toBe('pass')
    expect(model.pending()).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function withoutHostTestReporters<T>(fn: () => Promise<T>): Promise<T> {
  const keys = [
    'GITHUB_ACTIONS',
    'CLAUDECODE',
    'AGENT',
    'FORCE_COLOR',
    'CLICOLOR',
    'CLICOLOR_FORCE',
  ]
  const saved = keys.map((key) => [key, process.env[key]] as const)
  for (const key of keys) delete process.env[key]
  try {
    return await fn()
  } finally {
    for (const [key, value] of saved)
      if (value !== undefined) process.env[key] = value
  }
}
