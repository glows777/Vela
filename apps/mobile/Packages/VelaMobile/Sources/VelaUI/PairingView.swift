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
/// manual URL + bearer token entry, live `/v1/health` verification, and native
/// iOS 26 Liquid Glass verify -> emerald checkmark morph before entering the app.
public struct PairingView: View {
    @Bindable private var session: BridgeSessionModel
    private let mode: PairingPresentationMode
    private let buttonHeight: CGFloat
    private let onEditingChanged: ((Bool) -> Void)?
    private let onCardFrameChanged: ((CGRect) -> Void)?
    private let onPaired: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dismiss) private var dismiss
    @Namespace private var glassNS

    @State private var bridgeURL: String = ""
    @State private var token: String = ""
    @State private var hostName: String = ""
    @State private var showToken: Bool = false
    @State private var showingScanner: Bool = false
    @State private var isVerifying: Bool = false
    @State private var verifiedHostName: String?
    @State private var errorMessage: String?
    @State private var infoMessage: String?
    @State private var pairedFeedbackTick: Int = 0
    @State private var errorFeedbackTick: Int = 0
    @State private var errorShakeTick: Int = 0
    @State private var verifyTask: Task<Void, Never>?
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
        onCardFrameChanged: ((CGRect) -> Void)? = nil,
        onPaired: (() -> Void)? = nil
    ) {
        self.session = session
        self.mode = mode
        self.buttonHeight = buttonHeight
        self.onEditingChanged = onEditingChanged
        self.onCardFrameChanged = onCardFrameChanged
        self.onPaired = onPaired
    }

    private var isVerified: Bool {
        verifiedHostName != nil
    }

    private var canSubmit: Bool {
        !isVerifying
            && !isVerified
            && !bridgeURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let cardRecessed = isVerified && !reduced

        GlassEffectContainer(spacing: 10) {
            VStack(spacing: 10) {
                ScrollViewReader { scrollProxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: mode == .onboarding ? 10 : 14) {
                            headerCopy(colors: colors)
                                .opacity(isVerified ? (reduced ? 0.72 : 0.56) : 1)

                            quickActionsRow(colors: colors)
                                .opacity(isVerified ? (reduced ? 0.5 : 0.35) : 1)
                                .allowsHitTesting(!isVerified && !isVerifying)

                            manualCredentialsCard(colors: colors)
                                .opacity(isVerified ? (reduced ? 0.78 : 0.42) : 1)
                                .scaleEffect(cardRecessed ? 0.985 : 1)
                                .modifier(HorizontalShakeEffect(trigger: reduced ? 0 : errorShakeTick))
                                .allowsHitTesting(!isVerified && !isVerifying)
                                .onGeometryChange(for: CGRect.self) { proxy in
                                    proxy.frame(in: .named(VelaStageSpace.name))
                                } action: { frame in
                                    onCardFrameChanged?(frame)
                                }

                            if let infoMessage, !isVerified {
                                statusBanner(message: infoMessage, tint: colors.live, background: colors.liveSoft)
                            }
                            if let activeError = displayedErrorMessage {
                                statusBanner(message: activeError, tint: colors.blocked, background: colors.blockedSoft)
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
                            withAnimation(reduced ? nil : .easeOut(duration: 0.2)) {
                                scrollProxy.scrollTo(field, anchor: .center)
                            }
                        }
                    }
                }

                connectButton(colors: colors)
                    .padding(.horizontal, mode == .sheet ? 16 : 0)
                    .padding(.bottom, mode == .sheet ? 12 : 0)
            }
        }
        .animation(
            reduced ? .easeInOut(duration: 0.16) : .spring(duration: 0.34, bounce: 0.08),
            value: verifiedHostName
        )
        .sensoryFeedback(.success, trigger: pairedFeedbackTick)
        .sensoryFeedback(.error, trigger: errorFeedbackTick)
        .sheet(isPresented: $showingScanner) {
            QRScannerView { payload in
                applyPairingPayload(payload, autoVerify: true)
            }
        }
        .onAppear {
            seedInitialFields()
        }
        .onDisappear {
            if let task = verifyTask {
                task.cancel()
                verifyTask = nil
            }
            if isVerifying {
                session.cancelPendingPairingVerification()
                isVerifying = false
            }
        }
        .onChange(of: session.pendingPairingPayload) { _, payload in
            if let payload {
                // Never auto-verify untrusted external `vela://pair` deep links; let the user inspect & confirm.
                applyPairingPayload(payload, autoVerify: false)
            }
        }
    }

    private var displayedErrorMessage: String? {
        errorMessage ?? session.deepLinkError ?? session.credentialStoreError
    }

    @ViewBuilder
    private func headerCopy(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(VelaL10n.r("Connect to Host Bridge"))
                .font(.title2.bold())
                .tracking(-0.5)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("pairHeading")
            if !(mode == .onboarding && focusedField != nil) {
                Text(VelaL10n.r("Scan from `bun run bridge:pair` or enter your Tailscale Bridge URL and token."))
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func quickActionsRow(colors: VelaMonoColors) -> some View {
        HStack(spacing: 10) {
            Button {
                focusedField = nil
                showingScanner = true
            } label: {
                Label(VelaL10n.r("Scan QR"), systemImage: "qrcode.viewfinder")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.onProminent)
                    .frame(maxWidth: .infinity, minHeight: 38)
            }
            .buttonStyle(.glassProminent)
            .tint(colors.prominentFill)
            .glassEffectID("pairScan", in: glassNS)
            .accessibilityIdentifier("scanQR")

            Button {
                focusedField = nil
                pastePairingLink()
            } label: {
                Label(VelaL10n.r("Paste Link"), systemImage: "doc.on.clipboard")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .frame(maxWidth: .infinity, minHeight: 38)
            }
            .buttonStyle(.glass)
            .tint(colors.ink)
            .glassEffectID("pairPaste", in: glassNS)
            .accessibilityIdentifier("pasteLink")
        }
    }

    @ViewBuilder
    private func manualCredentialsCard(colors: VelaMonoColors) -> some View {
        let content = VStack(alignment: .leading, spacing: 10) {
            Text(VelaL10n.r("MANUAL BRIDGE SETUP"))
                .font(.caption2.weight(.bold))
                .tracking(0.8)
                .foregroundStyle(colors.inkTertiary)

            VStack(alignment: .leading, spacing: 4) {
                Text(VelaL10n.r("Bridge URL"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                TextField(
                    text: $bridgeURL,
                    prompt: Text(verbatim: "https://host.tailnet.ts.net:8443")
                        .foregroundStyle(colors.inkTertiary)
                ) {
                    Text(VelaL10n.r("Bridge URL"))
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .textContentType(.URL)
                .submitLabel(.next)
                .onSubmit { focusedField = .token }
                .font(.system(.callout, design: .monospaced))
                .foregroundStyle(colors.ink)
                .tint(colors.ink)
                .focused($focusedField, equals: .url)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                    mode == .onboarding ? Color.black.opacity(0.045) : colors.surfaceSubtle,
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .accessibilityIdentifier("bridgeURL")
            }
            .id(Field.url)

            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(VelaL10n.r("Bearer Token"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    Button(showToken ? VelaL10n.r("Hide") : VelaL10n.r("Show")) {
                        showToken.toggle()
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                }
                TextField(VelaL10n.r("256-bit bridge token"), text: $token)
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
                    .background(
                        mode == .onboarding ? Color.black.opacity(0.045) : colors.surfaceSubtle,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                    .accessibilityIdentifier("bridgeToken")
            }
            .id(Field.token)

            VStack(alignment: .leading, spacing: 4) {
                Text(VelaL10n.r("Host Name (optional)"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                TextField(VelaL10n.r("My Workstation"), text: $hostName)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit { focusedField = nil }
                    .font(.callout)
                    .focused($focusedField, equals: .name)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(
                        mode == .onboarding ? Color.black.opacity(0.045) : colors.surfaceSubtle,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                    .accessibilityIdentifier("bridgeName")
            }
            .id(Field.name)
        }
        .padding(14)

        if mode == .onboarding {
            content
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .stroke(colors.hairline, lineWidth: 0.75)
                )
        } else {
            content
                .background(
                    colors.surface,
                    in: RoundedRectangle(cornerRadius: 24, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .stroke(colors.hairlineStrong, lineWidth: 0.75)
                )
        }
    }

    @ViewBuilder
    private func connectButton(colors: VelaMonoColors) -> some View {
        let minHeight = max(46, buttonHeight - 4)
        if let host = verifiedHostName {
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.white)
                    .contentTransition(.symbolEffect(.replace.downUp))
                Text(VelaL10n.r("\(host) · Live"))
                    .font(.headline.weight(.semibold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, minHeight: minHeight)
            .padding(.horizontal, 18)
            .glassEffect(.regular.tint(colors.live), in: .capsule)
            .glassEffectID("pairPrimary", in: glassNS)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(VelaL10n.r("Connected to \(host)"))
            .accessibilityIdentifier("pairVerified")
        } else {
            Button {
                focusedField = nil
                startVerifyTask()
            } label: {
                HStack(spacing: 10) {
                    if isVerifying {
                        ProgressView()
                            .tint(colors.onProminent)
                    } else {
                        Image(systemName: "link.badge.plus")
                            .fontWeight(.semibold)
                            .contentTransition(.symbolEffect(.replace.downUp))
                    }
                    Text(isVerifying ? VelaL10n.r("Verifying /v1/health…") : VelaL10n.r("Verify & Connect"))
                        .font(.headline.weight(.semibold))
                }
                .foregroundStyle(canSubmit || isVerifying ? colors.onProminent : colors.inkSecondary)
                .frame(maxWidth: .infinity, minHeight: minHeight)
            }
            .buttonStyle(.glassProminent)
            .tint(colors.prominentFill)
            .glassEffectID("pairPrimary", in: glassNS)
            .disabled(!canSubmit)
            .accessibilityIdentifier("connectBridge")
        }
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
        .accessibilityElement(children: .combine)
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
            errorMessage = VelaL10n.tr("Clipboard is empty. Copy a vela://pair?... link from `bun run bridge:pair` first.")
            infoMessage = nil
            return
        }

        do {
            let parsed = try VelaDeepLink.parse(raw)
            guard case .pair(let payload) = parsed else {
                errorMessage = VelaL10n.tr("Clipboard contains a terminal link, not a vela://pair?... link.")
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
        session.deepLinkError = nil

        if autoVerify {
            infoMessage = VelaL10n.tr("Loaded QR code for \(payload.name). Verifying connection…")
            startVerifyTask()
        } else {
            infoMessage = VelaL10n.tr("Loaded pairing link for \(payload.name). Review the URL and tap Verify & Connect.")
        }
    }

    private func startVerifyTask() {
        guard !isVerifying, !isVerified else { return }
        verifyTask?.cancel()
        verifyTask = Task {
            await verifyAndSave()
        }
    }

    private func verifyAndSave() async {
        guard !isVerifying, !isVerified else { return }
        isVerifying = true
        errorMessage = nil
        infoMessage = nil
        session.deepLinkError = nil
        session.clearCredentialStoreError()

        do {
            let resolvedName = try await session.verifyAndPair(
                urlString: bridgeURL,
                token: token,
                name: hostName,
                reduceMotion: reduced
            )
            isVerifying = false
            verifyTask = nil
            withAnimation(reduced ? .easeInOut(duration: 0.16) : .spring(duration: 0.34, bounce: 0.08)) {
                verifiedHostName = resolvedName
            }
            pairedFeedbackTick += 1
            onPaired?()

            if mode == .sheet {
                let holdDuration: Duration = reduced ? .milliseconds(260) : .milliseconds(360)
                try? await Task.sleep(for: holdDuration)
                guard !Task.isCancelled else { return }
                dismiss()
            }
        } catch is CancellationError {
            isVerifying = false
            verifyTask = nil
        } catch {
            isVerifying = false
            verifyTask = nil
            errorMessage = error.localizedDescription
            errorFeedbackTick += 1
            if !reduced {
                withAnimation(.easeInOut(duration: 0.34)) {
                    errorShakeTick += 1
                }
            }
        }
    }
}
#endif
