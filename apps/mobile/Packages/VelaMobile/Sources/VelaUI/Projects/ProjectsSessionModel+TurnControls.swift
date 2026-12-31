#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - ProjectsSessionModel Turn Cancellation, Queue & Rewind Actions

@MainActor
extension ProjectsSessionModel {
    @discardableResult
    public func stopTurn(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) async throws -> ProjectStopTurnResult {
        guard let session else { throw BridgeClientError.notConnected }
        let result = try await session.stopProjectTurn(slug: slug, target: target)
        if let status = result.turnStatus {
            liveState.setTurnStatus(status, projectSlug: result.projectSlug, target: result.target)
        }
        return result
    }

    @discardableResult
    public func promoteQueuedMessage(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        itemId: String? = nil
    ) async throws -> ProjectPromoteQueuedResult {
        guard let session else { throw BridgeClientError.notConnected }
        let result = try await session.promoteQueuedProjectMessage(
            slug: slug,
            target: target,
            itemId: itemId
        )
        liveState.setQueue(result.queue, projectSlug: result.projectSlug, target: result.target)
        if let message = result.message {
            liveState.appendMessage(message, projectSlug: result.projectSlug, target: result.target)
        }
        return result
    }

    @discardableResult
    public func cancelQueuedMessage(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        itemId: String? = nil
    ) async throws -> ProjectCancelQueuedResult {
        guard let session else { throw BridgeClientError.notConnected }
        let result = try await session.cancelQueuedProjectMessage(
            slug: slug,
            target: target,
            itemId: itemId
        )
        liveState.setQueue(result.queue, projectSlug: result.projectSlug, target: result.target)
        return result
    }

    public func listRewindPoints(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) async throws -> ProjectRewindInfo {
        guard let session else { throw BridgeClientError.notConnected }
        return try await session.listProjectRewindPoints(slug: slug, target: target)
    }

    public func previewRewind(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        messageId: String
    ) async throws -> HerdrRewindPreview {
        guard let session else { throw BridgeClientError.notConnected }
        return try await session.previewProjectRewind(
            slug: slug,
            target: target,
            messageId: messageId
        )
    }

    public func rewindMessage(
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        messageId: String,
        mode: HerdrRewindMode = .conversation
    ) async throws -> ProjectRewindResult {
        guard let session else { throw BridgeClientError.notConnected }
        return try await session.rewindProjectMessage(
            slug: slug,
            target: target,
            messageId: messageId,
            mode: mode
        )
    }
}
#endif
