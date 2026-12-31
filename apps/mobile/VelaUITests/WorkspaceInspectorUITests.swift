import CryptoKit
import Network
import os
import XCTest

@MainActor
final class WorkspaceInspectorUITests: XCTestCase {
    private func launchCleanApp() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        if app.buttons["page1"].waitForExistence(timeout: 3) {
            XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
            return app
        }
        if app.tabBars.buttons["Settings"].waitForExistence(timeout: 2) {
            app.tabBars.buttons["Settings"].tap()
            let unpair = app.buttons["unpairBridge"]
            XCTAssertTrue(unpair.waitForExistence(timeout: 5))
            unpair.tap()
        }
        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 6))
        app.buttons["replay"].tap()
        XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
        return app
    }

    private func pair(app: XCUIApplication, port: UInt16, token: String) {
        app.buttons["page3"].tap()
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: "See the result.", timeout: 5))
        app.buttons["enter"].tap()

        let urlField = app.textFields["bridgeURL"]
        XCTAssertTrue(urlField.waitForExistence(timeout: 6))
        urlField.tap()
        urlField.typeText("http://127.0.0.1:\(port)")

        let tokenField = app.textFields["bridgeToken"]
        XCTAssertTrue(tokenField.waitForExistence(timeout: 4))
        tokenField.tap()
        tokenField.typeText(token)

        if app.buttons["doneEditing"].exists {
            app.buttons["doneEditing"].tap()
        }

        let connect = app.buttons["connectBridge"]
        XCTAssertTrue(connect.waitForExistence(timeout: 4))
        connect.tap()
        XCTAssertTrue(app.buttons["connectionPill"].waitForExistence(timeout: 8))
    }

    private func attachScreenshot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testSlice6WorkspaceInspectorSettingsNotificationsAndDeepLink() throws {
        let token = "slice6-inspector-ui-token"
        let server = try Slice6BridgeStubServer(expectedToken: token)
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

private final class Slice6BridgeStubServer: @unchecked Sendable {
    struct Flags: Sendable {
        var committed = false
        var pushed = false
        var machineReconnected = false
        var testedNotification = false
    }

    private(set) var port: UInt16 = 0
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.Vela.s6-ui-bridge")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    private let flags = OSAllocatedUnfairLock<Flags>(initialState: Flags())

    init(expectedToken: String) throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener

        let ready = DispatchSemaphore(value: 0)
        let startup = OSAllocatedUnfairLock<(port: UInt16?, error: Error?)>(initialState: (nil, nil))
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                startup.withLock { $0.port = listener.port?.rawValue }
                ready.signal()
            case .failed(let err):
                startup.withLock { $0.error = err }
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self, queue] conn in
            guard let self else { return }
            self.connections.withLock { $0.append(conn) }
            conn.start(queue: queue)
            self.handleConnection(conn, expectedToken: expectedToken)
        }

        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 3)
        let res = startup.withLock { $0 }
        if let err = res.error {
            listener.cancel()
            throw err
        }
        guard let bound = res.port, bound > 0 else {
            listener.cancel()
            throw NSError(domain: "Slice6BridgeStubServer", code: 1)
        }
        self.port = bound
    }

    func waitForFlag(_ keyPath: KeyPath<Flags, Bool> & Sendable, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if flags.withLock({ $0[keyPath: keyPath] }) { return true }
            Thread.sleep(forTimeInterval: 0.03)
        }
        return flags.withLock { $0[keyPath: keyPath] }
    }

    func stop() {
        listener.cancel()
        let active = connections.withLock { list -> [NWConnection] in
            let copy = list
            list.removeAll()
            return copy
        }
        for conn in active { conn.cancel() }
    }

    private func handleConnection(_ conn: NWConnection, expectedToken: String) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, _, _ in
            guard let self else { return }
            let req = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            let authorized = req.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)")

            if authorized && req.contains("GET /v1/ws"),
                let key = Self.headerValue("sec-websocket-key", in: req)
            {
                let accept = Self.wsAccept(for: key)
                let upgrade =
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                var packet = Data(upgrade.utf8)
                packet.append(Self.wsTextFrame(Self.snapshotJSON))
                conn.send(content: packet, completion: .idempotent)
                self.readLoop(conn: conn, buffer: Data())
                return
            }

            if authorized && req.contains("GET /v1/health") {
                let body = #"{"ok":true,"bridgeVersion":"0.14.0","serverId":"srv-s6","serverName":"Mac Studio","coreVersion":"0.1.23","coreName":"herdr-core","connection":"connected"}"#
                let http = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                conn.send(content: Data(http.utf8), completion: .contentProcessed { _ in conn.cancel() })
                return
            }

            let unauth = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 12\r\nConnection: close\r\n\r\nUnauthorized"
            conn.send(content: Data(unauth.utf8), completion: .contentProcessed { _ in conn.cancel() })
        }
    }

    private func readLoop(conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, err in
            guard let self, let data, !data.isEmpty, err == nil else { return }
            var next = buffer
            next.append(data)
            while let (opcode, payload, consumed) = Self.parseFrame(next) {
                next.removeFirst(consumed)
                if opcode == 0x1,
                    let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
                    (obj["type"] as? String) == "req",
                    let id = obj["id"] as? String,
                    let scope = obj["scope"] as? String,
                    let body = obj["payload"] as? [String: Any],
                    let method = body["method"] as? String
                {
                    let resData = self.respond(scope: scope, method: method, body: body)
                    self.sendJSON(["type": "res", "id": id, "ok": true, "data": resData], on: conn)
                }
            }
            if !done { self.readLoop(conn: conn, buffer: next) }
        }
    }

    private func respond(scope: String, method: String, body: [String: Any]) -> Any {
        switch (scope, method) {
        case ("herdr", "getTranscript"):
            let terminal = body["terminal"] as? String ?? "t-claude"
            return [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": terminal == "t-codex" ? "codex" : "claude", "sessionId": "s-\(terminal)", "source": "/tmp/\(terminal).jsonl"],
                "messages": [
                    ["id": "m1", "sessionId": terminal, "role": "assistant", "text": "Workspace changes are ready to inspect and commit.", "createdAt": "2026-12-20T08:00:00Z"]
                ],
                "hasEarlier": false,
                "totalLines": 1,
            ]
        case ("herdr", "getSettings"):
            return [
                "suppressWhenHerdrFrontmost": true,
                "bypassPermissionsByDefault": true,
                "notifyOnTurnComplete": true,
                "mutedTerminals": ["t-codex"],
                "mutedSpaces": [],
            ]
        case ("herdr", "saveSettings"):
            let patch = body["patch"] as? [String: Any] ?? [:]
            return [
                "suppressWhenHerdrFrontmost": true,
                "bypassPermissionsByDefault": patch["bypassPermissionsByDefault"] as? Bool ?? true,
                "notifyOnTurnComplete": patch["notifyOnTurnComplete"] as? Bool ?? true,
                "mutedTerminals": patch["mutedTerminals"] as? [String] ?? [],
                "mutedSpaces": patch["mutedSpaces"] as? [String] ?? [],
            ]
        case ("herdr", "machineConnect"):
            flags.withLock { $0.machineReconnected = true }
            return NSNull()
        case ("herdr", "listCommands"):
            return []
        case ("bridge", "getBridgeInfo"):
            return [
                "bridgeVersion": "0.14.0",
                "serverId": "srv-s6",
                "serverName": "Mac Studio",
                "coreVersion": "0.1.23",
                "coreName": "herdr-core",
                "connection": "connected",
                "velaDaemonConnected": true,
                "connectedClients": 2,
                "uptimeMs": 320_000,
            ]
        case ("bridge", "getNotificationSettings"):
            return [
                "barkEnabled": true,
                "barkUrl": "https://api.day.app/demo-device-key",
                "barkGroup": "Vela",
                "larkEnabled": false,
                "larkWebhookUrl": NSNull(),
                "notifyOnBlocked": true,
                "notifyOnTurnComplete": true,
            ]
        case ("bridge", "saveNotificationSettings"):
            let patch = body["patch"] as? [String: Any] ?? [:]
            return [
                "barkEnabled": patch["barkEnabled"] as? Bool ?? true,
                "barkUrl": patch["barkUrl"] ?? "https://api.day.app/demo-device-key",
                "barkGroup": patch["barkGroup"] ?? "Vela",
                "larkEnabled": patch["larkEnabled"] as? Bool ?? false,
                "larkWebhookUrl": patch["larkWebhookUrl"] ?? NSNull(),
                "notifyOnBlocked": true,
                "notifyOnTurnComplete": true,
            ]
        case ("bridge", "testNotification"):
            flags.withLock { $0.testedNotification = true }
            return ["ok": true, "delivered": ["bark"], "errors": []]
        case ("workspace", "gitStatus"):
            return gitStatusPayload()
        case ("workspace", "gitDiff"), ("workspace", "gitCommitDiff"):
            return [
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
                "binary": false,
                "truncated": false,
            ]
        case ("workspace", "commit"):
            flags.withLock { $0.committed = true }
            return ["sha": "c0ffee1234567890", "status": gitStatusPayload()]
        case ("workspace", "push"):
            flags.withLock { $0.pushed = true }
            return ["summary": "Pushed 1 commit to origin/main"]
        case ("workspace", "gitLog"):
            return [
                "isRepo": true,
                "branch": "main",
                "ahead": 1,
                "behind": 0,
                "commits": [
                    ["sha": "c0ffee1234567890", "shortSha": "c0ffee1", "subject": "feat(ios): ship workspace inspector", "body": "Added Changes, Commits, and Files tabs with @ Mention.", "author": "Vela", "relativeTime": "just now", "unpushed": true],
                    ["sha": "a1b2c3d4e5f60708", "shortSha": "a1b2c3d", "subject": "feat(ios): structured 5-engine Chat", "author": "Vela", "relativeTime": "18m ago", "unpushed": false],
                ],
            ]
        case ("workspace", "gitCommitDetail"):
            return [
                "commit": ["sha": "c0ffee1234567890", "shortSha": "c0ffee1", "subject": "feat(ios): ship workspace inspector", "body": "Added Changes, Commits, and Files tabs with @ Mention.", "author": "Vela", "relativeTime": "just now", "unpushed": true],
                "files": [["path": "apps/mobile/Vela.swift", "status": "M", "additions": 2, "deletions": 1, "binary": false]],
            ]
        case ("workspace", "listDir"):
            return [
                "rootName": "Vela",
                "dir": "",
                "entries": [
                    ["name": "apps", "path": "apps", "kind": "dir"],
                    ["name": "Vela.swift", "path": "apps/mobile/Vela.swift", "kind": "file", "size": 1480],
                    ["name": "README.md", "path": "README.md", "kind": "file", "size": 3120],
                ],
                "truncated": false,
            ]
        case ("workspace", "readFile"):
            return [
                "path": "apps/mobile/Vela.swift",
                "content": "import SwiftUI\n\nstruct VelaStage {\n    let connection = \"tailscale\"\n    let inspectorEnabled = true\n}\n",
                "size": 102,
                "binary": false,
                "truncated": false,
                "lineCount": 6,
            ]
        default:
            return NSNull()
        }
    }

    private func gitStatusPayload() -> [String: Any] {
        let isCommitted = flags.withLock(\.committed)
        let files: [[String: Any]] = isCommitted ? [] : [
            ["path": "README.md", "status": "M", "staged": true, "additions": 6, "deletions": 1, "binary": false],
            ["path": "apps/mobile/Vela.swift", "status": "M", "staged": false, "additions": 18, "deletions": 3, "binary": false],
        ]
        return [
            "isRepo": true,
            "branch": "main",
            "upstream": "origin/main",
            "ahead": isCommitted ? 1 : 0,
            "behind": 0,
            "files": files,
            "totalAdditions": isCommitted ? 0 : 24,
            "totalDeletions": isCommitted ? 0 : 4,
        ]
    }

    private func sendJSON(_ obj: [String: Any], on conn: NWConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        conn.send(content: Self.wsFrame(opcode: 0x1, payload: data), completion: .idempotent)
    }

    private static func headerValue(_ name: String, in req: String) -> String? {
        let needle = name.lowercased() + ":"
        for line in req.components(separatedBy: "\r\n") where line.lowercased().hasPrefix(needle) {
            return line.dropFirst(needle.count).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    private static func wsAccept(for key: String) -> String {
        let digest = Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
        return Data(digest).base64EncodedString()
    }

    private static func wsTextFrame(_ text: String) -> Data {
        wsFrame(opcode: 0x1, payload: Data(text.utf8))
    }

    private static func wsFrame(opcode: UInt8, payload: Data) -> Data {
        var frame = Data([0x80 | (opcode & 0x0F)])
        if payload.count < 126 {
            frame.append(UInt8(payload.count))
        } else {
            let count = UInt16(payload.count)
            frame.append(126)
            frame.append(UInt8((count >> 8) & 0xFF))
            frame.append(UInt8(count & 0xFF))
        }
        frame.append(payload)
        return frame
    }

    private static func parseFrame(_ data: Data) -> (UInt8, Data, Int)? {
        let b = [UInt8](data)
        guard b.count >= 2 else { return nil }
        let opcode = b[0] & 0x0F
        let masked = (b[1] & 0x80) != 0
        var len = Int(b[1] & 0x7F)
        var off = 2
        if len == 126 {
            guard b.count >= 4 else { return nil }
            len = Int((UInt16(b[2]) << 8) | UInt16(b[3]))
            off = 4
        }
        let maskLen = masked ? 4 : 0
        guard b.count >= off + maskLen + len else { return nil }
        var out = Array(b[(off + maskLen)..<(off + maskLen + len)])
        if masked {
            let mask = [b[off], b[off + 1], b[off + 2], b[off + 3]]
            for i in 0..<out.count { out[i] ^= mask[i % 4] }
        }
        return (opcode, Data(out), off + maskLen + len)
    }

    private static var snapshotJSON: String {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return """
        {"type":"event","event":"snapshot","data":{"connection":"connected","version":"0.1.23","coreName":"herdr-core","features":["attach.automatic_input"],"terminals":[{"address":"t-claude","engine":"claude","name":"ios-s6","title":"Inspector Polish","labels":{"herdr.space":"sp-vela","herdr.pinned":"1"},"argv":["claude"],"cwd":"/workspace/vela","state":"live","created_ms":\(now - 300_000),"finished_ms":null,"pid":4102,"parent":null,"cols":120,"rows":36,"keep":true,"reason":null,"exit_code":null,"signal":null,"turn":2,"reported":true,"status":{"state":"idle","app":"claude-code","title":"Ready","msg":null,"kind":null,"progress":null},"status_ms":\(now - 30_000),"records":{},"foreground":{"pid":4105,"name":"claude","argv":["claude"],"cwd":"/workspace/vela"},"first_message":null,"template":null,"identity":"id-claude"},{"address":"t-codex","engine":"codex","name":"bridge-server","title":"Bridge Server","labels":{"herdr.space":"sp-vela"},"argv":["codex"],"cwd":"/workspace/vela/apps/desktop","state":"live","created_ms":\(now - 600_000),"finished_ms":null,"pid":4201,"parent":null,"cols":120,"rows":36,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":3,"reported":true,"status":{"state":"idle","app":"codex","title":"Ready","msg":null,"kind":null,"progress":null},"status_ms":\(now - 90_000),"records":{},"foreground":{"pid":4205,"name":"codex","argv":["codex"],"cwd":"/workspace/vela/apps/desktop"},"first_message":null,"template":null,"identity":"id-codex"}],"machines":[{"name":"linux-box","target":"dev@linux-box.ts.net","id":"m-1","host":"linux-box","version":"0.1.23","state":"needs_login","session":null,"temporary":false,"via":false,"since_ms":\(now - 120_000),"why":"SSH host authentication required","keeps_running_after_logout":false,"logout_linger_user":"dev"}],"docs":{"":{"version":1,"spaces":[{"id":"sp-vela","name":"Vela","folder":"/workspace/vela","tabs":[]}]}},"templates":[],"herdrAppAvailable":true,"sessionTitles":{}}}
        """
    }
}
