/**
 * Cycle-free launch argv and `vela.session` label preparation across all 5
 * Herdr engines via declarative launch specs (zero `client.ts` or side-chat imports).
 */

import { normalizeHerdrEngine } from '../../../shared/herdr.ts'
import { applyHostContextToLaunchArgv } from '../host-context.ts'
import { applyClaudeTelemetryLaunch } from './claude/launch.ts'
import { applyPiTelemetryLaunch } from './pi/launch.ts'
import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from './shared.ts'

type EngineLaunchSpec = {
  readonly engine: string
  readonly applyTelemetry?: (
    argv: string[],
    input: EngineLaunchPrepInput,
  ) => void
  readonly bypass?: {
    readonly flag: string
    readonly existingFlags: ReadonlySet<string>
  }
  readonly extraFlag?: {
    readonly flag: string
    readonly existingFlags: ReadonlySet<string>
  }
  readonly session?: {
    readonly flag: '--session-id' | '--session'
    readonly existingFlags: ReadonlySet<string>
  }
  readonly forwardPermissionModeLabel?: boolean
}

const SESSION_BASE_FLAGS = ['--resume', '-r', '--continue', '-c'] as const

const ENGINE_LAUNCH_SPECS: Readonly<Record<string, EngineLaunchSpec>> = {
  claude: {
    engine: 'claude',
    applyTelemetry: applyClaudeTelemetryLaunch,
    bypass: {
      flag: '--dangerously-skip-permissions',
      existingFlags: new Set([
        '--dangerously-skip-permissions',
        '--allow-dangerously-skip-permissions',
        '--permission-mode',
      ]),
    },
    session: {
      flag: '--session-id',
      existingFlags: new Set(['--session-id', ...SESSION_BASE_FLAGS]),
    },
    forwardPermissionModeLabel: true,
  },
  codex: {
    engine: 'codex',
    bypass: {
      flag: '--dangerously-bypass-approvals-and-sandbox',
      existingFlags: new Set([
        '--dangerously-bypass-approvals-and-sandbox',
        '--yolo',
        '-a',
        '--ask-for-approval',
        '-s',
        '--sandbox',
        '--full-auto',
        '--approve-for-me',
      ]),
    },
    extraFlag: {
      flag: '--no-daemon',
      existingFlags: new Set(['--no-daemon']),
    },
    forwardPermissionModeLabel: true,
  },
  agy: {
    engine: 'agy',
    bypass: {
      flag: '--dangerously-skip-permissions',
      existingFlags: new Set(['--dangerously-skip-permissions', '--sandbox']),
    },
    forwardPermissionModeLabel: true,
  },
  pi: {
    engine: 'pi',
    applyTelemetry: applyPiTelemetryLaunch,
    session: {
      flag: '--session-id',
      existingFlags: new Set([
        '--session',
        '--session-id',
        ...SESSION_BASE_FLAGS,
        '--fork',
        '--no-session',
      ]),
    },
    forwardPermissionModeLabel: true,
  },
  vela: {
    engine: 'vela',
    session: {
      flag: '--session',
      existingFlags: new Set([
        '--session',
        ...SESSION_BASE_FLAGS,
        '--fork',
        '--no-session',
      ]),
    },
  },
}

export function prepareEngineLaunch(
  engine: string | null | undefined,
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult | null {
  const norm = normalizeHerdrEngine(engine)
  const spec = norm ? ENGINE_LAUNCH_SPECS[norm] : undefined
  if (!spec || !norm) return null
  const argv = applyHostContextToLaunchArgv(
    norm,
    input.argv,
    input.injectHostContext,
    input.projectContextRole,
    {
      on: input.on,
      home: input.home,
      env: input.env,
    },
  )
  const labels: Record<string, string> = { ...input.labels }
  if (input.telemetry !== false) {
    spec.applyTelemetry?.(argv, input)
  }
  if (
    input.bypassPermissions &&
    spec.bypass &&
    !hasFlagBeforeDoubleDash(argv, spec.bypass.existingFlags)
  ) {
    argv.splice(1, 0, spec.bypass.flag)
  }
  if (
    spec.extraFlag &&
    !hasFlagBeforeDoubleDash(argv, spec.extraFlag.existingFlags)
  ) {
    argv.splice(1, 0, spec.extraFlag.flag)
  }
  if (
    spec.session &&
    !hasFlagBeforeDoubleDash(argv, spec.session.existingFlags)
  ) {
    const id = input.idGenerator()
    argv.splice(1, 0, spec.session.flag, id)
    if (!labels['vela.session']) {
      labels['vela.session'] = `${spec.engine}:id:${id}`
    }
  }
  if (
    spec.forwardPermissionModeLabel &&
    input.permissionMode &&
    !labels['vela.permission_mode']
  ) {
    labels['vela.permission_mode'] = input.permissionMode
  }
  return { argv, labels }
}
