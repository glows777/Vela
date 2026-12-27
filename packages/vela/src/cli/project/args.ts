/**
 * Top-level argument parser for `vela project <subcommand> [options]`.
 * Invalid flags, missing values, or out-of-range parameters throw an Error
 * so `main.ts` prints the usage message and exits with code 2.
 */

import {
  type ParsedResourceArgs,
  parseLibraryArgs,
  parseMemoryArgs,
  parseMessageArgs,
} from './args-resources.ts'
import {
  assertNonEmpty,
  assertValidSlug,
  commonBase,
  isHelpFlag,
  parseBoundedInt,
  parseEnum,
  rejectExtraPositionals,
  rejectInlineValue,
  scanArgs,
  splitFlagToken,
  takeValue,
} from './args-scan.ts'
import { getProjectSubcommandHelp, PROJECT_HELP } from './help.ts'
import {
  PROJECT_DELIVERY_MODES,
  PROJECT_ENGINES,
  PROJECT_SUBCOMMANDS,
  PROJECT_THREAD_STATUSES,
  type ProjectDeliveryMode,
  type ProjectEngineId,
  type ProjectSubcommand,
  type ProjectThreadStatus,
} from './types.ts'

export type ParsedProjectArgs = ParsedResourceArgs

interface EngineTargetFlags {
  engine?: ProjectEngineId
  model?: string
  effort?: string
}

function matchEngineTargetFlag(
  flag: string,
  state: Parameters<Parameters<typeof scanArgs>[2]>[1],
  target: EngineTargetFlags,
): boolean {
  if (flag === '--engine') {
    target.engine = parseEnum(flag, takeValue(state, flag), PROJECT_ENGINES)
    return true
  }
  if (flag === '--model') {
    target.model = assertNonEmpty(takeValue(state, flag), flag)
    return true
  }
  if (flag === '--effort') {
    target.effort = assertNonEmpty(takeValue(state, flag), flag)
    return true
  }
  return false
}

function parseInfoArgs(tokens: readonly string[]): ParsedProjectArgs {
  const state = scanArgs(tokens, 'project info', () => false)
  if (state.common.help) return { help: getProjectSubcommandHelp('info') }
  rejectExtraPositionals(state.positionals, 0, 'info')
  return {
    agentDir: state.common.agentDir,
    command: { subcommand: 'info', ...commonBase(state.common) },
  }
}

function parseThreadsArgs(tokens: readonly string[]): ParsedProjectArgs {
  let status: ProjectThreadStatus | undefined
  let includeProposals = false
  const state = scanArgs(tokens, 'project threads', (flag, s) => {
    if (flag === '--status') {
      status = parseEnum(flag, takeValue(s, flag), PROJECT_THREAD_STATUSES)
      return true
    }
    if (flag === '--proposals' || flag === '--include-proposals') {
      rejectInlineValue(s, flag)
      includeProposals = true
      return true
    }
    return false
  })
  if (state.common.help) return { help: getProjectSubcommandHelp('threads') }
  rejectExtraPositionals(state.positionals, 0, 'threads')
  return {
    agentDir: state.common.agentDir,
    command: {
      subcommand: 'threads',
      ...commonBase(state.common),
      ...(status ? { status } : {}),
      ...(includeProposals ? { includeProposals: true } : {}),
    },
  }
}

