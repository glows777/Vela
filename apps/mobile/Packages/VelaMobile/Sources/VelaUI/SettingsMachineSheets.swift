#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

enum MachineTransportKind: String, CaseIterable, Identifiable {
    case ssh = "SSH Host"
    case via = "Custom (--via)"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .ssh: VelaL10n.tr("SSH Host")
        case .via: VelaL10n.tr("Custom (--via)")
        }
    }
}

/// Concentric sheet for adding an SSH or `--via` remote machine to `herdr-core`.
struct AddMachineSheet: View {
    @Bindable var session: BridgeSessionModel
    let onAdded: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    @State private var transport: MachineTransportKind = .ssh
    @State private var target = ""
    @State private var viaCommand = ""
    @State private var name = ""
    @State private var sessionName = ""
    @State private var temporary = false
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section(VelaL10n.r("Transport")) {
                    Picker(VelaL10n.r("Type"), selection: $transport) {
                        ForEach(MachineTransportKind.allCases) { kind in
                            Text(kind.title).tag(kind)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("addMachineTransportPicker")

                    if transport == .ssh {
                        TextField(VelaL10n.r("SSH target (e.g. dev@buildbox.ts.net)"), text: $target)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.callout.monospaced())
                            .accessibilityIdentifier("addMachineTargetInput")
                    } else {
                        TextField(VelaL10n.r("Command (e.g. docker exec -i devbox hc)"), text: $viaCommand)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.callout.monospaced())
                            .accessibilityIdentifier("addMachineViaInput")
                    }
                }

                Section(VelaL10n.r("Identity")) {
                    TextField(
                        transport == .via ? VelaL10n.r("Machine name (required)") : VelaL10n.r("Machine name (optional)"),
                        text: $name
                    )
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.callout.monospaced())
                    .accessibilityIdentifier("addMachineNameInput")

                    TextField(VelaL10n.r("Remote session name (optional)"), text: $sessionName)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.callout.monospaced())

                    Toggle(VelaL10n.r("Temporary (do not persist)"), isOn: $temporary)
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Add Machine"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel")) { dismiss() }
                        .disabled(isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? VelaL10n.r("Adding…") : VelaL10n.r("Add")) {
                        Task { await submit() }
                    }
                    .disabled(isSubmitting)
                    .accessibilityIdentifier("addMachineSubmitButton")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
    }

    private func submit() async {
        errorMessage = nil
        let trimmedTarget = target.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedVia = viaCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSession = sessionName.trimmingCharacters(in: .whitespacesAndNewlines)

        if transport == .ssh {
            if trimmedTarget.isEmpty {
                errorMessage = VelaL10n.tr("Enter an SSH target.")
                return
            }
            if trimmedTarget.hasPrefix("-") {
                errorMessage = VelaL10n.tr("SSH target must not start with '-'.")
                return
            }
        } else {
            if trimmedVia.isEmpty {
                errorMessage = VelaL10n.tr("Enter a --via command.")
                return
            }
            if trimmedName.isEmpty {
                errorMessage = VelaL10n.tr("A machine name is required for --via transports.")
                return
            }
        }

        if !trimmedName.isEmpty && !WorkspaceInspectorHelpers.isValidMachineName(trimmedName) {
            errorMessage = VelaL10n.tr("Machine name must start with a letter or digit and use only letters, digits, '.', '-', or '_'.")
            return
        }

        isSubmitting = true
        defer { isSubmitting = false }
        do {
            let input = HerdrMachineAddInput(
                target: transport == .ssh ? trimmedTarget : nil,
                via: transport == .via ? trimmedVia : nil,
                name: trimmedName.isEmpty ? nil : trimmedName,
                session: trimmedSession.isEmpty ? nil : trimmedSession,
                temporary: temporary ? true : nil
            )
            try await session.machineAdd(input)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onAdded()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

/// Concentric sheet for renaming an existing remote machine in `herdr-core`.
struct RenameMachineSheet: View {
    @Bindable var session: BridgeSessionModel
    let machine: HerdrMachine
    let onRenamed: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    @State private var newName: String
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    init(session: BridgeSessionModel, machine: HerdrMachine, onRenamed: @escaping () -> Void) {
        self.session = session
        self.machine = machine
        self.onRenamed = onRenamed
        _newName = State(initialValue: machine.name)
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section {
                    TextField(VelaL10n.r("Machine name"), text: $newName)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.callout.monospaced())
                        .accessibilityIdentifier("renameMachineInput")
                } header: {
                    Text(VelaL10n.r("New Name"))
                } footer: {
                    Text(VelaL10n.r("Terminal addresses update to <new-name>/<id>. Letters, digits, '.', '-', or '_'."))
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Rename \(machine.name)"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel")) { dismiss() }
                        .disabled(isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? VelaL10n.r("Saving…") : VelaL10n.r("Save")) {
                        Task { await submit() }
                    }
                    .disabled(isSubmitting)
                    .accessibilityIdentifier("renameMachineSubmitButton")
                }
            }
        }
        .presentationDetents([.medium])
        .presentationCornerRadius(36)
    }

    private func submit() async {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            errorMessage = VelaL10n.tr("Enter a machine name.")
            return
        }
        if trimmed == machine.name {
            dismiss()
            return
        }
        guard WorkspaceInspectorHelpers.isValidMachineName(trimmed) else {
            errorMessage = VelaL10n.tr("Machine name must start with a letter or digit and use only letters, digits, '.', '-', or '_'.")
            return
        }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            try await session.machineRename(HerdrMachineRenameInput(machine: machine.name, newName: trimmed))
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onRenamed()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
