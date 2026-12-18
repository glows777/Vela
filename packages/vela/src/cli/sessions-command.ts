import { resolve } from 'node:path'
import { cliSessions } from '../daemon/cli-sessions.ts'
import type { RuntimeMessageRecord } from '../runtime/index.ts'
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
  const [inspect, page] = await Promise.all([
    runtime.sessions
      .inspect(command.sessionId, { includeEntries: false })
      .catch(() => undefined),
    runtime.sessions.messages({
      sessionId: command.sessionId,
      ...(command.before !== undefined
        ? { before: command.before }
        : { recent: true }),
      limit: command.limit,
    }),
  ])
  const name = record.name?.trim() || undefined
  let title = name
  if (!title && record.leafMessageId) {
    const activity = await runtime.sessions
      .activity({ sessionIds: [command.sessionId], firstUserOnly: true })
      .catch(() => [])
    title = normalizeTitle(activity[0]?.preview)
  }
  const model = inspect?.modelInfo?.ref || record.model || undefined
  const thinkingLevel =
    inspect?.thinkingLevel || record.thinkingLevel || undefined
  const session = {
    id: record.id,
    ...(name ? { name } : {}),
    ...(title ? { title } : {}),
    cwd: inspect?.cwd || record.location?.cwd || '',
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    createdAt: record.createdAt,
  }
  if (command.json) {
    await writeOut(
      toJsonLine({
        session,
        messages: page.messages,
        ...(page.prevCursor ? { prevCursor: page.prevCursor } : {}),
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

async function runDelete(
  runtime: VelaRuntime,
  command: Extract<SessionsCommand, { action: 'delete' }>,
  writeOut: (text: string) => Promise<void> | void,
  writeErr: (text: string) => Promise<void> | void,
): Promise<number> {
  const record = await runtime.sessions.get(command.sessionId)
  if (!record) {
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
      await writeOut(
        `Session ${command.sessionId} not found (already deleted)\n`,
      )
    }
    return 0
  }
  await cliSessions(runtime).check(command.sessionId)
  if (
    command.parentId !== undefined &&
    record.parentSessionId !== command.parentId
  ) {
    await writeErr(
      `Refusing to delete session ${command.sessionId}: parent mismatch\n`,
    )
    return 1
  }
  const deleted = await runtime.sessions.delete(command.sessionId, {
    force: true,
  })
  if (command.json) {
    await writeOut(
      toJsonLine(
        deleted
          ? { ok: true, deleted: true, sessionId: command.sessionId }
          : {
              ok: true,
              deleted: false,
              alreadyGone: true,
              sessionId: command.sessionId,
            },
      ),
    )
  } else {
    await writeOut(
      deleted
        ? `Deleted session ${command.sessionId}\n`
        : `Session ${command.sessionId} not found (already deleted)\n`,
    )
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
