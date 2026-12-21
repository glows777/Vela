import type { RefObject } from 'react'
import {
  type Message,
  type Session,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../shared/bridge.ts'
import { resolveUiSlashSubmission } from '../intelligent-ui/ui-command.ts'
import {
  cloneDesktopSession,
  compactDesktopSession,
  exportDesktopSession,
  inspectDesktopSession,
  resolveDesktopApproval,
  runDesktopSessionCommand,
  setDesktopSessionModel,
  setDesktopSessionThinkingLevel,
} from '../owner-api.ts'
import { errorMessage, refreshLocalSessions, renameSession } from '../store.ts'
import { vela } from '../vela.ts'
import { parseSlashInput } from './slash-commands.ts'

export type SlashExecutionResult = {
  handled: boolean
  notice?: string
  error?: string
  /** Optional rewritten prompt text sent to `onSend` when `handled` is false. */
  rewrittenText?: string
}

function desktopHotkeysText(): string {
  const isMac =
    typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
  const mod = isMac ? '⌘' : 'Ctrl+'
  const shiftMod = isMac ? '⇧⌘' : 'Ctrl+Shift+'
  return [
    'Enter send (or steer while running) · Shift+Enter newline',
    `${mod}K Command palette · ${mod}\\ Toggle sidebar · ${mod}N New session`,
    `${mod}I Toggle Inspector · ${shiftMod}I Toggle Threads · ${mod}, Settings`,
    'Paste images or drop files directly into the composer',
  ].join('\n')
}

function formatInspectionStatus(
  info: Awaited<ReturnType<typeof inspectDesktopSession>>,
): string {
  const parts = [
    `Model: ${info.modelLabel ?? 'Default'}`,
    `Thinking: ${info.thinkingLevel}`,
    `Folder: ${info.cwd}`,
    `Tools: ${info.activeTools.length} active`,
    `Running jobs: ${info.runningJobs.length}`,
  ]
  return parts.join('\n')
}

export async function executeDesktopSlashCommand({
  rawText,
  session,
  isLark = false,
  lastAssistantMessage,
  modelTriggerRef,
  thinkingTriggerRef,
  onNewSession,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
  onOpenInspector,
  onOpenRenameDialog,
  onOpenSession,
  onSetPendingModel,
  onSetPendingThinking,
  onSessionConfigChanged,
}: {
  rawText: string
  session?: Session
  isLark?: boolean
  lastAssistantMessage?: Message
  modelTriggerRef?: RefObject<HTMLButtonElement | null>
  thinkingTriggerRef?: RefObject<HTMLButtonElement | null>
  onNewSession?: () => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
  onOpenInspector?: () => void
  onOpenRenameDialog?: (session: Session) => void
  onOpenSession?: (sessionId: string) => void
  onSetPendingModel?: (modelRef: string) => void
  onSetPendingThinking?: (level: ThinkingLevel) => void
  onSessionConfigChanged?: () => void
}): Promise<SlashExecutionResult> {
  const parsed = parseSlashInput(rawText)
  if (!parsed) return { handled: false }
  const { name, args } = parsed

  if (name.toLowerCase() === 'ui') {
    const resolved = resolveUiSlashSubmission(rawText)
    if (resolved.kind === 'empty') {
      return { handled: true, notice: resolved.hint }
    }
    if (resolved.kind === 'expand') {
      return { handled: false, rewrittenText: resolved.expandedText }
    }
    return { handled: false }
  }

  try {
    switch (name) {
      case 'new':
        if (onNewSession) {
          onNewSession()
          return { handled: true }
        }
        return { handled: true, notice: 'Click + to start a new session.' }
      case 'resume':
        if (onOpenPalette) {
          onOpenPalette()
          return { handled: true }
        }
        return {
          handled: true,
          notice: `Press ${typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac') ? '⌘K' : 'Ctrl+K'} to browse sessions.`,
        }
      case 'hotkeys':
        return { handled: true, notice: desktopHotkeysText() }
      case 'login':
      case 'logout':
        if (onOpenModelsSettings) {
          onOpenModelsSettings()
          return { handled: true }
        }
        return {
          handled: true,
          notice: 'Open Settings › Models to configure provider credentials.',
        }
      case 'channel':
        if (onOpenLarkSettings) {
          onOpenLarkSettings()
          return { handled: true }
        }
        return { handled: true, notice: 'Open Settings › Lark.' }
      case 'name': {
        if (!session) {
          return {
            handled: true,
            notice: 'Start a session first before renaming it.',
          }
        }
        if (!args) {
          if (onOpenRenameDialog) {
            onOpenRenameDialog(session)
            return { handled: true }
          }
          return {
            handled: true,
            notice: `Session name: ${session.task || '(unnamed)'}`,
          }
        }
        await renameSession(session.sessionId, args)
        return { handled: true, notice: `Session renamed to “${args}”.` }
      }
      case 'model': {
        if (isLark || session?.channel === 'lark') {
          return {
            handled: true,
            error:
              'Model overrides are not available for Lark chats. Change the default in Project Settings or Settings › Models.',
          }
        }
        if (!args) {
          modelTriggerRef?.current?.click()
          return { handled: true }
        }
        if (!session) {
          onSetPendingModel?.(args)
          return { handled: true, notice: `Model set to ${args}.` }
        }
        const updated = await setDesktopSessionModel(session.sessionId, args)
        onSessionConfigChanged?.()
        return { handled: true, notice: `Model set to ${updated.modelLabel}.` }
      }
      case 'thinking': {
        if (isLark || session?.channel === 'lark') {
          return {
            handled: true,
            error: 'Thinking level overrides are not available for Lark chats.',
          }
        }
        if (!args) {
          thinkingTriggerRef?.current?.click()
          return { handled: true }
        }
        const normalized = args.toLowerCase()
        if (!(THINKING_LEVELS as readonly string[]).includes(normalized)) {
          return {
            handled: true,
            error: `Invalid thinking level "${args}". Choose one of: ${THINKING_LEVELS.join(', ')}.`,
          }
        }
        const level = normalized as ThinkingLevel
        if (!session) {
          onSetPendingThinking?.(level)
          return { handled: true, notice: `Thinking level set to ${level}.` }
        }
        const updated = await setDesktopSessionThinkingLevel(
          session.sessionId,
          level,
        )
        onSessionConfigChanged?.()
        return {
          handled: true,
          notice: `Thinking level set to ${updated.thinkingLevel}.`,
        }
      }
      case 'copy': {
        const text = lastAssistantMessage?.text.trim()
        if (!text) {
          return { handled: true, notice: 'No assistant reply to copy yet.' }
        }
        await vela.copyMessageCode(text)
        return {
          handled: true,
          notice: 'Copied last answer to clipboard.',
        }
      }
      case 'compact': {
        if (!session) {
          return {
            handled: true,
            notice: 'Start a session first before compacting.',
          }
        }
        const compacted = await compactDesktopSession(
          session.sessionId,
          args || undefined,
        )
        onSessionConfigChanged?.()
        return {
          handled: true,
          notice: compacted
            ? 'Context compacted.'
            : 'Nothing to compact right now.',
        }
      }
      case 'export': {
        if (!session) {
          return {
            handled: true,
            notice: 'Start a session first before exporting.',
          }
        }
        const format = args.endsWith('.jsonl') ? 'jsonl' : 'html'
        const outPath = await exportDesktopSession(
          session.sessionId,
          format,
          args || undefined,
        )
        return { handled: true, notice: `Exported to ${outPath}` }
      }
      case 'clone': {
        if (!session) {
          return {
            handled: true,
            notice: 'Start a session first before cloning.',
          }
        }
        const res = await cloneDesktopSession(session.sessionId)
        if (res.sessionId) {
          await refreshLocalSessions()
          onOpenSession?.(res.sessionId)
          return { handled: true, notice: 'Cloned branch into a new session.' }
        }
        return { handled: true, notice: 'Clone cancelled.' }
      }
      case 'approve': {
        if (!session?.pendingApproval) {
          return { handled: true, notice: 'No pending tool approvals.' }
        }
        const decisionWord = args.toLowerCase()
        if (!decisionWord) {
          return {
            handled: true,
            notice:
              'Pending approval — review the card above, or run /approve yes | no | cancel.',
          }
        }
        const decision =
          decisionWord === 'yes' || decisionWord === 'approve'
            ? 'approved'
            : decisionWord === 'no' || decisionWord === 'deny'
              ? 'denied'
              : decisionWord === 'cancel'
                ? 'cancelled'
                : undefined
        if (!decision) {
          return {
            handled: true,
            error: 'Usage: /approve yes | no | cancel',
          }
        }
        const ok = await resolveDesktopApproval({
          approvalId: session.pendingApproval.id,
          decision,
        })
        return {
          handled: true,
          notice: ok
            ? `Approval ${decision}.`
            : 'Could not resolve pending approval.',
        }
      }
      case 'status':
      case 'context':
      case 'usage':
      case 'skill':
      case 'extensions':
      case 'hooks': {
        if (!session) {
          return {
            handled: true,
            notice: 'Start a session first to inspect live details.',
          }
        }
        const info = await inspectDesktopSession(session.sessionId)
        if (name === 'status') {
          return { handled: true, notice: formatInspectionStatus(info) }
        }
        if (name === 'context') {
          onOpenInspector?.()
          return {
            handled: true,
            notice: `Context: ${info.usage.tokens.toLocaleString()} / ${info.usage.contextWindow.toLocaleString()} tokens (${info.usage.percent.toFixed(1)}%)`,
          }
        }
        if (name === 'usage') {
          return {
            handled: true,
            notice: `Usage: ${info.usage.tokens.toLocaleString()} tokens · Cost: $${info.usage.costTotal.toFixed(4)}`,
          }
        }
        if (name === 'skill') {
          const list = info.skills.length
            ? info.skills
                .map((s) => `/${`skill:${s.name}`} — ${s.description}`)
                .join('\n')
            : 'No skills loaded.'
          return { handled: true, notice: list }
        }
        if (name === 'extensions') {
          const list = info.extensions.length
            ? info.extensions
                .map(
                  (ext) =>
                    `${ext.name}${ext.commands.length ? ` (/${ext.commands.join(', /')})` : ''}`,
                )
                .join('\n')
            : 'No extensions loaded.'
          return { handled: true, notice: list }
        }
        const pre = info.hooks.pre.length ? info.hooks.pre.join(', ') : 'none'
        const post = info.hooks.post.length
          ? info.hooks.post.join(', ')
          : 'none'
        return {
          handled: true,
          notice: `Hooks — pre: ${pre}; post: ${post}`,
        }
      }
      default: {
        if (!session || session.channel === 'lark') return { handled: false }
        const res = await runDesktopSessionCommand(session.sessionId, rawText)
        if (!res.handled) return { handled: false }
        return {
          handled: true,
          notice: res.notices.join('\n') || `Ran /${name}.`,
        }
      }
    }
  } catch (cause) {
    return { handled: true, error: errorMessage(cause) }
  }
}
