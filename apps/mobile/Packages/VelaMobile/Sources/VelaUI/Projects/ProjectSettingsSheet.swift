#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

public enum ProjectSettingsSectionTab: String, CaseIterable, Sendable, Identifiable {
    case general
    case memory
    case repositories

    public var id: String { rawValue }
}

/// Minimal borderless `Project Settings` sheet (3 sections: `General`, `Memory`, `Repositories`).
/// Anti-regression redlines:
/// - NO nested gray card boxes wrapping every group (thin hairline dividers only)
/// - NO separate `Instructions` tab and NO duplicate `Routines` tab
/// - NEVER calls desktop-only `deleteProject` RPC; surfaces a clear Desktop-only hint instead
public struct ProjectSettingsSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var selectedTab: ProjectSettingsSectionTab = .general
    @State private var nameDraft = ""
    @State private var goalDraft = ""
    @State private var coordEngine: ProjectEngineId = .claude
    @State private var coordModel = ""
    @State private var coordEffort = ""
    @State private var threadEngine: ProjectEngineId = .codex
    @State private var threadModel = ""
    @State private var threadEffort = ""
    @State private var p2pEnabled = true
    @State private var useAccountMemory = true
    @State private var autoSleepIdleThreads = true
    @State private var setupScriptDraft = ""
    @State private var instructionsDraft = ""
    @State private var savedInstructions = ""
    @State private var newRepoPath = ""
    @State private var newRepoMachine = HerdrSpaceSelection.localMachineValue
    @State private var newRepoBranch = "main"
    @State private var showAddRepoRow = false
    @State private var isSaving = false
    @State private var feedbackMessage: String?
    @State private var errorMessage: String?
    @State private var didSeed = false

    public init(session: BridgeSessionModel, projectSlug: String) {
        self.session = session
        self.projectSlug = projectSlug
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var info: ProjectInfoResult? {
        projectsModel.info(for: projectSlug)
    }

    private var project: ProjectRecord? {
        info?.project ?? projectsModel.project(for: projectSlug)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            VStack(spacing: 0) {
                Picker(VelaL10n.r("Project Settings", locale: locale), selection: $selectedTab) {
                    Text(VelaL10n.r("General", locale: locale)).tag(ProjectSettingsSectionTab.general)
                    Text(VelaL10n.r("Memory", locale: locale)).tag(ProjectSettingsSectionTab.memory)
                    Text(VelaL10n.r("Repositories", locale: locale)).tag(ProjectSettingsSectionTab.repositories)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 10)
                .accessibilityIdentifier("projectSettingsTabPicker")

                Divider()

                if let errorMessage {
                    HStack(spacing: 8) {
                        VelaStatusDot(state: .blocked, size: 6)
                        Text(verbatim: errorMessage)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(colors.blocked)
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(colors.blockedSoft)
                } else if let feedbackMessage {
                    HStack(spacing: 8) {
                        VelaStatusDot(state: .live, size: 6)
                        Text(verbatim: feedbackMessage)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(colors.live)
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(colors.liveSoft)
                }

                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        switch selectedTab {
                        case .general:
                            generalSection(colors: colors)
                        case .memory:
                            ProjectSettingsMemorySection(
                                session: session,
                                projectSlug: projectSlug,
                                instructionsDraft: $instructionsDraft,
                                savedInstructions: $savedInstructions,
                                useAccountMemory: $useAccountMemory,
                                feedbackMessage: $feedbackMessage,
                                errorMessage: $errorMessage
                            )
                        case .repositories:
                            repositoriesSection(colors: colors)
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 16)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .background(colors.surface.ignoresSafeArea())
            .navigationTitle(VelaL10n.r("Project Settings", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(VelaL10n.r("Done", locale: locale)) { dismiss() }
                        .accessibilityIdentifier("projectSettingsDoneButton")
                }
            }
            .navigationDestination(for: ProjectMemoryFileSummary.self) { summary in
                ProjectMemoryFileDetailView(
                    session: session,
                    projectSlug: projectSlug,
                    summary: summary
                )
            }
            .task(id: projectSlug) {
                await projectsModel.refreshProjectInfo(slug: projectSlug)
                seedFromCurrentProject()
                await projectsModel.refreshMemory(slug: projectSlug, includeAccount: useAccountMemory)
            }
        }
        .presentationDetents([.large])
        .presentationCornerRadius(36)
        .accessibilityIdentifier("projectSettingsSheet")
    }

    // MARK: - Section 1: General

    private func generalSection(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 10) {
                sectionTitle(VelaL10n.tr("General", locale: locale), colors: colors)

                labeledField(VelaL10n.tr("Name", locale: locale), colors: colors) {
                    TextField(VelaL10n.r("Project name", locale: locale), text: $nameDraft)
                        .font(.subheadline)
                        .padding(10)
                        .background(colors.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                labeledField(VelaL10n.tr("Goal", locale: locale), colors: colors) {
                    VStack(alignment: .trailing, spacing: 4) {
                        TextField(VelaL10n.r("Project goal", locale: locale), text: $goalDraft, axis: .vertical)
                            .font(.subheadline)
                            .lineLimit(3...6)
                            .padding(10)
                            .background(colors.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        Text(verbatim: "\(goalDraft.count) / \(ProjectsHelpers.goalMaxChars)")
                            .font(.caption2.monospaced())
                            .monospacedDigit()
                            .foregroundStyle(colors.inkTertiary)
                    }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 12) {
                sectionTitle(VelaL10n.tr("Models & Engines", locale: locale), colors: colors)

                engineRow(
                    title: VelaL10n.tr("Coordinator", locale: locale),
                    engine: $coordEngine,
                    model: $coordModel,
                    effort: $coordEffort,
                    colors: colors
                )

                engineRow(
                    title: VelaL10n.tr("Default thread", locale: locale),
                    engine: $threadEngine,
                    model: $threadModel,
                    effort: $threadEffort,
                    colors: colors
                )

                let canSaveGeneral = !isSaving && !nameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                Button {
                    Task { await saveGeneralChanges() }
                } label: {
                    Text(VelaL10n.r("Save General Settings", locale: locale))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(colors.onProminent)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(colors.prominentFill, in: Capsule())
                        .opacity(canSaveGeneral ? 1 : 0.45)
                }
                .buttonStyle(.plain)
                .disabled(!canSaveGeneral)
                .accessibilityIdentifier("projectSettingsSaveGeneralButton")
            }

            Divider()

            VStack(alignment: .leading, spacing: 10) {
                sectionTitle(VelaL10n.tr("Project-to-Project Messaging", locale: locale), colors: colors)

                Toggle(
                    isOn: Binding(
                        get: { p2pEnabled },
                        set: { next in
                            p2pEnabled = next
                            Task { await updateP2PEnabled(next) }
                        }
                    )
                ) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(VelaL10n.r("Allow cross-project messaging", locale: locale))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(colors.ink)
                        Text(VelaL10n.r("Disabling revokes all active Always allow bilateral grants for this project.", locale: locale))
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                    }
                }
                .accessibilityIdentifier("projectSettingsP2PToggle")

                if let grants = info?.p2pGrants, !grants.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(VelaL10n.r("Active bilateral grants", locale: locale))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                        ForEach(grants) { grant in
                            let peer = ProjectsHelpers.peerSlug(for: grant, relativeTo: projectSlug)
                            HStack {
                                Text(verbatim: "\(projectSlug) ↔ \(peer)")
                                    .font(.caption.monospaced().weight(.medium))
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                Button(VelaL10n.r("Revoke", locale: locale)) {
                                    Task { await revokeGrant(peerSlug: peer) }
                                }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.blocked)
                                .accessibilityIdentifier("projectSettingsRevokeGrant_\(peer)")
                            }
                            .padding(.vertical, 6)
                            Divider()
                        }
                    }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 12) {
                sectionTitle(VelaL10n.tr("Lifecycle", locale: locale), colors: colors)

                if let project {
                    Button {
                        Task { await toggleArchive(currentlyArchived: project.archived) }
                    } label: {
                        Text(
                            project.archived
                                ? VelaL10n.r("Unarchive project", locale: locale)
                                : VelaL10n.r("Archive project", locale: locale)
                        )
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(colors.canvas, in: Capsule())
                        .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("projectSettingsArchiveButton")
                }

                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "desktopcomputer")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.top, 2)
                    Text(VelaL10n.r("Deleting a project is available on Vela Desktop only so worktree status can be inspected locally before removal.", locale: locale))
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityIdentifier("projectSettingsDesktopOnlyDeleteHint")
            }
        }
    }

    // MARK: - Section 3: Repositories

    private func repositoriesSection(colors: VelaMonoColors) -> some View {
        let repos = project?.repos ?? []

        return VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    sectionTitle(VelaL10n.tr("Connected Repositories", locale: locale), colors: colors)
                    Spacer()
                    Button {
                        withAnimation(.easeInOut(duration: 0.16)) {
                            showAddRepoRow.toggle()
                        }
                    } label: {
                        Label(VelaL10n.r("Add repo", locale: locale), systemImage: "plus")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.ink)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("projectSettingsAddRepoToggle")
                }

                if showAddRepoRow {
                    VStack(alignment: .leading, spacing: 8) {
                        if let machines = session.snapshot?.machines.filter(\.isOnline), !machines.isEmpty {
                            Picker(VelaL10n.r("Machine", locale: locale), selection: $newRepoMachine) {
                                Text(VelaL10n.r("This computer", locale: locale)).tag(HerdrSpaceSelection.localMachineValue)
                                ForEach(machines) { machine in
                                    Text(verbatim: machine.name).tag(machine.name)
                                }
                            }
                            .pickerStyle(.menu)
                            .tint(VelaMonoColors.adaptiveInk)
                        }
                        TextField(VelaL10n.r("Repository path", locale: locale), text: $newRepoPath)
                            .font(.caption.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(9)
                            .background(colors.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        HStack {
                            TextField(VelaL10n.r("Default branch", locale: locale), text: $newRepoBranch)
                                .font(.caption.monospaced())
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(9)
                                .background(colors.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            Button(VelaL10n.r("Add", locale: locale)) {
                                Task { await addRepository() }
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.onProminent)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(colors.prominentFill, in: Capsule())
                            .disabled(newRepoPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                    .padding(.vertical, 4)
                }

                if repos.isEmpty {
                    Text(VelaL10n.r("No connected repositories yet.", locale: locale))
                        .font(.footnote)
                        .foregroundStyle(colors.inkSecondary)
                } else {
                    ForEach(repos) { repo in
                        HStack(spacing: 10) {
                            Image(systemName: "folder")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.inkSecondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: repo.path)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Text(verbatim: repo.defaultBranch)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            Spacer()
                            Text(verbatim: repo.machine.map { "ssh · \($0)" } ?? VelaL10n.tr("local", locale: locale))
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkSecondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(colors.canvas, in: Capsule())
                            Button(role: .destructive) {
                                Task { await removeRepository(id: repo.id) }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.vertical, 6)
                        Divider()
                    }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 12) {
                sectionTitle(VelaL10n.tr("Worktree & Runtime", locale: locale), colors: colors)

                labeledField(VelaL10n.tr("Worktree setup script", locale: locale), colors: colors) {
                    HStack(spacing: 8) {
                        TextField(
                            text: $setupScriptDraft,
                            prompt: Text(verbatim: ProjectsHelpers.defaultWorktreeSetupScript)
                        ) {
                            EmptyView()
                        }
                        .font(.caption.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(10)
                        .background(colors.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .onSubmit {
                            Task { await saveSetupScript() }
                        }

                        if setupScriptDraft.trimmingCharacters(in: .whitespacesAndNewlines) != (project?.worktreeSetupScript ?? "") {
                            Button(VelaL10n.r("Save", locale: locale)) {
                                Task { await saveSetupScript() }
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.onProminent)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(colors.prominentFill, in: Capsule())
                        }
                    }
                }

                Toggle(
                    isOn: Binding(
                        get: { autoSleepIdleThreads },
                        set: { next in
                            let previous = autoSleepIdleThreads
                            autoSleepIdleThreads = next
                            Task { await saveAutoSleep(next, rollbackTo: previous) }
                        }
                    )
                ) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(VelaL10n.r("Auto-sleep idle threads", locale: locale))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(colors.ink)
                        Text(VelaL10n.r("Reclaim PTYs for idle or completed threads and wake them automatically on demand.", locale: locale))
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                    }
                }
                .accessibilityIdentifier("projectSettingsAutoSleepToggle")
            }
        }
    }

    // MARK: - Helpers & Persistence

    private func sectionTitle(_ title: String, colors: VelaMonoColors) -> some View {
        Text(verbatim: title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(colors.ink)
    }

    private func labeledField<Content: View>(
        _ title: String,
        colors: VelaMonoColors,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
            content()
        }
    }

    private func engineRow(
        title: String,
        engine: Binding<ProjectEngineId>,
        model: Binding<String>,
        effort: Binding<String>,
        colors: VelaMonoColors
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(verbatim: title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                Spacer()
                Picker(title, selection: engine) {
                    ForEach(ProjectEngineId.allCases) { item in
                        Text(verbatim: item.displayName).tag(item)
                    }
                }
                .pickerStyle(.menu)
                .tint(VelaMonoColors.adaptiveInk)
            }
            HStack(spacing: 8) {
                TextField(VelaL10n.r("Model (optional)", locale: locale), text: model)
                    .font(.caption.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(8)
                    .background(colors.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                TextField(VelaL10n.r("Effort", locale: locale), text: effort)
                    .font(.caption.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .frame(width: 96)
                    .padding(8)
                    .background(colors.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
    }

    private func seedFromCurrentProject() {
        guard let project else { return }
        if !didSeed {
            didSeed = true
            nameDraft = project.name
            goalDraft = project.goal
            coordEngine = project.engineDefaults.coordinator.engine
            coordModel = project.engineDefaults.coordinator.model ?? ""
            coordEffort = project.engineDefaults.coordinator.effort ?? ""
            threadEngine = project.engineDefaults.defaultThread.engine
            threadModel = project.engineDefaults.defaultThread.model ?? ""
            threadEffort = project.engineDefaults.defaultThread.effort ?? ""
            p2pEnabled = project.p2pEnabled
            useAccountMemory = project.useAccountMemory
            autoSleepIdleThreads = project.autoSleepIdleThreads
            setupScriptDraft = project.worktreeSetupScript
        }
        if let loadedInstructions = info?.instructions {
            let wasClean = instructionsDraft == savedInstructions
            savedInstructions = loadedInstructions
            if wasClean || instructionsDraft.isEmpty {
                instructionsDraft = loadedInstructions
            }
        }
    }

    private func saveGeneralChanges() async {
        let trimmedName = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return }
        isSaving = true
        errorMessage = nil
        feedbackMessage = nil
        defer { isSaving = false }
        let coordTarget = ProjectEngineTarget(
            engine: coordEngine,
            model: nonEmptyTrimmed(coordModel),
            effort: nonEmptyTrimmed(coordEffort)
        )
        let threadTarget = ProjectEngineTarget(
            engine: threadEngine,
            model: nonEmptyTrimmed(threadModel),
            effort: nonEmptyTrimmed(threadEffort)
        )
        do {
            _ = try await projectsModel.updateProject(
                slug: projectSlug,
                patch: ProjectUpdatePatch(
                    name: trimmedName,
                    goal: goalDraft,
                    engineDefaults: ProjectEngineDefaultsPatch(
                        coordinator: coordTarget,
                        defaultThread: threadTarget
                    )
                )
            )
            feedbackMessage = VelaL10n.tr("Saved settings.", locale: locale)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func updateP2PEnabled(_ next: Bool) async {
        errorMessage = nil
        do {
            _ = try await projectsModel.updateProject(slug: projectSlug, patch: ProjectUpdatePatch(p2pEnabled: next))
            await projectsModel.refreshProjectInfo(slug: projectSlug)
        } catch {
            p2pEnabled = !next
            errorMessage = error.localizedDescription
        }
    }

    private func revokeGrant(peerSlug: String) async {
        errorMessage = nil
        do {
            try await projectsModel.revokeP2PGrant(slugA: projectSlug, slugB: peerSlug)
            feedbackMessage = VelaL10n.tr("Revoked cross-project grant.", locale: locale)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func toggleArchive(currentlyArchived: Bool) async {
        errorMessage = nil
        do {
            if currentlyArchived {
                _ = try await projectsModel.unarchiveProject(slug: projectSlug)
            } else {
                _ = try await projectsModel.archiveProject(slug: projectSlug)
            }
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func addRepository() async {
        guard let project else { return }
        let path = newRepoPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return }
        let branch = newRepoBranch.trimmingCharacters(in: .whitespacesAndNewlines)
        let repo = ProjectRepo(
            id: "repo_\(UUID().uuidString.prefix(8).lowercased())",
            path: path,
            machine: newRepoMachine == HerdrSpaceSelection.localMachineValue ? nil : newRepoMachine,
            defaultBranch: branch.isEmpty ? "main" : branch,
            label: nonEmptyTrimmed(HerdrPathHelpers.pathBasename(path))
        )
        do {
            _ = try await projectsModel.updateProject(
                slug: projectSlug,
                patch: ProjectUpdatePatch(repos: project.repos + [repo])
            )
            newRepoPath = ""
            showAddRepoRow = false
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func removeRepository(id: String) async {
        guard let project else { return }
        let updated = project.repos.filter { $0.id != id }
        do {
            _ = try await projectsModel.updateProject(
                slug: projectSlug,
                patch: ProjectUpdatePatch(repos: updated)
            )
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveSetupScript() async {
        errorMessage = nil
        feedbackMessage = nil
        do {
            _ = try await projectsModel.updateProject(
                slug: projectSlug,
                patch: ProjectUpdatePatch(
                    worktreeSetupScript: setupScriptDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                )
            )
            feedbackMessage = VelaL10n.tr("Saved settings.", locale: locale)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveAutoSleep(_ next: Bool, rollbackTo previous: Bool) async {
        errorMessage = nil
        feedbackMessage = nil
        do {
            _ = try await projectsModel.updateProject(
                slug: projectSlug,
                patch: ProjectUpdatePatch(autoSleepIdleThreads: next)
            )
            feedbackMessage = VelaL10n.tr("Saved settings.", locale: locale)
        } catch {
            autoSleepIdleThreads = previous
            errorMessage = error.localizedDescription
        }
    }

    private func nonEmptyTrimmed(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
#endif
