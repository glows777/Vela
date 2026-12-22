import SwiftUI
import VelaProtocol
import VelaUI

@main
struct VelaApp: App {
    @AppStorage("hasEnteredVela") private var hasEntered = false
    @State private var session = BridgeSessionModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            VelaStageHost(hasEntered: $hasEntered, session: session)
                .onOpenURL { url in
                    session.handleIncomingURL(url)
                }
                .onChange(of: scenePhase) { _, phase in
                    session.handleScenePhase(phase)
                }
        }
    }
}

/// Coordinates the Paper Press -> Liquid Glass Pairing -> Mono Liquid Glass Inbox transition
/// in a shared `ZStack` so `VelaRootView`'s native iOS 26 `TabView` stays 100% unclipped
/// and `Welcome` keeps stable `MTKView` identity across `.welcome -> .pairingConfirmed -> .portalReveal`.
private struct VelaStageHost: View {
    @Binding var hasEntered: Bool
    @Bindable var session: BridgeSessionModel

    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var pairingCardFrame: CGRect = .zero
    @State private var portalProgress: CGFloat = 0
    @State private var portalInteriorVeilOpacity: Double = 0
    @State private var portalRimOpacity: Double = 0
    @State private var peripheryReceding = false
    @State private var replayPresented = false
    @State private var dismissReplayTask: Task<Void, Never>?

