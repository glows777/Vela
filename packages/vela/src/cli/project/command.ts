/**
 * Command execution layer for `vela project` CLI subcommands.
 * Maps parsed CLI commands to C3 Control Plane RPC calls over local Unix socket
 * or remote scoped Bearer Token HTTP RPC.
 */

import { toJsonLine, writeStdout } from '../json-event.ts'
import {
  executeLibraryCommand,
  executeMemoryCommand,
  executeMessageCommand,
  ProjectInputError,
  readTextInput,
} from './command-resources.ts'
import {
  formatHandoffOutput,
  formatProjectInfo,
  formatProposeOutput,
  formatReadOutput,
  formatReportOutput,
  formatResolveOutput,
  formatSpawnOutput,
  formatSteerOutput,
  formatThreadsOutput,
} from './format.ts'
import {
  createProjectRpcClient,
  DEFAULT_RPC_TIMEOUT_MS,
  exitCodeForProjectError,
  formatProjectError,
  type ProjectRpcClient,
  ProjectRpcError,
} from './transport.ts'
import {
  PROJECT_ENGINES,
  PROJECT_REPORT_SUMMARY_MAX_CHARS,
  type ProjectCommand,
  type ProjectEngineId,
} from './types.ts'

export interface RunProjectCommandOptions {
  command: ProjectCommand
  agentDir: string
  cwd: string
  hostEnv: Record<string, string | undefined>
  homeDir?: string
  client?: ProjectRpcClient
  fetchImpl?: typeof fetch
  readStdin?: () => Promise<Buffer>
  isStdinTTY?: boolean
  writeOut?: (text: string) => Promise<void> | void
  writeErr?: (text: string) => Promise<void> | void
}

const defaultWriteErr = (text: string): void => {
  process.stderr.write(text)
}

function normalizeProposalItem(
  raw: unknown,
  index: number,
): Record<string, unknown> {
  if (typeof raw === 'string') {
    const title = raw.trim()
    if (!title) {
      throw new ProjectInputError(
        `Proposal item #${index + 1} title cannot be empty`,
      )
    }
    return { title }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectInputError(
      `Proposal item #${index + 1} must be a JSON object with a "title" field`,
    )
  }
  const rec = raw as Record<string, unknown>
  const title = typeof rec.title === 'string' ? rec.title.trim() : ''
  if (!title) {
    throw new ProjectInputError(
      `Proposal item #${index + 1} requires a non-empty string "title"`,
    )
  }
  const out: Record<string, unknown> = { title }
  if (typeof rec.id === 'string' && rec.id.trim()) out.id = rec.id.trim()
  if (typeof rec.prompt === 'string' && rec.prompt.trim()) {
    out.prompt = rec.prompt.trim()
  }
  const repoId =
    typeof rec.repoId === 'string'
      ? rec.repoId.trim()
      : typeof rec.repo === 'string'
        ? rec.repo.trim()
        : ''
  if (repoId) out.repoId = repoId
  if (typeof rec.repoPath === 'string' && rec.repoPath.trim()) {
    out.repoPath = rec.repoPath.trim()
  }
  if (
    rec.machine === null ||
    (typeof rec.machine === 'string' && rec.machine.trim())
  ) {
    out.machine = typeof rec.machine === 'string' ? rec.machine.trim() : null
  }
  if (typeof rec.branchName === 'string' && rec.branchName.trim()) {
    out.branchName = rec.branchName.trim()
  }
  if (typeof rec.baseRef === 'string' && rec.baseRef.trim()) {
    out.baseRef = rec.baseRef.trim()
  }
  if (typeof rec.engine === 'string' && rec.engine.trim()) {
    const eng = rec.engine.trim()
    if (!(PROJECT_ENGINES as readonly string[]).includes(eng)) {
      throw new ProjectInputError(
        `Proposal item #${index + 1} has invalid engine "${eng}"`,
      )
    }
    out.engine = { engine: eng as ProjectEngineId }
  } else if (
    rec.engine &&
    typeof rec.engine === 'object' &&
    !Array.isArray(rec.engine)
  ) {
    const eRec = rec.engine as Record<string, unknown>
    const eng = typeof eRec.engine === 'string' ? eRec.engine.trim() : ''
    if (!(PROJECT_ENGINES as readonly string[]).includes(eng)) {
      throw new ProjectInputError(
        `Proposal item #${index + 1} has invalid engine "${eng}"`,
      )
    }
    out.engine = {
      engine: eng,
      ...(typeof eRec.model === 'string' && eRec.model.trim()
        ? { model: eRec.model.trim() }
        : {}),
      ...(typeof eRec.effort === 'string' && eRec.effort.trim()
        ? { effort: eRec.effort.trim() }
        : {}),
    }
  }
  return out
}

