#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol
@testable import VelaUI
import XCTest

/// iOS 26 Simulator rendering tests for Projects `displaySegments` parity:
/// - `ProjectMessageRowView` consuming host-projected `.prose`, `.code`, `.artifactCard`
///   (inline HTML + `open-artifacts:`), `.projectInline`, and `.mdx` (`IntelligentUIBlockView`)
/// - Expanded inter-agent relay row & legacy `displaySegments == nil` fallback
/// - Light + OLED Dark in `en` and `zh-Hans` with zero crashes.
@MainActor
final class ProjectDisplaySegmentsRenderTests: XCTestCase {
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(port)")!,
            token: token,
            name: "Loopback-ProjectSegments"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.projseg.\(UUID().uuidString)")!
        )
        let deadline = Date().addingTimeInterval(5.0)
        while !session.connectionStatus.isConnected && Date() < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(session.connectionStatus.isConnected)
        return session
    }

    private func renderInWindow<V: View>(
        _ view: V,
        style: UIUserInterfaceStyle,
        locale: Locale,
        pumpSeconds: TimeInterval = 0.3
    ) {
        let host = UIHostingController(
            rootView: view
                .environment(\.locale, locale)
                .preferredColorScheme(style == .dark ? .dark : .light)
        )
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
            XCTFail("Expected active UIWindowScene in simulator host")
            return
        }
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.overrideUserInterfaceStyle = style
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let end = Date().addingTimeInterval(pumpSeconds)
        while Date() < end {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
    }

    func testProjectMessageRowRendersHostDisplaySegmentsAndLegacyFallbackInLightAndDark() async throws {
        let token = "proj-display-segments-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let thread = ProjectThreadRef(
            id: "thr_ui",
            title: "UI Worker",
            terminalAddress: "t-ui",
            engine: .codex,
            worktreePath: "/tmp/wt/ui",
            status: .working,
            pinned: false,
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_004_000_000
        )
        let projectedMsg = ProjectMessage(
            id: "msg_proj_1",
            projectSlug: "vela-ios",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Fallback text",
            timestamp: 1_798_004_000_000,
            attachedOutputs: [
                ProjectAttachedOutput(kind: .artifact, label: "Summary", pathOrUrl: "library/Artifacts/summary.md"),
            ],
            displaySegments: [
                .prose(id: "p1", markdown: "Rollout ready for review.", hasMath: false),
                .code(id: "c1", lang: "swift", code: "let ok = true", isClosed: true),
                .artifactCard(
                    id: "a1",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "a1",
                        kind: .html,
                        title: "Launch Metrics",
                        language: "html",
                        lineCount: 4,
                        byteLength: 88,
                        inlineSource: "<!doctype html><html><title>Launch Metrics</title></html>"
                    )
                ),
                .artifactCard(
                    id: "oa1",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "oa1",
                        kind: .openArtifacts,
                        title: "Prototype Deck",
                        language: "artifact",
                        lineCount: 0,
                        byteLength: 0,
                        previewRef: "open-artifacts:art_1",
                        url: "open-artifacts://artifact/art_1"
                    )
                ),
                .projectInline(
                    id: "pi1",
                    inline: .threadPill(threadId: "thr_ui", label: nil, status: "working", raw: "[[thread:thr_ui]]")
                ),
                .mdx(
                    id: "m1",
                    source: "<Card title=\"Rollout\" />",
                    mode: .fenced,
                    isClosed: true
                ),
            ]
        )
        let relayMsg = ProjectMessage(
            id: "msg_relay_1",
            projectSlug: "vela-ios",
            target: "channel",
            author: .thread(threadId: "thr_ui", threadTitle: "UI Worker"),
            content: "Built interactive dashboard.",
            timestamp: 1_798_004_050_000,
            displaySegments: projectedMsg.displaySegments
        )
        let legacyMsg = ProjectMessage(
            id: "msg_legacy_1",
            projectSlug: "vela-ios",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Legacy update [[thread:thr_ui]]",
            timestamp: 1_798_004_100_000
        )

        for style in [UIUserInterfaceStyle.light, .dark] {
            renderInWindow(
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ProjectMessageRowView(
                            message: projectedMsg,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-main",
                            workspaceRoot: "/tmp/wt/ui",
                            onSendToAgent: { _ in },
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                        ProjectMessageRowView(
                            message: relayMsg,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-ui",
                            workspaceRoot: "/tmp/wt/ui",
                            onSendToAgent: { _ in },
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                        ProjectMessageRowView(
                            message: legacyMsg,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                    }
                    .padding(16)
                },
                style: style,
                locale: Locale(identifier: style == .light ? "en" : "zh-Hans"),
                pumpSeconds: 0.3
            )
        }
    }
}
#endif
