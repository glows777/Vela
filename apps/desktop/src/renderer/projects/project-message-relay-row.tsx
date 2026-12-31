/**
 * Collapsible inter-agent relay row (`From Coordinator` / `From Thread`)
 * extracted from `project-message-stream.tsx` to keep every module under 800L.
 */

import { ChevronRight, Paperclip } from 'lucide-react'
import { useMemo } from 'react'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import type { ProjectMessage } from '../../shared/projects.ts'
import { MessageArtifactCards } from '../artifacts/artifact-card.tsx'
import { DisplaySegmentsView } from '../components/display-segments-view.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { ProjectAttachedOutputs } from './project-attached-outputs.tsx'
import { useRevealableDisclosure } from './project-forwarded-turn.tsx'
import { extractRelaySnippet } from './project-message-helpers.ts'
import { projectStyles as styles } from './project-styles.ts'

export function ProjectCollapsedRelayRow({
  projectSlug,
  target,
  message,
  senderLabel,
  ariaSenderName,
  clock,
  fullTime,
  showInlineQuote,
  sourceThreadId,
  terminalAddress,
  segments,
}: {
  projectSlug: string
  target: string
  message: ProjectMessage
  senderLabel: string
  ariaSenderName: string
  clock: string
  fullTime?: string
  showInlineQuote: boolean
  sourceThreadId?: string
  terminalAddress?: string
  segments: readonly CanonicalDisplaySegment[]
}) {
  const { t } = useI18n()
  const { open, setOpen, settledClosed, bodyRef, handleTransitionEnd } =
    useRevealableDisclosure()

  const snippet = useMemo(
    () => extractRelaySnippet(message.content),
    [message.content],
  )
  const attachmentCount = message.attachedOutputs?.length ?? 0
  const attachmentBadge =
    attachmentCount === 1
      ? t('projects.v3.relay.attachmentOne')
      : attachmentCount > 1
        ? t('projects.v3.relay.attachmentsCount', { count: attachmentCount })
        : null

  return (
    <article
      className="min-w-0 flex flex-col"
      data-project-message={message.id}
      data-project-message-author={message.author.kind}
      data-project-relay-collapsed={open ? 'false' : 'true'}
    >
      <button
        type="button"
        className="vela-tactile w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-[9px] bg-surface-subtle/75 border border-hairline/80 text-left cursor-default transition-[background-color,border-color] duration-120 hover:bg-surface-subtle hover:border-hairline"
        aria-expanded={open}
        aria-label={
          open
            ? t('projects.v3.relay.collapseAria', { sender: ariaSenderName })
            : t('projects.v3.relay.expandAria', { sender: ariaSenderName })
        }
        data-project-relay-toggle={message.id}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(
            'flex-none text-subtle transition-transform duration-150',
            open && 'rotate-90',
          )}
        />
        <span className="flex-none text-[12px] font-medium text-muted">
          {senderLabel}
        </span>
        {!open && snippet ? (
          <span className="min-w-0 flex-1 truncate text-[12px] text-subtle">
            {snippet}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {attachmentBadge ? (
          <span className="flex-none inline-flex items-center gap-1 px-1.5 py-px rounded-[5px] bg-fill-quiet text-[10.5px] text-subtle">
            <Paperclip size={10} aria-hidden="true" />
            <span>{attachmentBadge}</span>
          </span>
        ) : null}
        {clock ? (
          <span
            className={cn(styles.msgTimestamp, 'flex-none')}
            title={fullTime}
            data-project-message-time={message.id}
          >
            {clock}
          </span>
        ) : null}
      </button>

      <div
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-[140ms] ease-standard',
          open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
        )}
        onTransitionEnd={handleTransitionEnd}
      >
        <div
          ref={bodyRef}
          className="overflow-hidden min-h-0"
          hidden={!open && settledClosed}
          aria-hidden={!open || undefined}
          data-open={open ? 'true' : 'false'}
          data-find-revealable="true"
          data-project-relay-body={message.id}
        >
          <div className="mt-1.5 pl-3 border-l-2 border-l-border-strong flex flex-col gap-2">
            {showInlineQuote && message.quotedMessage ? (
              <div
                className="px-2.5 py-1.5 rounded-[9px] bg-surface-subtle border-l-2 border-l-border-strong text-[12px] text-muted line-clamp-2"
                data-project-message-quote={message.quotedMessage.id}
              >
                <span className="text-subtle mr-1.5">
                  {t('projects.v3.messages.quotedReply')}:
                </span>
                {message.quotedMessage.content}
              </div>
            ) : null}
            {message.content.trim() ? (
              <DisplaySegmentsView
                segments={segments}
                sessionId={`project:${projectSlug}:${target}`}
                messageId={message.id}
              />
            ) : null}
            <MessageArtifactCards messageId={message.id} />
            {message.attachedOutputs?.length ? (
              <ProjectAttachedOutputs
                messageId={message.id}
                outputs={message.attachedOutputs}
                sourceThreadId={sourceThreadId}
                terminalAddress={terminalAddress}
              />
            ) : null}
          </div>
        </div>
      </div>
    </article>
  )
}
