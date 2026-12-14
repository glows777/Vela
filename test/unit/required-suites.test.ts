import { expect, test } from 'bun:test'
import { parse } from 'yaml'
import {
  checkReport,
  required,
  verifyCases,
  verifyRequests,
} from '../../scripts/required-suites.ts'

test('single driver, combined edits, Docker, unrelated and shared changes select the required suites', () => {
  const external = 'packages/vela/src/driver/external/'
  const all: ReturnType<typeof required> = ['codex', 'claude', 'pi', 'docker']
  expect(required([`${external}codex/thread.ts`])).toEqual(['codex'])
  expect(required([`${external}claude/wire.ts`])).toEqual(['claude'])
  expect(required([`${external}pi-wire.ts`])).toEqual(['pi'])
  expect(
    required([`${external}pi.ts`, `${external}claude/history.ts`, 'README.md']),
  ).toEqual(['claude', 'pi'])
  expect(required(['packages/vela/src/runtime/docker/Dockerfile'])).toEqual([
    'docker',
  ])
  expect(required(['docs/testing.md', 'README.md'])).toEqual([])
  for (const path of [
    'transport.ts',
    'json-lines.ts',
    'projection.ts',
    'peers.ts',
  ])
    expect(required([external + path])).toEqual(all)
  for (const path of [
    'packages/vela/src/runtime/event-bus.ts',
    'scripts/build.ts',
    'test/support/worker.ts',
    'unknown',
  ])
    expect(required([path, `${external}pi.ts`])).toEqual(all)
  expect(required([])).toEqual(all)
})

test('the workflow uses the PR base, read-only checkout, network isolation and unconditional evidence check', async () => {
  const workflow = parse(
    await Bun.file(
      new URL('../../.github/workflows/ci-required.yml', import.meta.url),
    ).text(),
  )
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(workflow.on).toEqual({
    push: { branches: ['main'] },
    pull_request: null,
  })
  const job = workflow.jobs.integrations
  expect(job.env.VELA_TEST_BASE).toContain('pull_request.base.sha')
  expect(job.steps[0].with['persist-credentials']).toBe(false)
  expect(
    job.steps.find((s: { run?: string }) =>
      s.run?.includes('test-required.ts clients'),
    ).run,
  ).toContain('unshare --net')
  expect(
    job.steps.find((s: { run?: string }) =>
      s.run?.includes('test-required.ts check'),
    ).if,
  ).toBe('always()')
})

test('filtered or failed mandatory cases and incomplete measurements block the gate', () => {
  const name = 'installed claude probes, streams and resumes'
  const file = 'test/e2e/installed-drivers.test.ts'
  const xml = `<testsuites failures="0"><testsuite><testcase name="${name}" file="${file}" assertions="7"/></testsuite></testsuites>`
  const executed = verifyCases('claude', xml)
  expect(executed).toEqual([`${file} / ${name}`])
  for (const entry of ['<skipped/>', '<failure/>'])
    expect(() =>
      verifyCases('claude', xml.replace('/>', `>${entry}</testcase>`)),
    ).toThrow()
  expect(() => verifyCases('docker', xml)).toThrow('Missing')
  expect(() => verifyCases('claude', '')).toThrow()
  const requests = { 'claude-probe': 0, 'claude-turns': 2 }
  const valid = {
    sha: 'current',
    id: 'claude',
    status: 'passed',
    pin: '2.1.346',
    actual: '2.1.346 (Claude Code)',
    cleanup: { test: 10, cleanup: 2, leaks: 0 },
    executed,
    requests,
  }
  const check = (patch: Partial<typeof valid>) =>
    checkReport('claude', 'current', ['claude'], { ...valid, ...patch })
  check({})
  for (const status of [
    'not-required',
    'failed',
    'required-but-missing',
    'skipped',
  ])
    expect(() => check({ status })).toThrow()
  for (const patch of [
    { actual: '2.1.345 (Claude Code)' },
    { sha: 'previous' },
    { executed: [] },
    { cleanup: { ...valid.cleanup, leaks: 1 } },
    { requests: { ...requests, 'claude-probe': 1 } },
  ])
    expect(() => check(patch)).toThrow()
  expect(() => verifyRequests('pi', '{"test":"pi-probe","count":0}')).toThrow(
    'Missing',
  )
})
