import { join } from 'node:path'
import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import { agentAsset } from './assets.ts'
import { buildBootstrapEnv } from './bootstrap-env.ts'
import { openClaude, probeClaude } from './claude/index.ts'
import { openCodex, probeCodex } from './codex/index.ts'
import { openPi } from './pi.ts'
import {
  type ExternalPeer,
  type NativeOpen,
  type NativeOptions,
  type NativeProbe,
  startExternalProcess,
} from './transport.ts'

export const nativePeers: Partial<
  Record<
    ExternalDriverId,
    {
      open(options: NativeOpen): Promise<ExternalPeer>
      probe(options: NativeProbe): Promise<NativeOptions>
    }
  >
> = {
  'claude-code': { open: openClaude, probe: probeClaude },
  codex: { open: openCodex, probe: probeCodex },
}

export function processScope(
  launch: NativeProbe['launch'],
  cwd: string,
  onExit?: (error: Error) => void,
): {
  spawn: NativeProbe['spawn']
  signal: AbortSignal
  close(error?: Error): Promise<void>
} {
  const lifetime = new AbortController()
  const children = new Set<ReturnType<typeof startExternalProcess>>()
  const spawn: NativeProbe['spawn'] = (
    args,
    config = launch,
    dir = cwd,
    purpose = 'main',
  ) => {
    lifetime.signal.throwIfAborted()
    const child = startExternalProcess(config, dir, args)
    children.add(child)
    // A short-lived helper may run on every turn. Reap its process group at
    // stdio close, never retain the PID until the session goes idle.
    if (purpose === 'helper' || !onExit) {
      child.child.once('close', () => {
        children.delete(child)
        void child.close().catch((error) => {
          if (onExit) onExit(error)
          else lifetime.abort(error)
        })
      })
    } else
      child.ended.addEventListener('abort', () => onExit(child.ended.reason), {
        once: true,
      })
    return child
  }
  return {
    spawn,
    signal: lifetime.signal,
    async close(error = Error('External driver closed')) {
      lifetime.abort(error)
      await Promise.all([...children].map((child) => child.close()))
    },
  }
}

export async function openPeer(
  name: ExternalDriverId,
  options: NativeOpen,
  stageDir?: string,
) {
  const { previous, spawn, control, launch, branching, ask } = options
  let config: NativeOpen['launch'] = {
    ...launch,
    env: buildBootstrapEnv({
      hostEnv: launch.env,
      agentDir: options.agentDir,
    }),
  }
  const native = nativePeers[name]
  if (native) {
    const peer = await native.open({ ...options, launch: config })
    if (
      !peer.id.trim() ||
      (previous &&
        peer.id !== previous &&
        !(
          name === 'codex' &&
          options.history === 'unsent' &&
          !options.branching
        ))
    )
      throw Error('Native session identity changed during open')
    return peer
  }
  if (name !== 'pi') throw Error('Missing native driver registration')
  const args = [
    '--mode',
    'rpc',
    '--session-dir',
    stageDir ?? join(options.agentDir, 'pi-sessions'),
    ...(previous ? [stageDir ? '--fork' : '--session', previous] : []),
  ]
  if (control) {
    args.push('--extension', agentAsset('runtime-control.mjs'))
    config = {
      ...config,
      env: buildBootstrapEnv({
        hostEnv: launch.env,
        agentDir: options.agentDir,
        overrides: {
          VELA_RUNTIME_CONTROL_URL: control.url,
          VELA_RUNTIME_CONTROL_TOKEN: control.token,
          VELA_RUNTIME_ROLE_GUIDANCE: control.guidance,
        },
      }),
    }
  }
  return openPi(
    spawn(args, config).child,
    stageDir ? null : previous,
    branching ? undefined : ask,
  )
}
