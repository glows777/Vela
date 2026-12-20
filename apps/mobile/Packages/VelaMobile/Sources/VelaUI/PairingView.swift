#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

public enum PairingPresentationMode: Sendable, Equatable {
    /// Embedded below the torn-off Paper Press postcard inside `Welcome.swift`.
    case onboarding
    /// Presented as an iOS 26 sheet from Settings or the live Bridge status pill.
    case sheet
}

/// Tailscale Host Bridge pairing screen supporting QR scan, pairing link paste,
/// manual URL + bearer token entry, and live `/v1/health` verification before Keychain save.
public struct PairingView: View {
    @Bindable private var session: BridgeSessionModel
    private let mode: PairingPresentationMode
    private let buttonHeight: CGFloat
    private let onEditingChanged: ((Bool) -> Void)?
    private let onPaired: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    @State private var bridgeURL: String = ""
    @State private var token: String = ""
    @State private var hostName: String = ""
    @State private var showToken: Bool = false
    @State private var showingScanner: Bool = false
    @State private var isVerifying: Bool = false
    @State private var errorMessage: String?
    @State private var infoMessage: String?
    @FocusState private var focusedField: Field?

    private enum Field: Hashable {
        case url
        case token
        case name
    }

    public init(
        session: BridgeSessionModel,
        mode: PairingPresentationMode = .sheet,
        buttonHeight: CGFloat = 54,
        onEditingChanged: ((Bool) -> Void)? = nil,
        onPaired: (() -> Void)? = nil
    ) {
        self.session = session
        self.mode = mode
        self.buttonHeight = buttonHeight
        self.onEditingChanged = onEditingChanged
        self.onPaired = onPaired
    }

