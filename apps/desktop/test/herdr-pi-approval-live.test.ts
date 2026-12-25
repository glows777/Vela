import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientEnv } from '../../../test/support/loopback.ts'
import { ensurePiTelemetryExtensionFile } from '../src/main/herdr/adapters/pi/telemetry-extension.ts'
import { getHerdrApproval } from '../src/main/herdr/approval-service.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { Osc7599Decoder } from '../src/main/herdr/osc-7599.ts'
import { resolveHerdrSocket } from '../src/main/herdr/socket.ts'

const piBin = Bun.which('pi')
const hcBin = Bun.which('hc')

async function waitFor<T>(
  predicate: () =>
    | Promise<T | false | null | undefined>
    | T
    | false
    | null
    | undefined,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function createToolCallingAnthropicMock(commandsToRun: readonly string[]) {
  const requests: string[] = []
  let callIdx = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return Response.json({ data: [] })
      const body = await req.text()
      requests.push(body)
      if (new URL(req.url).pathname !== '/v1/messages') {
        return new Response(null, { status: 400 })
      }
      const nextCmd = commandsToRun[callIdx]
      callIdx += 1
      const message = {
        type: 'message',
        id: `msg_${crypto.randomUUID()}`,
        role: 'assistant',
        model: 'mock',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 40, output_tokens: 0 },
      }
      const events = !nextCmd
        ? [
            { type: 'message_start', message },
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Final summary done.' },
            },
            { type: 'content_block_stop', index: 0 },
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: { output_tokens: 8 },
            },
            { type: 'message_stop' },
          ]
        : [
            { type: 'message_start', message },
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Running command...' },
            },
            { type: 'content_block_stop', index: 0 },
            {
              type: 'content_block_start',
              index: 1,
              content_block: {
                type: 'tool_use',
                id: `toolu_c2_bash_${callIdx}`,
                name: 'bash',
                input: {},
              },
            },
            {
              type: 'content_block_delta',
              index: 1,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify({ command: nextCmd }),
              },
            },
            { type: 'content_block_stop', index: 1 },
            {
              type: 'message_delta',
              delta: { stop_reason: 'tool_use', stop_sequence: null },
              usage: { output_tokens: 16 },
            },
            { type: 'message_stop' },
          ]
      return new Response(
        events
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    },
  })
  return {
    port: server.port,
    requests,
    close: () => server.stop(true),
  }
}

function writePiConfig(home: string, port: number): string {
  const agentDir = join(home, '.pi', 'agent')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: `http://127.0.0.1:${port}`,
          api: 'anthropic-messages',
          apiKey: 'loopback',
          models: [{ id: 'mock', name: 'Mock' }],
        },
      },
    }),
  )
  writeFileSync(
    join(agentDir, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'local',
      defaultModel: 'mock',
      retry: { enabled: false },
    }),
  )
  return agentDir
}

