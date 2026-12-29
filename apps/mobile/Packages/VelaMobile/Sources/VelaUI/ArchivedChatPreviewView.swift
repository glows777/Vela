#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Read-only transcript preview for a manual archived chat or discovered external CLI `past:`
/// session (`getArchivedTranscript`, `loadEarlierArchivedTranscript`, `reopenArchivedChat`,
/// `forgetArchivedChat`) — opens without spawning any CLI process.
struct ArchivedChatPreviewView: View {
    let chat: HerdrArchivedChat
    let session: BridgeSessionModel
    let onReopened: (HerdrTerminal) -> Void
    let onRemoved: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var transcript: HerdrTranscriptState<ChatMessage>?
    @State private var isLoading = true
    @State private var isLoadingEarlier = false
    @State private var isReopening = false
    @State private var isRemoving = false
    @State private var showSubagentSheet = false
    @State private var errorMessage: String?

    private var turns: [CanonicalTurn] {
        transcript?.canonicalTurns ?? (transcript?.messages ?? []).map {
            HerdrChatHelpers.canonicalTurn(for: $0)
        }
    }

    private var archivedSubagents: [HerdrSubagentItem] {
        HerdrSubagentExtractor.extract(
            from: turns,
            isWorking: false,
            snapshot: nil,
            parentAddress: "archived:\(chat.id)"
        )
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(spacing: 0) {
            actionHeader(colors: colors)

            if let errorMessage {
                Text(verbatim: errorMessage)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.blocked)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(colors.blockedSoft)
            }

            if isLoading {
                ProgressView(VelaL10n.r("Loading transcript…", locale: locale))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if turns.isEmpty {
                ContentUnavailableView(
                    VelaL10n.r("No Transcript Available", locale: locale),
                    systemImage: "doc.text",
                    description: Text(
                        chat.isPastSession
                            ? VelaL10n.r("This past session has no readable transcript messages.", locale: locale)
                            : VelaL10n.r("This archived session has no readable transcript messages.", locale: locale)
                    )
                )
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        if transcript?.hasEarlier == true {
                            HStack {
                                Spacer()
                                Button {
                                    Task { await loadEarlier() }
                                } label: {
                                    Text(
                                        isLoadingEarlier
                                            ? VelaL10n.r("Loading earlier…", locale: locale)
                                            : VelaL10n.r("Load earlier messages", locale: locale)
                                    )
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(colors.inkSecondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(colors.surface, in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .disabled(isLoadingEarlier)
                                Spacer()
                            }
                        }

                        ForEach(turns) { turn in
                            if turn.message.role == .user {
                                ChatUserTurnView(
                                    display: turn,
                                    textSize: session.chatTextSize,
                                    highlighted: false,
                                    onJumpToSubagent: { _ in }
                                )
                            } else {
                                ChatAssistantTurnView(
                                    display: turn,
                                    terminalAddress: "archived:\(chat.id)",
                                    workspaceRoot: chat.cwd.isEmpty ? nil : chat.cwd,
                                    engine: chat.engine,
                                    textSize: session.chatTextSize,
                                    highlighted: false,
                                    isLiveTurn: false,
                                    isLatestAssistantTurn: false,
                                    mcpAppsByToolId: transcript?.mcpAppsByToolId ?? [:],
                                    session: session,
                                    onSendToAgent: nil
                                )
                            }
                        }
                    }
                    .padding(16)
                }

                if !archivedSubagents.isEmpty {
                    ChatSubagentPillView(subagents: archivedSubagents) {
                        showSubagentSheet = true
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(colors.canvas)
                    .overlay(alignment: .top) {
                        Rectangle().fill(colors.hairline).frame(height: 0.5)
                    }
                }
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .sheet(isPresented: $showSubagentSheet) {
            ChatSubagentSheetView(
                subagents: archivedSubagents,
                terminalAddress: "archived:\(chat.id)",
                isReadOnly: true,
                session: session,
                onRefreshTranscript: {},
                onOpenTerminal: { _ in }
            )
        }
        .task(id: chat.id) {
            await loadTranscript()
        }
        .accessibilityIdentifier("archivedChatPreview")
    }

    private func actionHeader(colors: VelaMonoColors) -> some View {
        let removalAction = chat.removalAction

        return HStack(spacing: 8) {
            EngineIcon(engine: chat.engine, size: 16, monochrome: true)

            if chat.isPastSession {
                Text(VelaL10n.r("Past", locale: locale))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(colors.surfaceSubtle, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.5))
                    .accessibilityIdentifier("archivedPreviewPastBadge")
            }

            Text(VelaL10n.r("Read-Only", locale: locale))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(colors.surfaceSubtle, in: Capsule())

            Spacer(minLength: 6)

            if chat.canReopen {
                Button {
                    Task { await reopen() }
                } label: {
                    HStack(spacing: 5) {
                        if isReopening {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.uturn.backward")
                                .font(.caption.weight(.semibold))
                        }
                        Text(VelaL10n.r("Reopen", locale: locale))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(colors.onProminent)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(colors.prominentFill, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isReopening || isRemoving)
                .accessibilityIdentifier("archivedReopenButton")
            }

            if removalAction == .hide {
                Button {
                    Task { await removeFromList() }
                } label: {
                    HStack(spacing: 4) {
                        if isRemoving {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "eye.slash")
                                .font(.caption.weight(.semibold))
                        }
                        Text(verbatim: VelaL10n.archivedChatRemovalLabel(.hide, locale: locale))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(colors.surfaceSubtle, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .disabled(isReopening || isRemoving)
                .accessibilityLabel(Text(verbatim: VelaL10n.archivedChatRemovalAccessibilityLabel(.hide, locale: locale)))
                .accessibilityIdentifier("archivedHideButton")
            } else {
                Button {
                    Task { await removeFromList() }
                } label: {
                    Image(systemName: "trash")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.blocked)
                        .frame(width: 30, height: 30)
                        .background(colors.blockedSoft, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(isReopening || isRemoving)
                .accessibilityLabel(Text(verbatim: VelaL10n.archivedChatRemovalAccessibilityLabel(.forget, locale: locale)))
                .accessibilityIdentifier("archivedForgetButton")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(colors.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    private func loadTranscript() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            transcript = try await session.getArchivedTranscript(archiveId: chat.id)
            errorMessage = transcript?.error
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func loadEarlier() async {
        guard !isLoadingEarlier else { return }
        isLoadingEarlier = true
        defer { isLoadingEarlier = false }
        do {
            transcript = try await session.loadEarlierArchivedTranscript(archiveId: chat.id)
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func reopen() async {
        isReopening = true
        errorMessage = nil
        defer { isReopening = false }
        do {
            let result = try await session.reopenArchivedChat(archiveId: chat.id)
            switch result {
            case .true(let terminal, _):
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                onReopened(terminal)
            case .false(let reason):
                errorMessage = reason
            }
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func removeFromList() async {
        isRemoving = true
        errorMessage = nil
        defer { isRemoving = false }
        do {
            let removed = try await session.forgetArchivedChat(archiveId: chat.id)
            if removed {
                onRemoved(chat.id)
            } else {
                errorMessage = VelaL10n.tr("Could not update session list. Please try again.", locale: locale)
            }
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
