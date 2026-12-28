import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Epic #1288 Slice 2 (A3): Sidechain Subagent JSONL Drill-Down & Active Background Subagent Keep-Alive")
struct HerdrSubagentTests {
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
            .appendingPathComponent("VelaUISubagentL10n-\(UUID().uuidString).bundle", isDirectory: true)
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

    @Test("Decodes HerdrSnapshot.activeSubagents and enforces Working keep-alive precedence")
    func decodesActiveSubagentsAndPrecedence() throws {
        let json = """
        {
          "connection": "connected",
          "socketPath": "/tmp/herdr.sock",
          "version": "0.1.24",
          "coreName": "herdr",
          "features": [],
          "terminals": [
            {
              "address": "t-bg",
              "machine": null,
              "engine": "claude",
              "name": null,
              "title": "Coordinator",
              "labels": {},
              "argv": ["claude"],
              "cwd": "/workspace",
              "state": "live",
              "created_ms": 1767000000000,
              "finished_ms": null,
              "pid": 100,
              "parent": null,
              "cols": 120,
              "rows": 40,
              "keep": true,
              "reason": null,
              "exit_code": null,
              "signal": null,
              "turn": 2,
              "reported": true,
              "status": { "state": "idle", "app": "claude-code" },
              "status_ms": 1767000010000,
              "records": {},
              "foreground": null,
              "first_message": null,
              "template": null,
              "identity": "id-bg"
            },
            {
              "address": "t-blocked",
              "machine": null,
              "engine": "claude",
              "name": null,
              "title": "Blocked Agent",
              "labels": {},
              "argv": ["claude"],
              "cwd": "/workspace",
              "state": "live",
              "created_ms": 1767000000000,
              "finished_ms": null,
              "pid": 101,
              "parent": null,
              "cols": 120,
              "rows": 40,
              "keep": true,
              "reason": null,
              "exit_code": null,
              "signal": null,
              "turn": 2,
              "reported": true,
              "status": { "state": "blocked", "app": "claude-code" },
              "status_ms": 1767000010000,
              "records": {},
              "foreground": null,
              "first_message": null,
              "template": null,
              "identity": "id-blocked"
            }
          ],
          "machines": [],
          "docs": {},
          "templates": [],
          "herdrAppAvailable": false,
          "sessionTitles": {},
          "activeSubagents": {
            "t-bg": {
              "count": 1,
              "checkedAtMs": 1767000050000,
              "entries": [
                {
                  "id": "claude_bg:toolu_1",
                  "kind": "claude_bg",
                  "callId": "toolu_1",
                  "agentId": "a1",
                  "description": "Audit build scripts",
                  "launchedAtMs": 1767000020000
                }
              ]
            },
            "t-blocked": {
              "count": 1,
              "checkedAtMs": 1767000050000,
              "entries": [
                {
                  "id": "claude_bg:toolu_2",
                  "kind": "claude_bg",
                  "callId": "toolu_2",
                  "launchedAtMs": 1767000020000
                }
              ]
            }
          }
        }
        """

        let snapshot = try JSONDecoder().decode(HerdrSnapshot.self, from: Data(json.utf8))
        let bgState = try #require(HerdrSidebarQueries.activeSubagents(for: "t-bg", in: snapshot))
        #expect(bgState.count == 1)
        #expect(bgState.entries.first?.kind == .claudeBg)
        #expect(bgState.entries.first?.callId == "toolu_1")

        let bgTerm = try #require(snapshot.terminals.first { $0.address == "t-bg" })
        let blockedTerm = try #require(snapshot.terminals.first { $0.address == "t-blocked" })
        #expect(HerdrSidebarQueries.hasActiveSubagentWork(for: bgTerm, in: snapshot) == true)
        #expect(HerdrSidebarQueries.tone(for: bgTerm, in: snapshot) == .working)
        #expect(HerdrSidebarQueries.statusMark(for: bgTerm, in: snapshot) == .working)
        #expect(HerdrSidebarQueries.hasActiveSubagentWork(for: blockedTerm, in: snapshot) == false)
        #expect(HerdrSidebarQueries.tone(for: blockedTerm, in: snapshot) == .waiting)
    }

