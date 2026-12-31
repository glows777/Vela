import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Client Projection Performance Benchmark")
struct ClientProjectionBenchmarkTests {
    private static func makeHostProjectedWorkload() -> (
        transcript: HerdrTranscriptState<ChatMessage>,
        projectMessages: [ProjectMessage],
        approvals: [(prev: HerdrApprovalSnapshot, next: HerdrApprovalSnapshot)],
        snapshot: HerdrSnapshot,
        activeSubagents: HerdrActiveSubagentsState,
        sidechain: HerdrSubagentTranscriptResult
    ) {
        var turns: [CanonicalTurn] = []
        var messages: [ChatMessage] = []
        var hostSubagents: [HerdrSubagentItem] = []
        let baseTs = "2026-12-31T10:00:00.000Z"

        for i in 0..<30 {
            let userMsg = ChatMessage(
                id: "u-\(i)",
                sessionId: "t-bench",
                role: .user,
                text: "Implement slice \(i) and check metrics",
                createdAt: baseTs
            )
            messages.append(userMsg)
            turns.append(
                CanonicalTurn(
                    id: userMsg.id,
                    message: userMsg,
                    mergedMessageIds: [userMsg.id],
                    segments: [],
                    displayText: userMsg.text,
                    plainPreview: userMsg.text
                )
            )

            let htmlBlock = (0..<25).map { "<div class=\"row\" data-id=\"\($0)\">Metric \($0): <strong>\(i * 10 + $0)ms</strong></div>" }.joined(separator: "\n")
            let editTool = MessageToolCall(id: "edit-\(i)", name: "edit_file", status: .done)
            let patchTool = MessageToolCall(id: "patch-\(i)", name: "apply_patch", status: .done)
            var tools: [MessageToolCall] = [editTool, patchTool]
            var stepItems: [CanonicalStepItem] = [
                .thought(id: "th-\(i)", text: "Analyzing module \(i)"),
                .tool(id: "tool:edit-\(i)", tool: editTool),
                .tool(id: "tool:patch-\(i)", tool: patchTool),
            ]
            var askCards: [CanonicalAskCard] = []

            if i % 3 == 0 {
                let askTool = MessageToolCall(id: "ask-\(i)", name: "AskUserQuestion", status: .done)
                tools.append(askTool)
                stepItems.append(.tool(id: "tool:ask-\(i)", tool: askTool))
                askCards.append(
                    CanonicalAskCard(
                        id: "ask-\(i)",
                        toolName: "AskUserQuestion",
                        state: .answered,
                        rows: [
                            CanonicalAskCardQuestionRow(
                                question: CanonicalAskCardQuestion(
                                    question: "Approve slice \(i)?",
                                    header: "Scope",
                                    options: [
                                        CanonicalAskCardOption(label: "Ship, fast (Recommended)", displayLabel: "Ship, fast", recommended: true, description: "Default"),
                                        CanonicalAskCardOption(label: "Hold", displayLabel: "Hold", recommended: false),
                                    ],
                                    multiSelect: true
                                ),
                                selected: ["Ship, fast (Recommended)"],
                                custom: ""
                            )
                        ]
                    )
                )
            }

            if i % 3 == 1 {
                let subTool = MessageToolCall(id: "sub-\(i)", name: "invoke_subagent", durationMs: 2_400, status: .done)
                tools.append(subTool)
                stepItems.append(.tool(id: "tool:sub-\(i)", tool: subTool))
                hostSubagents.append(
                    HerdrSubagentItem(
                        id: "tool:sub-\(i)",
                        toolUseId: "sub-\(i)",
                        title: "Audit module \(i)",
                        agentKind: "reviewer",
                        status: .done,
                        prompt: "Check edge cases in module \(i)",
                        output: "Checked module \(i): PASS",
                        startedAtMs: 1_767_175_200_000,
                        durationMs: 2_400
                    )
                )
            }

            let assistantMsg = ChatMessage(
                id: "a-\(i)",
                sessionId: "t-bench",
                role: .assistant,
                text: "Completed iteration \(i)",
                createdAt: baseTs,
                tools: tools
            )
            messages.append(assistantMsg)
            let group = CanonicalTurnStepGroup(
                id: "a-\(i):steps:0",
                items: stepItems,
                thoughtCount: 1,
                commandCount: tools.count,
                runningCount: 0,
                errorCount: 0,
                summaryLabel: "Thought · \(tools.count) commands",
                askCards: askCards.isEmpty ? nil : askCards
            )
            let turnChanges = CanonicalTurnChangesSummary(
                files: [
                    CanonicalTurnChangedFile(
                        path: "/workspace/repo/src/module\(i).ts",
                        displayRel: "src/module\(i).ts",
                        displayDir: "src",
                        displayBase: "module\(i).ts",
                        added: 3,
                        removed: 2,
                        hunks: [
                            CanonicalTurnEditHunk(
                                id: "edit-\(i):single",
                                filePath: "/workspace/repo/src/module\(i).ts",
                                previewLines: [
                                    CanonicalTurnDiffLine(kind: .remove, text: "export const v = \(i)"),
                                    CanonicalTurnDiffLine(kind: .add, text: "export const v = \(i + 1)"),
                                    CanonicalTurnDiffLine(kind: .context, text: "export const a = 1"),
                                    CanonicalTurnDiffLine(kind: .remove, text: "export const b = 2"),
                                    CanonicalTurnDiffLine(kind: .add, text: "export const b = 20"),
                                    CanonicalTurnDiffLine(kind: .add, text: "export const d = 40"),
                                    CanonicalTurnDiffLine(kind: .context, text: "export const c = 3"),
                                ]
                            )
                        ]
                    ),
                    CanonicalTurnChangedFile(
                        path: "/workspace/repo/src/helper\(i).ts",
                        displayRel: "src/helper\(i).ts",
                        displayDir: "src",
                        displayBase: "helper\(i).ts",
                        added: 2,
                        removed: 1,
                        hunks: [
                            CanonicalTurnEditHunk(
                                id: "patch-\(i):patch-0",
                                filePath: "/workspace/repo/src/helper\(i).ts",
                                previewLines: [
                                    CanonicalTurnDiffLine(kind: .context, text: "const x = \(i)"),
                                    CanonicalTurnDiffLine(kind: .remove, text: "const y = 1"),
                                    CanonicalTurnDiffLine(kind: .add, text: "const y = 2"),
                                    CanonicalTurnDiffLine(kind: .add, text: "const z = 3"),
                                ]
                            )
                        ]
                    ),
                ],
                totalAdded: 5,
                totalRemoved: 3
            )
            turns.append(
                CanonicalTurn(
                    id: assistantMsg.id,
                    message: assistantMsg,
                    mergedMessageIds: [assistantMsg.id],
                    segments: [.steps(id: group.id, group: group)],
                    displaySegments: [
                        .prose(
                            id: "a-\(i):md:1:prose:0",
                            markdown: "Completed iteration **\(i)** with latency $L_\(i) = 12.4\\text{ms}$ and budget \\$5 to \\$10.\nSee ![chart](https://example.com/chart-\(i).png) and ignored local.",
                            hasMath: true
                        ),
                        .artifactCard(
                            id: "a-\(i):md:1:art:0",
                            card: CanonicalDisplayArtifactCard(
                                artifactId: "a-\(i):md:1:art:0",
                                kind: .html,
                                title: "Dashboard \(i)",
                                language: "html",
                                lineCount: 30,
                                byteLength: 2_200,
                                inlineSource: htmlBlock
                            )
                        ),
                    ],
                    plainPreview: "Completed iteration \(i)",
                    turnChanges: turnChanges
                )
            )
        }

        for i in 0..<10 {
            let isCompact = i % 2 == 0
            let sysMsg = ChatMessage(
                id: isCompact ? "sys-compact-\(i)" : "herdr-slash-echo:\(i):cost",
                sessionId: "t-bench",
                role: .system,
                text: isCompact ? "Context compacted\n\nSummarized turns 0..\(i * 3)." : "/cost\n\nTotal cost: $0.1\(i)",
                createdAt: baseTs
            )
            messages.append(sysMsg)
            turns.append(
                CanonicalTurn(
                    id: sysMsg.id,
                    message: sysMsg,
                    mergedMessageIds: [sysMsg.id],
                    segments: [],
                    systemNotice: isCompact
                        ? .compacted(summary: "Summarized turns 0..\(i * 3).")
                        : .commandEcho(command: "/cost", output: "Total cost: $0.1\(i)", isEphemeral: true)
                )
            )
        }

        let transcript = HerdrTranscriptState<ChatMessage>(
            terminal: "t-bench",
            binding: .file(engine: "claude", sessionId: "s-bench", source: "label"),
            messages: messages,
            canonicalTurns: turns,
            hasEarlier: false,
            totalLines: messages.count,
            chatBusyUntilMs: 1_767_175_800_000,
            subagents: hostSubagents
        )

        let projectMessages: [ProjectMessage] = (0..<40).map { i in
            ProjectMessage(
                id: "pmsg-\(i)",
                projectSlug: "vela",
                target: "channel",
                author: .coordinator(threadId: nil),
                content: "Update #\(i)",
                timestamp: 1_767_000_000_000 + i * 1_000,
                displaySegments: [
                    .prose(id: "pmsg-\(i):prose:0", markdown: "Update **#\(i)** on ", hasMath: nil),
                    .projectInline(
                        id: "pmsg-\(i):proj:0",
                        inline: .threadPill(threadId: "thr_\(i)", label: "Worker \(i)", status: "working", raw: "[[thread:thr_\(i)|Worker \(i)]]")
                    ),
                    .prose(id: "pmsg-\(i):prose:1", markdown: ": verified ![ok](https://example.com/p\(i).png) with zero regressions.", hasMath: nil),
                ]
            )
        }

        let longCmd = (0..<20).map { "git diff --stat apps/desktop/src/module_\($0).ts" }.joined(separator: "\n")
        let formattedCmd = "⋯\n" + longCmd
        let approvals: [(HerdrApprovalSnapshot, HerdrApprovalSnapshot)] = (0..<10).map { i in
            let mergedParsed = HerdrParsedApproval(
                kind: .permission,
                mode: .numbered,
                title: "Select model \(i)",
                screen: "",
                options: [
                    HerdrApprovalOption(label: "Sonnet", keys: ["1"], number: "1", selected: false),
                    HerdrApprovalOption(label: "Opus", keys: ["2"], number: "2", selected: false),
                    HerdrApprovalOption(label: "Haiku", keys: ["3"], number: "3", selected: true),
                    HerdrApprovalOption(label: "Codex", keys: ["4"], number: "4", selected: false),
                ],
                context: HerdrApprovalContext(
                    title: "Bash",
                    detail: ["Run check"],
                    command: longCmd,
                    formattedCommand: formattedCmd,
                    commandDisplayRows: 21,
                    notes: [],
                    clipped: true
                )
            )
            let snap = HerdrApprovalSnapshot(
                address: "t-bench",
                foregroundPid: 100,
                turn: i,
                statusKind: .permission,
                parsed: mergedParsed,
                observedAtMs: 1_100,
                promptKey: "pk-\(i)",
                askIdentityKey: "ask-\(i)"
            )
            return (snap, snap)
        }

        let childTerm = HerdrTerminal(
            address: "t-child-1",
            engine: "codex",
            title: "Subagent Worker",
            state: "live",
            parent: "t-bench",
            status: HerdrStatus(state: "working", app: "codex")
        )
        let snapshot = HerdrSnapshot(connection: .connected, terminals: [childTerm])
        let activeSubagents = HerdrActiveSubagentsState(
            count: 2,
            entries: [
                HerdrActiveSubagentEntry(id: "bg-1", kind: .claudeBg, callId: "sub-1", description: "Audit module 1", launchedAtMs: 1_767_000_000_000),
                HerdrActiveSubagentEntry(id: "tm-1", kind: .claudeTeammate, name: "verifier", description: "Verify build", launchedAtMs: 1_767_000_001_000),
            ],
            checkedAtMs: 1_767_000_005_000
        )
        let sidechain = HerdrSubagentTranscriptResult(
            status: .ready,
            toolUseId: "sub-1",
            engine: "claude",
            agentType: "reviewer",
            finished: true,
            messages: Array(messages.prefix(20)),
            canonicalTurns: Array(turns.prefix(20)),
            totalLines: 20,
            hasEarlier: false,
            toolCallCount: 24,
            copyText: "Task:\nImplement slice 0\n\n[edit_file] src/module0.ts"
        )

        return (transcript, projectMessages, approvals, snapshot, activeSubagents, sidechain)
    }

