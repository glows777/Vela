import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Slice 4b: Projects v3 Pure Message Log, Subscriptions, Pending Decisions & Bilingual Localization")
struct ProjectsV3MessagesTests {
    private static func makeProject(slug: String = "apollo", name: String = "Apollo") -> ProjectRecord {
        ProjectRecord(
            schemaVersion: 1,
            id: "proj_\(slug)",
            slug: slug,
            name: name,
            goal: "Ship Projects v3",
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

    private static func makeThread(
        id: String,
        title: String,
        status: ProjectThreadStatus = .working,
        rootMessageId: String? = nil,
        updatedAt: Int64 = 2_000
    ) -> ProjectThreadRef {
        ProjectThreadRef(
            id: id,
            title: title,
            rootMessageId: rootMessageId,
            terminalAddress: "t-\(id)",
            machine: nil,
            engine: .claude,
            status: status,
            pinned: false,
            createdAt: 1_000,
            updatedAt: updatedAt
        )
    }

    private static func makeMessage(
        id: String,
        slug: String = "apollo",
        target: String = "channel",
        author: ProjectMessageAuthor = .human,
        content: String,
        timestamp: Int,
        quotedMessageId: String? = nil,
        quotedMessage: ProjectQuotedMessageSnapshot? = nil,
        attachedOutputs: [ProjectAttachedOutput]? = nil,
        notify: Bool? = nil
    ) -> ProjectMessage {
        ProjectMessage(
            id: id,
            projectSlug: slug,
            target: target,
            author: author,
            content: content,
            timestamp: timestamp,
            quotedMessageId: quotedMessageId,
            quotedMessage: quotedMessage,
            attachedOutputs: attachedOutputs,
            notify: notify
        )
    }

    @Test("ProjectsLiveState deduplicates live project_message_appended, orders chronologically, merges pagination, and clears on delete")
    func messageStoreDedupOrderingAndCleanup() {
        var state = ProjectsLiveState()
        let project = Self.makeProject()
        state.setProjects([project])

        let m2 = Self.makeMessage(id: "m2", author: .coordinator(threadId: "main_1"), content: "Working on it", timestamp: 2_000)
        let m1 = Self.makeMessage(id: "m1", author: .human, content: "Ship auth fix", timestamp: 1_000)
        let m3 = Self.makeMessage(
            id: "m3",
            author: .coordinator(threadId: "main_1"),
            content: "Audit done",
            timestamp: 3_000,
            attachedOutputs: [ProjectAttachedOutput(kind: .url, label: "PR #42", pathOrUrl: "https://github.com/glows777/Vela/pull/42")],
            notify: true
        )

        // Initial page fetch
        state.setMessagesPage(
            ProjectMessagesPageResult(projectSlug: "apollo", target: "channel", messages: [m3, m2], hasMore: true)
        )
        #expect(state.messages(for: "apollo", target: "channel").map(\.id) == ["m2", "m3"])
        #expect(state.hasMoreMessages(for: "apollo", target: "channel") == true)

        // Duplicate live event updates existing message in place without duplicating
        let m3Updated = Self.makeMessage(
            id: "m3",
            author: .coordinator(threadId: "main_1"),
            content: "Audit done (updated)",
            timestamp: 3_000,
            notify: false
        )
        state.apply(.projectMessageAppended(projectSlug: "apollo", target: "channel", message: m3Updated))
        #expect(state.messages(for: "apollo", target: "channel").count == 2)
        #expect(state.messages(for: "apollo", target: "channel").last?.content == "Audit done (updated)")
        #expect(state.messages(for: "apollo", target: "channel").last?.notify == false)

        // Load earlier page merges chronologically and flips hasMore
        state.setMessagesPage(
            ProjectMessagesPageResult(projectSlug: "apollo", target: "channel", messages: [m1, m2], hasMore: false),
            loadEarlier: true
        )
        #expect(state.messages(for: "apollo", target: "channel").map(\.id) == ["m1", "m2", "m3"])
        #expect(state.hasMoreMessages(for: "apollo", target: "channel") == false)

        // Pull-to-refresh latest page with page.hasMore == true MUST NOT resurrect dead Load Earlier
        // when existing contiguous history already reached the beginning (hasMore == false)
        let m4 = Self.makeMessage(id: "m4", author: .human, content: "Follow-up", timestamp: 4_000)
        state.setMessagesPage(
            ProjectMessagesPageResult(projectSlug: "apollo", target: "channel", messages: [m2, m3, m4], hasMore: true),
            loadEarlier: false
        )
        #expect(state.messages(for: "apollo", target: "channel").map(\.id) == ["m1", "m2", "m3", "m4"])
        #expect(state.hasMoreMessages(for: "apollo", target: "channel") == false)

        // Reconnect offline gap (> page size): even if a live message overlapping the page tail
        // arrived mid-fetch (`m91`), `pageFirst` (`m90`) is missing from existing -> drops
        // disconnected older prefix so Load Earlier fills the gap, while preserving `m100` live tail
        let m91Live = Self.makeMessage(id: "m91", author: .coordinator(threadId: "main_1"), content: "After gap 2", timestamp: 91_000)
        let m100 = Self.makeMessage(id: "m100", author: .human, content: "Mid-fetch live", timestamp: 100_000)
        state.apply(.projectMessageAppended(projectSlug: "apollo", target: "channel", message: m91Live))
        state.apply(.projectMessageAppended(projectSlug: "apollo", target: "channel", message: m100))
        let m90 = Self.makeMessage(id: "m90", author: .human, content: "After gap 1", timestamp: 90_000)
        state.setMessagesPage(
            ProjectMessagesPageResult(projectSlug: "apollo", target: "channel", messages: [m90, m91Live], hasMore: true),
            loadEarlier: false
        )
        #expect(state.messages(for: "apollo", target: "channel").map(\.id) == ["m90", "m91", "m100"])
        #expect(state.hasMoreMessages(for: "apollo", target: "channel") == true)

        // Thread messages stay isolated from channel messages
        let tm1 = Self.makeMessage(
            id: "tm1",
            target: "thr_1",
            author: .thread(threadId: "thr_1", threadTitle: "Auth fix"),
            content: "Fixed token expiry",
            timestamp: 2_500
        )
        state.apply(.projectMessageAppended(projectSlug: "apollo", target: "thr_1", message: tm1))
        #expect(state.messages(for: "apollo", target: "thr_1").map(\.id) == ["tm1"])
        #expect(state.messages(for: "apollo", target: "channel").count == 3)

        // Deleting project clears all cached message streams & subscriptions
        state.apply(.projectDeleted(slug: "apollo"))
        #expect(state.messages(for: "apollo", target: "channel").isEmpty)
        #expect(state.messages(for: "apollo", target: "thr_1").isEmpty)
        #expect(state.subscriptions(for: "apollo").isEmpty)
    }

    @Test("Live project_subscriptions_changed updates per-thread filters and badge formatting")
    func liveSubscriptionsAndBadges() {
        var state = ProjectsLiveState()
        let prSub = ProjectSubscriptionSummary.pr(
            id: "sub_pr_1",
            projectSlug: "apollo",
            threadId: "thr_1",
            repo: "glows777/Vela",
            prNumber: 1353,
            events: [.ciStatus, .merged],
            intervalSec: 45,
            createdAt: 1_000,
            lastPolledAt: 2_000,
            state: "open",
            merged: false,
            title: "Projects v3",
            ciStatus: "success",
            reviewState: "APPROVED"
        )
        let urlSub = ProjectSubscriptionSummary.url(
            id: "sub_url_1",
            projectSlug: "apollo",
            threadId: "thr_2",
            url: "https://status.example.com/api/v1/health/check",
            intervalSec: 60,
            matchHint: "Wait for green",
            createdAt: 1_100,
            lastPolledAt: 2_100,
            lastStatus: 200,
            lastHash: "abc"
        )

        state.apply(.projectSubscriptionsChanged(projectSlug: "apollo", subscriptions: [prSub, urlSub]))
        #expect(state.subscriptions(for: "apollo").count == 2)
        #expect(state.subscriptions(for: "apollo", threadId: "thr_1").map(\.id) == ["sub_pr_1"])
        #expect(state.subscriptions(for: "apollo", threadId: "thr_2").map(\.id) == ["sub_url_1"])
        #expect(ProjectsMessagesHelpers.subscriptionBadgeLabel(for: prSub) == "Vela #1353")
        #expect(ProjectsMessagesHelpers.subscriptionBadgeLabel(for: urlSub).hasPrefix("status.example.com/"))

        // Clearing thread subscriptions removes them live
        state.apply(.projectSubscriptionsChanged(projectSlug: "apollo", subscriptions: [urlSub]))
        #expect(state.subscriptions(for: "apollo", threadId: "thr_1").isEmpty)
        #expect(state.subscriptions(for: "apollo", threadId: "thr_2").count == 1)
    }

    @Test("Pending Decisions aggregates pending proposals, pending P2P approvals, and waiting_human threads")
    func pendingDecisionsAggregation() {
        var state = ProjectsLiveState()
        let project = Self.makeProject()
        let waiting = Self.makeThread(id: "thr_wait", title: "Need prod key", status: .waitingHuman, updatedAt: 5_000)
        let working = Self.makeThread(id: "thr_work", title: "Running tests", status: .working, updatedAt: 4_000)
        let done = Self.makeThread(id: "thr_done", title: "Merged PR", status: .done, updatedAt: 3_000)

        let pendingProposal = ProjectThreadProposal(
            id: "prop_1",
            projectSlug: "apollo",
            summary: "Split work",
            status: .pending,
            items: [
                ProjectThreadProposalItem(id: "i1", title: "Backend", status: .pending),
                ProjectThreadProposalItem(id: "i2", title: "Started item", status: .started),
            ],
            createdAt: 4_000,
            updatedAt: 4_000
        )
        let resolvedProposal = ProjectThreadProposal(
            id: "prop_done",
            projectSlug: "apollo",
            status: .resolved,
            items: [ProjectThreadProposalItem(id: "i3", title: "Already done", status: .started)],
            createdAt: 1_000,
            updatedAt: 2_000
        )
        let pendingP2P = ProjectP2PApprovalRequest(
            id: "p2p_1",
            fromProjectSlug: "apollo",
            toProjectSlug: "beacon",
            mode: .ask,
            body: "Share API contract?",
            correlationId: "corr_1",
            hop: 1,
            createdAt: 4_500,
            status: .pending
        )
        let deniedP2P = ProjectP2PApprovalRequest(
            id: "p2p_denied",
            fromProjectSlug: "apollo",
            toProjectSlug: "beacon",
            mode: .notify,
            body: "Old request",
            correlationId: "corr_2",
            hop: 1,
            createdAt: 1_000,
            status: .denied
        )

        state.setInfo(
            ProjectInfoResult(
                project: project,
                instructions: "",
                threads: [waiting, working, done],
                pendingProposals: [pendingProposal, resolvedProposal],
                pendingP2PApprovals: [pendingP2P, deniedP2P],
                p2pGrants: []
            )
        )

        let decisions = state.pendingDecisions(for: "apollo", snapshot: nil)
        #expect(!decisions.isEmpty)
        #expect(decisions.proposals.map(\.id) == ["prop_1"])
        #expect(decisions.pendingProposalItemCount == 1)
        #expect(decisions.p2pApprovals.map(\.id) == ["p2p_1"])
        #expect(decisions.waitingThreads.map(\.id) == ["thr_wait"])
        #expect(decisions.totalCount == 3)
    }

    @Test("Quoted root resolution, [[thread:id]] pill parsing, attachedOutput safety, and v3 RPC encoding")
    func quotedRootPillsAttachmentsAndRpcEncoding() throws {
        // 1. Quoted root matches ONLY thread.rootMessageId when present (never hijacks later mid-thread quotes)
        let channelMsg = Self.makeMessage(id: "msg_root", author: .human, content: "Exact user intent", timestamp: 1_000)
        let threadWithRoot = Self.makeThread(id: "thr_1", title: "Audit", rootMessageId: "msg_root")
        let laterQuoteSnapshot = ProjectQuotedMessageSnapshot(
            id: "msg_followup",
            authorKind: "human",
            content: "Later follow-up quote",
            timestamp: 5_000
        )
        let laterRelay = Self.makeMessage(
            id: "tm_85",
            target: "thr_1",
            author: .coordinator(threadId: "main_1"),
            content: "Relay follow-up",
            timestamp: 5_100,
            quotedMessageId: "msg_followup",
            quotedMessage: laterQuoteSnapshot
        )
        // Even if threadMessages contains a later quote for msg_followup, rootMessageId == msg_root resolves msg_root
        let resolvedFromChannel = ProjectsMessagesHelpers.quotedRootMessage(
            for: threadWithRoot,
            threadMessages: [laterRelay],
            channelMessages: [channelMsg],
            hasMoreThreadMessages: true
        )
        #expect(resolvedFromChannel?.id == "msg_root")
        #expect(resolvedFromChannel?.content == "Exact user intent")

        // If rootMessageId is not found in embedded quotes or channelMessages, MUST return nil (no hijacking!)
        let unresolvedRootThread = Self.makeThread(id: "thr_missing", title: "Old", rootMessageId: "msg_archived")
        #expect(
            ProjectsMessagesHelpers.quotedRootMessage(
                for: unresolvedRootThread,
                threadMessages: [laterRelay],
                channelMessages: [channelMsg],
                hasMoreThreadMessages: true
            ) == nil
        )

        // When rootMessageId == nil, only threadMessages.first with !hasMoreThreadMessages may supply root quote
        let noRootThread = Self.makeThread(id: "thr_noroot", title: "No root", rootMessageId: nil)
        let plainFirst = Self.makeMessage(id: "tm_0", target: "thr_noroot", author: .human, content: "Start", timestamp: 1_000)
        #expect(
            ProjectsMessagesHelpers.quotedRootMessage(
                for: noRootThread,
                threadMessages: [plainFirst, laterRelay],
                channelMessages: [channelMsg],
                hasMoreThreadMessages: false
            ) == nil
        )
        #expect(
            ProjectsMessagesHelpers.quotedRootMessage(
                for: noRootThread,
                threadMessages: [laterRelay],
                channelMessages: [channelMsg],
                hasMoreThreadMessages: true
            ) == nil
        )
        #expect(
            ProjectsMessagesHelpers.quotedRootMessage(
                for: noRootThread,
                threadMessages: [laterRelay],
                channelMessages: [channelMsg],
                hasMoreThreadMessages: false
            ) == laterQuoteSnapshot
        )

        // Embedded quote matching rootMessageId wins cleanly
        let embeddedRootSnapshot = ProjectQuotedMessageSnapshot(
            id: "msg_root",
            authorKind: "human",
            content: "Verbatim embedded root",
            timestamp: 1_000
        )
        let rootRelay = Self.makeMessage(
            id: "tm_1",
            target: "thr_1",
            author: .coordinator(threadId: "main_1"),
            content: "Start here",
            timestamp: 1_300,
            quotedMessageId: "msg_root",
            quotedMessage: embeddedRootSnapshot
        )
        #expect(
            ProjectsMessagesHelpers.quotedRootMessage(
                for: threadWithRoot,
                threadMessages: [rootRelay, laterRelay],
                channelMessages: [channelMsg],
                hasMoreThreadMessages: false
            ) == embeddedRootSnapshot
        )

        // 2. [[thread:<id>]] pill parsing preserves prose, supports custom labels, and skips code spans/fences
        let blocks = ProjectsMessagesHelpers.parseThreadPillBlocks(
            "Started [[thread:thr_1]] and [[thread:thr_2|iOS UI]] (`[[thread:inline_ignore]]`).\n```\n[[thread:fence_ignore]]\n```"
        )
        #expect(blocks == [
            .markdown("Started "),
            .threadPill(threadId: "thr_1", label: nil),
            .markdown(" and "),
            .threadPill(threadId: "thr_2", label: "iOS UI"),
            .markdown(" (`[[thread:inline_ignore]]`).\n```\n[[thread:fence_ignore]]\n```"),
        ])

        // 2b. Subscription external URLs build safe GitHub PR URLs and reject unsafe schemes/repos
        let prSub = ProjectSubscriptionSummary.pr(
            id: "sub_pr_url",
            projectSlug: "apollo",
            threadId: "thr_1",
            repo: "glows777/Vela",
            prNumber: 1353,
            events: [.ciStatus],
            intervalSec: 45,
            createdAt: 1_000,
            lastPolledAt: nil,
            state: "open",
            merged: false,
            title: "v3",
            ciStatus: "success",
            reviewState: nil
        )
        #expect(
            ProjectsMessagesHelpers.subscriptionExternalURL(for: prSub)?.absoluteString
                == "https://github.com/glows777/Vela/pull/1353"
        )
        let badPrSub = ProjectSubscriptionSummary.pr(
            id: "sub_pr_bad",
            projectSlug: "apollo",
            threadId: "thr_1",
            repo: "../evil/repo",
            prNumber: 1,
            events: [.ciStatus],
            intervalSec: 45,
            createdAt: 1_000,
            lastPolledAt: nil,
            state: "open",
            merged: false,
            title: "bad",
            ciStatus: nil,
            reviewState: nil
        )
        #expect(ProjectsMessagesHelpers.subscriptionExternalURL(for: badPrSub) == nil)
        let xssSub = ProjectSubscriptionSummary.url(
            id: "sub_xss",
            projectSlug: "apollo",
            threadId: "thr_1",
            url: "javascript:alert(1)",
            intervalSec: 60,
            matchHint: nil,
            createdAt: 1_000,
            lastPolledAt: nil,
            lastStatus: 200,
            lastHash: "h"
        )
        #expect(ProjectsMessagesHelpers.subscriptionExternalURL(for: xssSub) == nil)

        // 3. attachedOutputs rejects traversal, dot/empty segments, backslash/NUL, absolute paths, and javascript: URLs
        let validArtifact = ProjectAttachedOutput(kind: .artifact, label: "Report", pathOrUrl: "library/Artifacts/report.md")
        #expect(ProjectsMessagesHelpers.libraryPreviewNode(for: validArtifact)?.path == "Artifacts/report.md")
        for badPath in ["../etc/passwd", "/etc/passwd", "a\\b.md", "a\0b.md", "a/./b.md", "a//b.md", "a/"] {
            let bad = ProjectAttachedOutput(kind: .file, label: "Bad", pathOrUrl: badPath)
            #expect(ProjectsMessagesHelpers.libraryPreviewNode(for: bad) == nil)
        }
        let okUrl = ProjectAttachedOutput(kind: .url, label: "PR", pathOrUrl: "https://github.com/glows777/Vela/pull/1353")
        #expect(ProjectsMessagesHelpers.safeExternalURL(for: okUrl)?.host == "github.com")
        let badUrl = ProjectAttachedOutput(kind: .url, label: "XSS", pathOrUrl: "javascript:alert(1)")
        #expect(ProjectsMessagesHelpers.safeExternalURL(for: badUrl) == nil)

        // 4. ProjectsScopeRequest encodes setPresenceView & sendMessage cleanly
        let presenceData = try JSONEncoder().encode(
            ProjectsScopeRequest.setPresenceView(
                projectSlug: "apollo",
                view: .thread,
                threadId: "thr_1",
                hasMainDraft: false
            )
        )
        let presenceObj = try #require(JSONSerialization.jsonObject(with: presenceData) as? [String: Any])
        #expect(presenceObj["method"] as? String == "setPresenceView")
        #expect(presenceObj["projectSlug"] as? String == "apollo")
        #expect(presenceObj["view"] as? String == "thread")
        #expect(presenceObj["threadId"] as? String == "thr_1")
        #expect(presenceObj["hasMainDraft"] as? Bool == false)

        let sendData = try JSONEncoder().encode(
            ProjectsScopeRequest.sendMessage(
                projectSlug: "apollo",
                target: "channel",
                content: "Check status",
                quoteMessageId: "msg_root",
                attachedOutputs: [okUrl]
            )
        )
        let sendObj = try #require(JSONSerialization.jsonObject(with: sendData) as? [String: Any])
        #expect(sendObj["method"] as? String == "sendMessage")
        #expect(sendObj["target"] as? String == "channel")
        #expect(sendObj["content"] as? String == "Check status")
        #expect(sendObj["quoteMessageId"] as? String == "msg_root")
    }

    @Test("ProjectPresenceTracker emits explicit hasMainDraft Bool, guards visit tokens, and prevents push/pop/background races")
    func presenceTrackerRaceSafety() {
        var tracker = ProjectPresenceTracker()

        // First open atomically sets foreground + channel (single RPC, explicit hasMainDraft: false)
        let (chTok1, enterCh) = tracker.beginChannelVisit(slug: "apollo", isForeground: true)
        #expect(enterCh == ProjectPresenceSnapshot(slug: "apollo", view: .channel, hasMainDraft: false))

        // Typing draft emits hasMainDraft: true
        let draftOn = tracker.setMainDraft(true, slug: "apollo")
        #expect(draftOn == ProjectPresenceSnapshot(slug: "apollo", view: .channel, hasMainDraft: true))

        // Backgrounding while draft is non-empty MUST emit explicit hasMainDraft: false (never nil!)
        let bgWithDraft = tracker.setForeground(false, slug: "apollo")
        #expect(bgWithDraft == ProjectPresenceSnapshot(slug: "apollo", view: .none, hasMainDraft: false))
        // Returning to foreground restores .channel with active draft preserved
        let fgWithDraft = tracker.setForeground(true, slug: "apollo")
        #expect(fgWithDraft == ProjectPresenceSnapshot(slug: "apollo", view: .channel, hasMainDraft: true))

        // Push race: Thread appears BEFORE Main disappears -> MUST emit hasMainDraft: false and Main leave must NOT clobber
        let (t1Tok, enterT1) = tracker.beginThreadVisit(slug: "apollo", threadId: "thr_1", isForeground: true)
        #expect(enterT1 == ProjectPresenceSnapshot(slug: "apollo", view: .thread, threadId: "thr_1", hasMainDraft: false))
        let lateMainDisappear = tracker.endChannelVisit(slug: "apollo", token: chTok1)
        #expect(lateMainDisappear == nil)
        #expect(tracker.effectiveSnapshot(for: "apollo").view == .thread)

        // Thread switch race: Thread 2 appears BEFORE Thread 1 disappears -> Thread 1 leave is ignored
        let (t2Tok, enterT2) = tracker.beginThreadVisit(slug: "apollo", threadId: "thr_2", isForeground: true)
        #expect(enterT2 == ProjectPresenceSnapshot(slug: "apollo", view: .thread, threadId: "thr_2", hasMainDraft: false))
        let lateT1Disappear = tracker.endThreadVisit(slug: "apollo", token: t1Tok)
        #expect(lateT1Disappear == nil)
        #expect(tracker.effectiveSnapshot(for: "apollo").threadId == "thr_2")

        // Backgrounding emits .none (hasMainDraft: false); returning to foreground restores .thread(thr_2)
        let bg = tracker.setForeground(false, slug: "apollo")
        #expect(bg == ProjectPresenceSnapshot(slug: "apollo", view: .none, hasMainDraft: false))
        let fg = tracker.setForeground(true, slug: "apollo")
        #expect(fg == ProjectPresenceSnapshot(slug: "apollo", view: .thread, threadId: "thr_2", hasMainDraft: false))

        // Pop race: Main appears BEFORE Thread 2 disappears -> once Thread 2 disappears, channel is restored
        let (chTok2, earlyMainAppear) = tracker.beginChannelVisit(slug: "apollo", isForeground: true)
        #expect(earlyMainAppear == nil)
        let t2Leave = tracker.endThreadVisit(slug: "apollo", token: t2Tok)
        #expect(t2Leave == ProjectPresenceSnapshot(slug: "apollo", view: .channel, hasMainDraft: false))

        // Quick re-entry race: new channel visit starts before stale old token ends -> stale leave MUST NOT clobber
        let (chTok3, reentry) = tracker.beginChannelVisit(slug: "apollo", isForeground: true)
        #expect(reentry == nil)
        let staleLeave = tracker.endChannelVisit(slug: "apollo", token: chTok2)
        #expect(staleLeave == nil)
        #expect(tracker.effectiveSnapshot(for: "apollo").view == .channel)

        // Disconnect clears emitted cache so reconnect re-announces .channel in 1 RPC
        tracker.clearEmittedCache()
        let reconnectEmit = tracker.setForeground(true, slug: "apollo")
        #expect(reconnectEmit == ProjectPresenceSnapshot(slug: "apollo", view: .channel, hasMainDraft: false))

        // Leaving channel with active draft MUST emit explicit hasMainDraft: false
        _ = tracker.setMainDraft(true, slug: "apollo")
        let leaveCh = tracker.endChannelVisit(slug: "apollo", token: chTok3)
        #expect(leaveCh == ProjectPresenceSnapshot(slug: "apollo", view: .none, hasMainDraft: false))
    }

    @Test("ProjectMessageDraftStore preserves channel/thread drafts across view mode switches and clears on delete")
    func messageDraftPersistenceAcrossModes() {
        var drafts = ProjectMessageDraftStore()
        #expect(drafts.draft(slug: "apollo") == "")
        #expect(!drafts.hasNonEmptyDraft(slug: "apollo"))

        // Channel and thread drafts stay isolated and survive view destruction/recreation
        drafts.setDraft("Ship auth fix", slug: "apollo", target: "channel")
        drafts.setDraft("Focus on token refresh", slug: "apollo", target: "thr_1")
        drafts.setDraft("   ", slug: "beacon", target: "channel")

        #expect(drafts.draft(slug: "apollo", target: "channel") == "Ship auth fix")
        #expect(drafts.hasNonEmptyDraft(slug: "apollo", target: "channel"))
        #expect(drafts.draft(slug: "apollo", target: "thr_1") == "Focus on token refresh")
        #expect(!drafts.hasNonEmptyDraft(slug: "beacon", target: "channel"))

        // Clearing single target leaves sibling targets intact
        drafts.setDraft("", slug: "apollo", target: "channel")
        #expect(drafts.draft(slug: "apollo", target: "channel") == "")
        #expect(drafts.draft(slug: "apollo", target: "thr_1") == "Focus on token refresh")

        // Deleting project clears all drafts for that project without touching other projects
        drafts.setDraft("Keep me", slug: "beacon", target: "channel")
        drafts.clearProject(slug: "apollo")
        #expect(drafts.draft(slug: "apollo", target: "thr_1") == "")
        #expect(drafts.draft(slug: "beacon", target: "channel") == "Keep me")
    }

    @Test("ProjectsLiveState tracks project_turn_state_changed, hydrates turnStatus from listMessages, and classifies inter-agent messages")
    func turnStatusAndInterAgentHelpers() throws {
        var state = ProjectsLiveState()
        let working = ProjectTurnStatus(
            projectSlug: "apollo",
            target: "channel",
            phase: .working,
            wakeId: "wake_1",
            reason: "user_message",
            startedAt: 1_000,
            updatedAt: 1_100
        )
        state.setMessagesPage(
            ProjectMessagesPageResult(
                projectSlug: "apollo",
                target: "channel",
                messages: [],
                hasMore: false,
                turnStatus: working
            )
        )
        #expect(state.turnStatus(for: "apollo", target: "channel")?.phase == .working)

        let errored = ProjectTurnStatus(
            projectSlug: "apollo",
            target: "channel",
            phase: .error,
            wakeId: "wake_1",
            updatedAt: 2_000,
            error: "hc send failed"
        )
        state.apply(.projectTurnStateChanged(projectSlug: "apollo", target: "channel", status: errored))
        #expect(state.turnStatus(for: "apollo", target: "channel")?.phase == .error)
        #expect(state.turnStatus(for: "apollo", target: "channel")?.error == "hc send failed")

        // Stale older listMessages response MUST NOT overwrite newer live WS turnStatus
        state.setMessagesPage(
            ProjectMessagesPageResult(
                projectSlug: "apollo",
                target: "channel",
                messages: [],
                hasMore: false,
                turnStatus: working
            )
        )
        #expect(state.turnStatus(for: "apollo", target: "channel")?.phase == .error)

        // Authoritative refresh with nil turnStatus clears stale status
        state.setMessagesPage(
            ProjectMessagesPageResult(
                projectSlug: "apollo",
                target: "channel",
                messages: [],
                hasMore: false,
                turnStatus: nil
            )
        )
        #expect(state.turnStatus(for: "apollo", target: "channel") == nil)

        state.apply(.projectTurnStateChanged(projectSlug: "apollo", target: "channel", status: errored))
        state.apply(.projectDeleted(slug: "apollo"))
        #expect(state.turnStatus(for: "apollo", target: "channel") == nil)

        // Inter-agent message classifier matches Desktop
        #expect(ProjectsMessagesHelpers.isInterAgentMessage(target: "thr_1", author: .coordinator(threadId: nil)))
        #expect(ProjectsMessagesHelpers.isInterAgentMessage(target: "channel", author: .thread(threadId: "thr_1", threadTitle: nil)))
        #expect(!ProjectsMessagesHelpers.isInterAgentMessage(target: "channel", author: .coordinator(threadId: nil)))
        #expect(!ProjectsMessagesHelpers.isInterAgentMessage(target: "thr_1", author: .thread(threadId: "thr_1", threadTitle: nil)))
        #expect(!ProjectsMessagesHelpers.isInterAgentMessage(target: "thr_1", author: .human))

        // sendMessage encodes optional attachments cleanly
        let att = HerdrQueueAttachmentInput(
            name: "shot.png",
            mimeType: "image/png",
            isImage: true,
            size: 12,
            dataBase64: "AQID"
        )
        let data = try JSONEncoder().encode(
            ProjectsScopeRequest.sendMessage(
                projectSlug: "apollo",
                target: "channel",
                content: "",
                attachments: [att]
            )
        )
        let obj = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let encodedAtts = try #require(obj["attachments"] as? [[String: Any]])
        #expect(encodedAtts.count == 1)
        #expect(encodedAtts[0]["name"] as? String == "shot.png")
    }

    @Test("ProjectForwardedParser folds Projects v3 Wake Context inter-agent envelopes while keeping user_message uncollapsed")
    func v3WakeContextEnvelopeParsing() {
        let relay = """
        [Wake Context — applies to this wake turn only]
        current_time: 2026-12-30T01:28:00.000Z
        wake_reason: relay

        --- Event (type=relay, thread_id=thr_1) ---
        Please inspect the gateway architecture.
        """
        let parsedRelay = ProjectForwardedParser.parse(relay)
        #expect(parsedRelay?.kind == .coordinatorRelay)
        #expect(parsedRelay?.threadId == "thr_1")

        let threadMsg = """
        [Wake Context — applies to this wake turn only]
        wake_reason: thread_message

        --- Event (type=thread_message, thread_id=thr_1, thread_title="Gateway v7") ---
        Benchmarks finished cleanly.
        """
        let parsedThread = ProjectForwardedParser.parse(threadMsg)
        #expect(parsedThread?.kind == .threadUpdate)
        #expect(parsedThread?.threadTitle == "Gateway v7")
        #expect(parsedThread?.threadId == "thr_1")

        let p2p = """
        [Wake Context — applies to this wake turn only]
        wake_reason: p2p_message

        [Cross-Project Message · notify · from Backend (backend)]
        correlationId: corr_1
        API deployed.
        """
        let parsedP2P = ProjectForwardedParser.parse(p2p)
        #expect(parsedP2P?.kind == .crossProject)
        #expect(parsedP2P?.fromName == "Backend")

        let userMsg = """
        [Wake Context — applies to this wake turn only]
        wake_reason: user_message

        --- Event (type=user_message) ---
        Open a thread to discuss v7.
        """
        #expect(ProjectForwardedParser.parse(userMsg) == nil)

        // Repeated unanchored substrings stay strictly O(N) and resolve the true anchored thread_title
        let unanchoredNoise = String(repeating: "xthread_title=\"fake\" ", count: 1_500)
        let adversarial = """
        [Wake Context — applies to this wake turn only]
        wake_reason: thread_message

        --- Event (type=thread_message, \(unanchoredNoise), thread_id=thr_2, thread_title="Real Title") ---
        Done.
        """
        let parsedAdv = ProjectForwardedParser.parse(adversarial)
        #expect(parsedAdv?.kind == .threadUpdate)
        #expect(parsedAdv?.threadTitle == "Real Title")
    }

    @Test("Empty message stream stays blank while working, preserves fresh channel starter, and shows quiet empty copy when idle")
    func emptyMessageStreamPresentationStates() {
        func term(_ state: String, turn: Int = 1) -> HerdrTerminal {
            HerdrTerminal(
                address: "t-1", title: "Worker", labels: [:], argv: ["claude"], cwd: "/repo",
                state: "live", createdMs: 1_000, cols: 80, rows: 24, keep: true, turn: turn,
                reported: true, status: HerdrStatus(state: state, app: "claude"), records: [:], identity: "id-1"
            )
        }
        func present(
            loading: Bool = false, channel: Bool = false, hasMain: Bool = false,
            phase: ProjectTurnPhase? = nil, terminal: HerdrTerminal? = nil, thread: ProjectThreadRef? = nil
        ) -> ProjectMessageStreamEmptyPresentation {
            let status = phase.map { ProjectTurnStatus(projectSlug: "apollo", target: channel ? "channel" : "thr_1", phase: $0, updatedAt: 1_000) }
            return ProjectsMessagesHelpers.emptyStreamPresentation(
                isLoading: loading, isChannel: channel, hasMainSession: hasMain,
                turnStatus: status, terminal: terminal, thread: thread
            )
        }
        let idleT0 = term("idle", turn: 0), idleT1 = term("idle", turn: 1)
        let workingT = term("working"), blockedT = term("blocked")
        let workThr = Self.makeThread(id: "thr_work", title: "Working", status: .working)
        let idleThr = Self.makeThread(id: "thr_idle", title: "Idle", status: .readyForReview)

        #expect(present(loading: true, terminal: workingT, thread: workThr) == .loading)
        for phase in [ProjectTurnPhase.waking, .working, .nudging] {
            #expect(present(phase: phase, terminal: idleT1, thread: idleThr) == .workingBlank)
            #expect(present(channel: true, hasMain: true, phase: phase, terminal: idleT1) == .workingBlank)
        }
        #expect(present(terminal: workingT, thread: idleThr) == .workingBlank)
        #expect(present(terminal: idleT0, thread: workThr) == .workingBlank)
        #expect(present(terminal: nil, thread: workThr) == .workingBlank)

        #expect(present(terminal: idleT1, thread: workThr) == .quietEmptyThread)
        #expect(present(terminal: blockedT, thread: workThr) == .quietEmptyThread)
        for settled in [ProjectTurnPhase.error, .silent, .completed, .holding] {
            #expect(present(phase: settled, terminal: idleT0, thread: workThr) == .quietEmptyThread)
        }
        #expect(present(channel: true, hasMain: false) == .freshChannelStarter)
        #expect(present(channel: true, hasMain: true, terminal: idleT1) == .quietEmptyChannel)
    }
}
