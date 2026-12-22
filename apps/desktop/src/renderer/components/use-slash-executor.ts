import type { RefObject } from 'react'
import {
  type Message,
  type Session,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../shared/bridge.ts'
import {
  createFormatters,
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import { getLocaleState } from '../i18n.tsx'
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
import { levelName } from './thinking-slider.tsx'

export type SlashExecutionResult = {
  handled: boolean
  notice?: string
  error?: string
  /** Optional rewritten prompt text sent to `onSend` when `handled` is false. */
  rewrittenText?: string
}

function desktopHotkeysText(locale: SupportedLocale): string {
  const t = createTranslator(locale)
  const isMac =
    typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
  const mod = isMac ? '⌘' : 'Ctrl+'
  const shiftMod = isMac ? '⇧⌘' : 'Ctrl+Shift+'
  return [
    t('chat.slash.exec.hotkeysLine1'),
    t('chat.slash.exec.hotkeysLine2', { mod }),
    t('chat.slash.exec.hotkeysLine3', { mod, shiftMod }),
    t('chat.slash.exec.hotkeysLine4'),
  ].join('\n')
}

function formatInspectionStatus(
  info: Awaited<ReturnType<typeof inspectDesktopSession>>,
  locale: SupportedLocale,
): string {
  const t = createTranslator(locale)
  const fmt = createFormatters(locale)
  const parts = [
    t('chat.slash.exec.statusModel', {
      model: info.modelLabel ?? t('common.status.default'),
    }),
    t('chat.slash.exec.statusThinking', {
      level: levelName(info.thinkingLevel, locale),
    }),
    t('chat.slash.exec.statusFolder', { cwd: info.cwd }),
    t('chat.slash.exec.statusTools', {
      count: fmt.number(info.activeTools.length),
    }),
    t('chat.slash.exec.statusRunningJobs', {
      count: fmt.number(info.runningJobs.length),
    }),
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
  locale = getLocaleState().locale,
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
  locale?: SupportedLocale
}): Promise<SlashExecutionResult> {
  const parsed = parseSlashInput(rawText)
  if (!parsed) return { handled: false }
  const { name, args } = parsed
  const t = createTranslator(locale)
  const fmt = createFormatters(locale)

  if (name.toLowerCase() === 'ui') {
    const resolved = resolveUiSlashSubmission(rawText)
    if (resolved.kind === 'empty') {
      return { handled: true, notice: t('chat.slash.uiEmptyHint') }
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
        return { handled: true, notice: t('chat.slash.exec.newNotice') }
      case 'resume':
        if (onOpenPalette) {
          onOpenPalette()
          return { handled: true }
        }
        return {
          handled: true,
          notice: t('chat.slash.exec.resumeNotice', {
            shortcut:
              typeof navigator !== 'undefined' &&
              navigator.platform.startsWith('Mac')
                ? '⌘K'
                : 'Ctrl+K',
          }),
        }
      case 'hotkeys':
        return { handled: true, notice: desktopHotkeysText(locale) }
      case 'login':
      case 'logout':
        if (onOpenModelsSettings) {
          onOpenModelsSettings()
          return { handled: true }
        }
        return {
          handled: true,
          notice: t('chat.slash.exec.loginNotice'),
        }
      case 'channel':
        if (onOpenLarkSettings) {
          onOpenLarkSettings()
          return { handled: true }
        }
        return { handled: true, notice: t('chat.slash.exec.channelNotice') }
      case 'name': {
        if (!session) {
          return {
            handled: true,
            notice: t('chat.slash.exec.nameNeedSession'),
          }
        }
        if (!args) {
          if (onOpenRenameDialog) {
            onOpenRenameDialog(session)
            return { handled: true }
          }
          return {
            handled: true,
            notice: t('chat.slash.exec.nameCurrent', {
              name: session.task || t('chat.slash.exec.nameUnnamed'),
            }),
          }
        }
        await renameSession(session.sessionId, args)
        return {
          handled: true,
          notice: t('chat.slash.exec.nameRenamed', { name: args }),
        }
      }
      case 'model': {
        if (isLark || session?.channel === 'lark') {
          return {
            handled: true,
            error: t('chat.slash.exec.modelLarkError'),
          }
        }
        if (!args) {
          modelTriggerRef?.current?.click()
          return { handled: true }
        }
        if (!session) {
          onSetPendingModel?.(args)
          return {
            handled: true,
            notice: t('chat.slash.exec.modelSet', { model: args }),
          }
        }
        const updated = await setDesktopSessionModel(session.sessionId, args)
        onSessionConfigChanged?.()
        return {
          handled: true,
          notice: t('chat.slash.exec.modelSet', { model: updated.modelLabel }),
        }
      }
      case 'thinking': {
        if (isLark || session?.channel === 'lark') {
          return {
            handled: true,
            error: t('chat.slash.exec.thinkingLarkError'),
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
            error: t('chat.slash.exec.thinkingInvalid', {
              level: args,
              levels: THINKING_LEVELS.join(', '),
            }),
          }
        }
        const level = normalized as ThinkingLevel
        if (!session) {
          onSetPendingThinking?.(level)
          return {
            handled: true,
            notice: t('chat.slash.exec.thinkingSet', {
              level: levelName(level, locale),
            }),
          }
        }
        const updated = await setDesktopSessionThinkingLevel(
          session.sessionId,
          level,
        )
        onSessionConfigChanged?.()
        return {
          handled: true,
          notice: t('chat.slash.exec.thinkingSet', {
            level: levelName(updated.thinkingLevel, locale),
          }),
        }
      }
      case 'copy': {
        const text = lastAssistantMessage?.text.trim()
        if (!text) {
          return { handled: true, notice: t('chat.slash.exec.copyEmpty') }
        }
        await vela.copyMessageCode(text)
        return {
          handled: true,
          notice: t('chat.slash.exec.copyDone'),
        }
      }
      case 'compact': {
        if (!session) {
          return {
            handled: true,
            notice: t('chat.slash.exec.compactNeedSession'),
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
            ? t('chat.slash.exec.compactDone')
            : t('chat.slash.exec.compactNothing'),
        }
      }
      case 'export': {
        if (!session) {
          return {
            handled: true,
            notice: t('chat.slash.exec.exportNeedSession'),
          }
        }
        const format = args.endsWith('.jsonl') ? 'jsonl' : 'html'
        const outPath = await exportDesktopSession(
          session.sessionId,
          format,
          args || undefined,
        )
        return {
          handled: true,
          notice: t('chat.slash.exec.exportDone', { path: outPath }),
        }
      }
      case 'clone': {
        if (!session) {
          return {
            handled: true,
            notice: t('chat.slash.exec.cloneNeedSession'),
          }
        }
        const res = await cloneDesktopSession(session.sessionId)
        if (res.sessionId) {
          await refreshLocalSessions()
          onOpenSession?.(res.sessionId)
          return { handled: true, notice: t('chat.slash.exec.cloneSuccess') }
        }
        return { handled: true, notice: t('chat.slash.exec.cloneCancelled') }
      }
      case 'approve': {
        if (!session?.pendingApproval) {
          return { handled: true, notice: t('chat.slash.exec.approveNone') }
        }
        const decisionWord = args.toLowerCase()
        if (!decisionWord) {
          return {
            handled: true,
            notice: t('chat.slash.exec.approvePrompt'),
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
            error: t('chat.slash.exec.approveUsage'),
          }
        }
        const ok = await resolveDesktopApproval({
          approvalId: session.pendingApproval.id,
          decision,
        })
        const decisionKey =
          decision === 'approved'
            ? 'chat.slash.exec.approveDecision.approved'
            : decision === 'denied'
              ? 'chat.slash.exec.approveDecision.denied'
              : 'chat.slash.exec.approveDecision.cancelled'
        return {
          handled: true,
          notice: ok ? t(decisionKey) : t('chat.slash.exec.approveFailed'),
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
            notice: t('chat.slash.exec.inspectNeedSession'),
          }
        }
        const info = await inspectDesktopSession(session.sessionId)
        if (name === 'status') {
          return {
            handled: true,
            notice: formatInspectionStatus(info, locale),
          }
        }
        if (name === 'context') {
          onOpenInspector?.()
          return {
            handled: true,
            notice: t('chat.slash.exec.contextUsage', {
              tokens: fmt.number(info.usage.tokens),
              contextWindow: fmt.number(info.usage.contextWindow),
              percent: fmt.number(info.usage.percent, {
                minimumFractionDigits: 1,
                maximumFractionDigits: 1,
              }),
            }),
          }
        }
        if (name === 'usage') {
          return {
            handled: true,
            notice: t('chat.slash.exec.usageSummary', {
              tokens: fmt.number(info.usage.tokens),
              cost: fmt.number(info.usage.costTotal, {
                minimumFractionDigits: 4,
                maximumFractionDigits: 4,
              }),
            }),
          }
        }
        if (name === 'skill') {
          const list = info.skills.length
            ? info.skills
                .map((s) => `/${`skill:${s.name}`} — ${s.description}`)
                .join('\n')
            : t('chat.slash.exec.skillsEmpty')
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
            : t('chat.slash.exec.extensionsEmpty')
          return { handled: true, notice: list }
        }
        const noneLabel = t('common.status.none')
        const pre = info.hooks.pre.length
          ? info.hooks.pre.join(', ')
          : noneLabel
        const post = info.hooks.post.length
          ? info.hooks.post.join(', ')
          : noneLabel
        return {
          handled: true,
          notice: t('chat.slash.exec.hooksSummary', { pre, post }),
        }
      }
      default: {
        if (!session || session.channel === 'lark') return { handled: false }
        const res = await runDesktopSessionCommand(session.sessionId, rawText)
        if (!res.handled) return { handled: false }
        return {
          handled: true,
          notice:
            res.notices.join('\n') || t('chat.slash.exec.ranCommand', { name }),
        }
      }
    }
  } catch (cause) {
    return { handled: true, error: errorMessage(cause) }
  }
}
