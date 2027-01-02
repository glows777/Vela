import Foundation
import Testing
@testable import VelaProtocol

@Suite("Projects v3 Maintenance Protocol & State")
struct ProjectsMaintenanceTests {
    private static func makeThread(
        id: String,
        status: ProjectThreadStatus = .done,
        worktreePath: String? = "/tmp/wt",
        worktreeCleanedAt: Int64? = nil
    ) -> ProjectThreadRef {
        ProjectThreadRef(
            id: id,
            title: "Thread \(id)",
            terminalAddress: "local/\(id)",
            machine: nil,
            engine: .codex,
            worktreePath: worktreePath,
            branch: "feat/\(id)",
            status: status,
            pinned: false,
            createdAt: 1_000,
            updatedAt: 2_000,
            worktreeCleanedAt: worktreeCleanedAt
        )
    }

    @Test("Decodes ProjectInfoResult with activeWork and all 3 maintenance RPC results, and encodes requests")
    func protocolCodableRoundTrip() throws {
        let activeWorkJson = """
        {
          "filename": "active-work.md",
          "name": "Active Work",
          "description": "Sprint checklist",
          "preview": "- Ship Wave B3b\\n- Verify iOS 26",
          "updatedAt": 1798863600000,
          "totalLines": 12
        }
        """
        let activeWork = try JSONDecoder().decode(
            ProjectActiveWorkProjection.self,
            from: Data(activeWorkJson.utf8)
        )
        #expect(activeWork.filename == "active-work.md")
        #expect(activeWork.name == "Active Work")
        #expect(activeWork.totalLines == 12)
        #expect(activeWork.preview.contains("Wave B3b"))

        let infoWithErrorJson = """
        {
          "project": {
            "schemaVersion": 3,
            "id": "proj_1",
            "slug": "vela-core",
            "name": "Vela Core",
            "goal": "",
            "repos": [],
            "engineDefaults": {
              "coordinator": { "engine": "claude" },
              "defaultThread": { "engine": "codex" }
            },
            "useAccountMemory": true,
            "p2pEnabled": true,
            "autoSleepIdleThreads": true,
            "worktreeSetupScript": ".vela/worktree-setup.sh",
            "pinned": false,
            "archived": false,
            "mainTerminalAddress": null,
            "createdAt": 1000,
            "updatedAt": 1000
          },
          "instructions": "",
          "threads": [],
          "pendingProposals": [],
          "pendingP2PApprovals": [],
          "p2pGrants": [],
          "activeWorkError": "Refusing symbolic link inside memory directory"
        }
        """
        let infoWithError = try JSONDecoder().decode(
            ProjectInfoResult.self,
            from: Data(infoWithErrorJson.utf8)
        )
        #expect(infoWithError.activeWork == nil)
        #expect(infoWithError.activeWorkError == "Refusing symbolic link inside memory directory")

        let inspectJson = """
        {
          "projectSlug": "vela-core",
          "count": 3,
          "estimatedBytes": 3145728,
          "items": [
            {
              "projectSlug": "vela-core",
              "threadId": "thr_1",
              "worktreePath": "/tmp/wt-1",
              "branch": "feat/one",
              "estimatedBytes": 1048576
            }
          ]
        }
        """
        let inspected = try JSONDecoder().decode(
            ProjectInspectCleanableLandedWorktreesResult.self,
            from: Data(inspectJson.utf8)
        )
        #expect(inspected.projectSlug == "vela-core")
        #expect(inspected.count == 3)
        #expect(inspected.estimatedBytes == 3_145_728)
        #expect(inspected.items.first?.branch == "feat/one")

        let cleanupJson = """
        {
          "projectSlug": "vela-core",
          "cleanedCount": 2,
          "skippedCount": 1,
          "errorCount": 1,
          "reclaimedBytes": 2097152,
          "cleaned": [
            {
              "projectSlug": "vela-core",
              "threadId": "thr_1",
              "worktreePath": "/tmp/wt-1",
              "reclaimedBytes": 2097152
            }
          ],
          "skipped": [
            { "projectSlug": "vela-core", "threadId": "thr_2", "reason": "dirty" }
          ],
          "errors": [
            { "projectSlug": "vela-core", "threadId": "thr_3", "error": "remove failed" }
          ]
        }
        """
        let cleaned = try JSONDecoder().decode(
            ProjectCleanupLandedWorktreesResult.self,
            from: Data(cleanupJson.utf8)
        )
        #expect(cleaned.cleanedCount == 2)
        #expect(cleaned.skippedCount == 1)
        #expect(cleaned.errorCount == 1)
        #expect(cleaned.skipped.first?.reason == "dirty")
        #expect(cleaned.errors.first?.error == "remove failed")

        for rawAction in [
            "notified",
            "queued",
            "skipped_blocked",
            "skipped_paused",
            "skipped_offline",
            "skipped",
        ] {
            let flushJson = """
            {
              "projectSlug": "vela-core",
              "dreamReport": {
                "scannedCount": 8,
                "mergedGroupCount": 2,
                "deletedFiles": ["dup.md"],
                "updatedFiles": ["keep.md"],
                "repairedIndex": true,
                "indexLines": 45,
                "remainingLintCount": 0,
                "durationMs": 11
              },
              "coordinatorAction": "\(rawAction)"
            }
            """
            let flush = try JSONDecoder().decode(
                ProjectFlushMemoryCompactResult.self,
                from: Data(flushJson.utf8)
            )
            #expect(flush.dreamReport.indexLines == 45)
            #expect(flush.dreamReport.mergedGroupCount == 2)
            #expect(flush.coordinatorAction.rawValue == rawAction)
        }

        // Encode all 3 requests
        let inspectReq = try JSONSerialization.jsonObject(
            with: JSONEncoder().encode(
                ProjectsScopeRequest.inspectCleanableLandedWorktrees(projectSlug: "vela-core")
            )
        ) as? [String: Any]
        #expect(inspectReq?["method"] as? String == "inspectCleanableLandedWorktrees")
        #expect(inspectReq?["projectSlug"] as? String == "vela-core")

        let cleanupReq = try JSONSerialization.jsonObject(
            with: JSONEncoder().encode(
                ProjectsScopeRequest.cleanupLandedWorktrees(projectSlug: "vela-core")
            )
        ) as? [String: Any]
        #expect(cleanupReq?["method"] as? String == "cleanupLandedWorktrees")
        #expect(cleanupReq?["projectSlug"] as? String == "vela-core")

        let flushReq = try JSONSerialization.jsonObject(
            with: JSONEncoder().encode(
                ProjectsScopeRequest.flushMemoryAndCompact(
                    projectSlug: "vela-core",
                    requestCoordinatorFlush: false
                )
            )
        ) as? [String: Any]
        #expect(flushReq?["method"] as? String == "flushMemoryAndCompact")
        #expect(flushReq?["projectSlug"] as? String == "vela-core")
        #expect(flushReq?["requestCoordinatorFlush"] as? Bool == false)
    }

