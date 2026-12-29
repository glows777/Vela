#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Compact 1-row Mono entry card inside `AgentsTabView` for `Past & Archived` sessions.
/// Tapping opens `ArchivedChatsSheetView` with instant search, workspace grouping, and engine filters.
struct ArchivedChatsShelfCard: View {
    let count: Int
    let onOpen: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        if count > 0 {
            Button(action: onOpen) {
                HStack(spacing: 10) {
                    Image(systemName: "archivebox")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                    Text(VelaL10n.r("Past & Archived", locale: locale))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Text(verbatim: "\(count)")
                        .font(.caption2.monospaced().weight(.bold))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(colors.surfaceSubtle, in: Capsule())
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
            .accessibilityIdentifier("archivedChatsShelfCard")
        }
    }
}

/// Full native iOS 26 sheet listing merged Past external CLI sessions and manually Archived chats
/// (`listArchivedChats`) with native search, engine filter chips, workspace grouping, optimistic
/// `Hide`/`Forget` & `Reopen` with rollback, and read-only transcript preview (`ArchivedChatPreviewView`).
public struct ArchivedChatsSheetView: View {
    let session: BridgeSessionModel
    let initialChat: HerdrArchivedChat?
    let onReopened: (_ terminal: HerdrTerminal) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var chats: [HerdrArchivedChat] = []
    @State private var hasLoadedOnce = false
    @State private var isLoading = false
    @State private var loadErrorMessage: String?
    @State private var actionErrorMessage: String?
    @State private var searchQuery = ""
    @State private var selectedEngine: String?
    @State private var selectedChat: HerdrArchivedChat?
    @State private var reopeningIds: Set<String> = []
    @State private var pendingRemovalIds: Set<String> = []
    @State private var removedUpToLoadSeq: [String: UInt64] = [:]
    @State private var loadSeq: UInt64 = 0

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

    private var availableEngines: [String] {
        HerdrArchivedChatsQuery.availableEngines(in: chats)
    }

    private var workspaceGroups: [HerdrArchivedWorkspaceGroup] {
        HerdrArchivedChatsQuery.groupByWorkspace(
            chats,
            query: searchQuery,
            engine: selectedEngine
        )
    }

    private var hasActiveFilter: Bool {
        !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedEngine != nil
    }

    private var isAwaitingInitialLoad: Bool {
        !hasLoadedOnce && loadErrorMessage == nil && initialChat == nil
    }

    private var inFlightMutationIds: Set<String> {
        pendingRemovalIds.union(reopeningIds)
    }

    private func hideSwipeTint(colors: VelaMonoColors) -> Color {
        colorScheme == .dark
            ? Color(red: 0.275, green: 0.275, blue: 0.306)
            : colors.inkSecondary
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
                            recordConfirmedRemoval(chat.id)
                            chats.removeAll { $0.id == chat.id }
                            reconcileSelectedEngine()
                            dismiss()
                            onReopened(terminal)
                        },
                        onRemoved: { removedId in
                            recordConfirmedRemoval(removedId)
                            chats.removeAll { $0.id == removedId }
                            reconcileSelectedEngine()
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
            .navigationTitle(selectedChat?.title ?? VelaL10n.tr("Past & Archived", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if selectedChat != nil && initialChat == nil {
                        Button(VelaL10n.r("Back", locale: locale)) {
                            selectedChat = nil
                        }
                    } else {
                        Button(VelaL10n.r("Done", locale: locale)) {
                            dismiss()
                        }
                    }
                }
                if selectedChat == nil && ((isLoading && !chats.isEmpty) || !reopeningIds.isEmpty) {
                    ToolbarItem(placement: .topBarTrailing) {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityIdentifier("archivedChatsProgressIndicator")
                    }
                }
            }
        }
        .presentationDetents([.large])
        .presentationCornerRadius(36)
        .task(id: selectedChat == nil) {
            if selectedChat == nil && !hasLoadedOnce {
                await loadArchivedList(isRefresh: false)
            }
        }
        .accessibilityIdentifier("archivedChatsSheet")
    }

