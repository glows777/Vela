import os
import VelaTestSupport
import XCTest

@MainActor
final class WorkspaceInspectorUITests: XCTestCase {
    func testSlice6WorkspaceInspectorSettingsNotificationsAndDeepLink() throws {
        let token = "slice6-inspector-ui-token"
        let server = try WorkspaceInspectorUIMockServer(expectedToken: token)
        defer { server.stop() }

        let app = launchCleanApp()
        pair(app: app, port: server.port, token: token)

        // Ensure Mono Light first.
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 4))
        app.tabBars.buttons["Settings"].tap()
        if app.buttons["Light"].waitForExistence(timeout: 3) {
            app.buttons["Light"].tap()
        }
        app.tabBars.buttons["Inbox"].tap()

        // 1. Open Claude session -> tap ±2 orb -> inspect Changes, Diff, Stage & Commit, Commits/Push, Files + @ Mention.
        let claudeRow = app.staticTexts["Inspector Polish"]
        XCTAssertTrue(claudeRow.waitForExistence(timeout: 6))
        claudeRow.tap()

        let inspectorBtn = app.buttons["workspaceInspectorButton"]
        XCTAssertTrue(inspectorBtn.waitForExistence(timeout: 6))
        XCTAssertTrue(inspectorBtn.wait(for: \.label, toEqual: "Workspace Inspector, 2 changed files", timeout: 5))
        inspectorBtn.tap()

        XCTAssertTrue(app.segmentedControls["inspectorTabPicker"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["changedFile_unstaged_apps/mobile/Vela.swift"].waitForExistence(timeout: 5))
        Thread.sleep(forTimeInterval: 0.25)
        attachScreenshot("Slice6_01_InspectorChanges_Light")

        // Tap unstaged file -> verify Unified Diff viewer.
        app.buttons["changedFile_unstaged_apps/mobile/Vela.swift"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspaceDiffView"].waitForExistence(timeout: 5))
        Thread.sleep(forTimeInterval: 0.2)
        attachScreenshot("Slice6_02_InspectorDiff_Light")

        // Navigate back to Changes, enter commit message, Stage All & Commit.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let commitInput = app.textFields["inspectorCommitInput"].waitForExistence(timeout: 3)
            ? app.textFields["inspectorCommitInput"]
            : app.textViews["inspectorCommitInput"]
        XCTAssertTrue(commitInput.waitForExistence(timeout: 4))
        commitInput.tap()
        commitInput.typeText("feat(ios): ship workspace inspector")
        let stageAllCommit = app.buttons["inspectorStageAllCommitButton"]
        XCTAssertTrue(stageAllCommit.waitForExistence(timeout: 4))
        stageAllCommit.tap()
        XCTAssertTrue(server.waitForFlag(\.committed, timeout: 5.0))

        // Switch to Commits tab -> Push -> open Commit Detail -> Copy SHA.
        app.segmentedControls["inspectorTabPicker"].buttons["Commits"].tap()
        let pushBtn = app.buttons["inspectorPushButton"]
        XCTAssertTrue(pushBtn.waitForExistence(timeout: 5))
        pushBtn.tap()
        XCTAssertTrue(server.waitForFlag(\.pushed, timeout: 5.0))

        let commitRow = app.buttons["commitRow_c0ffee1"]
        XCTAssertTrue(commitRow.waitForExistence(timeout: 5))
        commitRow.tap()
        XCTAssertTrue(app.buttons["copyCommitShaButton"].waitForExistence(timeout: 5))
        app.buttons["copyCommitShaButton"].tap()
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // Switch to Files tab -> open file preview -> tap @ Mention -> sheet dismisses and inserts into Chat composer.
        app.segmentedControls["inspectorTabPicker"].buttons["Files"].tap()
        let fileRow = app.buttons["fileEntry_apps/mobile/Vela.swift"]
        XCTAssertTrue(fileRow.waitForExistence(timeout: 5))
        fileRow.tap()
        XCTAssertTrue(app.buttons["filePreviewMentionButton"].waitForExistence(timeout: 5))
        app.buttons["filePreviewMentionButton"].tap()

        let composerInput = app.textFields["chatComposerInput"].waitForExistence(timeout: 4)
            ? app.textFields["chatComposerInput"]
            : app.textViews["chatComposerInput"]
        XCTAssertTrue(composerInput.waitForExistence(timeout: 4))
        XCTAssertTrue(
            (composerInput.value as? String ?? "").contains("@apps/mobile/Vela.swift"),
            "Expected @ Mention to insert into Chat composer draft"
        )

        // 2. Switch to OLED Dark in Settings -> inspect Bridge Info, Remote Machines, Push Webhooks & Herdr.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 4))
        app.tabBars.buttons["Settings"].tap()
        XCTAssertTrue(app.buttons["OLED Dark"].waitForExistence(timeout: 4))
        app.buttons["OLED Dark"].tap()

        XCTAssertTrue(app.descendants(matching: .any)["bridgeInfoDetails"].waitForExistence(timeout: 5))
        app.swipeUp()
        XCTAssertTrue(app.buttons["reconnectMachine_linux-box"].waitForExistence(timeout: 5))
        Thread.sleep(forTimeInterval: 0.25)
        attachScreenshot("Slice6_03_Settings_Dark")

        app.buttons["reconnectMachine_linux-box"].tap()
        XCTAssertTrue(server.waitForFlag(\.machineReconnected, timeout: 4.0))

        // Open Notifications & Herdr -> Send Test -> verify delivered feedback -> Unmute agent.
        let notifLink = app.buttons["settingsNotificationsLink"]
        if !notifLink.exists {
            app.swipeUp()
        }
        XCTAssertTrue(notifLink.waitForExistence(timeout: 4))
        notifLink.tap()
        let sendTest = app.buttons["sendTestNotificationButton"]
        XCTAssertTrue(sendTest.waitForExistence(timeout: 5))
        sendTest.tap()
        XCTAssertTrue(server.waitForFlag(\.testedNotification, timeout: 4.0))
        XCTAssertTrue(app.descendants(matching: .any)["notificationFeedbackBanner"].waitForExistence(timeout: 4))

        // 3. Verify end-to-end `vela://terminal/t-codex` deep link routes directly into Codex AgentDetailShellView.
        app.open(URL(string: "vela://terminal/t-codex")!)
        XCTAssertTrue(app.staticTexts["Bridge Server"].waitForExistence(timeout: 6))

        // Capture OLED Dark Workspace Inspector Files sheet.
        XCTAssertTrue(app.buttons["workspaceInspectorButton"].waitForExistence(timeout: 5))
        app.buttons["workspaceInspectorButton"].tap()
        XCTAssertTrue(app.segmentedControls["inspectorTabPicker"].waitForExistence(timeout: 5))
        app.segmentedControls["inspectorTabPicker"].buttons["Files"].tap()
        XCTAssertTrue(app.buttons["fileEntry_apps/mobile/Vela.swift"].waitForExistence(timeout: 5))
        Thread.sleep(forTimeInterval: 0.25)
        attachScreenshot("Slice6_04_InspectorFiles_Dark")

        app.buttons["inspectorDoneButton"].tap()

        // Restore System appearance and unpair cleanly.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.tabBars.buttons["Settings"].tap()
        if !app.buttons["System"].exists {
            app.swipeDown()
        }
        if app.buttons["System"].waitForExistence(timeout: 3) {
            app.buttons["System"].tap()
        }
        if !app.buttons["unpairBridge"].exists {
            app.swipeDown()
        }
        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 6))
        unpair.tap()
        XCTAssertTrue(app.buttons["scanQR"].waitForExistence(timeout: 6))
    }
}

