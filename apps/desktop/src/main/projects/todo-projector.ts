/**
 * Passive native Todo/Plan projector for Vela Projects (ZERO custom Todo!).
 *
 * Purely inspects canonical `HerdrTranscriptState` messages / `MessageToolCall`s
 * emitted by native engine harnesses across all 5 engines:
 * - Claude Code: `TodoWrite`, `TaskCreate`, `TaskUpdate`
 * - OpenAI Codex: `update_plan`
 * - Antigravity / Gemini: `update_steps` / `write_todos` / `todo_write` / `update_todos`
 * - Vela / Pi: `todo` (plus any of the native formats above)
 *
 * Anti-regression redline: returns `null` whenever no native Todo/Plan tool calls
 * exist or when the native list is cleared — NEVER fabricates placeholder todos.
 */

import type { Message, MessageToolCall } from '../../shared/bridge-messages.ts'
import type { HerdrSnapshot, HerdrTranscriptState } from '../../shared/herdr.ts'
import type {
  ProjectThreadTodoItem,
  ProjectThreadTodoStatus,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type { ProjectStore } from './store.ts'
import {
  parseProjectTerminalLabels,
  requireProjectThread,
} from './thread-status.ts'

const NAMESPACE_PREFIX_RE = /^(?:[a-z0-9_-]+[:.])+/i
const TASK_HASH_ID_RE = /\bTask\s*#([A-Za-z0-9_-]+)\b/i
const TASK_KEY_ID_RE =
  /\b(?:taskId|task_id|id)\s*[:=]\s*["']?([A-Za-z0-9_-]+)["']?/i

const FULL_REPLACE_TOOL_LIST_KEYS: Readonly<Record<string, readonly string[]>> =
  {
    todowrite: ['todos', 'items'],
    todo_write: ['todos', 'items'],
    write_todos: ['todos', 'items'],
    update_todos: ['todos', 'items'],
    update_steps: ['steps'],
    update_plan: ['plan', 'todos', 'items'],
    todo: ['items', 'todos'],
  }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeToolName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) return ''
  return trimmed.replace(NAMESPACE_PREFIX_RE, '').toLowerCase()
}

function parseToolInputRecord(input: unknown): Record<string, unknown> | null {
  if (isPlainRecord(input)) return input
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      const parsed = JSON.parse(trimmed)
      return isPlainRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

function normalizeTodoStatus(
  raw: unknown,
): ProjectThreadTodoStatus | 'deleted' | null {
  if (typeof raw !== 'string') return null
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  switch (key) {
    case 'completed':
    case 'done':
    case 'complete':
    case 'finished':
      return 'completed'
    case 'in_progress':
    case 'inprogress':
    case 'active':
    case 'running':
    case 'working':
      return 'in_progress'
    case 'pending':
    case 'todo':
    case 'open':
    case 'not_started':
    case 'queued':
    case 'failed':
      return 'pending'
    case 'deleted':
    case 'cancelled':
    case 'canceled':
    case 'skipped':
      return 'deleted'
    default:
      return null
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeTaskId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value))
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().replace(/^#/, '')
  return trimmed.length > 0 ? trimmed : undefined
}

function extractItemText(rec: Record<string, unknown>): string | undefined {
  return (
    readNonEmptyString(rec.content) ??
    readNonEmptyString(rec.text) ??
    readNonEmptyString(rec.step) ??
    readNonEmptyString(rec.subject) ??
    readNonEmptyString(rec.description) ??
    readNonEmptyString(rec.title)
  )
}

function parseFullReplacementItems(
  record: Record<string, unknown>,
  candidateKeys: readonly string[],
): ProjectThreadTodoItem[] | null {
  let rawList: unknown
  for (const key of candidateKeys) {
    if (Array.isArray(record[key])) {
      rawList = record[key]
      break
    }
  }
  if (!Array.isArray(rawList)) return null

  const items: ProjectThreadTodoItem[] = []
  for (const rawItem of rawList) {
    if (!isPlainRecord(rawItem)) return null
    const text = extractItemText(rawItem)
    if (!text) return null
    const status = normalizeTodoStatus(rawItem.status ?? 'pending')
    if (status === null) return null
    if (status === 'deleted') continue
    const id = normalizeTaskId(rawItem.id)
    const activeForm = readNonEmptyString(
      rawItem.activeForm ?? rawItem.active_form,
    )
    items.push({
      ...(id !== undefined ? { id } : {}),
      text,
      status,
      ...(activeForm !== undefined ? { activeForm } : {}),
    })
  }
  return items
}

function extractCreatedTaskId(
  record: Record<string, unknown>,
  output: string | undefined,
  fallbackId: string,
): string {
  const fromInput = normalizeTaskId(
    record.id ?? record.taskId ?? record.task_id,
  )
  if (fromInput) return fromInput
  if (output) {
    const trimmed = output.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (isPlainRecord(parsed)) {
          const nestedTask = isPlainRecord(parsed.task) ? parsed.task : null
          const fromJson = normalizeTaskId(
            parsed.id ??
              parsed.taskId ??
              parsed.task_id ??
              nestedTask?.id ??
              nestedTask?.taskId,
          )
          if (fromJson) return fromJson
        }
      } catch {
        // Fall through to regex extraction.
      }
    }
    const hashMatch = TASK_HASH_ID_RE.exec(output)
    if (hashMatch?.[1]) return hashMatch[1]
    const keyMatch = TASK_KEY_ID_RE.exec(output)
    if (keyMatch?.[1]) return keyMatch[1]
  }
  return fallbackId
}