    var body: some View {
        ZStack {
            if session.shouldMountMainView {
                VelaRootView(
                    session: session,
                    onReplayPaperPress: { session.beginIntroReplay() }
                )
                .preferredColorScheme(session.appearance.colorScheme)
                .allowsHitTesting(session.rootStage == .main)
                .accessibilityHidden(session.rootStage != .main)
                .zIndex(0)
            }

            if session.shouldMountWelcomeOverlay || (session.rootStage == .portalReveal && !reduced) {
                GeometryReader { stage in
                    let safeInsets = stage.safeAreaInsets
                    ZStack {
                        if session.rootStage == .replayingIntro {
                            Welcome(
                                completed: .constant(false),
                                session: session,
                                isReplayOverlay: true,
                                onDismissReplay: { dismissReplaySmoothly() }
                            )
                            .safeAreaPadding(safeInsets)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .preferredColorScheme(.light)
                            .scaleEffect(reduced || replayPresented ? 1 : 0.97)
                            .offset(y: reduced || replayPresented ? 0 : -18)
                            .opacity(replayPresented ? 1 : 0)
                            .zIndex(1)
                        } else if session.shouldMountWelcomeOverlay {
                            Welcome(
                                completed: $hasEntered,
                                session: session,
                                isReplayOverlay: false,
                                onPairingCardFrameChanged: { frame in
                                    if frame.width > 40 && frame.height > 40 {
                                        pairingCardFrame = frame
                                    }
                                }
                            )
                            .safeAreaPadding(safeInsets)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .preferredColorScheme(.light)
                            .scaleEffect(peripheryReceding && !reduced ? 0.96 : 1)
                            .clipShape(
                                ConcentricPortalCutout(
                                    progress: reduced ? 0 : portalProgress,
                                    originRect: pairingCardFrame
                                ),
                                style: FillStyle(eoFill: true)
                            )
                            .opacity(peripheryReceding ? 0 : 1)
                            .allowsHitTesting(session.rootStage == .welcome)
                            .transition(.opacity)
                            .zIndex(1)
                        }

                        if session.rootStage == .portalReveal && !reduced {
                            portalChromeOverlay
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                                .zIndex(2)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .ignoresSafeArea()
                    .coordinateSpace(name: VelaStageSpace.name)
                }
                .zIndex(1)
            }
        }
        .animation(
            reduced ? .linear(duration: 0.22) : .easeInOut(duration: 0.34),
            value: session.rootStage == .welcome
        )
        .onChange(of: session.rootStage) { oldStage, newStage in
            handleStageTransition(from: oldStage, to: newStage)
        }
        .onDisappear {
            dismissReplayTask?.cancel()
            dismissReplayTask = nil
        }
    }

    private var portalChromeOverlay: some View {
        ZStack {
            ConcentricPortalRim(progress: portalProgress, originRect: pairingCardFrame)
                .fill(Color(red: 0.969, green: 0.961, blue: 0.925).opacity(portalInteriorVeilOpacity))
            ConcentricPortalRim(progress: portalProgress, originRect: pairingCardFrame)
                .stroke(Color.white.opacity(portalRimOpacity), lineWidth: 1)
        }
    }

    private func handleStageTransition(from oldStage: RootPresentationStage, to newStage: RootPresentationStage) {
        dismissReplayTask?.cancel()
        dismissReplayTask = nil

        switch newStage {
        case .welcome:
            portalProgress = 0
            portalInteriorVeilOpacity = 0
            portalRimOpacity = 0
            peripheryReceding = false
            replayPresented = false

        case .pairingConfirmed:
            portalProgress = 0
            portalInteriorVeilOpacity = 0
            portalRimOpacity = 0
            peripheryReceding = false

        case .portalReveal:
            if reduced {
                portalProgress = 0
                portalInteriorVeilOpacity = 0
                portalRimOpacity = 0
                withAnimation(.linear(duration: 0.22)) {
                    peripheryReceding = true
                }
            } else {
                portalProgress = 0
                portalInteriorVeilOpacity = 0.86
                portalRimOpacity = 0.72
                withAnimation(.easeOut(duration: 0.14)) {
                    portalInteriorVeilOpacity = 0
                }
                withAnimation(.easeOut(duration: 0.42)) {
                    portalRimOpacity = 0
                }
                withAnimation(.spring(duration: 0.50, bounce: 0.06)) {
                    portalProgress = 1
                }
                withAnimation(.easeInOut(duration: 0.38)) {
                    peripheryReceding = true
                }
            }

        case .main:
            portalProgress = 0
            portalInteriorVeilOpacity = 0
            portalRimOpacity = 0
            peripheryReceding = false
            replayPresented = false

        case .replayingIntro:
            portalProgress = 0
            portalInteriorVeilOpacity = 0
            portalRimOpacity = 0
            peripheryReceding = false
            replayPresented = false
            let enterAnimation: Animation = reduced ? .linear(duration: 0.22) : .spring(duration: 0.40, bounce: 0.06)
            Task { @MainActor in
                withAnimation(enterAnimation) {
                    replayPresented = true
                }
            }
        }
    }

    private func dismissReplaySmoothly() {
        dismissReplayTask?.cancel()
        let exitAnimation: Animation = reduced ? .linear(duration: 0.22) : .easeInOut(duration: 0.34)
        let exitWait: Duration = reduced ? .milliseconds(230) : .milliseconds(350)
        withAnimation(exitAnimation) {
            replayPresented = false
        }
        dismissReplayTask = Task { @MainActor in
            do {
                try await Task.sleep(for: exitWait)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            session.finishIntroReplay()
        }
    }
}

enum Palette {
    static let paper = Color(red: 0.998, green: 0.996, blue: 0.974)
    static let ink = Color(red: 0.024, green: 0.118, blue: 0.102)
    static let primary = Color(red: 0.012, green: 0.153, blue: 0.125)
    static let signal = Color(red: 0.957, green: 0.329, blue: 0.173)
}

struct PrimaryAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduced
    @ScaledMetric(relativeTo: .headline) private var labelSize: CGFloat = 22
    let height: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: min(labelSize, 42), weight: .semibold))
            .tracking(-0.4)
            .lineLimit(1)
            .minimumScaleFactor(0.64)
            .padding(.vertical, 12)
            .padding(.horizontal, 22)
            .frame(maxWidth: .infinity, minHeight: height)
            .foregroundStyle(Palette.paper)
            .background(Palette.primary, in: Capsule())
            .contentShape(Capsule())
            .opacity(enabled ? configuration.isPressed ? 0.88 : 1 : 0.41)
            .scaleEffect(configuration.isPressed && !reduced ? 0.974 : 1)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

struct Wordmark: View {
    var body: some View {
        Text(verbatim: "VELA")
            .font(.custom("BarlowCondensed-ExtraBold", fixedSize: 32))
            .tracking(0.5)
            .foregroundStyle(Palette.ink)
            .accessibilityLabel(Text(verbatim: "Vela"))
    }
}
