import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { deliverTerminalPrompt } from '../src/main/herdr/commands.ts'
import { launchHerdrTerminal } from '../src/main/herdr/launch.ts'
import { HerdrPermissionService } from '../src/main/herdr/permission-service.ts'
import { captureSlashEchoBeforeSend } from '../src/main/herdr/slash-echo.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import { parseSlashEchoMessage } from '../src/shared/herdr-slash-echo.ts'

const hcBin = Bun.which('hc')
const codexBin = Bun.which('codex')
const piBin = Bun.which('pi')
const claudeBin = Bun.which('claude')
const agyBin = Bun.which('agy')

function makeResponsesSse(text: string): Response {
  const item = {
    type: 'message',
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    phase: 'final_answer',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  const resp = {
    id: `resp_${crypto.randomUUID().slice(0, 8)}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model: 'gpt-5.4',
    status: 'completed',
    output: [item],
    usage: { input_tokens: 18, output_tokens: 24, total_tokens: 42 },
  }
  const events = [
    {
      type: 'response.created',
      response: { ...resp, status: 'in_progress', output: [] },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: text,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: resp },
  ]
  return new Response(
    events
      .map(
        (ev, seq) =>
          `event: ${ev.type}\ndata: ${JSON.stringify({ ...ev, sequence_number: seq })}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function makeAnthropicSse(text: string): Response {
  const msg = {
    type: 'message',
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 20, output_tokens: 0 },
  }
  const events = [
    { type: 'message_start', message: msg },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 12 },
    },
    { type: 'message_stop' },
  ]
  return new Response(
    events
      .map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 20_000,
  stepMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val !== null && val !== undefined && val !== false) return val
    } catch (err) {
      lastErr = err
    }
    await Bun.sleep(stepMs)
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms${lastErr ? `: ${String(lastErr)}` : ''}`,
  )
}

function cleanupScratchCodexDaemons(codexHome: string): void {
  if (!existsSync(codexHome)) return
  const realHome = realpathSync(codexHome)
  for (const file of new Bun.Glob(
    '**/{daemon-updater,daemon,app-server}.pid',
  ).scanSync({
    cwd: codexHome,
    absolute: true,
    dot: true,
  })) {
    try {
      if (!lstatSync(file).isFile()) continue
      if (!realpathSync(file).startsWith(`${realHome}/`)) continue
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as
        | number
        | { pid?: number }
      const pid = typeof parsed === 'number' ? parsed : parsed.pid
      if (typeof pid !== 'number' || pid <= 1) continue
      const cmd = execFileSync(
        'ps',
        ['-ww', '-p', String(pid), '-o', 'command='],
        {
          encoding: 'utf8',
        },
      )
      if (cmd.includes('codex') && basename(file).endsWith('.pid')) {
        process.kill(pid, 'SIGTERM')
      }
    } catch {
      // Process already exited.
    }
  }
}

describe('Slice 3 Real-Binary Live Parity (isolated hc + real codex, pi, claude, agy)', () => {
  test.skipIf(!hcBin)(
    'preserves launch flags across Ask<->Bypass & Restart agent, unbinds Codex /new, cleans Claude !bash XML, and exercises Agy TUI',
    async () => {
      let turnCounter = 0
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (
            req.method === 'POST' &&
            (url.pathname.endsWith('/responses') ||
              url.pathname === '/codex/responses' ||
              url.pathname === '/pi/responses')
          ) {
            const n = ++turnCounter
            return makeResponsesSse(`LIVE_REPLY_${n}`)
          }
          if (req.method === 'POST' && url.pathname.includes('/v1/messages')) {
            const n = ++turnCounter
            return makeAnthropicSse(`CLAUDE_LIVE_${n}`)
          }
          return Response.json({ data: [] })
        },
      })

      const base = `http://127.0.0.1:${server.port}`
      const isoHc = await startIsolatedHerdrCore({
        prefix: 's3-live-',
        explicitSocket: true,
        envForRoot: ({ home }) => ({
          CODEX_HOME: join(home, '.codex'),
          PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
          PI_OFFLINE: '1',
          ANTHROPIC_BASE_URL: base,
          ANTHROPIC_API_KEY: 'sk-ant-api03-slice3localverify0000000000',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          TERM: 'xterm-256color',
        }),
        createdAt: import.meta.path,
      })
      if (!isoHc) {
        await server.stop(true)
        return
      }

      const { home, socketPath, env: hcEnv } = isoHc
      const workDir = join(home, 'workspace')
      const codexHome = join(home, '.codex')
      const piDir = join(home, '.pi', 'agent')
      const skillsDir = join(home, 'skills', 'demo-skill')
      mkdirSync(workDir, { recursive: true })
      mkdirSync(codexHome, { recursive: true })
      mkdirSync(piDir, { recursive: true })
      mkdirSync(skillsDir, { recursive: true })

      writeFileSync(
        join(skillsDir, 'SKILL.md'),
        '---\nname: demo-skill\ndescription: Slice 3 verification skill\n---\n# Demo\n',
      )
      writeFileSync(
        join(codexHome, 'config.toml'),
        `model = "gpt-5.4"\nmodel_provider = "local_verify"\ncheck_for_update_on_startup = false\n[features]\nplugins = false\n[analytics]\nenabled = false\n[model_providers.local_verify]\nname = "Local verification"\nbase_url = "${base}/codex"\nwire_api = "responses"\n[projects."${workDir}"]\ntrust_level = "trusted"\n`,
      )
      writeFileSync(
        join(piDir, 'settings.json'),
        JSON.stringify({ defaultProvider: 'local', defaultModel: 'gpt-5.4' }),
      )
      writeFileSync(
        join(piDir, 'models.json'),
        JSON.stringify({
          providers: {
            local: {
              baseUrl: `${base}/pi`,
              api: 'openai-responses',
              apiKey: 'verify-local',
              models: [{ id: 'gpt-5.4' }],
            },
          },
        }),
      )
      const dummyClaudeKey = 'sk-ant-api03-slice3localverify0000000000'
      const claudeConfigJson = JSON.stringify({
        hasCompletedOnboarding: true,
        bypassPermissionsModeAccepted: true,
        customApiKeyResponses: {
          approved: [dummyClaudeKey.slice(-20)],
          rejected: [],
        },
        projects: {
          [workDir]: { hasTrustDialogAccepted: true, allowedTools: [] },
          [realpathSync(workDir)]: {
            hasTrustDialogAccepted: true,
            allowedTools: [],
          },
        },
      })
      mkdirSync(join(home, '.claude'), { recursive: true })
      writeFileSync(join(home, '.claude.json'), claudeConfigJson)
      writeFileSync(join(home, '.claude', '.claude.json'), claudeConfigJson)

      const client = new HerdrClient({
        socketPath,
        env: hcEnv as Record<string, string>,
        homeDir: home,
      })
      client.start()
      const transcriptSvc = new HerdrTranscriptService({
        client,
        homeDir: home,
        pendingPollMs: 120,
      })
      const launchOptions = {
        home,
        env: {
          ...(hcEnv as Record<string, string>),
          VELA_HERDR_SOCKET: socketPath,
        },
      }
      const permSvc = new HerdrPermissionService({
        client,
        resolveActiveBinding: (a) => transcriptSvc.resolveActiveBinding(a),
        getCachedTranscriptMeta: (a) => {
          const b = transcriptSvc.getCachedBinding(a)
          return { messageCount: b?.kind === 'file' ? 1 : 0 }
        },
        launchOptions,
      })

      try {
        await waitFor(() =>
          client.getSnapshot().connection === 'connected' &&
          client.getSnapshot().socketPath === socketPath
            ? true
            : null,
        )

        // 1. Real Codex: flag-preserving Ask -> Bypass -> Restart agent + `/new` unbind/rebind
        if (codexBin) {
          const launched = await launchHerdrTerminal(
            client,
            {
              argv: ['codex', '--model', 'gpt-5.4'],
              cwd: workDir,
              keep: true,
              bypassPermissions: false,
            },
            launchOptions,
          )
          await waitFor(async () => {
            const snap = await client.readScreen(launched.address)
            return snap.text.trim().length > 0 ? true : null
          })
          await deliverTerminalPrompt(
            client,
            launched.address,
            'First turn before reset',
          )
          transcriptSvc.notifySent(launched.address, 'First turn before reset')

          const bound1 = await waitFor(async () => {
            const s = await transcriptSvc.getTranscript(
              launched.address,
              true,
              true,
            )
            const term = client
              .getSnapshot()
              .terminals.find((t) => t.address === launched.address)
            return s.binding.kind === 'file' &&
              s.messages.some((m) => m.role === 'assistant') &&
              term?.status?.state !== 'working'
              ? s
              : null
          }, 25_000)
          const firstSessionId =
            bound1.binding.kind === 'file' ? bound1.binding.sessionId : ''
          expect(firstSessionId.length).toBeGreaterThan(10)

          const toBypass = await permSvc.setPermissionMode({
            terminal: launched.address,
            tier: 'bypass',
          })
          expect(toBypass.ok).toBe(true)
          if (!toBypass.ok) throw new Error(toBypass.message)
          expect(toBypass.terminal.argv).toContain('--model')
          expect(toBypass.terminal.argv).toContain('gpt-5.4')
          expect(toBypass.terminal.argv).toContain(
            '--dangerously-bypass-approvals-and-sandbox',
          )

          const restarted = await permSvc.restartTerminal(
            toBypass.terminal.address,
          )
          expect(restarted.ok).toBe(true)
          if (!restarted.ok) throw new Error(restarted.message)
          expect(restarted.terminal.argv).toContain('--model')
          expect(restarted.terminal.argv).toContain('gpt-5.4')
          expect(restarted.terminal.argv).toContain(
            '--dangerously-bypass-approvals-and-sandbox',
          )

          await waitFor(async () => {
            const snap = await client.readScreen(restarted.terminal.address)
            return snap.text.trim().length > 0 ? true : null
          })
          await deliverTerminalPrompt(
            client,
            restarted.terminal.address,
            '/new',
          )
          transcriptSvc.notifySent(restarted.terminal.address, '/new')

          await waitFor(async () => {
            const s = await transcriptSvc.getTranscript(
              restarted.terminal.address,
              true,
              true,
            )
            return s.binding.kind === 'pending' ||
              (s.binding.kind === 'file' &&
                s.binding.sessionId !== firstSessionId)
              ? true
              : null
          }, 10_000)

          await Bun.sleep(600)
          await deliverTerminalPrompt(
            client,
            restarted.terminal.address,
            'Second turn after /new',
          )
          transcriptSvc.notifySent(
            restarted.terminal.address,
            'Second turn after /new',
          )

          const bound2 = await waitFor(async () => {
            const s = await transcriptSvc.getTranscript(
              restarted.terminal.address,
              true,
              true,
            )
            return s.binding.kind === 'file' &&
              s.binding.sessionId !== firstSessionId &&
              s.messages.some((m) => m.text.includes('Second turn after /new'))
              ? s
              : null
          }, 25_000)
          expect(
            bound2.messages.some((m) =>
              m.text.includes('First turn before reset'),
            ),
          ).toBe(false)
        }

        // 2. Real Pi: flag-preserving Restart agent
        if (piBin) {
          const piTerm = await launchHerdrTerminal(
            client,
            {
              argv: ['pi', '--model', 'gpt-5.4'],
              cwd: workDir,
              keep: true,
            },
            launchOptions,
          )
          await waitFor(async () => {
            const snap = await client.readScreen(piTerm.address)
            return snap.text.trim().length > 0 ? true : null
          })
          await deliverTerminalPrompt(client, piTerm.address, 'Pi turn 1')
          transcriptSvc.notifySent(piTerm.address, 'Pi turn 1')

          await waitFor(async () => {
            const s = await transcriptSvc.getTranscript(
              piTerm.address,
              true,
              true,
            )
            return s.binding.kind === 'file' && s.messages.length >= 2
              ? s
              : null
          }, 25_000)

          const piRestarted = await permSvc.restartTerminal(piTerm.address)
          expect(piRestarted.ok).toBe(true)
          if (piRestarted.ok) {
            expect(piRestarted.terminal.argv).toContain('--model')
            expect(piRestarted.terminal.argv).toContain('gpt-5.4')
            expect(piRestarted.terminal.argv).toContain('--session')
          }
        }

        // 3. Real Claude: flag-preserving Ask -> Bypass -> Restart agent + real !bash XML cleaning
        if (claudeBin) {
          const claudeTerm = await launchHerdrTerminal(
            client,
            {
              argv: ['claude', '--model', 'claude-sonnet-4-5'],
              cwd: workDir,
              keep: true,
              bypassPermissions: false,
            },
            launchOptions,
          )
          await waitFor(async () => {
            const snap = await client.readScreen(claudeTerm.address)
            if (/Yes, use this API key|trust this folder/i.test(snap.text)) {
              await client.keys(claudeTerm.address, ['enter'])
              return null
            }
            return /❯/.test(snap.text) ? true : null
          }, 25_000)
          await deliverTerminalPrompt(
            client,
            claudeTerm.address,
            'Claude turn 1',
          )
          transcriptSvc.notifySent(claudeTerm.address, 'Claude turn 1')

          const claudeBound = await waitFor(async () => {
            const s = await transcriptSvc.getTranscript(
              claudeTerm.address,
              true,
              true,
            )
            const term = client
              .getSnapshot()
              .terminals.find((t) => t.address === claudeTerm.address)
            return s.binding.kind === 'file' &&
              s.messages.some((m) => m.role === 'assistant') &&
              term?.status?.state !== 'working'
              ? s
              : null
          }, 25_000)
          expect(claudeBound.binding.kind).toBe('file')

          await deliverTerminalPrompt(
            client,
            claudeTerm.address,
            '!echo SLICE3_BASH_CLEAN',
          )
          transcriptSvc.notifySent(
            claudeTerm.address,
            '!echo SLICE3_BASH_CLEAN',
          )

          const afterBash = await waitFor(async () => {
            const s = await transcriptSvc.getTranscript(
              claudeTerm.address,
              true,
              true,
            )
            const hasCleanBash = s.messages.some((m) => {
              const card = parseSlashEchoMessage(m)
              return (
                card?.command.includes('!echo SLICE3_BASH_CLEAN') &&
                card.output.includes('SLICE3_BASH_CLEAN')
              )
            })
            return hasCleanBash ? s : null
          }, 15_000)
          for (const msg of afterBash.messages) {
            expect(msg.text).not.toContain('<bash-input>')
            expect(msg.text).not.toContain('<bash-stdout>')
          }

          const claudeBypass = await permSvc.setPermissionMode({
            terminal: claudeTerm.address,
            tier: 'bypass',
          })
          expect(claudeBypass.ok).toBe(true)
          if (claudeBypass.ok) {
            expect(claudeBypass.terminal.argv).toContain('--model')
            expect(claudeBypass.terminal.argv).toContain('claude-sonnet-4-5')
            expect(claudeBypass.terminal.argv).toContain(
              '--dangerously-skip-permissions',
            )
            const claudeRestarted = await permSvc.restartTerminal(
              claudeBypass.terminal.address,
            )
            expect(claudeRestarted.ok).toBe(true)
            if (claudeRestarted.ok) {
              expect(claudeRestarted.terminal.argv).toContain('--model')
              expect(claudeRestarted.terminal.argv).toContain(
                'claude-sonnet-4-5',
              )
            }
          }
        }

        // 4. Real Agy: turn-0 flag-preserving Ask -> Bypass & Restart agent (+ `/skills` AgyPanel when unblocked by login)
        if (agyBin) {
          const extraDir = join(home, 'extra-dir')
          mkdirSync(extraDir, { recursive: true })
          const agyTerm = await launchHerdrTerminal(
            client,
            {
              argv: [
                'agy',
                '--no-server',
                '--model',
                'gemini-2.5-pro',
                '--effort',
                'high',
                '--settings',
                JSON.stringify({
                  trustedWorkspaces: [workDir, realpathSync(workDir)],
                }),
                '--add-dir',
                extraDir,
              ],
              cwd: workDir,
              keep: true,
              bypassPermissions: false,
            },
            launchOptions,
          )
          const screenSnap = await waitFor(async () => {
            const snap = await client.readScreen(agyTerm.address)
            return snap.text.trim().length > 0 ? snap : null
          }, 15_000)

          if (!/sign\s*in|auth|login/i.test(screenSnap.text)) {
            await transcriptSvc.getTranscript(agyTerm.address, true)
            const pre = await captureSlashEchoBeforeSend(
              client,
              agyTerm.address,
              '/skills',
              Date.now,
              'agy',
            )
            expect(pre?.command).toBe('/skills')
          }

          const agyBypass = await permSvc.setPermissionMode({
            terminal: agyTerm.address,
            tier: 'bypass',
          })
          let agyRestartTarget = agyTerm.address
          if (agyBypass.ok) {
            agyRestartTarget = agyBypass.terminal.address
            expect(agyBypass.terminal.argv).toContain('--no-server')
            expect(agyBypass.terminal.argv).toContain('--model')
            expect(agyBypass.terminal.argv).toContain('gemini-2.5-pro')
            expect(agyBypass.terminal.argv).toContain('--effort')
            expect(agyBypass.terminal.argv).toContain('high')
            expect(agyBypass.terminal.argv).toContain('--settings')
            expect(agyBypass.terminal.argv).toContain('--add-dir')
            expect(agyBypass.terminal.argv).toContain(extraDir)
            expect(agyBypass.terminal.argv).toContain(
              '--dangerously-skip-permissions',
            )
          } else {
            // In unauthenticated scratch HOME, real `agy` opens its sign-in dialog (`status.state === 'blocked'`).
            expect(agyBypass.code).toBe('blocked')
          }

          const agyRestarted = await permSvc.restartTerminal(agyRestartTarget)
          expect(agyRestarted).toMatchObject({ ok: true })
          if (agyRestarted.ok) {
            expect(agyRestarted.terminal.argv).toContain('--no-server')
            expect(agyRestarted.terminal.argv).toContain('--model')
            expect(agyRestarted.terminal.argv).toContain('gemini-2.5-pro')
            expect(agyRestarted.terminal.argv).toContain('--effort')
            expect(agyRestarted.terminal.argv).toContain('high')
            expect(agyRestarted.terminal.argv).toContain('--settings')
            expect(agyRestarted.terminal.argv).toContain('--add-dir')
            expect(agyRestarted.terminal.argv).toContain(extraDir)
          }
        }
      } finally {
        permSvc.dispose()
        transcriptSvc.dispose()
        client.stop()
        await isoHc.killAllTerminals()
        cleanupScratchCodexDaemons(codexHome)
        await isoHc.stop()
        await server.stop(true)
      }
    },
    120_000,
  )
})
