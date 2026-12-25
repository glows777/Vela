import { describe, expect, test } from 'bun:test'
import {
  APPROVAL_TYPING_GUARD_MS,
  getComposerLastTypedAt,
  isApprovalShortcutGuarded,
  matchApprovalKeyAction,
  recordComposerTyped,
  resetComposerTypedAt,
} from '../src/renderer/components/approval-keyboard.ts'
import {
  type ComposerStopGuardState,
  createComposerStopGuardState,
  HERDR_STOP_PATIENCE_MS,
  isComposerSendPointerGuarded,
  isComposerStopping,
  markComposerStopClicked,
  NATURAL_END_COYOTE_MS,
  nextComposerStopGuardDelayMs,
  PROJECT_STOP_PATIENCE_MS,
  STOP_CLICK_COYOTE_MS,
  syncComposerRunning,
} from '../src/renderer/components/composer-stop-guard.ts'

describe('composer-stop-guard: Stop->Send pointer coyote-time & patience timeout', () => {
  test('arms 350ms pointer coyote guard on natural turn completion', () => {
    let state: ComposerStopGuardState = createComposerStopGuardState(true)
    expect(isComposerStopping(state, true, 1_000, HERDR_STOP_PATIENCE_MS)).toBe(
      false,
    )
    expect(isComposerSendPointerGuarded(state, true, 1_000)).toBe(false)

    // Turn finishes naturally at t=2000
    state = syncComposerRunning(state, false, 2_000, HERDR_STOP_PATIENCE_MS)
    expect(isComposerSendPointerGuarded(state, false, 2_000)).toBe(true)
    expect(isComposerSendPointerGuarded(state, false, 2_349)).toBe(true)
    expect(
      nextComposerStopGuardDelayMs(state, false, 2_100, HERDR_STOP_PATIENCE_MS),
    ).toBe(NATURAL_END_COYOTE_MS - 100)
    expect(isComposerSendPointerGuarded(state, false, 2_350)).toBe(false)
    expect(
      nextComposerStopGuardDelayMs(state, false, 2_350, HERDR_STOP_PATIENCE_MS),
    ).toBe(0)
    state = syncComposerRunning(state, false, 2_350, HERDR_STOP_PATIENCE_MS)
    expect(
      nextComposerStopGuardDelayMs(state, false, 2_350, HERDR_STOP_PATIENCE_MS),
    ).toBeNull()
  })

  test('arms 500ms pointer coyote guard after Stop click and re-arms Stop button after 6s (Herdr) / 10s (Project) patience timeout', () => {
    // 1. Stop clicked -> turn stops quickly -> 500ms coyote window
    let state = createComposerStopGuardState(true)
    state = markComposerStopClicked(state, 10_000)
    expect(
      isComposerStopping(state, true, 10_000, HERDR_STOP_PATIENCE_MS),
    ).toBe(true)
    expect(
      nextComposerStopGuardDelayMs(state, true, 10_000, HERDR_STOP_PATIENCE_MS),
    ).toBe(HERDR_STOP_PATIENCE_MS)

    state = syncComposerRunning(state, false, 10_400, HERDR_STOP_PATIENCE_MS)
    expect(
      isComposerStopping(state, false, 10_400, HERDR_STOP_PATIENCE_MS),
    ).toBe(false)
    expect(isComposerSendPointerGuarded(state, false, 10_400)).toBe(true)
    expect(isComposerSendPointerGuarded(state, false, 10_899)).toBe(true)
    expect(isComposerSendPointerGuarded(state, false, 10_900)).toBe(false)
    expect(STOP_CLICK_COYOTE_MS).toBe(500)

    // 2. Dropped interrupt: Stop clicked on Herdr (6s patience) never stops -> re-arms at t+6000
    let droppedHerdr = createComposerStopGuardState(true)
    droppedHerdr = markComposerStopClicked(droppedHerdr, 20_000)
    expect(
      isComposerStopping(droppedHerdr, true, 25_999, HERDR_STOP_PATIENCE_MS),
    ).toBe(true)
    expect(
      isComposerStopping(droppedHerdr, true, 26_000, HERDR_STOP_PATIENCE_MS),
    ).toBe(false)
    droppedHerdr = syncComposerRunning(
      droppedHerdr,
      true,
      26_000,
      HERDR_STOP_PATIENCE_MS,
    )
    expect(
      nextComposerStopGuardDelayMs(
        droppedHerdr,
        true,
        26_000,
        HERDR_STOP_PATIENCE_MS,
      ),
    ).toBeNull()

    // 3. Project patience timeout is 10s
    let droppedProject = createComposerStopGuardState(true)
    droppedProject = markComposerStopClicked(droppedProject, 30_000)
    expect(PROJECT_STOP_PATIENCE_MS).toBe(10_000)
    expect(
      isComposerStopping(
        droppedProject,
        true,
        39_999,
        PROJECT_STOP_PATIENCE_MS,
      ),
    ).toBe(true)
    expect(
      isComposerStopping(
        droppedProject,
        true,
        40_000,
        PROJECT_STOP_PATIENCE_MS,
      ),
    ).toBe(false)

    // 4. Starting a fresh turn clears any active coyote window
    let restarted = syncComposerRunning(
      state,
      true,
      10_600,
      HERDR_STOP_PATIENCE_MS,
    )
    expect(isComposerSendPointerGuarded(restarted, true, 10_600)).toBe(false)
    restarted = syncComposerRunning(
      restarted,
      false,
      11_000,
      HERDR_STOP_PATIENCE_MS,
    )
    expect(isComposerSendPointerGuarded(restarted, false, 11_349)).toBe(true)
    expect(isComposerSendPointerGuarded(restarted, false, 11_350)).toBe(false)
  })
})

