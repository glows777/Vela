import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Epic #1288 · Slice 3 (A4): Bare-Shell Disconnected Detection & One-Click Reconnect")
struct HerdrDisconnectedTests {
    private static func withCompiledVelaUIBundle(_ body: (Bundle) throws -> Void) throws {
        let resolvedModule = VelaL10n.resourceBundle
        if resolvedModule.localizations.contains("zh-Hans") {
            try body(resolvedModule)
            return
        }
        let embeddedCatalog = try #require(
            resolvedModule.url(forResource: "Localizable", withExtension: "xcstrings")
        )
        let tempBundleURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("VelaUIDisconnectedL10n-\(UUID().uuidString).bundle", isDirectory: true)
        try FileManager.default.createDirectory(at: tempBundleURL, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempBundleURL) }

        #if os(macOS)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        process.arguments = [
            "xcstringstool", "compile",
            embeddedCatalog.path,
            "--output-directory", tempBundleURL.path,
        ]
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        #endif

        let compiledBundle = try #require(Bundle(url: tempBundleURL))
        try body(compiledBundle)
    }

    @Test("Decodes HerdrSnapshot.disconnected and masks entries while sleeping")
    func decodesSnapshotDisconnected() throws {
        let json = """
        {
          "connection": "connected",
          "socketPath": "/tmp/herdr.sock",
          "version": "0.1.24",
          "coreName": "herdr",
          "features": [],
          "terminals": [],
          "machines": [],
          "docs": {},
          "templates": [],
          "herdrAppAvailable": false,
          "sessionTitles": {},
          "sleeping": {
            "t-sleep": {
              "agent": "codex",
              "sessionId": "019d9444-1111-7222-8333-444455556666",
              "sleptAtMs": 1767000000000,
              "resting": true
            }
          },
          "disconnected": {
            "t-codex": {
              "agent": "codex",
              "sessionId": "019d9444-1111-7222-8333-444455556666",
              "command": "codex resume 019d9444-1111-7222-8333-444455556666",
              "reason": "Disconnected from task",
              "detectedAtMs": 1767000100000
            },
            "t-sleep": {
              "agent": "codex",
              "sessionId": "019d9444-1111-7222-8333-444455556666",
              "reason": "Should be masked while sleeping",
              "detectedAtMs": 1767000100000
            }
          }
        }
        """

        let snapshot = try JSONDecoder().decode(HerdrSnapshot.self, from: Data(json.utf8))
        let info = try #require(HerdrSidebarQueries.disconnectedInfo(for: "t-codex", in: snapshot))
        #expect(info.agent == "codex")
        #expect(info.sessionId == "019d9444-1111-7222-8333-444455556666")
        #expect(info.command == "codex resume 019d9444-1111-7222-8333-444455556666")
        #expect(info.reason == "Disconnected from task")
        #expect(info.detectedAtMs == 1_767_000_100_000)
        #expect(HerdrSidebarQueries.isDisconnected("t-codex", in: snapshot) == true)

        // Sleeping terminals must never surface as abnormally disconnected.
        #expect(HerdrSidebarQueries.disconnectedInfo(for: "t-sleep", in: snapshot) == nil)
        #expect(HerdrSidebarQueries.isDisconnected("t-sleep", in: snapshot) == false)
    }

    @Test("Encodes reconnectDisconnected HerdrScopeRequest and decodes all result variants")
    func encodesRequestAndDecodesResults() throws {
        let data = try JSONEncoder().encode(HerdrScopeRequest.reconnectDisconnected(terminal: "t-codex"))
        let dict = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(dict["method"] as? String == "reconnectDisconnected")
        #expect(dict["terminal"] as? String == "t-codex")

        let inPlaceJson = """
        {
          "reconnected": true,
          "mode": "in-place",
          "terminal": {
            "address": "t-codex",
            "machine": null,
            "engine": "codex",
            "name": "codex",
            "title": "Codex",
            "labels": { "vela.session": "019d9444-1111-7222-8333-444455556666" },
            "argv": ["zsh", "-l"],
            "cwd": "/repo",
            "state": "live",
            "created_ms": 1000,
            "finished_ms": null,
            "pid": 123,
            "parent": null,
            "cols": 80,
            "rows": 24,
            "keep": true,
            "reason": null,
            "exit_code": null,
            "signal": null,
            "turn": 2,
            "reported": true,
            "status": null,
            "status_ms": null,
            "records": {},
            "foreground": { "name": "codex", "pid": 456, "argv": ["codex"], "cwd": "/repo" },
            "first_message": null,
            "template": null,
            "identity": "id-1"
          }
        }
        """
        let inPlace = try JSONDecoder().decode(HerdrReconnectDisconnectedResult.self, from: Data(inPlaceJson.utf8))
        switch inPlace {
        case .`true`(let terminal, let mode):
            #expect(terminal.address == "t-codex")
            #expect(mode == .inPlace)
        case .`false`:
            Issue.record("Expected .true(.inPlace)")
        }

        let relaunchJson = inPlaceJson.replacingOccurrences(of: "\"in-place\"", with: "\"relaunch\"")
        let relaunch = try JSONDecoder().decode(HerdrReconnectDisconnectedResult.self, from: Data(relaunchJson.utf8))
        switch relaunch {
        case .`true`(_, let mode):
            #expect(mode == .relaunch)
        case .`false`:
            Issue.record("Expected .true(.relaunch)")
        }

        let failureJson = #"{"reconnected": false, "reason": "no_session"}"#
        let failure = try JSONDecoder().decode(HerdrReconnectDisconnectedResult.self, from: Data(failureJson.utf8))
        switch failure {
        case .`false`(let reason):
            #expect(reason == "no_session")
        case .`true`:
            Issue.record("Expected .false(no_session)")
        }
    }

    @Test("Localizes disconnected banner titles and errors in en and zh-Hans")
    func localizesDisconnectedStrings() throws {
        try Self.withCompiledVelaUIBundle { bundle in
            let en = Locale(identifier: "en")
            let zh = Locale(identifier: "zh-Hans")

            #expect(
                VelaL10n.formatDisconnectedTitle(agent: "codex", locale: en, bundle: bundle)
                    == "Codex exited to shell"
            )
            #expect(
                VelaL10n.formatDisconnectedTitle(agent: "codex", locale: zh, bundle: bundle)
                    == "Codex 已退出到 Shell"
            )
            #expect(
                VelaL10n.formatDisconnectedTitle(agent: "claude", locale: zh, bundle: bundle)
                    == "Claude Code 已退出到 Shell"
            )
            #expect(
                VelaL10n.tr("Exited to shell", locale: en, bundle: bundle) == "Exited to shell"
            )
            #expect(
                VelaL10n.tr("Exited to shell", locale: zh, bundle: bundle) == "已退出到 Shell"
            )
            #expect(
                VelaL10n.tr("Reconnecting…", locale: zh, bundle: bundle) == "正在重连…"
            )
            #expect(
                VelaL10n.disconnectedReconnectError(reason: "no_session", locale: en, bundle: bundle)
                    == "No resumable session ID was found. Open Terminal to continue manually."
            )
            #expect(
                VelaL10n.disconnectedReconnectError(reason: "no_session", locale: zh, bundle: bundle)
                    == "未找到可恢复的会话 ID，请打开终端手动继续。"
            )
            #expect(
                VelaL10n.disconnectedReconnectError(reason: "reconnect_timeout", locale: zh, bundle: bundle)
                    == "等待 Agent 重新启动超时，请打开终端查看详情。"
            )
            #expect(
                VelaL10n.disconnectedReconnectError(reason: "unknown_err", locale: zh, bundle: bundle)
                    == "无法重新连接此会话，请打开终端查看 Shell 状态。"
            )
        }
    }
}