async function resolveProposePayload(
  options: RunProjectCommandOptions,
  command: Extract<ProjectCommand, { subcommand: 'propose' }>,
): Promise<{
  proposals: Record<string, unknown>[]
  summary?: string
  notifyMain?: boolean
}> {
  let rawItems: unknown[] = []
  let fileSummary: string | undefined
  let fileNotifyMain: boolean | undefined

  if (command.items.length > 0) {
    rawItems = command.items.map((spec, idx) => {
      const trimmed = spec.trim()
      if (!trimmed.startsWith('{')) return trimmed
      try {
        return JSON.parse(trimmed)
      } catch (error) {
        throw new ProjectInputError(
          `Invalid JSON in --item #${idx + 1}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    })
  } else {
    const rawJson = await readTextInput(
      options,
      undefined,
      command.file,
      'proposal JSON (--file, --item, or stdin)',
    )
    let parsed: unknown
    try {
      parsed = JSON.parse(rawJson)
    } catch (error) {
      throw new ProjectInputError(
        `Invalid proposal JSON: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (Array.isArray(parsed)) {
      rawItems = parsed
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>
      const arr = Array.isArray(obj.proposals)
        ? obj.proposals
        : Array.isArray(obj.items)
          ? obj.items
          : null
      if (!arr) {
        throw new ProjectInputError(
          'Proposal JSON object must contain a "proposals" array',
        )
      }
      rawItems = arr
      if (typeof obj.summary === 'string' && obj.summary.trim()) {
        fileSummary = obj.summary.trim()
      }
      if (obj.notifyMain !== undefined) {
        if (typeof obj.notifyMain !== 'boolean') {
          throw new ProjectInputError(
            'Proposal JSON "notifyMain" field must be a boolean',
          )
        }
        fileNotifyMain = obj.notifyMain
      }
    } else {
      throw new ProjectInputError(
        'Proposal JSON must be an array of items or an object with a "proposals" array',
      )
    }
  }

  if (rawItems.length === 0 || rawItems.length > 32) {
    throw new ProjectInputError(
      `Proposal must include between 1 and 32 items (got ${rawItems.length})`,
    )
  }
  const notifyMain = command.notifyMain ?? fileNotifyMain
  return {
    proposals: rawItems.map(normalizeProposalItem),
    summary: command.summary ?? fileSummary,
    ...(notifyMain !== undefined ? { notifyMain } : {}),
  }
}

async function dispatchProjectCommand(
  options: RunProjectCommandOptions,
  client: ProjectRpcClient,
): Promise<{ data: unknown; text: string }> {
  const { command } = options
  const projectSlug = command.project ?? client.envContext.projectSlug
  const slugField = projectSlug ? { projectSlug } : {}

  switch (command.subcommand) {
    case 'info': {
      const data = await client.call({
        method: 'info',
        ...slugField,
        includeOverview: true,
      })
      return { data, text: formatProjectInfo(data) }
    }
    case 'threads': {
      const raw = await client.call({
        method: 'threads',
        ...slugField,
        ...(command.includeProposals ? { includeProposals: true } : {}),
      })
      let data: unknown = raw
      if (command.status) {
        if (Array.isArray(raw)) {
          data = raw.filter(
            (t) =>
              t &&
              typeof t === 'object' &&
              (t as Record<string, unknown>).status === command.status,
          )
        } else if (raw && typeof raw === 'object') {
          const obj = raw as Record<string, unknown>
          const filtered = Array.isArray(obj.threads)
            ? obj.threads.filter(
                (t) =>
                  t &&
                  typeof t === 'object' &&
                  (t as Record<string, unknown>).status === command.status,
              )
            : []
          data = { ...obj, threads: filtered }
        }
      }
      return { data, text: formatThreadsOutput(data) }
    }
    case 'propose': {
      const { proposals, summary, notifyMain } = await resolveProposePayload(
        options,
        command,
      )
      const data = await client.call({
        method: 'propose',
        ...slugField,
        proposals,
        ...(summary ? { summary } : {}),
        ...(notifyMain !== undefined ? { notifyMain } : {}),
        ...(client.envContext.threadId
          ? { createdByThreadId: client.envContext.threadId }
          : {}),
      })
      return { data, text: formatProposeOutput(data) }
    }
    case 'spawn': {
      const initialPrompt =
        command.prompt !== undefined || command.promptFile !== undefined
          ? await readTextInput(
              options,
              command.prompt,
              command.promptFile,
              'prompt',
            )
          : undefined
      const engineOverride =
        command.engine || command.model || command.effort
          ? {
              ...(command.engine ? { engine: command.engine } : {}),
              ...(command.model ? { model: command.model } : {}),
              ...(command.effort ? { effort: command.effort } : {}),
            }
          : undefined
      const spawnTimeout = Math.max(
        client.envContext.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
        60_000,
      )
      const data = await client.call(
        {
          method: 'spawn',
          ...slugField,
          title: command.title,
          ...(initialPrompt !== undefined ? { initialPrompt } : {}),
          ...(command.repoId ? { repoId: command.repoId } : {}),
          ...(command.repoPath ? { repoPath: command.repoPath } : {}),
          ...(command.machine ? { machine: command.machine } : {}),
          ...(command.branchName ? { branchName: command.branchName } : {}),
          ...(command.baseRef ? { baseRef: command.baseRef } : {}),
          ...(engineOverride ? { engineOverride } : {}),
          ...(command.notifyMain !== undefined
            ? { notifyMain: command.notifyMain }
            : {}),
          ...(command.runSetupScript !== undefined
            ? { runSetupScript: command.runSetupScript }
            : {}),
        },
        { timeoutMs: spawnTimeout },
      )
      return { data, text: formatSpawnOutput(data) }
    }
    case 'read': {
      const view = (await client.call({
        method: 'read',
        ...slugField,
        threadId: command.threadId,
        ...(command.limit !== undefined ? { limit: command.limit } : {}),
        ...(command.includeScreen ? { includeScreen: true } : {}),
        ...(command.fresh ? { fresh: true } : {}),
      })) as Record<string, unknown>

      const threadRec =
        view.thread && typeof view.thread === 'object'
          ? (view.thread as Record<string, unknown>)
          : null
      const terminalRec =
        view.terminal && typeof view.terminal === 'object'
          ? (view.terminal as Record<string, unknown>)
          : null
      const terminalStatus =
        terminalRec?.status && typeof terminalRec.status === 'object'
          ? (terminalRec.status as Record<string, unknown>).state
          : undefined
      const shouldCheckApproval =
        Boolean(command.probeApproval) ||
        (client.envContext.role !== 'thread' &&
          (threadRec?.status === 'waiting_human' ||
            terminalStatus === 'blocked'))

      let approval: unknown
      if (shouldCheckApproval) {
        try {
          approval = await client.call({
            method: 'getApproval',
            ...slugField,
            threadId: command.threadId,
            ...(command.probeApproval ? { probeUnreported: true } : {}),
          })
        } catch (error) {
          const ignorableAutoProbe =
            !command.probeApproval &&
            error instanceof ProjectRpcError &&
            (error.status === 403 ||
              error.message.includes('approval adapter is unavailable'))
          if (!ignorableAutoProbe) throw error
          approval = null
        }
      }
      const data = approval !== undefined ? { ...view, approval } : view
      return { data, text: formatReadOutput(data) }
    }
    case 'steer': {
      const text = await readTextInput(
        options,
        command.text,
        undefined,
        'steer message',
      )
      const data = await client.call({
        method: 'steer',
        ...slugField,
        threadId: command.threadId,
        text,
        ...(command.force ? { force: true } : {}),
        ...(command.wakeIfSleeping !== undefined
          ? { wakeIfSleeping: command.wakeIfSleeping }
          : {}),
        ...(command.notifyMain !== undefined
          ? { notifyMain: command.notifyMain }
          : {}),
      })
      return { data, text: formatSteerOutput(data) }
    }
    case 'resolve': {
      const resolved = (await client.call({
        method: 'resolve',
        ...slugField,
        threadId: command.threadId,
      })) as Record<string, unknown>
      if (!command.summary) {
        return { data: resolved, text: formatResolveOutput(resolved) }
      }
      const title =
        typeof resolved.title === 'string' && resolved.title.trim()
          ? resolved.title.trim()
          : command.threadId
      const resolvedName = `Resolved: ${title}`.slice(0, 256)
      const resolvedDesc =
        `Resolution summary for thread ${command.threadId}`.slice(0, 1_000)
      let summaryMemory: unknown
      try {
        summaryMemory = await client.call({
          method: 'memory',
          action: 'quickAdd',
          ...slugField,
          name: resolvedName,
          description: resolvedDesc,
          type: 'project',
          text: command.summary,
          sourceThreadId: command.threadId,
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new ProjectRpcError({
          kind: 'rpc',
          status: error instanceof ProjectRpcError ? error.status : undefined,
          message: `Thread "${command.threadId}" was resolved, but saving --summary to project memory failed: ${reason}`,
        })
      }
      const combined = {
        ...resolved,
        summary: command.summary,
        summaryMemory,
      }
      return { data: combined, text: formatResolveOutput(combined) }
    }
    case 'report': {
      const rawSummary = await readTextInput(
        options,
        command.summary,
        command.stdin ? '-' : undefined,
        'report summary',
      )
      const summary = rawSummary.trim()
      if (!summary) {
        throw new ProjectInputError('Report summary cannot be empty')
      }
      if (summary.includes('\0')) {
        throw new ProjectInputError('Report summary cannot contain NUL bytes')
      }
      if (summary.length > PROJECT_REPORT_SUMMARY_MAX_CHARS) {
        throw new ProjectInputError(
          `Report summary exceeds maximum length of ${PROJECT_REPORT_SUMMARY_MAX_CHARS} characters (got ${summary.length})`,
        )
      }
      const threadId = command.threadId ?? client.envContext.threadId
      const data = await client.call({
        method: 'report',
        ...slugField,
        ...(threadId ? { threadId } : {}),
        summary,
      })
      return { data, text: formatReportOutput(data) }
    }
    case 'memory':
      return await executeMemoryCommand(options, client, command, projectSlug)
    case 'library':
      return await executeLibraryCommand(options, client, command, projectSlug)
    case 'message':
      return await executeMessageCommand(options, client, command, projectSlug)
    case 'handoff': {
      const handoffTimeout = Math.max(
        client.envContext.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
        60_000,
      )
      const data = await client.call(
        {
          method: 'handoff',
          ...slugField,
          ...(command.engine ? { engine: command.engine } : {}),
          ...(command.model ? { model: command.model } : {}),
          ...(command.effort ? { effort: command.effort } : {}),
          ...(command.reason ? { reason: command.reason } : {}),
          ...(command.title ? { title: command.title } : {}),
          ...(command.deliveryMode
            ? { deliveryMode: command.deliveryMode }
            : {}),
        },
        { timeoutMs: handoffTimeout },
      )
      return { data, text: formatHandoffOutput(data) }
    }
  }
}

export async function runProjectCommand(
  options: RunProjectCommandOptions,
): Promise<number> {
  const writeOut = options.writeOut ?? writeStdout
  const writeErr = options.writeErr ?? defaultWriteErr
  let client: ProjectRpcClient
  try {
    client =
      options.client ??
      createProjectRpcClient({
        agentDir: options.agentDir,
        env: options.hostEnv,
        homeDir: options.homeDir,
        fetchImpl: options.fetchImpl,
      })
  } catch (error) {
    await writeErr(`${formatProjectError(error)}\n`)
    return exitCodeForProjectError(error)
  }

  try {
    const result = await dispatchProjectCommand(options, client)
    if (options.command.json) {
      await writeOut(toJsonLine(result.data))
    } else {
      await writeOut(result.text)
    }
    return 0
  } catch (error) {
    if (error instanceof ProjectInputError) {
      await writeErr(`${error.message}\n`)
      return error.exitCode
    }
    await writeErr(`${formatProjectError(error, client.envContext)}\n`)
    return exitCodeForProjectError(error)
  }
}