/**
 * Projects canonical transcript messages into a passive `ProjectThreadTodoSummary`,
 * returning `null` when no native Todo/Plan tool calls exist or the list is cleared.
 */
export function projectThreadTodoSummary(
  messages: readonly Pick<Message, 'tools'>[],
): ProjectThreadTodoSummary | null {
  let hasObservedNativeTodo = false
  let currentItems: ProjectThreadTodoItem[] = []
  const taskMap = new Map<string, ProjectThreadTodoItem>()
  let nextTaskSeq = 1

  const applyToolCall = (tool: MessageToolCall): void => {
    if (tool.isError === true || tool.status === 'error') return
    const normalizedName = normalizeToolName(tool.name)
    if (!normalizedName) return

    const record = parseToolInputRecord(tool.input)
    if (!record) return

    const replaceKeys = FULL_REPLACE_TOOL_LIST_KEYS[normalizedName]
    if (replaceKeys) {
      const parsed = parseFullReplacementItems(record, replaceKeys)
      if (parsed === null) return
      hasObservedNativeTodo = true
      taskMap.clear()
      currentItems = parsed
      return
    }

    if (normalizedName === 'taskcreate' || normalizedName === 'task_create') {
      const text = extractItemText(record)
      if (!text) return
      const id = extractCreatedTaskId(record, tool.output, String(nextTaskSeq))
      const numericId = Number.parseInt(id, 10)
      if (Number.isInteger(numericId) && numericId >= nextTaskSeq) {
        nextTaskSeq = numericId + 1
      } else {
        nextTaskSeq += 1
      }
      const status = normalizeTodoStatus(record.status ?? 'pending')
      if (status === null || status === 'deleted') return
      const activeForm = readNonEmptyString(
        record.activeForm ?? record.active_form,
      )
      taskMap.set(id, {
        id,
        text,
        status,
        ...(activeForm !== undefined ? { activeForm } : {}),
      })
      hasObservedNativeTodo = true
      currentItems = [...taskMap.values()]
      return
    }

    if (normalizedName === 'taskupdate' || normalizedName === 'task_update') {
      const id = normalizeTaskId(record.taskId ?? record.task_id ?? record.id)
      if (!id) return
      const nextStatus =
        record.status !== undefined
          ? normalizeTodoStatus(record.status)
          : undefined
      if (record.status !== undefined && nextStatus === null) return
      if (nextStatus === 'deleted') {
        if (taskMap.delete(id)) {
          hasObservedNativeTodo = true
          currentItems = [...taskMap.values()]
        }
        return
      }
      const existing = taskMap.get(id)
      const nextText = extractItemText(record) ?? existing?.text
      if (!nextText) return
      const activeForm =
        readNonEmptyString(record.activeForm ?? record.active_form) ??
        existing?.activeForm
      taskMap.set(id, {
        id,
        text: nextText,
        status: nextStatus ?? existing?.status ?? 'pending',
        ...(activeForm !== undefined ? { activeForm } : {}),
      })
      hasObservedNativeTodo = true
      currentItems = [...taskMap.values()]
    }
  }

  for (const message of messages) {
    if (!message.tools || message.tools.length === 0) continue
    for (const tool of message.tools) {
      applyToolCall(tool)
    }
  }

  if (!hasObservedNativeTodo || currentItems.length === 0) {
    return null
  }

  let completed = 0
  for (const item of currentItems) {
    if (item.status === 'completed') completed += 1
  }
  return {
    completed,
    total: currentItems.length,
    items: currentItems,
  }
}

