/**
 * Extracted transcript projection & native Todo list helpers for
 * `thread-drilldown.tsx` so `thread-drilldown.tsx` stays well under 800 lines
 * while preserving all existing exports and tests.
 */

import { CheckCircle2, Circle, CircleDashed } from 'lucide-react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrTranscriptBinding,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { projectCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import type {
  ProjectEngineId,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { cn } from '../ui/cn.ts'
import { projectStyles as styles } from './project-styles.ts'

type DrilldownTranscriptView = {
  forwardedPrompt: string | null
  transcriptState: HerdrTranscriptState<Message>
  baseMessages: readonly Message[]
}

function fallbackBindingForThread(
  engine: ProjectEngineId,
  sessionId: string,
): HerdrTranscriptBinding {
  if (engine === 'vela') {
    return { kind: 'vela-rpc', engine: 'vela', sessionId, source: 'label' }
  }
  return { kind: 'file', engine, sessionId, source: 'label' }
}

/**
 * Projects live Herdr transcript state or offline `projects.read` messages into one
 * canonical `HerdrTranscriptState<Message>` so multi-step assistant turns merge cleanly
 * in both live and sleeping/offline threads while folding the leading forwarded prompt.
 */
export function buildDrilldownTranscriptView(
  thread: Pick<ProjectThreadRef, 'id' | 'terminalAddress' | 'engine'>,
  liveState: HerdrTranscriptState<Message> | null,
  readMessages: readonly Message[],
): DrilldownTranscriptView {
  const defaultBinding = fallbackBindingForThread(thread.engine, thread.id)
  const hasLiveMessages = Boolean(liveState && liveState.messages.length > 0)

  if (hasLiveMessages && liveState) {
    const first = liveState.messages[0]
    const forwardedPrompt =
      !liveState.hasEarlier && first?.role === 'user' && first.text.trim()
        ? first.text.trim()
        : null
    const slicedMessages = forwardedPrompt
      ? liveState.messages.slice(1)
      : liveState.messages
    const existingTurns = liveState.canonicalTurns
    const canonicalTurns = forwardedPrompt
      ? existingTurns &&
        existingTurns.length > 0 &&
        existingTurns[0]?.message.role === 'user' &&
        existingTurns[0].id === first!.id
        ? existingTurns.slice(1)
        : projectCanonicalTurns(slicedMessages)
      : (existingTurns ?? projectCanonicalTurns(slicedMessages))
    const binding: HerdrTranscriptBinding =
      liveState.binding.engine && liveState.binding.kind !== 'unbound'
        ? liveState.binding
        : defaultBinding
    return {
      forwardedPrompt,
      baseMessages: liveState.messages,
      transcriptState: {
        ...liveState,
        binding,
        messages: slicedMessages,
        canonicalTurns,
      },
    }
  }

  if (readMessages.length > 0) {
    const first = readMessages[0]
    const forwardedPrompt =
      first?.role === 'user' && first.text.trim() ? first.text.trim() : null
    const slicedMessages = forwardedPrompt
      ? readMessages.slice(1)
      : [...readMessages]
    const canonicalTurns = projectCanonicalTurns(slicedMessages)
    const binding: HerdrTranscriptBinding =
      liveState?.binding &&
      liveState.binding.kind !== 'unbound' &&
      liveState.binding.engine
        ? liveState.binding
        : defaultBinding
    return {
      forwardedPrompt,
      baseMessages: readMessages,
      transcriptState: {
        terminal: thread.terminalAddress,
        binding,
        messages: slicedMessages,
        canonicalTurns,
        hasEarlier: false,
        totalLines: slicedMessages.length,
        ...(liveState?.model ? { model: liveState.model } : {}),
        ...(liveState?.effort ? { effort: liveState.effort } : {}),
      },
    }
  }

  const fallbackState: HerdrTranscriptState<Message> = liveState
    ? {
        ...liveState,
        binding:
          liveState.binding.engine && liveState.binding.kind !== 'unbound'
            ? liveState.binding
            : defaultBinding,
        canonicalTurns: liveState.canonicalTurns ?? [],
      }
    : {
        terminal: thread.terminalAddress,
        binding: defaultBinding,
        messages: [],
        canonicalTurns: [],
        hasEarlier: false,
        totalLines: 0,
      }

  return {
    forwardedPrompt: null,
    baseMessages: [],
    transcriptState: fallbackState,
  }
}

export function NativeTodoList({ todo }: { todo: ProjectThreadTodoSummary }) {
  return (
    <>
      {todo.items.map((item, idx) => {
        const isDone = item.status === 'completed'
        const isActive = item.status === 'in_progress'
        return (
          <div
            key={item.id ?? `${idx}:${item.text}`}
            className={cn(
              styles.taskItem,
              isActive && styles.taskItemActive,
              !isDone && !isActive && styles.taskItemPending,
            )}
          >
            <span className="mt-[2px] flex-none" aria-hidden="true">
              {isDone ? (
                <CheckCircle2 size={13} className="text-done" />
              ) : isActive ? (
                <Circle size={13} className="text-ink" />
              ) : (
                <CircleDashed size={13} className="text-subtle opacity-70" />
              )}
            </span>
            <span>
              {isActive && item.activeForm ? item.activeForm : item.text}
            </span>
          </div>
        )
      })}
    </>
  )
}
