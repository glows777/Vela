import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import type { HerdrIpcSender } from '../src/main/herdr/attach-registry.ts'
import { createHerdrRuntime } from '../src/main/herdr/runtime.ts'

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

function makeSender(id: number): HerdrIpcSender {
  return {
    id,
    isDestroyed: () => false,
    sendEvent: () => {},
  }
}

describe('Item 2 real herdr-core live verification: parked PTY size holds', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  test('retains Desktop PTY size across view close, restores after mobile keyboard resize, takes over on reopen, and leaks 0 on kill/dispose', async () => {
    const isoHc = await startIsolatedHerdrCore({
      prefix: 'a5b-hold-park-',
      explicitSocket: true,
      createdAt: import.meta.path,
    })
    if (!isoHc) {
      return
    }
    const userDataDir = mkdtempSync(join(tmpdir(), 'vela-a5b-hp-data-'))
    cleanups.push(() => {
      rmSync(userDataDir, { recursive: true, force: true })
    })
    cleanups.push(() => isoHc.stop())

    const runtime = createHerdrRuntime(
      {
        socketPath: isoHc.socketPath,
        home: isoHc.home,
        env: isoHc.env,
      },
      { userDataDir },
    )
    cleanups.push(async () => {
      runtime.dispose()
      await isoHc.killAllTerminals()
    })

    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      8_000,
      'isolated herdr-core connected',
    )
    expect(runtime.client.getSnapshot().socketPath).toBe(isoHc.socketPath)

    const launched = await runtime.client.run({
      argv: ['/bin/sh'],
      cwd: isoHc.home,
      keep: true,
    })
    const addr = launched.address

    const desktopA = makeSender(101)
    const desktopB = makeSender(102)
    const mobile = makeSender(-1)

    // 1. Desktop opens interactive attach at 96x28 -> real herdr-core PTY adopts 96x28.
    await runtime.handleRequest(desktopA, {
      method: 'attach',
      streamId: 'desk-1',
      opts: { terminal: addr, cols: 96, rows: 28 },
    })
    await waitFor(
      async () => {
        const t = await runtime.client.get(addr)
        return t.cols === 96 && t.rows === 28
      },
      4_000,
      'PTY resized to 96x28 on Desktop attach',
    )
    expect(runtime.registry.hasActiveAttach(addr, true)).toBe(true)
    expect(runtime.registry.parkedSize).toBe(0)

    // 2. Desktop closes its view -> hold parks cleanly and PTY STAYS 96x28 (never snaps to 200x120).
    await runtime.handleRequest(desktopA, {
      method: 'detach',
      streamId: 'desk-1',
    })
    expect(runtime.registry.hasActiveAttach(addr, true)).toBe(false)
    expect(runtime.registry.hasParkedHold(addr)).toBe(true)
    expect(runtime.registry.parkedSize).toBe(1)
    await Bun.sleep(200)
    const afterPark = await runtime.client.get(addr)
    expect({ cols: afterPark.cols, rows: afterPark.rows }).toEqual({
      cols: 96,
      rows: 28,
    })

    // 3. Mobile attaches and temporarily resizes to 44x14 for keyboard, then releases -> restores 96x28!
    await runtime.handleRequest(mobile, {
      method: 'attach',
      streamId: 'mob-1',
      opts: { terminal: addr, cols: 0, rows: 0 },
    })
    runtime.handleAttachControl(mobile.id, {
      type: 'resize',
      streamId: 'mob-1',
      cols: 44,
      rows: 14,
    })
    await waitFor(
      async () => {
        const t = await runtime.client.get(addr)
        return t.cols === 44 && t.rows === 14
      },
      4_000,
      'PTY resized to 44x14 for mobile keyboard',
    )
    runtime.handleAttachControl(mobile.id, {
      type: 'resize',
      streamId: 'mob-1',
      cols: 0,
      rows: 0,
    })
    await waitFor(
      async () => {
        const t = await runtime.client.get(addr)
        return t.cols === 96 && t.rows === 28
      },
      4_000,
      'PTY restored to parked 96x28 after mobile release',
    )
    expect(runtime.registry.hasParkedHold(addr)).toBe(true)
    await runtime.handleRequest(mobile, {
      method: 'detach',
      streamId: 'mob-1',
    })

    // 4. Desktop reopens at 112x32 -> takes over cleanly, then parks 112x32 on close.
    await runtime.handleRequest(desktopB, {
      method: 'attach',
      streamId: 'desk-2',
      opts: { terminal: addr, cols: 112, rows: 32 },
    })
    expect(runtime.registry.parkedSize).toBe(0)
    await waitFor(
      async () => {
        const t = await runtime.client.get(addr)
        return t.cols === 112 && t.rows === 32
      },
      4_000,
      'PTY resized to 112x32 on Desktop reopen',
    )
    await runtime.handleRequest(desktopB, {
      method: 'detach',
      streamId: 'desk-2',
    })
    expect(runtime.registry.parkedSize).toBe(1)
    await Bun.sleep(150)
    const afterReopenPark = await runtime.client.get(addr)
    expect({
      cols: afterReopenPark.cols,
      rows: afterReopenPark.rows,
    }).toEqual({ cols: 112, rows: 32 })

    // 5. Killing the terminal evicts the parked hold automatically with zero leaks.
    await runtime.handleRequest(desktopB, { method: 'kill', terminal: addr })
    await waitFor(
      () => runtime.registry.parkedSize === 0,
      4_000,
      'parked hold evicted on kill',
    )
    expect(runtime.registry.hasParkedHold(addr)).toBe(false)
  }, 30_000)
})
