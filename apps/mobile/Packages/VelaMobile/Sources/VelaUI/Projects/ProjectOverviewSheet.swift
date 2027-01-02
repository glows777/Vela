#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

public enum ProjectOverviewTab: String, CaseIterable, Sendable, Identifiable {
    case threads
    case library
    case routines

    public var id: String { rawValue }
}

/// Native iOS 26 Liquid Glass `Overview` sheet (`Threads` | `Library` | `Routines`).
/// Anti-regression redlines:
/// - ZERO `Welcome back` greeting block in `Threads`
/// - 4 collapsible status groups (`Waiting on you`, `Working`, `Ready for review`, `Done` collapsed by default)
/// - Native Todo `○ N/M` pill ONLY when `todoSummary != nil` (ZERO fabricated Todo)
/// - Unified real directory tree in `Library` (`Artifacts/` pinned first, NO Uploaded/Generated split, NO dashed dropzone)
public struct ProjectOverviewSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String
    private let onSelectThread: (String) -> Void
    private let onJumpToMessage: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dismiss) private var dismiss

    @State private var selectedTab: ProjectOverviewTab = .threads
    @State private var selectedDetent: PresentationDetent = .large
    @State private var collapsedStatuses: Set<ProjectThreadStatus> = [.done]
    @State private var searchText = ""
    @State private var showSearchBar = false
    @State private var showSpawnSheet = false
    @State private var showMemorySettingsSheet = false
    @State private var tasksSheetThread: ProjectThreadRef?

    public init(
        session: BridgeSessionModel,
        projectSlug: String,
        onSelectThread: @escaping (String) -> Void,
        onJumpToMessage: ((String) -> Void)? = nil
    ) {
        self.session = session
        self.projectSlug = projectSlug
        self.onSelectThread = onSelectThread
        self.onJumpToMessage = onJumpToMessage
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var project: ProjectRecord? {
        projectsModel.project(for: projectSlug)
    }

    private var threads: [ProjectThreadRef] {
        projectsModel.threads(for: projectSlug)
    }

    private var groups: [ProjectThreadStatusGroup] {
        ProjectsHelpers.groupedThreads(threads, snapshot: session.snapshot, searchQuery: searchText)
    }

    private var pendingDecisions: ProjectPendingDecisions {
        projectsModel.pendingDecisions(for: projectSlug)
    }

    private var decisionHandlers: ProjectInlineActionHandlers {
        .live(session: session, projectSlug: projectSlug, onSelectThread: onSelectThread)
    }

    private var cleanupInspectionKey: String {
        let doneCandidates = threads.filter { thread in
            thread.status == .done
                && thread.worktreeCleanedAt == nil
                && !(thread.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        }
        let parts = doneCandidates.map { thread in
            let state = session.terminal(for: thread.terminalAddress)?.state ?? "none"
            return "\(thread.id):\(thread.updatedAt):\(state)"
        }.sorted()
        return "\(projectSlug)|\(doneCandidates.count)|\(parts.joined(separator: ","))"
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            VStack(spacing: 0) {
                Picker(VelaL10n.r("Overview", locale: locale), selection: $selectedTab) {
                    Text(VelaL10n.r("Threads", locale: locale)).tag(ProjectOverviewTab.threads)
                    Text(VelaL10n.r("Library", locale: locale)).tag(ProjectOverviewTab.library)
                    Text(VelaL10n.r("Routines", locale: locale)).tag(ProjectOverviewTab.routines)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 10)
                .accessibilityIdentifier("projectOverviewTabPicker")

                Divider()

                switch selectedTab {
                case .threads:
                    threadsTabBody(colors: colors)
                case .library:
                    ProjectOverviewLibraryTab(
                        session: session,
                        projectSlug: projectSlug,
                        onOpenSourceThread: { threadId in
                            onSelectThread(threadId)
                        }
                    )
                case .routines:
                    ProjectOverviewRoutinesTab(
                        session: session,
                        projectSlug: projectSlug
                    )
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(VelaL10n.r("Overview", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if selectedTab == .threads {
                        HStack(spacing: 12) {
                            Button {
                                if reduceMotion {
                                    showSearchBar.toggle()
                                    if !showSearchBar { searchText = "" }
                                } else {
                                    withAnimation(.easeInOut(duration: 0.16)) {
                                        showSearchBar.toggle()
                                        if !showSearchBar { searchText = "" }
                                    }
                                }
                            } label: {
                                Image(systemName: "magnifyingglass")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .accessibilityLabel(VelaL10n.r("Search threads", locale: locale))

                            Button {
                                showSpawnSheet = true
                            } label: {
                                Image(systemName: "plus")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .disabled(project == nil || !session.connectionStatus.isConnected)
                            .accessibilityLabel(VelaL10n.r("New thread", locale: locale))
                            .accessibilityIdentifier("overviewNewThreadButton")

                            Menu {
                                ProjectFlushMemoryMenuButton(
                                    session: session,
                                    projectSlug: projectSlug
                                )
                            } label: {
                                Image(systemName: "ellipsis.circle")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .accessibilityLabel(VelaL10n.r("Project actions", locale: locale))
                            .accessibilityIdentifier("overviewMaintenanceMenu")
                        }
                    } else {
                        Button {
                            Task { await refreshActiveTab() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold))
                        }
                        .accessibilityLabel(VelaL10n.r("Refresh", locale: locale))
                    }
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button(VelaL10n.r("Done", locale: locale)) { dismiss() }
                        .accessibilityIdentifier("projectOverviewDoneButton")
                }
            }
        }
        .presentationDetents([.medium, .large], selection: $selectedDetent)
        .presentationCornerRadius(36)
        .presentationDragIndicator(.visible)
        .task(id: projectSlug) {
            await projectsModel.refreshProjectInfo(slug: projectSlug)
        }
        .task(id: cleanupInspectionKey) {
            await projectsModel.refreshCleanableLandedWorktrees(slug: projectSlug)
        }
        .sheet(isPresented: $showSpawnSheet) {
            if let project {
                ProjectSpawnThreadSheet(session: session, project: project) { spawned in
                    onSelectThread(spawned.id)
                }
            }
        }
        .sheet(isPresented: $showMemorySettingsSheet) {
            ProjectSettingsSheet(session: session, projectSlug: projectSlug, initialTab: .memory)
        }
        .sheet(item: $tasksSheetThread) { thread in
            if let todo = projectsModel.todoSummary(for: thread.id) {
                ProjectThreadTasksSheet(threadTitle: thread.title, todo: todo)
            }
        }
        .accessibilityIdentifier("projectOverviewSheet")
    }

    // MARK: - Threads Tab (4 Collapsible Status Groups, Zero Greeting Block)

    private func threadsTabBody(colors: VelaMonoColors) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if showSearchBar {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(colors.inkTertiary)
                        TextField(VelaL10n.r("Filter threads…", locale: locale), text: $searchText)
                            .font(.subheadline)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        if !searchText.isEmpty {
                            Button {
                                searchText = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .velaMonoCard(colors: colors, cornerRadius: 12)
                }

                if let error = projectsModel.activeProjectError {
                    VelaErrorBanner(message: error, layout: .compactCard)
                }

                ProjectFlushMemoryFeedbackBanner(session: session, projectSlug: projectSlug)

                ProjectOverviewWorktreeCleanupBanner(session: session, projectSlug: projectSlug)

                if let activeWork = projectsModel.activeWork(for: projectSlug) {
                    ProjectOverviewActiveWorkCard(activeWork: activeWork) {
                        showMemorySettingsSheet = true
                    }
                } else if let activeWorkError = projectsModel.info(for: projectSlug)?.activeWorkError {
                    VelaErrorBanner(message: activeWorkError, layout: .compactCard)
                }

                if !pendingDecisions.isEmpty && searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    ProjectPendingDecisionsSection(
                        decisions: pendingDecisions,
                        handlers: decisionHandlers,
                        isDecisionSubmitting: {
                            projectsModel.isSubmittingDecision(slug: projectSlug, messageId: $0)
                        },
                        decisionDisabled: !session.connectionStatus.isConnected,
                        onSubmitDecision: { messageId, selections in
                            _ = try await projectsModel.submitDecision(
                                slug: projectSlug,
                                messageId: messageId,
                                selections: selections
                            )
                        },
                        onJumpToMessage: { messageId in
                            dismiss()
                            onJumpToMessage?(messageId)
                        },
                        onSelectThread: onSelectThread
                    )
                }

                if threads.isEmpty && !projectsModel.isLoadingActiveProject {
                    VelaEmptyStateCard(
                        title: VelaL10n.r("No Threads Yet", locale: locale),
                        message: VelaL10n.r("Ask the Main Coordinator to propose threads, or tap + to start an isolated worktree thread.", locale: locale),
                        cornerRadius: 16,
                        padding: 14,
                        compactTypography: true
                    )
                } else {
                    ForEach(groups) { group in
                        if !group.threads.isEmpty {
                            threadStatusGroupView(group, colors: colors)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .refreshable {
            await projectsModel.refreshProjectInfo(slug: projectSlug)
            await projectsModel.refreshCleanableLandedWorktrees(slug: projectSlug)
        }
    }

    private func threadStatusGroupView(
        _ group: ProjectThreadStatusGroup,
        colors: VelaMonoColors
    ) -> some View {
        let isCollapsed = collapsedStatuses.contains(group.status)
        let isWaiting = group.status == .waitingHuman

        return VStack(spacing: 0) {
            Button {
                let toggleGroup = {
                    if isCollapsed {
                        collapsedStatuses.remove(group.status)
                    } else {
                        collapsedStatuses.insert(group.status)
                    }
                }
                if reduceMotion {
                    toggleGroup()
                } else {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        toggleGroup()
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(isWaiting ? colors.blocked : colors.inkTertiary)
                        .frame(width: 12)

                    Text(verbatim: VelaL10n.projectThreadStatusGroupLabel(group.status, locale: locale))
                        .font(.caption.weight(.bold))
                        .foregroundStyle(isWaiting ? colors.blocked : colors.inkSecondary)

                    Spacer()

                    Text(verbatim: "\(group.threads.count)")
                        .font(.caption2.monospaced().weight(.bold))
                        .monospacedDigit()
                        .foregroundStyle(isWaiting ? colors.blocked : colors.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(isWaiting ? colors.blockedSoft : colors.surfaceSubtle)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("threadStatusGroup_\(group.status.rawValue)")

            if !isCollapsed {
                Divider()
                ForEach(Array(group.threads.enumerated()), id: \.element.id) { index, thread in
                    threadRow(thread, colors: colors)
                    if index < group.threads.count - 1 {
                        Divider().padding(.leading, 44)
                    }
                }
            }
        }
        .velaMonoCard(
            colors: colors,
            cornerRadius: 16,
            border: isWaiting ? colors.blockedRing : colors.hairline,
            clipped: true
        )
    }

    private func threadRow(_ thread: ProjectThreadRef, colors: VelaMonoColors) -> some View {
        let liveTerminal = session.terminal(for: thread.terminalAddress)
        let currentStep = currentStepSummary(for: thread, terminal: liveTerminal)
        let statusMark = ProjectsHelpers.threadStatusMark(for: thread, snapshot: session.snapshot)
        let todo = projectsModel.todoSummary(for: thread.id)
        let todoText = ProjectsHelpers.todoPillLabel(for: todo)
        let prInfo = projectsModel.prInfo(for: thread.id)
        let relTime = VelaL10n.formatRelativeTime(timestampMs: thread.updatedAt, locale: locale)

        return HStack(spacing: 10) {
            Button {
                onSelectThread(thread.id)
            } label: {
                HStack(spacing: 10) {
                    EngineIcon(engine: thread.engine.rawValue, size: 18)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: thread.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)

                        if let currentStep, !currentStep.isEmpty {
                            Text(verbatim: currentStep)
                                .font(.caption)
                                .foregroundStyle(
                                    thread.status == .waitingHuman ? colors.blocked : colors.inkSecondary
                                )
                                .lineLimit(1)
                        }
                    }

                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: 6) {
                if let todoText {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        tasksSheetThread = thread
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "circle")
                                .font(.system(size: 8, weight: .bold))
                            Text(verbatim: todoText)
                                .font(.caption2.monospaced().weight(.semibold))
                                .monospacedDigit()
                        }
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .velaCapsulePill(fill: colors.surfaceSubtle, border: colors.hairlineStrong, lineWidth: 0.5)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(VelaL10n.r("Tasks \(todoText)", locale: locale))
                    .accessibilityIdentifier("threadTodoPill_\(thread.id)")
                }

                if let prInfo {
                    prBadge(prInfo, colors: colors)
                }

                if let statusMark {
                    VelaStatusMark(state: statusMark.statusMarkState, size: 13)
                }

                Text(verbatim: relTime)
                    .font(.caption2.monospaced())
                    .foregroundStyle(colors.inkTertiary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .accessibilityIdentifier("projectThreadRow_\(thread.id)")
    }

    private func prBadge(_ pr: HerdrWorktreePrInfo, colors: VelaMonoColors) -> some View {
        let dotColor: Color = switch pr.ci {
        case .passing: colors.live
        case .failing: colors.blocked
        case .pending: colors.running
        case .none: colors.inkTertiary
        }

        return HStack(spacing: 4) {
            Circle()
                .fill(dotColor)
                .frame(width: 5.5, height: 5.5)
            Text(verbatim: "#\(pr.number)")
                .font(.caption2.monospaced().weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(colors.inkSecondary)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2.5)
        .background(colors.surfaceSubtle, in: Capsule())
        .accessibilityIdentifier("threadPrBadge_\(pr.number)")
    }

    private func currentStepSummary(for thread: ProjectThreadRef, terminal: HerdrTerminal?) -> String? {
        if let msg = terminal?.status?.msg?.trimmingCharacters(in: .whitespacesAndNewlines), !msg.isEmpty {
            return msg
        }
        if let branch = thread.branch, !branch.isEmpty {
            return branch
        }
        return nil
    }

    private func refreshActiveTab() async {
        switch selectedTab {
        case .threads:
            await projectsModel.refreshProjectInfo(slug: projectSlug)
        case .library:
            await projectsModel.refreshLibrary(slug: projectSlug)
        case .routines:
            await projectsModel.refreshRoutines(slug: projectSlug)
        }
    }
}

/// Clean Tasks sheet triggered ONLY when a thread carries real harness-emitted `todoSummary`.
public struct ProjectThreadTasksSheet: View {
    public let threadTitle: String
    public let todo: ProjectThreadTodoSummary

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    public init(threadTitle: String, todo: ProjectThreadTodoSummary) {
        self.threadTitle = threadTitle
        self.todo = todo
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
                Section {
                    ForEach(Array(todo.items.enumerated()), id: \.offset) { _, item in
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: iconName(for: item.status))
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(iconColor(for: item.status, colors: colors))
                                .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: item.text)
                                    .font(.subheadline)
                                    .foregroundStyle(item.status == .completed ? colors.inkSecondary : colors.ink)
                                    .strikethrough(item.status == .completed)
                                if item.status == .inProgress,
                                    let active = item.activeForm, !active.isEmpty, active != item.text
                                {
                                    Text(verbatim: active)
                                        .font(.caption)
                                        .foregroundStyle(colors.live)
                                }
                            }
                        }
                        .padding(.vertical, 2)
                    }
                } header: {
                    Text(VelaL10n.r("\(todo.completed) of \(todo.total) completed", locale: locale))
                }
            }
            .navigationTitle(threadTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(VelaL10n.r("Done", locale: locale)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
        .accessibilityIdentifier("projectThreadTasksSheet")
    }

    private func iconName(for status: ProjectThreadTodoStatus) -> String {
        switch status {
        case .completed: "checkmark.circle.fill"
        case .inProgress: "record.circle"
        case .pending: "circle"
        }
    }

    private func iconColor(for status: ProjectThreadTodoStatus, colors: VelaMonoColors) -> Color {
        switch status {
        case .completed: colors.live
        case .inProgress: colors.ink
        case .pending: colors.inkTertiary
        }
    }
}
#endif
