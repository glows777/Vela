import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Slice 3: Structured Ask Q&A Cards, Compaction Folding, Command Echoes & Restart Agent Parity")
struct HerdrParitySlice3Tests {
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

    @Test("HerdrAskCardParser parses Claude/Agy answers, (Recommended) badges, comma-in-option multi-select, custom write-in, and secret masking")
    func askCardParserCoverage() throws {
        let inputJson = """
        {
          "questions": [
            {
              "header": "Style",
              "question": "Which style?",
              "options": [
                {"label": "Mono Card (Recommended)", "description": "Paper & Ink"},
                {"label": "Raw JSON"}
              ]
            },
            {
              "header": "Platforms",
              "question": "Which platforms?",
              "multiSelect": true,
              "options": [
                {"label": "Desktop, macOS"},
                {"label": "iOS 26"}
              ]
            },
            {
              "question": "Extra note?",
              "options": [{"label": "None"}]
            }
          ]
        }
        """
        let input = try JSONDecoder().decode(AnyJSON.self, from: Data(inputJson.utf8))
        let call = MessageToolCall(
            id: "call_ask_1",
            name: "AskUserQuestion",
            input: input,
            output: #"User has answered your questions: "Which style?"="Mono Card (Recommended)", "Which platforms?"="Desktop, macOS, iOS 26", "Extra note?"="Check Dark Mode". You can now continue."#,
            isError: false,
            status: .done
        )

        let parsed = try #require(HerdrAskCardParser.parse(call))
        #expect(parsed.state == HerdrAskCardState.answered)
        #expect(parsed.rows.count == 3)
        #expect(parsed.rows[0].selected == ["Mono Card (Recommended)"])
        #expect(parsed.rows[0].question.options[0].displayLabel == "Mono Card")
        #expect(parsed.rows[0].question.options[0].recommended == true)
        #expect(parsed.rows[1].selected == ["Desktop, macOS", "iOS 26"])
        #expect(parsed.rows[2].selected.isEmpty)
        #expect(parsed.rows[2].custom == "Check Dark Mode")

        let unansweredCall = MessageToolCall(
            id: "call_ask_2",
            name: "ask_question",
            input: input,
            output: "The user did not answer the questions.",
            isError: false,
            status: .done
        )
        #expect(HerdrAskCardParser.parse(unansweredCall)?.state == HerdrAskCardState.unanswered)

        let secretInput = try JSONDecoder().decode(
            AnyJSON.self,
            from: Data(#"{"question":"Token?","isSecret":true,"options":[]}"#.utf8)
        )
        let secretCall = MessageToolCall(
            id: "call_ask_3",
            name: "ask",
            input: secretInput,
            output: #"User answers: {"Token?":"sk-live-secret"}"#,
            isError: false,
            status: .done
        )
        let parsedSecret = try #require(HerdrAskCardParser.parse(secretCall))
        #expect(parsedSecret.state == HerdrAskCardState.answered)
        #expect(parsedSecret.rows[0].custom == "••••••")
    }

    @Test("HerdrTranscriptNoticeParser parses Context compacted dividers and ephemeral/persisted command echoes")
    func systemNoticeParserCoverage() {
        let emptyCompact = HerdrTranscriptNoticeParser.parseCompacted(
            id: "codex:s1:L10",
            role: .system,
            text: "Context compacted"
        )
        #expect(emptyCompact == HerdrCompactedNotice(id: "codex:s1:L10", summary: ""))

        let summaryCompact = HerdrTranscriptNoticeParser.parseCompacted(
            id: "codex:s1:L8",
            role: .system,
            text: "Context compacted\n\nSummary of prior turns."
        )
        #expect(summaryCompact == HerdrCompactedNotice(id: "codex:s1:L8", summary: "Summary of prior turns."))

        let localCmd = HerdrTranscriptNoticeParser.parseCommandEcho(
            id: "claude:s1:L4:local-cmd",
            role: .system,
            text: "!git status -sb\n\n## main"
        )
        #expect(
            localCmd == HerdrCommandEchoNotice(
                id: "claude:s1:L4:local-cmd",
                command: "!git status -sb",
                output: "## main",
                isEphemeral: false
            )
        )

        let agyEcho = HerdrTranscriptNoticeParser.parseCommandEcho(
            id: "herdr-slash-echo:123:1:skills",
            role: .system,
            text: "/skills\n\nAvailable Skills (3)"
        )
        #expect(agyEcho?.isEphemeral == true)
        #expect(agyEcho?.command == "/skills")
        #expect(agyEcho?.output == "Available Skills (3)")

        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!echo SLICE3_BASH_OUTPUT_OK", engine: "claude") == true)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!git status", engine: "claude") == true)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!766", engine: "claude") == false)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!重要", engine: "claude") == false)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "!echo a\necho b", engine: "claude") == false)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "/skills", engine: "agy") == true)
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "/goal ship it", engine: "agy") == false)
    }
}
