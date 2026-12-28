#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Collapsible Mono shelf card for Archived Chats inside `AgentsTabView`.
struct ArchivedChatsShelfCard: View {
    let archivedChats: [HerdrArchivedChat]
    let onPreview: (HerdrArchivedChat) -> Void
    let onReopen: (HerdrArchivedChat) -> Void
    let onForget: (HerdrArchivedChat) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var expanded = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        if !archivedChats.isEmpty {
            VStack(spacing: 0) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        expanded.toggle()
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(colors.inkTertiary)
                            .frame(width: 12)
                        Image(systemName: "archivebox")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                        Text(VelaL10n.r("Archived Chats"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Spacer()
                        Text(verbatim: "\(archivedChats.count)")
                            .font(.caption2.monospaced().weight(.bold))
                            .monospacedDigit()
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(colors.surfaceSubtle, in: Capsule())
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("archivedChatsShelfToggle")

                if expanded {
                    Divider()
                    ForEach(Array(archivedChats.enumerated()), id: \.element.id) { idx, chat in
                        Button {
                            onPreview(chat)
                        } label: {
                            HStack(spacing: 11) {
                                EngineIcon(engine: chat.engine, size: 18, monochrome: true)
                                    .opacity(0.75)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: chat.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(colors.ink)
                                        .lineLimit(1)
                                    Text(
                                        verbatim: [
                                            chat.machine ?? VelaL10n.tr("This computer", locale: locale),
                                            chat.spaceName ?? HerdrPathHelpers.shortenedCwd(chat.cwd),
                                        ]
                                        .filter { !$0.isEmpty }
                                        .joined(separator: " · ")
                                    )
                                    .font(.caption)
                                    .foregroundStyle(colors.inkTertiary)
                                    .lineLimit(1)
                                }

                                Spacer(minLength: 6)

                                Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: Int64(chat.archivedAt), locale: locale))
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            if chat.canReopen {
                                Button {
                                    onReopen(chat)
                                } label: {
                                    Label(VelaL10n.r("Reopen Chat"), systemImage: "arrow.uturn.backward")
                                }
                            }
                            Button(role: .destructive) {
                                onForget(chat)
                            } label: {
                                Label(VelaL10n.r("Forget"), systemImage: "trash")
                            }
                        }
                        .accessibilityIdentifier("archivedChatRow_\(chat.id)")

                        if idx < archivedChats.count - 1 {
                            Divider().padding(.leading, 44)
                        }
                    }
                }
            }
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
    }
}

/// Full native sheet listing archived chats (`listArchivedChats`) and drilling into read-only
/// transcript previews (`getArchivedTranscript`) with one-tap `Reopen` and `Forget`.
public struct ArchivedChatsSheetView: View {
    let session: BridgeSessionModel
    let initialChat: HerdrArchivedChat?
    let onReopened: (_ terminal: HerdrTerminal) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var chats: [HerdrArchivedChat] = []
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var selectedChat: HerdrArchivedChat?