describe('real pi + hc synthetic tool_call interactive approval & OSC 7599 live verification', () => {
  test.skipIf(!piBin || !hcBin)(
    'exercises real pi binary in isolated hc across ask (Allow once / Deny) and bypass modes with OSC 7599 intact and zero leaks',
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'vela-c2-pi-')))
      const stateHome = join(root, 'st')
      const home = join(root, 'h')
      const workDir = join(root, 'w')
      mkdirSync(stateHome, { recursive: true })
      mkdirSync(home, { recursive: true })
      mkdirSync(workDir, { recursive: true })

      const hcEnv: Record<string, string | undefined> = {
        ...clientEnv(home),
        XDG_STATE_HOME: stateHome,
        XDG_CONFIG_HOME: join(root, 'cfg'),
      }
      delete hcEnv.XDG_RUNTIME_DIR
      delete hcEnv.HC_SOCKET
      delete hcEnv.HC_SESSION
      delete hcEnv.VELA_HERDR_SOCKET

      const activeServers: Array<{ close(): void }> = []
      const activeTerminals: string[] = []
      let client: HerdrClient | null = null

      try {
        const extPath = ensurePiTelemetryExtensionFile({
          dir: join(root, 'ext'),
        })
        expect(extPath).not.toBeNull()

        const startRes = spawnSync(hcBin!, ['ls', '--json'], {
          env: hcEnv,
          encoding: 'utf8',
          timeout: 10_000,
        })
        if (startRes.status !== 0) {
          throw new Error(
            `hc ls failed (${startRes.status}): ${startRes.stderr || startRes.stdout}`,
          )
        }

        const sockRes = resolveHerdrSocket({ env: hcEnv, home })
        expect(sockRes.kind).toBe('socket')
        const socketPath = sockRes.kind === 'socket' ? sockRes.path : ''

        client = new HerdrClient({ socketPath, env: hcEnv, home })
        client.start()
        const hcClient = client

        await waitFor(
          () => hcClient.getSnapshot().connection === 'connected',
          'HerdrClient connected to isolated hc',
        )

        // --- Scenario 1: ask mode (via vela.permission_mode=ask label) -> Allow once -> Allow for session -> auto-pass 3rd tool + OSC 7599 ---
        const allowMarker = join(workDir, 'allow-ok.txt')
        const sessionMarker1 = join(workDir, 'session-1.txt')
        const sessionMarker2 = join(workDir, 'session-2.txt')
        const mockAllow = createToolCallingAnthropicMock([
          `printf ALLOW_OK > ${allowMarker}`,
          `printf SESS_1 > ${sessionMarker1}`,
          `printf SESS_2 > ${sessionMarker2}`,
        ])
        activeServers.push(mockAllow)
        const agentDir1 = writePiConfig(join(root, 'p1'), mockAllow.port)

        const tAllow = await hcClient.run({
          argv: [piBin!, '--no-extensions', '--offline', '-e', extPath!],
          cwd: workDir,
          env: {
            ...clientEnv(join(root, 'p1')),
            PI_CODING_AGENT_DIR: agentDir1,
            PI_SKIP_VERSION_CHECK: '1',
          },
          labels: { 'vela.permission_mode': 'ask' },
          size: { cols: 100, rows: 30 },
        })
        activeTerminals.push(tAllow.address)

        const decoder = new Osc7599Decoder()
        let oscText = ''
        const attach = await hcClient.attach(
          {
            terminal: tAllow.address,
            cols: 0,
            rows: 0,
            observe: true,
            history: 0,
          },
          {
            onData(bytes) {
              for (const d of decoder.feed(bytes)) {
                if (d.type === 'text_delta') oscText += d.delta
              }
            },
          },
        )

        try {
          // Wait for pi TUI to boot and report session/idle phase.
          await waitFor(() => {
            const live = hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === tAllow.address)
            return live?.labels['vela.phase'] === 'idle'
          }, 'pi scenario 1 booted (vela.phase=idle)')

          await hcClient.send(tAllow.address, 'Run the command')

          // Wait for real ctx.ui.select + OSC 7501 blocked + vela.phase=blocked!
          const blockedTerm = await waitFor(() => {
            const live = hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === tAllow.address)
            return live?.status?.state === 'blocked' &&
              live.labels['vela.phase'] === 'blocked'
              ? live
              : null
          }, 'pi ask mode entered blocked state')
          expect(blockedTerm.status?.app).toBe('pi')
          expect(blockedTerm.status?.kind).toBe('permission')
          expect(blockedTerm.status?.msg).toContain('Allow bash:')

          const approval = await waitFor(async () => {
            const candidate = await getHerdrApproval(hcClient, tAllow.address)
            return candidate?.parsed.screen.includes('Allow once')
              ? candidate
              : null
          }, 'pi selector screen rendered Allow once')
          expect(approval.statusKind).toBe('permission')
          expect(approval.parsed.mode).toBe('numbered')
          expect(approval.parsed.bare).toBe(true)
          expect(approval.parsed.options.map((opt) => opt.label)).toEqual([
            'Allow once',
            'Allow for session',
            'Deny',
          ])
          expect(approval.parsed.screen).toContain('Allow once')
          expect(approval.parsed.screen).toContain('Allow for session')
          expect(approval.parsed.screen).toContain('Deny')
          expect(existsSync(allowMarker)).toBe(false)

          // Approve tool #1 with Enter ("Allow once").
          await hcClient.keys(tAllow.address, ['enter'])

          await waitFor(
            () => existsSync(allowMarker),
            'allowMarker written after Allow once',
          )
          expect(readFileSync(allowMarker, 'utf8')).toBe('ALLOW_OK')

          // Tool #2 MUST still prompt in ask mode; choose "Allow for session" (down + enter)!
          await waitFor(() => {
            const live = hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === tAllow.address)
            return (
              live?.status?.state === 'blocked' &&
              live.status.msg?.includes('session-1.txt')
            )
          }, 'pi tool #2 prompted again after Allow once')
          await hcClient.keys(tAllow.address, ['down', 'enter'])

          // Both tool #2 and tool #3 execute without a 3rd prompt, and label upgrades to bypass!
          await waitFor(
            () => existsSync(sessionMarker1) && existsSync(sessionMarker2),
            'sessionMarker1 & sessionMarker2 written after Allow for session',
          )
          expect(readFileSync(sessionMarker1, 'utf8')).toBe('SESS_1')
          expect(readFileSync(sessionMarker2, 'utf8')).toBe('SESS_2')

          await waitFor(() => {
            const live = hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === tAllow.address)
            return live?.labels['vela.phase'] === 'done'
          }, 'pi scenario 1 settled to done')
          const settled1 = hcClient
            .getSnapshot()
            .terminals.find((t) => t.address === tAllow.address)
          expect(settled1?.labels['vela.permission_mode']).toBe('bypass')
          attach.flush?.()
          await waitFor(
            () => oscText.includes('Final summary done.'),
            'OSC 7599 final summary frame delivered',
          )
          expect(oscText).toContain('Running command...')
          expect(oscText).toContain('Final summary done.')
        } finally {
          await attach.close()
        }

        // --- Scenario 2: ask mode (via VELA_PI_PERMISSION_MODE=ask env var) -> Deny -> blocks bash ---
        const denyMarker = join(workDir, 'deny-should-not-exist.txt')
        const mockDeny = createToolCallingAnthropicMock([
          `printf SHOULD_NOT_RUN > ${denyMarker}`,
        ])
        activeServers.push(mockDeny)
        const agentDir2 = writePiConfig(join(root, 'p2'), mockDeny.port)

        const tDeny = await hcClient.run({
          argv: [piBin!, '--no-extensions', '--offline', '-e', extPath!],
          cwd: workDir,
          env: {
            ...clientEnv(join(root, 'p2')),
            PI_CODING_AGENT_DIR: agentDir2,
            PI_SKIP_VERSION_CHECK: '1',
            VELA_PI_PERMISSION_MODE: 'ask',
          },
          size: { cols: 100, rows: 30 },
        })
        activeTerminals.push(tDeny.address)

        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === tDeny.address)?.labels[
              'vela.phase'
            ] === 'idle',
          'pi scenario 2 booted',
        )
        await hcClient.send(tDeny.address, 'Run the command')
        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === tDeny.address)?.status
              ?.state === 'blocked',
          'pi scenario 2 blocked for approval',
        )

        // Move cursor down twice to "Deny" and press Enter.
        await hcClient.keys(tDeny.address, ['down', 'down', 'enter'])

        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === tDeny.address)?.labels[
              'vela.phase'
            ] === 'done',
          'pi scenario 2 settled after Deny',
        )
        expect(existsSync(denyMarker)).toBe(false)
        expect(mockDeny.requests.at(-1)).toContain('Denied by user')

        // --- Scenario 3: bypass mode (via vela.permission_mode=bypass label) -> NEVER blocks ---
        const bypassMarker = join(workDir, 'bypass-ok.txt')
        const mockBypass = createToolCallingAnthropicMock([
          `printf BYPASS_OK > ${bypassMarker}`,
        ])
        activeServers.push(mockBypass)
        const agentDir3 = writePiConfig(join(root, 'p3'), mockBypass.port)

        let sawBlockedInBypass = false
        let bypassAddr = ''
        const unsub = hcClient.subscribe((snap) => {
          if (!bypassAddr) return
          const t = snap.terminals.find((item) => item.address === bypassAddr)
          if (
            t?.status?.state === 'blocked' ||
            t?.labels['vela.phase'] === 'blocked'
          ) {
            sawBlockedInBypass = true
          }
        })

        try {
          const tBypass = await hcClient.run({
            argv: [piBin!, '--no-extensions', '--offline', '-e', extPath!],
            cwd: workDir,
            env: {
              ...clientEnv(join(root, 'p3')),
              PI_CODING_AGENT_DIR: agentDir3,
              PI_SKIP_VERSION_CHECK: '1',
            },
            labels: { 'vela.permission_mode': 'bypass' },
            size: { cols: 100, rows: 30 },
          })
          bypassAddr = tBypass.address
          activeTerminals.push(tBypass.address)

          await waitFor(
            () =>
              hcClient
                .getSnapshot()
                .terminals.find((t) => t.address === tBypass.address)?.labels[
                'vela.phase'
              ] === 'idle',
            'pi scenario 3 booted',
          )
          await hcClient.send(tBypass.address, 'Run the command')

          await waitFor(
            () => existsSync(bypassMarker),
            'bypassMarker written without prompting',
          )
          await waitFor(
            () =>
              hcClient
                .getSnapshot()
                .terminals.find((t) => t.address === tBypass.address)?.labels[
                'vela.phase'
              ] === 'done',
            'pi scenario 3 settled cleanly',
          )
          expect(readFileSync(bypassMarker, 'utf8')).toBe('BYPASS_OK')
          expect(sawBlockedInBypass).toBe(false)
        } finally {
          unsub()
        }
      } finally {
        for (const addr of activeTerminals) {
          await client?.kill(addr).catch(() => {})
        }
        client?.stop()
        for (const srv of activeServers) srv.close()
        spawnSync(hcBin!, ['server', 'stop'], {
          env: hcEnv,
          encoding: 'utf8',
          timeout: 5_000,
        })
        rmSync(root, { recursive: true, force: true })
      }
    },
    45_000,
  )
})
