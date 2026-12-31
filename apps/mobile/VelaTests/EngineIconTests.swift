import os
import SwiftUI
import VelaProtocol
import VelaTestSupport
@testable import VelaUI
import XCTest

final class EngineIconTests: XCTestCase {
    func testAllFiveBrandVectorIconsGenerateNonEmptyBoundedPaths() {
        let canvas = CGRect(x: 0, y: 0, width: 24, height: 24)
        let tolerance: CGFloat = 1.0

        let shapes: [(String, Path)] = [
            ("claude", SVGPathShape(pathData: EngineVectorPaths.claude, viewBox: CGRect(x: 0, y: 0, width: 24, height: 24)).path(in: canvas)),
            ("codex", SVGPathShape(pathData: EngineVectorPaths.codex, viewBox: CGRect(x: 2.5, y: 2.5, width: 19, height: 19)).path(in: canvas)),
            ("piTop", SVGPathShape(pathData: EngineVectorPaths.piTop, viewBox: CGRect(x: 110, y: 110, width: 580, height: 580)).path(in: canvas)),
            ("piLeft", SVGPathShape(pathData: EngineVectorPaths.piLeft, viewBox: CGRect(x: 110, y: 110, width: 580, height: 580)).path(in: canvas)),
            ("piRight", SVGPathShape(pathData: EngineVectorPaths.piRight, viewBox: CGRect(x: 110, y: 110, width: 580, height: 580)).path(in: canvas)),
            ("antigravity", SVGPathShape(pathData: EngineVectorPaths.antigravity, viewBox: CGRect(x: 0, y: 0, width: 24, height: 24)).path(in: canvas)),
            ("velaPrimary", VelaPrimarySailShape().path(in: canvas)),
            ("velaSecondary", VelaSecondarySailShape().path(in: canvas)),
        ]

        for (name, path) in shapes {
            XCTAssertFalse(path.isEmpty, "\(name) SVG path must not be empty")
            let bounds = path.boundingRect
            XCTAssertGreaterThan(bounds.width, 2.0, "\(name) width should be visible")
            XCTAssertGreaterThan(bounds.height, 2.0, "\(name) height should be visible")
            XCTAssertGreaterThanOrEqual(bounds.minX, canvas.minX - tolerance, "\(name) minX out of canvas")
            XCTAssertGreaterThanOrEqual(bounds.minY, canvas.minY - tolerance, "\(name) minY out of canvas")
            XCTAssertLessThanOrEqual(bounds.maxX, canvas.maxX + tolerance, "\(name) maxX out of canvas")
            XCTAssertLessThanOrEqual(bounds.maxY, canvas.maxY + tolerance, "\(name) maxY out of canvas")
        }
    }

    func testEngineIconKindResolutionMatchesDesktopAliases() {
        XCTAssertEqual(EngineIconKind.resolve("claude-code"), .claude)
        XCTAssertEqual(EngineIconKind.resolve("codex"), .codex)
        XCTAssertEqual(EngineIconKind.resolve("pi"), .pi)
        XCTAssertEqual(EngineIconKind.resolve("antigravity"), .agy)
        XCTAssertEqual(EngineIconKind.resolve("agy"), .agy)
        XCTAssertEqual(EngineIconKind.resolve("vela"), .vela)
        XCTAssertEqual(EngineIconKind.resolve("zsh"), .shell)
        XCTAssertEqual(EngineIconKind.resolve(nil), .shell)
    }

    func testMonoThemeTextSizesAndAppearances() {
        XCTAssertEqual(ChatTextSize.small.pointSize, 12)
        XCTAssertEqual(ChatTextSize.default.pointSize, 14)
        XCTAssertEqual(ChatTextSize.large.pointSize, 16)
        XCTAssertEqual(ChatTextSize.xl.pointSize, 18)

        XCTAssertNil(MonoAppearance.system.colorScheme)
        XCTAssertEqual(MonoAppearance.light.colorScheme, .light)
        XCTAssertEqual(MonoAppearance.dark.colorScheme, .dark)
    }

