import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("VelaUI Shared Primitives & Control Flows")
struct VelaUISharedPrimitivesTests {

    // MARK: - CanonicalRenderSegmentsPolicy

    @Test("CanonicalRenderSegmentsPolicy identifies first Intelligent UI segment and trailing prose")
    func segmentLookupHelpers() {
        let segments: [CanonicalTurnRenderSegment] = [
            .prose(id: "p0", markdown: "Intro", hasMath: false),
            .intelligentUi(id: "ui1", source: "<Text>A</Text>", isClosed: true, mode: .fenced),
            .intelligentUi(id: "ui2", source: "<Text>B</Text>", isClosed: false, mode: .mdx),
            .prose(id: "p1", markdown: "Conclusion", hasMath: nil),
        ]

        #expect(CanonicalRenderSegmentsPolicy.firstIntelligentUiSegmentId(in: segments) == "ui1")
        let trailing = CanonicalRenderSegmentsPolicy.trailingProseSegment(in: segments)
        #expect(trailing?.id == "p1")
        #expect(trailing?.markdown == "Conclusion")

        let noTrailingProse = Array(segments.dropLast())
        #expect(CanonicalRenderSegmentsPolicy.trailingProseSegment(in: noTrailingProse) == nil)
        #expect(CanonicalRenderSegmentsPolicy.firstIntelligentUiSegmentId(in: [.prose(id: "only", markdown: "hi", hasMath: false)]) == nil)
    }

    @Test("CanonicalRenderSegmentsPolicy computes assistantTurn, livePreview, and projectMessage UI presentations")
    func intelligentUiPresentationRules() {
        let liveMdx = CanonicalRenderSegmentsPolicy.intelligentUiPresentation(
            segmentId: "seg_1",
            mode: .mdx,
            isClosed: true,
            context: .assistantTurn(terminal: "t1", isLiveTurn: true, isLatestAssistantTurn: true),
            firstIntelligentUiId: "seg_1"
        )
        #expect(liveMdx.blockId == "seg_1")
        #expect(liveMdx.isClosed == false)
        #expect(liveMdx.isLiveStreaming == true)
        #expect(liveMdx.ptySoftWrap == false)
        #expect(liveMdx.isFirstIntelligentUi == true)

        let settledMdx = CanonicalRenderSegmentsPolicy.intelligentUiPresentation(
            segmentId: "seg_2",
            mode: .mdx,
            isClosed: true,
            context: .assistantTurn(terminal: "t1", isLiveTurn: false, isLatestAssistantTurn: false),
            firstIntelligentUiId: "seg_1"
        )
        #expect(settledMdx.isClosed == true)
        #expect(settledMdx.isLiveStreaming == false)
        #expect(settledMdx.isFirstIntelligentUi == false)

        let previewMdx = CanonicalRenderSegmentsPolicy.intelligentUiPresentation(
            segmentId: "seg_prev",
            mode: .mdx,
            isClosed: true,
            context: .livePreview(terminal: "t1", ptySoftWrap: true),
            firstIntelligentUiId: "seg_prev"
        )
        #expect(previewMdx.isClosed == false)
        #expect(previewMdx.isLiveStreaming == true)
        #expect(previewMdx.ptySoftWrap == true)

        let projectMsg = CanonicalRenderSegmentsPolicy.intelligentUiPresentation(
            segmentId: "seg_p",
            mode: .fenced,
            isClosed: true,
            context: .projectMessage(messageId: "msg_42"),
            firstIntelligentUiId: "seg_p"
        )
        #expect(projectMsg.blockId == ProjectsMessagesHelpers.scopedIntelligentUiBlockId(segmentId: "seg_p", messageId: "msg_42"))
        #expect(projectMsg.isClosed == true)
        #expect(projectMsg.isLiveStreaming == false)
    }

