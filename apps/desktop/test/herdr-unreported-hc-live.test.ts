import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  getHerdrApproval,
  resolveHerdrApproval,
} from '../src/main/herdr/approval-service.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { closeClaudeLimitMenu } from '../src/main/herdr/limit-menu.ts'
import { waitFor } from './herdr-fake-core.ts'

function findHcBinary(): string | null {
  try {
    const out = execFileSync('which', ['hc'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out && existsSync(out) ? out : null
  } catch {
    return null
  }
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

const HC_BINARY = findHcBinary()

describe('Isolated real hc unreported-dialog & closeLimitMenu verification', () => {
  test.skipIf(!HC_BINARY)(
    'detects pre-turn-1 trust dialog, pi menu, Claude fake-done AskUserQuestion, prompt_changed guard, and closeLimitMenu over real isolated hc socket (leaks=0)',
    async () => {
      const scratch = mkdtempSync('/tmp/vh-b2-hc-')
      const socketPath = join(scratch, 'hc.sock')
      const env = {
        ...process.env,
        HOME: scratch,
        XDG_STATE_HOME: scratch,
        XDG_CONFIG_HOME: scratch,
        XDG_RUNTIME_DIR: scratch,
        HC_SOCKET: socketPath,
        VELA_HERDR_SOCKET: socketPath,
      }
      const hc = (...args: string[]) =>
        execFileSync(HC_BINARY!, args, {
          cwd: scratch,
          env,
          encoding: 'utf8',
          timeout: 10_000,
        })

      // Interactive fake-CLI script running inside real hc PTY terminals.
      const scriptPath = join(scratch, 'fake-cli.mjs')
      writeFileSync(
        scriptPath,
        `
const mode = process.argv[2]
const out = process.stdout
const osc = (s) => out.write('\\x1b]7501;' + s + '\\x1b\\\\')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()

let buf = ''
if (mode === 'trust') {
  osc('state=idle:app=claude-code')
  out.write('/workspace/project\\r\\nDo you trust the files in this folder?\\r\\n❯ 1. Yes, proceed\\r\\n  2. No, exit\\r\\nEnter to confirm · Esc to exit\\r\\n')
} else if (mode === 'pi-menu') {
  osc('state=idle:app=pi')
  out.write('Select an action\\r\\n→ Retry with smaller diff\\r\\n  Skip this step\\r\\n  Abort task\\r\\nEnter to select · Esc to cancel\\r\\n')
} else if (mode === 'fake-done') {
  osc('state=done:app=claude-code')
  out.write('Which database adapter should we use?\\r\\n1. SQLite\\r\\n')
} else if (mode === 'limit-menu') {
  osc('state=idle:app=claude-code')
  out.write('You hit your 5-hour usage limit.\\r\\nWhat do you want to do?\\r\\n❯ 1. Stop and wait for limit to reset\\r\\n  2. Switch to extra usage\\r\\nEnter to confirm · Esc to cancel\\r\\n')
}

process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8')
  if (mode === 'limit-menu' && buf.includes('\\x1b')) {
    out.write('\\x1b[2J\\x1b[H────────────────────────────────────────\\r\\n❯ \\r\\n────────────────────────────────────────\\r\\n? for shortcuts\\r\\n')
    buf = ''
    return
  }
  if (mode === 'trust' && buf.toLowerCase().includes('swap')) {
    out.write('\\x1b[2J\\x1b[HDifferent question?\\r\\n❯ 1. Delete everything\\r\\n  2. Cancel\\r\\nEsc to cancel\\r\\n')
    buf = ''
    return
  }
  if (buf.includes('\\r') || buf.includes('\\n')) {
    out.write('\\x1b[2J\\x1b[HRECEIVED:' + JSON.stringify(buf) + '\\r\\n')
    buf = ''
  }
})
setInterval(() => {}, 10_000)
`,
        'utf8',
      )

      let client: HerdrClient | null = null
      try {
        hc('server', 'start')
        expect(existsSync(socketPath)).toBe(true)

        client = new HerdrClient({ socketPath, env })
        client.start()
        await waitFor(
          () => client!.getSnapshot().connection === 'connected',
          5_000,
        )

        const spawnTerm = async (mode: string): Promise<string> => {
          const term = await client!.run({
            argv: [process.execPath, scriptPath, mode],
            cwd: scratch,
            cols: 100,
            rows: 30,
          })
          return term.address
        }

        const tTrust = await spawnTerm('trust')
        const tPi = await spawnTerm('pi-menu')
        const tFakeDone = await spawnTerm('fake-done')
        const tLimit = await spawnTerm('limit-menu')

        // Wait until hc observed OSC 7501 status updates on all 4 real terminals.
        await waitFor(() => {
          const terms = client!.getSnapshot().terminals
          const byAddr = new Map(terms.map((t) => [t.address, t]))
          return (
            byAddr.get(tTrust)?.status?.app === 'claude-code' &&
            byAddr.get(tPi)?.status?.app === 'pi' &&
            byAddr.get(tFakeDone)?.status?.state === 'done' &&
            byAddr.get(tLimit)?.status?.app === 'claude-code'
          )
        }, 5_000)

        // 1. Pre-turn-1 trust dialog (idle, NOT blocked) detected via probeUnreported
        let trustSnap = null as Awaited<ReturnType<typeof getHerdrApproval>>
        await waitUntil(async () => {
          trustSnap = await getHerdrApproval(client!, tTrust, {
            probeUnreported: true,
          })
          return Boolean(trustSnap?.unreported)
        }, 5_000)
        expect(trustSnap?.parsed.title).toBe(
          'Do you trust the files in this folder?',
        )
        expect(trustSnap?.parsed.options?.map((o) => o.label)).toEqual([
          'Yes, proceed',
          'No, exit',
        ])

        // Mutate the live PTY screen behind the scenes -> resolveHerdrApproval MUST abort with prompt_changed!
        await client.keys(tTrust, ['s', 'w', 'a', 'p'])
        await waitUntil(async () => {
          const s = await client!.readScreen(tTrust)
          return s.text.includes('Delete everything')
        }, 5_000)
        const staleRes = await resolveHerdrApproval(client, {
          terminal: tTrust,
          expectedForegroundPid: trustSnap!.foregroundPid,
          expectedTurn: trustSnap!.turn,
          expectedPromptKey: trustSnap!.promptKey,
          allowUnreported: true,
          action: { kind: 'select', optionIndex: 0 },
        })
        expect(staleRes).toEqual({
          ok: false,
          stale: true,
          reason: 'prompt_changed',
        })

        // 2. pi unnumbered select menu (idle, NOT blocked) detected & resolved via arrow+Enter
        let piSnap = null as Awaited<ReturnType<typeof getHerdrApproval>>
        await waitUntil(async () => {
          piSnap = await getHerdrApproval(client!, tPi, {
            probeUnreported: true,
          })
          return Boolean(piSnap?.unreported && piSnap.parsed.bare)
        }, 5_000)
        expect(piSnap?.parsed.options?.map((o) => o.label)).toEqual([
          'Retry with smaller diff',
          'Skip this step',
          'Abort task',
        ])
        const piResolved = await resolveHerdrApproval(client, {
          terminal: tPi,
          expectedForegroundPid: piSnap!.foregroundPid,
          expectedTurn: piSnap!.turn,
          expectedPromptKey: piSnap!.promptKey,
          allowUnreported: true,
          action: { kind: 'select', optionIndex: 1 },
        })
        expect(piResolved.ok).toBe(true)
        await waitUntil(async () => {
          const s = await client!.readScreen(tPi)
          return s.text.includes('RECEIVED:')
        }, 5_000)

        // 3. Claude unanswered AskUserQuestion where hc reported `done` -> detected via probeUnreported!
        const askCalls = [
          {
            id: 'tu-hc-ask',
            name: 'AskUserQuestion',
            input: {
              questions: [
                {
                  header: 'Storage',
                  question: 'Which database adapter should we use?',
                  options: [
                    { label: 'SQLite', description: 'Local embedded DB' },
                    { label: 'Postgres', description: 'Production cluster' },
                  ],
                },
              ],
            },
          },
        ]
        const fakeDoneSnap = await getHerdrApproval(client, tFakeDone, {
          probeUnreported: true,
          readPendingCalls: async () => askCalls,
        })
        expect(fakeDoneSnap).toMatchObject({
          unreported: true,
          statusKind: 'question',
          parsed: {
            fromCall: true,
            header: 'Storage',
            title: 'Which database adapter should we use?',
          },
        })

        // 4. Claude usage-limit menu -> closeClaudeLimitMenu sends real Esc over hc and dismisses it!
        const initialLimitScreen = (await client.readScreen(tLimit)).text
        const dismissed = await closeClaudeLimitMenu(
          {
            readScreen: async () => (await client!.readScreen(tLimit)).text,
            sendEsc: async () => {
              await client!.keys(tLimit, ['esc'])
            },
            settleMs: 120,
          },
          initialLimitScreen,
        )
        expect(dismissed.closed).toBe(true)
        expect(dismissed.attempts).toBeGreaterThanOrEqual(1)
        expect(dismissed.screen).toContain('? for shortcuts')
      } finally {
        client?.stop()
        if (existsSync(socketPath)) {
          try {
            const listed = JSON.parse(hc('ls', '--all')) as {
              terminals: Array<{ address: string }>
            }
            for (const term of listed.terminals) {
              try {
                hc('kill', term.address)
              } catch {
                // Ignore already-exited terminals during teardown.
              }
            }
            for (const term of listed.terminals) {
              try {
                hc('rm', term.address)
              } catch {
                // Ignore teardown races.
              }
            }
            hc('server', 'stop')
          } catch {
            // Best-effort cleanup of isolated daemon.
          }
        }
        rmSync(scratch, { recursive: true, force: true })
        expect(existsSync(socketPath)).toBe(false)
      }
    },
    30_000,
  )
})
