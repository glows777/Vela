import type { VelaRuntime } from '@glows777/vela'
import type {
  SessionCommandResult,
  SessionInspectionSummary,
  ThinkingLevel,
} from '../shared/bridge.ts'
import { requireLocalSession } from './runtime-session-scope.ts'

/** Reads extended session inspection including TUI-parity commands, templates, extensions, and hooks. */
export async function inspectDesktopSessionSummary(
  rt: VelaRuntime,
  sessionId: string,
): Promise<SessionInspectionSummary> {
  await requireLocalSession(rt, sessionId)
  const info = await rt.sessions.inspect(sessionId, {
    previewPrompt: false,
    includeEntries: false,
  })
  return {
    sessionId: info.sessionId,
    cwd: info.cwd,
    ...(info.modelInfo
      ? {
          modelLabel: `${info.modelInfo.provider}/${info.modelInfo.id}`,
        }
      : {}),
    thinkingLevel: info.thinkingLevel,
    availableThinkingLevels: info.availableThinkingLevels,
    usage: {
      tokens: info.usage.tokens,
      contextWindow: info.usage.contextWindow,
      percent: info.usage.percent,
      costTotal: info.usage.totals.cost ?? 0,
    },
    activeTools: info.activeTools,
    skills: info.resources.skills.map((s) => ({
      name: s.name,
      description: s.description,
    })),
    promptTemplates: info.resources.promptTemplates.map((t) => ({
      name: t.name,
      description: t.description,
      ...(t.argumentHint ? { argumentHint: t.argumentHint } : {}),
    })),
    commands: info.commands.map((c) => ({
      name: c.name,
      ...(c.description ? { description: c.description } : {}),
      source: c.source,
      ...(c.extension ? { extension: c.extension } : {}),
    })),
    extensions: info.extensions.map((ext) => ({
      name: ext.name,
      tools: [...ext.tools],
      commands: [...ext.commands],
    })),
    hooks: {
      pre: [...info.hooks.pre],
      post: [...info.hooks.post],
    },
    runningJobs: info.runningJobs.map((job) => ({
      id: job.snapshot.id,
      command: job.snapshot.command,
      startedAt: new Date(job.startedAt).toISOString(),
    })),
    trusted: info.resources.trusted,
  }
}

export async function setDesktopSessionModel(
  rt: VelaRuntime,
  sessionId: string,
  modelRef: string,
): Promise<{ modelLabel: string }> {
  await requireLocalSession(rt, sessionId)
  const info = await rt.sessions.setModel(sessionId, modelRef)
  return { modelLabel: `${info.provider}/${info.id}` }
}

export async function setDesktopSessionThinkingLevel(
  rt: VelaRuntime,
  sessionId: string,
  level: ThinkingLevel,
): Promise<{ thinkingLevel: string }> {
  await requireLocalSession(rt, sessionId)
  const updated = await rt.sessions.setThinkingLevel(sessionId, level)
  return { thinkingLevel: updated }
}

export async function runDesktopSessionCommand(
  rt: VelaRuntime,
  sessionId: string,
  input: string,
): Promise<SessionCommandResult> {
  await requireLocalSession(rt, sessionId)
  const existing = await rt.events
    .list({ sessionId, order: 'desc', limit: 1 })
    .catch(() => [])
  const baselineSeq = existing[0]?.seq ?? 0
  const seenSeqs = new Set<number>()
  const notices: string[] = []
  const unsub = rt.events.subscribe((event) => {
    if (
      event.sessionId === sessionId &&
      event.seq > baselineSeq &&
      event.type === 'notify' &&
      !seenSeqs.has(event.seq)
    ) {
      seenSeqs.add(event.seq)
      notices.push(event.message)
    }
  })
  try {
    const result = await rt.sessions.runCommand(sessionId, input)
    const after = await rt.events
      .list({ sessionId, afterSeq: baselineSeq })
      .catch(() => [])
    for (const event of after) {
      if (event.type === 'notify' && !seenSeqs.has(event.seq)) {
        seenSeqs.add(event.seq)
        notices.push(event.message)
      }
    }
    return { handled: result.handled, notices }
  } finally {
    unsub()
  }
}

export async function exportDesktopSession(
  rt: VelaRuntime,
  sessionId: string,
  format: 'html' | 'jsonl',
  outputPath?: string,
): Promise<string> {
  const session = await requireLocalSession(rt, sessionId)
  const baseCwd = session.location?.cwd
  return rt.sessions.export(sessionId, format, outputPath, baseCwd)
}

export async function cloneDesktopSession(
  rt: VelaRuntime,
  sessionId: string,
): Promise<{ sessionId?: string }> {
  await requireLocalSession(rt, sessionId)
  const res = await rt.sessions.clone(sessionId)
  return res.sessionId ? { sessionId: res.sessionId } : {}
}