    @Test("Host-projected transcript + project stream consumes wire projections with low client CPU")
    func measureHostProjectedClientProjection() {
        let w = Self.makeHostProjectedWorkload()
        let turns = w.transcript.canonicalTurns ?? []
        let now = Date(timeIntervalSince1970: 1_767_175_210)
        let iterations = 50
        let clock = ContinuousClock()
        var sink = 0

        // Warmup
        for _ in 0..<5 {
            for turn in turns where turn.message.role == .assistant {
                for seg in turn.renderSegments {
                    if case .prose(let id, let md, let hasMath) = seg {
                        sink &+= SafeMarkdownGuard.prepareHostProse(md, hasMath: hasMath ?? false, baseId: id).count
                    }
                }
                sink &+= turn.turnChanges?.files.count ?? 0
            }
        }

        // 1. Host-projected Markdown + Artifact cards (transcript + project stream)
        let mdStart = clock.now
        for _ in 0..<iterations {
            for turn in turns where turn.message.role == .assistant {
                for seg in turn.renderSegments {
                    switch seg {
                    case .prose(let id, let md, let hasMath):
                        sink &+= SafeMarkdownGuard.prepareHostProse(md, hasMath: hasMath ?? false, baseId: id).count
                    case .artifactCard:
                        sink &+= 1
                    default:
                        break
                    }
                }
            }
            for pm in w.projectMessages {
                for seg in pm.displaySegments ?? [] {
                    if case .prose(let id, let md, let hasMath) = seg {
                        sink &+= SafeMarkdownGuard.prepareHostProse(md, hasMath: hasMath ?? false, baseId: id).count
                    }
                }
            }
        }
        let mdMs = Double((clock.now - mdStart).components.attoseconds) / 1e15 + Double((clock.now - mdStart).components.seconds) * 1000.0

        // 2. Host-projected Turn Changes + diff preview lines + relative display path
        let tcStart = clock.now
        for _ in 0..<iterations {
            for turn in turns where turn.message.role == .assistant {
                guard let summary = turn.turnChanges else { continue }
                for file in summary.files {
                    sink &+= (file.displayBase?.count ?? 0)
                    for hunk in file.hunks {
                        sink &+= hunk.previewLines.count
                    }
                }
            }
        }
        let tcMs = Double((clock.now - tcStart).components.attoseconds) / 1e15 + Double((clock.now - tcStart).components.seconds) * 1000.0

        // 3. Host-projected Ask cards + System notices
        let parityStart = clock.now
        for _ in 0..<iterations {
            for turn in turns {
                if let notice = turn.systemNotice {
                    switch notice {
                    case .compacted(let summary): sink &+= summary.count
                    case .commandEcho(let cmd, _, _): sink &+= cmd.count
                    }
                }
                for seg in turn.segments {
                    if case .steps(_, let group) = seg, let cards = group.askCards {
                        for card in cards { sink &+= card.rows.count }
                    }
                }
            }
        }
        let parityMs = Double((clock.now - parityStart).components.attoseconds) / 1e15 + Double((clock.now - parityStart).components.seconds) * 1000.0

        // 4. Host-projected Subagents live overlay + sidechain toolCallCount/copyText
        let subStart = clock.now
        for _ in 0..<iterations {
            let items = HerdrSubagentProjection.resolveLiveSubagents(
                transcriptSubagents: w.transcript.subagents ?? [],
                isWorking: true,
                snapshot: w.snapshot,
                parentAddress: "t-bench",
                activeSubagents: w.activeSubagents
            )
            sink &+= items.count
            sink &+= w.sidechain.toolCallCount ?? 0
            sink &+= w.sidechain.copyText?.count ?? 0
        }
        let subMs = Double((clock.now - subStart).components.attoseconds) / 1e15 + Double((clock.now - subStart).components.seconds) * 1000.0

        // 5. Host-projected Approval askIdentityKey + formattedCommand + O(1) ChatBusy deadline
        let appStart = clock.now
        for _ in 0..<iterations {
            if HerdrApprovalHelpers.isChatBusy(chatBusyUntilMs: w.transcript.chatBusyUntilMs, now: now) { sink &+= 1 }
            for (prev, next) in w.approvals {
                if HerdrApprovalHelpers.isSameAskPrompt(prev, next) { sink &+= 1 }
                if let ctx = next.parsed.context, let cmd = HerdrApprovalHelpers.formattedCommand(for: ctx) {
                    sink &+= cmd.rows
                }
            }
        }
        let appMs = Double((clock.now - appStart).components.attoseconds) / 1e15 + Double((clock.now - appStart).components.seconds) * 1000.0

        let totalMs = mdMs + tcMs + parityMs + subMs + appMs
        print(
            String(
                format: "BENCHMARK_AFTER (%d iters): total=%.2fms (%.3fms/pass) | markdown+artifacts=%.2fms | turnChanges=%.2fms | ask+notices=%.2fms | subagents=%.2fms | approvals+chatBusy=%.2fms | sink=%d",
                iterations, totalMs, totalMs / Double(iterations), mdMs, tcMs, parityMs, subMs, appMs, sink
            )
        )
        #expect(sink > 0)
        // Regression guard: 50 full 60-turn + 40-project-message passes must finish well under 500ms even in debug.
        #expect(totalMs < 500.0)
    }
}
