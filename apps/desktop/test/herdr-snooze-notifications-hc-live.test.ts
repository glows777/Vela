import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { HerdrNotificationController } from '../src/main/herdr/notifications.ts'
import { HerdrSnoozeService } from '../src/main/herdr/snooze-service.ts'
import { NotificationHudStore } from '../src/main/notification-hud-model.ts'
import { waitFor } from './herdr-fake-core.ts'

const HC_BINARY = Bun.which('hc')

describe('Isolated real hc live-verify: Agy quota snooze, flicker guard, and HUD error deduplication', () => {
  test.skipIf(!HC_BINARY)(
    'auto-snoozes Agy quota limits across <10s flickers with 0 HUD popups and coalesces/replaces same-status_ms distinct error HUD cards against real herdr-core (leaks=0)',
    async () => {
      const isoHc = await startIsolatedHerdrCore({
        prefix: 'snooze-hud-',
        explicitSocket: true,
        createdAt: import.meta.path,
      })
      if (!isoHc) return

      const scratch = isoHc.root
      const workDir = join(scratch, 'work')
      const userDataDir = join(scratch, 'user-data')
      mkdirSync(workDir, { recursive: true })
      mkdirSync(userDataDir, { recursive: true })

      const emitterPath = join(scratch, 'osc-agent.mjs')
      writeFileSync(
        emitterPath,
        `import { readFileSync } from 'node:fs'
const ctrlFile = process.argv[2]
let seen = 0
const emit = (state, msg) => {
  const pairs = ['state=' + state, 'app=antigravity']
  if (msg) pairs.push('msg=' + Buffer.from(msg, 'utf8').toString('base64'))
  process.stdout.write('\\x1b]7501;' + pairs.join(':') + '\\x1b\\\\')
}
emit('working')
setInterval(() => {
  let text = ''
  try { text = readFileSync(ctrlFile, 'utf8') } catch { return }
  const lines = text.split('\\n').filter(Boolean)
  while (seen < lines.length) {
    const cmd = JSON.parse(lines[seen++])
    emit(cmd.state, cmd.msg)
  }
}, 50)
`,
        'utf8',
      )

      const env = {
        ...isoHc.env,
        VELA_HERDR_SOCKET: isoHc.socketPath,
      }
      const hc = (...args: string[]) =>
        execFileSync(HC_BINARY!, args, {
          cwd: workDir,
          env,
          encoding: 'utf8',
          timeout: 10_000,
        })

      let client: HerdrClient | null = null
      let snooze: HerdrSnoozeService | null = null
      let notifications: HerdrNotificationController | null = null
      const spawned: string[] = []

      try {
        client = new HerdrClient({ socketPath: isoHc.socketPath, env })
        const hudStore = new NotificationHudStore()
        let presentedCount = 0
        let evictedCount = 0

        snooze = new HerdrSnoozeService({
          client,
          userDataDir,
          onSnoozed: (addr) => notifications?.dismissTerminal(addr),
        })
        notifications = new HerdrNotificationController({
          present: (payload, { onClose }) => {
            presentedCount += 1
            const { card, evicted } = hudStore.push({
              title: payload.cardTitle,
              body: payload.body,
              subtitle: payload.subtitle,
              engine: payload.engine,
              state: payload.state,
              stateLabel: payload.stateLabel,
              dedupeKey: `herdr:${payload.address}`,
            })
            evictedCount += evicted.length
            return () => {
              const removed = hudStore.dismiss(card.id)
              if (removed) onClose()
            }
          },
          onNavigateTerminal: () => {},
          isWindowFocused: () => false,
          isHerdrFrontmost: async () => false,
          isTerminalSnoozed: (addr) => snooze!.isSnoozed(addr),
          awaitSnoozeCheck: (addr) => snooze!.awaitPendingEvaluation(addr),
          env: {},
        })

        // Wire in the exact same order as `apps/desktop/src/main/herdr/runtime.ts`.
        client.subscribe((snap) => {
          snooze!.observeSnapshot(snap)
          notifications!.observeSnapshot(snap)
        })
        client.start()

        await waitFor(
          () => client!.getSnapshot().connection === 'connected',
          10_000,
        )

        const launchOsc = async (name: string, title: string) => {
          const ctrlFile = join(scratch, `ctrl-${name}.jsonl`)
          writeFileSync(ctrlFile, '', 'utf8')
          const runOut = JSON.parse(
            hc(
              'run',
              '--bg',
              '--cwd',
              workDir,
              '--name',
              name,
              process.execPath,
              emitterPath,
              ctrlFile,
            ),
          ) as { address: string }
          const addr = runOut.address
          spawned.push(addr)
          hc('label', addr, 'vela.gui=1', `vela.title=${title}`)
          await waitFor(
            () =>
              client!.getSnapshot().terminals.find((t) => t.address === addr)
                ?.status?.state === 'working',
            10_000,
          )
          return {
            addr,
            emit: (state: string, msg?: string) => {
              appendFileSync(ctrlFile, `${JSON.stringify({ state, msg })}\n`)
            },
          }
        }

        // 1. Agy Gemini quota notice -> auto-snoozed with 0 HUD popups; <10s working->error flicker preserves resumeAtMs.
        const quota = await launchOsc('agy-quota', 'project tradeoff')
        quota.emit(
          'error',
          'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h54m5s.',
        )
        await waitFor(() => snooze!.isSnoozed(quota.addr), 10_000)
        const resumeAt1 = snooze!.getSnapshot()[quota.addr]!.resumeAtMs
        expect(existsSync(join(userDataDir, 'herdr-snoozed.json'))).toBe(true)
        await Bun.sleep(150)
        expect(presentedCount).toBe(0)
        expect(hudStore.size).toBe(0)

        quota.emit('working')
        await waitFor(
          () =>
            client!
              .getSnapshot()
              .terminals.find((t) => t.address === quota.addr)?.status
              ?.state === 'working',
          10_000,
        )
        await Bun.sleep(250)
        quota.emit(
          'error',
          'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h53m58s.',
        )
        await waitFor(() => snooze!.isSnoozed(quota.addr), 10_000)
        expect(snooze!.getSnapshot()[quota.addr]!.resumeAtMs).toBe(resumeAt1)
        expect(presentedCount).toBe(0)

        // 2. Non-limit error -> HUD card pops once, stays single across ticking countdown + flicker,
        //    and replaces in-place when a distinct error arrives with real hc's unchanged status_ms.
        const err = await launchOsc(
          'alma-review',
          'Review Alma AI provider adaptations',
        )
        err.emit('error', 'Upstream transport error (HTTP 502). Retry in 45s.')
        await waitFor(() => hudStore.size === 1, 10_000)
        const card1 = hudStore.snapshot()[0]!
        expect(card1.body).toContain('Upstream transport error')
        expect(presentedCount).toBe(1)

        err.emit('error', 'Upstream transport error (HTTP 502). Retry in 40s.')
        await waitFor(
          () =>
            Boolean(
              client!
                .getSnapshot()
                .terminals.find((t) => t.address === err.addr)
                ?.status?.msg?.includes('Retry in 40s'),
            ),
          10_000,
        )
        err.emit('working')
        await waitFor(
          () =>
            client!.getSnapshot().terminals.find((t) => t.address === err.addr)
              ?.status?.state === 'working',
          10_000,
        )
        await Bun.sleep(200)
        err.emit('error', 'Upstream transport error (HTTP 502). Retry in 39s.')
        await waitFor(
          () =>
            client!.getSnapshot().terminals.find((t) => t.address === err.addr)
              ?.status?.state === 'error',
          10_000,
        )
        await Bun.sleep(150)
        expect(hudStore.size).toBe(1)
        expect(hudStore.snapshot()[0]!.id).toBe(card1.id)
        expect(presentedCount).toBe(1)

        // Distinct error while staying in `state=error` (real hc keeps the exact same status_ms!)
        const statusMsBeforeReplace = client!
          .getSnapshot()
          .terminals.find((t) => t.address === err.addr)?.status_ms
        err.emit('error', 'TLS handshake timeout contacting upstream gateway')
        await waitFor(
          () =>
            hudStore
              .snapshot()
              .some((c) =>
                c.body.includes(
                  'TLS handshake timeout contacting upstream gateway',
                ),
              ),
          3_000,
        )
        expect(
          client!.getSnapshot().terminals.find((t) => t.address === err.addr)
            ?.status_ms,
        ).toBe(statusMsBeforeReplace)
        expect(hudStore.size).toBe(1)
        expect(presentedCount).toBe(2)
        expect(evictedCount).toBe(0)
      } finally {
        notifications?.dispose()
        snooze?.dispose()
        client?.stop()
        for (const addr of spawned) {
          try {
            hc('kill', addr)
          } catch {}
          try {
            hc('rm', addr)
          } catch {}
        }
        await isoHc.stop()
        expect(existsSync(isoHc.socketPath)).toBe(false)
      }
    },
    30_000,
  )
})
