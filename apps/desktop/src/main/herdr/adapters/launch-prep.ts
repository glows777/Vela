/**
 * Cycle-free launch argv and `vela.session` label preparation delegated to each
 * vertical engine's `launch.ts` module without importing `client.ts` or side-chat modules.
 */

import { normalizeHerdrEngine } from '../../../shared/herdr.ts'
import { applyHostContextToLaunchArgv } from '../host-context.ts'
import { prepareAgyLaunch } from './agy/launch.ts'
import { prepareClaudeLaunch } from './claude/launch.ts'
import { prepareCodexLaunch } from './codex/launch.ts'
import { preparePiLaunch } from './pi/launch.ts'
import type { EngineLaunchPrepInput, EngineLaunchPrepResult } from './shared.ts'
import { prepareVelaLaunch } from './vela/launch.ts'

type EngineLaunchPreparer = (
  input: EngineLaunchPrepInput,
) => EngineLaunchPrepResult

const LAUNCH_PREPARERS: Readonly<Record<string, EngineLaunchPreparer>> = {
  claude: prepareClaudeLaunch,
  pi: preparePiLaunch,
  vela: prepareVelaLaunch,
  codex: prepareCodexLaunch,
  agy: prepareAgyLaunch,
}

export function prepareEngineLaunch(
  engine: string | null | undefined,
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult | null {
  const norm = normalizeHerdrEngine(engine)
  const prepare = norm ? LAUNCH_PREPARERS[norm] : undefined
  if (!prepare || !norm) return null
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
  return prepare({ ...input, argv })
}