    func testSVGPathShapeTerminatesCleanlyOnMalformedPathData() {
        let canvas = CGRect(x: 0, y: 0, width: 24, height: 24)
        let viewBox = CGRect(x: 0, y: 0, width: 24, height: 24)
        let malformedInputs = [
            "M0 0;",
            "A 1 1 0 2 0 1 1",
            "M 10",
            "C 1 2 3",
            "???",
            "X 1 2 3",
            "M0 0 L x y",
        ]

        for raw in malformedInputs {
            let path = SVGPathShape(pathData: raw, viewBox: viewBox).path(in: canvas)
            XCTAssertNotNil(path, "Malformed path '\(raw)' must terminate cleanly without hanging")
        }
    }

    func testConcentricPortalCutoutOverscanEliminatesCornerTrianglesAtCompletion() {
        let viewport = CGRect(x: 0, y: 0, width: 393, height: 852)
        let cardFrame = CGRect(x: 24, y: 420, width: 345, height: 220)

        let closed = ConcentricPortalCutout(progress: 0, originRect: cardFrame).path(in: viewport)
        XCTAssertEqual(closed.boundingRect, viewport)

        let (holeAtEnd, cornerRadiusAtEnd) = VelaStageSpace.portalGeometry(
            in: viewport,
            originRect: cardFrame,
            progress: 1
        )
        XCTAssertEqual(holeAtEnd, viewport.insetBy(dx: -28, dy: -28))
        XCTAssertEqual(cornerRadiusAtEnd, 52)
        // Verify corner inset clears 0pt on every bezel corner: -28 + 52 * (1 - sqrt(2)/2) < 0.
        let cornerInset = -28 + cornerRadiusAtEnd * (1 - sqrt(2) / 2)
        XCTAssertLessThan(cornerInset, 0)

        // Fallback frame is used when pairingCardFrame has not settled yet.
        let (fallbackHole, _) = VelaStageSpace.portalGeometry(in: viewport, originRect: .zero, progress: 0)
        XCTAssertEqual(fallbackHole, VelaStageSpace.fallbackPairingCardFrame(in: viewport))
    }

    @MainActor
    func testBridgeSessionModelRootStageAndUnpairLifecycle() throws {
        let unpairedStore = InMemoryCredentialStore()
        let unpaired = BridgeSessionModel(credentialStore: unpairedStore, defaults: UserDefaults(suiteName: "VelaTest.unpaired.\(UUID().uuidString)")!)
        XCTAssertEqual(unpaired.rootStage, .welcome)
        XCTAssertFalse(unpaired.shouldMountMainView)
        XCTAssertTrue(unpaired.shouldMountWelcomeOverlay)

        // Cold launch with stored credentials goes straight to `.main` (zero onboarding flash).
        let stored = BridgeCredentials(
            baseURL: URL(string: "https://bridge.example.test:8443")!,
            token: "test-token",
            name: "Workstation"
        )
        let pairedStore = InMemoryCredentialStore(initial: stored)
        let paired = BridgeSessionModel(credentialStore: pairedStore, defaults: UserDefaults(suiteName: "VelaTest.paired.\(UUID().uuidString)")!)
        XCTAssertEqual(paired.rootStage, .main)
        XCTAssertTrue(paired.shouldMountMainView)
        XCTAssertFalse(paired.shouldMountWelcomeOverlay)

        // Replay transitions cleanly between `.main` and `.replayingIntro`.
        paired.beginIntroReplay()
        XCTAssertEqual(paired.rootStage, .replayingIntro)
        XCTAssertTrue(paired.isReplayingIntro)
        paired.finishIntroReplay()
        XCTAssertEqual(paired.rootStage, .main)

        // Unpair clears credentials & returns to `.welcome`.
        try paired.unpair()
        XCTAssertNil(paired.credentials)
        XCTAssertEqual(paired.rootStage, .welcome)
        XCTAssertEqual(paired.connectionStatus, .disconnected)
    }

