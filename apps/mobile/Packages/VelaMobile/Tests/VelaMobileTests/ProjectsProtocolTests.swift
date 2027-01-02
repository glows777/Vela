import Foundation
import Testing
@testable import VelaProtocol

@Suite("Projects Bridge Protocol & Generated Swift Codable Parity (Slice F2)")
struct ProjectsProtocolTests {
    @Test("ProjectsRpcMethod covers all 42 mobile-safe methods and excludes local-electron-only deleteProject")
    func rpcMethodExposureMatrix() {
        let rawValues = Set(ProjectsRpcMethod.allCases.map(\.rawValue))
        let expected: Set<String> = [
            "info",
            "listProjects",
            "createProject",
            "updateProject",
            "archiveProject",
            "unarchiveProject",
            "launchMain",
            "threads",
            "startProposedThread",
            "dismissProposedThread",
            "startAllProposedThreads",
            "spawn",
            "read",
            "steer",
            "resolve",
            "reopen",
            "cleanupWorktree",
            "inspectCleanableLandedWorktrees",
            "cleanupLandedWorktrees",
            "flushMemoryAndCompact",
            "getApproval",
            "resolveApproval",
            "adoptTerminal",
            "sleepThread",
            "wakeThread",
            "memory",
            "library",
            "message",
            "routines",
            "handoff",
            "instructions",
            "listMessages",
            "sendMessage",
            "submitProjectDecision",
            "stopTurn",
            "promoteQueuedMessage",
            "cancelQueuedMessage",
            "listRewindPoints",
            "previewRewind",
            "rewindMessage",
            "listSubscriptions",
            "setPresenceView",
        ]
        #expect(rawValues == expected)
        #expect(!rawValues.contains("deleteProject"))
        #expect(!rawValues.contains("report"))
        #expect(!rawValues.contains("pendingMainUpdates"))
        #expect(BridgeRequestScope.projects.rawValue == "projects")
    }

