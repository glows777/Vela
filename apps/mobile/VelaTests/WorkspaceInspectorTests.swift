import os
import VelaProtocol
import VelaTestSupport
@testable import VelaUI
import XCTest

final class WorkspaceInspectorTests: XCTestCase {
    @MainActor
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        try await VelaTestHelpers.connectLoopbackSession(port: port, token: token, label: "workspace-inspector")
    }

    @MainActor
    func testWorkspaceInspectorControllerEndToEndAndSwitchGuard() async throws {
        let token = "s6-inspector-unit-token"
        let server = try Self.makeWorkspaceInspectorMockServer(expectedToken: token)
        defer { server.stop() }
        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        var observedDirtyCount = -1
        let controller = WorkspaceInspectorController(address: "t-claude") { count in
            observedDirtyCount = count
        }

        await controller.loadGitStatus(session: session)
        XCTAssertEqual(controller.dirtyCount, 2)
        XCTAssertEqual(observedDirtyCount, 2)
        XCTAssertEqual(controller.stagedFiles.count, 1)
        XCTAssertEqual(controller.unstagedFiles.count, 1)

        await controller.stage(paths: .paths(["apps/mobile/Vela.swift"]), label: "stage", session: session)
        XCTAssertEqual(controller.stagedFiles.count, 2)
        XCTAssertEqual(controller.unstagedFiles.count, 0)

        controller.commitMessage = "feat: ship inspector"
        await controller.commit(stageAll: false, session: session)
        XCTAssertEqual(controller.commitMessage, "")
        XCTAssertEqual(controller.commitFeedback, VelaL10n.tr("Committed \("c0ffee1")"))
        XCTAssertEqual(controller.dirtyCount, 0)
        XCTAssertEqual(observedDirtyCount, 0)

        await controller.push(session: session)
        XCTAssertEqual(controller.pushFeedback, "Pushed 1 commit to origin/main")

        await controller.loadDirectory("", session: session)
        XCTAssertEqual(controller.dirListing?.entries.count, 2)

        controller.fileSearchQuery = "Vela"
        await controller.runFileSearch(session: session)
        XCTAssertEqual(controller.searchResult?.entries.first?.path, "apps/mobile/Vela.swift")

        // Terminal switch clears commitMessage, in-flight flags, and state cleanly.
        controller.commitMessage = "unsent commit for t-claude"
        controller.switchTarget(to: "t-codex")
        XCTAssertNil(controller.gitStatus)
        XCTAssertNil(controller.dirListing)
        XCTAssertEqual(controller.commitMessage, "")
        XCTAssertFalse(controller.isLoadingStatus)
        XCTAssertFalse(controller.isLoadingLog)
        XCTAssertFalse(controller.isLoadingFiles)
        XCTAssertFalse(controller.isCommitting)
        XCTAssertFalse(controller.isPushing)
        XCTAssertEqual(controller.targetAddress, "t-codex")

        // Unique TerminalNavRoute guarantees re-targeting same address after internal jumps pushes fresh route.
        let r1 = TerminalNavRoute(address: "t-claude")
        let r2 = TerminalNavRoute(address: "t-claude")
        XCTAssertNotEqual(r1, r2)
        XCTAssertEqual(r1.address, r2.address)
    }

    @MainActor
    func testBridgeInfoNotificationsAndHerdrMachineSettingsRPCs() async throws {
        let token = "s6-bridge-settings-token"
        let server = try Self.makeWorkspaceInspectorMockServer(expectedToken: token)
        defer { server.stop() }
        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let info = try await session.getBridgeInfo()
        XCTAssertEqual(info.coreVersion, "0.1.23")
        XCTAssertEqual(info.velaDaemonConnected, true)
        XCTAssertEqual(info.connectedClients, 2)

        let savedNotif = try await session.saveNotificationSettings(
            BridgeNotificationSettingsPatch(
                barkEnabled: true,
                barkUrl: .set("https://api.day.app/demo-key"),
                barkGroup: .set("Vela")
            )
        )
        XCTAssertTrue(savedNotif.barkEnabled)
        XCTAssertEqual(savedNotif.barkUrl, "https://api.day.app/demo-key")

        let testRes = try await session.testNotification(channel: .all)
        XCTAssertTrue(testRes.ok)
        XCTAssertEqual(testRes.delivered, [.bark])

        try await session.machineConnect("linux-box")
        try await session.machineAdd(HerdrMachineAddInput(target: "dev@linux-box.ts.net", name: "linux-box"))
        try await session.machineRename(HerdrMachineRenameInput(machine: "linux-box", newName: "build-box"))
        try await session.machineRm("build-box")

        let herdrSettings = try await session.saveHerdrSettings(
            HerdrSettingsPatch(bypassPermissionsByDefault: false, mutedTerminals: [])
        )
        XCTAssertFalse(herdrSettings.bypassPermissionsByDefault)
        XCTAssertTrue(herdrSettings.mutedTerminals.isEmpty)

        let methods = server.recordedMethods()
        XCTAssertTrue(methods.contains("bridge:getBridgeInfo"))
        XCTAssertTrue(methods.contains("bridge:saveNotificationSettings"))
        XCTAssertTrue(methods.contains("bridge:testNotification"))
        XCTAssertTrue(methods.contains("herdr:machineConnect"))
        XCTAssertTrue(methods.contains("herdr:machineAdd"))
        XCTAssertTrue(methods.contains("herdr:machineRename"))
        XCTAssertTrue(methods.contains("herdr:machineRm"))
        XCTAssertTrue(methods.contains("herdr:saveSettings"))
    }

    @MainActor
    func testNotificationSettingsControllerBlocksWritesUntilLoadedAndResetsOnHostChange() async throws {
        let token = "s6-notif-gate-token"
        let server = try Self.makeWorkspaceInspectorMockServer(expectedToken: token)
        defer { server.stop() }
        server.setError(method: "bridge:getNotificationSettings", code: "internal_error", message: "Config file unreadable")

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = NotificationSettingsController()
        XCTAssertFalse(controller.hasLoadedSettings)
        XCTAssertFalse(controller.canWriteBridgeSettings(isConnected: true))

        // Failed load keeps writes gated so default empty URLs never emit `.clear`.
        await controller.loadBridgeSettings(session: session)
        XCTAssertFalse(controller.hasLoadedSettings)
        XCTAssertTrue(controller.loadBridgeError?.contains("Config file unreadable") == true)
        XCTAssertFalse(controller.canWriteBridgeSettings(isConnected: true))

        await controller.saveBridgeSettings(session: session)
        await controller.sendTestNotification(session: session)
        let methodsBeforeLoad = server.recordedMethods()
        XCTAssertFalse(methodsBeforeLoad.contains("bridge:saveNotificationSettings"))
        XCTAssertFalse(methodsBeforeLoad.contains("bridge:testNotification"))

        // Once initial load succeeds, form hydrates and writes are enabled.
        server.clearError(method: "bridge:getNotificationSettings")
        await controller.loadBridgeSettings(session: session)
        XCTAssertTrue(controller.hasLoadedSettings)
        XCTAssertNil(controller.loadBridgeError)
        XCTAssertTrue(controller.barkEnabled)
        XCTAssertEqual(controller.barkUrl, "https://api.day.app/existing-key")
        XCTAssertTrue(controller.canWriteBridgeSettings(isConnected: true))

        await controller.saveBridgeSettings(session: session)
        XCTAssertTrue(server.recordedMethods().contains("bridge:saveNotificationSettings"))

        // Switching bridge host resets load state immediately.
        controller.syncHostIdentity("https://other-host.ts.net")
        XCTAssertFalse(controller.hasLoadedSettings)
        XCTAssertFalse(controller.canWriteBridgeSettings(isConnected: true))
    }

    @MainActor
    func testCommitPreservesMessageEditsMadeWhileCommitIsInFlight() async throws {
        let token = "s6-commit-edit-token"
        let server = try Self.makeWorkspaceInspectorMockServer(expectedToken: token)
        defer { server.stop() }
        server.setDelay(method: "workspace:commit", seconds: 0.2)

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = WorkspaceInspectorController(address: "t-claude") { _ in }
        await controller.loadGitStatus(session: session)

        controller.commitMessage = "first commit message"
        let commitTask = Task { @MainActor in
            await controller.commit(stageAll: false, session: session)
        }
        let committingStarted = try await VelaTestHelpers.waitUntil(timeout: .seconds(2)) {
            controller.isCommitting
        }
        XCTAssertTrue(committingStarted)
        XCTAssertTrue(controller.isCommitting)

        // Caller edits commitMessage while the remote commit RPC is still awaiting.
        controller.commitMessage = "follow-up commit draft"
        await commitTask.value

        XCTAssertFalse(controller.isCommitting)
        XCTAssertEqual(controller.commitMessage, "follow-up commit draft")
        XCTAssertEqual(controller.commitFeedback, VelaL10n.tr("Committed \("c0ffee1")"))
    }

    private static func makeWorkspaceInspectorMockServer(expectedToken: String) throws -> MockBridgeLoopbackServer {
        struct RepoFlags: Sendable {
            var stagedAll = false
            var committed = false
        }
        let repoFlags = OSAllocatedUnfairLock<RepoFlags>(initialState: RepoFlags())
        @Sendable func gitStatusDict() -> [String: Any] {
            let snapshot = repoFlags.withLock { $0 }
            let files: [[String: Any]]
            if snapshot.committed {
                files = []
            } else if snapshot.stagedAll {
                files = [
                    ["path": "README.md", "status": "M", "staged": true, "additions": 4, "deletions": 1, "binary": false],
                    ["path": "apps/mobile/Vela.swift", "status": "M", "staged": true, "additions": 12, "deletions": 2, "binary": false],
                ]
            } else {
                files = [
                    ["path": "README.md", "status": "M", "staged": true, "additions": 4, "deletions": 1, "binary": false],
                    ["path": "apps/mobile/Vela.swift", "status": "M", "staged": false, "additions": 12, "deletions": 2, "binary": false],
                ]
            }
            return [
                "isRepo": true, "branch": "main", "upstream": "origin/main",
                "ahead": snapshot.committed ? 1 : 0, "behind": 0, "files": files,
                "totalAdditions": snapshot.committed ? 0 : 16, "totalDeletions": snapshot.committed ? 0 : 3,
            ]
        }

        return try MockBridgeLoopbackServer(expectedToken: expectedToken) { req, _ in
            let body = req.payload
            switch (req.scope, req.method) {
            case ("workspace", "gitStatus"):
                return .json(gitStatusDict())
            case ("workspace", "stage"):
                repoFlags.withLock { $0.stagedAll = true }
                return .json(gitStatusDict())
            case ("workspace", "commit"):
                repoFlags.withLock { $0.committed = true }
                return .json(["sha": "c0ffee1234567890", "status": gitStatusDict()])
            case ("workspace", "push"):
                return .json(["summary": "Pushed 1 commit to origin/main"])
            case ("workspace", "gitLog"):
                return .json([
                    "isRepo": true, "branch": "main", "ahead": 1, "behind": 0,
                    "commits": [["sha": "c0ffee1234567890", "shortSha": "c0ffee1", "subject": "feat: ship inspector", "author": "Vela", "relativeTime": "just now", "unpushed": true]],
                ])
            case ("workspace", "listDir"):
                return .json([
                    "rootName": "Vela", "dir": "", "truncated": false,
                    "entries": [
                        ["name": "apps", "path": "apps", "kind": "dir"],
                        ["name": "README.md", "path": "README.md", "kind": "file", "size": 2048],
                    ],
                ])
            case ("workspace", "searchFiles"):
                return .json([
                    "rootName": "Vela", "truncated": false,
                    "entries": [["name": "Vela.swift", "path": "apps/mobile/Vela.swift", "kind": "file", "size": 1024]],
                ])
            case ("bridge", "getBridgeInfo"):
                return .json([
                    "bridgeVersion": "0.14.0", "serverId": "srv-1", "serverName": "Workstation",
                    "coreVersion": "0.1.23", "coreName": "herdr-core", "connection": "connected",
                    "velaDaemonConnected": true, "connectedClients": 2, "uptimeMs": 90_000,
                ])
            case ("bridge", "getNotificationSettings"):
                return .json([
                    "barkEnabled": true, "barkUrl": "https://api.day.app/existing-key", "barkGroup": "Vela",
                    "larkEnabled": false, "larkWebhookUrl": NSNull(),
                    "notifyOnBlocked": true, "notifyOnTurnComplete": true,
                ])
            case ("bridge", "saveNotificationSettings"):
                let patch = body["patch"] as? [String: Any] ?? [:]
                return .json([
                    "barkEnabled": patch["barkEnabled"] as? Bool ?? false,
                    "barkUrl": patch["barkUrl"] ?? NSNull(),
                    "barkGroup": patch["barkGroup"] ?? "Vela",
                    "larkEnabled": patch["larkEnabled"] as? Bool ?? false,
                    "larkWebhookUrl": patch["larkWebhookUrl"] ?? NSNull(),
                    "notifyOnBlocked": true, "notifyOnTurnComplete": true,
                ])
            case ("bridge", "testNotification"):
                return .json(["ok": true, "delivered": ["bark"], "errors": []])
            case ("herdr", "saveSettings"):
                let patch = body["patch"] as? [String: Any] ?? [:]
                return .json([
                    "suppressWhenHerdrFrontmost": true,
                    "bypassPermissionsByDefault": patch["bypassPermissionsByDefault"] as? Bool ?? true,
                    "notifyOnTurnComplete": patch["notifyOnTurnComplete"] as? Bool ?? true,
                    "mutedTerminals": patch["mutedTerminals"] as? [String] ?? [],
                    "mutedSpaces": patch["mutedSpaces"] as? [String] ?? [],
                ])
            default:
                return .null
            }
        }
    }
}
