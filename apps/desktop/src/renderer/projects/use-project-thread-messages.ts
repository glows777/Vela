/**
 * Shared hydration + state hook for Thread Message Log in Drilldown and
 * Fullscreen dialogs, extracted from `project-messages-store.ts` so every
 * renderer store file stays cleanly under 800 lines.
 */

import { useCallback, useEffect, useMemo } from 'react'
import type { HerdrQueueAttachmentInput } from '../../shared/herdr.ts'
import type {
  ProjectMessageDeliveryMode,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import { resolveQuotedRootMessage } from './project-messages-helpers.ts'
import {
  EMPTY_MESSAGE_FEED,
  EMPTY_SUBSCRIPTIONS,
  loadProjectMessages,
  loadProjectSubscriptions,
  projectMessageFeedKey,
  sendProjectMessageWithDeliveryV3,
  useProjectMessagesSelector,
} from './project-messages-store.ts'

export function useProjectThreadMessages(
  projectKey: ProjectKey,
  thread: Pick<ProjectThreadRef, 'id' | 'rootMessageId'> | null,
  active = true,
) {
  const threadId = thread?.id ?? ''
  const threadFeedKey = projectMessageFeedKey(projectKey, threadId)
  const channelFeedKey = projectMessageFeedKey(projectKey, 'channel')

  const slice = useProjectMessagesSelector((snap) => ({
    threadFeed: threadId
      ? (snap.feedsByKey[threadFeedKey] ?? EMPTY_MESSAGE_FEED)
      : EMPTY_MESSAGE_FEED,
    turnStatus: threadId ? (snap.turnStatusByKey[threadFeedKey] ?? null) : null,
    queue: threadId ? (snap.queueByKey[threadFeedKey] ?? null) : null,
    channelMessages:
      snap.feedsByKey[channelFeedKey]?.messages ?? EMPTY_MESSAGE_FEED.messages,
    subscriptions: snap.subscriptionsByKey[projectKey] ?? EMPTY_SUBSCRIPTIONS,
  }))

  useEffect(() => {
    if (!active || !threadId) return
    void loadProjectMessages(projectKey, threadId)
    if (!slice.subscriptions.loaded && !slice.subscriptions.loading) {
      void loadProjectSubscriptions(projectKey)
    }
  }, [
    active,
    projectKey,
    threadId,
    slice.subscriptions.loaded,
    slice.subscriptions.loading,
  ])

  const threadSubscriptions = useMemo(
    () =>
      threadId
        ? slice.subscriptions.items.filter((sub) => sub.threadId === threadId)
        : [],
    [slice.subscriptions.items, threadId],
  )

  const quotedRoot = useMemo(
    () =>
      thread
        ? resolveQuotedRootMessage(
            thread,
            slice.threadFeed.messages,
            slice.channelMessages,
            slice.threadFeed.hasMore,
          )
        : null,
    [
      thread,
      slice.threadFeed.messages,
      slice.threadFeed.hasMore,
      slice.channelMessages,
    ],
  )

  const loadEarlier = useCallback(() => {
    const first = slice.threadFeed.messages[0]
    if (!threadId || !first || slice.threadFeed.loadingEarlier) return
    void loadProjectMessages(projectKey, threadId, {
      beforeMessageId: first.id,
    })
  }, [
    threadId,
    slice.threadFeed.messages,
    slice.threadFeed.loadingEarlier,
    projectKey,
  ])

  const sendMessage = useCallback(
    async (
      text: string,
      attachments?: HerdrQueueAttachmentInput[],
      deliveryMode?: ProjectMessageDeliveryMode,
    ) => {
      if (!threadId) return
      await sendProjectMessageWithDeliveryV3(projectKey, threadId, text, {
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(deliveryMode ? { deliveryMode } : {}),
      })
    },
    [projectKey, threadId],
  )

  return {
    feed: slice.threadFeed,
    turnStatus: slice.turnStatus,
    queue: slice.queue,
    subscriptions: threadSubscriptions,
    quotedRoot,
    loadEarlier,
    sendMessage,
  }
}
