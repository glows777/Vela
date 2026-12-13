import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { type NativeOpen, withSignal } from '../transport.ts'

function helperPath() {
  const file = fileURLToPath(import.meta.url)
  const dir = dirname(file)
  if (file.endsWith('.ts')) return join(dir, 'history.mjs')
  return join(
    ['cli.mjs', 'daemon.mjs'].includes(basename(file))
      ? dir
      : resolve(dir, '../../..'),
    'agents',
    'claude-history.mjs',
  )
}

export function claudeHistory(options: NativeOpen, id: string) {
  const { launch, cwd } = options
  const sourceCwd = options.sourceCwd ?? cwd
  const home = launch.env.HOME ?? launch.env.USERPROFILE
  const root =
    options.historyRoot ??
    launch.env.CLAUDE_CONFIG_DIR ??
    (home && join(home, '.claude'))
  if (!root) throw Error('Set HOME or CLAUDE_CONFIG_DIR for Claude history')
  const historyRoot = resolve(sourceCwd, root)
  const env: NodeJS.ProcessEnv = {
    ...launch.env,
    CLAUDE_CONFIG_DIR: historyRoot,
  }
  async function run(fork: boolean, entry?: string) {
    const { child } = options.spawn(
      [helperPath()],
      {
        identity: 'claude-history',
        command: process.execPath,
        args: [],
        env: {
          PATH: env.PATH,
          HOME: home,
          USERPROFILE: env.USERPROFILE,
          CLAUDE_CONFIG_DIR: historyRoot,
          ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }),
        },
      },
      cwd,
      'helper',
    )
    child.stdin.end(JSON.stringify({ id, dir: sourceCwd, fork, entry }))
    const output = await withSignal(
      (async () => {
        let text = ''
        for await (const chunk of child.stdout.setEncoding('utf8'))
          text += chunk
        return text
      })(),
      options.signal,
    )
    if (!output)
      throw Error(
        'Claude history helper exited without a reply. Check the Vela installation.',
      )
    let payload: unknown
    try {
      payload = JSON.parse(output)
    } catch {
      throw Error(
        'Claude history helper returned invalid JSON. Check the Vela installation.',
      )
    }
    const result = z
      .object({
        found: z.boolean().optional(),
        sessionId: z.uuid().optional(),
        error: z.string().optional(),
      })
      .parse(payload)
    if (result.error || result.found === undefined)
      throw Error(
        'Could not verify Claude history. Check the session directory and fork point.',
      )
    return result
  }
  return {
    historyRoot,
    env,
    async resume() {
      if (!options.previous) {
        if (options.history !== 'new')
          throw Error('Missing Claude session identity')
        return false
      }
      if (options.history === 'new')
        throw Error('Missing native Claude history marker')
      if ((await run(false)).found) return true
      if (options.history === 'unsent') return false
      throw Error(
        'Claude session history is unavailable. Restore the original Claude configuration directory.',
      )
    },
    async branch(entry?: string) {
      const { sessionId } = await run(true, entry)
      if (!sessionId || sessionId === id)
        throw Error('No verified Claude child session')
      return { cancelled: false, file: sessionId, sourceCwd, historyRoot }
    },
  }
}