    @MainActor
    func testUnpairInvalidatesInFlightPairingVerification() async throws {
        let store = InMemoryCredentialStore()
        let gate = OSAllocatedUnfairLock<CheckedContinuation<BridgeHealthResponse, Error>?>(initialState: nil)
        let started = expectation(description: "Health verifier started")

        let session = BridgeSessionModel(
            credentialStore: store,
            defaults: UserDefaults(suiteName: "VelaTest.inflight.\(UUID().uuidString)")!,
            healthVerifier: { _, _ in
                try await withCheckedThrowingContinuation { continuation in
                    gate.withLock { $0 = continuation }
                    started.fulfill()
                }
            }
        )

        let verifyTask = Task<Void, Error> {
            _ = try await session.verifyAndPair(
                urlString: "https://host-b.example.test:8443",
                token: "fresh-token",
                name: "Host B"
            )
        }

        await fulfillment(of: [started], timeout: 2.0)

        // User dismisses Re-pair sheet / taps Unpair while `/v1/health` is still in flight.
        try session.unpair()

        // Stale `/v1/health` resolves after unpair().
        let continuation = gate.withLock { c -> CheckedContinuation<BridgeHealthResponse, Error>? in
            let copy = c
            c = nil
            return copy
        }
        continuation?.resume(
            returning: BridgeHealthResponse(
                ok: true,
                bridgeVersion: "1.0.0",
                serverId: "srv-b",
                serverName: "Host B",
                coreVersion: "0.1.23",
                coreName: "herdr-core",
                connection: .connected
            )
        )

        do {
            try await verifyTask.value
            XCTFail("Expected stale verification to throw CancellationError after unpair()")
        } catch is CancellationError {
            // Expected.
        }

        XCTAssertNil(try store.load())
        XCTAssertNil(session.credentials)
        XCTAssertNil(session.snapshot)
        XCTAssertEqual(session.rootStage, .welcome)
    }

    @MainActor
    func testRepairingToNewHostClearsPreviousHostSnapshot() async throws {
        let hostACreds = BridgeCredentials(
            baseURL: URL(string: "https://host-a.example.test:8443")!,
            token: "token-a",
            name: "Host A"
        )
        let store = InMemoryCredentialStore(initial: hostACreds)
        let session = BridgeSessionModel(
            credentialStore: store,
            defaults: UserDefaults(suiteName: "VelaTest.switch.\(UUID().uuidString)")!,
            healthVerifier: { _, _ in
                BridgeHealthResponse(
                    ok: true,
                    bridgeVersion: "1.0.0",
                    serverId: "srv-b",
                    serverName: "Host B",
                    coreVersion: "0.1.23",
                    coreName: "herdr-core",
                    connection: .connected
                )
            }
        )

        let hostASnapshot = HerdrSnapshot(
            connection: .connected,
            version: "0.1.23",
            terminals: [HerdrTerminal(address: "t-from-a", title: "Host A Agent", state: "live")]
        )
        session.apply(.snapshot(hostASnapshot))
        session.pendingTerminalAddress = "t-from-a"
        XCTAssertEqual(session.snapshot?.terminals.count, 1)

        let resolvedName = try await session.verifyAndPair(
            urlString: "https://host-b.example.test:8443",
            token: "token-b",
            name: "Host B"
        )

        XCTAssertEqual(resolvedName, "Host B")
        XCTAssertEqual(session.credentials?.name, "Host B")
        XCTAssertEqual(try store.load()?.name, "Host B")
        XCTAssertNil(session.snapshot, "Previous host's snapshot must be cleared when switching credentials")
        XCTAssertNil(session.pendingTerminalAddress, "Previous host's pending deep-link target must be cleared")
        XCTAssertEqual(session.connectionStatus, .connecting)
    }

    @MainActor
    func testBridgeSessionModelPersistsSortModeAndResolvesRecentlyCreatedTerminal() {
        let suiteName = "VelaTest.sort.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let stored = BridgeCredentials(
            baseURL: URL(string: "https://bridge.example.test:8443")!,
            token: "test-token",
            name: "Workstation"
        )
        let store = InMemoryCredentialStore(initial: stored)

        let sessionA = BridgeSessionModel(credentialStore: store, defaults: defaults)
        XCTAssertEqual(sessionA.sidebarSortMode, .space)
        sessionA.sidebarSortMode = .status

        let sessionB = BridgeSessionModel(credentialStore: store, defaults: defaults)
        XCTAssertEqual(sessionB.sidebarSortMode, .status)

