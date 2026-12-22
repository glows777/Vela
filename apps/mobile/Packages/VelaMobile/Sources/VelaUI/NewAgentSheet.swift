#if os(iOS)
import SwiftUI
import VelaProtocol

/// Native iOS 26 Concentric Liquid Glass sheet for spawning a new local or remote
/// AI agent (`claude`, `codex`, `pi`, `agy`, `vela`) or workspace shell (`zsh`).
public struct NewAgentSheet: View {
    @Bindable private var session: BridgeSessionModel
    private let prefill: NewAgentSpacePrefill?
    private let activeAgentAddress: String?
    private let onCreated: (HerdrTerminal) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    @State private var selectedSpaceKey: String = HerdrSpaceSelection.customSpaceValue
    @State private var customMachine: String = HerdrSpaceSelection.localMachineValue
    @State private var customFolder: String = ""
    @State private var selectedEngine: EngineIconKind = .claude
    @State private var bypassPermissions: Bool = true
    @State private var sessionName: String = ""
    @State private var initialPrompt: String = ""
    @State private var isLaunching: Bool = false
    @State private var errorMessage: String?

    private static let selectableEngines: [EngineIconKind] = [
        .claude, .codex, .pi, .agy, .vela, .shell,
    ]

    public init(
        session: BridgeSessionModel,
        prefill: NewAgentSpacePrefill? = nil,
        activeAgentAddress: String? = nil,
        onCreated: @escaping (HerdrTerminal) -> Void
    ) {
        self.session = session
        self.prefill = prefill
        self.activeAgentAddress = activeAgentAddress
        self.onCreated = onCreated
    }

    private var spaces: [NewAgentSpaceOption] {
        guard let snapshot = session.snapshot else { return [] }
        return HerdrSpaceSelection.collectSpaces(from: snapshot)
    }

    private var groupedSpaces: [(machineLabel: String, options: [NewAgentSpaceOption])] {
        var order: [String] = []
        var byLabel: [String: [NewAgentSpaceOption]] = [:]
        for option in spaces {
            let displayMachine = option.machine ?? VelaL10n.tr("This computer")
            if byLabel[displayMachine] == nil {
                order.append(displayMachine)
            }
            byLabel[displayMachine, default: []].append(option)
        }
        return order.map { ($0, byLabel[$0] ?? []) }
    }

    private var selectedOption: NewAgentSpaceOption? {
        spaces.first { $0.key == selectedSpaceKey }
    }

    private var connectedMachines: [(value: String, label: String)] {
        var list: [(String, String)] = [(HerdrSpaceSelection.localMachineValue, VelaL10n.tr("This computer"))]
        for machine in session.snapshot?.machines ?? [] where machine.state == "connected" {
            list.append((machine.name, machine.name))
        }
        return list
    }

    private var engineCommand: String {
        selectedEngine == .shell ? "zsh" : selectedEngine.rawValue
    }

