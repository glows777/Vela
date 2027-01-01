import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { HerdrDisconnectedService } from '../src/main/herdr/disconnected-service.ts'
import { waitFor } from './herdr-fake-core.ts'

const CODEX_UUID = '019d9444-1111-7222-8333-444455556666'
const CLAUDE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const HC_BINARY = Bun.which('hc')

describe('Isolated real hc live-verify: bare-shell disconnect detection & one-click in-place reconnect', () => {
  test.skipIf(!HC_BINARY)(
    'detects real Codex & Claude bare-shell drops, rejects normal shell & sleeping terminal, and executes one-click in-place reconnect cleanly (leaks=0)',
    async () => {
      const isoHc = await startIsolatedHerdrCore({
        prefix: 'a4-disc-',
        explicitSocket: true,
        createdAt: import.meta.path,
      })
      if (!isoHc) return

      const scratch = isoHc.root
      const socketPath = isoHc.socketPath
      const binDir = join(scratch, 'bin')
      mkdirSync(binDir, { recursive: true })
      const resumedLogPath = join(scratch, 'resumed-argv.txt')

      const codexStub = join(binDir, 'codex')
      writeFileSync(
        codexStub,
        `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
const osc = (s) => process.stdout.write('\\x1b]7501;' + s + '\\x1b\\\\')
if (args[0] === 'resume') {
  appendFileSync(${JSON.stringify(resumedLogPath)}, 'codex:' + JSON.stringify(args) + '\\n')
  osc('state=idle:app=codex')
  process.stdout.write('Resumed Codex session ' + args[1] + '\\r\\n› \\r\\n')
  setInterval(() => {}, 10_000)
} else {
  osc('state=working:app=codex')
  setTimeout(() => {
    process.stdout.write('■ Disconnected from this task due to stream drop\\r\\nTo reconnect, run: codex resume ${CODEX_UUID}\\r\\n')
    process.exit(1)
  }, 150)
}
`,
        'utf8',
      )
      chmodSync(codexStub, 0o755)

      const claudeStub = join(binDir, 'claude')
      writeFileSync(
        claudeStub,
        `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
const osc = (s) => process.stdout.write('\\x1b]7501;' + s + '\\x1b\\\\')
if (args[0] === '--resume') {
  appendFileSync(${JSON.stringify(resumedLogPath)}, 'claude:' + JSON.stringify(args) + '\\n')
  osc('state=idle:app=claude-code')
  process.stdout.write('Resumed Claude session ' + args[1] + '\\r\\n❯ \\r\\n')
  setInterval(() => {}, 10_000)
} else {
  osc('state=working:app=claude-code')
  setTimeout(() => {
    process.stdout.write('Session disconnected unexpectedly.\\r\\nResume this session with: claude --resume ${CLAUDE_UUID}\\r\\n')
    process.exit(1)
  }, 150)
}
`,
        'utf8',
      )
      chmodSync(claudeStub, 0o755)

      const env = {
        ...isoHc.env,
        VELA_HERDR_SOCKET: socketPath,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      }

      let client: HerdrClient | null = null
      let service: HerdrDisconnectedService | null = null
      try {
        client = new HerdrClient({ socketPath, env })
        service = new HerdrDisconnectedService({
          client,
          launchTerminal: async (input) => client!.run(input),
          pollMs: 80,
          reconnectTimeoutMs: 6_000,
        })
        client.subscribe((snap) => service!.observeSnapshot(snap))
        client.start()
        await waitFor(
          () => client!.getSnapshot().connection === 'connected',
          5_000,
        )

        const shPath = Bun.which('sh') ?? '/bin/sh'
        const spawnShell = async (
          labels: Record<string, string>,
        ): Promise<string> => {
          const term = await client!.run({
            argv: [shPath],
            cwd: scratch,
            cols: 100,
            rows: 30,
            env: {
              PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
              PS1: 'vela-test$ ',
            },
            labels,
          })
          return term.address
        }

        const tCodex = await spawnShell({ 'vela.gui': '1' })
        const tClaude = await spawnShell({ 'vela.gui': '1' })
        const tPlainShell = await spawnShell({})
        const tSleeping = await spawnShell({ 'vela.gui': '1' })

        client.setOverlays({
          sleeping: {
            [tSleeping]: {
              agent: 'codex',
              sessionId: CODEX_UUID,
              sleptAtMs: Date.now(),
              resting: true,
            },
          },
        })

        const runInShell = async (addr: string, cmd: string) => {
          const term = await client!.get(addr)
          const h = await client!.attach(
            { terminal: addr, cols: term.cols, rows: term.rows },
            { onData: () => {} },
          )
          try {
            h.write(`${cmd}\r`, h.automaticInput)
          } finally {
            await h.close()
          }
        }
        await runInShell(tCodex, 'codex')
        await runInShell(tClaude, 'claude')
        await runInShell(tPlainShell, 'echo "just a normal shell"')
        await runInShell(tSleeping, 'codex')

        await waitFor(() => {
          const disc = client!.getSnapshot().disconnected
          return Boolean(disc?.[tCodex] && disc?.[tClaude])
        }, 8_000)

        const detectedSnap = client.getSnapshot()
        expect(detectedSnap.disconnected?.[tCodex]).toMatchObject({
          agent: 'codex',
          sessionId: CODEX_UUID,
          command: `codex resume ${CODEX_UUID}`,
        })
        expect(detectedSnap.disconnected?.[tClaude]).toMatchObject({
          agent: 'claude',
          sessionId: CLAUDE_UUID,
          command: `claude --resume ${CLAUDE_UUID}`,
        })
        expect(detectedSnap.disconnected?.[tPlainShell]).toBeUndefined()
        expect(detectedSnap.disconnected?.[tSleeping]).toBeUndefined()

        const reconnected = await service.reconnectDisconnected(tCodex)
        expect(reconnected).toMatchObject({
          reconnected: true,
          mode: 'in-place',
          terminal: { address: tCodex },
        })
        await waitFor(
          () => !client!.getSnapshot().disconnected?.[tCodex],
          4_000,
        )
        const logged = await Bun.file(resumedLogPath).text()
        expect(logged).toContain(`codex:["resume","${CODEX_UUID}"]`)
      } finally {
        service?.dispose()
        client?.stop()
        await isoHc.stop()
        expect(existsSync(socketPath)).toBe(false)
      }
    },
    30_000,
  )
})
