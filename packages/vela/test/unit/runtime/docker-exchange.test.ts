import { expect, jest, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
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
    // Abort and timeout destroy stdin without finishing it. Do not leave an
    // unobserved events.once rejection on that pipe when the guest is killed.
    const stdinEnded =
      mode === 'stop' || mode === 'premature EOF' || mode === 'cleanup'
        ? once(child.stdin, 'finish')
        : undefined
    jest.useFakeTimers()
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
      const cleanup = mode === 'cleanup' ? env.cleanup() : undefined
      // A reply or EOF is read asynchronously. Closing stdin signals that stop() armed its deadline.
      if (stdinEnded) await stdinEnded
      // Cover both the host timeout and the following guest-stop grace period.
      jest.advanceTimersByTime(4000)
      await cleanup
      expect(await result).toMatchObject({
        ok: false,
        error: { code: mode === 'timeout' ? 'timeout' : 'aborted' },
      })
      expect(await exited).toBe('SIGKILL')
    } finally {
      jest.useRealTimers()
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL')
      await exited
      await env.cleanup()
    }
  }, 5500)
}
