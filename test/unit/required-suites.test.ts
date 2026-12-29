import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import {
  checkReport,
  required,
  suites,
  verifyCases,
} from '../../scripts/required-suites.ts'

test('Docker, isolated UI/CLI/docs, shared core, and empty diffs select the required suites', () => {
  const all: ReturnType<typeof required> = ['docker']
  expect(required(['packages/vela/src/runtime/docker/Dockerfile'])).toEqual([
    'docker',
  ])
  expect(
    required(['packages/vela/src/driver/execution/docker-guest.ts']),
  ).toEqual(['docker'])
  expect(
    required([
      'docs/testing.md',
      'README.md',
      'CHANGELOG.md',
      'CONTRIBUTING.md',
      'AGENTS.md',
      'CLAUDE.md',
      'packages/vela/README.md',
      'packages/vela/CHANGELOG.md',
      'apps/desktop/src/renderer/app.tsx',
      'apps/mobile/VelaMobile/Sources/App.swift',
      'packages/vela/src/cli/main.ts',
      'test/unit/component-ci.test.ts',
      '.github/workflows/ci-desktop.yml',
    ]),
  ).toEqual([])
  for (const path of [
    'packages/vela/src/runtime/event-bus.ts',
    'scripts/build.ts',
    'test/support/worker.ts',
    'bun.lock',
    'unknown',
  ])
    expect(required([path])).toEqual(all)
  expect(required([])).toEqual(all)
})

test('the workflow uses the PR base, concurrency cancellation, fast-path setup, and unconditional evidence check', async () => {
  const workflow = parse(
    await Bun.file(
      new URL('../../.github/workflows/ci-required.yml', import.meta.url),
    ).text(),
  )
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(workflow.on).toEqual({
    workflow_dispatch: null,
    pull_request: null,
  })
  expect(workflow.concurrency.group).toMatch(
    /^ci-required-\$\{\{ github\.ref \}\}$/,
  )
  expect(workflow.concurrency['cancel-in-progress']).toBe(true)
  const job = workflow.jobs.integrations
  expect(job.env.VELA_TEST_BASE).toContain('pull_request.base.sha')
  expect(job.steps[0].with['persist-credentials']).toBe(false)
  expect(job.steps[0].with.ref).toBeUndefined()
  const setupStep = job.steps.find(
    (s: { uses?: string }) => s.uses === './.github/actions/setup',
  )
  expect(setupStep.if).toContain("steps.plan.outputs.suites != ''")
  expect(
    job.steps.find((s: { run?: string }) =>
      s.run?.includes('test-required.ts check'),
    ).if,
  ).toBe('always()')
})

test('filtered or failed mandatory cases and incomplete measurements block the gate', () => {
  const cases = Object.entries(suites.docker.files).flatMap(([file, names]) =>
    names.map((name) => ({ file, name })),
  )
  const testcases = cases
    .map(
      ({ file, name }) =>
        `<testcase name="${name}" file="${file}" assertions="3"/>`,
    )
    .join('')
  const xml = `<testsuites failures="0"><testsuite>${testcases}</testsuite></testsuites>`
  const executed = verifyCases('docker', xml)
  expect(executed).toHaveLength(cases.length)
  for (const entry of ['<skipped/>', '<failure/>'])
    expect(() =>
      verifyCases('docker', xml.replace('/>', `>${entry}</testcase>`)),
    ).toThrow()
  expect(() => verifyCases('docker', '<testsuites failures="0"/>')).toThrow(
    'Missing',
  )
  expect(() => verifyCases('docker', '')).toThrow()
  const valid = {
    sha: 'current',
    id: 'docker',
    status: 'passed',
    pin: null,
    actual: 'vela-test-image',
    cleanup: { test: 10, cleanup: 2, leaks: 0 },
    executed,
    requests: {},
  }
  const check = (patch: Partial<typeof valid>) =>
    checkReport('docker', 'current', ['docker'], { ...valid, ...patch })
  check({})
  for (const status of [
    'not-required',
    'failed',
    'required-but-missing',
    'skipped',
  ])
    expect(() => check({ status })).toThrow()
  for (const patch of [
    { actual: '' },
    { sha: 'previous' },
    { executed: [] },
    { cleanup: { ...valid.cleanup, leaks: 1 } },
  ])
    expect(() => check(patch)).toThrow()
})

