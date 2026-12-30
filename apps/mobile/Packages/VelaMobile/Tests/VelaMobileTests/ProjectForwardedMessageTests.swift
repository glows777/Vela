import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Projects Forwarded & Runtime-Injected Message Classifier Parity")
struct ProjectForwardedMessageTests {
    private static let crossProjectAsk = """
    [Cross-Project Message · ask · from Duplex Gateway (duplex-gateway)]
    correlationId: corr_abc123 | hop: 1/3 | fromThread: thr_9

    Please confirm the latest handoff protocol version.
    """

    private static let mainHandoff = """
    # Project Main Coordinator Handoff — Vela Core (`vela-core`)

    Previous Main session `main_prev_1` (claude, terminal `t0`) has been archived as read-only.

    ## Next Steps
    - Call `memory_list` with `path_prefix: "/channel_private/"` first.
    """

    private static let legacyActiveWorkHandoff = """
    # Project Main Coordinator Handoff — Vela Core (`vela-core`)

    ## Project Goal
    Legacy format.

    ## Active work
    - [[thread:thr_1]] **Fix auth** (claude)
    """

    private static let routineTrigger = """
    [Routine: Nightly Audit (cron)]
    Run dependency checks and summarize regressions.
    If anything requires attention or reporting, post your findings with post_message(target="channel", ...). If nothing requires action or reporting, conclude silently with no_reply_needed({ reason: "nothing_to_add" }).
    """

    private static let legacyRoutineTrigger = """
    [Routine: Nightly Audit (cron)]
    Run dependency checks and summarize regressions.
    If nothing requires action or reporting, reply with exactly: (no output)
    """

    @Test("Parses runtime-injected project message envelopes accurately and rejects retired v2 envelopes")
    func parsesRuntimeForwardedMessages() throws {
        let p2p = try #require(ProjectForwardedParser.parse(Self.crossProjectAsk))
        #expect(p2p.kind == .crossProject)
        #expect(p2p.mode == "ask")
        #expect(p2p.fromName == "Duplex Gateway")
        #expect(p2p.fromSlug == "duplex-gateway")

        let handoff = try #require(ProjectForwardedParser.parse(Self.mainHandoff))
        #expect(handoff.kind == .mainHandoff)
        #expect(handoff.projectName == "Vela Core")
        #expect(handoff.projectSlug == "vela-core")

        let routine = try #require(ProjectForwardedParser.parse(Self.routineTrigger))
        #expect(routine.kind == .routineTrigger)
        #expect(routine.routineName == "Nightly Audit")
        #expect(routine.triggerKind == .cron)

        // Retired v2 envelopes are rejected
        #expect(ProjectForwardedParser.parse(Self.legacyActiveWorkHandoff) == nil)
        #expect(ProjectForwardedParser.parse(Self.legacyRoutineTrigger) == nil)
        #expect(
            ProjectForwardedParser.parse(
                "[Project Thread Update]\n\n- [[thread:thr_1]] (Fix auth) — completed · claude"
            ) == nil
        )
    }

    @Test("Avoids false positives on ordinary human prompts mentioning envelope headers")
    func avoidsFalsePositives() {
        #expect(ProjectForwardedParser.parse("[Cross-Project Message · notify · from Foo (foo)]\nhi") == nil)
        #expect(ProjectForwardedParser.parse("# Project Main Coordinator Handoff — Foo (`foo`)\nhi") == nil)
        #expect(ProjectForwardedParser.parse("[Routine: Check (manual)]\nhi") == nil)
    }

    @Test("Stays strictly linear O(N) on 50 KB adversarial whitespace headers")
    func staysLinearOnAdversarialWhitespace() {
        let spaces = String(repeating: " ", count: 50_000)
        let inputs = [
            "[Routine: \(spaces)]",
            "[Cross-Project Message · ask · from \(spaces)!",
            "# Project Main Coordinator Handoff — \(spaces)!",
        ]
        let start = Date()
        for input in inputs {
            #expect(ProjectForwardedParser.parse(input) == nil)
        }
        #expect(Date().timeIntervalSince(start) < 0.5)
    }

    @Test("Classifies leading worker thread prompts with routine precedence")
    func classifiesLeadingThreadPrompts() throws {
        let prompt = try #require(
            ProjectForwardedParser.classifyLeadingThreadPrompt("Inspect handoff logs on main.")
        )
        #expect(prompt.kind == .forwardedPrompt)
        #expect(prompt.body == "Inspect handoff logs on main.")

        let routine = try #require(
            ProjectForwardedParser.classifyLeadingThreadPrompt(Self.routineTrigger)
        )
        #expect(routine.kind == .routineTrigger)
        #expect(ProjectForwardedParser.classifyLeadingThreadPrompt("   ") == nil)
    }

    @Test("Formats English disclosure labels matching Desktop copy")
    func formatsEnglishLabels() throws {
        let en = Locale(identifier: "en")
        let p2p = try #require(ProjectForwardedParser.parse(Self.crossProjectAsk))
        #expect(
            ProjectForwardedFormatter.label(for: p2p, locale: en)
                == "Message forwarded from Duplex Gateway"
        )

        let handoff = try #require(ProjectForwardedParser.parse(Self.mainHandoff))
        #expect(
            ProjectForwardedFormatter.label(for: handoff, locale: en)
                == "Main handoff context · Vela Core"
        )

        let routine = try #require(ProjectForwardedParser.parse(Self.routineTrigger))
        #expect(
            ProjectForwardedFormatter.label(for: routine, locale: en)
                == "Routine triggered · Nightly Audit"
        )

        let leading = try #require(
            ProjectForwardedParser.classifyLeadingThreadPrompt("Inspect logs")
        )
        #expect(
            ProjectForwardedFormatter.label(for: leading, locale: en)
                == "1 message forwarded from project chat"
        )
    }
}
