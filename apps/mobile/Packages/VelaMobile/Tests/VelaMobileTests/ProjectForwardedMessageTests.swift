import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Projects v2 Forwarded & Runtime-Injected Message Classifier Parity")
struct ProjectForwardedMessageTests {
    private static let singleThreadUpdate = """
    [Project Thread Update]

    - [[thread:thr_33b4f780c45b]] (诊断最新通话 handoff 失败日志 (v2)) — waiting for human input · agy
      Approval required: Do you trust the contents of this project?
      Output (head 1/3 + tail 2/3):
      Sign in required

    Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).
    """

    private static let coalescedThreadUpdate = """
    [Project Thread Update · 2 updates coalesced]

    - [[thread:thr_1]] (Fix auth) — completed · claude
    - [[thread:thr_2]] (Check logs) — failed · codex · exit 1

    Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).
    """

    private static let crossProjectAsk = """
    [Cross-Project Message · ask · from Duplex Gateway (duplex-gateway)]
    correlationId: corr_abc123 | hop: 1/3 | fromThread: thr_9

    Please confirm the latest handoff protocol version.
    """

    private static let mainHandoff = """
    # Project Main Coordinator Handoff — Vela Core (`vela-core`)

    Previous Main session `main_prev_1` (claude, terminal `t0`) has been archived as read-only.

    ## Next Steps
    - Run `vela project info` first.
    """

    private static let legacyMainHandoff = """
    # Project Main Coordinator Handoff — Vela Core (`vela-core`)

    ## Project Goal
    Ship Projects v2 cleanly.

    ## Active work
    - [[thread:thr_1]] **Fix auth** (claude)
    """

    private static let emDashTitleUpdate = """
    [Project Thread Update]

    - [[thread:thr_em]] (Refactor auth — phase 2) — completed · claude

    Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).
    """

    private static let routineTrigger = """
    [Routine: Nightly Audit (cron)]
    Run dependency checks and summarize regressions.
    If nothing requires action or reporting, reply with exactly: (no output)
    """

    @Test("Parses all 4 runtime-injected project message envelopes accurately")
    func parsesRuntimeForwardedMessages() throws {
        let single = try #require(ProjectForwardedParser.parse(Self.singleThreadUpdate))
        #expect(single.kind == .threadUpdate)
        #expect(single.count == 1)
        #expect(single.threadId == "thr_33b4f780c45b")
        #expect(single.threadTitle == "诊断最新通话 handoff 失败日志 (v2)")
        #expect(single.state == .waitingHuman)

        let coalesced = try #require(ProjectForwardedParser.parse(Self.coalescedThreadUpdate))
        #expect(coalesced.kind == .threadUpdate)
        #expect(coalesced.count == 2)
        #expect(coalesced.threadTitle == nil)

        let p2p = try #require(ProjectForwardedParser.parse(Self.crossProjectAsk))
        #expect(p2p.kind == .crossProject)
        #expect(p2p.mode == "ask")
        #expect(p2p.fromName == "Duplex Gateway")
        #expect(p2p.fromSlug == "duplex-gateway")

        let handoff = try #require(ProjectForwardedParser.parse(Self.mainHandoff))
        #expect(handoff.kind == .mainHandoff)
        #expect(handoff.projectName == "Vela Core")
        #expect(handoff.projectSlug == "vela-core")

        let legacyHandoff = try #require(ProjectForwardedParser.parse(Self.legacyMainHandoff))
        #expect(legacyHandoff.kind == .mainHandoff)
        #expect(legacyHandoff.projectName == "Vela Core")
        #expect(legacyHandoff.projectSlug == "vela-core")

        let emDash = try #require(ProjectForwardedParser.parse(Self.emDashTitleUpdate))
        #expect(emDash.kind == .threadUpdate)
        #expect(emDash.threadId == "thr_em")
        #expect(emDash.threadTitle == "Refactor auth — phase 2")
        #expect(emDash.state == .completed)

        let routine = try #require(ProjectForwardedParser.parse(Self.routineTrigger))
        #expect(routine.kind == .routineTrigger)
        #expect(routine.routineName == "Nightly Audit")
        #expect(routine.triggerKind == .cron)
    }

    @Test("Avoids false positives on ordinary human prompts mentioning envelope headers")
    func avoidsFalsePositives() {
        #expect(ProjectForwardedParser.parse("Can you fold [Project Thread Update] messages?") == nil)
        #expect(ProjectForwardedParser.parse("[Project Thread Update]") == nil)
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
            "[Project Thread Update · \(spaces)!]",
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
        let single = try #require(ProjectForwardedParser.parse(Self.singleThreadUpdate))
        #expect(
            ProjectForwardedFormatter.label(for: single, locale: en)
                == "Thread update · 诊断最新通话 handoff 失败日志 (v2) (waiting for input)"
        )

        let coalesced = try #require(ProjectForwardedParser.parse(Self.coalescedThreadUpdate))
        #expect(
            ProjectForwardedFormatter.label(for: coalesced, locale: en)
                == "2 thread updates forwarded"
        )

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
