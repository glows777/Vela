import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { dockerOperations } from '../../../src/runtime/docker/operations.ts'

for (const mode of [
  'abort',
  'cleanup',
  'stop',
  'timeout',
  'premature EOF',
] as const) {
  test(`a stalled Docker exec has bounded ${mode}`, async () => {
    const child = spawn(
      'node',
      [
        '-e',
        `
      const input = require('node:readline').createInterface({input: process.stdin});
      input.once('line', () => {
        console.log(JSON.stringify({ stream: 'stdout', text: 'ready' }));
        if (process.argv[1] === 'stop') console.log(JSON.stringify({ ok: true, value: {exitCode: 0} }));
        if (process.argv[1] === 'premature EOF') process.stdout.end();
      });
      setTimeout(() => process.exit(1), 6000);
    `,
        mode,
      ],
      { stdio: 'pipe' },
    )
    const env = dockerOperations('stalled', '/workspace', () => child)
    const ready = Promise.withResolvers<void>()
    const exited = new Promise((resolve) =>
      child.once('exit', (_, signal) => resolve(signal)),
    )
    const controller = new AbortController()
    try {
      const result = env.exec(
        'fixture',
        {
          onOutput: () => ready.resolve(),
          timeout: mode === 'timeout' ? 0.1 : undefined,
        },
        controller.signal,
      )
      await ready.promise
      if (mode === 'abort') controller.abort()
      if (mode === 'cleanup') await env.cleanup()
      expect(await result).toMatchObject({
        ok: false,
        error: { code: mode === 'timeout' ? 'timeout' : 'aborted' },
      })
      expect(await exited).toBe('SIGKILL')
    } finally {
      child.kill('SIGKILL')
      await env.cleanup()
    }
  }, 5500)
}
