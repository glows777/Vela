import { spyOn } from 'bun:test'
import {
  cleanupTestVelas,
  createTestVela as createCoreTestVela,
  type TestVelaOptions,
  tempDir,
} from '@glows777/vela/testing'
import type { CommandContext } from '../../packages/vela/src/cli/commands/index.ts'
import { createCliDispatcher } from '../../packages/vela/src/cli/dispatcher.ts'
import { CliSessionClient } from '../../packages/vela/src/cli/runtime-client.ts'

export { cleanupTestVelas, type TestVelaOptions, tempDir }

/**
 * `createTestVela()` from `@glows777/vela/testing` plus the CLI's `CliSessionClient`
 * and slash command dispatcher.
 */
export function createTestVela(options: TestVelaOptions = {}) {
  const t = createCoreTestVela(options)
  const client = new CliSessionClient(t.runtime, t.sessionId)
  const ctx: CommandContext = {
    runtime: t.runtime,
    session: client,
    print: (text) => console.log(text),
  }
  const dispatch = createCliDispatcher(t.runtime)
  const origCleanup = t.cleanup.bind(t)

  return Object.assign(t, {
    client,
    ctx,
    dispatch: async (command: string) => {
      await t.ready()
      await client.refresh({ includeEntries: true })
      const res = dispatch(command, ctx)
      return res instanceof Promise ? await res : res
    },
    command: async (command: string) => {
      await t.ready()
      await client.refresh({ includeEntries: true })
      const result = dispatch(command, ctx)
      if (result instanceof Promise) await result
      await client.refresh({ includeEntries: true }).catch(() => {})
      await t.refreshMessages().catch(() => {})
      return result !== false
    },
    async cleanup(opts?: { keepDir?: boolean }) {
      client.dispose()
      await origCleanup(opts)
    },
  })
}

export type TestVela = ReturnType<typeof createTestVela>

/** Capture console.log / console.error output and return the joined text */
export async function captureConsole<T>(
  fn: () => T,
): Promise<{ result: Awaited<T>; output: string }> {
  const lines: string[] = []
  const record = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  }
  const log = spyOn(console, 'log').mockImplementation(record)
  const error = spyOn(console, 'error').mockImplementation(record)
  try {
    const result = await fn()
    return { result, output: lines.join('\n') }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}