    @ViewBuilder
    private func archiveListBody(colors: VelaMonoColors) -> some View {
        if (isLoading || isAwaitingInitialLoad || !reopeningIds.isEmpty) && chats.isEmpty {
            ProgressView(VelaL10n.r("Loading past & archived sessions…", locale: locale))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(colors.canvas.ignoresSafeArea())
        } else if let loadErrorMessage, chats.isEmpty {
            ContentUnavailableView {
                Label(VelaL10n.r("Unable to Load Sessions", locale: locale), systemImage: "archivebox")
            } description: {
                Text(verbatim: loadErrorMessage)
            } actions: {
                Button(VelaL10n.r("Retry", locale: locale)) {
                    Task { await loadArchivedList(isRefresh: true) }
                }
                .buttonStyle(.borderedProminent)
                .tint(colors.prominentFill)
                .foregroundStyle(colors.onProminent)
                .accessibilityIdentifier("archivedChatsRetryButton")
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(colors.canvas.ignoresSafeArea())
        } else if chats.isEmpty {
            ScrollView {
                ContentUnavailableView(
                    VelaL10n.r("No Past or Archived Sessions", locale: locale),
                    systemImage: "archivebox",
                    description: Text(
                        VelaL10n.r(
                            "Discovered CLI sessions and manually archived chats appear here for read-only review and one-tap reopening.",
                            locale: locale
                        )
                    )
                )
                .padding(.top, 48)
            }
            .background(colors.canvas.ignoresSafeArea())
            .refreshable {
                await loadArchivedList(isRefresh: true)
            }
        } else {
            VStack(spacing: 0) {
                if !availableEngines.isEmpty {
                    engineFilterChipBar(colors: colors)
                }

                if let banner = actionErrorMessage ?? loadErrorMessage {
                    inlineErrorBanner(
                        message: banner,
                        canRetryLoad: actionErrorMessage == nil && loadErrorMessage != nil,
                        colors: colors
                    )
                }

                List {
                    ForEach(workspaceGroups) { group in
                        Section {
                            ForEach(group.chats) { chat in
                                archivedChatRow(chat, colors: colors)
                            }
                        } header: {
                            workspaceSectionHeader(group, colors: colors)
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .background(colors.canvas)
                .overlay {
                    if workspaceGroups.isEmpty && hasActiveFilter {
                        ContentUnavailableView {
                            Label(
                                VelaL10n.r("No Matching Past or Archived Sessions", locale: locale),
                                systemImage: "magnifyingglass"
                            )
                        } description: {
                            Text(
                                VelaL10n.r(
                                    "Try a different search term or reset your engine filter.",
                                    locale: locale
                                )
                            )
                        } actions: {
                            Button(VelaL10n.r("Reset filters", locale: locale)) {
                                searchQuery = ""
                                selectedEngine = nil
                            }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("archivedChatsResetFiltersButton")
                        }
                    }
                }
                .refreshable {
                    await loadArchivedList(isRefresh: true)
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .searchable(
                text: $searchQuery,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: VelaL10n.r("Search title, workspace, path, engine…", locale: locale)
            )
        }
    }

    private func engineFilterChipBar(colors: VelaMonoColors) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                engineFilterChip(
                    title: VelaL10n.tr("All", locale: locale),
                    engine: nil,
                    isSelected: selectedEngine == nil,
                    colors: colors
                )
                .accessibilityIdentifier("archivedEngineFilter_all")

                ForEach(availableEngines, id: \.self) { engine in
                    engineFilterChip(
                        title: VelaL10n.engineDisplayName(engine, locale: locale),
                        engine: engine,
                        isSelected: selectedEngine == engine,
                        colors: colors
                    )
                    .accessibilityIdentifier("archivedEngineFilter_\(engine)")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(colors.canvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    private func engineFilterChip(
        title: String,
        engine: String?,
        isSelected: Bool,
        colors: VelaMonoColors
    ) -> some View {
        Button {
            withAnimation(.easeInOut(duration: 0.15)) {
                selectedEngine = engine
            }
        } label: {
            HStack(spacing: 5) {
                if let engine {
                    EngineIcon(engine: engine, size: 13, monochrome: isSelected)
                        .accessibilityHidden(true)
                }
                Text(verbatim: title)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(isSelected ? colors.onProminent : colors.inkSecondary)
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(isSelected ? colors.prominentFill : colors.surface, in: Capsule())
            .overlay(
                Capsule()
                    .stroke(isSelected ? Color.clear : colors.hairline, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private func inlineErrorBanner(
        message: String,
        canRetryLoad: Bool,
        colors: VelaMonoColors
    ) -> some View {
        HStack(spacing: 10) {
            Text(verbatim: message)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.blocked)
                .lineLimit(2)
            Spacer(minLength: 6)
            if canRetryLoad {
                Button(VelaL10n.r("Retry", locale: locale)) {
                    Task { await loadArchivedList(isRefresh: true) }
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.blocked)
                .buttonStyle(.plain)
            } else {
                Button {
                    actionErrorMessage = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(colors.blocked)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(VelaL10n.r("Clear", locale: locale))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.blockedSoft)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    private func workspaceSectionHeader(
        _ group: HerdrArchivedWorkspaceGroup,
        colors: VelaMonoColors
    ) -> some View {
        let displayWorkspace = group.workspaceName.isEmpty
            ? VelaL10n.tr("Other", locale: locale)
            : group.workspaceName

        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: displayWorkspace)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                if let machine = group.machine, !machine.isEmpty {
                    Text(verbatim: machine)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            Text(verbatim: "\(group.chats.count)")
                .font(.caption2.monospaced().weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(colors.inkTertiary)
        }
        .textCase(nil)
    }

    private func archivedChatRow(
        _ chat: HerdrArchivedChat,
        colors: VelaMonoColors
    ) -> some View {
        let removalAction = chat.removalAction
        let removalTitle = VelaL10n.archivedChatRemovalLabel(removalAction, locale: locale)
        let removalIcon = removalAction == .hide ? "eye.slash" : "trash"

        return Button {
            selectedChat = chat
        } label: {
            HStack(spacing: 11) {
                EngineIcon(engine: chat.engine, size: 19, monochrome: true)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(verbatim: chat.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if chat.isPastSession {
                            Text(VelaL10n.r("Past", locale: locale))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.inkSecondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(colors.surfaceSubtle, in: Capsule())
                                .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.5))
                                .accessibilityIdentifier("archivedPastBadge_\(chat.id)")
                        }
                    }

                    let shortPath = HerdrPathHelpers.shortenedCwd(chat.cwd)
                    if !shortPath.isEmpty {
                        Text(verbatim: shortPath)
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 6)

                Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: chat.archivedAt, locale: locale))
                    .font(.caption2.monospaced())
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if removalAction == .hide {
                Button {
                    Task { await removeChatOptimistically(chat) }
                } label: {
                    Label(removalTitle, systemImage: removalIcon)
                }
                .tint(hideSwipeTint(colors: colors))
            } else {
                Button(role: .destructive) {
                    Task { await removeChatOptimistically(chat) }
                } label: {
                    Label(removalTitle, systemImage: removalIcon)
                }
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if chat.canReopen {
                Button {
                    Task { await reopenChatOptimistically(chat) }
                } label: {
                    Label(VelaL10n.r("Reopen", locale: locale), systemImage: "arrow.uturn.backward")
                }
                .tint(colors.live)
            }
        }
        .contextMenu {
            if chat.canReopen {
                Button {
                    Task { await reopenChatOptimistically(chat) }
                } label: {
                    Label(VelaL10n.r("Reopen", locale: locale), systemImage: "arrow.uturn.backward")
                }
            }
            if removalAction == .hide {
                Button {
                    Task { await removeChatOptimistically(chat) }
                } label: {
                    Label(removalTitle, systemImage: removalIcon)
                }
            } else {
                Button(role: .destructive) {
                    Task { await removeChatOptimistically(chat) }
                } label: {
                    Label(removalTitle, systemImage: removalIcon)
                }
            }
        }
        .accessibilityIdentifier("archivedChatRow_\(chat.id)")
        .listRowBackground(colors.surface)
    }

    private func loadArchivedList(isRefresh: Bool) async {
        loadSeq &+= 1
        let seq = loadSeq
        isLoading = true
        loadErrorMessage = nil
        if !isRefresh && chats.isEmpty && !session.archivedChats.isEmpty {
            chats = HerdrArchivedChatsQuery.reconcileFetched(
                session.archivedChats,
                pendingIds: inFlightMutationIds,
                removedUpToSeq: removedUpToLoadSeq,
                fetchSeq: seq
            )
        }
        defer {
            if seq == loadSeq {
                isLoading = false
            }
        }
        do {
            let fetched = try await session.listArchivedChats()
            guard seq == loadSeq else { return }
            chats = HerdrArchivedChatsQuery.reconcileFetched(
                fetched,
                pendingIds: inFlightMutationIds,
                removedUpToSeq: removedUpToLoadSeq,
                fetchSeq: seq
            )
            removedUpToLoadSeq = removedUpToLoadSeq.filter { $0.value >= seq }
            hasLoadedOnce = true
            reconcileSelectedEngine()
        } catch is CancellationError {
            return
        } catch {
            guard seq == loadSeq else { return }
            loadErrorMessage = error.localizedDescription
        }
    }

    private func removeChatOptimistically(_ chat: HerdrArchivedChat) async {
        let mutation = HerdrArchivedChatsQuery.optimisticallyRemove(id: chat.id, from: chats)
        guard let removed = mutation.removed else { return }
        let previousSelectedEngine = selectedEngine
        actionErrorMessage = nil
        pendingRemovalIds.insert(chat.id)
        chats = mutation.updated
        reconcileSelectedEngine()
        defer { pendingRemovalIds.remove(chat.id) }

        do {
            let ok = try await session.forgetArchivedChat(archiveId: chat.id)
            if ok {
                recordConfirmedRemoval(chat.id)
                reconcileSelectedEngine()
            } else {
                chats = HerdrArchivedChatsQuery.rollbackRemoval(
                    removed.chat,
                    originalIndex: removed.index,
                    into: chats
                )
                if selectedEngine == nil {
                    selectedEngine = previousSelectedEngine
                }
                actionErrorMessage = VelaL10n.tr("Could not update session list. Please try again.", locale: locale)
            }
        } catch is CancellationError {
            chats = HerdrArchivedChatsQuery.rollbackRemoval(
                removed.chat,
                originalIndex: removed.index,
                into: chats
            )
            if selectedEngine == nil {
                selectedEngine = previousSelectedEngine
            }
        } catch {
            chats = HerdrArchivedChatsQuery.rollbackRemoval(
                removed.chat,
                originalIndex: removed.index,
                into: chats
            )
            if selectedEngine == nil {
                selectedEngine = previousSelectedEngine
            }
            actionErrorMessage = error.localizedDescription
        }
    }

    private func reopenChatOptimistically(_ chat: HerdrArchivedChat) async {
        let mutation = HerdrArchivedChatsQuery.optimisticallyRemove(id: chat.id, from: chats)
        guard let removed = mutation.removed else { return }
        let previousSelectedEngine = selectedEngine
        actionErrorMessage = nil
        pendingRemovalIds.insert(chat.id)
        chats = mutation.updated
        reconcileSelectedEngine()
        reopeningIds.insert(chat.id)
        defer {
            reopeningIds.remove(chat.id)
            pendingRemovalIds.remove(chat.id)
        }

        do {
            let result = try await session.reopenArchivedChat(archiveId: chat.id)
            switch result {
            case .true(let terminal, _):
                recordConfirmedRemoval(chat.id)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                dismiss()
                onReopened(terminal)
            case .false(let reason):
                chats = HerdrArchivedChatsQuery.rollbackRemoval(
                    removed.chat,
                    originalIndex: removed.index,
                    into: chats
                )
                if selectedEngine == nil {
                    selectedEngine = previousSelectedEngine
                }
                actionErrorMessage = reason
            }
        } catch is CancellationError {
            chats = HerdrArchivedChatsQuery.rollbackRemoval(
                removed.chat,
                originalIndex: removed.index,
                into: chats
            )
            if selectedEngine == nil {
                selectedEngine = previousSelectedEngine
            }
        } catch {
            chats = HerdrArchivedChatsQuery.rollbackRemoval(
                removed.chat,
                originalIndex: removed.index,
                into: chats
            )
            if selectedEngine == nil {
                selectedEngine = previousSelectedEngine
            }
            actionErrorMessage = error.localizedDescription
        }
    }

    private func recordConfirmedRemoval(_ id: String) {
        removedUpToLoadSeq[id] = max(removedUpToLoadSeq[id] ?? 0, loadSeq)
    }

    private func reconcileSelectedEngine() {
        selectedEngine = HerdrArchivedChatsQuery.reconciledSelectedEngine(selectedEngine, for: chats)
    }
}
#endif
