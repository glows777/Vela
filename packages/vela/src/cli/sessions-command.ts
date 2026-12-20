import { resolve } from 'node:path'
import { cliSessions } from '../daemon/cli-sessions.ts'
import type { RuntimeSessionInspection } from '../driver/runtime-types.ts'
import type { RuntimeEvent, RuntimeMessageRecord } from '../runtime/index.ts'
import type { VelaRuntime } from '../runtime-sdk-types.ts'
import type { VelaLogger } from '../shared/logger.ts'
import { errorMessage } from './error.ts'
import { toJsonLine, writeStdout } from './json-event.ts'
import { openCliRuntime } from './runtime-client.ts'
import type { SessionsCommand } from './setup.ts'

export interface RunSessionsCommandOptions {
  command: SessionsCommand
  agentDir: string
  cwd: string
  hostEnv: Record<string, string | undefined>
  logger?: VelaLogger
  runtime?: VelaRuntime
  writeOut?: (text: string) => Promise<void> | void
  writeErr?: (text: string) => Promise<void> | void
}

const defaultWriteErr = (text: string): void => {
  process.stderr.write(text)
}

function normalizeTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const firstLine = raw.split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim()
  if (!firstLine) return undefined
  if (firstLine.length <= 120) return firstLine
  return `${firstLine.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '')}…`
}

function formatMessageLine(msg: RuntimeMessageRecord): string {
  const label = msg.role ?? msg.kind
  const text = msg.text.trim()
  if (text) return `[${label}] ${text}`
  if (msg.kind !== 'message') return `[${label}] (${msg.kind})`
  return `[${label}]`
}

async function runList(
  runtime: VelaRuntime,
  command: Extract<SessionsCommand, { action: 'list' }>,
  cliCwd: string,
  writeOut: (text: string) => Promise<void> | void,
): Promise<number> {
  const filterCwd =
    command.cwd !== undefined ? resolve(cliCwd, command.cwd) : undefined
  const summaries = (await cliSessions(runtime).list(filterCwd)).slice(
    0,
    command.limit,
  )
  const sessions = summaries.map((s) => {
    const name = s.name?.trim()
    return {
      id: s.id,
      ...(name ? { name } : {}),
      firstMessage: s.firstMessage,
      cwd: s.cwd ?? '',
      messageCount: s.messageCount,
      updatedAt: s.updatedAt,
    }
  })
  if (command.json) {
    await writeOut(toJsonLine({ sessions }))
    return 0
  }
  if (sessions.length === 0) {
    await writeOut('No sessions found\n')
    return 0
  }
  const lines = sessions.map((s) => {
    const label = s.name || s.firstMessage || '(no messages)'
    const location = s.cwd ? `  [${s.cwd}]` : ''
    return `${s.id}  ${s.updatedAt}  (${s.messageCount})  ${label}${location}`
  })
  await writeOut(`${lines.join('\n')}\n`)
  return 0
}

const RECENT_NOTICES_LIMIT = 50
const EVENT_PAGE_SIZE = 200

interface SessionUsageSummary {
  tokens: number
  contextWindow: number
  percent: number
}

interface SessionNotice {
  seq: number
  level: 'info' | 'warning' | 'error'
  message: string
  createdAt: string
}

function normalizeSessionUsage(
  usage: RuntimeSessionInspection['usage'] | undefined,
): SessionUsageSummary | undefined {
  if (!usage) return undefined
  const { tokens, contextWindow, percent } = usage
  if (
    typeof tokens !== 'number' ||
    typeof contextWindow !== 'number' ||
    typeof percent !== 'number' ||
    !Number.isFinite(tokens) ||
    !Number.isFinite(contextWindow) ||
    !Number.isFinite(percent) ||
    tokens < 0 ||
    contextWindow <= 0 ||
    percent < 0
  ) {
    return undefined
  }
  return { tokens, contextWindow, percent }
}

function isHistoryResetEvent(event: RuntimeEvent): boolean {
  return (
    event.type === 'session_reset' ||
    (event.type === 'branch_changed' && event.navigation)
  )
}

function toSessionNotice(event: RuntimeEvent): SessionNotice | undefined {
  if (event.type !== 'notify') return undefined
  const message = event.message.trim()
  if (!message) return undefined
  return {
    seq: event.seq,
    level: event.level,
    message,
    createdAt: event.timestamp,
  }
}