    private var canSubmit: Bool {
        !isVerifying
            && !bridgeURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(spacing: 10) {
            ScrollViewReader { scrollProxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: mode == .onboarding ? 10 : 14) {
                        headerCopy(colors: colors)
                        quickActionsRow
                        manualCredentialsCard(colors: colors)

                        if let infoMessage {
                            statusBanner(message: infoMessage, tint: colors.live, background: colors.liveSoft)
                        }
                        if let errorMessage {
                            statusBanner(message: errorMessage, tint: colors.blocked, background: colors.blockedSoft)
                                .accessibilityIdentifier("pairingError")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, mode == .sheet ? 16 : 1)
                    .padding(.top, mode == .sheet ? 8 : 0)
                    .padding(.bottom, 12)
                }
                .scrollDismissesKeyboard(.interactively)
                .scrollIndicators(.hidden)
                .scrollEdgeEffectStyle(.soft, for: .all)
                .onChange(of: focusedField) { _, field in
                    onEditingChanged?(field != nil)
                    if let field {
                        withAnimation(.easeOut(duration: 0.2)) {
                            scrollProxy.scrollTo(field, anchor: .center)
                        }
                    }
                }
            }

            connectButton(colors: colors)
                .padding(.horizontal, mode == .sheet ? 16 : 0)
                .padding(.bottom, mode == .sheet ? 12 : 0)
        }
        .sheet(isPresented: $showingScanner) {
            QRScannerView { payload in
                applyPairingPayload(payload, autoVerify: true)
            }
        }
        .onAppear {
            seedInitialFields()
        }
        .onChange(of: session.pendingPairingPayload) { _, payload in
            if let payload {
                applyPairingPayload(payload, autoVerify: true)
            }
        }
    }

    @ViewBuilder
    private func headerCopy(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Connect to Host Bridge")
                .font(mode == .onboarding ? .title2.bold() : .title2.bold())
                .tracking(-0.5)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("pairHeading")
            if !(mode == .onboarding && focusedField != nil) {
                Text("Scan from `bun run bridge:pair` or enter your Tailscale Bridge URL and token.")
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var quickActionsRow: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                Button {
                    focusedField = nil
                    showingScanner = true
                } label: {
                    Label("Scan QR", systemImage: "qrcode.viewfinder")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 38)
                }
                .buttonStyle(.glassProminent)
                .accessibilityIdentifier("scanQR")

                Button {
                    focusedField = nil
                    pastePairingLink()
                } label: {
                    Label("Paste Link", systemImage: "doc.on.clipboard")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 38)
                }
                .buttonStyle(.glass)
                .accessibilityIdentifier("pasteLink")
            }
        }
    }

    private func manualCredentialsCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("MANUAL BRIDGE SETUP")
                .font(.caption2.weight(.bold))
                .tracking(0.8)
                .foregroundStyle(colors.inkTertiary)

            VStack(alignment: .leading, spacing: 4) {
                Text("Bridge URL")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                TextField(
                    "https://host.tailnet.ts.net:8443",
                    text: $bridgeURL
                )
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .textContentType(.URL)
                .submitLabel(.next)
                .onSubmit { focusedField = .token }
                .font(.system(.callout, design: .monospaced))
                .focused($focusedField, equals: .url)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .accessibilityIdentifier("bridgeURL")
            }
            .id(Field.url)

            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Bearer Token")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    Button(showToken ? "Hide" : "Show") {
                        showToken.toggle()
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                }
                TextField("256-bit bridge token", text: $token)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit { focusedField = nil }
                    .font(.system(.callout, design: .monospaced))
                    .foregroundStyle(showToken || token.isEmpty ? colors.ink : .clear)
                    .tint(colors.ink)
                    .privacySensitive()
                    .focused($focusedField, equals: .token)
                    .overlay(alignment: .leading) {
                        if !showToken && !token.isEmpty {
                            Text(String(repeating: "•", count: min(token.count, 28)))
                                .font(.system(.callout, design: .monospaced))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                                .allowsHitTesting(false)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("bridgeToken")
            }
            .id(Field.token)

            VStack(alignment: .leading, spacing: 4) {
                Text("Host Name (optional)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                TextField("My Workstation", text: $hostName)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit { focusedField = nil }
                    .font(.callout)
                    .focused($focusedField, equals: .name)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("bridgeName")
            }
            .id(Field.name)
        }
        .padding(12)
        .background(
            mode == .onboarding ? Color.white.opacity(0.84) : colors.surface,
            in: RoundedRectangle(cornerRadius: 20, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
    }

    private func connectButton(colors: VelaMonoColors) -> some View {
        Button {
            focusedField = nil
            Task { await verifyAndSave() }
        } label: {
            HStack(spacing: 10) {
                if isVerifying {
                    ProgressView()
                        .tint(colors.onProminent)
                } else {
                    Image(systemName: "link.badge.plus")
                        .fontWeight(.semibold)
                }
                Text(isVerifying ? "Verifying /v1/health…" : "Verify & Connect")
                    .font(.headline.weight(.semibold))
            }
            .frame(maxWidth: .infinity, minHeight: max(46, buttonHeight - 4))
        }
        .buttonStyle(.glassProminent)
        .disabled(!canSubmit)
        .accessibilityIdentifier("connectBridge")
    }

    private func statusBanner(message: String, tint: Color, background: Color) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Circle()
                .fill(tint)
                .frame(width: 7, height: 7)
                .padding(.top, 5)
            Text(message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(tint)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func seedInitialFields() {
        if let pending = session.pendingPairingPayload {
            applyPairingPayload(pending, autoVerify: false)
            return
        }
        if let existing = session.credentials, bridgeURL.isEmpty {
            bridgeURL = existing.baseURL.absoluteString
            hostName = existing.name
        }
    }

    private func pastePairingLink() {
        guard let raw = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines),
            !raw.isEmpty
        else {
            errorMessage = "Clipboard is empty. Copy a vela://pair?... link from `bun run bridge:pair` first."
            infoMessage = nil
            return
        }

        do {
            let parsed = try VelaDeepLink.parse(raw)
            guard case .pair(let payload) = parsed else {
                errorMessage = "Clipboard contains a terminal link, not a vela://pair?... link."
                infoMessage = nil
                return
            }
            applyPairingPayload(payload, autoVerify: false)
        } catch {
            errorMessage = error.localizedDescription
            infoMessage = nil
        }
    }

    private func applyPairingPayload(_ payload: VelaPairingPayload, autoVerify: Bool) {
        bridgeURL = payload.endpoint.baseURL.absoluteString
        token = payload.token
        hostName = payload.name
        errorMessage = nil
        infoMessage = "Loaded pairing link for \(payload.name). Verifying connection…"

        if autoVerify {
            Task { await verifyAndSave() }
        } else {
            infoMessage = "Loaded pairing link for \(payload.name). Tap Verify & Connect."
        }
    }

    private func verifyAndSave() async {
        isVerifying = true
        errorMessage = nil
        infoMessage = nil
        defer { isVerifying = false }

        do {
            try await session.verifyAndPair(urlString: bridgeURL, token: token, name: hostName)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onPaired?()
            if mode == .sheet {
                dismiss()
            }
        } catch {
            errorMessage = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}
#endif
