#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

struct ProjectRewindSheetTarget: Identifiable, Equatable {
    let id: String
}

/// Turn cancellation (`projects.stopTurn`), mid-turn `Steer`, visible Queue Bar,
/// and human message `Rewind` / `Edit & Resend` actions for `ProjectMessageStreamView`.
extension ProjectMessageStreamView {
    var projectQueue: ProjectTargetQueueState? {
        projectsModel.queue(for: projectSlug, target: target)
    }

    var herdrProjectedQueue: HerdrTerminalQueueState? {
        ProjectsMessagesHelpers.toHerdrQueueState(projectQueue)
    }

    var rewindRefreshKey: String {
        let humanCount = messages.reduce(into: 0) { count, msg in
            if case .human = msg.author { count += 1 }
        }
        let lastHumanId = messages.last(where: {
            if case .human = $0.author { return true }
            return false
        })?.id ?? ""
        return "\(projectSlug)::\(target)::\(resolvedTerminalAddress ?? "")::\(isLiveTerminal)::\(isTurnWorking)::\(humanCount)::\(lastHumanId)::\(rewindRefreshSeq)"
    }

    func rewindPoint(for messageId: String) -> ProjectRewindPoint? {
        guard rewindInfo?.supported == true else { return nil }
        return rewindInfo?.points.first(where: { $0.projectMessageId == messageId })
    }

    func canRewindMessage(_ message: ProjectMessage) -> Bool {
        guard session.connectionStatus.isConnected, !isTurnWorking, isLiveTerminal else {
            return false
        }
        return rewindPoint(for: message.id) != nil
    }

    func canEditMessage(_ message: ProjectMessage) -> Bool {
        guard canRewindMessage(message), let pt = rewindPoint(for: message.id) else {
            return false
        }
        return pt.modes.contains(.conversation)
    }

    func beginEditHumanMessage(_ message: ProjectMessage) {
        guard canEditMessage(message) else { return }
        if editingMessageId == nil {
            savedDraftBeforeEdit = draft
        }
        editingMessageId = message.id
        let text = rewindPoint(for: message.id)?.content ?? message.content
        projectsModel.setMessageDraft(text, slug: projectSlug, target: target)
        composerError = nil
    }

    func cancelEditHumanMessage() {
        guard editingMessageId != nil else { return }
        editingMessageId = nil
        projectsModel.setMessageDraft(savedDraftBeforeEdit, slug: projectSlug, target: target)
        savedDraftBeforeEdit = ""
        composerError = nil
    }

    func refreshRewindInfo() async {
        let hasHuman = messages.contains {
            if case .human = $0.author { return true }
            return false
        }
        guard session.connectionStatus.isConnected, isLiveTerminal, hasHuman else {
            rewindInfo = nil
            return
        }
        do {
            let fetched = try await projectsModel.listRewindPoints(slug: projectSlug, target: target)
            rewindInfo = fetched
        } catch {
            rewindInfo = nil
        }
    }

    func stopCurrentTurn() async {
        composerError = nil
        do {
            _ = try await projectsModel.stopTurn(slug: projectSlug, target: target)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            composerError = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    func promoteQueuedItem(_ itemId: String?) async {
        guard !isQueueBusy else { return }
        isQueueBusy = true
        composerError = nil
        defer { isQueueBusy = false }
        do {
            _ = try await projectsModel.promoteQueuedMessage(
                slug: projectSlug,
                target: target,
                itemId: itemId
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            composerError = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    func removeQueuedItem(_ itemId: String?, restoreToDraft: Bool) async {
        guard !isQueueBusy else { return }
        isQueueBusy = true
        composerError = nil
        defer { isQueueBusy = false }
        do {
            let res = try await projectsModel.cancelQueuedMessage(
                slug: projectSlug,
                target: target,
                itemId: itemId
            )
            if restoreToDraft, let restored = res.cancelledItem?.content, !restored.isEmpty {
                projectsModel.setMessageDraft(restored, slug: projectSlug, target: target)
            }
        } catch {
            composerError = error.localizedDescription
        }
    }

    func submitMessageWithDelivery(_ explicitMode: ProjectMessageDeliveryMode?) async {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!trimmed.isEmpty || !attachments.isEmpty), !isSending else { return }
        let previousText = draft
        let previousAttachments = attachments
        let pendingEditId = editingMessageId
        let queueAttachments: [HerdrQueueAttachmentInput]? = previousAttachments.isEmpty
            ? nil
            : previousAttachments.map { item in
                let ext = (item.name as NSString).pathExtension.lowercased()
                let isImg = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"].contains(ext)
                return HerdrQueueAttachmentInput(
                    name: item.name,
                    mimeType: isImg ? "image/\(ext == "jpg" ? "jpeg" : ext)" : nil,
                    isImage: isImg,
                    size: item.data.count,
                    dataBase64: item.data.base64EncodedString()
                )
            }
        composerError = nil
        isPinnedToBottom = true

        if let editId = pendingEditId, explicitMode == nil {
            do {
                let rewound = try await projectsModel.rewindMessage(
                    slug: projectSlug,
                    target: target,
                    messageId: editId,
                    mode: .conversation
                )
                switch rewound {
                case .`false`(_, let message):
                    composerError = message
                    UINotificationFeedbackGenerator().notificationOccurred(.error)
                    return
                case .`true`:
                    editingMessageId = nil
                    savedDraftBeforeEdit = ""
                    rewindRefreshSeq += 1
                }
            } catch {
                composerError = error.localizedDescription
                UINotificationFeedbackGenerator().notificationOccurred(.error)
                return
            }
        } else if pendingEditId != nil {
            editingMessageId = nil
            savedDraftBeforeEdit = ""
        }

        let effectiveMode: ProjectMessageDeliveryMode? =
            explicitMode ?? (isTurnWorking ? ProjectsMessagesHelpers.runningEnterDeliveryMode : nil)

        projectsModel.setMessageDraft("", slug: projectSlug, target: target)
        projectsModel.setMessageDraftAttachments([], slug: projectSlug, target: target)
        do {
            _ = try await projectsModel.sendMessage(
                slug: projectSlug,
                target: target,
                content: trimmed,
                attachments: queueAttachments,
                deliveryMode: effectiveMode
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            projectsModel.setMessageDraft(previousText, slug: projectSlug, target: target)
            projectsModel.setMessageDraftAttachments(previousAttachments, slug: projectSlug, target: target)
            composerError = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}
#endif
