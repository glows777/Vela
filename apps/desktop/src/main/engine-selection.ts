import type {
  ProjectRecord,
  SessionRecord,
  ThinkingLevel,
  VelaRuntime,
} from '@glows777/vela'
import {
  type EngineChoice,
  type EngineId,
  engineLabel,
  isEngine,
} from '../shared/engine.ts'
import { loadPreferences } from './preferences.ts'
import {
  getLarkProjectIds,
  isBlankSession,
  resolveSessionOwnership,
} from './runtime-session-scope.ts'

export async function resolveGlobalDefaultDriver(
  rt: VelaRuntime,
  userDataDir: string,
): Promise<EngineId | undefined> {
  const preferred = loadPreferences(userDataDir).defaultDriver
  if (!preferred || preferred === 'vela') return undefined
  const drivers = await rt.drivers.list().catch(() => [])
  return drivers.some((entry) => entry.id === preferred && entry.available)
    ? preferred
    : undefined
}

export async function validateDefaultDriver(
  rt: VelaRuntime,
  driver: unknown,
): Promise<EngineId> {
  if (!isEngine(driver)) throw new Error('Choose a supported engine')
  if (driver === 'vela') return 'vela'
  const drivers = await rt.drivers.list()
  if (!drivers.some((entry) => entry.id === driver && entry.available)) {
    throw new Error(
      `${engineLabel(driver)} is unavailable on this computer. Check its installation or choose another engine.`,
    )
  }
  return driver
}

export function projectEngines(project: ProjectRecord) {
  const read = (key: string) => {
    const raw = project.config?.[key]
    return typeof raw === 'string' ? raw.trim() || undefined : undefined
  }
  const driver = read('threadDriver')
  const legacy = !driver || driver === project.defaultDriver
  return {
    defaultDriver: project.defaultDriver,
    workerEngine: {
      driver,
      model: read('threadModel') ?? (legacy ? read('topicModel') : undefined),
      thinkingLevel:
        read('threadThinkingLevel') ??
        (legacy ? read('topicThinkingLevel') : undefined),
    },
  }
}

export function workerConfig(project: ProjectRecord, choice: EngineChoice) {
  const config = { ...project.config }
  for (const key of [
    'threadDriver',
    'threadModel',
    'threadThinkingLevel',
    'topicModel',
    'topicThinkingLevel',
  ])
    delete config[key]
  if (choice.driver) config.threadDriver = choice.driver
  if (choice.model) config.threadModel = choice.model
  if (choice.thinkingLevel) config.threadThinkingLevel = choice.thinkingLevel
  return config
}

import { visibleUserMessageText } from './runtime-history.ts'

async function transcriptSummary(rt: VelaRuntime, source: SessionRecord) {
  const header = `Handoff from session ${source.id} (${source.driver}).`
  const budget = 6000 - header.length - 2
  let recent = ''
  const page = await rt.sessions.messages({
    sessionId: source.id,
    recent: true,
    limit: 32,
  })
  for (const row of page.messages) {
    if (
      row.display === false ||
      (row.role !== 'assistant' && row.role !== 'user') ||
      !row.text.trim()
    )
      continue
    const text = (
      row.role === 'user'
        ? visibleUserMessageText(row.text, row.details)
        : row.text
    ).trim()
    const excerpt = text.length > 1200 ? `…${text.slice(-1199)}` : text
    recent = `${recent}\n${row.role}: ${excerpt}`.slice(-budget)
  }
  return `${header}\n\n${recent.trim() || 'No visible transcript text was recorded.'}`
}

export async function applySessionEngine(
  rt: VelaRuntime,
  id: string,
  choice: EngineChoice,
  handoff: boolean,
) {
  const [source, bindings] = await Promise.all([
    rt.sessions.get(id),
    rt.bindings.list({ channel: 'lark' }),
  ])
  if (!source || source.archived) throw Error('Session is unavailable')
  const project = source.projectId
    ? await rt.projects.get(source.projectId)
    : undefined
  if (project?.archived) throw Error('Project is archived')
  const ownership = resolveSessionOwnership(
    source,
    bindings,
    getLarkProjectIds(bindings),
    project ? new Map([[project.id, project]]) : undefined,
  )
  if (!ownership) throw Error('Session is unavailable')
  const driver = choice.driver
  if (!isEngine(driver)) throw Error('Choose a supported engine')
  const blank = isBlankSession(source)
  if (blank && !handoff)
    return {
      record: await rt.sessions.setDriver(id, driver, {
        model: choice.model ?? null,
        thinkingLevel: choice.thinkingLevel ?? null,
      }),
      ownership,
    }
  if (driver === source.driver) {
    if (
      !choice.model &&
      source.model &&
      (!choice.thinkingLevel || choice.thinkingLevel === source.thinkingLevel)
    )
      throw Error('Choose a specific model to change an active session')
    let currentThinking = source.thinkingLevel
    if (choice.model && choice.model !== source.model) {
      await rt.sessions.setModel(id, choice.model)
      if (driver === 'codex')
        currentThinking = (await rt.sessions.get(id))?.thinkingLevel ?? null
    }
    if (choice.thinkingLevel && choice.thinkingLevel !== currentThinking)
      await rt.sessions.setThinkingLevel(
        id,
        choice.thinkingLevel as ThinkingLevel,
      )
    const updated = await rt.sessions.get(id)
    if (!updated) throw Error('Session no longer exists')
    return { record: updated, ownership }
  }
  const { model, thinkingLevel } = choice
  if (!handoff)
    return {
      record: await rt.sessions.setDriver(id, driver, { model, thinkingLevel }),
      ownership,
    }
  if (blank) throw Error('This session is blank. Change its engine in place.')
  const text = await transcriptSummary(rt, source)
  if (ownership.channel === 'lark') {
    if (
      project?.defaultLocation?.environment &&
      project.defaultLocation.environment !== 'local' &&
      driver !== 'vela'
    )
      throw Error('External engines require a local workspace')
    const sent = await rt.channels.submit('lark', {
      chatId: ownership.chatId!,
      newTopic: {
        title: `Continue ${source.name || 'conversation'}`.slice(0, 60),
        engine: choice,
      },
      author: { id: 'vela-app', name: 'Vela app' },
      text,
    })
    if (sent.outcome !== 'posted' || !sent.sessionId || !sent.topic)
      throw Error(sent.error ?? 'Lark could not confirm the new topic')
    const record = await rt.sessions.get(sent.sessionId)
    if (!record) throw Error('New topic session is unavailable')
    return { record, ownership: { ...ownership, topic: sent.topic } }
  }
  const tree =
    source.worktreeId && !source.projectId
      ? await rt.worktrees.get(source.worktreeId)
      : undefined
  const target = await rt.sessions.create({
    kind: 'work',
    projectId: source.projectId,
    ...(source.projectId
      ? {
          parentSessionId: source.parentSessionId ?? project?.hubSessionId,
        }
      : {
          location: tree
            ? {
                environment: tree.environment,
                cwd: tree.workspaceCwd ?? tree.repoRoot,
              }
            : source.location,
        }),
    name: `Continue ${source.name || 'conversation'}`.slice(0, 80),
    driver,
    model,
    thinkingLevel,
  })
  try {
    await rt.prompt(target.id, {
      text,
      source: 'user',
      dedupeKey: `engine-handoff:${target.id}`,
      ...(tree ? { worktree: true } : {}),
    })
  } catch (error) {
    throw Error(
      `Handoff session ${target.id} was created, but its first prompt could not be confirmed: ${String(error)}`,
    )
  }
  return { record: (await rt.sessions.get(target.id)) ?? target, ownership }
}
