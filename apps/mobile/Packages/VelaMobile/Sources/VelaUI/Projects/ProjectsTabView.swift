#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Navigation routes within the native iOS 26 Projects hierarchy.
public enum ProjectNavRoute: Hashable, Sendable {
    case projectMain(slug: String)
    case projectThread(projectSlug: String, threadId: String)
    case readOnlySession(address: String)
}

/// Dedicated root `PROJECTS` screen: strictly 1 row per Project (folder icon + name + single
/// right Pack A `VelaStatusMark` indicator matching standalone `AGENTS` rows; NEVER flattens
/// threads into the list).
public struct ProjectsTabView: View {
    @Bindable private var session: BridgeSessionModel
    @Binding private var path: NavigationPath
    private let onTapNewAgent: (NewAgentSpacePrefill?) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var showCreateSheet = false
    @State private var settingsSlug: String?
    @State private var actionError: String?

    public init(
        session: BridgeSessionModel,
        path: Binding<NavigationPath>,
        onTapNewAgent: @escaping (NewAgentSpacePrefill?) -> Void
    ) {
        self.session = session
        _path = path
        self.onTapNewAgent = onTapNewAgent
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let rows = projectsModel.visibleProjects

        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let error = projectsModel.projectsError ?? projectsModel.summaryRefreshError {
                        errorBanner(error, colors: colors)
                    }

                    if rows.isEmpty {
                        if projectsModel.isLoadingProjects {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text(VelaL10n.r("Loading projects…", locale: locale))
                                    .font(.subheadline)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 44)
                        } else {
                            emptyProjectsCard(colors: colors)
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text(VelaL10n.tr("Projects", locale: locale).uppercased())
                                    .font(.caption.weight(.bold))
                                    .tracking(0.7)
                                    .foregroundStyle(colors.inkTertiary)
                                Spacer()
                                Text(verbatim: "\(rows.count)")
                                    .font(.caption.monospaced().weight(.semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            .padding(.horizontal, 6)

                            VStack(spacing: 0) {
                                ForEach(Array(rows.enumerated()), id: \.element.id) { index, project in
                                    Button {
                                        path.append(ProjectNavRoute.projectMain(slug: project.slug))
                                    } label: {
                                        ProjectListRow(
                                            project: project,
                                            indicator: projectsModel.indicator(for: project.slug)
                                        )
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        projectContextMenu(for: project)
                                    }
                                    .accessibilityIdentifier("projectRow_\(project.slug)")

                                    if index < rows.count - 1 {
                                        Divider().padding(.leading, 46)
                                    }
                                }
                            }
                            .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 22, style: .continuous)
                                    .stroke(colors.hairline, lineWidth: 0.75)
                            )
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(colors.canvas.ignoresSafeArea())
            .scrollEdgeEffectStyle(.soft, for: .all)
            .refreshable {
                await projectsModel.refreshProjects()
            }
            .navigationTitle(VelaL10n.r("Projects", locale: locale))
            .toolbar {
                if projectsModel.hasArchivedProjects {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                projectsModel.showArchived.toggle()
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: projectsModel.showArchived ? "archivebox.fill" : "archivebox")
                                    .font(.caption.weight(.semibold))
                                Text(
                                    projectsModel.showArchived
                                        ? VelaL10n.r("Archived", locale: locale)
                                        : VelaL10n.r("Active", locale: locale)
                                )
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(colors.ink)
                        }
                        .accessibilityIdentifier("projectsArchiveFilterToggle")
                    }
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showCreateSheet = true
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                    .disabled(!session.connectionStatus.isConnected)
                    .accessibilityLabel(VelaL10n.r("New project", locale: locale))
                    .accessibilityIdentifier("projectsNewProjectButton")
                }
            }
            .navigationDestination(for: ProjectNavRoute.self) { route in
                switch route {
                case .projectMain(let slug):
                    ProjectMainView(
                        session: session,
                        projectSlug: slug,
                        onOpenThread: { threadId in
                            path.append(ProjectNavRoute.projectThread(projectSlug: slug, threadId: threadId))
                        },
                        onOpenReadOnlySession: { address in
                            path.append(ProjectNavRoute.readOnlySession(address: address))
                        },
                        onNewAgentHere: { onTapNewAgent($0) }
                    )
                case .projectThread(let slug, let threadId):
                    ProjectThreadDetailView(
                        session: session,
                        projectSlug: slug,
                        threadId: threadId,
                        onOpenThread: { nextThreadId in
                            path.append(ProjectNavRoute.projectThread(projectSlug: slug, threadId: nextThreadId))
                        },
                        onNewAgentHere: { onTapNewAgent($0) }
                    )
                case .readOnlySession(let address):
                    AgentDetailShellView(
                        session: session,
                        address: address,
                        onNewAgentHere: { onTapNewAgent($0) }
                    )
                }
            }
            .navigationDestination(for: TerminalNavRoute.self) { route in
                AgentDetailShellView(
                    session: session,
                    address: route.address,
                    initialSearchQuery: route.initialSearchQuery,
                    onNewAgentHere: { onTapNewAgent($0) }
                )
            }
            .task(id: session.connectionStatus.isConnected) {
                guard session.connectionStatus.isConnected else { return }
                await projectsModel.refreshProjects()
            }
        }
        .sheet(isPresented: $showCreateSheet) {
            CreateProjectSheet(session: session) { created in
                path.append(ProjectNavRoute.projectMain(slug: created.slug))
            }
        }
        .sheet(
            isPresented: Binding(
                get: { settingsSlug != nil },
                set: { if !$0 { settingsSlug = nil } }
            )
        ) {
            if let slug = settingsSlug {
                ProjectSettingsSheet(session: session, projectSlug: slug)
            }
        }
        .alert(
            VelaL10n.r("Action Failed", locale: locale),
            isPresented: Binding(
                get: { actionError != nil },
                set: { if !$0 { actionError = nil } }
            )
        ) {
            Button(VelaL10n.r("OK", locale: locale)) { actionError = nil }
        } message: {
            Text(verbatim: actionError ?? "")
        }
    }

    @ViewBuilder
    private func projectContextMenu(for project: ProjectRecord) -> some View {
        Button {
            Task {
                do {
                    _ = try await projectsModel.updateProject(
                        slug: project.slug,
                        patch: ProjectUpdatePatch(pinned: !project.pinned)
                    )
                } catch {
                    actionError = error.localizedDescription
                }
            }
        } label: {
            Label(
                project.pinned ? VelaL10n.r("Unpin", locale: locale) : VelaL10n.r("Pin", locale: locale),
                systemImage: project.pinned ? "pin.slash" : "pin"
            )
        }

        Button {
            settingsSlug = project.slug
        } label: {
            Label(VelaL10n.r("Project Settings", locale: locale), systemImage: "gearshape")
        }

        Divider()

        Button {
            Task {
                do {
                    if project.archived {
                        _ = try await projectsModel.unarchiveProject(slug: project.slug)
                    } else {
                        _ = try await projectsModel.archiveProject(slug: project.slug)
                    }
                } catch {
                    actionError = error.localizedDescription
                }
            }
        } label: {
            Label(
                project.archived
                    ? VelaL10n.r("Unarchive Project", locale: locale)
                    : VelaL10n.r("Archive Project", locale: locale),
                systemImage: project.archived ? "tray.and.arrow.up" : "archivebox"
            )
        }
    }

    private func errorBanner(_ message: String, colors: VelaMonoColors) -> some View {
        HStack(alignment: .top, spacing: 8) {
            VelaStatusDot(state: .blocked, size: 7)
                .padding(.top, 5)
            Text(verbatim: message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(colors.blocked)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 6)
            Button(VelaL10n.r("Retry", locale: locale)) {
                Task {
                    if projectsModel.projectsError != nil {
                        await projectsModel.refreshProjects()
                    } else {
                        await projectsModel.refreshProjectSummaries()
                    }
                }
            }
            .font(.caption.weight(.bold))
            .foregroundStyle(colors.ink)
        }
        .padding(12)
        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 0.75)
        )
        .accessibilityIdentifier("projectsErrorBanner")
    }

    private func emptyProjectsCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(
                session.connectionStatus.isConnected
                    ? VelaL10n.r("No Projects Yet", locale: locale)
                    : VelaL10n.r("Host Bridge Offline", locale: locale)
            )
            .font(.headline)
            .foregroundStyle(colors.ink)

            Text(
                session.connectionStatus.isConnected
                    ? VelaL10n.r("Create a Project to coordinate parallel worktree threads, shared memory, and library files across your repos.", locale: locale)
                    : VelaL10n.r("Reconnect to your Host Bridge over Tailscale to access Projects.", locale: locale)
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)

            Button {
                if session.connectionStatus.isConnected {
                    showCreateSheet = true
                } else {
                    session.reconnect()
                }
            } label: {
                Text(
                    session.connectionStatus.isConnected
                        ? VelaL10n.r("New Project", locale: locale)
                        : VelaL10n.r("Reconnect", locale: locale)
                )
                .foregroundStyle(colors.onProminent)
            }
            .buttonStyle(.glassProminent)
            .tint(colors.prominentFill)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }
}

