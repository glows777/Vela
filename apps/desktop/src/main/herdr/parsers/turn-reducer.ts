/**
 * Shared pure Stage-2 turn reducer primitives for multi-engine Herdr transcript parsers.
 *
 * Centralizes conversation-state machinery shared across `claude`, `codex`, `agy`, and `pi`:
 * - `AssistantDraft` accumulation (`text`, `thinking`, `tools`, `blocks`, sync & body checks)
 * - Pending tool-call registration and `tool_result` settlement
 * - Active-branch / TUI rewind pruning (`parentUuid`/`parentId` tree walk, `#1275` parallel
 *   `tool_result` sibling retention, `step_index` rewind, and turn-boundary rollback)
 * - Context-usage token accounting (additive vs subset cache-token normalization)
 */

import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../../shared/herdr.ts'
import {
  asRecord,
  buildContextUsage,
  inferKnownContextWindow,
  isOneMillionModel,
  sanitizeText,
  sanitizeToolOutput,
} from './normalize.ts'

export type TextReplyBlock = Extract<ReplyBlock, { text: string }>

export type AssistantDraft = {
  message: Message
  blocks: ReplyBlock[]
  tools: MessageToolCall[]
  toolIds: Set<string>
  texts: string[]
  thinkings: string[]
}

export type UserTurnBoundary = {
  messageIndex: number
  tokensBefore: number | null
}

const CLAUDE_MODEL_RE = /(?:^|\/)claude-/i

/** Create a mutable assistant message draft backed by `blocks`, `tools`, `texts`, and `thinkings`. */
export function createAssistantDraft(
  id: string,
  sessionId: string,
  createdAt: string,
): AssistantDraft {
  return {
    message: {
      id,
      sessionId,
      role: 'assistant',
      text: '',
      createdAt,
    },
    blocks: [],
    tools: [],
    toolIds: new Set(),
    texts: [],
    thinkings: [],
  }
}

/** Append non-blank prose text to an assistant draft, returning the pushed `TextReplyBlock`. */
export function appendAssistantText(
  draft: AssistantDraft,
  text: string,
  options?: { commentary?: boolean },
): TextReplyBlock | null {
  if (!text.trim()) return null
  const block: TextReplyBlock = {
    type: 'text',
    text,
    ...(options?.commentary ? { commentary: true } : {}),
  }
  draft.texts.push(text)
  draft.blocks.push(block)
  return block
}

/** Append non-blank thinking text to an assistant draft, optionally deduplicating against the previous block. */
export function appendAssistantThinking(
  draft: AssistantDraft,
  text: string,
  options?: { dedupeLast?: boolean },
): boolean {
  if (!text.trim()) return false
  if (options?.dedupeLast && draft.thinkings.at(-1) === text) return false
  draft.thinkings.push(text)
  draft.blocks.push({ type: 'thinking', text })
  return true
}

/** Append a tool call and its corresponding `ReplyBlock` to an assistant draft. */
export function appendAssistantToolCall(
  draft: AssistantDraft,
  call: MessageToolCall,
  options?: { dedupeById?: boolean },
): boolean {
  if (options?.dedupeById && draft.toolIds.has(call.id)) return false
  draft.toolIds.add(call.id)
  draft.tools.push(call)
  draft.blocks.push({ type: 'tool', id: call.id })
  return true
}

/**
 * Appends string or block-array assistant content (`thinking` / `text` blocks)
 * onto `draft`, forwarding any remaining structured block to `onOtherBlock`.
 */
export function appendAssistantContentBlocks(
  draft: AssistantDraft,
  content: unknown,
  onOtherBlock: (block: Record<string, unknown>, idx: number) => void,
): void {
  if (typeof content === 'string') {
    appendAssistantText(draft, sanitizeText(content))
    return
  }
  if (!Array.isArray(content)) return
  for (let idx = 0; idx < content.length; idx++) {
    const block = asRecord(content[idx])
    if (!block) continue
    if (block.type === 'thinking') {
      const rawThinking =
        typeof block.thinking === 'string'
          ? block.thinking
          : typeof block.text === 'string'
            ? block.text
            : ''
      appendAssistantThinking(draft, sanitizeText(rawThinking))
    } else if (block.type === 'text' && typeof block.text === 'string') {
      appendAssistantText(draft, sanitizeText(block.text))
    } else {
      onOtherBlock(block, idx)
    }
  }
}

/** Synchronize accumulated text, thinking, tools, and blocks onto `draft.message`. */
export function syncAssistantDraft(draft: AssistantDraft): void {
  draft.message.text = draft.texts.filter((t) => t.trim()).join('\n\n')
  const thinking = draft.thinkings.filter((t) => t.trim()).join('\n\n')
  if (thinking) draft.message.thinking = thinking
  if (draft.tools.length > 0) draft.message.tools = draft.tools
  if (draft.blocks.length > 0) draft.message.blocks = draft.blocks
}

