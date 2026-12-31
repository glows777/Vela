import Foundation
import Testing
@testable import VelaProtocol

@Suite("Projects v3 Turn Cancellation, Mid-Turn Steer/Queue, and Rewind")
struct ProjectsTurnControlsTests {
    @Test("stopTurn flicker guard, queue/steer RPC encoding, and projectMessagesReplaced reducer")
    func turnControlsQueueAndRewind() throws {
        // 1. Stop flicker guard: stale terminal working frame <= stopped.updatedAt does not flicker active
        let stoppedStatus = ProjectTurnStatus(
            projectSlug: "apollo",
            target: "channel",
            phase: .stopped,
            updatedAt: 5_000
        )
        let staleWorkingTerm = HerdrTerminal(
            address: "local/main",
            engine: "claude",
            title: "Main",
            state: "live",
            turn: 2,
            status: HerdrStatus(state: "working", app: "claude"),
            statusMs: 4_500
        )
        let freshWorkingTerm = HerdrTerminal(
            address: "local/main",
            engine: "claude",
            title: "Main",
            state: "live",
            turn: 3,
            status: HerdrStatus(state: "working", app: "claude"),
            statusMs: 6_000
        )
        #expect(!ProjectsMessagesHelpers.isTurnActive(turnStatus: stoppedStatus, terminal: staleWorkingTerm))
        #expect(ProjectsMessagesHelpers.isTurnActive(turnStatus: stoppedStatus, terminal: freshWorkingTerm))
        #expect(ProjectsMessagesHelpers.runningEnterDeliveryMode == .queue)

        // 2. Live state handles projectQueueChanged, page queue hydration, and projectMessagesReplaced
        var state = ProjectsLiveState()
        let queuedItem = ProjectQueuedMessageSummary(
            id: "pq_1",
            content: "Check logs next",
            createdAt: 1_000,
            attachments: []
        )
        let queueState = ProjectTargetQueueState(
            items: [queuedItem],
            paused: true,
            pausedReason: .interrupted
        )
        state.apply(.projectQueueChanged(projectSlug: "apollo", target: "channel", queue: queueState))
        let projected = try #require(
            ProjectsMessagesHelpers.toHerdrQueueState(state.queue(for: "apollo", target: "channel"))
        )
        #expect(projected.items.count == 1)
        #expect(projected.items[0].text == "Check logs next")
        #expect(projected.paused == true)
        #expect(projected.pausedReason == .interrupted)

        let msg1 = ProjectMessage(
            id: "msg_1",
            projectSlug: "apollo",
            target: "channel",
            author: .human,
            content: "Keep me",
            timestamp: 100
        )
        let msg2 = ProjectMessage(
            id: "msg_2",
            projectSlug: "apollo",
            target: "channel",
            author: .human,
            content: "Rewind me",
            timestamp: 200
        )
        state.appendMessage(msg1, projectSlug: "apollo", target: "channel")
        state.appendMessage(msg2, projectSlug: "apollo", target: "channel")
        state.apply(
            .projectMessagesReplaced(projectSlug: "apollo", target: "channel", messages: [msg1], hasMore: false)
        )
        #expect(state.messages(for: "apollo", target: "channel").map(\.id) == ["msg_1"])
        #expect(state.queue(for: "apollo", target: "channel") == nil)

        // 3. Wire encoding for sendMessage(deliveryMode:), stopTurn, promoteQueuedMessage, cancelQueuedMessage, rewindMessage
        let enc = JSONEncoder()
        let steerData = try enc.encode(
            ProjectsScopeRequest.sendMessage(
                projectSlug: "apollo",
                target: "channel",
                content: "Pivot",
                deliveryMode: .steer
            )
        )
        let steerObj = try #require(JSONSerialization.jsonObject(with: steerData) as? [String: Any])
        #expect(steerObj["method"] as? String == "sendMessage")
        #expect(steerObj["deliveryMode"] as? String == "steer")

        let stopData = try enc.encode(ProjectsScopeRequest.stopTurn(projectSlug: "apollo", target: "channel"))
        let stopObj = try #require(JSONSerialization.jsonObject(with: stopData) as? [String: Any])
        #expect(stopObj["method"] as? String == "stopTurn")
        #expect(stopObj["target"] as? String == "channel")

        let promoteData = try enc.encode(
            ProjectsScopeRequest.promoteQueuedMessage(projectSlug: "apollo", target: "channel", itemId: "pq_1")
        )
        let promoteObj = try #require(JSONSerialization.jsonObject(with: promoteData) as? [String: Any])
        #expect(promoteObj["method"] as? String == "promoteQueuedMessage")
        #expect(promoteObj["itemId"] as? String == "pq_1")

        let cancelData = try enc.encode(
            ProjectsScopeRequest.cancelQueuedMessage(projectSlug: "apollo", target: "channel", itemId: "pq_1")
        )
        let cancelObj = try #require(JSONSerialization.jsonObject(with: cancelData) as? [String: Any])
        #expect(cancelObj["method"] as? String == "cancelQueuedMessage")
        #expect(cancelObj["itemId"] as? String == "pq_1")

        let listRewindData = try enc.encode(
            ProjectsScopeRequest.listRewindPoints(projectSlug: "apollo", target: "channel")
        )
        let listRewindObj = try #require(JSONSerialization.jsonObject(with: listRewindData) as? [String: Any])
        #expect(listRewindObj["method"] as? String == "listRewindPoints")

        let previewRewindData = try enc.encode(
            ProjectsScopeRequest.previewRewind(projectSlug: "apollo", target: "channel", messageId: "msg_2")
        )
        let previewRewindObj = try #require(JSONSerialization.jsonObject(with: previewRewindData) as? [String: Any])
        #expect(previewRewindObj["method"] as? String == "previewRewind")
        #expect(previewRewindObj["messageId"] as? String == "msg_2")

        let rewindData = try enc.encode(
            ProjectsScopeRequest.rewindMessage(
                projectSlug: "apollo",
                target: "channel",
                messageId: "msg_2",
                mode: .conversation
            )
        )
        let rewindObj = try #require(JSONSerialization.jsonObject(with: rewindData) as? [String: Any])
        #expect(rewindObj["method"] as? String == "rewindMessage")
        #expect(rewindObj["messageId"] as? String == "msg_2")
        #expect(rewindObj["mode"] as? String == "conversation")
    }
}