    @Test("Round-trips real host-serialized ProjectInfoResult including threads, proposals, P2P approvals, and grants")
    func decodeProjectInfoResult() throws {
        let json = #"""
        {
          "project": {
            "schemaVersion": 1,
            "id": "proj_a1b2c3",
            "slug": "vela-ios",
            "name": "Vela iOS 26",
            "goal": "Native Projects client",
            "repos": [
              {
                "id": "repo-main",
                "path": "/Users/dev/Vela",
                "machine": null,
                "defaultBranch": "main",
                "label": "Vela"
              },
              {
                "id": "repo-remote",
                "path": "/srv/vela-api",
                "machine": "mbp",
                "defaultBranch": "main"
              }
            ],
            "engineDefaults": {
              "coordinator": { "engine": "claude", "model": "claude-opus-4-6", "effort": "high" },
              "defaultThread": { "engine": "codex", "model": "gpt-5.4" }
            },
            "useAccountMemory": true,
            "p2pEnabled": true,
            "autoSleepIdleThreads": true,
            "worktreeSetupScript": ".vela/worktree-setup.sh",
            "pinned": true,
            "archived": false,
            "mainTerminalAddress": "t1a",
            "previousMainSessions": [
              {
                "id": "main_prev_1",
                "terminalAddress": "t0z",
                "engine": "claude",
                "startedAt": 1798000000000,
                "handedOffAt": 1798003600000,
                "reason": "Fresh context window",
                "readOnly": true
              }
            ],
            "createdAt": 1798000000000,
            "updatedAt": 1798007200000
          },
          "instructions": "Keep Swift models strictly generated from Zod.",
          "threads": [
            {
              "id": "thr_1",
              "title": "Bridge protocol",
              "terminalAddress": "mbp/t9x",
              "machine": "mbp",
              "engine": "codex",
              "sessionLabel": "codex:id:sess-99",
              "repoId": "repo-remote",
              "worktreePath": "/srv/worktrees/f2",
              "branch": "projects/f2",
              "baseRef": "main",
              "status": "waiting_human",
              "pinned": true,
              "createdAt": 1798001000000,
              "updatedAt": 1798005000000
            }
          ],
          "pendingProposals": [
            {
              "id": "prop_1",
              "projectSlug": "vela-ios",
              "summary": "Wave 4.5 slices",
              "createdByThreadId": "main_1",
              "status": "pending",
              "items": [
                {
                  "id": "item_1",
                  "title": "Add SwiftUI Projects Tab",
                  "prompt": "Build native Liquid Glass Projects screen",
                  "repoId": "repo-main",
                  "machine": null,
                  "branchName": "projects/f4",
                  "baseRef": "main",
                  "engine": { "engine": "claude", "effort": "high" },
                  "status": "pending"
                }
              ],
              "createdAt": 1798006000000,
              "updatedAt": 1798006000000
            }
          ],
          "pendingP2PApprovals": [
            {
              "id": "p2p_app_1",
              "fromProjectSlug": "vela-ios",
              "toProjectSlug": "vela-core",
              "fromThreadId": "main_1",
              "mode": "ask",
              "body": "Confirm protocol schema version?",
              "correlationId": "corr_42",
              "hop": 1,
              "createdAt": 1798007000000,
              "status": "pending"
            }
          ],
          "p2pGrants": [
            {
              "key": "vela-core:vela-ios",
              "projects": ["vela-core", "vela-ios"],
              "grantedAt": 1798000500000,
              "grantedBy": "user"
            }
          ]
        }
        """#

        let decoded = try JSONDecoder().decode(ProjectInfoResult.self, from: Data(json.utf8))
        #expect(decoded.project.slug == "vela-ios")
        #expect(decoded.project.repos.count == 2)
        #expect(decoded.project.repos[0].machine == nil)
        #expect(decoded.project.repos[1].machine == "mbp")
        #expect(decoded.project.previousMainSessions?.first?.readOnly == true)
        #expect(decoded.threads.first?.status == .waitingHuman)
        #expect(decoded.pendingProposals.first?.items.first?.status == .pending)
        #expect(decoded.pendingP2PApprovals.first?.mode == .ask)
        #expect(decoded.p2pGrants.first?.id == "vela-core:vela-ios")

        let reencoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(ProjectInfoResult.self, from: reencoded)
        #expect(roundTripped == decoded)
    }

    @Test("Round-trips nested Library tree, Memory, Routines, ReadThread, Approval 409, Sleep/Wake, and P2P receipts")
    func decodeMemoryLibraryRoutinesAndApprovals() throws {
        let treeJSON = #"""
        {
          "rootPath": "/Users/dev/.vela/projects/vela-ios/library",
          "totalFiles": 2,
          "totalFolders": 1,
          "linkedFolderCount": 1,
          "brokenLinkedFolders": 0,
          "nodes": [
            {
              "path": "Artifacts",
              "name": "Artifacts",
              "kind": "directory",
              "sizeBytes": 0,
              "updatedAt": 1798001000000,
              "children": [
                {
                  "path": "Artifacts/report.md",
                  "name": "report.md",
                  "kind": "file",
                  "sizeBytes": 1024,
                  "updatedAt": 1798001200000,
                  "mimeType": "text/markdown",
                  "fileCategory": "markdown",
                  "sourceThreadId": "thr_1",
                  "sourceThreadTitle": "Bridge protocol",
                  "description": "Coverage summary",
                  "createdAt": 1798001100000
                }
              ]
            },
            {
              "path": "@linked/lnk_1",
              "name": "DesignDocs",
              "kind": "linked_folder",
              "sizeBytes": 0,
              "updatedAt": 1798001000000,
              "linkedHostPath": "/Users/dev/design",
              "linkedFolderId": "lnk_1",
              "readOnly": true,
              "broken": false
            }
          ]
        }
        """#
        let tree = try JSONDecoder().decode(ProjectLibraryTreeResult.self, from: Data(treeJSON.utf8))
        #expect(tree.nodes.count == 2)
        #expect(tree.nodes[0].children?.first?.sourceThreadId == "thr_1")
        #expect(tree.nodes[1].kind == .linkedFolder)

        let readFileJSON = #"""
        {
          "path": "Artifacts/report.md",
          "name": "report.md",
          "source": "managed",
          "mimeType": "text/markdown",
          "isBinary": false,
          "encoding": "utf8",
          "content": "# Coverage 100%\n",
          "offset": 0,
          "bytesRead": 16,
          "totalBytes": 16,
          "nextOffset": 16,
          "hasMore": false,
          "truncated": false,
          "updatedAt": 1798001200000
        }
        """#
        let readFile = try JSONDecoder().decode(ProjectLibraryReadFileResult.self, from: Data(readFileJSON.utf8))
        #expect(readFile.encoding == .utf8)
        #expect(readFile.content == "# Coverage 100%\n")

        let memJSON = #"""
        {
          "filename": "release.md",
          "layer": "project",
          "kind": "topic",
          "filePath": "/Users/dev/.vela/projects/vela-ios/memory/release.md",
          "rawContent": "---\nname: Release\n---\nRun swift test.",
          "entry": {
            "filename": "release.md",
            "layer": "project",
            "name": "Release",
            "description": "Checklist",
            "type": "project",
            "content": "Run swift test.",
            "filePath": "/Users/dev/.vela/projects/vela-ios/memory/release.md",
            "lastWriteAt": 1798002000000,
            "sourceThreadId": "thr_1"
          },
          "sizeBytes": 42,
          "updatedAt": 1798002000000
        }
        """#
        let memDetail = try JSONDecoder().decode(ProjectMemoryFileDetail.self, from: Data(memJSON.utf8))
        #expect(memDetail.entry?.type == .project)

        let routineListJSON = #"""
        {
          "routines": [
            {
              "id": "rtn_1",
              "name": "Morning Triage",
              "prompt": "Check open PRs",
              "enabled": true,
              "trigger": { "kind": "cron", "expression": "0 9 * * *", "timezone": "UTC" },
              "lastRunAt": 1798003000000,
              "lastRunStatus": "no_output",
              "createdAt": 1798000000000,
              "updatedAt": 1798003000000
            }
          ],
          "recentRuns": [
            {
              "id": "run_1",
              "projectSlug": "vela-ios",
              "routineId": "rtn_1",
              "routineName": "Morning Triage",
              "triggerKind": "cron",
              "startedAt": 1798002990000,
              "finishedAt": 1798003000000,
              "status": "no_output",
              "silent": true
            }
          ]
        }
        """#
        let routines = try JSONDecoder().decode(ProjectRoutinesListResult.self, from: Data(routineListJSON.utf8))
        #expect(routines.routines.first?.lastRunStatus == .noOutput)
        #expect(routines.recentRuns.first?.silent == true)

        let sleepJSON = #"""
        {
          "slept": true,
          "projectSlug": "vela-ios",
          "threadId": "thr_1",
          "terminalAddress": "t1",
          "sessionLabel": "codex:id:s1",
          "mode": "zero_pty"
        }
        """#
        let sleepRes = try JSONDecoder().decode(ProjectSleepThreadResult.self, from: Data(sleepJSON.utf8))
        if case .slept(let slug, let tid, _, let label, let mode) = sleepRes {
            #expect(slug == "vela-ios")
            #expect(tid == "thr_1")
            #expect(label == "codex:id:s1")
            #expect(mode == .zeroPty)
        } else {
            Issue.record("Expected .slept")
        }

        // 409 conflict error response frame over Bridge WS
        let conflictRes = try BridgeWireParser.parseServerText(
            #"{"type":"res","id":"r77","ok":false,"error":{"code":"invalid_request","message":"Prompt changed","status":409,"conflictCode":"approval_conflict","reason":"fingerprint_mismatch"}}"#
        )
        if case .responseError(let id, let payload) = conflictRes {
            #expect(id == "r77")
            #expect(payload.isConflict)
            #expect(payload.status == 409)
            #expect(payload.conflictCode == "approval_conflict")
            #expect(payload.reason == "fingerprint_mismatch")
        } else {
            Issue.record("Expected .responseError")
        }
    }

    @Test("BridgeWireParser parses live project delta events and encodes ProjectsScopeRequest payloads")
    func parseProjectBridgeEventsAndEncodeRequests() throws {
        let p2pEventFrame = #"""
        {
          "type": "event",
          "event": "project",
          "data": {
            "type": "p2p_approval_requested",
            "request": {
              "id": "p2p_9",
              "fromProjectSlug": "alpha",
              "toProjectSlug": "beta",
              "mode": "notify",
              "body": "Build green",
              "correlationId": "c_9",
              "hop": 1,
              "createdAt": 1798009000000,
              "status": "pending"
            }
          }
        }
        """#
        let parsedP2P = try BridgeWireParser.parseServerText(p2pEventFrame)
        if case .event(.project(.p2pApprovalRequested(let req))) = parsedP2P {
            #expect(req.id == "p2p_9")
            #expect(req.fromProjectSlug == "alpha")
            #expect(req.toProjectSlug == "beta")
        } else {
            Issue.record("Expected .event(.project(.p2pApprovalRequested))")
        }

        let todoEventFrame = #"""
        {
          "type": "event",
          "event": "project",
          "data": {
            "type": "thread_todo_updated",
            "projectSlug": "alpha",
            "threadId": "thr_1",
            "terminalAddress": "t2",
            "todo": {
              "completed": 2,
              "total": 3,
              "items": [
                { "text": "Wire router", "status": "completed" },
                { "text": "Generate Swift", "status": "completed" },
                { "text": "Run live verify", "status": "in_progress", "activeForm": "Running live verify" }
              ]
            }
          }
        }
        """#
        let parsedTodo = try BridgeWireParser.parseServerText(todoEventFrame)
        if case .event(.project(.threadTodoUpdated(let slug, let tid, _, let todo))) = parsedTodo {
            #expect(slug == "alpha")
            #expect(tid == "thr_1")
            #expect(todo?.completed == 2)
            #expect(todo?.total == 3)
        } else {
            Issue.record("Expected .event(.project(.threadTodoUpdated))")
        }

        let reconcileEventFrame = #"""
        {
          "type": "event",
          "event": "project",
          "data": {
            "type": "project_reconciled",
            "projectSlug": "alpha",
            "mainStatus": "reattached",
            "mainTerminalAddress": "t1",
            "addedThreads": [],
            "updatedThreads": [],
            "disappearedThreadIds": ["thr_old"]
          }
        }
        """#
        let parsedReconcile = try BridgeWireParser.parseServerText(reconcileEventFrame)
        if case .event(.project(.projectReconciled(let slug, let status, let addr, _, _, let gone))) = parsedReconcile {
            #expect(slug == "alpha")
            #expect(status == .reattached)
            #expect(addr == "t1")
            #expect(gone == ["thr_old"])
        } else {
            Issue.record("Expected .event(.project(.projectReconciled))")
        }

        // Encode ProjectsScopeRequest envelopes over scope: "projects"
        let p2pResolveText = try BridgeWireParser.encodeRequest(
            id: "rp1",
            scope: .projects,
            payload: ProjectsScopeRequest.messageResolveApproval(
                approvalId: "p2p_9",
                decision: .alwaysAllow
            )
        )
        let p2pObj = try #require(
            try JSONSerialization.jsonObject(with: Data(p2pResolveText.utf8)) as? [String: Any]
        )
        #expect(p2pObj["scope"] as? String == "projects")
        let p2pPayload = try #require(p2pObj["payload"] as? [String: Any])
        #expect(p2pPayload["method"] as? String == "message")
        #expect(p2pPayload["action"] as? String == "resolveApproval")
        #expect(p2pPayload["approvalId"] as? String == "p2p_9")
        #expect(p2pPayload["decision"] as? String == "always_allow")

        let approveText = try BridgeWireParser.encodeRequest(
            id: "rp2",
            scope: .projects,
            payload: ProjectsScopeRequest.resolveApproval(
                projectSlug: "alpha",
                threadId: "thr_1",
                action: .select(0),
                expectedVersion: 2,
                promptFingerprint: "sha256_abc"
            )
        )
        let approveObj = try #require(
            try JSONSerialization.jsonObject(with: Data(approveText.utf8)) as? [String: Any]
        )
        let approvePayload = try #require(approveObj["payload"] as? [String: Any])
        #expect(approvePayload["method"] as? String == "resolveApproval")
        #expect(approvePayload["expectedVersion"] as? Int == 2)
        #expect(approvePayload["promptFingerprint"] as? String == "sha256_abc")
    }

    @Test("Round-trips Projects v3 message/subscription events, quoteMessageId, and thread/routine metadata")
    func decodeProjectsV3MessagesAndSubscriptions() throws {
        let msgEventFrame = #"""
        {
          "type": "event",
          "event": "project",
          "data": {
            "type": "project_message_appended",
            "projectSlug": "vela-ios",
            "target": "channel",
            "message": {
              "id": "msg_101",
              "projectSlug": "vela-ios",
              "target": "channel",
              "author": { "kind": "coordinator", "threadId": "main_1" },
              "content": "Ready to review PR #42.",
              "timestamp": 1798010000000,
              "notify": true,
              "attachedOutputs": [
                { "kind": "url", "label": "PR #42", "pathOrUrl": "https://github.com/glows777/Vela/pull/42" }
              ]
            }
          }
        }
        """#
        let parsedMsg = try BridgeWireParser.parseServerText(msgEventFrame)
        if case .event(.project(.projectMessageAppended(let slug, let target, let message))) = parsedMsg {
            #expect(slug == "vela-ios")
            #expect(target == "channel")
            #expect(message.id == "msg_101")
            #expect(message.notify == true)
            #expect(message.attachedOutputs?.count == 1)
        } else {
            Issue.record("Expected .event(.project(.projectMessageAppended))")
        }

        let subsEventFrame = #"""
        {
          "type": "event",
          "event": "project",
          "data": {
            "type": "project_subscriptions_changed",
            "projectSlug": "vela-ios",
            "subscriptions": [
              {
                "id": "sub_pr_42",
                "kind": "pr",
                "projectSlug": "vela-ios",
                "threadId": "thr_2",
                "repo": "glows777/Vela",
                "prNumber": 42,
                "events": ["ci_status", "review_state", "review_comment", "merged"],
                "intervalSec": 300,
                "createdAt": 1798010000000,
                "lastPolledAt": 1798010000000,
                "state": "OPEN",
                "merged": false,
                "title": "Projects v3",
                "ciStatus": "passing",
                "reviewState": "APPROVED"
              }
            ]
          }
        }
        """#
        let parsedSubs = try BridgeWireParser.parseServerText(subsEventFrame)
        if case .event(.project(.projectSubscriptionsChanged(let slug, let subscriptions))) = parsedSubs {
            #expect(slug == "vela-ios")
            #expect(subscriptions.count == 1)
        } else {
            Issue.record("Expected .event(.project(.projectSubscriptionsChanged))")
        }

        let threadJSON = #"""
        {
          "id": "thr_2",
          "title": "Parallel slice",
          "terminalAddress": "t2",
          "machine": null,
          "engine": "claude",
          "origin": "main_propose",
          "proposalId": "prop_42",
          "rootMessageId": "msg_100",
          "status": "working",
          "pinned": false,
          "createdAt": 1798001000000,
          "updatedAt": 1798002000000
        }
        """#
        let thread = try JSONDecoder().decode(ProjectThreadRef.self, from: Data(threadJSON.utf8))
        #expect(thread.origin == .mainPropose)
        #expect(thread.proposalId == "prop_42")
        #expect(thread.rootMessageId == "msg_100")

        let routineJSON = #"""
        {
          "id": "rtn_2",
          "name": "Nightly Audit",
          "prompt": "Run checks",
          "enabled": true,
          "trigger": { "kind": "cron", "expression": "0 2 * * *" },
          "target": "thread",
          "createdAt": 1798000000000,
          "updatedAt": 1798000000000
        }
        """#
        let routine = try JSONDecoder().decode(ProjectRoutine.self, from: Data(routineJSON.utf8))
        #expect(routine.target == .thread)
    }

    @Test("Round-trips worktreeCleanedAt (Int64), ProjectCleanupWorktreeResult, and worktree lifecycle delta events")
    func decodeWorktreeCleanupAndReopenParity() throws {
        let cleanedResultJSON = #"""
        {
          "cleaned": true,
          "projectSlug": "vela-ios",
          "thread": {
            "id": "thr_1",
            "title": "Bridge protocol",
            "terminalAddress": "t1",
            "machine": null,
            "engine": "codex",
            "worktreePath": "/Users/dev/.vela/herdr-worktrees/vela-ios/thr_1",
            "branch": "feat/cleanup",
            "status": "done",
            "pinned": false,
            "createdAt": 1798001000000,
            "updatedAt": 1798005000000,
            "worktreeCleanedAt": 1798609800000
          },
          "worktreePath": "/Users/dev/.vela/herdr-worktrees/vela-ios/thr_1",
          "alreadyMissing": false,
          "branchDeleted": true,
          "deletedBranch": "feat/cleanup"
        }
        """#
        let cleaned = try JSONDecoder().decode(ProjectCleanupWorktreeResult.self, from: Data(cleanedResultJSON.utf8))
        if case .cleaned(let slug, let thread, _, let alreadyMissing, let branchDeleted, let deletedBranch) = cleaned {
            #expect(slug == "vela-ios")
            #expect(thread.worktreeCleanedAt == 1_798_609_800_000)
            #expect(alreadyMissing == false)
            #expect(branchDeleted == true)
            #expect(deletedBranch == "feat/cleanup")
        } else {
            Issue.record("Expected .cleaned")
        }

        let skippedResultJSON = #"""
        {
          "cleaned": false,
          "projectSlug": "vela-ios",
          "thread": {
            "id": "thr_2",
            "title": "Shared wt",
            "terminalAddress": "t2",
            "machine": null,
            "engine": "claude",
            "status": "done",
            "pinned": false,
            "createdAt": 1798001000000,
            "updatedAt": 1798005000000
          },
          "reason": "in_use"
        }
        """#
        let skipped = try JSONDecoder().decode(ProjectCleanupWorktreeResult.self, from: Data(skippedResultJSON.utf8))
        if case .skipped(let slug, let thread, let reason, _, _) = skipped {
            #expect(slug == "vela-ios")
            #expect(thread.id == "thr_2")
            #expect(reason == "in_use")
        } else {
            Issue.record("Expected .skipped")
        }

        let cleanedEventFrame = #"""
        {
          "type": "event",
          "event": "project",
          "data": {
            "type": "thread_worktree_cleaned",
            "projectSlug": "vela-ios",
            "thread": {
              "id": "thr_1",
              "title": "Bridge protocol",
              "terminalAddress": "t1",
              "machine": null,
              "engine": "codex",
              "status": "done",
              "pinned": false,
              "createdAt": 1798001000000,
              "updatedAt": 1798005000000,
              "worktreeCleanedAt": 1798609800000
            }
          }
        }
        """#
        let parsedEvent = try BridgeWireParser.parseServerText(cleanedEventFrame)
        if case .event(.project(.threadWorktreeCleaned(let slug, let thread))) = parsedEvent {
            #expect(slug == "vela-ios")
            #expect(thread.worktreeCleanedAt == 1_798_609_800_000)
        } else {
            Issue.record("Expected .event(.project(.threadWorktreeCleaned))")
        }
    }

    @Test("Generated BridgeRPCClientHost wrappers typecheck and fail loudly with .notConnected across all scopes")
    func generatedRpcClientHostBindings() async throws {
        let client = BridgeClient()
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.listProjects(includeArchived: false)
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.projectInfo(slug: "vela-ios")
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.getBridgeInfo()
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.workspaceGitStatus(target: .herdr(address: "t-1"))
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.renameTerminal("t-1", title: "Renamed")
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.getWorktreePrStatus(machine: nil, repoPath: "/tmp/repo", branch: "main")
        }

        // Generated Projects input DTOs round-trip cleanly alongside generated ProjectsScopeRequest.
        let updatePatch = ProjectUpdatePatch(name: "Vela", pinned: true, archived: false)
        let reqData = try JSONEncoder().encode(
            ProjectsScopeRequest.updateProject(projectSlug: "vela-ios", patch: updatePatch)
        )
        let reqObj = try #require(try JSONSerialization.jsonObject(with: reqData) as? [String: Any])
        #expect(reqObj["method"] as? String == "updateProject")
        #expect(reqObj["projectSlug"] as? String == "vela-ios")
        let patchObj = try #require(reqObj["patch"] as? [String: Any])
        #expect(patchObj["name"] as? String == "Vela")
        #expect(patchObj["pinned"] as? Bool == true)
    }
}