describe('approval-keyboard: 1500ms typing guard, bare-Enter rejection, arrows, digits, space, and Esc', () => {
  test('enforces 1500ms typing and mount guard before accepting shortcuts', () => {
    resetComposerTypedAt('draft-a')
    expect(getComposerLastTypedAt('draft-a')).toBe(0)

    // Mount guard (< 1500ms since prompt appeared)
    expect(
      isApprovalShortcutGuarded({
        lastTypedAt: getComposerLastTypedAt('draft-a'),
        shownAt: 5_000,
        now: 6_499,
      }),
    ).toBe(true)
    expect(
      isApprovalShortcutGuarded({
        lastTypedAt: getComposerLastTypedAt('draft-a'),
        shownAt: 5_000,
        now: 6_500,
      }),
    ).toBe(false)

    // Typing guard (< 1500ms since user typed in Composer)
    recordComposerTyped('draft-a', 7_000)
    expect(getComposerLastTypedAt('draft-a')).toBe(7_000)
    expect(
      isApprovalShortcutGuarded({
        lastTypedAt: getComposerLastTypedAt('draft-a'),
        shownAt: 1_000,
        now: 7_000 + APPROVAL_TYPING_GUARD_MS - 1,
      }),
    ).toBe(true)
    expect(
      isApprovalShortcutGuarded({
        lastTypedAt: getComposerLastTypedAt('draft-a'),
        shownAt: 1_000,
        now: 7_000 + APPROVAL_TYPING_GUARD_MS,
      }),
    ).toBe(false)

    // Different draftKey is tracked independently
    expect(
      isApprovalShortcutGuarded({
        lastTypedAt: getComposerLastTypedAt('draft-b'),
        shownAt: 1_000,
        now: 7_200,
      }),
    ).toBe(false)
  })

  test('matches arrows, bare-Enter rejection, Enter after arrows, 1-9 digits, Space toggle, and Esc cancel', () => {
    const base = {
      inEmptyComposer: true,
      slashMenuOpen: false,
      hasOpenModal: false,
      inlineEditing: false,
      guarded: false,
      busy: false,
      kbMoved: false,
      activeOptionIsCheckbox: true,
      canCancel: true,
    }
    const key = (
      k: string,
      extra?: Partial<{
        metaKey: boolean
        ctrlKey: boolean
        shiftKey: boolean
        altKey: boolean
        defaultPrevented: boolean
        isComposing: boolean
      }>,
    ) => ({
      key: k,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      isComposing: false,
      ...extra,
    })

    // Bare Enter NEVER approves before ArrowUp/ArrowDown moved selection
    expect(matchApprovalKeyAction(key('Enter'), base)).toBeNull()

    // Enter confirms ONLY after kbMoved === true
    expect(
      matchApprovalKeyAction(key('Enter'), { ...base, kbMoved: true }),
    ).toEqual({ type: 'confirm' })

    // Arrows move selection up/down
    expect(matchApprovalKeyAction(key('ArrowDown'), base)).toEqual({
      type: 'move',
      step: 1,
    })
    expect(matchApprovalKeyAction(key('ArrowUp'), base)).toEqual({
      type: 'move',
      step: -1,
    })

    // Digits 1-9 pick option; ignored when modified, guarded, or composer non-empty
    expect(matchApprovalKeyAction(key('2'), base)).toEqual({
      type: 'digit',
      digit: 2,
    })
    expect(matchApprovalKeyAction(key('2', { metaKey: true }), base)).toBeNull()
    expect(
      matchApprovalKeyAction(key('2'), { ...base, guarded: true }),
    ).toBeNull()
    expect(
      matchApprovalKeyAction(key('2'), { ...base, inEmptyComposer: false }),
    ).toBeNull()

    // Space toggles checkbox ONLY when kbMoved === true and activeOptionIsCheckbox === true
    expect(matchApprovalKeyAction(key(' '), base)).toBeNull()
    expect(
      matchApprovalKeyAction(key(' '), { ...base, kbMoved: true }),
    ).toEqual({ type: 'toggle' })
    expect(
      matchApprovalKeyAction(key(' '), {
        ...base,
        kbMoved: true,
        activeOptionIsCheckbox: false,
      }),
    ).toBeNull()

    // Esc cancels when cancelable, ignored otherwise or when a reply-quote chip is active
    expect(matchApprovalKeyAction(key('Escape'), base)).toEqual({
      type: 'cancel',
    })
    expect(
      matchApprovalKeyAction(key('Escape'), { ...base, canCancel: false }),
    ).toBeNull()
    expect(
      matchApprovalKeyAction(key('Escape'), { ...base, hasReplyQuote: true }),
    ).toBeNull()
    // Non-Escape shortcuts remain available when only a reply-quote chip is present
    expect(
      matchApprovalKeyAction(key('ArrowDown'), {
        ...base,
        hasReplyQuote: true,
      }),
    ).toEqual({ type: 'move', step: 1 })

    // IME composition, open modal, slash menu, and inline edit suppress all shortcuts
    expect(
      matchApprovalKeyAction(key('1', { isComposing: true }), base),
    ).toBeNull()
    expect(
      matchApprovalKeyAction(key('1'), { ...base, hasOpenModal: true }),
    ).toBeNull()
    expect(
      matchApprovalKeyAction(key('1'), { ...base, slashMenuOpen: true }),
    ).toBeNull()
    expect(
      matchApprovalKeyAction(key('1'), { ...base, inlineEditing: true }),
    ).toBeNull()
  })
})
