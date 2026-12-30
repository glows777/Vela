import { afterEach, describe, expect, test } from 'bun:test'
import { createElement, useCallback, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  SessionArtifactsContext,
  type SessionArtifactsContextValue,
} from '../../src/renderer/artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../../src/renderer/artifacts/artifact-types.ts'
import {
  resolveHerdrArtifactDrawerVisibility,
  useHerdrSessionArtifacts,
} from '../../src/renderer/artifacts/herdr-artifacts-hook.ts'
import { discoverProjectMessageArtifacts } from '../../src/renderer/artifacts/project-message-artifacts.ts'
import { discardComposerDraft } from '../../src/renderer/components/composer-drafts.ts'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { ProjectArtifactModal } from '../../src/renderer/projects/project-artifact-modal.tsx'
import {
  createProjectMessageFeedbackSender,
  isLocalOpenArtifactsEligible,
  mergeProjectArtifactsWithExtras,
  resolveProjectActiveArtifactId,
} from '../../src/renderer/projects/project-artifacts-hook.ts'
import { ProjectMessageStream } from '../../src/renderer/projects/project-message-stream.tsx'
import {
  getProjectMessageDraft,
  projectMessageComposerDraftKey,
  resetProjectMessagesStoreForTest,
} from '../../src/renderer/projects/project-messages-store.ts'
import {
  clampThreadSplitWidth,
  resolveThreadSplitStage,
} from '../../src/renderer/projects/thread-artifact-split-modal.tsx'
import type { ProjectMessage } from '../../src/shared/projects.ts'

const origWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  resetProjectMessagesStoreForTest()
  discardComposerDraft(projectMessageComposerDraftKey('vela-core:channel'))
  discardComposerDraft(projectMessageComposerDraftKey('vela-core:th-1'))
  applyLocalePreference('en', undefined, false)
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

function makeItem(
  id: string,
  overrides: Partial<SessionArtifactItem> = {},
): SessionArtifactItem {
  return {
    id,
    groupKey: `group:${id}`,
    version: 1,
    versionCount: 1,
    title: `Artifact ${id}`,
    kind: 'html',
    kindLabel: 'Interactive',
    codeLanguage: 'html',
    messageId: 'msg-1',
    inlineBlockCard: false,
    source: {
      kind: 'inline',
      messageId: 'msg-1',
      blockIndex: 0,
      language: 'html',
      content: '<!doctype html><h1>Hello</h1>',
    },
    ...overrides,
  }
}

function makeArtifactsCtx(
  artifacts: readonly SessionArtifactItem[],
  overrides: Partial<SessionArtifactsContextValue> = {},
): SessionArtifactsContextValue {
  return {
    scope: 'project-main:vela-core',
    workspaceCwd: '/tmp/vela',
    isLocalWorkspace: true,
    artifacts,
    activeArtifactId: artifacts.at(-1)?.id ?? null,
    panelOpen: false,
    findInlineArtifact: ({ messageId, source }) =>
      artifacts.find(
        (item) =>
          item.source.kind === 'inline' &&
          (!messageId || item.messageId === messageId) &&
          item.source.content.trim() === source.trim(),
      ),
    workspaceArtifactsForMessage: (messageId) =>
      artifacts.filter(
        (item) =>
          !item.inlineBlockCard &&
          !(item.source.kind === 'inline' && item.kind === 'mermaid') &&
          item.messageId === messageId,
      ),
    openArtifact: () => {},
    selectArtifact: () => {},
    closeArtifacts: () => {},
    sendFeedbackToChat: () => 'sent',
    ...overrides,
  }
}