/// Strictly 1 row per Project: folder icon + name + single right Pack A `VelaStatusMark`
/// indicator (`blocked` > `working` > `thinking` > blank when idle) matching standalone `AGENTS`.
public struct ProjectListRow: View {
    public let project: ProjectRecord
    public let indicator: ProjectRowIndicator

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    public init(project: ProjectRecord, indicator: ProjectRowIndicator) {
        self.project = project
        self.indicator = indicator
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        HStack(spacing: 12) {
            Image(systemName: project.archived ? "archivebox" : "folder")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(project.archived ? colors.inkTertiary : colors.inkSecondary)
                .frame(width: 22)

            HStack(spacing: 5) {
                if project.pinned && !project.archived {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 9))
                        .foregroundStyle(colors.inkTertiary)
                }
                Text(verbatim: project.name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(project.archived ? colors.inkSecondary : colors.ink)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            switch indicator {
            case .blocked(let count):
                statusMarkView(
                    state: .blocked,
                    label: count > 0
                        ? VelaL10n.r("\(count) waiting on you", locale: locale)
                        : VelaL10n.r("Needs your attention", locale: locale)
                )

            case .working:
                statusMarkView(
                    state: .working,
                    label: VelaL10n.r("Working", locale: locale)
                )

            case .thinking:
                statusMarkView(
                    state: .thinking,
                    label: VelaL10n.r("Thinking", locale: locale)
                )

            case .idle:
                EmptyView()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .contentShape(Rectangle())
    }

    private func statusMarkView(
        state: HerdrStatusMarkState,
        label: LocalizedStringResource
    ) -> some View {
        VelaStatusMark(state: state, size: 14)
            .background(Color.clear)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            .accessibilityIdentifier("projectRowStatusMark_\(project.slug)")
    }
}
#endif
