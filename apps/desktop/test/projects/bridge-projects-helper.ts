import type { BridgeServerHandle } from '../../src/bridge/server.ts'
import type { ProjectBridgeEvent } from '../../src/shared/protocol/projects-wire-results.ts'

export type ProjectsBridgeWsRes =
  | { ok: true; data: unknown; raw: string }
  | {
      ok: false
      error: {
        code: string
        message: string
        status?: number
        conflictCode?: string
        p2pCode?: string
        reason?: string
      }
      raw: string
    }

export async function openProjectsBridgeWs(
  bridge: BridgeServerHandle,
  cleanupFns: Array<() => Promise<void> | void>,
): Promise<{
  request(
    scope: string,
    payload: Record<string, unknown>,
  ): Promise<ProjectsBridgeWsRes>
  readonly projectEvents: ProjectBridgeEvent[]
  readonly rawFrames: string[]
  close(): Promise<void>
}> {
  const wsUrl = `${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${bridge.config.token}` },
  } as unknown as string[])
  cleanupFns.push(() => {
    try {
      ws.close()
    } catch {
      // Ignore already-closed sockets.
    }
  })

  const pending = new Map<string, (res: ProjectsBridgeWsRes) => void>()
  const projectEvents: ProjectBridgeEvent[] = []
  const rawFrames: string[] = []
  let seq = 0

  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    rawFrames.push(event.data)
    const parsed = JSON.parse(event.data) as Record<string, unknown>
    if (parsed.type === 'res' && typeof parsed.id === 'string') {
      const resolveFn = pending.get(parsed.id)
      if (!resolveFn) return
      pending.delete(parsed.id)
      resolveFn(
        parsed.ok === true
          ? { ok: true, data: parsed.data, raw: event.data }
          : {
              ok: false,
              error: parsed.error as ProjectsBridgeWsRes & {
                ok: false
              } extends {
                error: infer E
              }
                ? E
                : never,
              raw: event.data,
            },
      )
    } else if (parsed.type === 'event' && parsed.event === 'project') {
      projectEvents.push(parsed.data as ProjectBridgeEvent)
    }
  })

  await new Promise<void>((resolveOpen, rejectOpen) => {
    const timer = setTimeout(
      () => rejectOpen(new Error('WS connect timeout')),
      5000,
    )
    timer.unref?.()
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer)
        resolveOpen()
      },
      { once: true },
    )
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer)
        rejectOpen(new Error('WS connect error'))
      },
      { once: true },
    )
  })

  return {
    projectEvents,
    rawFrames,
    request(
      scope: string,
      payload: Record<string, unknown>,
    ): Promise<ProjectsBridgeWsRes> {
      const id = `bp-${++seq}`
      return new Promise<ProjectsBridgeWsRes>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectReq(
            new Error(`Timeout waiting for ${scope}.${String(payload.method)}`),
          )
        }, 5000)
        timer.unref?.()
        pending.set(id, (res) => {
          clearTimeout(timer)
          resolveReq(res)
        })
        ws.send(JSON.stringify({ type: 'req', id, scope, payload }))
      })
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolveClose) => {
        const timer = setTimeout(resolveClose, 1000)
        timer.unref?.()
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer)
            resolveClose()
          },
          { once: true },
        )
        ws.close()
      })
    },
  }
}
