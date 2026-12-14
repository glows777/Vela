import { afterEach, expect, test } from 'bun:test'
import { probeDriverModels } from '../../packages/vela/src/driver/external/model-probe.ts'
import { openPeer } from '../../packages/vela/src/driver/external/peers.ts'
import {
  closeHarnesses,
  harness,
  input,
} from '../../packages/vela/test/unit/runtime/codex/harness.ts'
import { messagesProvider, recordRequests } from '../support/loopback.ts'

afterEach(closeHarnesses)

for (const driver of ['claude', 'pi'] as const) {
  const binary = process.env[`VELA_TEST_${driver.toUpperCase()}`]
  test.skipIf(!binary)(
    `installed ${driver} probes, streams and resumes`,
    async () => {
      const id = driver === 'claude' ? 'claude-code' : driver
      const { options, launch, close } = harness(binary)
      const provider = messagesProvider()
      const { requests } = provider
      try {
        Object.assign(launch.env, provider.configure(driver, options.cwd))
        const catalog = await probeDriverModels(
          id,
          launch,
          options.cwd,
          null,
          options.signal,
        )
        expect(catalog.models.length).toBeGreaterThan(0)
        if (driver === 'pi')
          expect(catalog.models.map((m) => m.id)).toContain('local/mock')
        expect(requests).toHaveLength(0)
        recordRequests(`${driver}-probe`, requests.length)
        for (const turn of [1, 2]) {
          const peer = await openPeer(id, options)
          const deltas: string[] = []
          const result = await peer.prompt(
            input(`user marker ${turn}`),
            (type, text) => {
              if (type === 'text_delta') deltas.push(text)
            },
          )
          expect(result).toMatchObject({
            status: 'completed',
            replyText: `loopback reply ${turn}`,
          })
          expect(deltas.join('')).toBe(result.replyText!)
          await close()
          expect(requests).toHaveLength(turn)
          expect(requests.at(-1)).toContain(`user marker ${turn}`)
          options.previous = peer.id
          options.history = 'confirmed'
        }
        expect(requests[1]).toContain('user marker 1')
        expect(requests[1]).toContain('loopback reply 1')
        recordRequests(`${driver}-turns`, requests.length)
      } finally {
        await close()
        await provider.close()
      }
    },
    30_000,
  )
}