    private var canLaunch: Bool {
        !isLaunching && session.connectionStatus.isConnected
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    enginePickerSection(colors: colors)
                    spacePickerSection(colors: colors)

                    if HerdrLaunchAgentIntent.supportsBypassPermissions(agent: engineCommand) {
                        bypassPermissionsCard(colors: colors)
                    }

                    if selectedEngine != .shell {
                        optionalPromptCard(colors: colors)
                    }

                    if let errorMessage {
                        HStack(alignment: .top, spacing: 8) {
                            VelaStatusDot(state: .blocked, size: 7)
                                .padding(.top, 5)
                            Text(errorMessage)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(colors.blocked)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 20)
            }
            .background(colors.canvas.ignoresSafeArea())
            .scrollDismissesKeyboard(.interactively)
            .scrollEdgeEffectStyle(.soft, for: .all)
            .safeAreaInset(edge: .bottom) {
                launchButton(colors: colors)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                    .padding(.bottom, 12)
            }
            .navigationTitle(VelaL10n.r("New Agent"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel")) { dismiss() }
                }
            }
            .onAppear {
                seedInitialSelection()
            }
        }
        .presentationCornerRadius(36)
    }

    private func enginePickerSection(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption(VelaL10n.tr("Engine"), colors: colors)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 102), spacing: 8)], spacing: 8) {
                ForEach(Self.selectableEngines) { engine in
                    let isSelected = selectedEngine == engine
                    Button {
                        selectedEngine = engine
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    } label: {
                        HStack(spacing: 8) {
                            EngineIcon(kind: engine, size: 18)
                            Text(engine.displayName)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(isSelected ? colors.onProminent : colors.ink)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                        }
                        .frame(maxWidth: .infinity, minHeight: 42)
                        .padding(.horizontal, 10)
                        .background(
                            isSelected ? colors.prominentFill : colors.surface,
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .stroke(isSelected ? Color.clear : colors.hairline, lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("newAgentEngine_\(engine.rawValue)")
                }
            }
        }
    }

    private func spacePickerSection(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionCaption(VelaL10n.tr("Machine & Space"), colors: colors)

            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(VelaL10n.r("Space"))
                        .font(.subheadline.weight(.medium))
                    Spacer()
                    Picker(VelaL10n.r("Space"), selection: $selectedSpaceKey) {
                        ForEach(groupedSpaces, id: \.machineLabel) { group in
                            Section(group.machineLabel) {
                                ForEach(group.options) { option in
                                    Text(option.empty ? VelaL10n.tr("\(option.name) (idle)") : option.name)
                                        .tag(option.key)
                                }
                            }
                        }
                        Section(VelaL10n.r("Custom")) {
                            Text(VelaL10n.r("New space (custom folder)"))
                                .tag(HerdrSpaceSelection.customSpaceValue)
                        }
                    }
                    .pickerStyle(.menu)
                    .tint(colors.ink)
                    .accessibilityIdentifier("newAgentSpacePicker")
                }

                if let option = selectedOption {
                    HStack(spacing: 6) {
                        VelaStatusDot(state: .live, size: 6)
                        Text(option.machine ?? VelaL10n.tr("This computer"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                        if let folder = option.folder, !folder.isEmpty {
                            Text(verbatim: "· \(HerdrPathHelpers.shortenedCwd(folder))")
                                .font(.caption.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                                .lineLimit(1)
                        }
                    }
                } else {
                    Divider()
                    HStack {
                        Text(VelaL10n.r("Machine"))
                            .font(.subheadline.weight(.medium))
                        Spacer()
                        Picker(VelaL10n.r("Machine"), selection: $customMachine) {
                            ForEach(connectedMachines, id: \.value) { item in
                                Text(item.label).tag(item.value)
                            }
                        }
                        .pickerStyle(.menu)
                        .tint(colors.ink)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text(VelaL10n.r("Working Folder"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                        TextField(
                            text: $customFolder,
                            prompt: Text(verbatim: "/path/to/project").foregroundStyle(colors.inkTertiary)
                        ) {
                            Text(VelaL10n.r("Working Folder"))
                        }
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.system(.callout, design: .monospaced))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .accessibilityIdentifier("newAgentFolder")
                    }
                }
            }
            .padding(14)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
        }
    }

    private func bypassPermissionsCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle(isOn: $bypassPermissions) {
                Text(VelaL10n.r("Bypass permissions"))
                    .font(.subheadline.weight(.semibold))
            }
            .tint(colors.live)
            .accessibilityIdentifier("newAgentBypassToggle")

            if let flag = HerdrLaunchAgentIntent.bypassFlagDescription(for: engineCommand) {
                Text(VelaL10n.r("Passes `\(flag)` at launch so this agent runs without interactive approval pauses."))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private func optionalPromptCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionCaption(VelaL10n.tr("Session Details (Optional)"), colors: colors)
            VStack(alignment: .leading, spacing: 10) {
                TextField(VelaL10n.r("Session name (optional)"), text: $sessionName)
                    .autocorrectionDisabled()
                    .font(.callout)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("newAgentName")

                TextField(VelaL10n.r("Initial prompt (optional)"), text: $initialPrompt, axis: .vertical)
                    .lineLimit(3...6)
                    .font(.callout)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("newAgentPrompt")
            }
            .padding(14)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
        }
    }

    private func launchButton(colors: VelaMonoColors) -> some View {
        Button {
            Task { await launch() }
        } label: {
            HStack(spacing: 8) {
                if isLaunching {
                    ProgressView().tint(colors.onProminent)
                } else {
                    EngineIcon(kind: selectedEngine, size: 17, monochrome: true)
                        .foregroundStyle(colors.onProminent)
                }
                Text(isLaunching ? VelaL10n.r("Launching…") : VelaL10n.r("Launch \(selectedEngine.displayName)"))
                    .font(.headline.weight(.semibold))
            }
            .foregroundStyle(canLaunch ? colors.onProminent : colors.inkSecondary)
            .frame(maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.glassProminent)
        .tint(colors.prominentFill)
        .disabled(!canLaunch)
        .accessibilityIdentifier("launchNewAgent")
    }

    private func sectionCaption(_ title: String, colors: VelaMonoColors) -> some View {
        Text(title.uppercased())
            .font(.caption.weight(.bold))
            .tracking(0.7)
            .foregroundStyle(colors.inkTertiary)
            .padding(.horizontal, 4)
    }

    private func seedInitialSelection() {
        guard let snapshot = session.snapshot else { return }
        let initial = HerdrSpaceSelection.resolveInitialSelection(
            snapshot: snapshot,
            spaces: spaces,
            prefill: prefill,
            activeAgentAddress: activeAgentAddress
        )
        selectedSpaceKey = initial.spaceKey
        customMachine = initial.machine
        customFolder = initial.folder
    }

    private func launch() async {
        guard canLaunch else { return }
        isLaunching = true
        errorMessage = nil
        defer { isLaunching = false }

        let targetMachine: String?
        let targetFolder: String
        let targetSpaceId: String?

        if let option = selectedOption {
            targetMachine = option.machine
            targetFolder = option.folder ?? ""
            targetSpaceId = option.realSpaceId
        } else {
            targetMachine = customMachine == HerdrSpaceSelection.localMachineValue ? nil : customMachine
            targetFolder = customFolder
            targetSpaceId = nil
        }

        let trimmedFolder = targetFolder.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = sessionName.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPrompt = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSpace = targetSpaceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let intent = HerdrLaunchAgentIntent(
            agent: engineCommand,
            machine: targetMachine,
            folder: trimmedFolder.isEmpty ? nil : trimmedFolder,
            name: trimmedName.isEmpty ? nil : trimmedName,
            firstMessage: trimmedPrompt.isEmpty ? nil : trimmedPrompt,
            spaceId: (trimmedSpace?.isEmpty == false && !trimmedSpace!.hasPrefix("folder:")) ? trimmedSpace : nil,
            bypassPermissions: HerdrLaunchAgentIntent.supportsBypassPermissions(agent: engineCommand) ? bypassPermissions : nil
        )

        do {
            let created = try await session.launchAgent(intent)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
            onCreated(created)
        } catch {
            errorMessage = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}
#endif
