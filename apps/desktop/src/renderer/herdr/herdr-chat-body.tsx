/**
 * Main transcript / startup / fallback body stage for `HerdrChatView`.
 */

import type { ReactNode, RefObject } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { ScrollAnchor } from '../components/conversation-stage.tsx'
import type { HerdrMessageAttachment } from '../conversation-chrome/attachment-chips.tsx'
import { herdrAssistantLabel } from '../conversation-chrome/helpers.ts'
import { useI18n } from '../i18n.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { HerdrEmptyStageHero } from './herdr-empty-stage.tsx'
import { HerdrFinishedScreen } from './herdr-finished-bar.tsx'
import type { HerdrMessageActionCallbacks } from './herdr-message-actions.tsx'
import {
  HerdrStartupBody,
  type HerdrStartupState,
} from './herdr-startup-card.tsx'
import { HerdrTranscriptBody } from './herdr-transcript.tsx'
import { TerminalPane } from './terminal-pane.tsx'
import type { ActiveHerdrStartup } from './use-herdr-launch.ts'

function HerdrChatFallbackBody({
  address,
  awaitingTranscript,
  showColdLoading,
  isLive,
}: {
  address: string
  awaitingTranscript: boolean
  showColdLoading: boolean
  isLive: boolean
}): ReactNode {
  const { t } = useI18n()
  if (awaitingTranscript) {
    return showColdLoading ? (
      <div className={styles.loadingBody} role="status" aria-busy="true">
        <StatusMark state="loading" size={15} />
        <span>{t('herdr.stage.loadingTranscript')}</span>
      </div>
    ) : (
      <div className={styles.loadingBody} aria-busy="true" />
    )
  }
  if (isLive) {
    return (
      <div className={styles.tier2Body}>
        <TerminalPane address={address} />
      </div>
    )
  }
  return <HerdrFinishedScreen address={address} />
}

export function HerdrChatStageBody({
  terminal,
  title,
  detectedEngine,
  cwd,
  branch,
  isLive,
  isEmptyLaunch,
  isStartingLaunch,
  tier1Content,
  startupState,
  activeStartup,
  effectiveTranscript,
  livePreview,
  loading,
  revalidating,
  silentSyncSeq,
  optimisticMessages,
  optimisticAttachments,
  loadingEarlier,
  loadEarlierError,
  foldLeadingForwardedPrompt = 'auto',
  footerSlots,
  awaitingTranscript,
  showColdLoading,
  onLoadEarlier,
  onSelectTerminal,
  onOpenTerminal,
  onOpenWorkspaceFile,
  messageActionCallbacks,
  conversationRef,
}: {
  terminal: HerdrTerminal
  title: string
  detectedEngine?: string
  cwd: string
  branch: string
  isLive: boolean
  isEmptyLaunch: boolean
  isStartingLaunch: boolean
  tier1Content?: ReactNode
  startupState: HerdrStartupState | null
  activeStartup: ActiveHerdrStartup | null
  effectiveTranscript: HerdrTranscriptState | null
  livePreview: HerdrLivePreview | null
  loading: boolean
  revalidating: boolean
  silentSyncSeq: number
  optimisticMessages: Message[]
  optimisticAttachments: ReadonlyMap<string, readonly HerdrMessageAttachment[]>
  loadingEarlier: boolean
  loadEarlierError: string | null
  foldLeadingForwardedPrompt?: boolean | 'auto'
  footerSlots?: ReactNode
  awaitingTranscript: boolean
  showColdLoading: boolean
  onLoadEarlier: () => Promise<void>
  onSelectTerminal?: (address: string) => void
  onOpenTerminal: () => void
  onOpenWorkspaceFile?: (path: string, line?: number) => void
  messageActionCallbacks: HerdrMessageActionCallbacks
  conversationRef: RefObject<ScrollAnchor | null>
}): ReactNode {
  if (isEmptyLaunch && effectiveTranscript) {
    return (
      <>
        <HerdrEmptyStageHero
          terminal={terminal}
          engine={detectedEngine ?? 'agent'}
          assistantLabel={herdrAssistantLabel(
            effectiveTranscript.binding.engine,
          )}
          starting={isStartingLaunch}
          cwd={cwd}
          branch={branch}
        />
        {footerSlots ? (
          <div className="flex-none w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2">
            {footerSlots}
          </div>
        ) : null}
      </>
    )
  }
  const hasInlineTranscript = Boolean(
    !tier1Content && !(startupState && activeStartup) && effectiveTranscript,
  )
  return (
    <div className={styles.body}>
      {tier1Content ? (
        tier1Content
      ) : startupState && activeStartup ? (
        <HerdrStartupBody
          firstMessage={activeStartup.request.firstMessage}
          state={startupState}
          startedAtMs={activeStartup.startedAtMs}
          onOpenTerminal={onOpenTerminal}
        />
      ) : effectiveTranscript ? (
        <HerdrTranscriptBody
          terminal={terminal}
          title={title}
          state={effectiveTranscript}
          foldLeadingForwardedPrompt={foldLeadingForwardedPrompt}
          footerSlots={footerSlots}
          livePreview={livePreview}
          loading={loading}
          revalidating={revalidating}
          silentSyncSeq={silentSyncSeq}
          optimisticMessages={optimisticMessages}
          optimisticAttachments={optimisticAttachments}
          loadingEarlier={loadingEarlier}
          loadEarlierError={loadEarlierError}
          onLoadEarlier={onLoadEarlier}
          onSelectTerminal={onSelectTerminal}
          onOpenTerminal={onOpenTerminal}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          messageActionCallbacks={messageActionCallbacks}
          conversationRef={conversationRef}
        />
      ) : (
        <HerdrChatFallbackBody
          address={terminal.address}
          awaitingTranscript={awaitingTranscript}
          showColdLoading={showColdLoading}
          isLive={isLive}
        />
      )}
      {!hasInlineTranscript && footerSlots ? (
        <div className="flex-none w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2 max-h-[45%] overflow-y-auto">
          {footerSlots}
        </div>
      ) : null}
    </div>
  )
}