    @Test("ProjectsMaintenanceHelpers enforces >= 3 threshold and counts only done uncleaned worktrees")
    func thresholdAndCandidateCount() {
        let threads = [
            Self.makeThread(id: "t1", status: .done, worktreePath: "/tmp/wt1"),
            Self.makeThread(id: "t2", status: .done, worktreePath: "/tmp/wt2"),
            Self.makeThread(id: "t3", status: .done, worktreePath: "/tmp/wt3", worktreeCleanedAt: 999),
            Self.makeThread(id: "t4", status: .working, worktreePath: "/tmp/wt4"),
            Self.makeThread(id: "t5", status: .done, worktreePath: nil),
        ]
        #expect(ProjectsMaintenanceHelpers.doneUncleanedThreadCount(in: threads) == 2)

        let two = ProjectInspectCleanableLandedWorktreesResult(
            projectSlug: "vela-core",
            count: 2,
            estimatedBytes: 1000,
            items: []
        )
        let three = ProjectInspectCleanableLandedWorktreesResult(
            projectSlug: "vela-core",
            count: 3,
            estimatedBytes: 3000,
            items: []
        )
        #expect(!ProjectsMaintenanceHelpers.shouldShowLandedWorktreeBanner(cleanable: nil, dismissed: false))
        #expect(!ProjectsMaintenanceHelpers.shouldShowLandedWorktreeBanner(cleanable: two, dismissed: false))
        #expect(ProjectsMaintenanceHelpers.shouldShowLandedWorktreeBanner(cleanable: three, dismissed: false))
        #expect(!ProjectsMaintenanceHelpers.shouldShowLandedWorktreeBanner(cleanable: three, dismissed: true))
    }

