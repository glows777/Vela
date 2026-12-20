import type { SelectItem } from '@earendil-works/pi-tui'
import { cliSessions } from '../../daemon/cli-sessions.ts'
import type { CliSessionInspection } from '../../driver/runtime-types.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import { CliSessionClient, createCliSession } from '../runtime-client.ts'
import { oneLine, sanitize } from './components.ts'
import { isModelUsable } from './model-availability.ts'
import type { InteractiveOptions, LogLevel } from './types.ts'

export async function pickSavedSessionInTui(params: {
  runtime: VelaRuntime
  cwd: string
  addNotice(text: string, level?: LogLevel | 'dim'): void
  select(title: string, items: SelectItem[]): Promise<string | undefined>
}): Promise<string | undefined> {
  const saved = await cliSessions(params.runtime).list(params.cwd)
  if (!saved.length) {
    params.addNotice('No saved sessions', 'dim')
    return undefined
  }
  return params.select(
    'Resume Session',
    saved.map((s) => ({
      value: s.id,
      label: oneLine(sanitize(s.name ?? s.firstMessage)).slice(0, 60),
      description: `${sanitize(s.id)} · ${s.messageCount} messages · ${s.updatedAt}`,
    })),
  )
}

export interface InteractiveSessionTarget {
  id: string
  resume: boolean
  startup?: boolean
  createIfMissing?: boolean
}

export async function resolveInitialSession(
  options: Pick<
    InteractiveOptions,
    'sessionId' | 'resume' | 'createIfMissing' | 'pick'
  >,
  pickSession: () => Promise<string | undefined>,
): Promise<Omit<InteractiveSessionTarget, 'startup'>> {
  if (options.pick) {
    const picked = await pickSession()
    if (picked) return { id: picked, resume: true, createIfMissing: false }
  }
  return {
    id: options.sessionId,
    resume: options.resume,
    createIfMissing: Boolean(options.createIfMissing),
  }
}

/** Opens or creates the target session on `VelaRuntime`, applies CLI config, and checks model readiness. */
export async function prepareInteractiveSession(
  runtime: VelaRuntime,
  options: InteractiveOptions,
  sessionId: string,
  resume: boolean,
  startup: boolean,
  createIfMissing = startup && Boolean(options.createIfMissing),
): Promise<{
  session: CliSessionClient
  inspection: CliSessionInspection
  resumed: boolean
  resumeFailure?: string
  setupNext: boolean
}> {
  const existing = await cliSessions(runtime).check(sessionId, true)
  const resumed = resume && existing
  const resumeFailure =
    resume && !existing && !createIfMissing
      ? `Session ${sessionId} not found`
      : undefined
  if (!existing) await createCliSession(runtime, sessionId, options.cwd)

  const session = new CliSessionClient(
    runtime,
    sessionId,
    undefined,
    options.modelEnv,
  )
  try {
    const setupNext = startup && Boolean(options.agentDir)
    await options.configure(session, {
      quiet: setupNext,
      startup,
      resume: resumed,
    })
    const inspection = await session.refresh({
      includeEntries: true,
      includeTurnFailures: true,
    })
    if (!isModelUsable(session, options.hasUsableModel) && !setupNext) {
      await options.configure(session, {
        quiet: false,
        startup,
        resume: resumed,
      })
    }
    return {
      session,
      inspection,
      resumed,
      resumeFailure,
      setupNext,
    }
  } catch (error) {
    session.dispose()
    throw error
  }
}
