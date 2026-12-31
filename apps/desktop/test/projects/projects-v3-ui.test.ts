import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { formatStartupBlockedMessage } from '../../src/main/herdr/screen-state/index.ts'
import {
  discardComposerDraft,
  listHerdrDraftAddresses,
  seedComposerDraftForTest,
  subscribeComposerDraftPresence,
} from '../../src/renderer/components/composer-drafts.ts'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { OverviewPendingDecisions } from '../../src/renderer/projects/overview-pending-decisions.tsx'
import { OverviewThreadsTab } from '../../src/renderer/projects/overview-threads.tsx'
import {
  ProjectInlineContext,
  type ProjectInlineContextValue,
} from '../../src/renderer/projects/project-inline-context.tsx'
import {
  ProjectMessageComposer,
  ProjectMessageModeSwitch,
  ProjectQuotedRootBanner,
  ProjectSubscriptionBadges,
} from '../../src/renderer/projects/project-message-controls.tsx'
import {
  buildLibraryNodeForAttachedArtifact,
  buildSafePrUrl,
  openAttachedOutput,
  parseSafeHttpUrl,
} from '../../src/renderer/projects/project-message-helpers.ts'
import { ProjectMessageStream } from '../../src/renderer/projects/project-message-stream.tsx'
import {
  applyProjectMessageEvent,
  EMPTY_MESSAGE_FEED,
  getProjectMessageDraft,
  getProjectMessagesSnapshotForTest,
  loadProjectMessages,
  loadProjectSubscriptions,
  mergeProjectMessagePage,
  mergeProjectMessages,
  projectMessageFeedKey,
  reportProjectPresenceView,
  resetProjectMessagesStoreForTest,
  resolveQuotedRootMessage,
  sendProjectMessageV3,
  setProjectMainMessagesDraft,
  setProjectMessageDraft,
} from '../../src/renderer/projects/project-messages-store.ts'
import {
  findRetryableHumanPrompt,
  ProjectTurnStatusBar,
} from '../../src/renderer/projects/project-turn-status-bar.tsx'
import {
  applyProjectsBridgeEvent,
  resetProjectsStoreForTest,
} from '../../src/renderer/projects/projects-store.ts'
import {
  type P2PApprovalRequest,
  type ProjectAttachedOutput,
  type ProjectMessage,
  type ProjectSubscriptionSummary,
  type ProjectThreadProposal,
  type ProjectThreadRef,
  STARTUP_BLOCKED_RECOVERING_REASON,
} from '../../src/shared/projects.ts'

const origWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  resetProjectsStoreForTest()
  resetProjectMessagesStoreForTest()
  discardComposerDraft('herdr:local/standalone-1')
  applyLocalePreference('en', undefined, false)
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

function makeMessage(
  id: string,
  overrides: Partial<ProjectMessage> = {},
): ProjectMessage {
  return {
    id,
    projectSlug: 'vela-core',
    target: 'channel',
    author: { kind: 'human' },
    content: `Message ${id}`,
    timestamp: Date.UTC(2026, 11, 29, 10, 0, 0),
    ...overrides,
  }
}