    @Test("Encodes getSubagentTranscript RPC and decodes HerdrSubagentTranscriptResult with canonical turns")
    func encodesAndDecodesSubagentTranscriptRPC() throws {
        let req = HerdrScopeRequest.getSubagentTranscript(
            input: HerdrSubagentTranscriptInput(
                terminal: "archived:arch-1",
                toolUseId: "toolu_side_9",
                limit: 200
            )
        )
        let encoded = try JSONEncoder().encode(req)
        let dict = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        #expect(dict["method"] as? String == "getSubagentTranscript")
        let inputDict = try #require(dict["input"] as? [String: Any])
        #expect(inputDict["terminal"] as? String == "archived:arch-1")
        #expect(inputDict["toolUseId"] as? String == "toolu_side_9")
        #expect(inputDict["limit"] as? Int == 200)

        let resultJSON = """
        {
          "status": "ready",
          "toolUseId": "toolu_side_9",
          "engine": "claude",
          "agentType": "Explore",
          "description": "Audit build scripts",
          "finished": true,
          "messages": [
            {
              "id": "sub-u1",
              "sessionId": "sub",
              "role": "user",
              "text": "Inspect package.json",
              "createdAt": "2026-12-28T09:00:00.000Z"
            },
            {
              "id": "sub-a1",
              "sessionId": "sub",
              "role": "assistant",
              "text": "Everything looks healthy.",
              "createdAt": "2026-12-28T09:00:04.000Z",
              "tools": [
                {
                  "id": "sub-t1",
                  "name": "Read",
                  "status": "done",
                  "output": "ok"
                }
              ]
            }
          ],
          "canonicalTurns": [
            {
              "id": "sub-u1",
              "message": {
                "id": "sub-u1",
                "sessionId": "sub",
                "role": "user",
                "text": "Inspect package.json",
                "createdAt": "2026-12-28T09:00:00.000Z"
              },
              "mergedMessageIds": ["sub-u1"],
              "segments": []
            },
            {
              "id": "sub-a1",
              "message": {
                "id": "sub-a1",
                "sessionId": "sub",
                "role": "assistant",
                "text": "Everything looks healthy.",
                "createdAt": "2026-12-28T09:00:04.000Z",
                "tools": [
                  {
                    "id": "sub-t1",
                    "name": "Read",
                    "status": "done",
                    "output": "ok"
                  }
                ]
              },
              "mergedMessageIds": ["sub-a1"],
              "segments": [
                {
                  "kind": "steps",
                  "id": "sub-a1:steps:0",
                  "group": {
                    "id": "sub-a1:steps:0",
                    "items": [
                      {
                        "kind": "tool",
                        "id": "tool:sub-t1",
                        "tool": {
                          "id": "sub-t1",
                          "name": "Read",
                          "input": { "file_path": "package.json" },
                          "status": "done",
                          "output": "ok"
                        }
                      }
                    ],
                    "thoughtCount": 0,
                    "commandCount": 1,
                    "runningCount": 0,
                    "errorCount": 0,
                    "summaryLabel": "1 command"
                  }
                },
                {
                  "kind": "markdown",
                  "id": "sub-a1:md:1",
                  "text": "Everything looks healthy."
                }
              ]
            }
          ],
          "totalLines": 3,
          "hasEarlier": false
        }
        """

        let decoded = try JSONDecoder().decode(
            HerdrSubagentTranscriptResult.self,
            from: Data(resultJSON.utf8)
        )
        #expect(decoded.status == .ready)
        #expect(decoded.finished == true)
        #expect(decoded.agentType == "Explore")
        let turns = try #require(decoded.canonicalTurns)
        #expect(HerdrSubagentExtractor.countToolCalls(in: turns) == 1)

        let copyText = HerdrSubagentExtractor.formatTranscriptForCopy(decoded, fallbackOutput: "")
        #expect(copyText.contains("Task:\nInspect package.json"))
        #expect(copyText.contains("[Read] package.json"))
        #expect(copyText.contains("Everything looks healthy."))
    }

    @Test("HerdrSubagentExtractor extracts toolUseId, background flag, active keep-alive, and teammate rows")
    func extractsBackgroundAndTeammateItems() throws {
        let turnJSON = """
        {
          "id": "a1",
          "message": {
            "id": "a1",
            "sessionId": "s1",
            "role": "assistant",
            "text": "",
            "createdAt": "2026-12-28T09:00:00.000Z",
            "tools": [
              {
                "id": "toolu_bg_1",
                "name": "Agent",
                "input": {
                  "description": "Audit tests",
                  "subagent_type": "Explore",
                  "prompt": "Check Swift tests"
                },
                "status": "running",
                "background": true
              }
            ]
          },
          "mergedMessageIds": ["a1"],
          "segments": []
        }
        """
        let turn = try JSONDecoder().decode(CanonicalTurn.self, from: Data(turnJSON.utf8))
        let active = HerdrActiveSubagentsState(
            count: 2,
            entries: [
                HerdrActiveSubagentEntry(
                    id: "claude_bg:toolu_bg_1",
                    kind: .claudeBg,
                    callId: "toolu_bg_1",
                    agentId: "a1",
                    description: "Audit tests",
                    launchedAtMs: 1_767_000_020_000
                ),
                HerdrActiveSubagentEntry(
                    id: "claude_teammate:verifier",
                    kind: .claudeTeammate,
                    name: "verifier",
                    description: "Verify PR",
                    launchedAtMs: 1_767_000_025_000
                ),
            ],
            checkedAtMs: 1_767_000_030_000
        )

        let items = HerdrSubagentExtractor.extract(
            from: [turn],
            isWorking: false,
            snapshot: nil,
            parentAddress: "t-1",
            activeSubagents: active
        )
        #expect(items.count == 2)
        #expect(items[0].toolUseId == "toolu_bg_1")
        #expect(items[0].background == true)
        #expect(items[0].status == .running)
        #expect(items[1].title == "verifier")
        #expect(items[1].agentKind == "teammate")
        #expect(items[1].status == .running)
    }

    @Test("All A3 subagent localization keys exist in en and zh-Hans")
    func localizationKeysExistInBothLocales() throws {
        let keys = [
            "Loading subagent transcript…",
            "Couldn't load subagent transcript",
            "No sidechain transcript available for this subagent.",
            "Show full task",
            "Showing latest %lld lines",
            "background",
            "teammate",
            "%lld tool calls",
            "Copy log",
            "Copied log",
            "Read-Only",
        ]
        try Self.withCompiledVelaUIBundle { bundle in
            for locale in ["en", "zh-Hans"] {
                let lproj = try #require(bundle.path(forResource: locale, ofType: "lproj"))
                let locBundle = try #require(Bundle(path: lproj))
                for key in keys {
                    let value = locBundle.localizedString(forKey: key, value: "__MISSING__", table: nil)
                    #expect(value != "__MISSING__", "Missing \(locale) translation for \(key)")
                    #expect(!value.isEmpty, "Empty \(locale) translation for \(key)")
                }
            }
        }
    }
}