private final class WorkspaceInspectorUIMockServer: @unchecked Sendable {
    struct Flags: Sendable {
        var committed = false
        var pushed = false
        var machineReconnected = false
        var testedNotification = false
    }

    var port: UInt16 { server.port }
    private let server: MockBridgeLoopbackServer
    private let flags = OSAllocatedUnfairLock<Flags>(initialState: Flags())

    init(expectedToken: String) throws {
        let flags = self.flags
        @Sendable func gitStatusPayload() -> [String: Any] {
            let isCommitted = flags.withLock(\.committed)
            let files: [[String: Any]] = isCommitted ? [] : [
                ["path": "README.md", "status": "M", "staged": true, "additions": 6, "deletions": 1, "binary": false],
                ["path": "apps/mobile/Vela.swift", "status": "M", "staged": false, "additions": 18, "deletions": 3, "binary": false],
            ]
            return [
                "isRepo": true, "branch": "main", "upstream": "origin/main",
                "ahead": isCommitted ? 1 : 0, "behind": 0, "files": files,
                "totalAdditions": isCommitted ? 0 : 24, "totalDeletions": isCommitted ? 0 : 4,
            ]
        }

        self.server = try MockBridgeLoopbackServer(
            expectedToken: expectedToken,
            serverId: "srv-s6",
            serverName: "Mac Studio",
            initialSnapshotJSON: Self.snapshotJSON,
            onRequest: { req, _ in
                let body = req.payload
                switch (req.scope, req.method) {
                case ("herdr", "getTranscript"):
                    let terminal = body["terminal"] as? String ?? "t-claude"
                    return .json([
                        "terminal": terminal,
                        "binding": ["kind": "file", "engine": terminal == "t-codex" ? "codex" : "claude", "sessionId": "s-\(terminal)", "source": "/tmp/\(terminal).jsonl"],
                        "messages": [["id": "m1", "sessionId": terminal, "role": "assistant", "text": "Workspace changes are ready to inspect and commit.", "createdAt": "2026-12-20T08:00:00Z"]],
                        "hasEarlier": false, "totalLines": 1,
                    ])
                case ("herdr", "getSettings"):
                    return .json([
                        "suppressWhenHerdrFrontmost": true, "bypassPermissionsByDefault": true,
                        "notifyOnTurnComplete": true, "mutedTerminals": ["t-codex"], "mutedSpaces": [],
                    ])
                case ("herdr", "saveSettings"):
                    let patch = body["patch"] as? [String: Any] ?? [:]
                    return .json([
                        "suppressWhenHerdrFrontmost": true,
                        "bypassPermissionsByDefault": patch["bypassPermissionsByDefault"] as? Bool ?? true,
                        "notifyOnTurnComplete": patch["notifyOnTurnComplete"] as? Bool ?? true,
                        "mutedTerminals": patch["mutedTerminals"] as? [String] ?? [],
                        "mutedSpaces": patch["mutedSpaces"] as? [String] ?? [],
                    ])
                case ("herdr", "machineConnect"):
                    flags.withLock { $0.machineReconnected = true }
                    return .null
                case ("herdr", "listCommands"):
                    return .json([])
                case ("bridge", "getBridgeInfo"):
                    return .json([
                        "bridgeVersion": "0.14.0", "serverId": "srv-s6", "serverName": "Mac Studio",
                        "coreVersion": "0.1.23", "coreName": "herdr-core", "connection": "connected",
                        "velaDaemonConnected": true, "connectedClients": 2, "uptimeMs": 320_000,
                    ])
                case ("bridge", "getNotificationSettings"):
                    return .json([
                        "barkEnabled": true, "barkUrl": "https://api.day.app/demo-device-key", "barkGroup": "Vela",
                        "larkEnabled": false, "larkWebhookUrl": NSNull(),
                        "notifyOnBlocked": true, "notifyOnTurnComplete": true,
                    ])
                case ("bridge", "saveNotificationSettings"):
                    let patch = body["patch"] as? [String: Any] ?? [:]
                    return .json([
                        "barkEnabled": patch["barkEnabled"] as? Bool ?? true,
                        "barkUrl": patch["barkUrl"] ?? "https://api.day.app/demo-device-key",
                        "barkGroup": patch["barkGroup"] ?? "Vela",
                        "larkEnabled": patch["larkEnabled"] as? Bool ?? false,
                        "larkWebhookUrl": patch["larkWebhookUrl"] ?? NSNull(),
                        "notifyOnBlocked": true, "notifyOnTurnComplete": true,
                    ])
                case ("bridge", "testNotification"):
                    flags.withLock { $0.testedNotification = true }
                    return .json(["ok": true, "delivered": ["bark"], "errors": []])
                case ("workspace", "gitStatus"):
                    return .json(gitStatusPayload())
                case ("workspace", "gitDiff"), ("workspace", "gitCommitDiff"):
                    return .json([
                        "path": "apps/mobile/Vela.swift",
                        "text": """
                        diff --git a/apps/mobile/Vela.swift b/apps/mobile/Vela.swift
                        index 2a19d3e..9f4c12b 100644
                        --- a/apps/mobile/Vela.swift
                        +++ b/apps/mobile/Vela.swift
                        @@ -12,4 +12,6 @@ struct VelaStage {
                             let connection: String
                        -    let inspectorEnabled = false
                        +    let inspectorEnabled = true
                        +    let deepLinkRoute = "vela://terminal"
                         }
                        """,
                        "binary": false, "truncated": false,
                    ])
                case ("workspace", "commit"):
                    flags.withLock { $0.committed = true }
                    return .json(["sha": "c0ffee1234567890", "status": gitStatusPayload()])
                case ("workspace", "push"):
                    flags.withLock { $0.pushed = true }
                    return .json(["summary": "Pushed 1 commit to origin/main"])
                case ("workspace", "gitLog"):
                    return .json([
                        "isRepo": true, "branch": "main", "ahead": 1, "behind": 0,
                        "commits": [
                            ["sha": "c0ffee1234567890", "shortSha": "c0ffee1", "subject": "feat(ios): ship workspace inspector", "body": "Added Changes, Commits, and Files tabs with @ Mention.", "author": "Vela", "relativeTime": "just now", "unpushed": true],
                            ["sha": "a1b2c3d4e5f60708", "shortSha": "a1b2c3d", "subject": "feat(ios): structured 5-engine Chat", "author": "Vela", "relativeTime": "18m ago", "unpushed": false],
                        ],
                    ])
                case ("workspace", "gitCommitDetail"):
                    return .json([
                        "commit": ["sha": "c0ffee1234567890", "shortSha": "c0ffee1", "subject": "feat(ios): ship workspace inspector", "body": "Added Changes, Commits, and Files tabs with @ Mention.", "author": "Vela", "relativeTime": "just now", "unpushed": true],
                        "files": [["path": "apps/mobile/Vela.swift", "status": "M", "additions": 2, "deletions": 1, "binary": false]],
                    ])
                case ("workspace", "listDir"):
                    return .json([
                        "rootName": "Vela", "dir": "", "truncated": false,
                        "entries": [
                            ["name": "apps", "path": "apps", "kind": "dir"],
                            ["name": "Vela.swift", "path": "apps/mobile/Vela.swift", "kind": "file", "size": 1480],
                            ["name": "README.md", "path": "README.md", "kind": "file", "size": 3120],
                        ],
                    ])
                case ("workspace", "readFile"):
                    return .json([
                        "path": "apps/mobile/Vela.swift",
                        "content": "import SwiftUI\n\nstruct VelaStage {\n    let connection = \"tailscale\"\n    let inspectorEnabled = true\n}\n",
                        "size": 102, "binary": false, "truncated": false, "lineCount": 6,
                    ])
                default:
                    return .null
                }
            }
        )
    }

