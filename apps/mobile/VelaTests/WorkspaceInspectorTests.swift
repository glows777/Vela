import CryptoKit
import Network
import os
import VelaProtocol
@testable import VelaUI
import XCTest

final class WorkspaceInspectorTests: XCTestCase {
    @MainActor
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(port)")!,
            token: token,
            name: "Loopback"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.s6.\(UUID().uuidString)")!
        )
        let deadline = Date().addingTimeInterval(5.0)
        while !session.connectionStatus.isConnected && Date() < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(session.connectionStatus.isConnected)
        return session
    }

    @MainActor
    func testWorkspaceInspectorControllerEndToEndAndSwitchGuard() async throws {
        let token = "s6-inspector-unit-token"
        let server = try Slice6UnitLoopbackServer(expectedToken: token)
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
        let server = try Slice6UnitLoopbackServer(expectedToken: token)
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
        let server = try Slice6UnitLoopbackServer(expectedToken: token)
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
        let server = try Slice6UnitLoopbackServer(expectedToken: token)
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
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertTrue(controller.isCommitting)

        // Caller edits commitMessage while the remote commit RPC is still awaiting.
        controller.commitMessage = "follow-up commit draft"
        await commitTask.value

        XCTAssertFalse(controller.isCommitting)
        XCTAssertEqual(controller.commitMessage, "follow-up commit draft")
        XCTAssertEqual(controller.commitFeedback, VelaL10n.tr("Committed \("c0ffee1")"))
    }
}

private final class Slice6UnitLoopbackServer: @unchecked Sendable {
    private(set) var port: UInt16 = 0
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.VelaTests.s6-loopback")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    private let state = OSAllocatedUnfairLock<State>(initialState: State())

    private struct State: Sendable {
        var methods: [String] = []
        var stagedAll = false
        var committed = false
        var errors: [String: (code: String, message: String)] = [:]
        var delays: [String: TimeInterval] = [:]
    }

    init(expectedToken: String) throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener

        let ready = DispatchSemaphore(value: 0)
        let startup = OSAllocatedUnfairLock<(port: UInt16?, error: Error?)>(initialState: (nil, nil))
        listener.stateUpdateHandler = { st in
            switch st {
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
            conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, _, _ in
                guard let self, let data, let req = String(data: data, encoding: .utf8),
                    req.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)"),
                    let key = Self.headerValue("sec-websocket-key", in: req)
                else {
                    conn.cancel()
                    return
                }
                let digest = Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
                let accept = Data(digest).base64EncodedString()
                let upgrade =
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                let snap =
                    #"{"type":"event","event":"snapshot","data":{"connection":"connected","features":[],"terminals":[],"machines":[],"docs":{},"templates":[],"herdrAppAvailable":true,"sessionTitles":{}}}"#
                var packet = Data(upgrade.utf8)
                packet.append(Self.encodeTextFrame(Data(snap.utf8)))
                conn.send(content: packet, completion: .idempotent)
                self.readLoop(conn: conn, buffer: Data())
            }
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
            throw NSError(domain: "Slice6UnitLoopbackServer", code: 1)
        }
        self.port = bound
    }

    func recordedMethods() -> [String] {
        state.withLock { $0.methods }
    }

    func setError(method: String, code: String, message: String) {
        state.withLock { $0.errors[method] = (code, message) }
    }

    func clearError(method: String) {
        state.withLock { $0.errors.removeValue(forKey: method) }
    }

    func setDelay(method: String, seconds: TimeInterval) {
        state.withLock { $0.delays[method] = seconds }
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
                    let key = "\(scope):\(method)"
                    let (rpcErr, delay) = self.state.withLock { ($0.errors[key], $0.delays[key] ?? 0) }
                    let wireData: Data?
                    if let rpcErr {
                        self.state.withLock { $0.methods.append(key) }
                        wireData = try? JSONSerialization.data(
                            withJSONObject: [
                                "type": "res",
                                "id": id,
                                "ok": false,
                                "error": ["code": rpcErr.code, "message": rpcErr.message],
                            ]
                        )
                    } else {
                        let resData = self.respond(scope: scope, method: method, body: body)
                        wireData = try? JSONSerialization.data(
                            withJSONObject: ["type": "res", "id": id, "ok": true, "data": resData]
                        )
                    }
                    if let wireData {
                        let frame = Self.encodeTextFrame(wireData)
                        if delay > 0 {
                            self.queue.asyncAfter(deadline: .now() + delay) {
                                conn.send(content: frame, completion: .idempotent)
                            }
                        } else {
                            conn.send(content: frame, completion: .idempotent)
                        }
                    }
                }
            }
            if !done { self.readLoop(conn: conn, buffer: next) }
        }
    }

    private func respond(scope: String, method: String, body: [String: Any]) -> Any {
        state.withLock { $0.methods.append("\(scope):\(method)") }
        switch (scope, method) {
        case ("workspace", "gitStatus"):
            return gitStatusDict()
        case ("workspace", "stage"):
            state.withLock { $0.stagedAll = true }
            return gitStatusDict()
        case ("workspace", "commit"):
            state.withLock { $0.committed = true }
            return ["sha": "c0ffee1234567890", "status": gitStatusDict()]
        case ("workspace", "push"):
            return ["summary": "Pushed 1 commit to origin/main"]
        case ("workspace", "gitLog"):
            return [
                "isRepo": true,
                "branch": "main",
                "ahead": 1,
                "behind": 0,
                "commits": [
                    ["sha": "c0ffee1234567890", "shortSha": "c0ffee1", "subject": "feat: ship inspector", "author": "Vela", "relativeTime": "just now", "unpushed": true]
                ],
            ]
        case ("workspace", "listDir"):
            return [
                "rootName": "Vela",
                "dir": "",
                "entries": [
                    ["name": "apps", "path": "apps", "kind": "dir"],
                    ["name": "README.md", "path": "README.md", "kind": "file", "size": 2048],
                ],
                "truncated": false,
            ]
        case ("workspace", "searchFiles"):
            return [
                "rootName": "Vela",
                "entries": [["name": "Vela.swift", "path": "apps/mobile/Vela.swift", "kind": "file", "size": 1024]],
                "truncated": false,
            ]
        case ("bridge", "getBridgeInfo"):
            return [
                "bridgeVersion": "0.14.0",
                "serverId": "srv-1",
                "serverName": "Workstation",
                "coreVersion": "0.1.23",
                "coreName": "herdr-core",
                "connection": "connected",
                "velaDaemonConnected": true,
                "connectedClients": 2,
                "uptimeMs": 90_000,
            ]
        case ("bridge", "getNotificationSettings"):
            return [
                "barkEnabled": true,
                "barkUrl": "https://api.day.app/existing-key",
                "barkGroup": "Vela",
                "larkEnabled": false,
                "larkWebhookUrl": NSNull(),
                "notifyOnBlocked": true,
                "notifyOnTurnComplete": true,
            ]
        case ("bridge", "saveNotificationSettings"):
            let patch = body["patch"] as? [String: Any] ?? [:]
            return [
                "barkEnabled": patch["barkEnabled"] as? Bool ?? false,
                "barkUrl": patch["barkUrl"] ?? NSNull(),
                "barkGroup": patch["barkGroup"] ?? "Vela",
                "larkEnabled": patch["larkEnabled"] as? Bool ?? false,
                "larkWebhookUrl": patch["larkWebhookUrl"] ?? NSNull(),
                "notifyOnBlocked": true,
                "notifyOnTurnComplete": true,
            ]
        case ("bridge", "testNotification"):
            return ["ok": true, "delivered": ["bark"], "errors": []]
        case ("herdr", "saveSettings"):
            let patch = body["patch"] as? [String: Any] ?? [:]
            return [
                "suppressWhenHerdrFrontmost": true,
                "bypassPermissionsByDefault": patch["bypassPermissionsByDefault"] as? Bool ?? true,
                "notifyOnTurnComplete": patch["notifyOnTurnComplete"] as? Bool ?? true,
                "mutedTerminals": patch["mutedTerminals"] as? [String] ?? [],
                "mutedSpaces": patch["mutedSpaces"] as? [String] ?? [],
            ]
        default:
            return NSNull()
        }
    }

    private func gitStatusDict() -> [String: Any] {
        let snapshot = state.withLock { $0 }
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
            "isRepo": true,
            "branch": "main",
            "upstream": "origin/main",
            "ahead": snapshot.committed ? 1 : 0,
            "behind": 0,
            "files": files,
            "totalAdditions": snapshot.committed ? 0 : 16,
            "totalDeletions": snapshot.committed ? 0 : 3,
        ]
    }

    private static func headerValue(_ name: String, in req: String) -> String? {
        let needle = name.lowercased() + ":"
        for line in req.components(separatedBy: "\r\n") where line.lowercased().hasPrefix(needle) {
            return line.dropFirst(needle.count).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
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

    private static func encodeTextFrame(_ payload: Data) -> Data {
        var frame = Data([0x81])
        if payload.count < 126 {
            frame.append(UInt8(payload.count))
        } else {
            let c = UInt16(payload.count)
            frame.append(126)
            frame.append(UInt8((c >> 8) & 0xFF))
            frame.append(UInt8(c & 0xFF))
        }
        frame.append(payload)
        return frame
    }
}