    @Test("ProjectsMaintenanceState tracks inspect, dismiss, cleanup feedback, flush feedback, and project deletion")
    func maintenanceStateTransitions() {
        var state = ProjectsMaintenanceState()
        let cleanable = ProjectInspectCleanableLandedWorktreesResult(
            projectSlug: "vela-core",
            count: 4,
            estimatedBytes: 4096,
            items: []
        )
        state.recordCleanable(cleanable)
        #expect(state.shouldShowCleanupBanner(for: "vela-core"))

        state.dismissCleanupBanner(for: "vela-core")
        #expect(!state.shouldShowCleanupBanner(for: "vela-core"))

        let cleanupResult = ProjectCleanupLandedWorktreesResult(
            projectSlug: "vela-core",
            cleanedCount: 4,
            skippedCount: 0,
            errorCount: 0,
            reclaimedBytes: 4096,
            cleaned: [],
            skipped: [],
            errors: []
        )
        state.recordCleanupError("Temporary error", for: "vela-core")
        #expect(state.lastCleanupErrorBySlug["vela-core"] == "Temporary error")
        state.recordCleanupResult(cleanupResult)
        #expect(state.lastCleanupErrorBySlug["vela-core"] == nil)
        #expect(state.lastCleanupResultBySlug["vela-core"]?.cleanedCount == 4)

        let flushResult = ProjectFlushMemoryCompactResult(
            projectSlug: "vela-core",
            dreamReport: ProjectMemoryDreamSummary(
                scannedCount: 5,
                mergedGroupCount: 1,
                deletedFiles: ["dup.md"],
                updatedFiles: ["keep.md"],
                repairedIndex: true,
                indexLines: 22,
                remainingLintCount: 0,
                durationMs: 7
            ),
            coordinatorAction: .queued
        )
        state.recordFlushError("Offline", for: "vela-core")
        #expect(state.lastFlushErrorBySlug["vela-core"] == "Offline")
        state.recordFlushResult(flushResult)
        #expect(state.lastFlushErrorBySlug["vela-core"] == nil)
        #expect(state.lastFlushResultBySlug["vela-core"]?.coordinatorAction == .queued)

        state.clearProject("vela-core")
        #expect(state.cleanableBySlug["vela-core"] == nil)
        #expect(!state.dismissedCleanupBannerSlugs.contains("vela-core"))
        #expect(state.lastCleanupResultBySlug["vela-core"] == nil)
        #expect(state.lastFlushResultBySlug["vela-core"] == nil)
    }

    @Test("ProjectsMaintenanceState invalidates banner on live threadWorktreeCleaned/threadReopened and rejects stale inspect responses")
    func liveEventInvalidationAndStaleInspectGuard() {
        var state = ProjectsMaintenanceState()
        let items = [1, 2, 3].map { idx in
            ProjectCleanableLandedWorktreeItem(
                projectSlug: "vela-core",
                threadId: "thr_\(idx)",
                worktreePath: "/tmp/wt-\(idx)",
                branch: "feat/\(idx)",
                estimatedBytes: 1_048_576
            )
        }
        let threeCleanable = ProjectInspectCleanableLandedWorktreesResult(
            projectSlug: "vela-core",
            count: 3,
            estimatedBytes: 3 * 1_048_576,
            items: items
        )

        // 1. Live `.threadWorktreeCleaned` immediately prunes cleaned thread and drops banner below threshold
        let tok1 = state.beginInspect(for: "vela-core")
        let accepted1 = state.recordCleanable(threeCleanable, token: tok1)
        #expect(accepted1)
        #expect(state.shouldShowCleanupBanner(for: "vela-core"))

        state.apply(.threadWorktreeCleaned(
            projectSlug: "vela-core",
            thread: Self.makeThread(id: "thr_1", worktreeCleanedAt: 9_999)
        ))
        #expect(state.cleanableBySlug["vela-core"]?.count == 2)
        #expect(state.cleanableBySlug["vela-core"]?.estimatedBytes == 2 * 1_048_576)
        #expect(!state.shouldShowCleanupBanner(for: "vela-core"))

        // 2. Live `.threadReopened` immediately prunes reopened thread as well
        let tok2 = state.beginInspect(for: "vela-core")
        let accepted2 = state.recordCleanable(threeCleanable, token: tok2)
        #expect(accepted2)
        state.apply(.threadReopened(
            projectSlug: "vela-core",
            thread: Self.makeThread(id: "thr_2", status: .working)
        ))
        #expect(state.cleanableBySlug["vela-core"]?.count == 2)
        #expect(!state.shouldShowCleanupBanner(for: "vela-core"))

        // 3. Stale out-of-order inspect response after cleanup invalidation, project deletion, or resetAll cannot resurrect banner
        let staleCleanupToken = state.beginInspect(for: "vela-core")
        state.invalidateInspect(for: "vela-core")
        state.clearCleanable(for: "vela-core")
        let acceptedAfterCleanup = state.recordCleanable(threeCleanable, token: staleCleanupToken)
        #expect(!acceptedAfterCleanup)
        #expect(!state.shouldShowCleanupBanner(for: "vela-core"))

        let staleDeleteToken = state.beginInspect(for: "vela-core")
        state.apply(.projectDeleted(slug: "vela-core"))
        let acceptedAfterDelete = state.recordCleanable(threeCleanable, token: staleDeleteToken)
        #expect(!acceptedAfterDelete)
        #expect(!state.shouldShowCleanupBanner(for: "vela-core"))

        let staleResetToken = state.beginInspect(for: "vela-core")
        state.resetAll()
        let acceptedAfterReset = state.recordCleanable(threeCleanable, token: staleResetToken)
        #expect(!acceptedAfterReset)
        #expect(!state.shouldShowCleanupBanner(for: "vela-core"))
    }
}