test('test-required.ts plan uses merge parent HEAD^1 when pull_request.base.sha lags behind main, and fails closed otherwise', () => {
  const scriptPath = fileURLToPath(
    new URL('../../scripts/test-required.ts', import.meta.url),
  )
  const root = mkdtempSync(join(tmpdir(), 'vela-required-plan-'))
  const repoDir = join(root, 'repo')
  const reportDir = join(root, 'report')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(reportDir, { recursive: true })

  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(['git', ...args], {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (proc.exitCode !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed: ${proc.stderr.toString('utf8')}`,
      )
    }
    return proc.stdout.toString('utf8').trim()
  }

  const commitFile = (relPath: string, content: string, message: string) => {
    const full = join(repoDir, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
    git('add', relPath)
    git('commit', '-m', message)
    return git('rev-parse', 'HEAD')
  }

  const runPlan = (env: Record<string, string | undefined>) => {
    const childEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) childEnv[k] = v
    }
    delete childEnv.GITHUB_SHA
    delete childEnv.GITHUB_EVENT_NAME
    delete childEnv.GITHUB_REF
    delete childEnv.VELA_TEST_BASE
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete childEnv[k]
      else childEnv[k] = v
    }
    const proc = Bun.spawnSync(
      [process.execPath, scriptPath, 'plan', reportDir],
      { cwd: repoDir, env: childEnv, stdout: 'pipe', stderr: 'pipe' },
    )
    if (proc.exitCode !== 0) {
      throw new Error(
        `test-required.ts plan failed: ${proc.stderr.toString('utf8')}`,
      )
    }
    return proc.stdout.toString('utf8').trim()
  }

  try {
    git('init', '-b', 'main')
    const baseMain = commitFile('README.md', 'v0\n', 'base')

    // Another unrelated PR merges into main touching scripts/ (outside NON_DOCKER_PATH).
    const advancedMain = commitFile(
      'scripts/quality-check.ts',
      'export const v = 1\n',
      'main advances with scripts change',
    )

    // Unrelated sibling commit (not an ancestor of advancedMain) to test fail-closed fallback.
    git('checkout', '-b', 'unrelated', baseMain)
    const nonAncestorBase = commitFile(
      'scripts/other.ts',
      'export const x = 1\n',
      'non-ancestor commit',
    )

    // Desktop-only PR branched from stale baseMain.
    git('checkout', '-b', 'pr-desktop', baseMain)
    const prDesktopHead = commitFile(
      'apps/desktop/src/renderer/app.tsx',
      'export const ok = true\n',
      'desktop-only PR change',
    )

    // Synthetic GitHub pull_request merge commit: HEAD^1 = advancedMain, HEAD^2 = prDesktopHead.
    git('checkout', '--detach', advancedMain)
    git('merge', '--no-ff', '-m', 'Merge PR into main', prDesktopHead)
    const desktopMergeHead = git('rev-parse', 'HEAD')

    // 1. Stale pull_request.base.sha (baseMain) on refs/pull/<N>/merge must NOT poison desktop-only PR.
    expect(
      runPlan({
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/1341/merge',
        GITHUB_SHA: desktopMergeHead,
        VELA_TEST_BASE: baseMain,
      }),
    ).toBe('')

    // 1b. Non-synthetic pull_request ref (e.g. a PR branch head checkout) fails closed to VELA_TEST_BASE -> docker.
    expect(
      runPlan({
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/heads/pr-desktop',
        GITHUB_SHA: desktopMergeHead,
        VELA_TEST_BASE: baseMain,
      }),
    ).toBe('docker')

    // 2. Non-pull_request event keeps explicit VELA_TEST_BASE diff (fail-closed -> docker).
    expect(
      runPlan({
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: desktopMergeHead,
        VELA_TEST_BASE: baseMain,
      }),
    ).toBe('docker')

    // 3. Empty VELA_TEST_BASE (workflow_dispatch) fails closed -> docker.
    expect(
      runPlan({
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: desktopMergeHead,
        VELA_TEST_BASE: '',
      }),
    ).toBe('docker')

    // 4. Non-ancestor VELA_TEST_BASE fails closed back to VELA_TEST_BASE -> docker.
    expect(
      runPlan({
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/1341/merge',
        GITHUB_SHA: desktopMergeHead,
        VELA_TEST_BASE: nonAncestorBase,
      }),
    ).toBe('docker')

    // 5. PR that actually touches Docker runtime STILL selects docker on the merge commit.
    git('checkout', '-b', 'pr-docker', baseMain)
    const prDockerHead = commitFile(
      'packages/vela/src/runtime/docker/Dockerfile',
      'FROM scratch\n',
      'docker PR change',
    )
    git('checkout', '--detach', advancedMain)
    git('merge', '--no-ff', '-m', 'Merge docker PR into main', prDockerHead)
    const dockerMergeHead = git('rev-parse', 'HEAD')
    expect(
      runPlan({
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/1342/merge',
        GITHUB_SHA: dockerMergeHead,
        VELA_TEST_BASE: baseMain,
      }),
    ).toBe('docker')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