/** Convenience wrapper projecting a `HerdrTranscriptState` into `ProjectThreadTodoSummary | null`. */
export function projectTranscriptTodoSummary(
  transcript:
    | Pick<HerdrTranscriptState<Message>, 'messages'>
    | null
    | undefined,
): ProjectThreadTodoSummary | null {
  if (!transcript || transcript.messages.length === 0) return null
  return projectThreadTodoSummary(transcript.messages)
}

export type ProjectTodoSource =
  | Pick<{ messages: Message[] }, 'messages'>
  | readonly Pick<Message, 'tools'>[]
  | null
  | undefined

function todoSummariesEqual(
  a: ProjectThreadTodoSummary | null | undefined,
  b: ProjectThreadTodoSummary | null | undefined,
): boolean {
  if (a === b) return true
  if (
    !a ||
    !b ||
    a.completed !== b.completed ||
    a.total !== b.total ||
    a.items.length !== b.items.length
  ) {
    return false
  }
  return a.items.every((l, i) => {
    const r = b.items[i]!
    return (
      l.id === r.id &&
      l.text === r.text &&
      l.status === r.status &&
      l.activeForm === r.activeForm
    )
  })
}

export class ProjectTodoTracker {
  private readonly todoByAddress = new Map<
    string,
    ProjectThreadTodoSummary | null
  >()

  constructor(
    private readonly deps: {
      store: ProjectStore
      getSnapshot: () => HerdrSnapshot
      getTranscript?: (
        terminal: string,
        full?: boolean,
        fresh?: boolean,
      ) => Promise<HerdrTranscriptState<Message>>
      emit: (event: {
        type: 'thread_todo_updated'
        projectSlug: string
        threadId: string
        terminalAddress: string
        todo: ProjectThreadTodoSummary | null
      }) => void
    },
  ) {}

  project(source: ProjectTodoSource): ProjectThreadTodoSummary | null {
    if (!source) return null
    return Array.isArray(source)
      ? projectThreadTodoSummary(source)
      : projectTranscriptTodoSummary(
          source as Pick<HerdrTranscriptState<Message>, 'messages'>,
        )
  }

  async getForThread(
    slug: string,
    threadId: string,
    options?: { fresh?: boolean },
  ): Promise<ProjectThreadTodoSummary | null> {
    const { thread } = await requireProjectThread(
      this.deps.store,
      slug,
      threadId,
    )
    if (!options?.fresh && this.todoByAddress.has(thread.terminalAddress)) {
      return this.todoByAddress.get(thread.terminalAddress) ?? null
    }
    if (!this.deps.getTranscript) return null
    const transcript = await this.deps.getTranscript(
      thread.terminalAddress,
      false,
      options?.fresh ?? false,
    )
    const summary = projectTranscriptTodoSummary(transcript)
    this.todoByAddress.set(thread.terminalAddress, summary)
    return summary
  }

  handleTranscriptUpdate(state: HerdrTranscriptState<Message>): void {
    const term = this.deps
      .getSnapshot()
      .terminals.find((t) => t.address === state.terminal)
    if (!term) return
    const { projectSlug, role, threadId } = parseProjectTerminalLabels(term)
    if (!projectSlug || role === 'main' || !threadId) return
    const nextTodo = projectTranscriptTodoSummary(state)
    if (
      this.todoByAddress.has(state.terminal) &&
      todoSummariesEqual(this.todoByAddress.get(state.terminal), nextTodo)
    ) {
      return
    }
    this.todoByAddress.set(state.terminal, nextTodo)
    this.deps.emit({
      type: 'thread_todo_updated',
      projectSlug,
      threadId,
      terminalAddress: state.terminal,
      todo: nextTodo,
    })
  }

  clear(): void {
    this.todoByAddress.clear()
  }
}