async function findLatestHistoryResetSeq(
  runtime: VelaRuntime,
  sessionId: string,
): Promise<number> {
  const tail = await runtime.events.list({
    sessionId,
    types: ['session_reset', 'branch_changed'],
    order: 'desc',
    limit: EVENT_PAGE_SIZE,
  })
  const latestInTail = tail.find(isHistoryResetEvent)
  if (latestInTail) return latestInTail.seq
  if (tail.length < EVENT_PAGE_SIZE) return 0

  const [latestSessionReset] = await runtime.events.list({
    sessionId,
    types: ['session_reset'],
    order: 'desc',
    limit: 1,
  })
  let resetSeq = latestSessionReset?.seq ?? 0
  let afterSeq = resetSeq
  const stopBeforeSeq = tail[tail.length - 1]!.seq
  while (afterSeq < stopBeforeSeq) {
    const page = await runtime.events.list({
      sessionId,
      types: ['branch_changed'],
      ...(afterSeq > 0 ? { afterSeq } : {}),
      order: 'asc',
      limit: EVENT_PAGE_SIZE,
    })
    if (page.length === 0) break
    for (const event of page) {
      if (event.seq >= stopBeforeSeq) return resetSeq
      if (event.type === 'branch_changed' && event.navigation) {
        resetSeq = event.seq
      }
    }
    if (page.length < EVENT_PAGE_SIZE) break
    afterSeq = page[page.length - 1]!.seq
  }
  return resetSeq
}

async function readRecentNotices(
  runtime: VelaRuntime,
  sessionId: string,
): Promise<SessionNotice[]> {
  const resetSeq = await findLatestHistoryResetSeq(runtime, sessionId)
  const tail = await runtime.events.list({
    sessionId,
    types: ['notify'],
    ...(resetSeq > 0 ? { afterSeq: resetSeq } : {}),
    order: 'desc',
    limit: RECENT_NOTICES_LIMIT,
  })
  const tailNotices: SessionNotice[] = []
  for (let i = tail.length - 1; i >= 0; i--) {
    const notice = toSessionNotice(tail[i]!)
    if (notice) tailNotices.push(notice)
  }
  if (
    tailNotices.length >= RECENT_NOTICES_LIMIT ||
    tail.length < RECENT_NOTICES_LIMIT
  ) {
    return tailNotices
  }

  const needed = RECENT_NOTICES_LIMIT - tailNotices.length
  const olderNotices: SessionNotice[] = []
  const stopBeforeSeq = tail[tail.length - 1]!.seq
  let afterSeq = resetSeq
  while (afterSeq < stopBeforeSeq) {
    const page = await runtime.events.list({
      sessionId,
      types: ['notify'],
      ...(afterSeq > 0 ? { afterSeq } : {}),
      order: 'asc',
      limit: EVENT_PAGE_SIZE,
    })
    if (page.length === 0) break
    let reachedTail = false
    for (const event of page) {
      if (event.seq >= stopBeforeSeq) {
        reachedTail = true
        break
      }
      const notice = toSessionNotice(event)
      if (notice) {
        olderNotices.push(notice)
        if (olderNotices.length > needed) olderNotices.shift()
      }
    }
    if (reachedTail || page.length < EVENT_PAGE_SIZE) break
    afterSeq = page[page.length - 1]!.seq
  }
  return [...olderNotices, ...tailNotices]
}

