import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Host-Projected Ask Q&A Cards, Compaction Folding, Command Echoes & Restart Agent")
struct HerdrAskAndNoticesTests {
    @Test("Encodes HerdrScopeRequest.restartTerminal and decodes HerdrRestartTerminalResult")
    func restartTerminalRpcRoundTrip() throws {
        let data = try JSONEncoder().encode(HerdrScopeRequest.restartTerminal(terminal: "t-42"))
        let obj = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(obj["method"] as? String == "restartTerminal")
        #expect(obj["terminal"] as? String == "t-42")

        let failJson = #"{"ok":false,"code":"no_session","message":"No resumable session found."}"#
        let decodedFail = try JSONDecoder().decode(
            HerdrRestartTerminalResult.self,
            from: Data(failJson.utf8)
        )
        #expect(decodedFail == .false(code: .noSession, message: "No resumable session found."))
    }

    @Test("Decodes host-projected CanonicalTurnStepGroup.askCards and splits them from step groups")
    func hostProjectedAskCardDecodingAndSplitting() throws {
        let groupJson = #"""
        {
          "id": "a1:steps:0",
          "items": [
            { "kind": "thought", "id": "a1:th:0", "text": "Clarifying style." },
            {
              "kind": "tool",
              "id": "tool:call_ask_1",
              "tool": { "id": "call_ask_1", "name": "AskUserQuestion", "status": "done" }
            }
          ],
          "thoughtCount": 1,
          "commandCount": 1,
          "runningCount": 0,
          "errorCount": 0,
          "summaryLabel": "Thought · 1 command",
          "askCards": [
            {
              "id": "call_ask_1",
              "toolName": "AskUserQuestion",
              "state": "answered",
              "rows": [
                {
                  "question": {
                    "question": "Which style?",
                    "header": "Style",
                    "options": [
                      { "label": "Mono Card (Recommended)", "displayLabel": "Mono Card", "recommended": true, "description": "Paper & Ink" },
                      { "label": "Raw JSON", "displayLabel": "Raw JSON", "recommended": false }
                    ],
                    "multiSelect": false
                  },
                  "selected": ["Mono Card (Recommended)"],
                  "custom": ""
                },
                {
                  "question": {
                    "question": "Token?",
                    "options": [],
                    "multiSelect": false,
                    "isSecret": true
                  },
                  "selected": [],
                  "custom": "••••••"
                }
              ]
            }
          ]
        }
        """#

        let group = try JSONDecoder().decode(CanonicalTurnStepGroup.self, from: Data(groupJson.utf8))
        let split = CanonicalRenderSegmentsPolicy.splitStepGroupAskCards(group)
        #expect(split.askCards.count == 1)
        #expect(split.askCards[0].state == .answered)
        #expect(split.askCards[0].rows.count == 2)
        #expect(split.askCards[0].rows[0].question.options[0].displayLabel == "Mono Card")
        #expect(split.askCards[0].rows[0].question.options[0].recommended == true)
        #expect(split.askCards[0].rows[1].custom == "••••••")
        #expect(split.remainingGroup?.items.count == 1)
        #expect(split.remainingGroup?.commandCount == 0)
    }

    @Test("Decodes host-projected CanonicalTurn.systemNotice for compacted dividers and command echoes")
    func hostProjectedSystemNotices() throws {
        let compactedJson = #"""
        {
          "id": "codex:s1:L8",
          "message": {
            "id": "codex:s1:L8",
            "sessionId": "s1",
            "role": "system",
            "text": "Context compacted\n\nSummary of prior turns.",
            "createdAt": "2026-12-31T00:00:00Z"
          },
          "mergedMessageIds": ["codex:s1:L8"],
          "segments": [],
          "systemNotice": { "kind": "compacted", "summary": "Summary of prior turns." }
        }
        """#
        let compactedTurn = try JSONDecoder().decode(CanonicalTurn.self, from: Data(compactedJson.utf8))
        #expect(compactedTurn.systemNotice == .compacted(summary: "Summary of prior turns."))

        let echoJson = #"""
        {
          "id": "herdr-slash-echo:123:1:skills",
          "message": {
            "id": "herdr-slash-echo:123:1:skills",
            "sessionId": "s1",
            "role": "system",
            "text": "/skills\n\nAvailable Skills (3)",
            "createdAt": "2026-12-31T00:00:00Z"
          },
          "mergedMessageIds": ["herdr-slash-echo:123:1:skills"],
          "segments": [],
          "systemNotice": {
            "kind": "command_echo",
            "command": "/skills",
            "output": "Available Skills (3)",
            "isEphemeral": true
          }
        }
        """#
        let echoTurn = try JSONDecoder().decode(CanonicalTurn.self, from: Data(echoJson.utf8))
        #expect(
            echoTurn.systemNotice == .commandEcho(
                command: "/skills",
                output: "Available Skills (3)",
                isEphemeral: true
            )
        )

        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!echo SLICE3_BASH_OUTPUT_OK", engine: "claude") == true)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!git status", engine: "claude") == true)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!766", engine: "claude") == false)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!重要", engine: "claude") == false)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!echo a\necho b", engine: "claude") == false)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "/skills", engine: "agy") == true)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "/goal ship it", engine: "agy") == false)
    }
}