    public init(
        session: BridgeSessionModel,
        initialChat: HerdrArchivedChat? = nil,
        onReopened: @escaping (_ terminal: HerdrTerminal) -> Void
    ) {
        self.session = session
        self.initialChat = initialChat
        self.onReopened = onReopened
        _selectedChat = State(initialValue: initialChat)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Group {
                if let chat = selectedChat {
                    ArchivedChatPreviewView(
                        chat: chat,
                        session: session,
                        onReopened: { terminal in
                            dismiss()
                            onReopened(terminal)
                        },
                        onForgotten: { forgottenId in
                            chats.removeAll { $0.id == forgottenId }
                            if initialChat != nil {
                                dismiss()
                            } else {
                                selectedChat = nil
                            }
                        }
                    )
                } else {
                    archiveListBody(colors: colors)
                }
            }
            .navigationTitle(selectedChat?.title ?? VelaL10n.tr("Archived Chats", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if selectedChat != nil && initialChat == nil {
                        Button(VelaL10n.r("Back")) {
                            selectedChat = nil
                        }
                    } else {
                        Button(VelaL10n.r("Done")) {
                            dismiss()
                        }
                    }
                }
            }
        }
        .presentationDetents([.large])
        .presentationCornerRadius(36)
        .task {
            await loadArchivedList()
        }
        .accessibilityIdentifier("archivedChatsSheet")
    }

    @ViewBuilder
    private func archiveListBody(colors: VelaMonoColors) -> some View {
        if isLoading && chats.isEmpty {
            ProgressView(VelaL10n.r("Loading archived chats…"))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(colors.canvas.ignoresSafeArea())
        } else if let errorMessage, chats.isEmpty {
            ContentUnavailableView(
                VelaL10n.r("Unable to Load Archive"),
                systemImage: "archivebox",
                description: Text(verbatim: errorMessage)
            )
            .background(colors.canvas.ignoresSafeArea())
        } else if chats.isEmpty {
            ContentUnavailableView(
                VelaL10n.r("No Archived Chats"),
                systemImage: "archivebox",
                description: Text(VelaL10n.r("Archived sessions appear here for read-only review and one-tap reopening."))
            )
            .background(colors.canvas.ignoresSafeArea())
        } else {
            List {
                ForEach(chats) { chat in
                    Button {
                        selectedChat = chat
                    } label: {
                        HStack(spacing: 11) {
                            EngineIcon(engine: chat.engine, size: 19, monochrome: true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: chat.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                Text(
                                    verbatim: [
                                        chat.machine ?? VelaL10n.tr("This computer", locale: locale),
                                        chat.spaceName ?? HerdrPathHelpers.shortenedCwd(chat.cwd),
                                    ]
                                    .filter { !$0.isEmpty }
                                    .joined(separator: " · ")
                                )
                                .font(.caption)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(1)
                            }
                            Spacer()
                            Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: Int64(chat.archivedAt), locale: locale))
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
            .refreshable {
                await loadArchivedList()
            }
        }
    }

    private func loadArchivedList() async {
        isLoading = true
        errorMessage = nil
        chats = session.archivedChats
        defer { isLoading = false }
        do {
            let fetched = try await session.listArchivedChats()
            chats = fetched
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

/// Read-only transcript preview for an archived chat (`getArchivedTranscript`,
/// `loadEarlierArchivedTranscript`, `reopenArchivedChat`, `forgetArchivedChat`).
struct ArchivedChatPreviewView: View {
    let chat: HerdrArchivedChat
    let session: BridgeSessionModel
    let onReopened: (HerdrTerminal) -> Void
    let onForgotten: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var transcript: HerdrTranscriptState<ChatMessage>?
    @State private var isLoading = true
    @State private var isLoadingEarlier = false
    @State private var isReopening = false
    @State private var isForgetting = false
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
                ProgressView(VelaL10n.r("Loading transcript…"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if turns.isEmpty {
                ContentUnavailableView(
                    VelaL10n.r("No Transcript Available"),
                    systemImage: "doc.text",
                    description: Text(VelaL10n.r("This archived session has no readable transcript messages."))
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
                                    Text(isLoadingEarlier ? VelaL10n.r("Loading earlier…") : VelaL10n.r("Load earlier messages"))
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
        HStack(spacing: 8) {
            EngineIcon(engine: chat.engine, size: 16, monochrome: true)
            Text(VelaL10n.r("Read-Only"))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(colors.surfaceSubtle, in: Capsule())

            Spacer()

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
                        Text(VelaL10n.r("Reopen"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(colors.onProminent)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(colors.prominentFill, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isReopening || isForgetting)
                .accessibilityIdentifier("archivedReopenButton")
            }

            Button {
                Task { await forget() }
            } label: {
                Image(systemName: "trash")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.blocked)
                    .frame(width: 30, height: 30)
                    .background(colors.blockedSoft, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(isReopening || isForgetting)
            .accessibilityLabel(VelaL10n.r("Forget archived chat"))
            .accessibilityIdentifier("archivedForgetButton")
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

    private func forget() async {
        isForgetting = true
        errorMessage = nil
        defer { isForgetting = false }
        do {
            _ = try await session.forgetArchivedChat(archiveId: chat.id)
            onForgotten(chat.id)
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
