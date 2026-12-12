import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type { DesktopUpdate } from '../src/shared/update.ts'

type UpdateBridge = Pick<
  DesktopBridge,
  'restoreUpdate' | 'onUpdate' | 'update' | 'onUpdateSnapshot'
>

declare global {
  interface Window {
    updateFixture: {
      installs: number
      ready: boolean
      snapshot(): boolean
      finish(phase: 'failed' | 'cancelled'): void
    }
  }
}

// Runs in each fresh page. Merge in either order with the scenario-specific bridge.
export function installUpdates() {
  const listeners = new Set<Parameters<UpdateBridge['onUpdate']>[0]>()
  let save: Parameters<UpdateBridge['onUpdateSnapshot']>[0] | undefined
  let state: DesktopUpdate = {
    version: '1.0.0',
    core: '1.0.0',
    automatic: true,
    phase: 'idle',
    message: 'No pending update.',
  }
  function publish(
    phase: DesktopUpdate['phase'],
    message: string,
    open = false,
  ) {
    state = { ...state, phase, message }
    for (const listener of listeners) listener(state, open)
  }
  window.updateFixture = {
    installs: 0,
    ready: false,
    snapshot() {
      if (!save) throw Error('Missing snapshot handler')
      try {
        save()
        return true
      } catch {
        publish('failed', 'Save or close open editors before restarting.', true)
        return false
      }
    },
    finish(phase) {
      publish(phase, 'Update stopped.')
    },
  }
  const updates: UpdateBridge = {
    restoreUpdate: async () => undefined,
    onUpdate(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onUpdateSnapshot(callback) {
      save = callback
      return () => {
        save = undefined
      }
    },
    async update(action) {
      if (action === 'ready') window.updateFixture.ready = true
      if (action === 'check') {
        state = {
          ...state,
          target: '1.1.0',
          targetCore: '1.0.0',
          digest: 'verified',
        }
        publish('available', 'Ready for confirmation.', true)
      } else if (typeof action === 'object' && 'install' in action) {
        if (action.install !== 'verified')
          throw Error('Unexpected update target')
        window.updateFixture.installs++
        publish('waiting', 'Waiting for a background job.')
      } else if (action === 'cancel') window.updateFixture.finish('cancelled')
      return state
    },
  }
  window.vela = { ...updates, ...window.vela }
}

export function installUpdateSettings(settings: SettingsState) {
  const bridge: Partial<DesktopBridge> = {
    settings: async () => settings,
    channels: async () => [{ name: 'local', description: 'Local' }],
    projects: async () => [],
    sessions: async () => [],
    connection: async () => ({ connected: true }),
    terminal: async () => ({
      command: 'vela',
      target: '/fixture/bin/vela',
      installed: false,
    }),
    listMemory: async () => [],
    lintMemory: async () => [],
    saveLark: async (input) => {
      if ('appId' in input)
        settings.lark = { ...settings.lark, appId: input.appId }
      return { ...settings }
    },
    onEvent: () => () => {},
  }
  window.vela = { ...window.vela, ...bridge }
}