describe('Project artifacts hook helpers & split modal contracts', () => {
  test('isLocalOpenArtifactsEligible gates strictly on local project + local non-bridge terminal', () => {
    expect(
      isLocalOpenArtifactsEligible(false, {
        address: 'main-vela-core',
        machine: null,
      }),
    ).toBe(true)
    expect(
      isLocalOpenArtifactsEligible(true, {
        address: 'main-vela-core',
        machine: null,
      }),
    ).toBe(false)
    expect(
      isLocalOpenArtifactsEligible(false, {
        address: 'bridge:host-1:main',
        machine: null,
      }),
    ).toBe(false)
    expect(
      isLocalOpenArtifactsEligible(false, {
        address: 'mbp/main-vela-core',
        machine: 'mbp',
      }),
    ).toBe(false)
    expect(
      isLocalOpenArtifactsEligible(false, {
        address: 'mbp/main-vela-core',
        machine: null,
      }),
    ).toBe(false)
    expect(isLocalOpenArtifactsEligible(false, undefined)).toBe(false)
  })

  test('mergeProjectArtifactsWithExtras deduplicates by id and groupKey and resolves active artifact cleanly', () => {
    const discovered = [
      makeItem('project-library:m1:Artifacts/plan.md', {
        groupKey: 'project-library:vela-core:Artifacts/plan.md',
        version: 1,
        versionCount: 2,
      }),
      makeItem('project-library:m2:Artifacts/plan.md', {
        groupKey: 'project-library:vela-core:Artifacts/plan.md',
        version: 2,
        versionCount: 2,
      }),
    ]
    const duplicateExtra = makeItem(
      'project-library:vela-core:Artifacts/plan.md',
      { groupKey: 'project-library:vela-core:Artifacts/plan.md' },
    )
    const uniqueExtra = makeItem(
      'project-library:vela-core:Artifacts/extra.html',
      { groupKey: 'project-library:vela-core:Artifacts/extra.html' },
    )

    const merged = mergeProjectArtifactsWithExtras(discovered, [
      duplicateExtra,
      uniqueExtra,
    ])
    expect(merged.map((item) => item.id)).toEqual([
      'project-library:m1:Artifacts/plan.md',
      'project-library:m2:Artifacts/plan.md',
      'project-library:vela-core:Artifacts/extra.html',
    ])

    expect(
      resolveProjectActiveArtifactId(merged, duplicateExtra.id, duplicateExtra),
    ).toBe('project-library:m2:Artifacts/plan.md')
    expect(
      resolveProjectActiveArtifactId(merged, uniqueExtra.id, uniqueExtra),
    ).toBe('project-library:vela-core:Artifacts/extra.html')
  })

  test('createProjectMessageFeedbackSender sends when online and drafts on offline, draft mode, or send failure', async () => {
    const sent: Array<{
      projectSlug: string
      target: string
      content: string
    }> = []
    let shouldFail = false
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        projects: {
          sendMessage: async (input: {
            projectSlug: string
            target: string
            content: string
          }) => {
            if (shouldFail) throw new Error('offline')
            sent.push(input)
            return {
              message: {
                id: `msg_${sent.length}`,
                projectSlug: input.projectSlug,
                target: input.target,
                author: { kind: 'human' },
                content: input.content,
                timestamp: Date.now(),
              },
            }
          },
        },
      },
    }

    const onlineSender = createProjectMessageFeedbackSender({
      projectKey: 'vela-core',
      target: 'channel',
      disabled: false,
    })
    expect(await onlineSender('Fix chart header')).toBe('sent')
    expect(sent).toEqual([
      {
        projectSlug: 'vela-core',
        target: 'channel',
        content: 'Fix chart header',
      },
    ])

    expect(await onlineSender('Draft note', 'draft')).toBe('drafted')
    expect(getProjectMessageDraft('vela-core:channel')).toBe('Draft note')

    shouldFail = true
    expect(await onlineSender('Retry when back')).toBe('drafted')
    expect(getProjectMessageDraft('vela-core:channel')).toBe(
      'Draft note\n\nRetry when back',
    )

    const offlineSender = createProjectMessageFeedbackSender({
      projectKey: 'vela-core',
      target: 'th-1',
      disabled: true,
    })
    expect(await offlineSender('Thread feedback while offline')).toBe('drafted')
    expect(getProjectMessageDraft('vela-core:th-1')).toBe(
      'Thread feedback while offline',
    )
  })

  test('clampThreadSplitWidth enforces 340-580px bounds and preserves 400px left stage', () => {
    expect(clampThreadSplitWidth(420, 1280)).toBe(420)
    expect(clampThreadSplitWidth(200, 1280)).toBe(340)
    expect(clampThreadSplitWidth(900, 1280)).toBe(580)
    expect(clampThreadSplitWidth(540, 860)).toBe(460)
    expect(clampThreadSplitWidth(Number.NaN, 1280)).toBe(420)
  })

  test('resolveThreadSplitStage preserves active Messages artifact across mode switch and routes feedback per mode', () => {
    const msgArtifact = makeItem('msg-art-1', { title: 'Msg Artifact' })
    const sessArtifact = makeItem('sess-art-1', { title: 'Session Artifact' })
    const msgSend = () => 'sent' as const
    const sessSend = () => 'drafted' as const
    const messagesCtx = makeArtifactsCtx([msgArtifact], {
      scope: 'project-thread:vela-core:th-1',
      sendFeedbackToChat: msgSend,
    })
    const sessionCtx = makeArtifactsCtx([sessArtifact], {
      scope: 'herdr:th-1',
      sendFeedbackToChat: sessSend,
    })

    const switchedToSession = resolveThreadSplitStage({
      viewMode: 'session',
      splitOpen: true,
      splitArtifactId: 'msg-art-1',
      localExtraArtifact: null,
      messagesArtifacts: {
        artifacts: [msgArtifact],
        activeArtifactId: 'msg-art-1',
        contextValue: messagesCtx,
      },
      sessionArtifactsCtx: sessionCtx,
    })
    expect(switchedToSession.effectiveSplitOpen).toBe(true)
    expect(switchedToSession.activeArtifactId).toBe('msg-art-1')
    expect(switchedToSession.artifacts.map((a) => a.id)).toEqual([
      'sess-art-1',
      'msg-art-1',
    ])
    expect(switchedToSession.scope).toBe('project-thread:vela-core:th-1')
    expect(switchedToSession.onSendFeedback).toBe(sessSend)
  })

  test('ProjectMessageStream renders ArtifactCards without duplicating previewable attachedOutputs and keeps raw chips intact', () => {
    const message: ProjectMessage = {
      id: 'msg-coord-1',
      projectSlug: 'vela-core',
      target: 'channel',
      author: { kind: 'coordinator' },
      content: 'Delivered the interactive dashboard and raw metrics.',
      timestamp: Date.UTC(2026, 11, 30, 12, 0, 0),
      attachedOutputs: [
        {
          kind: 'artifact',
          label: 'Dashboard HTML',
          pathOrUrl: 'Artifacts/dashboard.html',
        },
        {
          kind: 'artifact',
          label: 'Raw JSON',
          pathOrUrl: 'Artifacts/metrics.json',
        },
        {
          kind: 'file',
          label: 'project-main-pane.tsx',
          pathOrUrl: '/tmp/vela/project-main-pane.tsx',
        },
        {
          kind: 'url',
          label: 'PR #1388',
          pathOrUrl: 'https://github.com/glows777/Vela/issues/1388',
        },
      ],
    }

    const discovered = discoverProjectMessageArtifacts([message], {
      projectKey: 'vela-core',
      openArtifacts: [
        {
          id: 'art_oa_1',
          url: 'open-artifacts://artifact/art_oa_1',
          type: 'slides',
          title: 'Parity Deck',
          session: 'herdr:main-vela-core',
          updatedAt: '2026-12-30T12:01:00Z',
          viewUrl: 'http://127.0.0.1:4800/a/art_oa_1',
        },
      ],
      openArtifactsSessionKey: 'herdr:main-vela-core',
    })

    const html = renderToStaticMarkup(
      createElement(
        SessionArtifactsContext.Provider,
        { value: makeArtifactsCtx(discovered) },
        createElement(ProjectMessageStream, {
          projectSlug: 'vela-core',
          target: 'channel',
          messages: [message],
          hasMore: false,
          loading: false,
          loadingEarlier: false,
          loaded: true,
          error: null,
        }),
      ),
    )

    expect(html).toContain(
      'data-artifact-card="project-library:msg-coord-1:Artifacts/dashboard.html"',
    )
    expect(html).toContain('data-artifact-card="oa:art_oa_1"')
    expect(html).not.toContain(
      'data-attached-output-target="Artifacts/dashboard.html"',
    )
    expect(html).toContain(
      'data-attached-output-target="Artifacts/metrics.json"',
    )
    expect(html).toContain('data-attached-output-kind="file"')
    expect(html).toContain('data-attached-output-kind="url"')

    const modalHtml = renderToStaticMarkup(
      createElement(ProjectArtifactModal, {
        payload: {
          projectKey: 'vela-core',
          scope: 'project-main:vela-core',
          artifacts: discovered,
          activeArtifactId: discovered[0]?.id ?? null,
        },
        onSelectArtifact: () => {},
        onClose: () => {},
      }),
    )
    expect(modalHtml).toContain('data-project-artifact-modal="vela-core"')
    expect(modalHtml).toContain('data-project-artifact-backdrop="true"')
    expect(modalHtml).toContain('data-artifacts-panel="true"')
  })

  test('resolveThreadSplitStage preserves a Session-only artifact when switching Session -> Messages', () => {
    const msgArt = makeItem('msg-art-1')
    const sessOnly = makeItem('sess-only-1')
    const msgSend = () => 'sent' as const
    const mergedForMessages = mergeProjectArtifactsWithExtras(
      [msgArt],
      [sessOnly],
    )
    const stage = resolveThreadSplitStage({
      viewMode: 'messages',
      splitOpen: true,
      splitArtifactId: 'sess-only-1',
      localExtraArtifact: sessOnly,
      messagesArtifacts: {
        artifacts: mergedForMessages,
        activeArtifactId: 'sess-only-1',
        contextValue: makeArtifactsCtx(mergedForMessages, {
          scope: 'project-thread:vela-core:th-1',
          sendFeedbackToChat: msgSend,
        }),
      },
      sessionArtifactsCtx: null,
    })

    expect(stage.effectiveSplitOpen).toBe(true)
    expect(stage.activeArtifactId).toBe('sess-only-1')
    expect(stage.artifacts.map((a) => a.id)).toEqual([
      'msg-art-1',
      'sess-only-1',
    ])
    expect(stage.onSendFeedback).toBe(msgSend)
  })

  test('resolveHerdrArtifactDrawerVisibility keeps <main> visible when drawer is disabled with persisted maximized state and blocks leaked right Artifacts drawer when externally delegated', () => {
    expect(
      resolveHerdrArtifactDrawerVisibility({
        disableDrawer: true,
        hasExternalArtifactHandler: true,
        externalArtifactPanelOpen: true,
        effectiveDrawer: 'files',
        isMaximized: true,
      }),
    ).toEqual({
      topbarEffectiveDrawer: 'artifacts',
      suppressInternalDrawer: true,
      hideMainStage: false,
      shouldCloseStaleArtifactsDrawer: false,
    })

    expect(
      resolveHerdrArtifactDrawerVisibility({
        disableDrawer: false,
        hasExternalArtifactHandler: true,
        externalArtifactPanelOpen: false,
        effectiveDrawer: 'artifacts',
        isMaximized: true,
      }),
    ).toEqual({
      topbarEffectiveDrawer: null,
      suppressInternalDrawer: true,
      hideMainStage: false,
      shouldCloseStaleArtifactsDrawer: true,
    })

    expect(
      resolveHerdrArtifactDrawerVisibility({
        disableDrawer: false,
        hasExternalArtifactHandler: true,
        externalArtifactPanelOpen: false,
        effectiveDrawer: 'files',
        isMaximized: true,
      }),
    ).toEqual({
      topbarEffectiveDrawer: 'files',
      suppressInternalDrawer: false,
      hideMainStage: true,
      shouldCloseStaleArtifactsDrawer: false,
    })

    expect(
      resolveHerdrArtifactDrawerVisibility({
        disableDrawer: false,
        hasExternalArtifactHandler: false,
        effectiveDrawer: 'artifacts',
        isMaximized: true,
      }),
    ).toEqual({
      topbarEffectiveDrawer: 'artifacts',
      suppressInternalDrawer: false,
      hideMainStage: true,
      shouldCloseStaleArtifactsDrawer: false,
    })
  })

  test('useHerdrSessionArtifacts settles without a render loop when parent stores context and passes unstable external artifact callbacks', async () => {
    const prevDoc = (globalThis as { document?: unknown }).document
    const prevNav = (globalThis as { navigator?: unknown }).navigator
    const prevWin = (globalThis as { window?: unknown }).window
    const prevIframe = (globalThis as { HTMLIFrameElement?: unknown })
      .HTMLIFrameElement
    const container: Record<string, unknown> = {
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      childNodes: [],
      appendChild() {},
      removeChild() {},
      insertBefore() {},
      addEventListener() {},
      removeEventListener() {},
    }
    const stubDoc = {
      nodeType: 9,
      documentElement: container,
      body: container,
      createElement: () => ({ ...container }),
      createTextNode: () => ({ nodeType: 3, nodeValue: '' }),
      createComment: () => ({ nodeType: 8, nodeValue: '' }),
      addEventListener() {},
      removeEventListener() {},
    }
    container.ownerDocument = stubDoc
    ;(globalThis as { document?: unknown }).document = stubDoc
    ;(globalThis as { navigator?: unknown }).navigator = { userAgent: 'bun' }
    ;(globalThis as { window?: unknown }).window = globalThis
    ;(globalThis as { HTMLIFrameElement?: unknown }).HTMLIFrameElement =
      function HTMLIFrameElement() {}

    const root = createRoot(container as unknown as Element)
    const opened: string[] = []
    let renderCount = 0
    let publishCount = 0
    let latestCtx: SessionArtifactsContextValue | null = null

    const stableTerminal = { address: 'main-vela-core', machine: null }
    const stableMessages = [
      {
        id: 'm1',
        sessionId: 's1',
        role: 'assistant' as const,
        text: '```html\n<!doctype html><h1>Loop Check</h1>\n```',
        createdAt: '2026-12-30T14:00:00Z',
      },
    ]

    function Harness() {
      renderCount += 1
      const [ctx, setCtx] = useState<SessionArtifactsContextValue | null>(null)
      const activeAddressRef = useRef('main-vela-core')
      const noop = useCallback(() => {}, [])
      const handleSend = useCallback(async () => true, [])
      const setFocusSignal = useCallback(() => {}, [])
      const drawerCtrl = {
        effectiveDrawer: null,
        isMaximized: false,
        openDrawer: noop,
        closeDrawer: noop,
        toggleDrawer: noop,
        setViewMode: noop,
      }
      useHerdrSessionArtifacts({
        terminal: stableTerminal,
        cwd: '/tmp/vela',
        messages: stableMessages,
        isLive: true,
        isGuiChat: true,
        drawerCtrl,
        activeAddressRef,
        handleSend,
        setComposerFocusSignal: setFocusSignal,
        disableDrawer: true,
        // Intentionally unstable inline callbacks closing over parent state (worst-case caller)
        onOpenArtifactExternal: (id) => {
          void ctx
          opened.push(id)
        },
        onCloseArtifactExternal: () => {
          void ctx
        },
        externalArtifactPanelOpen: false,
        onSessionArtifactsChange: (next) => {
          if (next) {
            publishCount += 1
            latestCtx = next
            setCtx(next)
          }
        },
      })
      return null
    }

    try {
      flushSync(() => {
        root.render(createElement(Harness))
      })
      await Bun.sleep(100)
      expect(renderCount).toBeLessThanOrEqual(5)
      expect(publishCount).toBeLessThanOrEqual(2)
      expect(latestCtx).not.toBeNull()
      latestCtx!.openArtifact('inline-1')
      expect(opened).toEqual(['inline-1'])
    } finally {
      flushSync(() => root.unmount())
      // Drain React's post-unmount passive-effect scheduler tick before tearing down stub window.
      await Bun.sleep(30)
      if (prevDoc === undefined)
        delete (globalThis as { document?: unknown }).document
      else (globalThis as { document?: unknown }).document = prevDoc
      if (prevNav === undefined)
        delete (globalThis as { navigator?: unknown }).navigator
      else (globalThis as { navigator?: unknown }).navigator = prevNav
      if (prevWin === undefined)
        delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWin
      if (prevIframe === undefined)
        delete (globalThis as { HTMLIFrameElement?: unknown }).HTMLIFrameElement
      else
        (globalThis as { HTMLIFrameElement?: unknown }).HTMLIFrameElement =
          prevIframe
    }
  })
})
