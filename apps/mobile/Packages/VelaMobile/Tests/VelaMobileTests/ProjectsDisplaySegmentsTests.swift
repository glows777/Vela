import Foundation
import Testing
@testable import VelaProtocol

@Suite("Projects Message Host displaySegments, Thread Send Gating & Relay Snippets")
struct ProjectsDisplaySegmentsTests {
    private static func makeProject(slug: String = "apollo", name: String = "Apollo") -> ProjectRecord {
        ProjectRecord(
            schemaVersion: 1,
            id: "proj_\(slug)",
            slug: slug,
            name: name,
            goal: "Ship Projects Artifacts & Intelligent UI parity",
            repos: [ProjectRepo(id: "r1", path: "/repo", machine: nil, defaultBranch: "main")],
            engineDefaults: ProjectEngineDefaults(
                coordinator: ProjectEngineTarget(engine: .claude),
                defaultThread: ProjectEngineTarget(engine: .claude)
            ),
            useAccountMemory: true,
            p2pEnabled: true,
            autoSleepIdleThreads: true,
            worktreeSetupScript: "",
            pinned: false,
            archived: false,
            mainTerminalAddress: "t-main",
            createdAt: 1_000,
            updatedAt: 2_000
        )
    }

    @Test("Decodes ProjectMessage JSON with and without displaySegments, maps all 5 CanonicalDisplaySegment kinds, and preserves live state")
    func projectMessageDisplaySegmentsDecodeFallbackAndLiveState() throws {
        let json = #"""
        {
          "projectSlug": "apollo",
          "target": "channel",
          "hasMore": false,
          "messages": [
            {
              "id": "m_legacy",
              "projectSlug": "apollo",
              "target": "channel",
              "author": { "kind": "coordinator", "threadId": "main_1" },
              "content": "Legacy reply referencing [[thread:thr_1|Auth Fix]]",
              "timestamp": 1000
            },
            {
              "id": "m_projected",
              "projectSlug": "apollo",
              "target": "channel",
              "author": { "kind": "coordinator", "threadId": "main_1" },
              "content": "Summary with interactive controls and artifacts",
              "timestamp": 2000,
              "attachedOutputs": [
                {
                  "kind": "artifact",
                  "label": "Release Report",
                  "pathOrUrl": "library/Artifacts/release-report.html"
                }
              ],
              "displaySegments": [
                {
                  "kind": "prose",
                  "id": "proj-msg:m_projected:prose:0",
                  "markdown": "Rollout budget is \\$50 with $x^2$.",
                  "hasMath": true
                },
                {
                  "kind": "code",
                  "id": "proj-msg:m_projected:code:0",
                  "lang": "swift",
                  "code": "let ready = true",
                  "isClosed": true
                },
                {
                  "kind": "artifact_card",
                  "id": "proj-msg:m_projected:art:0",
                  "card": {
                    "artifactId": "proj-msg:m_projected:art:0",
                    "kind": "html",
                    "title": "Launch Metrics",
                    "language": "html",
                    "lineCount": 12,
                    "byteLength": 420,
                    "isStreaming": false,
                    "previewRef": "inline:proj-msg:m_projected:art:0",
                    "inlineSource": "<!doctype html><html><title>Launch Metrics</title></html>"
                  }
                },
                {
                  "kind": "artifact_card",
                  "id": "oa:proj-msg:m_projected:art_proto01",
                  "card": {
                    "artifactId": "oa:proj-msg:m_projected:art_proto01",
                    "kind": "open-artifacts",
                    "title": "Architecture Deck",
                    "language": "artifact",
                    "lineCount": 0,
                    "byteLength": 0,
                    "previewRef": "open-artifacts:art_proto01",
                    "url": "open-artifacts://artifact/art_proto01"
                  }
                },
                {
                  "kind": "project_inline",
                  "id": "proj-msg:m_projected:proj:0",
                  "inline": {
                    "kind": "thread_pill",
                    "threadId": "thr_1",
                    "label": "Auth Fix",
                    "status": "working",
                    "raw": "[[thread:thr_1|Auth Fix]]"
                  }
                },
                {
                  "kind": "project_inline",
                  "id": "proj-msg:m_projected:proj:1",
                  "inline": {
                    "kind": "propose_threads_card",
                    "proposalId": "prop_inline_1",
                    "projectSlug": "apollo",
                    "title": "Proposed follow-ups",
                    "status": "pending",
                    "items": [
                      {
                        "itemId": "i1",
                        "title": "Verify iOS build",
                        "prompt": "Run xcodebuild",
                        "engine": "codex",
                        "status": "pending"
                      }
                    ]
                  }
                },
                {
                  "kind": "mdx",
                  "id": "proj-msg:m_projected:mdx:0",
                  "source": "### Rollout Estimator\n\n<vela-js>\nconst state = { pct: 50 }\n</vela-js>\n\n<Slider value={state.pct} />",
                  "mode": "mdx",
                  "isClosed": true
                },
                {
                  "kind": "mdx",
                  "id": "proj-msg:m_projected:mdx:1",
                  "source": "<Card title=\"Latency\" />",
                  "mode": "fenced",
                  "isClosed": true
                }
              ]
            }
          ]
        }
        """#

        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        let page = try decoder.decode(ProjectMessagesPageResult.self, from: Data(json.utf8))
        #expect(page.messages.count == 2)

        // Legacy message without displaySegments -> nil fallback
        let legacy = page.messages[0]
        #expect(legacy.displaySegments == nil)
        #expect(ProjectsMessagesHelpers.hostRenderSegments(for: legacy) == nil)
        #expect(ProjectsMessagesHelpers.parseThreadPillBlocks(legacy.content) == [
            .markdown("Legacy reply referencing "),
            .threadPill(threadId: "thr_1", label: "Auth Fix"),
        ])

        // Empty displaySegments array also falls back cleanly instead of blanking content
        var emptyProjected = legacy
        emptyProjected.displaySegments = []
        #expect(ProjectsMessagesHelpers.hostRenderSegments(for: emptyProjected) == nil)

        // Projected message maps all 5 segment types faithfully and preserves attachedOutputs
        let projected = page.messages[1]
        let renderSegments = try #require(ProjectsMessagesHelpers.hostRenderSegments(for: projected))
        #expect(renderSegments.count == 8)

        if case .prose(let id, let md, let hasMath) = renderSegments[0] {
            #expect(id == "proj-msg:m_projected:prose:0")
            #expect(md.contains("$x^2$"))
            #expect(hasMath == true)
        } else {
            Issue.record("Expected prose segment at index 0")
        }

        if case .code(_, let lang, let code, let isClosed) = renderSegments[1] {
            #expect(lang == "swift")
            #expect(code == "let ready = true")
            #expect(isClosed == true)
        } else {
            Issue.record("Expected code segment at index 1")
        }

        if case .artifactCard(_, let htmlCard) = renderSegments[2] {
            #expect(htmlCard.kind == .html)
            #expect(htmlCard.title == "Launch Metrics")
            #expect(htmlCard.lineCount == 12)
            #expect(htmlCard.byteLength == 420)
            #expect(htmlCard.source?.contains("<title>Launch Metrics</title>") == true)
        } else {
            Issue.record("Expected inline html artifact card at index 2")
        }

        if case .artifactCard(_, let oaCard) = renderSegments[3] {
            #expect(oaCard.kind == .openArtifacts)
            #expect(oaCard.title == "Architecture Deck")
            #expect(oaCard.referenceUrl == "open-artifacts://artifact/art_proto01")
            #expect(oaCard.copyablePayload == "open-artifacts://artifact/art_proto01")
        } else {
            Issue.record("Expected open-artifacts card at index 3")
        }

        if case .projectInline(_, let inlinePill) = renderSegments[4] {
            #expect(
                inlinePill == .threadPill(
                    threadId: "thr_1",
                    label: "Auth Fix",
                    status: "working",
                    raw: "[[thread:thr_1|Auth Fix]]"
                )
            )
        } else {
            Issue.record("Expected thread_pill project_inline at index 4")
        }

        if case .projectInline(_, .proposeThreadsCard(let proposalId, _, _, _, let items)) = renderSegments[5] {
            #expect(proposalId == "prop_inline_1")
            #expect(items.count == 1)
        } else {
            Issue.record("Expected propose_threads_card project_inline at index 5")
        }

        if case .intelligentUi(let id, let source, let isClosed, let mode) = renderSegments[6] {
            #expect(id == "proj-msg:m_projected:mdx:0")
            #expect(source.contains("<vela-js>"))
            #expect(isClosed == true)
            #expect(mode == .mdx)
        } else {
            Issue.record("Expected mdx intelligentUi segment at index 6")
        }

        if case .intelligentUi(_, let source, let isClosed, let mode) = renderSegments[7] {
            #expect(source == #"<Card title="Latency" />"#)
            #expect(isClosed == true)
            #expect(mode == .fenced)
        } else {
            Issue.record("Expected fenced intelligentUi segment at index 7")
        }

        // attachedOutputs stays valid alongside displaySegments
        let output = try #require(projected.attachedOutputs?.first)
        #expect(ProjectsMessagesHelpers.libraryPreviewNode(for: output)?.path == "Artifacts/release-report.html")

        // Round-trip ProjectMessage with displaySegments and live WS project_message_appended event
        let roundTripped = try decoder.decode(ProjectMessage.self, from: try encoder.encode(projected))
        #expect(roundTripped == projected)

        var state = ProjectsLiveState()
        state.setMessagesPage(page)
        #expect(state.messages(for: "apollo", target: "channel")[1].displaySegments?.count == 8)

        let liveEvent = ProjectBridgeEvent.projectMessageAppended(
            projectSlug: "apollo",
            target: "thr_1",
            message: projected
        )
        let decodedEvent = try decoder.decode(ProjectBridgeEvent.self, from: try encoder.encode(liveEvent))
        state.apply(decodedEvent)
        #expect(state.messages(for: "apollo", target: "thr_1").first?.displaySegments == projected.displaySegments)

        // collectInlineCardIds deduplicates inline proposal/P2P cards on agent messages while ignoring human messages
        let humanWithForgedSegments = ProjectMessage(
            id: "m_human",
            projectSlug: "apollo",
            target: "channel",
            author: .human,
            content: "Hello",
            timestamp: 3_000,
            displaySegments: projected.displaySegments
        )
        let cardIds = ProjectsMessagesHelpers.collectInlineCardIds(messages: [legacy, projected, humanWithForgedSegments])
        #expect(cardIds.proposalIds == ["prop_inline_1"])
        #expect(cardIds.p2pRequestIds.isEmpty)
    }

    @Test("canSendToThread gates on connection and worktreeCleanedAt, resolveWorkspaceRoot prioritizes cleanly, and relayPreviewSnippet skips raw MDX/fences")
    func threadSendGatingWorkspaceRootAndRelaySnippet() {
        let activeThread = ProjectThreadRef(
            id: "thr_active",
            title: "Active",
            terminalAddress: "t-1",
            engine: .codex,
            worktreePath: "/repo/.worktrees/active",
            cwd: "/repo/fallback",
            status: .working,
            pinned: false,
            createdAt: 1_000,
            updatedAt: 2_000
        )
        let doneIntactThread = ProjectThreadRef(
            id: "thr_done",
            title: "Done Intact",
            terminalAddress: "t-2",
            engine: .codex,
            status: .done,
            pinned: false,
            createdAt: 1_000,
            updatedAt: 2_000,
            worktreeCleanedAt: nil
        )
        let cleanedThread = ProjectThreadRef(
            id: "thr_cleaned",
            title: "Cleaned",
            terminalAddress: "t-3",
            engine: .codex,
            status: .done,
            pinned: false,
            createdAt: 1_000,
            updatedAt: 2_000,
            worktreeCleanedAt: 1_798_609_800_000
        )

        #expect(ProjectsMessagesHelpers.canSendToThread(activeThread, isConnected: true))
        #expect(!ProjectsMessagesHelpers.canSendToThread(activeThread, isConnected: false))
        #expect(ProjectsMessagesHelpers.canSendToThread(doneIntactThread, isConnected: true))
        #expect(!ProjectsMessagesHelpers.canSendToThread(cleanedThread, isConnected: true))
        #expect(!ProjectsMessagesHelpers.canSendToThread(nil, isConnected: false))
        #expect(ProjectsMessagesHelpers.canSendToThread(nil, isConnected: true))

        let project = Self.makeProject()
        let terminal = HerdrTerminal(address: "t-1", engine: "codex", title: "T", cwd: "/term/cwd", state: "live")
        #expect(
            ProjectsMessagesHelpers.resolveWorkspaceRoot(
                explicit: "/explicit/root",
                thread: activeThread,
                terminal: terminal,
                project: project
            ) == "/explicit/root"
        )
        #expect(
            ProjectsMessagesHelpers.resolveWorkspaceRoot(
                explicit: "   ",
                thread: activeThread,
                terminal: terminal,
                project: project
            ) == "/repo/.worktrees/active"
        )
        #expect(
            ProjectsMessagesHelpers.resolveWorkspaceRoot(
                thread: doneIntactThread,
                terminal: terminal,
                project: project
            ) == "/term/cwd"
        )
        #expect(
            ProjectsMessagesHelpers.resolveWorkspaceRoot(
                thread: nil,
                terminal: nil,
                project: project
            ) == "/repo"
        )

        // Relay preview snippet skips <vela-js> blocks to extract MDX heading, and falls back to artifact title
        let mdxRelay = ProjectMessage(
            id: "m_mdx_relay",
            projectSlug: "apollo",
            target: "thr_active",
            author: .coordinator(threadId: "main_1"),
            content: "<vela-js>\nconst s = { pct: 50 }\n</vela-js>\n### Rollout Estimator\n<Slider value={s.pct} />",
            timestamp: 1_000,
            displaySegments: [
                .mdx(
                    id: "proj-msg:m_mdx_relay:mdx:0",
                    source: "<vela-js>\nconst s = { pct: 50 }\n</vela-js>\n### Rollout Estimator\n<Slider value={s.pct} />",
                    mode: .mdx,
                    isClosed: true
                ),
            ]
        )
        #expect(ProjectsMessagesHelpers.relayPreviewSnippet(for: mdxRelay) == "Rollout Estimator")

        let artRelay = ProjectMessage(
            id: "m_art_relay",
            projectSlug: "apollo",
            target: "channel",
            author: .thread(threadId: "thr_active", threadTitle: "Active"),
            content: "```html\n<!doctype html><html><title>Launch Metrics</title></html>\n```",
            timestamp: 2_000,
            displaySegments: [
                .artifactCard(
                    id: "proj-msg:m_art_relay:art:0",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "proj-msg:m_art_relay:art:0",
                        kind: .html,
                        title: "Launch Metrics",
                        language: "html",
                        lineCount: 1,
                        byteLength: 60
                    )
                ),
            ]
        )
        #expect(ProjectsMessagesHelpers.relayPreviewSnippet(for: artRelay) == "Launch Metrics")

        let legacyRelay = ProjectMessage(
            id: "m_leg_relay",
            projectSlug: "apollo",
            target: "channel",
            author: .thread(threadId: "thr_active", threadTitle: "Active"),
            content: "# `Summary` **ready**",
            timestamp: 3_000
        )
        #expect(ProjectsMessagesHelpers.relayPreviewSnippet(for: legacyRelay) == "Summary ready")

        // Multi-line JSX opening tags (e.g. `<Card\n  title="..."\n>`) are skipped cleanly
        let multilineJsxRelay = ProjectMessage(
            id: "m_multiline_jsx",
            projectSlug: "apollo",
            target: "thr_active",
            author: .coordinator(threadId: "main_1"),
            content: "<Card\n  title=\"Rollout\"\n  tone=\"info\"\n>\n### Deployment Plan",
            timestamp: 4_000,
            displaySegments: [
                .mdx(
                    id: "proj-msg:m_multiline_jsx:mdx:0",
                    source: "<Card\n  title=\"Rollout\"\n  tone=\"info\"\n>\n### Deployment Plan",
                    mode: .mdx,
                    isClosed: true
                ),
            ]
        )
        #expect(ProjectsMessagesHelpers.relayPreviewSnippet(for: multilineJsxRelay) == "Deployment Plan")
    }

    @Test("activeMainInlineCardIds isolates Messages vs Session Chat vs Empty Starter/Terminal, scopedIntelligentUiBlockId includes messageId, and ProjectThreadRefreshScoping blocks stale writes")
    func activeMainInlineCardIdsBlockIdScopingAndThreadRefreshGuards() {
        let msgWithInlineProposal = ProjectMessage(
            id: "m_prop",
            projectSlug: "apollo",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Proposal",
            timestamp: 1_000,
            displaySegments: [
                .projectInline(
                    id: "proj:m_prop:0",
                    inline: .proposeThreadsCard(
                        proposalId: "prop_msg",
                        projectSlug: "apollo",
                        title: "From Messages",
                        status: .pending,
                        items: [CanonicalProjectThreadProposalItem(itemId: "i1", title: "T1", prompt: "P1")]
                    )
                ),
            ]
        )
        let sessionCards = ProjectInlineCardIds(proposalIds: ["prop_sess"], p2pRequestIds: ["p2p_sess"])

        // Messages mode computes directly from channelMessages and ignores sessionInlineCardIds (immune to terminal wake/handoff)
        #expect(
            ProjectsMessagesHelpers.activeMainInlineCardIds(
                isMessagesMode: true,
                hasMainTerminal: false,
                isTerminalStage: false,
                channelMessages: [msgWithInlineProposal],
                sessionInlineCardIds: sessionCards
            ) == ProjectInlineCardIds(proposalIds: ["prop_msg"], p2pRequestIds: [])
        )

        // Session Chat mode uses sessionInlineCardIds reported by ChatStageView
        #expect(
            ProjectsMessagesHelpers.activeMainInlineCardIds(
                isMessagesMode: false,
                hasMainTerminal: true,
                isTerminalStage: false,
                channelMessages: [msgWithInlineProposal],
                sessionInlineCardIds: sessionCards
            ) == sessionCards
        )

        // Empty Starter (no mainTerminal) or live Terminal stage returns empty so dock cards never vanish
        #expect(
            ProjectsMessagesHelpers.activeMainInlineCardIds(
                isMessagesMode: false,
                hasMainTerminal: false,
                isTerminalStage: false,
                channelMessages: [msgWithInlineProposal],
                sessionInlineCardIds: sessionCards
            ) == ProjectInlineCardIds()
        )
        #expect(
            ProjectsMessagesHelpers.activeMainInlineCardIds(
                isMessagesMode: false,
                hasMainTerminal: true,
                isTerminalStage: true,
                channelMessages: [msgWithInlineProposal],
                sessionInlineCardIds: sessionCards
            ) == ProjectInlineCardIds()
        )

        // Intelligent UI blockId always scopes to messageId without duplicating when already present
        #expect(
            ProjectsMessagesHelpers.scopedIntelligentUiBlockId(
                segmentId: "proj-msg:m_42:mdx:0",
                messageId: "m_42"
            ) == "proj-msg:m_42:mdx:0"
        )
        #expect(
            ProjectsMessagesHelpers.scopedIntelligentUiBlockId(
                segmentId: "mdx:0",
                messageId: "m_42"
            ) == "m_42::mdx:0"
        )

        // ProjectThreadRefreshScoping blocks cancelled, superseded-generation, and wrong-thread mutations
        let keyA = ProjectThreadRefreshScoping.threadKey(projectSlug: "apollo", threadId: "thr_a")
        let keyB = ProjectThreadRefreshScoping.threadKey(projectSlug: "apollo", threadId: "thr_b")
        #expect(
            ProjectThreadRefreshScoping.shouldApplyReadResult(
                isCancelled: false,
                requestGeneration: 3,
                currentGeneration: 3,
                expectedKey: keyA,
                activeKey: keyA
            )
        )
        #expect(
            !ProjectThreadRefreshScoping.shouldApplyReadResult(
                isCancelled: true,
                requestGeneration: 3,
                currentGeneration: 3,
                expectedKey: keyA,
                activeKey: keyA
            )
        )
        #expect(
            !ProjectThreadRefreshScoping.shouldApplyReadResult(
                isCancelled: false,
                requestGeneration: 2,
                currentGeneration: 3,
                expectedKey: keyA,
                activeKey: keyA
            )
        )
        #expect(
            !ProjectThreadRefreshScoping.shouldApplyReadResult(
                isCancelled: false,
                requestGeneration: 3,
                currentGeneration: 3,
                expectedKey: keyA,
                activeKey: keyB
            )
        )
        #expect(ProjectThreadRefreshScoping.shouldApplyThreadMutation(expectedKey: keyA, activeKey: keyA))
        #expect(!ProjectThreadRefreshScoping.shouldApplyThreadMutation(expectedKey: keyA, activeKey: keyB))

        let fallback = [ChatMessage(id: "c1", sessionId: "t-a", role: .assistant, text: "Hi", createdAt: "2026-12-30T00:00:00Z")]
        #expect(
            ProjectThreadRefreshScoping.scopedFallbackMessages(fallback, messagesThreadId: "thr_a", activeThreadId: "thr_a")
                == fallback
        )
        #expect(
            ProjectThreadRefreshScoping.scopedFallbackMessages(fallback, messagesThreadId: "thr_a", activeThreadId: "thr_b")
                .isEmpty
        )
    }

    @Test("ProjectIntelligentUiSendQueue preserves FIFO order, trims whitespace, enforces maxBytes/maxQueued, and clears on context switch")
    func intelligentUiSendQueueFifoBoundsAndClear() {
        var queue = ProjectIntelligentUiSendQueue()
        #expect(queue.isEmpty)
        #expect(queue.popNext() == nil)

        // Blank/whitespace input is ignored cleanly
        #expect(queue.enqueue("   \n\t  ", maxBytes: 128) == .ignoredEmpty)
        #expect(queue.isEmpty)

        // Oversized UTF-8 payloads are rejected without mutating queue
        #expect(queue.enqueue("abcdef", maxBytes: 5) == .rejectedTooLarge)
        #expect(queue.enqueue("你好", maxBytes: 5) == .rejectedTooLarge) // 6 UTF-8 bytes > 5
        #expect(queue.isEmpty)

        // Valid inputs trim surrounding whitespace and queue in FIFO order up to maxQueued
        #expect(queue.enqueue("  first action  ", maxBytes: 128, maxQueued: 2) == .enqueued(count: 1))
        #expect(queue.enqueue("\nsecond action\n", maxBytes: 128, maxQueued: 2) == .enqueued(count: 2))
        #expect(queue.count == 2)
        #expect(!queue.isEmpty)

        // Saturation returns .droppedFull loudly instead of silently overwriting
        #expect(queue.enqueue("third action", maxBytes: 128, maxQueued: 2) == .droppedFull)
        #expect(queue.count == 2)

        // FIFO drain order
        #expect(queue.popNext() == "first action")
        #expect(queue.count == 1)
        #expect(queue.enqueue("third action", maxBytes: 128, maxQueued: 2) == .enqueued(count: 2))
        #expect(queue.popNext() == "second action")
        #expect(queue.popNext() == "third action")
        #expect(queue.popNext() == nil)
        #expect(queue.isEmpty)

        // Context switch clear drops queued actions cleanly
        #expect(queue.enqueue("stale thread action", maxBytes: 128) == .enqueued(count: 1))
        queue.clear()
        #expect(queue.isEmpty)
        #expect(queue.popNext() == nil)
    }

    @Test("proposalSummaryText prefers explicit description, strips raw Markdown prompts before ## sections, and decodes optional description on wire models")
    func proposalSummaryAndDescriptionParity() throws {
        let rawEn = "Refresh `glows777/vela-website` (**velab.si**) copy for `desktop-v0.17.3`. ## Scope & Rules 1. Inspect `src/i18n/ui.ts`."
        let strippedEn = ProjectsMessagesHelpers.stripProposalMarkdownToPlainExcerpt(rawEn)
        #expect(strippedEn == "Refresh glows777/vela-website (velab.si) copy for desktop-v0.17.3.")
        #expect(!strippedEn.contains("`"))
        #expect(!strippedEn.contains("## Scope"))

        let rawZh = "按 `/tmp/health-check-runbook.md` 做一次周度体检，覆盖 `v0.15–v0.17.3`。 ## 执行边界 - 只读核查。"
        let strippedZh = ProjectsMessagesHelpers.stripProposalMarkdownToPlainExcerpt(rawZh)
        #expect(strippedZh == "按 /tmp/health-check-runbook.md 做一次周度体检，覆盖 v0.15–v0.17.3。")

        // Explicit description takes precedence over raw prompt
        #expect(
            ProjectsMessagesHelpers.proposalSummaryText(
                description: "Clean one-line summary for human review.",
                prompt: rawEn
            ) == "Clean one-line summary for human review."
        )
        // Missing description falls back cleanly to stripped prompt excerpt
        #expect(
            ProjectsMessagesHelpers.proposalSummaryText(description: nil, prompt: rawEn) == strippedEn
        )
        #expect(ProjectsMessagesHelpers.proposalSummaryText(description: "   ", prompt: "   ") == nil)

        // Wire model decodes optional description while remaining backward compatible when omitted
        let json = """
        [
          {
            "id": "pitem_1",
            "title": "Website copy",
            "description": "Refresh en/zh/ja copy",
            "prompt": "Full brief",
            "status": "pending"
          },
          {
            "id": "pitem_2",
            "title": "Legacy item",
            "prompt": "Prompt only",
            "status": "started",
            "threadId": "thr_2"
          }
        ]
        """
        let decoded = try JSONDecoder().decode([ProjectThreadProposalItem].self, from: Data(json.utf8))
        #expect(decoded.count == 2)
        #expect(decoded[0].description == "Refresh en/zh/ja copy")
        #expect(decoded[1].description == nil)
    }

    @Test("coalesceInlineThreadPillSegmentsWithTokens fixes bold/bulleted/heading/table pills, scopes nonce tokens, validates raster images & readAttachmentImage RPC")
    func inlineThreadPillsRasterImagesAndCompactOutputs() throws {
        // 1. Bold + bulleted inline thread pills coalesce cleanly without raw ** or broken list boundaries
        let segments: [CanonicalTurnRenderSegment] = [
            .prose(id: "p0", markdown: "- **已立刻建单**：[#1433](https://github.com/glows777/Vela/issues/1433) → **", hasMath: nil),
            .projectInline(id: "i0", inline: .threadPill(threadId: "thr_1433", label: "Fix a|b", status: "working", raw: "[[thread:thr_1433|Fix a|b]]")),
            .prose(id: "p1", markdown: "**（与手上 3 条线程零文件冲突）", hasMath: nil),
            .projectInline(id: "i1", inline: .threadPill(threadId: "thr_next", label: "Next", status: "done", raw: "[[thread:thr_next]]")),
            .prose(id: "p2", markdown: "-", hasMath: nil),
            .projectInline(id: "i2", inline: .threadPill(threadId: "thr_bullet", label: "Second", status: "working", raw: "[[thread:thr_bullet]]")),
        ]
        let coalesced = ProjectsMessagesHelpers.coalesceInlineThreadPillSegmentsWithTokens(segments) { id, label, _ in
            (label: label ?? id, glyph: "●")
        }
        #expect(coalesced.segments.count == 1)
        #expect(coalesced.allowedThreadPillTokens.count == 3)
        #expect(coalesced.allowedThreadPillTokens["vela-thread-pill:thr_evil"] == nil)
        if case .prose(_, let md, _) = coalesced.segments[0] {
            #expect(!md.contains("→ **"))
            #expect(!md.contains("**（与手上"))
            #expect(md.contains("Fix a\\|b ›]("))
            #expect(md.contains("\n- [● Second ›]("))
        } else {
            Issue.record("Expected coalesced .prose segment")
        }

        // 2. Heading pill followed by body & paragraph breaks stay separated
        let headingSegments: [CanonicalTurnRenderSegment] = [
            .prose(id: "h0", markdown: "##", hasMath: nil),
            .projectInline(id: "hp0", inline: .threadPill(threadId: "thr_h", label: "Heading", status: "working", raw: "[[thread:thr_h]]")),
            .prose(id: "h1", markdown: "Body paragraph here.", hasMath: nil),
        ]
        let headingOut = ProjectsMessagesHelpers.coalesceInlineThreadPillSegmentsWithTokens(headingSegments) { id, label, _ in
            (label: label ?? id, glyph: "●")
        }
        if case .prose(_, let md, _) = headingOut.segments[0] {
            #expect(md.contains("\nBody paragraph here."))
        } else {
            Issue.record("Expected heading coalesced .prose segment")
        }

        // 3. Standalone pill-only segment stays .projectInline(.threadPill) for full capsule rendering
        let standalone: [CanonicalTurnRenderSegment] = [
            .projectInline(id: "solo", inline: .threadPill(threadId: "thr_solo", label: "Solo", status: "working", raw: "[[thread:thr_solo]]"))
        ]
        let standaloneOut = ProjectsMessagesHelpers.coalesceInlineThreadPillSegmentsWithTokens(standalone) { id, label, _ in
            (label: label ?? id, glyph: "●")
        }
        #expect(standaloneOut.segments.count == 1)
        #expect(standaloneOut.allowedThreadPillTokens.isEmpty)
        if case .projectInline(_, .threadPill(let id, _, _, _)) = standaloneOut.segments[0] {
            #expect(id == "thr_solo")
        } else {
            Issue.record("Expected standalone .threadPill to remain untouched")
        }

        // 4. Raster image classification (segment-level traversal + strict herdr-core/files shape) & host hint
        let validImg = ProjectAttachedOutput(
            kind: .file,
            label: "image.png",
            pathOrUrl: "/Users/dev/.local/state/herdr-core/default/files/t1nv/image-6.png"
        )
        let doubleDotFilenameImg = ProjectAttachedOutput(
            kind: .file,
            label: "v1..v2.png",
            pathOrUrl: "/Users/dev/.local/state/herdr-core/default/files/t1nv/v1..v2.png"
        )
        let nonHerdrPathImg = ProjectAttachedOutput(
            kind: .file,
            label: "a.png",
            pathOrUrl: "docs/herdr-core/files/a.png"
        )
        let badTraversalImg = ProjectAttachedOutput(
            kind: .file,
            label: "evil.png",
            pathOrUrl: "/Users/dev/.local/state/herdr-core/default/files/t1nv/../../secret.png"
        )
        let nonImageFile = ProjectAttachedOutput(
            kind: .file,
            label: "README.md",
            pathOrUrl: "/Users/dev/.local/state/herdr-core/default/files/t1nv/README.md"
        )
        let urlOutput = ProjectAttachedOutput(
            kind: .url,
            label: "Issue #1433",
            pathOrUrl: "https://github.com/glows777/Vela/issues/1433"
        )
        #expect(ProjectsMessagesHelpers.isPreviewableRasterImageOutput(validImg) == true)
        #expect(ProjectsMessagesHelpers.isPreviewableRasterImageOutput(doubleDotFilenameImg) == true)
        #expect(ProjectsMessagesHelpers.isPreviewableRasterImageOutput(nonHerdrPathImg) == false)
        #expect(ProjectsMessagesHelpers.isPreviewableRasterImageOutput(badTraversalImg) == false)
        #expect(ProjectsMessagesHelpers.isPreviewableRasterImageOutput(nonImageFile) == false)
        #expect(ProjectsMessagesHelpers.isPreviewableRasterImageOutput(urlOutput) == false)
        #expect(ProjectsMessagesHelpers.compactOutputHostLabel(for: urlOutput) == "github.com")
        #expect(ProjectsMessagesHelpers.compactOutputHostLabel(for: nonImageFile) == nil)

        // 5. HerdrScopeRequest.readAttachmentImage wire encoding matches bridge contract
        let reqData = try JSONEncoder().encode(
            HerdrScopeRequest.readAttachmentImage(
                terminal: "local/t1nv",
                path: validImg.pathOrUrl,
                thumbnail: true
            )
        )
        let reqObj = try #require(try JSONSerialization.jsonObject(with: reqData) as? [String: Any])
        #expect(reqObj["method"] as? String == "readAttachmentImage")
        #expect(reqObj["terminal"] as? String == "local/t1nv")
        #expect(reqObj["path"] as? String == validImg.pathOrUrl)
        #expect(reqObj["thumbnail"] as? Bool == true)
    }
}
