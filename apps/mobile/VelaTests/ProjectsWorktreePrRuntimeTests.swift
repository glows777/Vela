#if os(iOS)
import os
import VelaProtocol
import VelaTestSupport
@testable import VelaUI
import XCTest

/// Verifies `ProjectsSessionModel.refreshWorktreePrStatuses` diagnostic error handling:
/// failed per-thread PR status RPCs are recorded (not silently swallowed by `try?`),
/// subsequent threads continue refreshing, recovery clears the stale diagnostic error,
/// and `reset()` clears recorded errors.
@MainActor
final class ProjectsWorktreePrRuntimeTests: XCTestCase {
    func testWorktreePrStatusErrorSurfacesDiagnosticRecoversAndResetsCleanly() async throws {
        let token = "projects-pr-error-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }

        let projJSON = ProjectsSessionRuntimeTests.makeProjectJSON()
        var failingThread = ProjectsSessionRuntimeTests.makeThreadJSON(
            id: "thr_err",
            title: "Failing PR",
            address: "t-pr-1",
            status: "working"
        )
        failingThread["branch"] = "feat/bad-pr"
        failingThread["worktreePath"] = "/tmp/wt-err"

        var passingThread = ProjectsSessionRuntimeTests.makeThreadJSON(
            id: "thr_ok",
            title: "Passing PR",
            address: "t-pr-2",
            status: "ready_for_review"
        )
        passingThread["branch"] = "feat/good-pr"
        passingThread["worktreePath"] = "/tmp/wt-ok"

        let infoData = try ProjectsSessionRuntimeTests.jsonData([
            "project": projJSON,
            "instructions": "",
            "threads": [failingThread, passingThread],
            "pendingProposals": [],
            "pendingP2PApprovals": [],
            "p2pGrants": [],
        ])
        let info = try JSONDecoder().decode(ProjectInfoResult.self, from: infoData)

        let failBadBranch = OSAllocatedUnfairLock<Bool>(initialState: true)
        server.setHandler("getWorktreePrStatus") { body in
            let input = body["input"] as? [String: Any]
            let branch = input?["branch"] as? String ?? ""
            if branch == "feat/bad-pr", failBadBranch.withLock({ $0 }) {
                // Valid outer JSON frame missing required `HerdrWorktreePrStatus` fields -> immediate decode error.
                return Data("{}".utf8)
            }
            return try! JSONSerialization.data(withJSONObject: [
                "available": true,
                "branch": branch,
                "pr": [
                    "number": branch == "feat/bad-pr" ? 1448 : 1447,
                    "url": "https://github.com/glows777/Vela/pull/\(branch == "feat/bad-pr" ? 1448 : 1447)",
                    "title": "Swift RPC codegen",
                    "state": "OPEN",
                    "isDraft": false,
                    "ci": "passing",
                ],
                "checkedAtMs": 1_798_005_000_000,
                "cached": false,
            ])
        }

        let session = try await VelaTestHelpers.connectLoopbackSession(
            port: server.port,
            token: token,
            label: "projects-pr-error"
        )
        defer { try? session.unpair() }

        // 1. Failing thread records diagnostic error while subsequent thread still resolves.
        await session.projects.refreshWorktreePrStatuses(for: info)
        XCTAssertNotNil(
            session.projects.prStatusErrorsByThreadId["thr_err"],
            "Worktree PR status failure must be captured for diagnostics instead of silently swallowed by try?"
        )
        XCTAssertNil(session.projects.prStatusByThreadId["thr_err"])
        XCTAssertEqual(session.projects.prStatusByThreadId["thr_ok"]?.pr?.number, 1447)
        XCTAssertNil(session.projects.prStatusErrorsByThreadId["thr_ok"])

        // 2. Subsequent successful refresh clears the diagnostic error for that thread.
        failBadBranch.withLock { $0 = false }
        await session.projects.refreshWorktreePrStatuses(for: info)
        XCTAssertNil(session.projects.prStatusErrorsByThreadId["thr_err"])
        XCTAssertEqual(session.projects.prStatusByThreadId["thr_err"]?.pr?.number, 1448)

        // 3. Reset clears both PR statuses and diagnostic errors.
        failBadBranch.withLock { $0 = true }
        await session.projects.refreshWorktreePrStatuses(for: info)
        XCTAssertNotNil(session.projects.prStatusErrorsByThreadId["thr_err"])
        session.projects.reset()
        XCTAssertTrue(session.projects.prStatusErrorsByThreadId.isEmpty)
        XCTAssertTrue(session.projects.prStatusByThreadId.isEmpty)
    }
}
#endif