/** True when an assistant draft contains any visible text, thinking, or tool call. */
export function hasAssistantBody(draft: AssistantDraft): boolean {
  return Boolean(
    draft.message.text.trim() ||
      draft.message.thinking?.trim() ||
      draft.tools.length > 0,
  )
}

/** True when a finalized assistant `Message` contains any visible text, thinking, or tool call. */
export function hasAssistantMessageBody(message: Message): boolean {
  return Boolean(
    message.text.trim() || message.thinking?.trim() || message.tools?.length,
  )
}

/** Tracks pending tool calls by ID and settles them when matching tool results arrive. */
export class PendingToolTracker {
  private readonly pending = new Map<string, MessageToolCall>()

  register(call: MessageToolCall): void {
    this.pending.set(call.id, call)
  }

  take(id: string): MessageToolCall | undefined {
    if (!id) return undefined
    const target = this.pending.get(id)
    if (target) this.pending.delete(id)
    return target
  }

  settle(
    id: string,
    result: {
      output: string
      isError?: boolean | ((sanitizedOutput: string) => boolean)
      status?: MessageToolCall['status']
      background?: boolean
    },
  ): MessageToolCall | undefined {
    const target = this.take(id)
    if (!target) return undefined
    const output = sanitizeToolOutput(result.output)
    target.output = output
    target.isError =
      typeof result.isError === 'function'
        ? result.isError(output)
        : result.isError === true
    if (result.background) target.background = true
    target.status = result.status ?? (target.isError ? 'error' : 'done')
    return target
  }

  deleteForMessages(messages: readonly Message[], fromIndex: number): void {
    for (let idx = fromIndex; idx < messages.length; idx++) {
      for (const tool of messages[idx]!.tools ?? []) {
        this.pending.delete(tool.id)
      }
    }
  }
}

/**
 * Walk the active `parentId` / `parentUuid` chain backwards from the latest candidate leaf,
 * returning entries in original order that belong to the active branch (or pass `keepEntry`).
 */
export function walkActiveParentChain<T>(
  entries: readonly T[],
  options: {
    getId: (entry: T) => string | null
    getParentId: (entry: T) => string | null
    isLeafCandidate: (entry: T) => boolean
    hasParentLinks?: (entries: readonly T[]) => boolean
    expandActiveIds?: (entries: readonly T[], activeIds: Set<string>) => void
    keepEntry?: (entry: T, activeIds: ReadonlySet<string>) => boolean
  },
): T[] {
  const byId = new Map<string, T>()
  let leaf: T | undefined

  for (const entry of entries) {
    const id = options.getId(entry)
    if (id) byId.set(id, entry)
    if (id && options.isLeafCandidate(entry)) {
      leaf = entry
    }
  }

  if (!leaf || (options.hasParentLinks && !options.hasParentLinks(entries))) {
    return [...entries]
  }

  const activeIds = new Set<string>()
  let cursor: T | undefined = leaf
  while (cursor) {
    const id = options.getId(cursor)
    if (!id || activeIds.has(id)) break
    activeIds.add(id)
    const parentId = options.getParentId(cursor)
    cursor = parentId ? byId.get(parentId) : undefined
  }

  options.expandActiveIds?.(entries, activeIds)

  return entries.filter((entry) => {
    const id = options.getId(entry)
    if (id && activeIds.has(id)) return true
    return options.keepEntry ? options.keepEntry(entry, activeIds) : false
  })
}

/**
 * Retain sibling pure-`tool_result` receipts for parallel `tool_use` calls on the active branch
 * (fixes `#1275` where earlier parallel `tool_result` rows branch off their `tool_use` UUID
 * while the main `parentUuid` chain continues from the final parallel `tool_result`).
 */
