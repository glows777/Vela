import { describe, expect, test } from 'bun:test'
import {
  collectUserTurnElements,
  computeTurnJumpTarget,
  findActiveConversationScrollElement,
} from '../src/renderer/components/conversation-turn-jump.ts'
import { localFileDragProps } from '../src/renderer/components/file-drag.ts'
import {
  isErroredOrInterruptedHerdrTurn,
  normalizeGhostSuggestion,
  reconcileHerdrInterruptedState,
  resolveHerdrComposerHints,
} from '../src/renderer/herdr/herdr-composer-hints.ts'
import {
  buildLinkedHostPathMap,
  resolveLibraryRevealPath,
} from '../src/renderer/projects/library-tree-view.tsx'

describe('Slice A5b pure renderer helpers (Items 3, 4, 5, 6)', () => {
  test('Item 4: computeTurnJumpTarget navigates user turns cleanly and returns to bottom past last turn', () => {
    expect(computeTurnJumpTarget([100, 500, 900], 0, 16, 1)).toEqual({
      kind: 'target',
      top: 84,
      index: 0,
    })
    expect(computeTurnJumpTarget([16, 416, 816], 84, 16, 1)).toEqual({
      kind: 'target',
      top: 484,
      index: 1,
    })
    expect(computeTurnJumpTarget([-784, -384, 16], 884, 16, 1)).toEqual({
      kind: 'end',
    })
    expect(computeTurnJumpTarget([-784, -384, 16], 884, 16, -1)).toEqual({
      kind: 'target',
      top: 484,
      index: 1,
    })
    expect(computeTurnJumpTarget([60, 460], 40, 16, -1)).toEqual({
      kind: 'target',
      top: 0,
      index: -1,
    })
    expect(computeTurnJumpTarget([100, 500], 0, 16, -1)).toEqual({
      kind: 'none',
    })
  })

  test('Items 3 & 5: resolveHerdrComposerHints gates ghost suggestions and errored/interrupted Enter-to-continue strictly', () => {
    const baseTerminal = {
      state: 'live' as const,
      turn: 3,
      status: { state: 'idle', app: 'claude' },
    }
    const normalTranscript = {
      messages: [
        {
          id: 'm1',
          sessionId: 's1',
          role: 'assistant' as const,
          text: 'All checks passed.',
          createdAt: '2026-12-28T00:00:00Z',
        },
      ],
    }

    expect(normalizeGhostSuggestion('  Run\n  tests  ')).toBe('Run tests')
    expect(normalizeGhostSuggestion('   ')).toBeUndefined()

    const baseOpts = {
      terminal: baseTerminal,
      isLive: true,
      isGuiChat: true,
      isWorking: false,
      isBlocked: false,
      isSleeping: false,
      editingResend: false,
      composerEmpty: true,
      boundTranscript: normalTranscript,
      hasUsageLimit: false,
      interruptedLocally: false,
      replyChips: ['Run the full test suite', 'Summarize diff'],
    }
    expect(resolveHerdrComposerHints(baseOpts)).toEqual({
      canEnterContinue: false,
      ghostSuggestion: 'Run the full test suite',
    })
    expect(
      resolveHerdrComposerHints({
        ...baseOpts,
        composerEmpty: false,
        terminal: {
          ...baseTerminal,
          status: { state: 'error', app: 'claude', msg: 'Stream closed' },
        },
      }),
    ).toEqual({ canEnterContinue: false, ghostSuggestion: undefined })
    expect(
      resolveHerdrComposerHints({
        ...baseOpts,
        terminal: {
          ...baseTerminal,
          status: { state: 'error', app: 'claude', msg: 'Connection dropped' },
        },
      }),
    ).toEqual({ canEnterContinue: true, ghostSuggestion: undefined })
    expect(
      isErroredOrInterruptedHerdrTurn({
        ...baseOpts,
        interruptedLocally: true,
      }),
    ).toBe(true)
    expect(
      isErroredOrInterruptedHerdrTurn({
        ...baseOpts,
        boundTranscript: {
          messages: [
            {
              id: 'm-comp',
              sessionId: 's1',
              role: 'system',
              text: '[Compacted earlier context]\nSummary',
              createdAt: '2026-12-28T00:00:00Z',
            },
          ],
        },
      }),
    ).toBe(false)
    expect(
      isErroredOrInterruptedHerdrTurn({
        ...baseOpts,
        isWorking: true,
        interruptedLocally: true,
      }),
    ).toBe(false)

    // Real herdr-core increments terminal.turn on working -> idle/done: Stop must latch
    // the settled turn instead of wiping interrupted state when turn increments 1 -> 2.
    const started = { address: 't1', turn: 1, settled: false }
    expect(
      reconcileHerdrInterruptedState(started, { address: 't1', turn: 1 }, true),
    ).toBe(started)
    const latched = reconcileHerdrInterruptedState(
      started,
      { address: 't1', turn: 2 },
      false,
    )
    expect(latched).toEqual({ address: 't1', turn: 2, settled: true })
    expect(
      reconcileHerdrInterruptedState(
        latched,
        { address: 't1', turn: 2 },
        false,
      ),
    ).toBe(latched)
    expect(
      reconcileHerdrInterruptedState(latched, { address: 't1', turn: 2 }, true),
    ).toBeNull()
    expect(
      reconcileHerdrInterruptedState(
        latched,
        { address: 't1', turn: 3 },
        false,
      ),
    ).toBeNull()
    expect(
      reconcileHerdrInterruptedState(
        latched,
        { address: 't2', turn: 2 },
        false,
      ),
    ).toBeNull()
  })

  test('Item 6: Library host path resolution and drag-props helper guard non-local paths', () => {
    const linkedMap = buildLinkedHostPathMap([
      {
        path: '@linked/docs',
        name: 'docs',
        kind: 'linked_folder',
        sizeBytes: 0,
        updatedAt: 0,
        linkedFolderId: 'docs',
        linkedHostPath: '/Users/demo/docs',
        readOnly: true,
      },
    ])
    expect(
      resolveLibraryRevealPath(
        '/Users/demo/.vela/projects/p1/library',
        {
          path: '@linked/docs/sub/spec.pdf',
          name: 'spec.pdf',
          kind: 'file',
          sizeBytes: 120,
          updatedAt: 0,
          linkedFolderId: 'docs',
          readOnly: true,
        },
        linkedMap,
      ),
    ).toBe('/Users/demo/docs/sub/spec.pdf')
    expect(localFileDragProps('relative/report.pdf')).toBeUndefined()
    expect(localFileDragProps('/abs/report.pdf')).toBeUndefined()
    expect(typeof collectUserTurnElements).toBe('function')
    expect(typeof findActiveConversationScrollElement).toBe('function')
  })
})
