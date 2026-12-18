import { cn } from './cn.ts'
import { ThinkingMark, type ThinkingMarkTone } from './thinking-mark.tsx'

export type StatusMarkState =
  | 'thinking'
  | 'working'
  | 'blocked'
  | 'thought'
  | 'done'
  | 'loading'

export type StatusMarkTone = 'live' | 'teal' | 'accent' | 'subtle' | 'muted'

const DEFAULT_TONE: Readonly<Record<StatusMarkState, StatusMarkTone>> = {
  thinking: 'live',
  working: 'teal',
  blocked: 'accent',
  thought: 'subtle',
  done: 'teal',
  loading: 'subtle',
}

const TONE_CLASS: Readonly<Record<StatusMarkTone, string>> = {
  live: 'text-live-dot',
  teal: 'text-teal',
  accent: 'text-accent',
  subtle: 'text-subtle',
  muted: 'text-muted',
}

const THINKING_MSG_RE =
  /^(?:thinking|reasoning|planning|waiting|deliberating|pondering)\b/i

const WORKING_KIND_RE =
  /^(?:tool|command|exec|run|bash|shell|build|test|edit|write|read|search|task)\b/i

/**
 * Classifies a live Herdr `working` status into `'thinking'` (pure reasoning/waiting)
 * vs `'working'` (active tool/command execution, numeric progress, or tracked tasks)
 * and derives the matching status label.
 */
export function resolveHerdrLiveStatus(
  status: { msg?: string; kind?: string | null; progress?: number | null },
  recordCount: number,
  strippedTitle: string,
): { state: 'thinking' | 'working'; label: string } {
  const rawMsg = status.msg?.trim() ?? ''
  const kind = status.kind?.trim() ?? ''
  const explicitThinking = Boolean(rawMsg) && THINKING_MSG_RE.test(rawMsg)
  const hasConcreteWork =
    status.progress != null ||
    (Boolean(kind) && WORKING_KIND_RE.test(kind)) ||
    (Boolean(rawMsg) && !explicitThinking) ||
    (recordCount > 0 && !explicitThinking)

  if (hasConcreteWork) {
    return {
      state: 'working',
      label:
        rawMsg || (strippedTitle ? `Working · ${strippedTitle}` : 'Working…'),
    }
  }
  return {
    state: 'thinking',
    label:
      rawMsg || (strippedTitle ? `Thinking · ${strippedTitle}` : 'Thinking…'),
  }
}

function toThinkingTone(tone: StatusMarkTone): ThinkingMarkTone {
  if (tone === 'teal' || tone === 'subtle') return tone
  if (tone === 'muted') return 'subtle'
  return 'live'
}

/**
 * Pack A (Print & Signal) 6-state semantic icon and motion taxonomy:
 * - `thinking`: 3x3 halftone ink-matrix diagonal wave (exclusively for live reasoning)
 * - `working`: rotating hairline arc (`--vela-teal`, 0.9s linear, GPU transform)
 * - `blocked`: double-ring pulsing dot (`--vela-accent`) for needs-input / approval
 * - `thought`: static 4-point hairline spark (`text-subtle`, zero animation)
 * - `done`: static fine checkmark (`--vela-teal`, zero animation)
 * - `loading`: neutral muted hairline spinner (`text-subtle`) for UI data fetches
 */
export function StatusMark({
  state,
  size = 14,
  tone,
  className,
}: {
  state: StatusMarkState
  size?: number
  tone?: StatusMarkTone
  className?: string
}) {
  const resolvedTone = tone ?? DEFAULT_TONE[state]

  if (state === 'thinking') {
    return (
      <span
        className={cn('vela-status-mark', className)}
        data-status-mark="thinking"
        aria-hidden="true"
      >
        <ThinkingMark active size={size} tone={toThinkingTone(resolvedTone)} />
      </span>
    )
  }

  if (state === 'working') {
    return (
      <span
        className={cn(
          'vela-status-mark vela-status-mark-working',
          TONE_CLASS[resolvedTone],
          className,
        )}
        data-status-mark="working"
        aria-hidden="true"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <circle
            cx="8"
            cy="8"
            r="5.5"
            stroke="currentColor"
            strokeWidth="1.5"
            opacity="0.2"
          />
          <circle
            cx="8"
            cy="8"
            r="5.5"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeDasharray="11 24"
            transform="rotate(-90 8 8)"
          />
        </svg>
      </span>
    )
  }

  if (state === 'blocked') {
    return (
      <span
        className={cn(
          'vela-status-mark vela-status-mark-blocked',
          TONE_CLASS[resolvedTone],
          className,
        )}
        data-status-mark="blocked"
        aria-hidden="true"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <circle
            className="vela-status-mark-blocked-ring"
            cx="8"
            cy="8"
            r="5.5"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <circle cx="8" cy="8" r="2.85" fill="currentColor" />
        </svg>
      </span>
    )
  }

  if (state === 'thought') {
    return (
      <span
        className={cn(
          'vela-status-mark vela-status-mark-thought',
          TONE_CLASS[resolvedTone],
          className,
        )}
        data-status-mark="thought"
        aria-hidden="true"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 2.25Q8.35 7.65 13.75 8Q8.35 8.35 8 13.75Q7.65 8.35 2.25 8Q7.65 7.65 8 2.25Z"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    )
  }

  if (state === 'done') {
    return (
      <span
        className={cn(
          'vela-status-mark vela-status-mark-done',
          TONE_CLASS[resolvedTone],
          className,
        )}
        data-status-mark="done"
        aria-hidden="true"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3.25 8.5L6.5 11.75L12.75 4.75"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    )
  }

  return (
    <span
      className={cn(
        'vela-status-mark vela-status-mark-loading',
        TONE_CLASS[resolvedTone],
        className,
      )}
      data-status-mark="loading"
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="8"
          cy="8"
          r="5.5"
          stroke="currentColor"
          strokeWidth="1.35"
          opacity="0.16"
        />
        <circle
          cx="8"
          cy="8"
          r="5.5"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeDasharray="8.5 26"
          transform="rotate(-90 8 8)"
        />
      </svg>
    </span>
  )
}