export function retainParallelToolResultSiblings<T>(
  entries: readonly T[],
  activeIds: Set<string>,
  options: {
    getId: (entry: T) => string | null
    getParentId: (entry: T) => string | null
    isAssistant: (entry: T) => boolean
    isUser: (entry: T) => boolean
    getToolUseIds: (entry: T) => string[]
    getToolResultIds: (entry: T) => string[]
    getPureToolResultIds: (entry: T) => string[]
  },
): void {
  const activeToolUseIds = new Set<string>()
  const activeMatchedToolResultIds = new Set<string>()

  for (const entry of entries) {
    const id = options.getId(entry)
    if (!id || !activeIds.has(id)) continue
    if (options.isAssistant(entry)) {
      for (const toolId of options.getToolUseIds(entry)) {
        activeToolUseIds.add(toolId)
      }
    } else if (options.isUser(entry)) {
      for (const toolId of options.getToolResultIds(entry)) {
        activeMatchedToolResultIds.add(toolId)
      }
    }
  }

  if (activeToolUseIds.size === 0) return

  let added = true
  while (added) {
    added = false
    for (const entry of entries) {
      const id = options.getId(entry)
      const parentId = options.getParentId(entry)
      if (
        !options.isUser(entry) ||
        !id ||
        activeIds.has(id) ||
        !parentId ||
        !activeIds.has(parentId)
      ) {
        continue
      }
      const resultIds = options.getPureToolResultIds(entry)
      if (
        resultIds.length > 0 &&
        resultIds.every(
          (toolId) =>
            activeToolUseIds.has(toolId) &&
            !activeMatchedToolResultIds.has(toolId),
        )
      ) {
        activeIds.add(id)
        for (const toolId of resultIds) activeMatchedToolResultIds.add(toolId)
        added = true
      }
    }
  }
}

/**
 * Discard retained steps at or after `nextIndex` when an append-only transcript rewinds
 * by reusing an earlier monotonic step index (e.g. `agy` `step_index`).
 */
export function pruneRewoundStepsByIndex<T>(
  steps: T[],
  nextIndex: number | null,
  getIndex: (step: T) => number | null,
): void {
  if (nextIndex === null) return
  let cut = steps.length
  for (let idx = steps.length - 1; idx >= 0; idx--) {
    const prevIndex = getIndex(steps[idx]!)
    if (prevIndex === null) continue
    if (prevIndex < nextIndex) break
    cut = idx
  }
  if (cut < steps.length) {
    steps.length = cut
  }
}

/**
 * Roll back the last `numTurns` user turns from `messages` and `userTurns`,
 * clearing any pending tool calls owned by rolled-back messages and returning
 * the restored token count prior to the cut.
 */
export function rollbackTurnHistory(input: {
  messages: Message[]
  userTurns: UserTurnBoundary[]
  numTurns: number
  pendingTools: PendingToolTracker
}): number | null {
  const { messages, userTurns, numTurns, pendingTools } = input
  let cut = 0
  let restoredTokens: number | null = null
  if (numTurns <= userTurns.length) {
    const cutIdx = userTurns.length - numTurns
    const boundary = userTurns[cutIdx]!
    cut = boundary.messageIndex
    restoredTokens = boundary.tokensBefore
    userTurns.length = cutIdx
  } else {
    userTurns.length = 0
  }
  pendingTools.deleteForMessages(messages, cut)
  messages.length = cut
  return cut === 0 ? null : restoredTokens
}

/**
 * Compute context usage for engines whose cache read/write token counters are additive
 * with `input` tokens (Anthropic/Claude, Pi, AGY), rather than subsets of `input`.
 */
export function computeAdditiveContextUsage(input: {
  input: number
  cacheRead?: number
  cacheWrite?: number
  fallbackTotal?: number
  explicitMax?: number | null
  model?: string
  fallbackMax?: number | null
  forceOneMillion?: boolean
  promoteToOneMillionOver200k?: boolean
  promoteClaudeToOneMillion?: boolean
}): HerdrContextUsage | undefined {
  const inputSum =
    input.input + (input.cacheRead ?? 0) + (input.cacheWrite ?? 0)
  const used = inputSum > 0 ? inputSum : (input.fallbackTotal ?? 0)
  if (used <= 0) return undefined

  const explicitMax = input.explicitMax ?? null
  let maxTokens =
    explicitMax ??
    (input.fallbackMax !== undefined
      ? input.fallbackMax
      : inferKnownContextWindow(input.model))

  if (explicitMax === null) {
    if (
      input.forceOneMillion ||
      isOneMillionModel(input.model) ||
      (input.promoteToOneMillionOver200k && used > 200_000)
    ) {
      maxTokens = 1_000_000
    } else if (
      input.promoteClaudeToOneMillion &&
      maxTokens === 200_000 &&
      used > 200_000 &&
      input.model &&
      CLAUDE_MODEL_RE.test(input.model.trim())
    ) {
      maxTokens = 1_000_000
    }
  }

  return buildContextUsage(used, maxTokens)
}

/**
 * Resolve used tokens for engines whose cached token counters are a subset of `input_tokens`
 * (OpenAI/Codex), preferring `total_tokens` when present and falling back to `input + output`.
 */
export function resolveSubsetUsedTokens(input: {
  totalTokens: number | null
  inputTokens: number | null
  outputTokens: number | null
}): number | null {
  const used =
    input.totalTokens ??
    (input.inputTokens !== null
      ? input.inputTokens + (input.outputTokens ?? 0)
      : null)
  return used !== null && used > 0 ? used : null
}
