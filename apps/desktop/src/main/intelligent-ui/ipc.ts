/**
 * Electron main-process IPC bridge for Vela Intelligent UI (`window.vela.intelligentUi`).
 *
 * Restricts IPC invocation strictly to main Desktop frames (rejecting subframes,
 * HUD windows, and artifact popouts), mounts the shared `IntelligentUiPool` onto
 * `HostServiceRouter`'s `ui` domain (alongside the Bridge `ui.compile` compiler),
 * and broadcasts timer-driven sandbox updates to live main windows.
 */

import {
  type BridgeUiCompiler,
  createBridgeUiCompiler,
} from '../../bridge/intelligent-ui.ts'
import {
  INTELLIGENT_UI_EVENT,
  INTELLIGENT_UI_REQUEST,
  type VelaUiEvent,
} from '../../shared/intelligent-ui/types.ts'
import {
  broadcastToMainWindows,
  registerContractIpcHandler,
} from '../contract-ipc.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
  registerUiDomain,
} from '../protocol-router/index.ts'
import {
  createIntelligentUiPool,
  type IntelligentUiPool,
  type IntelligentUiPoolOptions,
} from './pool.ts'

export type IntelligentUiIpcController = {
  readonly pool: IntelligentUiPool
  dispose(): Promise<void>
}

export type SetupIntelligentUiIpcOptions = IntelligentUiPoolOptions & {
  /** Shared `IntelligentUiPool` instance owned by Desktop main (e.g. shared with HUD previews). */
  readonly pool?: IntelligentUiPool
  /** Shared `HostServiceRouter` instance (reused by Electron IPC and Mobile Bridge). */
  readonly router?: HostServiceRouter
  /** Optional `BridgeUiCompiler` instance mounted alongside `pool` on the `ui` domain. */
  readonly compiler?: BridgeUiCompiler
}

/** Registers Electron `ipcMain` handlers for Intelligent UI and forwards sandbox updates. */
export function setupIntelligentUiIpc(
  options: SetupIntelligentUiIpcOptions = {},
): IntelligentUiIpcController {
  const ownsPool = !options.pool
  const pool = options.pool ?? createIntelligentUiPool(options)
  const router = options.router ?? createHostServiceRouter()
  const compiler = options.compiler ?? createBridgeUiCompiler()
  const uiDomain = registerUiDomain(
    router,
    { compiler, pool },
    { replace: true },
  )
  let disposed = false

  const unsubscribe = pool.subscribe((event: VelaUiEvent) => {
    if (!disposed) broadcastToMainWindows(INTELLIGENT_UI_EVENT, event)
  })

  const handler = registerContractIpcHandler({
    channel: INTELLIGENT_UI_REQUEST,
    unauthorizedMessage:
      'Rejected Intelligent UI IPC request from unauthorized frame',
    onRequest: (_sender, request) =>
      router.dispatch('ui', request, { caller: 'local-electron-only' }),
  })

  return {
    pool,
    async dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      handler.dispose()
      uiDomain.dispose()
      if (ownsPool) {
        await pool.dispose()
      }
    },
  }
}
