import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  MobileBridgeNotificationPatch,
  MobileBridgeState,
} from '../src/shared/mobile-bridge.ts'

declare global {
  interface Window {
    __mobileBridgeTest?: {
      savedPatches: MobileBridgeNotificationPatch[]
      setConnectedClients: (count: number) => void
      setExternalTailscale443: () => void
      getStateCalls: () => number
    }
  }
}

export async function verifyMobileBridgeSettingsUi(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const script = await page.addInitScript((settings: SettingsState) => {
    const savedPatches: MobileBridgeNotificationPatch[] = []
    let getStateCount = 0
    const stateListeners = new Set<(state: MobileBridgeState) => void>()

    const qrMatrix = Array.from({ length: 21 }, (_, r) =>
      Array.from({ length: 21 }, (_, c) => (r + c) % 2 === 0),
    )
    let currentState: MobileBridgeState = {
      enabled: true,
      status: 'running',
      localBindAddress: '127.0.0.1:4747',
      port: 4747,
      serverId: 'srv-mobile-ui',
      serverName: 'Studio Mac',
      connectedClients: 0,
      endpoint: 'https://studio-mac.tailnet.ts.net:8443',
      endpointVia: 'tailscale-serve',
      pairingUri:
        'vela://pair?url=https%3A%2F%2Fstudio-mac.tailnet.ts.net%3A8443&token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef&name=Studio%20Mac',
      qrMatrix,
      token: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      tailscale: {
        status: 'connected',
        httpsUrl: 'https://studio-mac.tailnet.ts.net:8443',
        httpsPort: 8443,
        canDisable: true,
      },
      notifications: {
        barkEnabled: false,
        barkUrl: '',
        barkGroup: 'Vela',
        larkEnabled: false,
        larkWebhookUrl: '',
        larkHasSecret: false,
        notifyOnBlocked: true,
        notifyOnTurnComplete: true,
      },
    }

    const emit = () => {
      const copy = structuredClone(currentState)
      for (const listener of stateListeners) listener(copy)
    }

    window.__mobileBridgeTest = {
      savedPatches,
      setConnectedClients: (count: number) => {
        currentState = { ...currentState, connectedClients: count }
      },
      setExternalTailscale443: () => {
        currentState = {
          ...currentState,
          endpoint: 'https://studio-mac.tailnet.ts.net',
          tailscale: {
            status: 'connected',
            httpsUrl: 'https://studio-mac.tailnet.ts.net',
            httpsPort: 443,
            canDisable: false,
          },
        }
        emit()
      },
      getStateCalls: () => getStateCount,
    }

    const bridge: Partial<DesktopBridge> = {
      settings: async () => ({
        ...settings,
        homeDir: '/fixture/home',
        folder: '/fixture/data',
      }),
      channels: async () => [{ name: 'local', description: 'Local' }],
      legacyProjects: async () => [],
      sessions: async () => [],
      messages: async () => ({ messages: [] }),
      branchInfo: async () => ({
        native: false,
        busy: false,
        leafId: null,
        canClone: false,
        entries: [],
      }),
      connection: async () => ({ connected: true }),
      listApprovals: async () => [],
      listEnvironments: async () => [],
      listDrivers: async () => [{ id: 'vela', available: true }],
      driverModels: async () => ({
        models: [{ id: 'test-provider/original', name: 'Original' }],
        thinkingLevels: ['off', 'low', 'medium', 'high'],
      }),
      copyMessageCode: async () => {},
      onEvent: () => () => {},
      mobileBridge: {
        getState: async () => {
          getStateCount += 1
          return structuredClone(currentState)
        },
        refresh: async () => structuredClone(currentState),
        setEnabled: async (enabled) => {
          currentState = {
            ...currentState,
            enabled,
            status: enabled ? 'running' : 'stopped',
          }
          emit()
          return structuredClone(currentState)
        },
        enableTailscale: async () => structuredClone(currentState),
        disableTailscale: async () => structuredClone(currentState),
        rotateToken: async () => structuredClone(currentState),
        saveNotifications: async (patch) => {
          savedPatches.push(structuredClone(patch))
          const prev = currentState.notifications
          currentState = {
            ...currentState,
            notifications: {
              ...prev,
              ...(patch.barkEnabled !== undefined
                ? { barkEnabled: patch.barkEnabled }
                : {}),
              ...(patch.barkUrl !== undefined
                ? { barkUrl: patch.barkUrl ?? '' }
                : {}),
              ...(patch.larkEnabled !== undefined
                ? { larkEnabled: patch.larkEnabled }
                : {}),
              ...(patch.larkWebhookUrl !== undefined
                ? { larkWebhookUrl: patch.larkWebhookUrl ?? '' }
                : {}),
              ...(patch.larkWebhookSecret !== undefined
                ? { larkHasSecret: Boolean(patch.larkWebhookSecret) }
                : {}),
            },
          }
          emit()
          return structuredClone(currentState)
        },
        testNotification: async () => ({ ok: true }),
        onState: (listener) => {
          stateListeners.add(listener)
          return () => {
            stateListeners.delete(listener)
          }
        },
      },
    }
    window.vela = { ...window.vela, ...bridge } as DesktopBridge
  }, initialSettings)

  try {
    await openRenderer()
    await page.getByRole('button', { name: 'Settings' }).click()
    const nav = page.locator('nav[aria-label="Settings sections"]')
    await nav
      .getByRole('button', { name: 'Devices & Mobile', exact: true })
      .click()

    await page.getByRole('img', { name: 'Pairing QR code' }).waitFor()
    await page.getByText('Running · Waiting for phone').waitFor()

    // 0. Unified 3-step stepper rails connect flush into the next step circle with zero gap,
    //    and completed checkmarks track `--vela-on-button` (never hardcoded white in Dark mode).
    const stepperGeometry = await page.evaluate(() => {
      const pairs = [1, 2].map((step) => {
        const rail = document
          .querySelector(`[data-mobile-step-rail="${step}"]`)
          ?.getBoundingClientRect()
        const nextCircle = document
          .querySelector(`[data-mobile-step-circle="${step + 1}"]`)
          ?.getBoundingClientRect()
        return {
          step,
          gap: rail && nextCircle ? nextCircle.top - rail.bottom : 999,
        }
      })
      const doneCircle = document.querySelector('[data-mobile-step-circle="1"]')
      const root = document.documentElement
      const prevOnButton = root.style.getPropertyValue('--vela-on-button')
      root.style.setProperty('--vela-on-button', '#111113')
      const darkDone = doneCircle ? getComputedStyle(doneCircle).color : ''
      if (prevOnButton) root.style.setProperty('--vela-on-button', prevOnButton)
      else root.style.removeProperty('--vela-on-button')
      return { pairs, darkDone }
    })
    for (const pair of stepperGeometry.pairs) {
      expect(pair.gap).toBeLessThanOrEqual(0.5)
    }
    expect(stepperGeometry.darkDone).toBe('rgb(17, 17, 19)')

    // 1. Bark & Lark webhooks now live collapsed under Settings › Notifications;
    //    pasting Bark URL and flipping Enable switch ON before Save must NOT wipe the unsaved URL.
    await nav
      .getByRole('button', { name: 'Notifications', exact: true })
      .click()
    await page.getByLabel('Toggle Bark configuration').click()
    const barkInput = page.getByLabel('Bark push URL')
    await barkInput.waitFor({ state: 'visible' })
    await barkInput.fill('https://api.day.app/unsaved-bark-key')
    await page.getByLabel('Enable Bark push notifications').click()
    await page.getByText('Enabled Bark push notifications.').waitFor()
    expect(await barkInput.inputValue()).toBe(
      'https://api.day.app/unsaved-bark-key',
    )

    // 2. Pasting Lark URL + signing secret and flipping Enable switch ON before Save preserves both drafts.
    await page.getByLabel('Toggle Lark configuration').click()
    const larkUrlInput = page.getByLabel('Lark webhook URL')
    const larkSecretInput = page.getByLabel('Lark webhook signing secret')
    await larkUrlInput.waitFor({ state: 'visible' })
    await larkUrlInput.fill('https://open.feishu.cn/open-apis/bot/v2/hook/abc')
    await larkSecretInput.fill('unsaved-lark-secret')
    await page.getByLabel('Enable Lark bot webhook notifications').click()
    await page.getByText('Enabled Lark webhook notifications.').waitFor()
    expect(await larkUrlInput.inputValue()).toBe(
      'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
    )
    expect(await larkSecretInput.inputValue()).toBe('unsaved-lark-secret')

    // 3. Clicking Save on Lark persists both URL + secret and clears the secret draft cleanly.
    const saveButtons = page.getByRole('button', { name: 'Save', exact: true })
    await saveButtons.nth(1).click()
    await page.getByText('Saved Lark webhook settings.').waitFor()
    expect(await larkSecretInput.inputValue()).toBe('')
    await page.getByText('Secret saved').waitFor()

    // 4. Returning from macOS menu bar (visibilitychange -> visible) refreshes without wiping unsaved Bark URL.
    const callsBefore = await page.evaluate(
      () => window.__mobileBridgeTest?.getStateCalls() ?? 0,
    )
    await page.evaluate(() => {
      window.__mobileBridgeTest?.setConnectedClients(1)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForFunction(
      (prev) => (window.__mobileBridgeTest?.getStateCalls() ?? 0) > prev,
      callsBefore,
    )
    expect(await barkInput.inputValue()).toBe(
      'https://api.day.app/unsaved-bark-key',
    )

    // 5. Returning to Devices & Mobile with 1 connected iPhone switches to the calm paired summary,
    //    and externally managed Tailscale (:443, canDisable: false) hides Disable and shows guidance.
    await nav
      .getByRole('button', { name: 'Devices & Mobile', exact: true })
      .click()
    await page.locator('[data-mobile-paired-summary="true"]').waitFor()
    await page.getByText('Running · 1 iPhone connected').waitFor()
    expect(
      await page.getByRole('button', { name: 'Disable', exact: true }).count(),
    ).toBe(1)
    await page.evaluate(() => {
      window.__mobileBridgeTest?.setExternalTailscale443()
    })
    await page.getByText(/Managed outside Vela Desktop/).waitFor()
    expect(
      await page.getByRole('button', { name: 'Disable', exact: true }).count(),
    ).toBe(0)
    expect(
      await page.getByRole('button', { name: 'Copy URL', exact: true }).count(),
    ).toBe(1)
  } finally {
    await script.dispose()
  }
}
