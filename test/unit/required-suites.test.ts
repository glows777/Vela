import { expect, test } from 'bun:test'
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
