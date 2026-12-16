import { z } from 'zod'
import type { ExternalPeer, NativeEvents, NativeReport } from '../transport.ts'
import type { Frame } from './wire.ts'

const count = z.number().int().nonnegative()
const tokens = z.object({
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count,
  cacheWriteInputTokens: count.default(0),
  reasoningOutputTokens: count,
  totalTokens: count,
})
const usage = z.object({ last: tokens, total: tokens })
const item = z.looseObject({
  type: z.string(),
  id: z.string(),
  text: z.string().optional(),
  phase: z.string().nullish(),
  status: z.string().optional(),
  tool: z.string().optional(),
  summary: z.array(z.string()).optional(),
})
const COMMAND_OUTPUT_PREVIEW_MAX = 12_000
const tools = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'webSearch',
  'collabAgentToolCall',
  'imageGeneration',
  'imageView',
])

export function items(
  delta: Parameters<ExternalPeer['prompt']>[1],
  tool: Parameters<ExternalPeer['prompt']>[2],
  events?: NativeEvents,
) {
  const blocks = new Map<
    string,
    { index: number; type: string; text: string; done: boolean; name: string }
  >()
  const reasoning = new Set<string>()
  // A single Codex turn can include more than one final message across
  // steers. The block map deduplicates by item ID, including terminal replay.
  const answers: string[] = []
  let answered = 0
  const observed = new Set<string>()
  let lastTotal = -1
  let spent: NativeReport['usage']
  function observe({ method, params: p }: Frame) {
    if (method === 'thread/tokenUsage/updated') {
      // The first total after resume or fork already includes earlier turns.
      const { last, total } = usage.parse(p.tokenUsage)
      if (total.totalTokens <= lastTotal) return
      lastTotal = total.totalTokens
      const input =
        last.inputTokens - last.cachedInputTokens - last.cacheWriteInputTokens
      if (input < 0) throw Error('Inconsistent Codex cache token counts')
      spent ??= {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
      }
      spent.inputTokens += input
      spent.outputTokens += last.outputTokens
      spent.totalTokens += last.totalTokens
      spent.cachedReadTokens =
        (spent.cachedReadTokens ?? 0) + last.cachedInputTokens
      spent.cachedWriteTokens =
        (spent.cachedWriteTokens ?? 0) + last.cacheWriteInputTokens
      spent.thoughtTokens =
        (spent.thoughtTokens ?? 0) + last.reasoningOutputTokens
      return
    }
    if (method === 'item/started' || method === 'item/completed') {
      const i = item.parse(p.item)
      const done = method === 'item/completed'
      const existing = blocks.get(i.id)
      if (existing?.done || (existing && !done)) return
      const block = existing ?? {
        index: blocks.size,
        type:
          i.delivery === 'async'
            ? 'async'
            : i.phase === 'commentary'
              ? 'commentary'
              : i.type,
        text: '',
        done: false,
        name: i.tool ?? i.type,
      }
      block.done = done
      blocks.set(i.id, block)
      if (i.type === 'userMessage' && typeof i.clientId === 'string') {
        observed.add(i.clientId)
      } else if (i.type === 'reasoning') {
        if (!done) {
          if (!reasoning.size) events?.reasoning(true)
          reasoning.add(i.id)
        } else {
          if (reasoning.delete(i.id) && !reasoning.size)
            events?.reasoning(false)
          if (!block.text && i.summary?.length)
            delta('thinking_delta', i.summary.join('\n'), block.index)
        }
      } else if (i.type === 'agentMessage' && done && i.delivery !== 'async') {
        const answer = i.text ?? block.text
        if (i.phase === 'commentary') {
          if (!block.text && answer) {
            block.text = answer
            delta('text_delta', answer, block.index, true)
          }
        } else {
          if (answer.trim()) answers.push(answer)
          answered = observed.size
          if (!block.text && answer) delta('text_delta', answer, block.index)
        }
      } else if (tools.has(i.type)) {
        const generated = i.type === 'imageGeneration'
        let output = i.result ?? i.error ?? i.aggregatedOutput ?? i.contentItems
        if (
          done &&
          i.type === 'commandExecution' &&
          (output == null || output === '')
        )
          output = block.text || output
        tool?.({
          id: i.id,
          name: block.name,
          contentIndex: block.index,
          status: done ? (i.status ?? 'completed') : 'in_progress',
          input: i.arguments ?? i.command ?? i.changes ?? i.query,
          output: generated ? undefined : output,
          ...(generated &&
            done &&
            i.status !== 'failed' && {
              returnedImages: [
                {
                  ...(typeof i.result === 'string' && { data: i.result }),
                  ...(typeof i.fileId === 'string' && { fileId: i.fileId }),
                },
              ],
            }),
        })
      }
      return
    }
    if (typeof p.itemId !== 'string') return
    const b = blocks.get(p.itemId)
    if (!b || b.done) return
    if (
      method === 'item/commandExecution/outputDelta' &&
      b.type === 'commandExecution'
    ) {
      const chunk = z.string().parse(p.delta)
      if (!chunk) return
      b.text = (b.text + chunk).slice(-COMMAND_OUTPUT_PREVIEW_MAX)
      tool?.({
        id: p.itemId,
        name: b.name,
        status: 'in_progress',
        content: chunk,
        outputPreview: b.text,
      })
    } else if (
      method === 'item/mcpToolCall/progress' ||
      method === 'item/fileChange/outputDelta'
    ) {
      tool?.({
        id: p.itemId,
        name: b.name,
        status: 'in_progress',
        content: p.message ?? p.delta,
      })
    } else if (
      typeof p.delta === 'string' &&
      ((method === 'item/agentMessage/delta' &&
        (b.type === 'agentMessage' || b.type === 'commentary')) ||
        (method === 'item/reasoning/summaryTextDelta' &&
          b.type === 'reasoning'))
    ) {
      b.text += p.delta
      delta(
        b.type === 'reasoning' ? 'thinking_delta' : 'text_delta',
        p.delta,
        b.index,
        b.type === 'commentary' ? true : undefined,
      )
    }
  }
  return {
    observe,
    finish() {
      if (reasoning.size) events?.reasoning(false)
      reasoning.clear()
      return { answer: answers.join('\n\n'), usage: spent, observed, answered }
    },
  }
}
