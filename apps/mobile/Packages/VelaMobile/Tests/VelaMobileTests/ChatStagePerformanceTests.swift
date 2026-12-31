import Foundation
import Testing
@testable import VelaProtocol

@Suite("ChatStage Performance: TurnChanges Cache, Bottom Anchor Policy & Optimistic Deduplication")
struct ChatStagePerformanceTests {
    @Test("HerdrTurnChangesExtractor.collectCached avoids recomputing unchanged turns and invalidates on tool mutations")
    func turnChangesExtractorCache() {
        HerdrTurnChangesExtractor.clearCache()
        #expect(HerdrTurnChangesExtractor.cacheComputeCountForTesting == 0)

        let editTool = MessageToolCall(
            id: "edit-1",
            name: "edit_file",
            input: .object([
                "file_path": .string("/repo/src/main.swift"),
                "old_string": .string("let x = 1"),
                "new_string": .string("let x = 2\nlet y = 3"),
            ]),
            status: .done
        )
        let turn = CanonicalTurn(
            id: "turn-cache-1",
            message: ChatMessage(
                id: "turn-cache-1",
                sessionId: "t-1",
                role: .assistant,
                text: "Applied edit.",
                createdAt: "",
                tools: [editTool]
            ),
            mergedMessageIds: ["turn-cache-1"],
            segments: []
        )

        let first = HerdrTurnChangesExtractor.collectCached(from: turn)
        #expect(first.files.count == 1)
        #expect(first.totalAdded == 2)
        #expect(first.totalRemoved == 1)
        #expect(HerdrTurnChangesExtractor.cacheComputeCountForTesting == 1)

        // Repeated SwiftUI body passes on the same turn must hit the cache (zero recompute).
        let second = HerdrTurnChangesExtractor.collectCached(from: turn)
        #expect(second == first)
        #expect(HerdrTurnChangesExtractor.cacheComputeCountForTesting == 1)

        // Mutating tool input invalidates immediately without stale summary.
        let updatedTool = MessageToolCall(
            id: "edit-1",
            name: "edit_file",
            input: .object([
                "file_path": .string("/repo/src/main.swift"),
                "old_string": .string("let x = 1"),
                "new_string": .string("let x = 2\nlet y = 3\nlet z = 4"),
            ]),
            status: .done
        )
        let updatedTurn = CanonicalTurn(
            id: "turn-cache-1",
            message: ChatMessage(
                id: "turn-cache-1",
                sessionId: "t-1",
                role: .assistant,
                text: "Applied edit.",
                createdAt: "",
                tools: [updatedTool]
            ),
            mergedMessageIds: ["turn-cache-1"],
            segments: []
        )
        let third = HerdrTurnChangesExtractor.collectCached(from: updatedTurn)
        #expect(third.totalAdded == 3)
        #expect(HerdrTurnChangesExtractor.cacheComputeCountForTesting == 2)
    }

    @Test("ScrollBottomAnchorPolicy preserves bottom anchor on late content growth or viewport shrink without hijacking manual scrollback")
    func bottomAnchorRetentionPolicy() {
        let baseline = ScrollViewportMetrics(distanceFromBottom: 0, containerHeight: 700, contentHeight: 1200)
        let grewContent = ScrollViewportMetrics(distanceFromBottom: 140, containerHeight: 700, contentHeight: 1340)
        let keyboardShrank = ScrollViewportMetrics(distanceFromBottom: 280, containerHeight: 420, contentHeight: 1200)

        // Late-arriving content while idle + pinned must re-anchor.
        #expect(
            ScrollBottomAnchorPolicy.shouldReanchorToBottom(
                previous: baseline,
                current: grewContent,
                isIdlePhase: true,
                isPinnedToBottom: true,
                isLoadingEarlier: false,
                suppressAutoPin: false
            )
        )

