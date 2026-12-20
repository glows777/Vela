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
            Group {
                if session.isPaired && !session.isReplayingIntro {
                    VelaRootView(
                        session: session,
                        onReplayPaperPress: { session.beginIntroReplay() }
                    )
                    .preferredColorScheme(session.appearance.colorScheme)
                } else {
                    Welcome(
                        completed: session.isReplayingIntro ? .constant(false) : $hasEntered,
                        session: session,
                        isReplayOverlay: session.isReplayingIntro
                    )
                    .preferredColorScheme(.light)
                }
            }
            .onOpenURL { url in
                session.handleIncomingURL(url)
            }
            .onChange(of: scenePhase) { _, phase in
                session.handleScenePhase(phase)
            }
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
        Text("VELA")
            .font(.custom("BarlowCondensed-ExtraBold", fixedSize: 32))
            .tracking(0.5)
            .foregroundStyle(Palette.ink)
            .accessibilityLabel("Vela")
    }
}
