import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Slice 3: Past & Archived CLI Sessions — Count, Grouping, Search, Engine Filter, Actions & Hard Gates")
struct PastAndArchivedChatsTests {
    private static var mobilePackageRootURL: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // VelaMobileTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // VelaMobile
    }

    private func makeChat(
        id: String,
        title: String,
        engine: String = "claude",
        machine: String? = nil,
        cwd: String = "/Users/dev/vela",
        spaceId: String? = nil,
        spaceName: String? = nil,
        archivedAt: Int64 = 1_766_200_000_000,
        canReopen: Bool = true,
        source: HerdrArchivedChatSource? = .archived
    ) -> HerdrArchivedChat {
        HerdrArchivedChat(
            id: id,
            title: title,
            engine: engine,
            machine: machine,
            cwd: cwd,
            spaceId: spaceId,
            spaceName: spaceName,
            sessionId: "sess-\(id)",
            transcriptPath: "/Users/dev/.claude/projects/vela/\(id).jsonl",
            terminalAddress: id,
            archivedAt: archivedAt,
            canReopen: canReopen,
            source: source
        )
    }

    // MARK: - totalPastAndArchivedCount

    @Test("totalPastAndArchivedCount handles nil, manual-only, past-only, combined, and negative clamp")
    func totalPastAndArchivedCountCalculation() {
        #expect(HerdrSidebarQueries.totalPastAndArchivedCount(in: nil) == 0)

        let manual1 = makeChat(id: "arch-1", title: "Manual A", source: .archived)
        let manual2 = makeChat(id: "arch-2", title: "Manual B", source: nil)

        let archivedOnly = HerdrSnapshot(
            connection: .connected,
            archivedChats: [manual1, manual2],
            pastChatsCount: nil
        )
        #expect(HerdrSidebarQueries.totalPastAndArchivedCount(in: archivedOnly) == 2)

        let pastOnly = HerdrSnapshot(
            connection: .connected,
            archivedChats: [],
            pastChatsCount: 7
        )
        #expect(HerdrSidebarQueries.totalPastAndArchivedCount(in: pastOnly) == 7)

        let pastOnlyNilArray = HerdrSnapshot(
            connection: .connected,
            archivedChats: nil,
            pastChatsCount: 4
        )
        #expect(HerdrSidebarQueries.totalPastAndArchivedCount(in: pastOnlyNilArray) == 4)

        let combined = HerdrSnapshot(
            connection: .connected,
            archivedChats: [manual1, manual2],
            pastChatsCount: 11
        )
        #expect(HerdrSidebarQueries.totalPastAndArchivedCount(in: combined) == 13)

        let malformedNegative = HerdrSnapshot(
            connection: .connected,
            archivedChats: [manual1],
            pastChatsCount: -3
        )
        #expect(HerdrSidebarQueries.totalPastAndArchivedCount(in: malformedNegative) == 1)
    }

    // MARK: - Source & Action Distinction (.past -> Hide vs .archived -> Forget)

    @Test("Distinguishes discovered external CLI sessions (.past -> Hide) from manual archives (.archived/nil -> Forget)")
    func sourceAndRemovalActionDistinction() {
        let discovered = makeChat(id: "past:codex:abcdef0123456789abcdef01", title: "CLI Run", engine: "codex", source: .past)
        let manualExplicit = makeChat(id: "arch-101", title: "Saved Thread", engine: "claude", source: .archived)
        let manualLegacy = makeChat(id: "arch-102", title: "Legacy Thread", engine: "pi", source: nil)
        let legacyPastId = makeChat(id: "past:agy:0123456789abcdef01234567", title: "Past Without Source", engine: "agy", source: nil)

        #expect(discovered.isPastSession)
        #expect(discovered.removalAction == .hide)

        #expect(!manualExplicit.isPastSession)
        #expect(manualExplicit.removalAction == .forget)

        #expect(!manualLegacy.isPastSession)
        #expect(manualLegacy.removalAction == .forget)

        #expect(legacyPastId.isPastSession)
        #expect(legacyPastId.removalAction == .hide)
    }

    // MARK: - Workspace Grouping & Ordering

    @Test("Groups by Workspace per machine, preserves machine subtitle metadata, and orders newest-first")
    func workspaceGroupingAndNewestFirstOrdering() {
        let localVelaOld = makeChat(
            id: "arch-vela-old",
            title: "Older Vela archive",
            engine: "claude",
            machine: nil,
            cwd: "/Users/dev/code/vela",
            spaceId: "sp-vela",
            spaceName: "Vela",
            archivedAt: 1_766_100_000_000,
            source: .archived
        )
        let localVelaNew = makeChat(
            id: "past:codex:1111",
            title: "Newer Vela CLI",
            engine: "codex",
            machine: nil,
            cwd: "/Users/dev/code/vela",
            spaceId: "sp-vela",
            spaceName: "Vela",
            archivedAt: 1_766_300_000_000,
            source: .past
        )
        let remoteVela = makeChat(
            id: "past:agy:2222",
            title: "Remote Linux Vela",
            engine: "agy",
            machine: "linux-box",
            cwd: "/srv/code/vela",
            spaceId: "linux-box/sp-vela",
            spaceName: "Vela",
            archivedAt: 1_766_250_000_000,
            source: .past
        )
        let folderOnly = makeChat(
            id: "past:pi:3333",
            title: "Website tweak",
            engine: "pi",
            machine: nil,
            cwd: "/Users/dev/code/vela-website/",
            spaceId: nil,
            spaceName: nil,
            archivedAt: 1_766_200_000_000,
            source: .past
        )

        let groups = HerdrArchivedChatsQuery.groupByWorkspace([
            localVelaOld,
            folderOnly,
            remoteVela,
            localVelaNew,
        ])

        #expect(groups.count == 3)

        // Most recently updated group comes first: Local Vela (1_766_300_000_000)
        #expect(groups[0].workspaceName == "Vela")
        #expect(groups[0].machine == nil)
        #expect(groups[0].chats.map(\.id) == ["past:codex:1111", "arch-vela-old"])

        // Second: Remote Vela on linux-box (1_766_250_000_000) — distinct group because machine differs
        #expect(groups[1].workspaceName == "Vela")
        #expect(groups[1].machine == "linux-box")
        #expect(groups[1].chats.map(\.id) == ["past:agy:2222"])

        // Third: Folder-derived workspace name from cwd basename
        #expect(groups[2].workspaceName == "vela-website")
        #expect(groups[2].machine == nil)
        #expect(groups[2].chats.map(\.id) == ["past:pi:3333"])
    }

    // MARK: - Search & Engine Filter Chips

    @Test("Filters across title, workspace, cwd, machine, raw engine, and engine display alias with chip ordering")
    func searchAndEngineChipFiltering() {
        let chats = [
            makeChat(
                id: "past:vela:1",
                title: "Audit SQLite lock handling",
                engine: "vela",
                machine: nil,
                cwd: "/Users/dev/code/vela",
                spaceName: "Vela Core",
                archivedAt: 500,
                source: .past
            ),
            makeChat(
                id: "past:agy:2",
                title: "Refactor SwiftUI Liquid Glass",
                engine: "agy",
                machine: "mac-studio",
                cwd: "/srv/mobile/ios-app",
                spaceName: "Mobile",
                archivedAt: 400,
                source: .past
            ),
            makeChat(
                id: "arch-3",
                title: "Fix Café deployment script",
                engine: "claude",
                machine: "prod-eu",
                cwd: "/opt/deploy/infra",
                spaceName: "Ops",
                archivedAt: 300,
                source: .archived
            ),
            makeChat(
                id: "past:codex:4",
                title: "Benchmark parser throughput",
                engine: "codex",
                machine: nil,
                cwd: "/Users/dev/code/vela",
                spaceName: "Vela Core",
                archivedAt: 200,
                source: .past
            ),
            makeChat(
                id: "past:pi:5",
                title: "Inspect JSONL head reader",
                engine: "pi",
                machine: nil,
                cwd: "/Users/dev/code/pi-mono",
                spaceName: "pi-mono",
                archivedAt: 100,
                source: .past
            ),
        ]

        // Canonical 5-engine chip ordering regardless of input order
        #expect(HerdrArchivedChatsQuery.availableEngines(in: chats) == ["claude", "codex", "agy", "pi", "vela"])

        // Search by title (case- and diacritic-insensitive)
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "cafe").map(\.id) == ["arch-3"])

        // Search by workspace name
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "vela core").map(\.id) == ["past:vela:1", "past:codex:4"])

        // Search by cwd path fragment
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "/opt/deploy").map(\.id) == ["arch-3"])

        // Search by machine name
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "mac-studio").map(\.id) == ["past:agy:2"])

        // Search by engine alias ("antigravity" -> agy, "claude code" -> claude)
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "antigravity").map(\.id) == ["past:agy:2"])
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "claude code").map(\.id) == ["arch-3"])

        // Multi-token across fields (machine + engine)
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "prod-eu claude").map(\.id) == ["arch-3"])

        // Combined engine chip + search query
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "vela", engine: "codex").map(\.id) == ["past:codex:4"])
        #expect(HerdrArchivedChatsQuery.filter(chats, query: "swiftui", engine: "claude").isEmpty)
    }

    // MARK: - Optimistic Removal & Rollback

    @Test("Optimistic removal and rollback preserves ordering and prevents duplicate re-insertion")
    func optimisticRemovalAndRollback() {
        let a = makeChat(id: "a", title: "First", archivedAt: 300, source: .past)
        let b = makeChat(id: "b", title: "Second", archivedAt: 200, source: .archived)
        let c = makeChat(id: "c", title: "Third", archivedAt: 100, source: .past)
        let initial = [a, b, c]

        let mutation = HerdrArchivedChatsQuery.optimisticallyRemove(id: "b", from: initial)
        #expect(mutation.updated.map(\.id) == ["a", "c"])
        #expect(mutation.removed?.chat.id == "b")
        #expect(mutation.removed?.index == 1)

        // Rollback restores at exact original index
        let restored = HerdrArchivedChatsQuery.rollbackRemoval(
            b,
            originalIndex: 1,
            into: mutation.updated
        )
        #expect(restored.map(\.id) == ["a", "b", "c"])

        // Duplicate rollback is a no-op
        let deduped = HerdrArchivedChatsQuery.rollbackRemoval(b, originalIndex: 0, into: restored)
        #expect(deduped.map(\.id) == ["a", "b", "c"])

        // Out-of-bounds index clamps cleanly when list shrunk concurrently
        let clamped = HerdrArchivedChatsQuery.rollbackRemoval(c, originalIndex: 10, into: [a])
        #expect(clamped.map(\.id) == ["a", "c"])
    }

    @Test("reconcileFetched blocks stale-load resurrection while allowing strictly newer fetches to reflect live host truth")
    func staleLoadResurrectionPrevention() {
        let a = makeChat(id: "arch-a", title: "Alpha", engine: "claude", archivedAt: 300, source: .archived)
        let b = makeChat(id: "past:codex:b", title: "Beta", engine: "codex", archivedAt: 200, source: .past)
        let c = makeChat(id: "past:agy:c", title: "Gamma", engine: "agy", archivedAt: 100, source: .past)
        let payload = [a, b, c]

        // Load seq 2 started before/during confirmation of `b` at seq 2 and while `c` is still in-flight:
        // both `b` and `c` must be filtered out and never resurrected.
        let sameSeq = HerdrArchivedChatsQuery.reconcileFetched(
            payload,
            pendingIds: ["past:agy:c"],
            removedUpToSeq: ["past:codex:b": 2],
            fetchSeq: 2
        )
        #expect(sameSeq.map(\.id) == ["arch-a"])

        // Even older load (seq 1 < removed seq 2) also drops `b`.
        let olderSeq = HerdrArchivedChatsQuery.reconcileFetched(
            payload,
            pendingIds: [],
            removedUpToSeq: ["past:codex:b": 2],
            fetchSeq: 1
        )
        #expect(olderSeq.map(\.id) == ["arch-a", "past:agy:c"])

        // Strictly newer load (seq 3 > removed seq 2) with empty pendingIds reflects live host truth.
        let newerSeq = HerdrArchivedChatsQuery.reconcileFetched(
            payload,
            pendingIds: [],
            removedUpToSeq: ["past:codex:b": 2],
            fetchSeq: 3
        )
        #expect(newerSeq.map(\.id) == ["arch-a", "past:codex:b", "past:agy:c"])
    }

    @Test("reconciledSelectedEngine clears orphaned engine filter when last item of that engine is reopened or removed")
    func engineFilterReconciliationOnReopenOrRemove() {
        let claude = makeChat(id: "arch-1", title: "Claude Chat", engine: "claude", archivedAt: 200, source: .archived)
        let codex = makeChat(id: "past:codex:1", title: "Codex Chat", engine: "codex", archivedAt: 300, source: .past)

        // Removing/reopening the only codex item clears selectedEngine "codex" -> nil
        let afterReopen = HerdrArchivedChatsQuery.optimisticallyRemove(id: codex.id, from: [codex, claude])
        #expect(HerdrArchivedChatsQuery.reconciledSelectedEngine("codex", for: afterReopen.updated) == nil)
        #expect(HerdrArchivedChatsQuery.reconciledSelectedEngine("claude", for: afterReopen.updated) == "claude")
        #expect(HerdrArchivedChatsQuery.reconciledSelectedEngine(nil, for: afterReopen.updated) == nil)
    }

    @Test("workspaceGroupKey strips machine prefix before detecting folder: synthetic spaceIds")
    func workspaceGroupKeyStripsMachinePrefixBeforeFolderCheck() {
        let withPrefixedFolderSpace = makeChat(
            id: "past:codex:1",
            title: "Remote A",
            engine: "codex",
            machine: "linux-box",
            cwd: "/srv/code/vela",
            spaceId: "linux-box/folder:/srv/code/vela",
            spaceName: "vela",
            archivedAt: 200,
            source: .past
        )
        let withoutSpaceId = makeChat(
            id: "past:claude:2",
            title: "Remote B",
            engine: "claude",
            machine: "linux-box",
            cwd: "/srv/code/vela/",
            spaceId: nil,
            spaceName: "vela",
            archivedAt: 300,
            source: .past
        )

        #expect(withPrefixedFolderSpace.workspaceGroupKey == "folder::linux-box::/srv/code/vela")
        #expect(withPrefixedFolderSpace.workspaceGroupKey == withoutSpaceId.workspaceGroupKey)

        let groups = HerdrArchivedChatsQuery.groupByWorkspace([withPrefixedFolderSpace, withoutSpaceId])
        #expect(groups.count == 1)
        #expect(groups[0].chats.map(\.id) == ["past:claude:2", "past:codex:1"])
    }

    // MARK: - Hard Exit Gate: Every non-generated Swift file <= 800 lines

    @Test("All non-generated Swift source files in VelaMobile stay strictly <= 800 lines")
    func allNonGeneratedSwiftFilesWithin800Lines() throws {
        let sourcesRoot = Self.mobilePackageRootURL.appendingPathComponent("Sources")
        let enumerator = try #require(FileManager.default.enumerator(at: sourcesRoot, includingPropertiesForKeys: nil))
        var oversized: [String] = []

        for case let fileURL as URL in enumerator where fileURL.pathExtension == "swift" {
            if fileURL.lastPathComponent.contains(".generated.") { continue }
            let contents = try String(contentsOf: fileURL, encoding: .utf8)
            let lineCount = contents.components(separatedBy: .newlines).count - (contents.hasSuffix("\n") ? 1 : 0)
            if lineCount > 800 {
                oversized.append("\(fileURL.lastPathComponent): \(lineCount) lines")
            }
        }
        #expect(oversized.isEmpty, "Found non-generated Swift files exceeding 800 lines: \(oversized)")
    }
}

