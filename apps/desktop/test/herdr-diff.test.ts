import { describe, expect, test } from 'bun:test'
import { createRemoteHerdrExecutionEnv } from '../src/main/herdr/diff.ts'
import type { HerdrExecOptions, HerdrExecResult } from '../src/shared/herdr.ts'

function makeExecResult(
  stdout: string | Uint8Array,
  stderr = '',
  code = 0,
  overrides: Partial<HerdrExecResult> = {},
): HerdrExecResult {
  const stdoutBytes =
    typeof stdout === 'string'
      ? Buffer.from(stdout, 'utf8')
      : Buffer.from(stdout)
  const stderrBytes = Buffer.from(stderr, 'utf8')
  return {
    stdout: stdoutBytes.toString('utf8'),
    stderr,
    stdoutBytes,
    stderrBytes,
    stdoutBase64: stdoutBytes.toString('base64'),
    stderrBase64: stderrBytes.toString('base64'),
    code,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 5,
    ...overrides,
  }
}

describe('createRemoteHerdrExecutionEnv', () => {
  test('executes remote git commands, canonicalPath, and fileInfo over machineExec preserving NUL bytes and strict argv', async () => {
    const calls: HerdrExecOptions[] = []
    const env = createRemoteHerdrExecutionEnv(
      {
        machineExec: async (
          opts: HerdrExecOptions,
        ): Promise<HerdrExecResult> => {
          calls.push(opts)
          expect(opts.line).toBeUndefined()
          expect(Array.isArray(opts.argv)).toBe(true)
          expect(opts.on).toBe('rohan')

          const argv = opts.argv!
          if (argv[0] === 'git') {
            if (argv.includes('--numstat')) {
              // Multiple NUL-delimited records, including spaces in path.
              return makeExecResult(
                '3\t1\tsrc/index.ts\x001\t0\tREADME.md\x00',
                '',
                0,
              )
            }
            if (argv.includes('--patch')) {
              return makeExecResult(
                'diff --git a/src/index.ts b/src/index.ts\n@@ -1 +1 @@\n-old\n+new\n',
              )
            }
          }
          if (argv[0] === 'realpath') {
            expect(argv).toEqual(['realpath', '--', '/srv/app'])
            return makeExecResult('/srv/app\n')
          }
          if (argv[0] === 'ls') {
            expect(argv).toEqual(['ls', '-ld', '--', '/srv/app/new file.txt'])
            return makeExecResult(
              '-rw-r--r-- 1 user staff 12 Jan 1 00:00 /srv/app/new file.txt\n',
            )
          }
          throw new Error(`Unexpected remote argv: ${JSON.stringify(argv)}`)
        },
      },
      'rohan',
      '/srv/app',
    )

    let numstatStdout = ''
    const numstat = await env.exec(
      ['git', '-C', '/srv/app', 'diff', '--numstat', '-z'],
      {
        onOutput(chunk, _signal, meta) {
          if (meta?.stream === 'stdout') numstatStdout += chunk
        },
      },
    )
    expect(numstat.ok).toBe(true)
    if (numstat.ok) {
      expect(numstat.value.exitCode).toBe(0)
      expect(numstatStdout).toBe('3\t1\tsrc/index.ts\x001\t0\tREADME.md\x00')
    }

    let patchStdout = ''
    const patch = await env.exec(
      ['git', '-C', '/srv/app', 'diff', '--patch', '--', 'src/index.ts'],
      {
        onOutput(chunk, _signal, meta) {
          if (meta?.stream === 'stdout') patchStdout += chunk
        },
      },
    )
    expect(patch.ok).toBe(true)
    if (patch.ok) expect(patchStdout).toContain('+new')

    const canonical = await env.canonicalPath('/srv/app')
    expect(canonical).toEqual({ ok: true, value: '/srv/app' })

    const info = await env.fileInfo('/srv/app/new file.txt')
    expect(info.ok).toBe(true)
    if (info.ok) {
      expect(info.value.kind).toBe('file')
      expect(info.value.name).toBe('new file.txt')
      expect(info.value.path).toBe('/srv/app/new file.txt')
    }
    expect(calls).toHaveLength(4)
  })

  test('rejects non-argv shell strings in exec', async () => {
    const env = createRemoteHerdrExecutionEnv(
      {
        machineExec: async () => {
          throw new Error('should not execute')
        },
      },
      'rohan',
      '/srv/app',
    )
    const res = await env.exec('git status')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('spawn_error')
  })

  test('reports metadata timeouts and non-zero exits cleanly for canonicalPath and fileInfo', async () => {
    const timedOutEnv = createRemoteHerdrExecutionEnv(
      {
        machineExec: async () =>
          makeExecResult('', '', null as unknown as number, {
            code: null,
            timed_out: true,
          }),
      },
      'rohan',
      '/srv/app',
    )
    const canonicalTimeout = await timedOutEnv.canonicalPath('/srv/app')
    expect(canonicalTimeout.ok).toBe(false)
    if (!canonicalTimeout.ok) {
      expect(canonicalTimeout.error.code).toBe('unavailable')
      expect(canonicalTimeout.error.message).toContain('realpath timed out')
    }

    const notFoundEnv = createRemoteHerdrExecutionEnv(
      {
        machineExec: async () =>
          makeExecResult('', 'ls: missing: No such file or directory\n', 1),
      },
      'rohan',
      '/srv/app',
    )
    const infoMissing = await notFoundEnv.fileInfo('/srv/app/missing')
    expect(infoMissing.ok).toBe(false)
    if (!infoMissing.ok) {
      expect(infoMissing.error.code).toBe('not_found')
      expect(infoMissing.error.message).toContain('No such file')
    }
  })
})