    @Test("CanonicalRenderSegmentsPolicy extracts host-projected AskUserQuestion cards and updates remaining step counts")
    func splitStepGroupAskCards() {
        let askTool = MessageToolCall(
            id: "ask_1",
            name: "AskUserQuestion",
            status: .running
        )
        let bashTool = MessageToolCall(
            id: "bash_1",
            name: "Bash",
            input: .object(["command": .string("swift test")]),
            status: .done
        )
        let hostAskCard = CanonicalAskCard(
            id: "ask_1",
            toolName: "AskUserQuestion",
            state: .answered,
            rows: [
                CanonicalAskCardQuestionRow(
                    question: CanonicalAskCardQuestion(
                        question: "Proceed with deploy?",
                        options: [
                            CanonicalAskCardOption(label: "Yes", displayLabel: "Yes", recommended: false),
                            CanonicalAskCardOption(label: "No", displayLabel: "No", recommended: false),
                        ],
                        multiSelect: false
                    ),
                    selected: ["Yes"],
                    custom: ""
                )
            ]
        )
        let group = CanonicalTurnStepGroup(
            id: "grp_1",
            items: [
                .thought(id: "th_1", text: "Checking state"),
                .tool(id: "tool_ask", tool: askTool),
                .tool(id: "tool_bash", tool: bashTool),
            ],
            thoughtCount: 1,
            commandCount: 2,
            runningCount: 1,
            errorCount: 0,
            summaryLabel: "1 thought · 2 commands",
            askCards: [hostAskCard]
        )

        let split = CanonicalRenderSegmentsPolicy.splitStepGroupAskCards(group)
        #expect(split.askCards.count == 1)
        #expect(split.remainingGroup?.items.count == 2)
        #expect(split.remainingGroup?.thoughtCount == 1)
        #expect(split.remainingGroup?.commandCount == 1)
        #expect(split.remainingGroup?.runningCount == 0)

        let askOnlyGroup = CanonicalTurnStepGroup(
            id: "grp_ask_only",
            items: [.tool(id: "tool_ask", tool: askTool)],
            thoughtCount: 0,
            commandCount: 1,
            runningCount: 1,
            errorCount: 0,
            summaryLabel: "1 command",
            askCards: [hostAskCard]
        )
        let askOnlySplit = CanonicalRenderSegmentsPolicy.splitStepGroupAskCards(askOnlyGroup)
        #expect(askOnlySplit.askCards.count == 1)
        #expect(askOnlySplit.remainingGroup == nil)
    }

    // MARK: - ProjectIntelligentUiActionQueue

    @MainActor
    @Test("ProjectIntelligentUiActionQueue drains FIFO sequentially, pauses while busy, and clears on error or scope switch")
    func projectIntelligentUiActionQueueLifecycle() async {
        let queue = ProjectIntelligentUiActionQueue()
        var delivered: [String] = []
        var overflowCount = 0
        var errorCount = 0

        // Respects canSend == false without mutating queue.
        #expect(queue.enqueue("ignored", canSend: false) == nil)
        #expect(queue.isEmpty)

        // Enforces bounded queue depth and fires overflow callback.
        for i in 1...ProjectIntelligentUiSendQueue.defaultMaxQueued {
            let outcome = queue.enqueue("msg-\(i)", canSend: true)
            #expect(outcome == .enqueued(count: i))
        }
        let overflowOutcome = queue.enqueue("overflow", canSend: true, onOverflow: { overflowCount += 1 })
        #expect(overflowOutcome == .droppedFull)
        #expect(overflowCount == 1)

        // Scope switch clears stale queued actions.
        #expect(queue.syncScope("alpha") == false)
        #expect(queue.count == ProjectIntelligentUiSendQueue.defaultMaxQueued)
        #expect(queue.syncScope("beta") == true)
        #expect(queue.isEmpty)

        // Sequential FIFO drain to completion.
        var drained = false
        queue.enqueue("first", canSend: true)
        queue.enqueue("second", canSend: true)
        queue.drainIfReady(
            scopeKey: "beta",
            canSend: { true },
            isBusy: { false },
            perform: { item in
                delivered.append(item)
                await Task.yield()
                return true
            },
            onDrainedStateChange: { drained = true }
        )

        let deadline = ContinuousClock.now + .seconds(2)
        while !drained && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(delivered == ["first", "second"])
        #expect(queue.isEmpty)
        #expect(!queue.isDraining)

        // Error during perform clears remaining queued items for the same scope and calls onError.
        struct SampleError: Error {}
        var errorDrained = false
        queue.enqueue("will-fail", canSend: true)
        queue.enqueue("never-sent", canSend: true)
        queue.drainIfReady(
            scopeKey: "beta",
            canSend: { true },
            isBusy: { false },
            perform: { _ in throw SampleError() },
            onError: { _ in errorCount += 1 },
            onDrainedStateChange: { errorDrained = true }
        )

        let errDeadline = ContinuousClock.now + .seconds(2)
        while !errorDrained && ContinuousClock.now < errDeadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(errorCount == 1)
        #expect(queue.isEmpty)
    }

    // MARK: - VelaErrorBannerPolicy & VelaFormSheetPolicy