    func waitForFlag(_ keyPath: KeyPath<Flags, Bool> & Sendable, timeout: TimeInterval) -> Bool {
        MockBridgeLoopbackServer.waitUntil(timeout: timeout) {
            self.flags.withLock { $0[keyPath: keyPath] }
        }
    }

    func stop() {
        server.stop()
    }

    private static var snapshotJSON: String {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let claudeTerm: [String: Any] = [
            "address": "t-claude", "engine": "claude", "name": "ios-s6", "title": "Inspector Polish",
            "labels": ["herdr.space": "sp-vela", "herdr.pinned": "1"], "argv": ["claude"],
            "cwd": "/workspace/vela", "state": "live", "created_ms": now - 300_000, "finished_ms": NSNull(),
            "pid": 4102, "parent": NSNull(), "cols": 120, "rows": 36, "keep": true, "reason": NSNull(),
            "exit_code": NSNull(), "signal": NSNull(), "turn": 2, "reported": true,
            "status": ["state": "idle", "app": "claude-code", "title": "Ready", "msg": NSNull(), "kind": NSNull(), "progress": NSNull()],
            "status_ms": now - 30_000, "records": [:],
            "foreground": ["pid": 4105, "name": "claude", "argv": ["claude"], "cwd": "/workspace/vela"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-claude",
        ]
        let codexTerm: [String: Any] = [
            "address": "t-codex", "engine": "codex", "name": "bridge-server", "title": "Bridge Server",
            "labels": ["herdr.space": "sp-vela"], "argv": ["codex"], "cwd": "/workspace/vela/apps/desktop",
            "state": "live", "created_ms": now - 600_000, "finished_ms": NSNull(), "pid": 4201,
            "parent": NSNull(), "cols": 120, "rows": 36, "keep": false, "reason": NSNull(),
            "exit_code": NSNull(), "signal": NSNull(), "turn": 3, "reported": true,
            "status": ["state": "idle", "app": "codex", "title": "Ready", "msg": NSNull(), "kind": NSNull(), "progress": NSNull()],
            "status_ms": now - 90_000, "records": [:],
            "foreground": ["pid": 4205, "name": "codex", "argv": ["codex"], "cwd": "/workspace/vela/apps/desktop"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-codex",
        ]
        let items: [[String: Any]] = [
            ["terminal": claudeTerm, "kind": "agent", "title": "Inspector Polish", "engineTag": "claude", "tone": "idle", "statusMark": NSNull(), "pinned": true, "depth": 0, "paneDepth": 0, "activityMs": now - 30_000, "attentionRank": 2],
            ["terminal": codexTerm, "kind": "agent", "title": "Bridge Server", "engineTag": "codex", "tone": "idle", "statusMark": NSNull(), "pinned": false, "depth": 0, "paneDepth": 0, "activityMs": now - 90_000, "attentionRank": 2],
        ]
        let payload: [String: Any] = [
            "type": "event",
            "event": "snapshot",
            "data": [
                "connection": "connected", "version": "0.1.23", "coreName": "herdr-core",
                "features": ["attach.automatic_input"],
                "terminals": [claudeTerm, codexTerm],
                "machines": [[
                    "name": "linux-box", "target": "dev@linux-box.ts.net", "id": "m-1",
                    "host": "linux-box", "version": "0.1.23", "state": "needs_login",
                    "session": NSNull(), "temporary": false, "via": false, "since_ms": now - 120_000,
                    "why": "SSH host authentication required", "keeps_running_after_logout": false,
                    "logout_linger_user": "dev",
                ]],
                "docs": ["": ["version": 1, "spaces": [["id": "sp-vela", "name": "Vela", "folder": "/workspace/vela", "tabs": []]]]],
                "templates": [], "herdrAppAvailable": true, "sessionTitles": [:],
                "sidebarTree": [
                    "machines": [[
                        "machine": NSNull(), "isLocal": true, "state": "connected",
                        "spaces": [[
                            "key": "::sp-vela", "spaceId": "sp-vela", "realSpaceId": "sp-vela",
                            "name": "Vela", "folder": "/workspace/vela", "machine": NSNull(),
                            "inHerdrDoc": true, "items": items, "terminals": [],
                        ]],
                    ]],
                    "other": [], "totalLive": 2, "attentionAddresses": [], "tabPanesByAddress": [:],
                ],
            ],
        ]
        let data = try! JSONSerialization.data(withJSONObject: payload)
        return String(data: data, encoding: .utf8)!
    }
}