        // Snapshot lookup takes precedence over fallback cache.
        let snapshotTerminal = HerdrTerminal(address: "t-live", title: "From Snapshot", state: "live")
        sessionB.apply(.snapshot(HerdrSnapshot(connection: .connected, terminals: [snapshotTerminal])))
        XCTAssertEqual(sessionB.terminal(for: "t-live")?.title, "From Snapshot")
        XCTAssertNil(sessionB.terminal(for: "t-missing"))
    }

    @MainActor
    func testTerminalWidthModeAndStatusMarkStates() {
        XCTAssertEqual(TerminalWidthMode.allCases, [.fixed80, .fit])
        XCTAssertEqual(TerminalWidthMode.fixed80.label, "80c")
        XCTAssertEqual(TerminalWidthMode.fit.label, "Fit")

        for state in [HerdrStatusMarkState.thinking, .working, .blocked, .thought, .done, .loading] {
            let view = VelaStatusMark(state: state, size: 14)
            XCTAssertEqual(view.state, state)
        }
    }

    @MainActor
    func testDetachAndClearActiveTerminalTransmitWhenCallerTaskIsCancelled() async throws {
        let token = "cancel-detach-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }

        let session = try await VelaTestHelpers.connectLoopbackSession(
            port: server.port,
            token: token,
            label: "LoopbackCancelDetach"
        )
        defer { try? session.unpair() }

        // Invoke detachTerminal and setActiveTerminal(nil) from an already-cancelled Task
        // (mirroring SwiftUI `.task(id:)` teardown on navigation pop, chip switch, or background).
        let cancelledParent = Task { @MainActor in
            withUnsafeCurrentTask { $0?.cancel() }
            XCTAssertTrue(Task.isCancelled)
            await session.detachTerminal(streamId: "stream-cancel-check")
            await session.setActiveTerminal(nil)
        }
        await cancelledParent.value

        let received = await server.waitForMethods(["detach", "setActiveTerminal"], timeout: 4.0)
        XCTAssertTrue(received.contains("detach"), "Expected herdr.detach over WS even when caller task is cancelled; got \(received)")
        XCTAssertTrue(received.contains("setActiveTerminal"), "Expected herdr.setActiveTerminal(nil) over WS even when caller task is cancelled; got \(received)")
    }

    @MainActor
    func testProtected80cModePreservesExactRemoteColsAndRowsAcrossKeyboardHeightChanges() {
        let container = VelaSwiftTermContainerView(frame: CGRect(x: 0, y: 0, width: 393, height: 620))
        container.applyAppearance(colorScheme: .dark, textSize: .default)
        container.setWidthMode(.fixed80)
        container.applyRemoteSize(cols: 96, rows: 32)
        container.layoutIfNeeded()

        let initialGrid = container.currentGridSize
        XCTAssertEqual(initialGrid.cols, 96, "Protected mode must match remote cols exactly")
        XCTAssertEqual(initialGrid.rows, 32, "Protected mode must match remote rows exactly")
        XCTAssertTrue(container.viewportScrollView.isScrollEnabled)

        // Simulate iOS software keyboard rising and shrinking visible viewport height.
        container.frame = CGRect(x: 0, y: 0, width: 393, height: 260)
        container.setNeedsLayout()
        container.layoutIfNeeded()

        let keyboardGrid = container.currentGridSize
        XCTAssertEqual(keyboardGrid.cols, 96, "Remote cols must stay unchanged when keyboard opens")
        XCTAssertEqual(keyboardGrid.rows, 32, "Remote rows must stay unchanged when keyboard opens")
        XCTAssertTrue(container.viewportScrollView.isScrollEnabled)
        XCTAssertGreaterThan(container.viewportScrollView.contentSize.height, 260)

        // Verify narrower remote dimensions (< 80 cols) are preserved verbatim without forcing >= 80.
        container.applyRemoteSize(cols: 70, rows: 20)
        container.layoutIfNeeded()
        let narrowGrid = container.currentGridSize
        XCTAssertEqual(narrowGrid.cols, 70)
        XCTAssertEqual(narrowGrid.rows, 20)
    }

    @MainActor
    func testSendPTYInputFailsLoudlyWhenBridgeDisconnected() async {
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(),
            defaults: UserDefaults(suiteName: "VelaTest.ptyWriteFail.\(UUID().uuidString)")!
        )

        do {
            try await session.sendPTYInput(streamId: "stream-offline", data: Data("ls\r".utf8))
            XCTFail("Expected sendPTYInput to fail loudly when disconnected")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .notConnected)
        } catch {
            XCTFail("Unexpected error type: \(error)")
        }
    }
}