        // Keyboard opening shrinking viewport while idle + pinned must re-anchor.
        #expect(
            ScrollBottomAnchorPolicy.shouldReanchorToBottom(
                previous: baseline,
                current: keyboardShrank,
                isIdlePhase: true,
                isPinnedToBottom: true,
                isLoadingEarlier: false,
                suppressAutoPin: false
            )
        )

        // Manual scrollback (not pinned) must NEVER be hijacked.
        #expect(
            !ScrollBottomAnchorPolicy.shouldReanchorToBottom(
                previous: baseline,
                current: grewContent,
                isIdlePhase: true,
                isPinnedToBottom: false,
                isLoadingEarlier: false,
                suppressAutoPin: false
            )
        )

        // Active user drag, pagination loadEarlier, or find bar active must suppress auto-pin.
        #expect(
            !ScrollBottomAnchorPolicy.shouldReanchorToBottom(
                previous: baseline,
                current: grewContent,
                isIdlePhase: false,
                isPinnedToBottom: true,
                isLoadingEarlier: false,
                suppressAutoPin: false
            )
        )
        #expect(
            !ScrollBottomAnchorPolicy.shouldReanchorToBottom(
                previous: baseline,
                current: grewContent,
                isIdlePhase: true,
                isPinnedToBottom: true,
                isLoadingEarlier: true,
                suppressAutoPin: false
            )
        )
        #expect(
            !ScrollBottomAnchorPolicy.shouldReanchorToBottom(
                previous: baseline,
                current: grewContent,
                isIdlePhase: true,
                isPinnedToBottom: true,
                isLoadingEarlier: false,
                suppressAutoPin: true
            )
        )
    }

    @Test("HerdrOptimisticMatcher normalizes Claude <pasted_content> and [Image #n] rewrites and matches strictly after send anchor")
    func optimisticBubbleDeduplication() {
        let earlierUser = ChatMessage(
            id: "u-1",
            sessionId: "t-1",
            role: .user,
            text: "continue",
            createdAt: "2026-12-31T00:00:00Z"
        )
        let anchorUser = ChatMessage(
            id: "u-2",
            sessionId: "t-1",
            role: .user,
            text: "check logs",
            createdAt: "2026-12-31T00:01:00Z"
        )

        // 1. Repeated text ("continue") sent AFTER anchorUser must NOT be pruned by earlierUser ("u-1")!
        let repeatedOpt = PendingOptimisticEntry(
            id: "opt-repeat",
            text: "continue",
            anchorUserId: "u-2"
        )
        let beforeLanding = HerdrOptimisticMatcher.unconfirmedEntries(
            [repeatedOpt],
            against: [earlierUser, anchorUser]
        )
        #expect(beforeLanding == [repeatedOpt])

        // Once the new post-anchor "continue" arrives, it IS pruned.
        let newContinue = ChatMessage(
            id: "u-3",
            sessionId: "t-1",
            role: .user,
            text: "continue",
            createdAt: "2026-12-31T00:02:00Z"
        )
        let afterLanding = HerdrOptimisticMatcher.unconfirmedEntries(
            [repeatedOpt],
            against: [earlierUser, anchorUser, newContinue]
        )
        #expect(afterLanding.isEmpty)

        // 2. Claude `<pasted_content>` wrapper + `[Image #1]` replacing uploaded herdr-core file path.
        let pastedAndImageOpt = PendingOptimisticEntry(
            id: "opt-claude-rewrite",
            text: "Inspect this error:\nstack frame 1\nstack frame 2\n/Users/me/.local/state/herdr-core/files/t1/shot.png",
            anchorUserId: "u-3"
        )
        let claudeRewrittenTurn = ChatMessage(
            id: "u-4",
            sessionId: "t-1",
            role: .user,
            text: "Inspect this error:\n<pasted_content>stack frame 1\nstack frame 2</pasted_content>\n[Image #1]",
            createdAt: "2026-12-31T00:03:00Z"
        )
        #expect(
            HerdrOptimisticMatcher.unconfirmedEntries(
                [pastedAndImageOpt],
                against: [earlierUser, anchorUser, newContinue, claudeRewrittenTurn]
            ).isEmpty
        )

        // 3. Image-only upload path vs Claude `[Image #1]` transcript turn.
        let imageOnlyOpt = PendingOptimisticEntry(
            id: "opt-img-only",
            text: "/Users/me/.local/state/herdr-core/default/files/t1/photo.jpg",
            anchorUserId: "u-4"
        )
        let claudeImageOnlyTurn = ChatMessage(
            id: "u-5",
            sessionId: "t-1",
            role: .user,
            text: "[Image #1]",
            createdAt: "2026-12-31T00:04:00Z"
        )
        #expect(
            HerdrOptimisticMatcher.unconfirmedEntries(
                [imageOnlyOpt],
                against: [earlierUser, anchorUser, newContinue, claudeRewrittenTurn, claudeImageOnlyTurn]
            ).isEmpty
        )

        // 4. Claude collapsed `[Pasted text #1 +15 lines]` placeholder deduplicates cleanly.
        let longPasteOpt = PendingOptimisticEntry(
            id: "opt-long-paste",
            text: "Please review:\nline 1\nline 2\nline 3\nThanks",
            anchorUserId: "u-5"
        )
        let claudeCollapsedTurn = ChatMessage(
            id: "u-6",
            sessionId: "t-1",
            role: .user,
            text: "Please review: [Pasted text #1 +3 lines] Thanks",
            createdAt: "2026-12-31T00:05:00Z"
        )
        #expect(
            HerdrOptimisticMatcher.unconfirmedEntries(
                [longPasteOpt],
                against: [
                    earlierUser, anchorUser, newContinue, claudeRewrittenTurn,
                    claudeImageOnlyTurn, claudeCollapsedTurn,
                ]
            ).isEmpty
        )

        // 5. Two identical concurrent optimistic sends consume 1-to-1 (one stays pending when only one lands).
        let dup1 = PendingOptimisticEntry(id: "opt-d1", text: "ping", anchorUserId: "u-6")
        let dup2 = PendingOptimisticEntry(id: "opt-d2", text: "ping", anchorUserId: "u-6")
        let onePing = ChatMessage(id: "u-7", sessionId: "t-1", role: .user, text: "ping", createdAt: "")
        let remainingDups = HerdrOptimisticMatcher.unconfirmedEntries(
            [dup1, dup2],
            against: [claudeCollapsedTurn, onePing]
        )
        #expect(remainingDups == [dup2])
    }
}