#if os(iOS)
import SwiftUI
import UIKit

@Suite("Slice 3 iOS 26 Runtime: BridgeSessionModel & Past & Archived SwiftUI Views")
struct PastAndArchivedChatsIOSRuntimeTests {
    @Test("BridgeSessionModel.totalPastAndArchivedCount reflects pastChatsCount even when manual archivedChats is empty")
    @MainActor
    func bridgeSessionTotalCountAndViewsLayout() {
        let suiteName = "VelaTest.s3.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:1")!,
            token: "test-token",
            name: "SimHost"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: defaults
        )
        defer { try? session.unpair() }
        #expect(session.totalPastAndArchivedCount == 0)

        session.apply(
            .snapshot(
                HerdrSnapshot(
                    connection: .connected,
                    archivedChats: [],
                    pastChatsCount: 5
                )
            )
        )
        #expect(session.archivedChats.isEmpty)
        #expect(session.totalPastAndArchivedCount == 5)

        let manual = HerdrArchivedChat(
            id: "arch-ios-1",
            title: "Manual Archive",
            engine: "claude",
            machine: nil,
            cwd: "/Users/dev/vela",
            spaceId: "sp-vela",
            spaceName: "Vela",
            sessionId: "s-1",
            terminalAddress: "t-1",
            archivedAt: 1_766_200_000_000,
            canReopen: true,
            source: .archived
        )
        let discoveredPast = HerdrArchivedChat(
            id: "past:codex:0123456789abcdef01234567",
            title: "External CLI Session",
            engine: "codex",
            machine: "linux-box",
            cwd: "/srv/code/vela",
            spaceId: "sp-vela",
            spaceName: "Vela",
            sessionId: "s-2",
            terminalAddress: "past:codex:0123456789abcdef01234567",
            archivedAt: 1_766_300_000_000,
            canReopen: true,
            source: .past
        )
        session.apply(
            .snapshot(
                HerdrSnapshot(
                    connection: .connected,
                    archivedChats: [manual],
                    pastChatsCount: 5
                )
            )
        )
        #expect(session.totalPastAndArchivedCount == 6)

        // Layout shelf card, list sheet, and past-session preview in both Light & OLED Dark, en & zh-Hans.
        for (scheme, localeId) in [(ColorScheme.light, "en"), (.dark, "zh-Hans")] {
            let locale = Locale(identifier: localeId)
            let views: [AnyView] = [
                AnyView(ArchivedChatsShelfCard(count: session.totalPastAndArchivedCount, onOpen: {})),
                AnyView(ArchivedChatsSheetView(session: session, initialChat: nil, onReopened: { _ in })),
                AnyView(ArchivedChatsSheetView(session: session, initialChat: discoveredPast, onReopened: { _ in })),
                AnyView(ArchivedChatPreviewView(chat: discoveredPast, session: session, onReopened: { _ in }, onRemoved: { _ in })),
            ]
            for view in views {
                let host = UIHostingController(
                    rootView: view
                        .environment(\.locale, locale)
                        .preferredColorScheme(scheme)
                )
                host.view.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
                host.view.setNeedsLayout()
                host.view.layoutIfNeeded()
                #expect(host.view.bounds.width == 393)
                #expect(host.view.bounds.height == 852)
            }
        }
    }
}
#endif
