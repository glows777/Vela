import type { CliSessionInspection } from '../../driver/runtime-types.ts'
import {
  buildContextSnapshot,
  renderContextView,
  renderUsageView,
} from '../context-view.ts'
import type { CommandHandler } from './handler.ts'

export const contextCommands: CommandHandler[] = [
  (cmd, { print, session }) => {
    if (cmd !== '/context') return false
    return (async () => {
      try {
        const snap = await session.refresh({
          previewPrompt: true,
          includeMessageTokens: true,
        })
        print(renderContextView(contextSnapshot(snap)))
      } catch (error) {
        print(
          `[context] Failed: ${error instanceof Error ? error.message : error}`,
        )
      }
    })()
  },

  (cmd, { print, session }) => {
    if (cmd !== '/usage') return false
    return (async () => {
      const snap = await session.refresh()
      print(renderUsageView(snap.usage.totals))
    })()
  },
]

function contextSnapshot(snap: CliSessionInspection) {
  const info = snap.modelInfo
  const preview = snap.promptSnapshot
  if (!info || !preview) {
    throw new Error(snap.modelError ?? 'No model selected')
  }
  if (snap.estimatedMessageTokens === undefined) {
    throw new Error('Message token estimate unavailable')
  }
  const windowTokens = info.contextWindow ?? preview.windowTokens
  const memoryChars = preview.extensionSections.memory?.length ?? 0
  return buildContextSnapshot({
    modelName: info.provider ? `${info.provider} / ${info.id}` : info.id,
    modelId: info.id,
    windowTokens,
    systemPromptChars: Math.max(
      0,
      preview.systemPromptChars - memoryChars - preview.skillsChars,
    ),
    toolDescriptionChars: preview.toolDescriptionChars,
    memoryChars,
    skillsChars: preview.skillsChars,
    messageTokens: snap.estimatedMessageTokens,
    autocompactBufferTokens: Math.max(
      0,
      windowTokens - snap.limits.summaryThreshold,
    ),
  })
}
