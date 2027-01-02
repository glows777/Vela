#if os(iOS)
import Foundation
import VelaProtocol

/// Quiet `[ Messages | Session ]` mode switcher for Projects v3 (`1A`).
public enum ProjectConversationMode: String, CaseIterable, Sendable, Identifiable {
    case messages
    case session

    public var id: String { rawValue }
}

/// Companion UI loading & error state stored on `ProjectsSessionModel` for v3 Message Log
/// and event subscriptions without exceeding the 800-line ceiling on `ProjectsSessionModel.swift`.
internal struct ProjectsMessagesUIState: Sendable, Equatable {
    var loadingKeys: Set<String> = []
    var loadingEarlierKeys: Set<String> = []
    var loadedKeys: Set<String> = []
    var sendingKeys: Set<String> = []
    var busyDecisionMessageIds: Set<String> = []
    var errorsByKey: [String: String] = [:]
    var subscriptionsErrorBySlug: [String: String] = [:]
    var drafts = ProjectMessageDraftStore()
    var draftAttachmentsByKey: [String: [PendingChatAttachment]] = [:]
    var presenceTracker = ProjectPresenceTracker()
}

@MainActor
extension ProjectsSessionModel {
    // MARK: - Derived Message, Subscription & Pending Decision Projections

    public func messages(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> [ProjectMessage] {
        liveState.messages(for: slug, target: target)
    }

    public func turnStatus(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> ProjectTurnStatus? {
        liveState.turnStatus(for: slug, target: target)
    }

    public func queue(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> ProjectTargetQueueState? {
        liveState.queue(for: slug, target: target)
    }

    public func hasMoreMessages(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> Bool {
        liveState.hasMoreMessages(for: slug, target: target)
    }

    public func isLoadingMessages(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> Bool {
        messagesState.loadingKeys.contains(ProjectsMessagesHelpers.streamKey(slug: slug, target: target))
    }

    public func isLoadingEarlierMessages(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> Bool {
        messagesState.loadingEarlierKeys.contains(ProjectsMessagesHelpers.streamKey(slug: slug, target: target))
    }

    public func isSendingMessage(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> Bool {
        messagesState.sendingKeys.contains(ProjectsMessagesHelpers.streamKey(slug: slug, target: target))
    }

    public func hasLoadedMessages(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> Bool {
        messagesState.loadedKeys.contains(
            ProjectsMessagesHelpers.streamKey(slug: slug, target: target)
        )
    }

    public func isSubmittingDecision(slug: String, messageId: String) -> Bool {
        messagesState.busyDecisionMessageIds.contains("\(slug)::\(messageId)")
    }

    public func messagesError(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> String? {
        messagesState.errorsByKey[ProjectsMessagesHelpers.streamKey(slug: slug, target: target)]
    }

    public func messageDraft(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> String {
        messagesState.drafts.draft(slug: slug, target: target)
    }

    public func setMessageDraft(
        _ text: String,
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) {
        messagesState.drafts.setDraft(text, slug: slug, target: target)
    }

    internal func messageDraftAttachments(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> [PendingChatAttachment] {
        messagesState.draftAttachmentsByKey[
            ProjectsMessagesHelpers.streamKey(slug: slug, target: target)
        ] ?? []
    }

    internal func setMessageDraftAttachments(
        _ items: [PendingChatAttachment],
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) {
        let key = ProjectsMessagesHelpers.streamKey(slug: slug, target: target)
        if items.isEmpty {
            messagesState.draftAttachmentsByKey.removeValue(forKey: key)
        } else {
            messagesState.draftAttachmentsByKey[key] = items
        }
    }

    public func subscriptions(for slug: String, threadId: String? = nil) -> [ProjectSubscriptionSummary] {
        liveState.subscriptions(for: slug, threadId: threadId)
    }

    public func pendingDecisions(for slug: String) -> ProjectPendingDecisions {
        liveState.pendingDecisions(
            for: slug,
            snapshot: session?.snapshot,
            extraPendingP2P: globalPendingP2PApprovals
        )
    }

    internal func clearMessagesState(for slug: String) {
        let prefix = "\(slug)::"
        messagesState.loadingKeys = messagesState.loadingKeys.filter { !$0.hasPrefix(prefix) }
        messagesState.loadingEarlierKeys = messagesState.loadingEarlierKeys.filter { !$0.hasPrefix(prefix) }
        messagesState.loadedKeys = messagesState.loadedKeys.filter { !$0.hasPrefix(prefix) }
        messagesState.sendingKeys = messagesState.sendingKeys.filter { !$0.hasPrefix(prefix) }
        messagesState.errorsByKey = messagesState.errorsByKey.filter { !$0.key.hasPrefix(prefix) }
        messagesState.subscriptionsErrorBySlug.removeValue(forKey: slug)
        messagesState.drafts.clearProject(slug: slug)
        messagesState.draftAttachmentsByKey = messagesState.draftAttachmentsByKey.filter { !$0.key.hasPrefix(prefix) }
        messagesState.presenceTracker.clearProject(slug: slug)
    }

    internal func resetPresenceEmittedCache() {
        messagesState.presenceTracker.clearEmittedCache()
    }

    // MARK: - Live v3 RPCs (`listMessages`, `sendMessage`, `listSubscriptions`, `setPresenceView`)

    public func refreshChannelAndSubscriptions(slug: String) async {
        async let msgTask: Void = loadMessages(slug: slug, target: ProjectsMessagesHelpers.channelTarget)
        async let subTask: Void = loadSubscriptions(slug: slug)
        _ = await (msgTask, subTask)
    }

    public func loadMessages(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        limit: Int = 80,
        loadEarlier: Bool = false
    ) async {
        guard let session, session.connectionStatus.isConnected else { return }
        let key = ProjectsMessagesHelpers.streamKey(slug: slug, target: target)
        let beforeMessageId = loadEarlier ? liveState.messages(for: slug, target: target).first?.id : nil
        if loadEarlier {
            guard beforeMessageId != nil, !messagesState.loadingEarlierKeys.contains(key) else { return }
            messagesState.loadingEarlierKeys.insert(key)
        } else {
            messagesState.loadingKeys.insert(key)
        }
        defer {
            if loadEarlier {
                messagesState.loadingEarlierKeys.remove(key)
            } else {
                messagesState.loadingKeys.remove(key)
            }
        }
        do {
            let page = try await session.listProjectMessages(
                slug: slug,
                target: target,
                limit: limit,
                beforeMessageId: beforeMessageId
            )
            // Reconcile gap-safely: preserves mid-fetch live messages and avoids resurrecting dead Load Earlier.
            liveState.setMessagesPage(page, loadEarlier: loadEarlier)
            messagesState.loadedKeys.insert(key)
            messagesState.errorsByKey.removeValue(forKey: key)
        } catch is CancellationError {
            return
        } catch {
            messagesState.errorsByKey[key] = error.localizedDescription
        }
    }

    @discardableResult
    public func sendMessage(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        content: String,
        quoteMessageId: String? = nil,
        attachedOutputs: [ProjectAttachedOutput]? = nil,
        attachments: [HerdrQueueAttachmentInput]? = nil,
        deliveryMode: ProjectMessageDeliveryMode? = nil
    ) async throws -> ProjectSendMessageResult {
        guard let session else { throw BridgeClientError.notConnected }
        let key = ProjectsMessagesHelpers.streamKey(slug: slug, target: target)
        messagesState.sendingKeys.insert(key)
        defer { messagesState.sendingKeys.remove(key) }
        let result = try await session.sendProjectMessage(
            slug: slug,
            target: target,
            content: content,
            quoteMessageId: quoteMessageId,
            attachedOutputs: attachedOutputs,
            attachments: attachments,
            deliveryMode: deliveryMode
        )
        if let message = result.message {
            liveState.appendMessage(message, projectSlug: result.projectSlug, target: result.target)
        } else if result.delivery == .queued, let queuedItem = result.queuedItem {
            liveState.upsertQueuedItem(queuedItem, projectSlug: result.projectSlug, target: result.target)
        }
        messagesState.loadedKeys.insert(key)
        messagesState.errorsByKey.removeValue(forKey: key)
        return result
    }

    @discardableResult
    public func submitDecision(
        slug: String,
        messageId: String,
        selections: [ProjectDecisionSelection]
    ) async throws -> ProjectSubmitDecisionResult {
        guard let session else { throw BridgeClientError.notConnected }
        let busyKey = "\(slug)::\(messageId)"
        guard !messagesState.busyDecisionMessageIds.contains(busyKey) else {
            throw BridgeClientError.rpcError(
                code: "invalid_request",
                message: "Decision submission is already in progress."
            )
        }
        messagesState.busyDecisionMessageIds.insert(busyKey)
        defer { messagesState.busyDecisionMessageIds.remove(busyKey) }
        let result = try await session.submitProjectDecision(
            slug: slug,
            messageId: messageId,
            selections: selections
        )
        liveState.appendMessage(
            result.message,
            projectSlug: result.projectSlug,
            target: ProjectsMessagesHelpers.channelTarget
        )
        liveState.appendMessage(
            result.replyMessage,
            projectSlug: result.projectSlug,
            target: ProjectsMessagesHelpers.channelTarget
        )
        return result
    }

    public func loadSubscriptions(slug: String, threadId: String? = nil) async {
        guard let session, session.connectionStatus.isConnected else { return }
        do {
            let result = try await session.listProjectSubscriptions(slug: slug, threadId: threadId)
            if threadId == nil {
                liveState.setSubscriptions(result.subscriptions, for: slug)
            } else {
                // Merge thread-scoped fetch without dropping other threads' cached subscriptions.
                let other = liveState.subscriptions(for: slug).filter { $0.threadId != threadId }
                liveState.setSubscriptions(other + result.subscriptions, for: slug)
            }
            messagesState.subscriptionsErrorBySlug.removeValue(forKey: slug)
        } catch is CancellationError {
            return
        } catch {
            messagesState.subscriptionsErrorBySlug[slug] = error.localizedDescription
        }
    }

    @discardableResult
    public func enterProjectChannel(
        slug: String,
        isForeground: Bool = true,
        forceEmit: Bool = false
    ) -> UInt64 {
        let (token, next) = messagesState.presenceTracker.beginChannelVisit(
            slug: slug,
            isForeground: isForeground,
            forceEmit: forceEmit
        )
        if let next {
            scheduleEmitPresence(next)
        }
        return token
    }

    public func leaveProjectChannel(slug: String, token: UInt64) {
        guard let next = messagesState.presenceTracker.endChannelVisit(slug: slug, token: token) else {
            return
        }
        scheduleEmitPresence(next)
    }

    @discardableResult
    public func enterProjectThread(
        slug: String,
        threadId: String,
        isForeground: Bool = true,
        forceEmit: Bool = false
    ) -> UInt64 {
        let (token, next) = messagesState.presenceTracker.beginThreadVisit(
            slug: slug,
            threadId: threadId,
            isForeground: isForeground,
            forceEmit: forceEmit
        )
        if let next {
            scheduleEmitPresence(next)
        }
        return token
    }

    public func leaveProjectThread(slug: String, token: UInt64) {
        guard let next = messagesState.presenceTracker.endThreadVisit(slug: slug, token: token) else {
            return
        }
        scheduleEmitPresence(next)
    }

    public func updatePresenceForeground(_ active: Bool, slug: String, forceEmit: Bool = false) {
        guard let next = messagesState.presenceTracker.setForeground(
            active,
            slug: slug,
            forceEmit: forceEmit
        ) else {
            return
        }
        scheduleEmitPresence(next)
    }

    public func updateMainDraftPresence(_ hasDraft: Bool, slug: String) {
        guard let next = messagesState.presenceTracker.setMainDraft(hasDraft, slug: slug) else {
            return
        }
        scheduleEmitPresence(next)
    }

    private func scheduleEmitPresence(_ snapshot: ProjectPresenceSnapshot) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            // Coalesce stale transitions if a newer synchronous visit update already superseded this snapshot.
            guard self.messagesState.presenceTracker.effectiveSnapshot(for: snapshot.slug) == snapshot else {
                return
            }
            await self.updatePresenceView(
                slug: snapshot.slug,
                view: snapshot.view,
                threadId: snapshot.threadId,
                hasMainDraft: snapshot.hasMainDraft
            )
        }
    }

    public func updatePresenceView(
        slug: String,
        view: ProjectPresenceViewKind,
        threadId: String? = nil,
        hasMainDraft: Bool? = nil
    ) async {
        guard let session, session.connectionStatus.isConnected else { return }
        do {
            _ = try await session.setProjectPresenceView(
                slug: slug,
                view: view,
                threadId: threadId,
                hasMainDraft: hasMainDraft
            )
        } catch {
            // Presence updates are best-effort hints for Wake scheduling and never block user input.
        }
    }
}
#endif