    @Test("VelaErrorBannerPolicy normalizes messages and resolves layout radii and ring defaults")
    func errorBannerPolicy() {
        #expect(VelaErrorBannerPolicy.normalizedMessage(nil) == nil)
        #expect(VelaErrorBannerPolicy.normalizedMessage("   \n\t ") == nil)
        #expect(VelaErrorBannerPolicy.normalizedMessage("  Bridge timeout  ") == "Bridge timeout")

        #expect(VelaErrorBannerPolicy.cornerRadius(for: .bar) == 0)
        #expect(VelaErrorBannerPolicy.cornerRadius(for: .card) == 14)
        #expect(VelaErrorBannerPolicy.cornerRadius(for: .compactCard) == 12)

        #expect(VelaErrorBannerPolicy.showsRingBorder(for: .card, explicitRing: nil) == true)
        #expect(VelaErrorBannerPolicy.showsRingBorder(for: .compactCard, explicitRing: nil) == false)
        #expect(VelaErrorBannerPolicy.showsRingBorder(for: .card, explicitRing: false) == false)
        #expect(VelaErrorBannerPolicy.showsRingBorder(for: .compactCard, explicitRing: true) == true)
    }

    @Test("VelaFormSheetPolicy trims values and gates required fields + submission flags")
    func formSheetPolicy() {
        #expect(VelaFormSheetPolicy.trimmedNonEmpty("  ") == nil)
        #expect(VelaFormSheetPolicy.trimmedNonEmpty("  hello  ") == "hello")

        #expect(VelaFormSheetPolicy.canSubmit(isSubmitting: false, requiredFields: ["a", " b "]) == true)
        #expect(VelaFormSheetPolicy.canSubmit(isSubmitting: true, requiredFields: ["a", "b"]) == false)
        #expect(VelaFormSheetPolicy.canSubmit(isSubmitting: false, requiredFields: ["a", "   "]) == false)
        #expect(VelaFormSheetPolicy.canSubmit(isSubmitting: false, requiredFields: ["a"], extraCondition: false) == false)
    }

    // MARK: - VelaDiffPrimitives

    @Test("VelaDiffLineEntry adapts Workspace, TurnChanges, Rewind, and IntelligentUI diff rows")
    func diffLineEntryAdapters() {
        let ws = VelaDiffLineEntry.from(WorkspaceParsedDiffRow(id: "7", kind: .add, oldLine: nil, newLine: 42, text: "let x = 1"))
        #expect(ws == VelaDiffLineEntry(id: "7", tone: .add, text: "let x = 1", oldLine: nil, newLine: 42))
        #expect(ws.tone.prefix == "+")

        let tc = VelaDiffLineEntry.from(TurnDiffPreviewLine(kind: .remove, text: "old()"), index: 9)
        #expect(tc == VelaDiffLineEntry(id: "9", tone: .remove, text: "old()"))
        #expect(tc.tone.prefix == "-")

        let rw = VelaDiffLineEntry.from(HerdrLineDiffRow(op: .context, oldLine: 4, newLine: 4, text: "unchanged"), index: 3)
        #expect(rw == VelaDiffLineEntry(id: "rw_3", tone: .context, text: "unchanged", oldLine: 4, newLine: 4))
        #expect(rw.tone.prefix == " ")

        let iuiIns = VelaDiffLineEntry.from(IntelligentUIDiffSegment.insert("added"), index: 0)
        let iuiDel = VelaDiffLineEntry.from(IntelligentUIDiffSegment.delete("gone"), index: 1)
        let iuiEq = VelaDiffLineEntry.from(IntelligentUIDiffSegment.equal("same"), index: 2)
        #expect(iuiIns.tone == .add && iuiIns.id == "iui_0")
        #expect(iuiDel.tone == .remove && iuiDel.id == "iui_1")
        #expect(iuiEq.tone == .context && iuiEq.id == "iui_2")
        #expect(VelaDiffLineTone.hunk.prefix == "")
        #expect(VelaDiffLineTone.meta.prefix == "")
    }

    @Test("VelaDiffStatSummary formats additions, ASCII/Unicode minus deletions, zeros, and binary")
    func diffStatSummaryFormatting() {
        let ascii = VelaDiffStatSummary(additions: 12, deletions: 4)
        #expect(ascii.additionsText == "+12")
        #expect(ascii.deletionsText == "-4")

        let unicode = VelaDiffStatSummary(additions: 3, deletions: 9, useUnicodeMinus: true)
        #expect(unicode.additionsText == "+3")
        #expect(unicode.deletionsText == "−9")

        let zero = VelaDiffStatSummary(additions: 0, deletions: 0)
        #expect(zero.additionsText == nil)
        #expect(zero.deletionsText == nil)

        let binary = VelaDiffStatSummary(additions: 5, deletions: 2, binary: true)
        #expect(binary.additionsText == nil)
        #expect(binary.deletionsText == nil)
    }
}
