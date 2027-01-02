import Foundation
import Testing
@testable import VelaProtocol

@Suite("Projects v3 Structured 80/20 Decision Cards Protocol & State")
struct ProjectsDecisionsTests {
    private static func makeDecisionPrompts() -> [ProjectDecisionPrompt] {
        [
            ProjectDecisionPrompt(
                id: "1",
                question: "Which surface layout should we ship?",
                options: [
                    ProjectDecisionOption(key: "1A", label: "Paper & Ink Mono cards", recommended: true),
                    ProjectDecisionOption(key: "1B", label: "Compact dense table"),
                ]
            ),
            ProjectDecisionPrompt(
                id: "2",
                question: "Which platforms should receive alerts?",
                options: [
                    ProjectDecisionOption(key: "2A", label: "Desktop"),
                    ProjectDecisionOption(key: "2B", label: "iOS 26", recommended: true),
                ],
                multiSelect: true
            ),
        ]
    }

    @Test("Decodes ProjectMessage with decisions and decisionResolution, and encodes submitProjectDecision request")
    func protocolCodableRoundTrip() throws {
        let json = """
        {
          "id": "msg_dec_1",
          "projectSlug": "vela-core",
          "target": "channel",
          "author": { "kind": "coordinator", "threadId": "main_1" },
          "content": "Two quick forks:",
          "timestamp": 1798863600000,
          "decisions": [
            {
              "id": "1",
              "question": "Which direction?",
              "options": [
                { "key": "1A", "label": "Option A", "recommended": true },
                { "key": "1B", "label": "Option B" }
              ]
            },
            {
              "id": "2",
              "question": "Targets?",
              "options": [
                { "key": "2A", "label": "Desktop" },
                { "key": "2B", "label": "iOS 26" }
              ],
              "multiSelect": true
            }
          ],
          "decisionResolution": {
            "selections": { "1": ["1A"], "2": ["2A", "2B"] },
            "replyMessageId": "msg_reply_1",
            "resolvedAt": 1798863605000
          }
        }
        """
        let decoded = try JSONDecoder().decode(ProjectMessage.self, from: Data(json.utf8))
        #expect(decoded.id == "msg_dec_1")
        #expect(decoded.decisions?.count == 2)
        #expect(decoded.decisions?[0].options[0].recommended == true)
        #expect(decoded.decisions?[1].multiSelect == true)
        #expect(decoded.decisionResolution?.selections["1"] == ["1A"])
        #expect(decoded.decisionResolution?.selections["2"] == ["2A", "2B"])
        #expect(decoded.decisionResolution?.replyMessageId == "msg_reply_1")
        #expect(decoded.decisionResolution?.resolvedAt == 1798863605000)

        let req = ProjectsScopeRequest.submitProjectDecision(
            projectSlug: "vela-core",
            messageId: "msg_dec_1",
            selections: [
                ProjectDecisionSelection(decisionId: "1", optionKeys: ["1A"]),
                ProjectDecisionSelection(decisionId: "2", optionKeys: ["2A", "2B"]),
            ]
        )
        let encoded = try JSONEncoder().encode(req)
        let dict = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        #expect(dict?["method"] as? String == "submitProjectDecision")
        #expect(dict?["projectSlug"] as? String == "vela-core")
        #expect(dict?["messageId"] as? String == "msg_dec_1")
        let selections = dict?["selections"] as? [[String: Any]]
        #expect(selections?.count == 2)
        #expect(selections?[0]["decisionId"] as? String == "1")
        #expect(selections?[1]["optionKeys"] as? [String] == ["2A", "2B"])
    }

    @Test("ProjectsLiveState surfaces unresolved channel decisions in Pending Decisions and clears them upon resolution")
    func liveStatePendingDecisionsLifecycle() {
        var state = ProjectsLiveState()
        let prompts = Self.makeDecisionPrompts()
        let unresolved = ProjectMessage(
            id: "msg_dec_open",
            projectSlug: "vela-core",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Please confirm:",
            timestamp: 10_000,
            decisions: prompts
        )

        state.apply(
            .projectMessageAppended(
                projectSlug: "vela-core",
                target: "channel",
                message: unresolved
            )
        )

        let before = state.pendingDecisions(for: "vela-core", snapshot: nil)
        #expect(before.decisionMessages.map(\.id) == ["msg_dec_open"])
        #expect(before.totalCount == 1)
        #expect(!before.isEmpty)
        #expect(state.unresolvedDecisionMessages(for: "vela-core").count == 1)

        var settled = unresolved
        settled.decisionResolution = ProjectDecisionResolution(
            selections: ["1": ["1A"], "2": ["2A", "2B"]],
            replyMessageId: "msg_reply_2",
            resolvedAt: 11_000
        )
        let reply = ProjectMessage(
            id: "msg_reply_2",
            projectSlug: "vela-core",
            target: "channel",
            author: .human,
            content: "1A (Paper & Ink Mono cards)\n2A (Desktop), 2B (iOS 26)",
            timestamp: 11_000,
            quotedMessageId: "msg_dec_open"
        )

        state.apply(
            .projectMessageAppended(
                projectSlug: "vela-core",
                target: "channel",
                message: settled
            )
        )
        state.apply(
            .projectMessageAppended(
                projectSlug: "vela-core",
                target: "channel",
                message: reply
            )
        )

        let after = state.pendingDecisions(for: "vela-core", snapshot: nil)
        #expect(after.decisionMessages.isEmpty)
        #expect(after.totalCount == 0)
        #expect(after.isEmpty)
        let feed = state.messages(for: "vela-core", target: "channel")
        #expect(feed.count == 2)
        #expect(feed[0].decisionResolution?.selections["1"] == ["1A"])
        #expect(feed[1].id == "msg_reply_2")
        #expect(feed[1].quotedMessageId == "msg_dec_open")
    }