async function runRead(
  runtime: VelaRuntime,
  command: Extract<SessionsCommand, { action: 'read' }>,
  writeOut: (text: string) => Promise<void> | void,
  writeErr: (text: string) => Promise<void> | void,
): Promise<number> {
  const exists = await cliSessions(runtime).check(command.sessionId, true)
  if (!exists) {
    await writeErr(`Session ${command.sessionId} not found\n`)
    return 1
  }
  const record = await runtime.sessions.get(command.sessionId)
  if (!record) {
    await writeErr(`Session ${command.sessionId} not found\n`)
    return 1
  }
  const name = record.name?.trim() || undefined
  const [inspect, page, activity, notices] = await Promise.all([
    runtime.sessions.inspect(command.sessionId, { includeEntries: false }),
    runtime.sessions.messages({
      sessionId: command.sessionId,
      ...(command.before !== undefined
        ? { before: command.before }
        : { recent: true }),
      limit: command.limit,
    }),
    !name && record.leafMessageId
      ? runtime.sessions.activity({
          sessionIds: [command.sessionId],
          firstUserOnly: true,
        })
      : Promise.resolve(undefined),
    command.json && command.before === undefined
      ? readRecentNotices(runtime, command.sessionId)
      : Promise.resolve(undefined),
  ])
  const title = name ?? normalizeTitle(activity?.[0]?.preview)
  const model = inspect.modelInfo?.ref || record.model || undefined
  const thinkingLevel =
    inspect.thinkingLevel || record.thinkingLevel || undefined
  const usage = normalizeSessionUsage(inspect.usage)
  const session = {
    id: record.id,
    ...(name ? { name } : {}),
    ...(title ? { title } : {}),
    cwd: inspect.cwd || record.location?.cwd || '',
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(usage ? { usage } : {}),
    createdAt: record.createdAt,
  }
  if (command.json) {
    await writeOut(
      toJsonLine({
        session,
        messages: page.messages,
        ...(page.prevCursor ? { prevCursor: page.prevCursor } : {}),
        ...(notices && notices.length > 0 ? { notices } : {}),
      }),
    )
    return 0
  }
  const lines: string[] = [
    `Session: ${session.id}${session.title ? ` (${session.title})` : ''}`,
  ]
  if (session.cwd) lines.push(`CWD: ${session.cwd}`)
  if (session.model || session.thinkingLevel) {
    const meta = [session.model, session.thinkingLevel]
      .filter(Boolean)
      .join(' · ')
    lines.push(`Model: ${meta}`)
  }
  if (page.messages.length === 0) {
    lines.push('(no messages)')
  } else {
    for (const msg of page.messages) {
      lines.push(formatMessageLine(msg))
    }
  }
  if (page.prevCursor) {
    lines.push(`Older messages available: --before ${page.prevCursor}`)
  }
  await writeOut(`${lines.join('\n')}\n`)
  return 0
}

async function writeAlreadyGone(
  command: Extract<SessionsCommand, { action: 'delete' }>,
  writeOut: (text: string) => Promise<void> | void,
): Promise<number> {
  if (command.json) {
    await writeOut(
      toJsonLine({
        ok: true,
        deleted: false,
        alreadyGone: true,
        sessionId: command.sessionId,
      }),
    )
  } else {
    await writeOut(`Session ${command.sessionId} not found (already deleted)\n`)
  }
  return 0
}

async function runDelete(
  runtime: VelaRuntime,
  command: Extract<SessionsCommand, { action: 'delete' }>,
  writeOut: (text: string) => Promise<void> | void,
  writeErr: (text: string) => Promise<void> | void,
): Promise<number> {
  const exists = await cliSessions(runtime).check(command.sessionId, true)
  if (!exists) return writeAlreadyGone(command, writeOut)
  const record = await runtime.sessions.get(command.sessionId)
  if (!record) return writeAlreadyGone(command, writeOut)
  if (
    command.parentId !== undefined &&
    record.parentSessionId !== command.parentId
  ) {
    await writeErr(
      `Refusing to delete session ${command.sessionId}: parent mismatch\n`,
    )
    return 1
  }
  const deleted = await runtime.sessions.delete(command.sessionId)
  if (!deleted) return writeAlreadyGone(command, writeOut)
  if (command.json) {
    await writeOut(
      toJsonLine({ ok: true, deleted: true, sessionId: command.sessionId }),
    )
  } else {
    await writeOut(`Deleted session ${command.sessionId}\n`)
  }
  return 0
}

export async function runSessionsCommand(
  options: RunSessionsCommandOptions,
): Promise<number> {
  const writeOut = options.writeOut ?? writeStdout
  const writeErr = options.writeErr ?? defaultWriteErr
  const { command } = options
  if (
    command.action === 'delete' &&
    command.parentId !== undefined &&
    command.parentId === command.sessionId
  ) {
    await writeErr('Refusing to delete parent session\n')
    return 1
  }
  let ownedRuntime: VelaRuntime | undefined
  try {
    let runtime = options.runtime
    if (!runtime) {
      ownedRuntime = await openCliRuntime({
        agentDir: options.agentDir,
        hostEnv: options.hostEnv,
        logger: options.logger,
      })
      runtime = ownedRuntime
    }
    if (command.action === 'list') {
      return await runList(runtime, command, options.cwd, writeOut)
    }
    if (command.action === 'read') {
      return await runRead(runtime, command, writeOut, writeErr)
    }
    return await runDelete(runtime, command, writeOut, writeErr)
  } catch (error) {
    await writeErr(`${errorMessage(error)}\n`)
    return 1
  } finally {
    await ownedRuntime?.dispose().catch(() => {})
  }
}
