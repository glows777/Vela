#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Create Project Sheet (`+` in Projects list)

public struct CreateProjectSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let onCreated: (ProjectRecord) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var repoPath = ""
    @State private var selectedMachine = HerdrSpaceSelection.localMachineValue
    @State private var defaultBranch = "main"
    @State private var goal = ""
    @State private var isCreating = false
    @State private var errorMessage: String?

    public init(
        session: BridgeSessionModel,
        onCreated: @escaping (ProjectRecord) -> Void
    ) {
        self.session = session
        self.onCreated = onCreated
    }

    private var machineOptions: [(value: String, label: String)] {
        var list: [(String, String)] = [
            (HerdrSpaceSelection.localMachineValue, VelaL10n.tr("This computer", locale: locale)),
        ]
        for machine in session.snapshot?.machines ?? [] where machine.isOnline {
            list.append((machine.name, machine.name))
        }
        return list
    }

    private var canCreate: Bool {
        !isCreating
            && session.connectionStatus.isConnected
            && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !repoPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section(VelaL10n.r("Project", locale: locale)) {
                    TextField(VelaL10n.r("Project name", locale: locale), text: $name)
                        .accessibilityIdentifier("createProjectNameField")
                    TextField(VelaL10n.r("Goal (optional)", locale: locale), text: $goal, axis: .vertical)
                        .lineLimit(2...4)
                        .accessibilityIdentifier("createProjectGoalField")
                }

                Section(VelaL10n.r("Repository", locale: locale)) {
                    if machineOptions.count > 1 {
                        Picker(VelaL10n.r("Machine", locale: locale), selection: $selectedMachine) {
                            ForEach(machineOptions, id: \.value) { opt in
                                Text(verbatim: opt.label).tag(opt.value)
                            }
                        }
                    }

                    TextField(VelaL10n.r("Repository path (e.g. /Users/you/repo)", locale: locale), text: $repoPath)
                        .font(.callout.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("createProjectRepoPathField")

                    TextField(VelaL10n.r("Default branch", locale: locale), text: $defaultBranch)
                        .font(.callout.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("New Project", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel", locale: locale)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await create() }
                    } label: {
                        if isCreating {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(VelaL10n.r("Create", locale: locale))
                        }
                    }
                    .disabled(!canCreate)
                    .accessibilityIdentifier("createProjectSubmitButton")
                }
            }
        }
        .presentationCornerRadius(36)
    }

    private func create() async {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPath = repoPath.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedBranch = defaultBranch.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedGoal = goal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty, !trimmedPath.isEmpty else { return }

        isCreating = true
        errorMessage = nil
        defer { isCreating = false }

        let machine: String? = selectedMachine == HerdrSpaceSelection.localMachineValue ? nil : selectedMachine
        let baseName = HerdrPathHelpers.pathBasename(trimmedPath)
        let repo = ProjectRepo(
            id: "repo_\(UUID().uuidString.prefix(8).lowercased())",
            path: trimmedPath,
            machine: machine,
            defaultBranch: trimmedBranch.isEmpty ? "main" : trimmedBranch,
            label: baseName.isEmpty ? nil : baseName
        )

        do {
            let created = try await session.projects.createProject(
                name: trimmedName,
                goal: trimmedGoal.isEmpty ? nil : trimmedGoal,
                repos: [repo]
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
            onCreated(created)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Move to Project Sheet (`adoptTerminal` from standalone AGENTS)

public struct MoveToProjectSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let terminal: HerdrTerminal
    private let onAdopted: ((ProjectAdoptTerminalResult) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var selectedSlug = ""
    @State private var customTitle = ""
    @State private var isAdopting = false
    @State private var errorMessage: String?

    public init(
        session: BridgeSessionModel,
        terminal: HerdrTerminal,
        onAdopted: ((ProjectAdoptTerminalResult) -> Void)? = nil
    ) {
        self.session = session
        self.terminal = terminal
        self.onAdopted = onAdopted
    }

    private var projects: [ProjectRecord] {
        session.projects.activeProjects
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let terminalTitle = HerdrSidebarQueries.displayTitle(for: terminal, in: session.snapshot)

        NavigationStack {
            Form {
                Section(VelaL10n.r("Session", locale: locale)) {
                    HStack(spacing: 10) {
                        EngineIcon(engine: terminal.normalizedEngine, size: 18)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: terminalTitle)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(colors.ink)
                            Text(verbatim: HerdrPathHelpers.shortenedCwd(terminal.foreground?.cwd ?? terminal.cwd))
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }
                    TextField(VelaL10n.r("Thread title (optional)", locale: locale), text: $customTitle)
                }

                Section(VelaL10n.r("Destination Project", locale: locale)) {
                    if projects.isEmpty {
                        Text(VelaL10n.r("No active projects available. Create a Project first.", locale: locale))
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    } else {
                        ForEach(projects) { project in
                            Button {
                                selectedSlug = project.slug
                            } label: {
                                HStack {
                                    Image(systemName: "folder")
                                        .foregroundStyle(colors.inkSecondary)
                                    Text(verbatim: project.name)
                                        .foregroundStyle(colors.ink)
                                    Spacer()
                                    if selectedSlug == project.slug {
                                        Image(systemName: "checkmark")
                                            .font(.caption.weight(.bold))
                                            .foregroundStyle(colors.live)
                                    }
                                }
                            }
                            .accessibilityIdentifier("moveToProjectOption_\(project.slug)")
                        }
                    }
                }

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Move to Project", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel", locale: locale)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await adopt() }
                    } label: {
                        if isAdopting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(VelaL10n.r("Move", locale: locale))
                        }
                    }
                    .disabled(isAdopting || selectedSlug.isEmpty)
                    .accessibilityIdentifier("moveToProjectConfirmButton")
                }
            }
            .task {
                if projects.isEmpty {
                    await session.projects.refreshProjects()
                }
                if selectedSlug.isEmpty, let first = session.projects.activeProjects.first {
                    selectedSlug = first.slug
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
    }

    private func adopt() async {
        guard !selectedSlug.isEmpty else { return }
        isAdopting = true
        errorMessage = nil
        defer { isAdopting = false }
        let title = customTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let res = try await session.projects.adoptTerminal(
                slug: selectedSlug,
                terminalAddress: terminal.address,
                title: title.isEmpty ? nil : title
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
            onAdopted?(res)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Handoff Main Sheet

public struct ProjectHandoffSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let project: ProjectRecord

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var selectedEngine: ProjectEngineId
    @State private var reason = ""
    @State private var isHandingOff = false
    @State private var errorMessage: String?

    public init(session: BridgeSessionModel, project: ProjectRecord) {
        self.session = session
        self.project = project
        _selectedEngine = State(initialValue: project.engineDefaults.coordinator.engine)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section(VelaL10n.r("New Main Coordinator", locale: locale)) {
                    Picker(VelaL10n.r("Engine", locale: locale), selection: $selectedEngine) {
                        ForEach(ProjectEngineId.allCases) { engine in
                            Text(verbatim: engine.displayName).tag(engine)
                        }
                    }
                    TextField(VelaL10n.r("Handoff reason (optional)", locale: locale), text: $reason)
                }

                Section {
                    Text(VelaL10n.r("Starts a clean Main Coordinator backed by project memory and channel history while preserving the previous Main session as read-only history.", locale: locale))
                        .font(.footnote)
                        .foregroundStyle(colors.inkSecondary)
                }

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Handoff Main", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel", locale: locale)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await performHandoff() }
                    } label: {
                        if isHandingOff {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(VelaL10n.r("Handoff", locale: locale))
                        }
                    }
                    .disabled(isHandingOff)
                    .accessibilityIdentifier("projectHandoffConfirmButton")
                }
            }
        }
        .presentationDetents([.medium])
        .presentationCornerRadius(36)
    }

    private func performHandoff() async {
        isHandingOff = true
        errorMessage = nil
        defer { isHandingOff = false }
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            _ = try await session.projects.handoffMain(
                slug: project.slug,
                engine: selectedEngine,
                reason: trimmed.isEmpty ? nil : trimmed
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Cross-Project Message Sheet (`Message another project…`)

public struct ProjectP2PComposeSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let fromProjectSlug: String

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var targetSlug = ""
    @State private var mode: ProjectP2PMessageMode = .notify
    @State private var bodyText = ""
    @State private var isSending = false
    @State private var resultBanner: String?
    @State private var errorMessage: String?

    public init(session: BridgeSessionModel, fromProjectSlug: String) {
        self.session = session
        self.fromProjectSlug = fromProjectSlug
    }

    private var targetProjects: [ProjectRecord] {
        session.projects.activeProjects.filter { $0.slug != fromProjectSlug }
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section(VelaL10n.r("Target Project", locale: locale)) {
                    if targetProjects.isEmpty {
                        Text(VelaL10n.r("No other active projects available.", locale: locale))
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    } else {
                        Picker(VelaL10n.r("Project", locale: locale), selection: $targetSlug) {
                            ForEach(targetProjects) { project in
                                Text(verbatim: project.name).tag(project.slug)
                            }
                        }
                    }

                    Picker(VelaL10n.r("Mode", locale: locale), selection: $mode) {
                        Text(VelaL10n.r("Notify", locale: locale)).tag(ProjectP2PMessageMode.notify)
                        Text(VelaL10n.r("Ask", locale: locale)).tag(ProjectP2PMessageMode.ask)
                    }
                    .pickerStyle(.segmented)
                }

                Section(VelaL10n.r("Message", locale: locale)) {
                    TextField(VelaL10n.r("Write a message to the target project…", locale: locale), text: $bodyText, axis: .vertical)
                        .lineLimit(3...8)
                        .accessibilityIdentifier("p2pComposeMessageField")
                }

                if let resultBanner {
                    Section {
                        Text(verbatim: resultBanner)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.live)
                    }
                }

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Message Project", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Close", locale: locale)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await send() }
                    } label: {
                        if isSending {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(VelaL10n.r("Send", locale: locale))
                        }
                    }
                    .disabled(isSending || targetSlug.isEmpty || bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("p2pComposeSendButton")
                }
            }
            .onAppear {
                if targetSlug.isEmpty, let first = targetProjects.first {
                    targetSlug = first.slug
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
    }

    private func send() async {
        let trimmed = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !targetSlug.isEmpty, !trimmed.isEmpty else { return }
        isSending = true
        errorMessage = nil
        resultBanner = nil
        defer { isSending = false }

        do {
            let receipt: ProjectP2PDeliveryReceipt
            if mode == .ask {
                receipt = try await session.sendProjectP2PAsk(fromSlug: fromProjectSlug, toSlug: targetSlug, body: trimmed)
            } else {
                receipt = try await session.sendProjectP2PNotify(fromSlug: fromProjectSlug, toSlug: targetSlug, body: trimmed)
            }
            session.projects.apply(.p2pMessageDelivered(receipt: receipt))
            if receipt.status == .pendingApproval {
                resultBanner = VelaL10n.tr("Awaiting cross-project approval.", locale: locale)
            } else if let reply = receipt.reply, !reply.isEmpty {
                resultBanner = reply
            } else {
                resultBanner = VelaL10n.tr("Delivered to target project.", locale: locale)
            }
            bodyText = ""
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Spawn New Thread Sheet (`+` in Overview > Threads)

public struct ProjectSpawnThreadSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let project: ProjectRecord
    private let onSpawned: (ProjectThreadRef) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var title = ""
    @State private var prompt = ""
    @State private var selectedEngine: ProjectEngineId
    @State private var selectedRepoId: String
    @State private var branchName = ""
    @State private var isSpawning = false
    @State private var errorMessage: String?

    public init(
        session: BridgeSessionModel,
        project: ProjectRecord,
        onSpawned: @escaping (ProjectThreadRef) -> Void
    ) {
        self.session = session
        self.project = project
        self.onSpawned = onSpawned
        _selectedEngine = State(initialValue: project.engineDefaults.defaultThread.engine)
        _selectedRepoId = State(initialValue: project.repos.first?.id ?? "")
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section(VelaL10n.r("Thread", locale: locale)) {
                    TextField(VelaL10n.r("Thread title", locale: locale), text: $title)
                        .accessibilityIdentifier("spawnThreadTitleField")
                    TextField(VelaL10n.r("Initial prompt (optional)", locale: locale), text: $prompt, axis: .vertical)
                        .lineLimit(2...5)
                }

                Section(VelaL10n.r("Runtime", locale: locale)) {
                    Picker(VelaL10n.r("Engine", locale: locale), selection: $selectedEngine) {
                        ForEach(ProjectEngineId.allCases) { engine in
                            Text(verbatim: engine.displayName).tag(engine)
                        }
                    }

                    if !project.repos.isEmpty {
                        Picker(VelaL10n.r("Repository", locale: locale), selection: $selectedRepoId) {
                            ForEach(project.repos) { repo in
                                Text(verbatim: ProjectsHelpers.formatRepoShortLabel(repo)).tag(repo.id)
                            }
                        }
                    }

                    TextField(VelaL10n.r("Branch name (optional)", locale: locale), text: $branchName)
                        .font(.callout.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("New Thread", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel", locale: locale)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await spawn() }
                    } label: {
                        if isSpawning {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(VelaL10n.r("Start", locale: locale))
                        }
                    }
                    .disabled(isSpawning || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("spawnThreadStartButton")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
    }

    private func spawn() async {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else { return }
        isSpawning = true
        errorMessage = nil
        defer { isSpawning = false }

        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedBranch = branchName.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let res = try await session.projects.spawnThread(
                slug: project.slug,
                title: trimmedTitle,
                repoId: selectedRepoId.isEmpty ? nil : selectedRepoId,
                branchName: trimmedBranch.isEmpty ? nil : trimmedBranch,
                engineOverride: ProjectEngineTargetPatch(engine: selectedEngine),
                initialPrompt: trimmedPrompt.isEmpty ? nil : trimmedPrompt
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
            onSpawned(res.thread)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