    @Test("ProjectsLiveState surfaces older info.pendingDecisions outside loaded message window and clears on resolution")
    func infoPendingDecisionsIndependentOfPagination() {
        var state = ProjectsLiveState()
        let prompts: [ProjectDecisionPrompt] = [
            ProjectDecisionPrompt(
                id: "1",
                question: "Keep old decision visible?",
                options: [
                    ProjectDecisionOption(key: "1A", label: "Yes", recommended: true),
                    ProjectDecisionOption(key: "1B", label: "No")
                ]
            )
        ]
        let oldDecision = ProjectMessage(
            id: "msg_old_decision",
            projectSlug: "vela-core",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Older unresolved question",
            timestamp: 1_000,
            decisions: prompts
        )
        let recentMessage = ProjectMessage(
            id: "msg_recent_51",
            projectSlug: "vela-core",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Recent message on latest page",
            timestamp: 51_000
        )
        let project = ProjectRecord(
            schemaVersion: 1,
            id: "proj_1",
            slug: "vela-core",
            name: "Vela Core",
            goal: "Ship decision cards",
            repos: [],
            engineDefaults: ProjectEngineDefaults(
                coordinator: ProjectEngineTarget(engine: .claude),
                defaultThread: ProjectEngineTarget(engine: .codex)
            ),
            useAccountMemory: false,
            p2pEnabled: false,
            autoSleepIdleThreads: false,
            worktreeSetupScript: "",
            pinned: false,
            archived: false,
            createdAt: 500,
            updatedAt: 51_000
        )
        state.setInfo(
            ProjectInfoResult(
                project: project,
                instructions: "",
                threads: [],
                pendingProposals: [],
                pendingP2PApprovals: [],
                p2pGrants: [],
                pendingDecisions: [oldDecision]
            )
        )
        state.setMessagesPage(
            ProjectMessagesPageResult(
                projectSlug: "vela-core",
                target: "channel",
                messages: [recentMessage],
                hasMore: true,
                pendingDecisionMessages: [oldDecision]
            ),
            loadEarlier: false
        )

        #expect(state.unresolvedDecisionMessages(for: "vela-core").map(\.id) == ["msg_old_decision"])
        #expect(state.pendingDecisions(for: "vela-core", snapshot: nil).decisionMessages.map(\.id) == ["msg_old_decision"])

        // Even without prior setInfo, setMessagesPage.pendingDecisionMessages surfaces older decisions
        var pageOnlyState = ProjectsLiveState()
        pageOnlyState.setMessagesPage(
            ProjectMessagesPageResult(
                projectSlug: "vela-core",
                target: "channel",
                messages: [recentMessage],
                hasMore: true,
                pendingDecisionMessages: [oldDecision]
            ),
            loadEarlier: false
        )
        #expect(pageOnlyState.unresolvedDecisionMessages(for: "vela-core").map(\.id) == ["msg_old_decision"])

        var settled = oldDecision
        settled.decisionResolution = ProjectDecisionResolution(
            selections: ["1": ["1A"]],
            replyMessageId: "msg_reply_52",
            resolvedAt: 52_000
        )
        state.appendMessage(settled, projectSlug: "vela-core", target: "channel")
        pageOnlyState.appendMessage(settled, projectSlug: "vela-core", target: "channel")

        #expect(state.unresolvedDecisionMessages(for: "vela-core").isEmpty)
        #expect(state.pendingDecisions(for: "vela-core", snapshot: nil).decisionMessages.isEmpty)
        #expect(pageOnlyState.unresolvedDecisionMessages(for: "vela-core").isEmpty)
    }
}