function makeThread(
  id: string,
  overrides: Partial<ProjectThreadRef> = {},
): ProjectThreadRef {
  const now = Date.UTC(2026, 11, 29, 10, 0, 0)
  return {
    id,
    title: `Thread ${id}`,
    terminalAddress: `local/proj-vela-core-${id}`,
    machine: null,
    engine: 'codex',
    status: 'working',
    pinned: false,
    branch: `feat/${id}`,
    worktreePath: `/tmp/wt/${id}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeInlineCtx(
  threads: readonly ProjectThreadRef[] = [],
  overrides: Partial<ProjectInlineContextValue> = {},
): ProjectInlineContextValue {
  return {
    projectSlug: 'vela-core',
    projectName: 'Vela Core',
    projectNameBySlug: new Map([
      ['vela-core', 'Vela Core'],
      ['vela-website', 'Vela Website'],
    ]),
    defaultThreadEngine: 'codex',
    activeThreadId: null,
    threadsById: new Map(threads.map((t) => [t.id, t])),
    effectiveStatusById: new Map(threads.map((t) => [t.id, t.status])),
    proposalsById: new Map(),
    p2pById: new Map(),
    onOpenThread: () => {},
    onStartProposalItem: async () => {},
    onDismissProposalItem: async () => {},
    onStartAllProposal: async () => {},
    onResolveP2P: async () => {},
    ...overrides,
  }
}

describe('Projects v3 message & subscription store', () => {
  test('mergeProjectMessages deduplicates by id and maintains chronological order', () => {
    const m1 = makeMessage('msg_1', { timestamp: 200, content: 'old' })
    const m2 = makeMessage('msg_2', { timestamp: 100, content: 'earlier' })
    const m1Updated = makeMessage('msg_1', {
      timestamp: 200,
      content: 'updated',
    })
    const m3 = makeMessage('msg_3', { timestamp: 300, content: 'latest' })

    const merged = mergeProjectMessages([m1, m2], [m3, m1Updated])
    expect(merged.map((m) => [m.id, m.content])).toEqual([
      ['msg_2', 'earlier'],
      ['msg_1', 'updated'],
      ['msg_3', 'latest'],
    ])
  })

  test('loadProjectMessages preserves mid-flight broadcasts and sendProjectMessageV3 deduplicates live echo', async () => {
    let resolveList!: (val: unknown) => void
    const sentCalls: Array<Record<string, unknown>> = []
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        projects: {
          listMessages: () =>
            new Promise((resolve) => {
              resolveList = resolve
            }),
          sendMessage: async (arg: Record<string, unknown>) => {
            sentCalls.push(arg)
            return {
              projectSlug: 'vela-core',
              target: 'channel',
              message: makeMessage('msg_sent', {
                content: String(arg.content),
                timestamp: 300,
              }),
            }
          },
        },
      },
    }

    const loadPromise = loadProjectMessages('vela-core', 'channel')
    // Live event arrives mid-flight before listMessages resolves
    applyProjectsBridgeEvent({
      type: 'project_message_appended',
      projectSlug: 'vela-core',
      target: 'channel',
      message: makeMessage('msg_live', {
        timestamp: 200,
        author: { kind: 'coordinator' },
        content: 'Live Coordinator update',
      }),
    })

    resolveList({
      projectSlug: 'vela-core',
      target: 'channel',
      messages: [makeMessage('msg_hist', { timestamp: 100, content: 'First' })],
      hasMore: true,
    })
    await loadPromise

    const key = projectMessageFeedKey('vela-core', 'channel')
    expect(
      getProjectMessagesSnapshotForTest().feedsByKey[key]?.messages.map(
        (m) => m.id,
      ),
    ).toEqual(['msg_hist', 'msg_live'])
    expect(getProjectMessagesSnapshotForTest().feedsByKey[key]?.hasMore).toBe(
      true,
    )

    // Send a message, then echo the same message via live bridge event -> 0 duplicates
    const sent = await sendProjectMessageV3(
      'vela-core',
      'channel',
      'Ship slice 4a',
    )
    expect(sent.id).toBe('msg_sent')
    expect(sentCalls).toHaveLength(1)
    applyProjectsBridgeEvent({
      type: 'project_message_appended',
      projectSlug: 'vela-core',
      target: 'channel',
      message: sent,
    })
    expect(
      getProjectMessagesSnapshotForTest().feedsByKey[key]?.messages.map(
        (m) => m.id,
      ),
    ).toEqual(['msg_hist', 'msg_live', 'msg_sent'])
  })

  test('subscriptions load, live-update, and clean up on project_deleted', async () => {
    const subPr: ProjectSubscriptionSummary = {
      id: 'sub_pr_1',
      kind: 'pr',
      projectSlug: 'vela-core',
      threadId: 'th-1',
      repo: 'glows777/Vela',
      prNumber: 1353,
      events: ['ci_status', 'merged'],
      intervalSec: 60,
      createdAt: 1000,
      lastPolledAt: 2000,
      state: 'open',
      merged: false,
      title: 'Projects v3 wiring',
      ciStatus: 'passing',
      reviewState: 'approved',
    }
    const subUrl: ProjectSubscriptionSummary = {
      id: 'sub_url_1',
      kind: 'url',
      projectSlug: 'vela-core',
      threadId: 'th-1',
      url: 'https://status.example.com/deploy',
      intervalSec: 60,
      matchHint: 'green',
      createdAt: 1500,
      lastPolledAt: 2500,
      lastStatus: 200,
      lastHash: 'abc123',
    }

    ;(globalThis as { window?: unknown }).window = {
      vela: {
        projects: {
          listSubscriptions: async () => ({
            projectSlug: 'vela-core',
            subscriptions: [subPr],
          }),
        },
      },
    }

    await loadProjectSubscriptions('vela-core')
    expect(
      getProjectMessagesSnapshotForTest().subscriptionsByKey[
        'vela-core'
      ]?.items.map((s) => s.id),
    ).toEqual(['sub_pr_1'])

    applyProjectMessageEvent({
      type: 'project_subscriptions_changed',
      projectSlug: 'vela-core',
      subscriptions: [subPr, subUrl],
    })
    expect(
      getProjectMessagesSnapshotForTest().subscriptionsByKey[
        'vela-core'
      ]?.items.map((s) => s.id),
    ).toEqual(['sub_pr_1', 'sub_url_1'])

    applyProjectsBridgeEvent({ type: 'project_deleted', slug: 'vela-core' })
    expect(
      getProjectMessagesSnapshotForTest().subscriptionsByKey['vela-core'],
    ).toBeUndefined()
  })

  test('resolveQuotedRootMessage reads leading snapshot and falls back to channel rootMessageId', () => {
    const quoted = {
      id: 'msg_root_1',
      authorKind: 'human' as const,
      content: 'Refactor Projects UI to pure Message Log',
      timestamp: 100,
    }
    const fromThread = resolveQuotedRootMessage(
      { id: 'th-1', rootMessageId: 'msg_root_1' },
      [
        makeMessage('msg_relay', {
          target: 'th-1',
          author: { kind: 'coordinator' },
          quotedMessageId: 'msg_root_1',
          quotedMessage: quoted,
        }),
      ],
      [],
    )
    expect(fromThread).toEqual(quoted)

    const fromChannelFallback = resolveQuotedRootMessage(
      { id: 'th-2', rootMessageId: 'msg_root_2' },
      [],
      [
        makeMessage('msg_root_2', {
          content: 'Verify iOS parity and localization',
          timestamp: 250,
        }),
      ],
    )
    expect(fromChannelFallback).toEqual({
      id: 'msg_root_2',
      authorKind: 'human',
      content: 'Verify iOS parity and localization',
      timestamp: 250,
    })

    // Never hijack a later unrelated mid-thread quote when rootMessageId points elsewhere
    const unrelatedLaterQuote = makeMessage('msg_later', {
      target: 'th-3',
      author: { kind: 'coordinator' },
      quotedMessageId: 'msg_other',
      quotedMessage: {
        id: 'msg_other',
        authorKind: 'human',
        content: 'Unrelated follow-up quote',
        timestamp: 500,
      },
    })
    expect(
      resolveQuotedRootMessage(
        { id: 'th-3', rootMessageId: 'msg_root_missing' },
        [unrelatedLaterQuote],
        [],
      ),
    ).toBeNull()

    // When rootMessageId is absent and hasMore is true, do not treat partial page[0] as root
    expect(
      resolveQuotedRootMessage({ id: 'th-4' }, [unrelatedLaterQuote], [], true),
    ).toBeNull()
  })

  test('mergeProjectMessagePage avoids offline reconnect gaps and never resurrects hasMore=false', () => {
    const cachedFull = {
      ...EMPTY_MESSAGE_FEED,
      loaded: true,
      hasMore: false,
      messages: [
        makeMessage('m1', { timestamp: 100 }),
        makeMessage('m2', { timestamp: 200 }),
        makeMessage('m3', { timestamp: 300 }),
      ],
    }
    // Refreshing latest window overlapping m2..m3 preserves hasMore=false
    const refreshed = mergeProjectMessagePage(
      cachedFull,
      [
        makeMessage('m2', { timestamp: 200 }),
        makeMessage('m3', { timestamp: 300 }),
        makeMessage('m4', { timestamp: 400 }),
      ],
      { isPagination: false, hasMore: true },
    )
    expect(refreshed.hasMore).toBe(false)
    expect(refreshed.messages.map((m) => m.id)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
    ])

    // Offline gap with zero overlap & hasMore=true drops stale prefix while keeping newer live message
    const staleWithLive = {
      ...EMPTY_MESSAGE_FEED,
      loaded: true,
      hasMore: false,
      messages: [
        makeMessage('m1', { timestamp: 100 }),
        makeMessage('m2', { timestamp: 200 }),
        makeMessage('m141', { timestamp: 14_100 }),
      ],
    }
    const afterGap = mergeProjectMessagePage(
      staleWithLive,
      [
        makeMessage('m61', { timestamp: 6_100 }),
        makeMessage('m140', { timestamp: 14_000 }),
      ],
      { isPagination: false, hasMore: true },
    )
    expect(afterGap.hasMore).toBe(true)
    expect(afterGap.messages.map((m) => m.id)).toEqual(['m61', 'm140', 'm141'])

    // Offline gap where a mid-flight live event overlapped the fetched tail (`m140`)
    // MUST still drop disconnected older prefix (`m1, m2`) instead of hiding gap before `m61`
    const tailOverlapWithGap = {
      ...EMPTY_MESSAGE_FEED,
      loaded: true,
      hasMore: false,
      messages: [
        makeMessage('m1', { timestamp: 100 }),
        makeMessage('m2', { timestamp: 200 }),
        makeMessage('m140', { timestamp: 14_000 }),
        makeMessage('m141', { timestamp: 14_100 }),
      ],
    }
    const afterTailGap = mergeProjectMessagePage(
      tailOverlapWithGap,
      [
        makeMessage('m61', { timestamp: 6_100 }),
        makeMessage('m140', { timestamp: 14_000 }),
      ],
      { isPagination: false, hasMore: true },
    )
    expect(afterTailGap.hasMore).toBe(true)
    expect(afterTailGap.messages.map((m) => m.id)).toEqual([
      'm61',
      'm140',
      'm141',
    ])
  })

  test('reportProjectPresenceView and Main Messages draft sync share single authoritative HerdrClientPresence writer without listener-order clobber', async () => {
    const presenceCalls: Array<Record<string, unknown>> = []
    const draftCalls: string[][] = []
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        projects: {
          setPresenceView: async (arg: Record<string, unknown>) => {
            presenceCalls.push(arg)
            return { projectSlug: String(arg.projectSlug), ok: true }
          },
        },
        herdr: {
          setDraftTerminals: async (terminals: string[]) => {
            draftCalls.push(terminals)
          },
        },
      },
    }

    // Mirror exact `app.tsx` registration order: project draft registered before `useHerdrDraftPresenceSync`
    setProjectMainMessagesDraft('vela-core', 'local/main-vela-core', true)
    let lastKey = ''
    const syncLikeHerdrRouteView = () => {
      const next = listHerdrDraftAddresses()
      const key = next.join('\0')
      if (key === lastKey) return
      lastKey = key
      draftCalls.push(next)
    }
    syncLikeHerdrRouteView()
    const unsub = subscribeComposerDraftPresence(syncLikeHerdrRouteView)

    try {
      expect(draftCalls[draftCalls.length - 1]).toEqual([
        'local/main-vela-core',
      ])

      // Standalone Herdr draft changes while Main Messages draft is active -> BOTH preserved, ZERO clobber
      seedComposerDraftForTest('herdr:local/standalone-1', 'Standalone draft')
      expect(draftCalls[draftCalls.length - 1]).toEqual([
        'local/main-vela-core',
        'local/standalone-1',
      ])

      // Clearing Main Messages draft preserves standalone Herdr draft
      setProjectMainMessagesDraft('vela-core', 'local/main-vela-core', false)
      expect(draftCalls[draftCalls.length - 1]).toEqual(['local/standalone-1'])

      // Presence view dedups identical consecutive updates and supports force on focus return
      reportProjectPresenceView('vela-core', {
        view: 'channel',
        threadId: null,
        hasMainDraft: true,
      })
      reportProjectPresenceView('vela-core', {
        view: 'channel',
        threadId: null,
        hasMainDraft: true,
      })
      expect(presenceCalls).toHaveLength(1)
      reportProjectPresenceView(
        'vela-core',
        { view: 'channel', threadId: null, hasMainDraft: true },
        { force: true },
      )
      expect(presenceCalls).toHaveLength(2)

      // Per-stream message drafts stay strictly isolated by key and clear on project_deleted
      setProjectMessageDraft('vela-core:channel', 'Draft A')
      setProjectMessageDraft('other-proj:channel', 'Draft B')
      expect(getProjectMessageDraft('vela-core:channel')).toBe('Draft A')
      expect(getProjectMessageDraft('other-proj:channel')).toBe('Draft B')
      applyProjectsBridgeEvent({ type: 'project_deleted', slug: 'vela-core' })
      expect(getProjectMessageDraft('vela-core:channel')).toBe('')
      expect(getProjectMessageDraft('other-proj:channel')).toBe('Draft B')
    } finally {
      unsub()
    }
  })
})

describe('Projects v3 attached_outputs helpers & URL security', () => {
  test('buildLibraryNodeForAttachedArtifact normalizes library paths and parseSafeHttpUrl blocks unsafe schemes', () => {
    const node = buildLibraryNodeForAttachedArtifact(
      {
        kind: 'artifact',
        label: 'Architecture Spec',
        pathOrUrl: 'library/Artifacts/projects-v3-spec.md',
        description: 'Canonical harness architecture',
      },
      'th-1',
    )
    expect(node).not.toBeNull()
    expect(node!.path).toBe('Artifacts/projects-v3-spec.md')
    expect(node!.name).toBe('projects-v3-spec.md')
    expect(node!.fileCategory).toBe('markdown')
    expect(node!.sourceThreadId).toBe('th-1')

    // Reject absolute paths, home paths, Windows drives, URLs, other projects' /library/, traversal, backslashes, NUL, and empty segments
    for (const badPath of [
      '/etc/passwd',
      '~/secret.md',
      'C:/Windows/win.ini',
      'https://evil.com/library/x.md',
      '/Users/dev/.vela/projects/other/library/x.md',
      'Artifacts/../../etc/passwd',
      'Artifacts\\secret.md',
      'Artifacts//secret.md',
      'Artifacts/./secret.md',
      'Artifacts/a\0b.md',
    ]) {
      expect(
        buildLibraryNodeForAttachedArtifact({
          kind: 'artifact',
          label: 'Bad',
          pathOrUrl: badPath,
        }),
      ).toBeNull()
    }

    // Strict GitHub PR URL validation
    expect(buildSafePrUrl('glows777/Vela', 1353)).toBe(
      'https://github.com/glows777/Vela/pull/1353',
    )
    for (const [repo, num] of [
      ['glows777/Vela', 0],
      ['glows777/Vela', -5],
      ['glows777/Vela', 1.5],
      ['../evil/repo', 1],
      ['owner/..', 1],
      ['./repo', 1],
      ['evil.com/a/b', 1],
      ['owner/repo#frag', 1],
    ] as const) {
      expect(buildSafePrUrl(repo, num)).toBeNull()
    }

    expect(
      parseSafeHttpUrl('https://github.com/glows777/Vela/pull/1353'),
    ).toEqual({
      href: 'https://github.com/glows777/Vela/pull/1353',
      display: 'github.com/glows777/Vela/pull/1353',
    })
    expect(parseSafeHttpUrl('javascript:alert(1)')).toBeNull()
    expect(parseSafeHttpUrl('file:///etc/passwd')).toBeNull()
  })

  test('openAttachedOutput dispatches artifact, local file reveal, and safe URL cleanly', async () => {
    const openedArtifacts: string[] = []
    const revealedPaths: string[] = []
    const openedUrls: string[] = []

    ;(globalThis as { window?: unknown }).window = {
      vela: {
        revealPath: async (p: string) => {
          revealedPaths.push(p)
        },
        openMessageLink: async (url: string) => {
          openedUrls.push(url)
        },
      },
    }

    const artifactOut: ProjectAttachedOutput = {
      kind: 'artifact',
      label: 'Design Audit',
      pathOrUrl: 'Artifacts/audit.md',
    }
    expect(
      await openAttachedOutput(artifactOut, {
        sourceThreadId: 'th-1',
        invalidUrlMessage: 'invalid url',
        onOpenArtifact: (out) => openedArtifacts.push(out.pathOrUrl),
      }),
    ).toBeNull()
    expect(openedArtifacts).toEqual(['Artifacts/audit.md'])

    const fileOut: ProjectAttachedOutput = {
      kind: 'file',
      label: 'Store Diff',
      pathOrUrl: '/Users/dev/Vela/src/store.ts',
    }
    expect(
      await openAttachedOutput(fileOut, { invalidUrlMessage: 'invalid url' }),
    ).toBeNull()
    expect(revealedPaths).toEqual(['/Users/dev/Vela/src/store.ts'])

    const urlOut: ProjectAttachedOutput = {
      kind: 'url',
      label: 'PR #1353',
      pathOrUrl: 'https://github.com/glows777/Vela/pull/1353',
    }
    expect(
      await openAttachedOutput(urlOut, { invalidUrlMessage: 'invalid url' }),
    ).toBeNull()
    expect(openedUrls).toEqual(['https://github.com/glows777/Vela/pull/1353'])

    const badUrlOut: ProjectAttachedOutput = {
      kind: 'url',
      label: 'Unsafe',
      pathOrUrl: 'javascript:void(0)',
    }
    expect(
      await openAttachedOutput(badUrlOut, { invalidUrlMessage: 'invalid url' }),
    ).toBe('invalid url')
    expect(openedUrls).toHaveLength(1)

    for (const badArtifactPath of [
      'Artifacts/../../etc/passwd',
      '/etc/passwd',
      'https://evil.com/library/x.md',
    ]) {
      expect(
        await openAttachedOutput(
          {
            kind: 'artifact',
            label: 'Bad Artifact',
            pathOrUrl: badArtifactPath,
          },
          {
            invalidUrlMessage: 'invalid url',
            invalidPathMessage: 'invalid path',
            onOpenArtifact: (out) => openedArtifacts.push(out.pathOrUrl),
          },
        ),
      ).toBe('invalid path')
    }
    expect(openedArtifacts).toEqual(['Artifacts/audit.md'])

    expect(
      await openAttachedOutput(
        {
          kind: 'file',
          label: 'Bad File',
          pathOrUrl: '/Users/dev/../../etc/passwd',
        },
        {
          invalidUrlMessage: 'invalid url',
          invalidPathMessage: 'invalid path',
        },
      ),
    ).toBe('invalid path')
    expect(revealedPaths).toEqual(['/Users/dev/Vela/src/store.ts'])
  })
})

describe('Projects v3 pure Message Stream, controls, Pending Decisions & bilingual SSR', () => {
  function renderStreamHtml(
    ctx: ProjectInlineContextValue,
    messages: ProjectMessage[],
    extra?: { terminalAddress?: string; composerDraftKey?: string },
  ): string {
    return renderToStaticMarkup(
      createElement(
        ProjectInlineContext.Provider,
        { value: ctx },
        createElement(ProjectMessageStream, {
          projectSlug: 'vela-core',
          target: 'channel',
          messages,
          hasMore: false,
          loading: false,
          loadingEarlier: false,
          loaded: true,
          error: null,
          ...extra,
        }),
      ),
    )
  }

  test('ProjectMessageStream renders pure messages with timestamps, [[thread]] pills, attached_outputs, and zero thinking/tool chrome', () => {
    const thread = makeThread('th-1', {
      title: 'Auth Hardening',
      status: 'waiting_human',
    })
    const ctx = makeInlineCtx([thread])
    const messages: ProjectMessage[] = [
      makeMessage('m-1', {
        author: { kind: 'human' },
        content: 'Please audit token rotation',
        timestamp: Date.UTC(2026, 11, 29, 10, 5, 0),
      }),
      makeMessage('m-2', {
        author: { kind: 'coordinator' },
        content:
          'Completed review in [[thread:th-1|Auth Hardening]]. Attached full report.',
        timestamp: Date.UTC(2026, 11, 29, 10, 7, 0),
        attachedOutputs: [
          {
            kind: 'artifact',
            label: 'Token Audit Report',
            pathOrUrl: 'Artifacts/token-audit.md',
            description: 'Zero replay vectors found',
          },
          {
            kind: 'url',
            label: 'PR #1353',
            pathOrUrl: 'https://github.com/glows777/Vela/pull/1353',
          },
        ],
      }),
    ]

    const html = renderStreamHtml(ctx, messages)

    expect(html).toContain('Please audit token rotation')
    expect(html).toContain('data-project-message-time="m-1"')
    expect(html).toContain('data-project-thread-pill="th-1"')
    expect(html).toContain('Auth Hardening')
    expect(html).toContain('Token Audit Report')
    expect(html).toContain('data-attached-output-kind="artifact"')
    expect(html).toContain('data-attached-output-kind="url"')
    expect(html).not.toContain('no_reply_needed')
    expect(html).not.toContain('Thought for')
  })

  test('renders Quoted Root banner, Subscription badges, and bilingual [Messages | Session] toggle', () => {
    const subs: ProjectSubscriptionSummary[] = [
      {
        id: 'sub-pr',
        kind: 'pr',
        projectSlug: 'vela-core',
        threadId: 'th-1',
        repo: 'glows777/Vela',
        prNumber: 1353,
        events: ['ci_status'],
        intervalSec: 60,
        createdAt: 1,
        lastPolledAt: 2,
        state: 'open',
        merged: false,
        title: 'Wire v3',
        ciStatus: 'passing',
        reviewState: null,
      },
      {
        id: 'sub-url',
        kind: 'url',
        projectSlug: 'vela-core',
        threadId: 'th-1',
        url: 'https://ci.example.com/builds/42',
        intervalSec: 60,
        createdAt: 1,
        lastPolledAt: 2,
        lastStatus: 200,
        lastHash: 'aaa',
      },
    ]

    const enHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(ProjectMessageModeSwitch, {
          value: 'messages',
          onChange: () => {},
          dataAttr: 'main:vela-core',
        }),
        createElement(ProjectQuotedRootBanner, {
          quoted: {
            id: 'msg_root',
            authorKind: 'human',
            content: 'Ship pure Channel Message Log without raw CLI noise.',
            timestamp: Date.UTC(2026, 11, 29, 9, 30, 0),
          },
        }),
        createElement(ProjectSubscriptionBadges, {
          threadId: 'th-1',
          subscriptions: subs,
        }),
      ),
    )
    expect(enHtml).toContain('Messages')
    expect(enHtml).toContain('Session')
    expect(enHtml).toContain('Original request')
    expect(enHtml).toContain(
      'Ship pure Channel Message Log without raw CLI noise.',
    )
    expect(enHtml).toContain('#1353')
    expect(enHtml).toContain('ci.example.com/builds/42')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(ProjectMessageModeSwitch, {
          value: 'messages',
          onChange: () => {},
          dataAttr: 'main:vela-core',
        }),
        createElement(ProjectQuotedRootBanner, {
          quoted: {
            id: 'msg_root',
            authorKind: 'human',
            content: '保持纯消息流视图。',
            timestamp: Date.UTC(2026, 11, 29, 9, 30, 0),
          },
        }),
      ),
    )
    expect(zhHtml).toContain('消息')
    expect(zhHtml).toContain('会话')
    expect(zhHtml).toContain('原始需求')
  })

  test('OverviewPendingDecisions hides when empty and aggregates Proposals, P2P approvals, and waiting_human threads', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(OverviewPendingDecisions, {
        waitingThreads: [],
        onOpenThread: () => {},
      }),
    )
    expect(emptyHtml).toBe('')

    const proposal: ProjectThreadProposal = {
      id: 'prop-1',
      projectSlug: 'vela-core',
      summary: 'Parallel UI slices',
      status: 'pending',
      items: [
        {
          id: 'item-1',
          title: 'Desktop Messages UI',
          status: 'pending',
        },
      ],
      createdAt: 100,
      updatedAt: 100,
    }
    const p2p: P2PApprovalRequest = {
      id: 'p2p-1',
      fromProjectSlug: 'vela-core',
      toProjectSlug: 'vela-website',
      mode: 'ask',
      body: 'Ready to publish v3 docs?',
      correlationId: 'corr-1',
      hop: 1,
      status: 'pending',
      createdAt: 200,
    }
    const waitingThread = makeThread('th-wait', {
      title: 'Confirm DB migration',
      status: 'waiting_human',
    })

    const html = renderToStaticMarkup(
      createElement(OverviewThreadsTab, {
        threads: [waitingThread],
        terminalsByAddress: new Map(),
        todosByThreadId: {},
        worktreeMetaById: new Map(),
        pendingProposals: [proposal],
        pendingP2PApprovals: [p2p],
        projectNameBySlug: new Map([
          ['vela-core', 'Vela Core'],
          ['vela-website', 'Vela Website'],
        ]),
        searchOpen: false,
        searchQuery: '',
        onSearchQueryChange: () => {},
        onOpenThread: () => {},
        onStartProposalItem: async () => {},
        onDismissProposalItem: async () => {},
        onStartAllProposal: async () => {},
        onResolveP2P: async () => {},
      }),
    )

    expect(html).toContain('data-overview-pending-decisions="true"')
    expect(html).toContain('Pending decisions')
    expect(html).toContain('data-decision-proposal="prop-1"')
    expect(html).toContain('Desktop Messages UI')
    expect(html).toContain('data-decision-p2p="p2p-1"')
    expect(html).toContain('Allow once')
    expect(html).toContain('Always allow')
    expect(html).toContain('Deny')
    expect(html).toContain('data-decision-waiting-thread="th-wait"')
    expect(html).toContain('Confirm DB migration')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(OverviewPendingDecisions, {
        pendingProposals: [proposal],
        pendingP2PApprovals: [p2p],
        waitingThreads: [{ thread: waitingThread, step: '等待确认' }],
        onOpenThread: () => {},
        onResolveP2P: async () => {},
      }),
    )
    expect(zhHtml).toContain('待办决策')
    expect(zhHtml).toContain('线程提案')
    expect(zhHtml).toContain('待你介入')
  })

  test('ProjectMessageComposer reads and tracks shared drafts reactively by draftKey', () => {
    setProjectMessageDraft('vela-core:th-1', 'Reactive draft v1')
    const renderComposer = (attr: string) =>
      renderToStaticMarkup(
        createElement(ProjectMessageComposer, {
          draftKey: 'vela-core:th-1',
          placeholder: 'Reply',
          sendAria: 'Send',
          inputDataAttr: attr,
          sendDataAttr: attr,
          onSend: async () => {},
        }),
      )
    expect(renderComposer('thread:th-1')).toContain('Reactive draft v1')
    expect(renderComposer('fullscreen:th-1')).toContain('Reactive draft v1')

    setProjectMessageDraft('vela-core:th-1', 'Updated from fullscreen')
    expect(renderComposer('thread:th-1')).toContain('Updated from fullscreen')

    setProjectMessageDraft('vela-core:th-1', '')
    expect(renderComposer('thread:th-1')).not.toContain(
      'Updated from fullscreen',
    )
  })

  test('ProjectTurnStatusBar suppresses Retry and renders auto-recovering copy for startup_blocked_recovering in EN & zh-Hans while keeping Retry for manual resend', () => {
    const humanMsg = makeMessage('m-human', {
      content: 'Audit auth flow',
    })
    for (const locale of ['en', 'zh-Hans'] as const) {
      applyLocalePreference(locale, undefined, false)
      const autoCopy = formatStartupBlockedMessage('codex', 'sign_in', locale, {
        autoRecover: true,
      })
      const autoStatus = {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'error' as const,
        reason: STARTUP_BLOCKED_RECOVERING_REASON,
        error: autoCopy,
        updatedAt: 5_000,
      }
      expect(
        findRetryableHumanPrompt('channel', [humanMsg], autoStatus),
      ).toBeNull()

      const autoHtml = renderToStaticMarkup(
        createElement(ProjectTurnStatusBar, {
          target: 'channel',
          turnStatus: autoStatus,
          onRetry: () => {},
          onOpenSession: () => {},
        }),
      )
      expect(autoHtml).toContain('data-project-turn-error="true"')
      expect(autoHtml).toContain(autoCopy)
      expect(autoHtml).not.toMatch(/then send again|再重新发送/i)
      expect(autoHtml).not.toContain('data-project-turn-retry="true"')
      expect(autoHtml).toContain('data-project-turn-open-session="true"')

      const manualCopy = formatStartupBlockedMessage('codex', 'sign_in', locale)
      const manualStatus = {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'error' as const,
        reason: 'user_message',
        error: manualCopy,
        updatedAt: 6_000,
      }
      expect(
        findRetryableHumanPrompt('channel', [humanMsg], manualStatus),
      ).toBe('Audit auth flow')

      const manualHtml = renderToStaticMarkup(
        createElement(ProjectTurnStatusBar, {
          target: 'channel',
          turnStatus: manualStatus,
          onRetry: () => {},
          onOpenSession: () => {},
        }),
      )
      expect(manualHtml).toContain('data-project-turn-error="true"')
      expect(manualHtml).toContain(manualCopy)
      expect(manualHtml).toMatch(/then send again|再重新发送/i)
      expect(manualHtml).toContain('data-project-turn-retry="true"')
      expect(manualHtml).toContain('data-project-turn-open-session="true"')
    }
  })

  test('ProjectMessageStream 1A/2A/3A fixes inline bold & bulleted thread pills, renders human image previews, consecutive-agent dividers, Silent badge, and compact output chips', () => {
    const tEffort = makeThread('thr_effort', {
      title: 'Fix #1433: Effort popover width',
      status: 'working',
    })
    const tModal = makeThread('thr_modal', {
      title: 'Fix #1434: Updates modal layout',
      status: 'done',
    })
    const tWait = makeThread('thr_wait', {
      title: 'Review SSH hard-stop',
      status: 'waiting_human',
    })
    const ctx = makeInlineCtx([tEffort, tModal, tWait], {
      activeThreadId: 'thr_effort',
    })

    const messages: ProjectMessage[] = [
      makeMessage('m_coord_1', {
        author: { kind: 'coordinator' },
        content: [
          '- **已立刻建单并拉起修复线程**：[**#1433**](https://github.com/glows777/Vela/issues/1433) → **[[thread:thr_effort]]**（与手上 3 条线程零文件冲突）',
          '- 1. **[[thread:thr_modal]] · Slice 2**：确认纵向排版，同时看 [[thread:thr_wait]]。',
          '- 保留行内代码 `[[thread:not-a-pill]]` 不转胶囊。',
        ].join('\n'),
        timestamp: Date.UTC(2026, 11, 31, 9, 51, 0),
        attachedOutputs: [
          {
            kind: 'url',
            label: 'Issue #1433',
            pathOrUrl: 'https://github.com/glows777/Vela/issues/1433',
            description: 'Effort quick-popover adaptive width',
          },
          {
            kind: 'file',
            label: 'README.md',
            pathOrUrl: '/Users/dev/Vela/README.md',
          },
        ],
      }),
      makeMessage('m_human_img', {
        author: { kind: 'human' },
        content: '这里也太丑了吧？',
        timestamp: Date.UTC(2026, 11, 31, 9, 53, 0),
        attachedOutputs: [
          {
            kind: 'file',
            label: 'image-6.png',
            pathOrUrl:
              '/Users/dev/.local/state/herdr-core/default/files/t1nv/image-6.png',
          },
        ],
      }),
      makeMessage('m_coord_2', {
        author: { kind: 'coordinator' },
        content: 'PR #1432 已合入。',
        notify: false,
        timestamp: Date.UTC(2026, 11, 31, 9, 54, 0),
      }),
      makeMessage('m_coord_3', {
        author: { kind: 'coordinator' },
        content: '确实太挤了，已建单 #1434。',
        timestamp: Date.UTC(2026, 11, 31, 9, 55, 0),
      }),
    ]

    const html = renderStreamHtml(ctx, messages, {
      terminalAddress: 'local/t1nv',
      composerDraftKey: 'vela-core:channel',
    })

    // 2A: bold & bulleted thread pills stay inline inside <ul><li> with ZERO raw stray **
    expect(html).not.toContain('→ **')
    expect(html).not.toContain('**（与手上')
    expect(html).toMatch(
      /<li[^>]*>[\s\S]*data-project-thread-pill="thr_effort"[\s\S]*（与手上 3 条线程零文件冲突）<\/li>/,
    )
    expect(html).toContain('data-project-thread-pill="thr_modal"')
    expect(html).toContain('data-project-thread-pill="thr_wait"')
    expect(html).toContain('data-active="true"')
    expect(html).not.toContain('data-project-thread-pill="not-a-pill"')
    expect(html).toContain('<code>[[thread:not-a-pill]]</code>')

    // 1A: 26px turn gap, text-teal sender, Silent badge, hover action row, and consecutive-agent divider ONLY on m_coord_3
    expect(html).toContain('gap-[26px]')
    expect(html).toContain('text-teal')
    expect(html).toContain('data-project-message-silent="true"')
    expect(html).toContain('vela-action-row')
    expect(html).not.toMatch(
      /data-project-message="m_coord_1"[^>]*data-consecutive-agent="true"/,
    )
    expect(html).not.toMatch(
      /data-project-message="m_coord_2"[^>]*data-consecutive-agent="true"/,
    )
    expect(html).toMatch(
      /data-project-message="m_coord_3"[^>]*data-consecutive-agent="true"/,
    )

    // 3A + Problem 1: human raster image renders <ImagePreview> container, while URL & non-image file render compact chips
    expect(html).toContain('data-project-attached-images="true"')
    expect(html).toContain('data-project-image-preview="true"')
    expect(html).toContain('data-project-attached-chips="true"')
    expect(html).toContain('github.com')

    // Without terminalAddress, raster image gracefully falls back to a compact chip
    const fallbackHtml = renderStreamHtml(ctx, [messages[1]!])
    expect(fallbackHtml).not.toContain('data-project-image-preview="true"')
    expect(fallbackHtml).toContain('data-attached-output-kind="file"')
    expect(fallbackHtml).toContain('image-6.png')

    // Edge cases: consecutive pill-leading bullets/numbered items, headings, paragraph breaks, GFM pipe labels, and raw sentinel spoofing
    const edgeHtml = renderStreamHtml(ctx, [
      makeMessage('m_edges', {
        author: { kind: 'coordinator' },
        content: [
          '- **[[thread:thr_effort]]**',
          '- **[[thread:thr_modal]]**',
          '',
          '1. [[thread:thr_effort]]',
          '2. [[thread:thr_wait]]',
          '',
          '## [[thread:thr_effort]]',
          'Body paragraph stays outside heading.',
          '',
          'Check [[thread:thr_modal]]',
          '',
          'Second paragraph stays split.',
          '',
          '| Col | Thread |',
          '| --- | --- |',
          '| A | [[thread:thr_table_only|Fix a|b]] |',
          '',
          'Untrusted [Spoofed](vela-thread-pill:thr_evil?label=Urgent&status=waiting_human)',
        ].join('\n'),
      }),
    ])
    expect(edgeHtml.match(/<li[^>]*>/g)?.length).toBe(4)
    expect(edgeHtml).toMatch(
      /<h2[^>]*>[\s\S]*data-project-thread-pill="thr_effort"[\s\S]*<\/h2>/,
    )
    expect(edgeHtml).toMatch(
      /<p[^>]*>Body paragraph stays outside heading\.<\/p>/,
    )
    expect(edgeHtml).toMatch(/<p[^>]*>Second paragraph stays split\.<\/p>/)
    expect(edgeHtml).toMatch(/<td[^>]*>[\s\S]*Fix a\|b[\s\S]*<\/td>/)
    expect(edgeHtml).not.toContain('<tr><td></td><td></td></tr>')
    expect(edgeHtml).not.toContain('data-project-thread-pill="thr_evil"')
    expect(edgeHtml).not.toContain('vela-thread-pill:thr_evil')
  })
})