function parseProposeArgs(tokens: readonly string[]): ParsedProjectArgs {
  let file: string | undefined
  const items: string[] = []
  let summary: string | undefined
  const state = scanArgs(tokens, 'project propose', (flag, s) => {
    if (flag === '--file') {
      file = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--item') {
      items.push(assertNonEmpty(takeValue(s, flag), flag))
      return true
    }
    if (flag === '--summary') {
      summary = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    return false
  })
  if (state.common.help) return { help: getProjectSubcommandHelp('propose') }
  rejectExtraPositionals(state.positionals, 0, 'propose')
  if (file !== undefined && items.length > 0) {
    throw new Error(
      'Use either --file or --item with vela project propose, not both',
    )
  }
  return {
    agentDir: state.common.agentDir,
    command: {
      subcommand: 'propose',
      ...commonBase(state.common),
      ...(file !== undefined ? { file } : {}),
      items,
      ...(summary !== undefined ? { summary } : {}),
    },
  }
}

function parseSpawnArgs(tokens: readonly string[]): ParsedProjectArgs {
  let title: string | undefined
  let prompt: string | undefined
  let promptFile: string | undefined
  let repoId: string | undefined
  let repoPath: string | undefined
  const target: EngineTargetFlags = {}
  let machine: string | undefined
  let branchName: string | undefined
  let baseRef: string | undefined
  let runSetupScript: boolean | undefined

  const state = scanArgs(tokens, 'project spawn', (flag, s) => {
    if (matchEngineTargetFlag(flag, s, target)) return true
    if (flag === '--title') {
      title = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--prompt') {
      prompt = takeValue(s, flag)
      return true
    }
    if (flag === '--prompt-file') {
      promptFile = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--repo' || flag === '--repo-id') {
      repoId = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--repo-path') {
      repoPath = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--machine') {
      machine = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--branch') {
      branchName = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--base-ref') {
      baseRef = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--no-setup-script') {
      rejectInlineValue(s, flag)
      runSetupScript = false
      return true
    }
    if (flag === '--run-setup-script') {
      rejectInlineValue(s, flag)
      runSetupScript = true
      return true
    }
    return false
  })
  if (state.common.help) return { help: getProjectSubcommandHelp('spawn') }
  if (prompt !== undefined && promptFile !== undefined) {
    throw new Error('Use only one of --prompt and --prompt-file')
  }
  if (title !== undefined && state.positionals.length > 0) {
    throw new Error(
      'Pass thread title via --title or a single positional argument, not both',
    )
  }
  if (title === undefined) {
    rejectExtraPositionals(state.positionals, 1, 'spawn')
    title = state.positionals[0]?.trim()
  }
  if (!title) {
    throw new Error('vela project spawn requires --title <title>')
  }
  return {
    agentDir: state.common.agentDir,
    command: {
      subcommand: 'spawn',
      ...commonBase(state.common),
      title,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(promptFile !== undefined ? { promptFile } : {}),
      ...(repoId !== undefined ? { repoId } : {}),
      ...(repoPath !== undefined ? { repoPath } : {}),
      ...(target.engine !== undefined ? { engine: target.engine } : {}),
      ...(target.model !== undefined ? { model: target.model } : {}),
      ...(target.effort !== undefined ? { effort: target.effort } : {}),
      ...(machine !== undefined ? { machine } : {}),
      ...(branchName !== undefined ? { branchName } : {}),
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(runSetupScript !== undefined ? { runSetupScript } : {}),
    },
  }
}

function parseReadArgs(tokens: readonly string[]): ParsedProjectArgs {
  let limit: number | undefined
  let includeScreen = false
  let fresh = false
  let probeApproval = false
  const state = scanArgs(tokens, 'project read', (flag, s) => {
    if (flag === '--limit') {
      limit = parseBoundedInt(flag, takeValue(s, flag), 1, 200)
      return true
    }
    if (flag === '--screen') {
      rejectInlineValue(s, flag)
      includeScreen = true
      return true
    }
    if (flag === '--fresh') {
      rejectInlineValue(s, flag)
      fresh = true
      return true
    }
    if (flag === '--probe-approval') {
      rejectInlineValue(s, flag)
      probeApproval = true
      return true
    }
    return false
  })
  if (state.common.help) return { help: getProjectSubcommandHelp('read') }
  rejectExtraPositionals(state.positionals, 1, 'read')
  const threadId = state.positionals[0]?.trim()
  if (!threadId) {
    throw new Error('vela project read requires a <threadId>')
  }
  return {
    agentDir: state.common.agentDir,
    command: {
      subcommand: 'read',
      ...commonBase(state.common),
      threadId,
      ...(limit !== undefined ? { limit } : {}),
      ...(includeScreen ? { includeScreen: true } : {}),
      ...(fresh ? { fresh: true } : {}),
      ...(probeApproval ? { probeApproval: true } : {}),
    },
  }
}

function parseSteerArgs(tokens: readonly string[]): ParsedProjectArgs {
  let explicitMessage: string | undefined
  let force = false
  let wakeIfSleeping: boolean | undefined
  const state = scanArgs(tokens, 'project steer', (flag, s) => {
    if (flag === '--message') {
      explicitMessage = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--force') {
      rejectInlineValue(s, flag)
      force = true
      return true
    }
    if (flag === '--no-wake') {
      rejectInlineValue(s, flag)
      wakeIfSleeping = false
      return true
    }
    return false
  })
  if (state.common.help) return { help: getProjectSubcommandHelp('steer') }
  const threadId = state.positionals[0]?.trim()
  if (!threadId) {
    throw new Error('vela project steer requires <threadId> <message>')
  }
  const positionalMsg = state.positionals.slice(1).join(' ').trim()
  if (explicitMessage !== undefined && positionalMsg) {
    throw new Error(
      'Pass steer text via positional argument or --message, not both',
    )
  }
  const text = explicitMessage ?? (positionalMsg || undefined)
  return {
    agentDir: state.common.agentDir,
    command: {
      subcommand: 'steer',
      ...commonBase(state.common),
      threadId,
      ...(text !== undefined ? { text } : {}),
      ...(force ? { force: true } : {}),
      ...(wakeIfSleeping !== undefined ? { wakeIfSleeping } : {}),
    },
  }
}

function parseResolveArgs(tokens: readonly string[]): ParsedProjectArgs {
  let summary: string | undefined
  const state = scanArgs(tokens, 'project resolve', (flag, s) => {
    if (flag === '--summary') {
      summary = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    return false
  })
  if (state.common.help) return { help: getProjectSubcommandHelp('resolve') }
  rejectExtraPositionals(state.positionals, 1, 'resolve')
  const threadId = state.positionals[0]?.trim()
  if (!threadId) {
    throw new Error('vela project resolve requires a <threadId>')
  }
  return {
    agentDir: state.common.agentDir,
    command: {
      subcommand: 'resolve',
      ...commonBase(state.common),
      threadId,
      ...(summary !== undefined ? { summary } : {}),
    },
  }
}

function parseHandoffArgs(tokens: readonly string[]): ParsedProjectArgs {
  const target: EngineTargetFlags = {}
  let reason: string | undefined
  let title: string | undefined
  let deliveryMode: ProjectDeliveryMode | undefined

  const state = scanArgs(tokens, 'project handoff', (flag, s) => {
    if (matchEngineTargetFlag(flag, s, target)) return true
    if (flag === '--reason') {
      reason = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--title') {
      title = assertNonEmpty(takeValue(s, flag), flag)
      return true
    }
    if (flag === '--delivery-mode') {
      deliveryMode = parseEnum(flag, takeValue(s, flag), PROJECT_DELIVERY_MODES)
      return true
    }
    return false
  })
  if (state.common.help) return { help: getProjectSubcommandHelp('handoff') }
  rejectExtraPositionals(state.positionals, 0, 'handoff')
  return {
    agentDir: state.common.agentDir,
    command: {
      subcommand: 'handoff',
      ...commonBase(state.common),
      ...(target.engine ? { engine: target.engine } : {}),
      ...(target.model ? { model: target.model } : {}),
      ...(target.effort ? { effort: target.effort } : {}),
      ...(reason ? { reason } : {}),
      ...(title ? { title } : {}),
      ...(deliveryMode ? { deliveryMode } : {}),
    },
  }
}

export function parseProjectArgs(rest: readonly string[]): ParsedProjectArgs {
  let leadingProject: string | undefined
  let leadingAgentDir: string | undefined
  let leadingJson = false
  let i = 0
  while (i < rest.length) {
    const token = rest[i]!
    if (isHelpFlag(token)) {
      return { help: PROJECT_HELP, agentDir: leadingAgentDir }
    }
    const [flag, inline] = splitFlagToken(token)
    if (flag === '--project') {
      const value = inline ?? rest[++i]
      if (value === undefined) throw new Error('--project requires a value')
      leadingProject = assertValidSlug(value)
      i++
      continue
    }
    if (flag === '--agent-dir') {
      const value = inline ?? rest[++i]
      if (value === undefined) throw new Error('--agent-dir requires a value')
      leadingAgentDir = assertNonEmpty(value, '--agent-dir')
      i++
      continue
    }
    if (flag === '--json') {
      if (inline !== undefined)
        throw new Error('--json does not accept a value')
      leadingJson = true
      i++
      continue
    }
    break
  }

  const sub = rest[i]
  if (!sub) {
    throw new Error(
      `Missing project subcommand: expected one of ${PROJECT_SUBCOMMANDS.join(', ')}`,
    )
  }
  const tail = rest.slice(i + 1)
  let parsed: ParsedProjectArgs
  switch (sub as ProjectSubcommand) {
    case 'info':
      parsed = parseInfoArgs(tail)
      break
    case 'threads':
      parsed = parseThreadsArgs(tail)
      break
    case 'propose':
      parsed = parseProposeArgs(tail)
      break
    case 'spawn':
      parsed = parseSpawnArgs(tail)
      break
    case 'read':
      parsed = parseReadArgs(tail)
      break
    case 'steer':
      parsed = parseSteerArgs(tail)
      break
    case 'resolve':
      parsed = parseResolveArgs(tail)
      break
    case 'memory':
      parsed = parseMemoryArgs(tail)
      break
    case 'library':
      parsed = parseLibraryArgs(tail)
      break
    case 'message':
      parsed = parseMessageArgs(tail)
      break
    case 'handoff':
      parsed = parseHandoffArgs(tail)
      break
    default:
      throw new Error(
        `Unknown project subcommand "${sub}": expected one of ${PROJECT_SUBCOMMANDS.join(', ')}`,
      )
  }

  if (parsed.help !== undefined) {
    return { help: parsed.help, agentDir: parsed.agentDir ?? leadingAgentDir }
  }
  const command = parsed.command!
  return {
    agentDir: parsed.agentDir ?? leadingAgentDir,
    command: {
      ...command,
      ...(leadingProject && !command.project
        ? { project: leadingProject }
        : {}),
      json: command.json || leadingJson,
    },
  }
}
