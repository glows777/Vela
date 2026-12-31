import { describe, expect, test } from 'bun:test'
import {
  parseApprovalScreen,
  parseUnreportedApprovalScreen,
} from '../src/main/herdr/approval-parser.ts'
import { isClaudeLimitMenuOpen } from '../src/main/herdr/limit-menu.ts'
import { inputBoxShowsLines } from '../src/main/herdr/live-input-box.ts'
import { inspectTerminalScreen } from '../src/main/herdr/screen-state/index.ts'
import { prepareScreen } from '../src/main/herdr/screen-state/prepared.ts'

const isScreenDialog = (screen: string): boolean =>
  Boolean(screen) && inspectTerminalScreen({ screen }).facts.screenDialog

function inputBoxShows(
  screen: string,
  options?: { allowBorderlessCodex?: boolean },
): boolean {
  if (!screen) return false
  return inputBoxShowsLines(prepareScreen(screen).ownRows, options)
}

describe('live-input-box: unified cross-engine composer and dialog-guard boundaries', () => {
  test('recognizes Codex borderless composers without swallowing real Codex choice dialogs or draft continuations', () => {
    const codexIdleReply = [
      '› First line of user prompt',
      '  /tmp/image.png',
      '',
      '• Press Esc to cancel if a modal opens.',
      '',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.3 Astra xhigh · ~ · Context 80% used · 5h 33% left · weekly 90% left',
      '  ← for agents · ? for shortcuts                                           ⚠ 2 warnings · f2 to view',
    ].join('\n')
    const codexIdleFacts = inspectTerminalScreen({
      screen: codexIdleReply,
      engine: 'codex',
    }).facts
    expect(inputBoxShows(codexIdleReply)).toBe(true)
    expect(isScreenDialog(codexIdleReply)).toBe(false)
    expect(codexIdleFacts.waitsOnPerson).toBe(false)
    expect(codexIdleFacts.blockedOrModal).toBe(false)
    expect(codexIdleFacts.composer?.text ?? null).toBe(
      'Ask Codex to do anything',
    )
    expect(
      parseUnreportedApprovalScreen({
        screen: codexIdleReply,
        kind: 'question',
        engine: 'codex',
      }),
    ).toBeNull()

    const codexBlockedNumbered = [
      '• Which approach do you prefer?',
      '  1. Keep current schema',
      '  2. Migrate to v5',
      '',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.3 Astra xhigh · ~ · Context 80% used',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: codexBlockedNumbered,
        kind: 'question',
        engine: 'codex',
      }).mode,
    ).toBe('inline-terminal')

    // Provider-prefixed and custom non-reasoning Codex footers plus multi-line draft continuations.
    const codexProviderFooter = [
      '› First line of user prompt',
      '  /tmp/image.png',
      '',
      '• Press Esc to cancel if a modal opens.',
      '',
      '› Ask Codex to do anything',
      '',
      '  openai/gpt-5.4 · ~/repo · 100% left',
    ].join('\n')
    expect(inputBoxShows(codexProviderFooter)).toBe(true)
    expect(
      parseUnreportedApprovalScreen({
        screen: codexProviderFooter,
        kind: 'question',
        engine: 'codex',
      }),
    ).toBeNull()

    const codexCustomModelEmpty = [
      '› ',
      '  my-fast-model · ~/codes/vela',
      '  ? for shortcuts',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: codexCustomModelEmpty, engine: 'codex' })
        .facts.draft,
    ).toBe('')

    const codexDraftPlanMode = [
      '› Please explain:',
      '  plan mode vs normal mode',
      '',
      '  gpt-5.4 high · 100% left',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: codexDraftPlanMode, engine: 'codex' })
        .facts.draft,
    ).toBe('Please explain:\nplan mode vs normal mode')

    const codexDraftExactPlanMode = [
      '› Please explain:',
      '  plan mode',
      '',
      '  gpt-5.4 high · 100% left',
    ].join('\n')
    expect(
      inspectTerminalScreen({
        screen: codexDraftExactPlanMode,
        engine: 'codex',
      }).facts.draft,
    ).toBe('Please explain:\nplan mode')

    // Codex multi-line numbered user draft, unindented `· /path` continuation, and head mentioning `Enter to confirm`.
    const codexNumberedDraft = [
      '› Which of these should we fix first?',
      '  1. Fix the parser',
      '  2. Add regression tests',
      '',
      '  GPT-6.3 Astra xhigh · ~ · Context 80% used',
      '  ← for agents · ? for shortcuts',
    ].join('\n')
    const codexNumberedFacts = inspectTerminalScreen({
      screen: codexNumberedDraft,
      engine: 'codex',
    }).facts
    expect(inputBoxShows(codexNumberedDraft)).toBe(true)
    expect(codexNumberedFacts.draft).toBe(
      'Which of these should we fix first?\n1. Fix the parser\n2. Add regression tests',
    )
    expect(
      parseApprovalScreen({
        screen: codexNumberedDraft,
        kind: 'question',
        engine: 'codex',
      }).mode,
    ).toBe('inline-terminal')
    expect(codexNumberedFacts.waitsOnPerson).toBe(false)

    // Boxed draft containing numbered Yes/No items or a `[Y/n]` prompt must also stay ignored.
    const claudeNumberedYesNoDraft = [
      '────────────────────────────────────────────────────────────',
      '❯ Ask the user:',
      '  1. Yes',
      '  2. No',
      '────────────────────────────────────────────────────────────',
      '  ? for shortcuts',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: claudeNumberedYesNoDraft }).facts
        .waitsOnPerson,
    ).toBe(false)
    expect(
      parseApprovalScreen({
        screen: claudeNumberedYesNoDraft,
        kind: 'question',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')

    const agyConfirmDraft = [
      '────────────────────────────────────────────────────────────',
      '> Should we remove the stale cache? [Y/n]',
      '────────────────────────────────────────────────────────────',
      '                       auto · Gemini Neon · xhigh',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: agyConfirmDraft }).facts.waitsOnPerson,
    ).toBe(false)
    expect(
      parseApprovalScreen({
        screen: agyConfirmDraft,
        kind: 'permission',
        engine: 'agy',
      }).mode,
    ).toBe('inline-terminal')

    const codexUnindentedPathDraft = [
      '› ',
      'files to inspect · /tmp/example',
      '  GPT-6.3 Astra high · /repo',
      '  ? for shortcuts',
    ].join('\n')
    expect(
      inspectTerminalScreen({
        screen: codexUnindentedPathDraft,
        engine: 'codex',
      }).facts.draft,
    ).toBe('files to inspect · /tmp/example')
    expect(
      inspectTerminalScreen({
        screen: codexUnindentedPathDraft,
        engine: 'agy',
      }).facts.agyInputBoxVisible,
    ).toBe(false)

    const codexDraftMentioningEnter = [
      '› First line of user prompt',
      '  /tmp/image.png',
      '',
      '• Press Esc to cancel if needed.',
      '',
      '› Fix the bug where Enter to confirm fails',
      '',
      '  GPT-6.3 Astra xhigh · ~ · Context 80% used',
    ].join('\n')
    expect(inputBoxShows(codexDraftMentioningEnter)).toBe(true)
    expect(
      parseUnreportedApprovalScreen({
        screen: codexDraftMentioningEnter,
        kind: 'question',
        engine: 'codex',
      }),
    ).toBeNull()

    // Non-regression: real Codex unnumbered choice menus (with or without trailing status bar / cursor on row 1 or 2).
    for (const [screen, expected] of [
      [
        [
          'Allow Codex to run this command?',
          '› Yes, allow',
          '  No, cancel',
          '  Enter to confirm · Esc to cancel',
        ].join('\n'),
        ['Yes, allow', 'No, cancel'],
      ],
      [
        [
          'Select reasoning effort',
          '› High',
          '  Medium',
          '',
          '  Enter to select · Esc to cancel',
        ].join('\n'),
        ['High', 'Medium'],
      ],
      [
        [
          'Allow Codex to run this command?',
          '› Yes, allow',
          '  No, cancel',
          '  Enter to confirm · Esc to cancel',
          '',
          '  GPT-6.3 Astra xhigh · ~ · Context 80% used',
        ].join('\n'),
        ['Yes, allow', 'No, cancel'],
      ],
      [
        [
          'Allow Codex to run this command?',
          '  Yes, allow',
          '› No, cancel',
          '  Enter to confirm · Esc to cancel',
          '',
          '  GPT-6.3 Astra xhigh · ~ · Context 80% used',
        ].join('\n'),
        ['Yes, allow', 'No, cancel'],
      ],
    ] as const) {
      const f = inspectTerminalScreen({ screen, engine: 'codex' }).facts
      expect(f.composer).toBeNull()
      expect(inputBoxShows(screen)).toBe(false)
      expect(isScreenDialog(screen)).toBe(true)
      expect(f.waitsOnPerson).toBe(true)
      expect(f.blockedOrModal).toBe(true)
      expect(
        parseUnreportedApprovalScreen({
          screen,
          kind: 'question',
          engine: 'codex',
        })?.options?.map((o) => o.label),
      ).toEqual(expected)
    }

    // Non-Codex `›` lines above a standalone rule or `? for shortcuts` must not satisfy `isAgyInputBoxShows`,
    // and effort pickers with `· prose` must never fake a composer.
    const agyLoading = [
      'Antigravity CLI v1.6.5',
      '› Loading workspace...',
      '────────────────────────────────────────',
    ].join('\n')
    expect(inputBoxShows(agyLoading)).toBe(false)
    expect(
      inspectTerminalScreen({ screen: agyLoading, engine: 'agy' }).facts
        .agyInputBoxVisible,
    ).toBe(false)

    const agyBulletAboveShortcuts = [
      'Command review',
      '› Check diff carefully',
      '? for shortcuts',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: agyBulletAboveShortcuts, engine: 'agy' })
        .facts.agyInputBoxVisible,
    ).toBe(false)

    const effortPicker = [
      'Select effort level',
      '› Effort high · best quality',
      '  Effort low · fastest',
    ].join('\n')
    const effortFacts = inspectTerminalScreen({
      screen: effortPicker,
      engine: 'codex',
    }).facts
    expect(effortFacts.composer).toBeNull()
    expect(effortFacts.draft).toBe('')
    expect(inputBoxShows(effortPicker)).toBe(false)
  })

  test('handles Claude Code 3-line statusbars, bypass footers, tall drafts, and limit menus cleanly', () => {
    const claudeThreeLineFooter = [
      '────────────────────────────────────────────────────────────',
      '❯ first draft line',
      '  second draft line',
      '────────────────────────────────────────────────────────────',
      '  Vela on main · DeepSeek',
      '  2 background tasks running',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      '  esc to cancel',
    ].join('\n')
    const threeLineFacts = inspectTerminalScreen({
      screen: claudeThreeLineFooter,
    }).facts
    expect(inputBoxShows(claudeThreeLineFooter)).toBe(true)
    expect(isScreenDialog(claudeThreeLineFooter)).toBe(false)
    expect(threeLineFacts.waitsOnPerson).toBe(false)
    expect(threeLineFacts.blockedOrModal).toBe(false)
    expect(
      parseUnreportedApprovalScreen({
        screen: claudeThreeLineFooter,
        kind: 'question',
        engine: 'claude',
      }),
    ).toBeNull()

    const claudeBypassIdle = [
      '────────────────────────────────────────────────────────────',
      '❯\u00a0Try "refactor host.ts"',
      '────────────────────────────────────────────────────────────',
      '  Vela on main DeepSeek V4.1 Flash · xinze-ant',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n')
    expect(inputBoxShows(claudeBypassIdle)).toBe(true)
    expect(isScreenDialog(claudeBypassIdle)).toBe(false)

    const claudeTallDraftBlocked = [
      '⏺ Which option should we pick?',
      '  1. Option A',
      '  2. Option B',
      '────────────────────────────────────────────────────────────',
      '❯\u00a0line 1',
      ...Array.from({ length: 11 }, (_, i) => `  line ${i + 2}`),
      '────────────────────────────────────────────────────────────',
      '  Vela on main DeepSeek V4.1 Flash',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: claudeTallDraftBlocked,
        kind: 'question',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')

    const claudeVeryTallDraft = [
      '────────────────────────────────────────────────────────────',
      '❯ line 1',
      ...Array.from({ length: 16 }, (_, i) => `  line ${i + 2}`),
      '────────────────────────────────────────────────────────────',
      '  esc to cancel',
    ].join('\n')
    expect(inputBoxShows(claudeVeryTallDraft)).toBe(true)
    expect(isScreenDialog(claudeVeryTallDraft)).toBe(false)
    expect(
      inspectTerminalScreen({ screen: claudeVeryTallDraft }).facts
        .waitsOnPerson,
    ).toBe(false)
    expect(
      parseUnreportedApprovalScreen({
        screen: claudeVeryTallDraft,
        kind: 'question',
        engine: 'claude',
      }),
    ).toBeNull()

    // Rule-framed info notes and boxed `│ ──── │` dividers below numbered approvals / limit menus stay detected.
    const approvalWithInfoBox = [
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      '────────────────────────────────────────',
      '  Working directory: /repo',
      '────────────────────────────────────────',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: approvalWithInfoBox }).facts
        .waitsOnPerson,
    ).toBe(true)
    expect(
      parseApprovalScreen({
        screen: approvalWithInfoBox,
        kind: 'permission',
        engine: 'claude',
      }).options?.map((o) => o.label),
    ).toEqual(['Yes', 'No'])

    const boxedApprovalWithDividers = [
      '╭────────────────────────────────────────╮',
      '│ Do you want to proceed?                │',
      '│ ❯ 1. Yes                               │',
      '│   2. No                                │',
      '│ ────────────────────────────────────── │',
      '│   Working directory: /repo             │',
      '│ ────────────────────────────────────── │',
      '╰────────────────────────────────────────╯',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: boxedApprovalWithDividers }).facts
        .waitsOnPerson,
    ).toBe(true)
    expect(
      parseApprovalScreen({
        screen: boxedApprovalWithDividers,
        kind: 'permission',
        engine: 'claude',
      }).options?.map((o) => o.label),
    ).toEqual(['Yes', 'No'])

    const claudeLimitWithResetBox = [
      'You hit your 5-hour usage limit.',
      'What do you want to do?',
      '❯ 1. Stop and wait for limit to reset',
      '  2. Switch to extra usage',
      '────────────────────────────────────────',
      '  Resets 3pm (America/Los_Angeles)',
      '────────────────────────────────────────',
    ].join('\n')
    expect(isClaudeLimitMenuOpen(claudeLimitWithResetBox)).toBe(true)
    expect(
      parseApprovalScreen({
        screen: claudeLimitWithResetBox,
        kind: 'permission',
        engine: 'claude',
      }).options?.map((o) => o.label),
    ).toEqual(['Stop and wait for limit to reset', 'Switch to extra usage'])
  })

  test('recognizes Agy wrapped work panels, spinners, escape-close dynamic panels, and draft shortcut mentions while preserving real dialogs and Pi spinner borders', () => {
    const agyLiveScreens = [
      // Real agy 1.6.5 hides `? for shortcuts` when the input box has text.
      [
        '──────────────────────────────────────────────────────────',
        '> test line 1',
        '  /tmp/a.png',
        '──────────────────────────────────────────────────────────',
        '                                auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '• If a modal opens, press Esc to cancel.',
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /tmp/image.png',
        '──────────────────────────────────────────────────────────',
        '                                auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Fix the bug where Esc to cancel',
        '  triggers a fake card',
        '──────────────────────────────────────────────────────────',
        '                                auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Explain the Esc to cancel shortcut',
        '  and how it differs from closing a panel',
        '──────────────────────────────────────────────────────────',
        'esc to cancel                   auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Explain the dialog behavior',
        '  when Esc to cancel appears on line 2',
        '──────────────────────────────────────────────────────────',
        'esc to cancel                   auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /Users/dev/.local/state/herdr-core/default/files/t1mq/image-2.png',
        '──────────────────────────────────────────────────────────',
        '● Agent(self: Slice 1 Implementer) · Gemini Neon',
        '  Running command · 11m16s',
        '──────────────────────────────────────────────────────────',
        'esc to cancel   auto · Gemini Neon · xhigh · 1 subagent',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /tmp/image.png',
        '──────────────────────────────────────────────────────────',
        '  ⠋ Agent(worker-1) · Running tests · 12s',
        '──────────────────────────────────────────────────────────',
        'esc to cancel                    auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /tmp/image.png',
        '──────────────────────────────────────────────────────────',
        'Context Usage: 42% (84k / 200k)',
        '  System: 12k · History: 72k',
        '──────────────────────────────────────────────────────────',
        'esc to close                     auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> ',
        '──────────────────────────────────────────────────────────',
        'Agents (2 active)',
        '> self: Slice 1 Implementer   Running · 11m',
        '  research: Codebase Audit    Done · 2m',
        '──────────────────────────────────────────────────────────',
        'esc to close                     auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> line 1',
        ...Array.from({ length: 16 }, (_, i) => `  line ${i + 2}`),
        '──────────────────────────────────────────────────────────',
        'esc to cancel                    auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /tmp/image.png',
        '──────────────────────────────────────────────────────────',
        '● Swarm(main) · 2 agents',
        '──────────────────────────────────────────────────────────',
        '● Agent(sub-1) · Running',
        '──────────────────────────────────────────────────────────',
        '● [14:00] Background task',
        '──────────────────────────────────────────────────────────',
        'esc to cancel                    auto · Gemini Neon · xhigh',
      ].join('\n'),
    ]
    for (const screen of agyLiveScreens) {
      const f = inspectTerminalScreen({ screen, engine: 'agy' }).facts
      expect(inputBoxShows(screen)).toBe(true)
      expect(f.agyInputBoxVisible).toBe(true)
      expect(isScreenDialog(screen)).toBe(false)
      expect(f.waitsOnPerson).toBe(false)
      expect(f.blockedOrModal).toBe(false)
      expect(
        parseUnreportedApprovalScreen({
          screen,
          kind: 'question',
          engine: 'agy',
        }),
      ).toBeNull()
    }

    // Real dialogs MUST stay detected even when rule-bordered or below an older rule-framed user prompt.
    const realCmdBelowOldPrompt = [
      '──────────────────────────────────────────────────────────',
      '> run rm -rf build',
      '──────────────────────────────────────────────────────────',
      'Command',
      'Run this command?',
      '> 1. Yes, run command',
      '  2. No, cancel',
      '──────────────────────────────────────────────────────────',
      'esc to cancel                          Gemini 4 Neon · high',
    ].join('\n')
    expect(inputBoxShows(realCmdBelowOldPrompt)).toBe(false)
    expect(isScreenDialog(realCmdBelowOldPrompt)).toBe(true)
    expect(
      inspectTerminalScreen({ screen: realCmdBelowOldPrompt }).facts
        .waitsOnPerson,
    ).toBe(true)
    expect(
      parseApprovalScreen({
        screen: realCmdBelowOldPrompt,
        kind: 'permission',
        engine: 'agy',
      }).options?.map((o) => o.label),
    ).toEqual(['Yes, run command', 'No, cancel'])

    const realRuleBorderedBareDialog = [
      'Select an option',
      '──────────────────────────────────────────────────────────',
      '> Yes, proceed',
      '  No, cancel',
      '──────────────────────────────────────────────────────────',
      'Enter to select · Esc to cancel',
    ].join('\n')
    expect(inputBoxShows(realRuleBorderedBareDialog)).toBe(false)
    expect(isScreenDialog(realRuleBorderedBareDialog)).toBe(true)
    expect(
      inspectTerminalScreen({ screen: realRuleBorderedBareDialog }).facts
        .waitsOnPerson,
    ).toBe(true)
    expect(
      parseUnreportedApprovalScreen({
        screen: realRuleBorderedBareDialog,
        kind: 'question',
        engine: 'agy',
      })?.options?.map((o) => o.label),
    ).toEqual(['Yes, proceed', 'No, cancel'])

    // Real Agy 2-line footer (`↑/↓ Navigate · enter Select` above `esc to cancel`) & boxed checkbox dialog.
    const agyTwoLineDialog = [
      'Select an option',
      '──────────────────────────────────────────────────────────',
      '> Yes, proceed',
      '  No, cancel',
      '──────────────────────────────────────────────────────────',
      '  ↑/↓ Navigate · enter Select · esc Skip',
      'esc to cancel                   auto · Gemini Neon · xhigh',
    ].join('\n')
    const agyTwoLineFacts = inspectTerminalScreen({
      screen: agyTwoLineDialog,
      engine: 'agy',
    }).facts
    expect(inputBoxShows(agyTwoLineDialog)).toBe(false)
    expect(agyTwoLineFacts.agyInputBoxVisible).toBe(false)
    expect(isScreenDialog(agyTwoLineDialog)).toBe(true)
    expect(agyTwoLineFacts.waitsOnPerson).toBe(true)
    expect(
      parseUnreportedApprovalScreen({
        screen: agyTwoLineDialog,
        kind: 'question',
        engine: 'agy',
      })?.options?.map((o) => o.label),
    ).toEqual(['Yes, proceed', 'No, cancel'])

    const agyBoxedCheckbox = [
      'Select features',
      '──────────────────────────────────────────────────────────',
      '> [x] Auth',
      '  [ ] Billing',
      '  ↑/↓ Navigate · space Toggle',
      '──────────────────────────────────────────────────────────',
      'esc to cancel                          Gemini 4 Neon · high',
    ].join('\n')
    expect(inputBoxShows(agyBoxedCheckbox)).toBe(false)
    expect(isScreenDialog(agyBoxedCheckbox)).toBe(true)
    expect(
      inspectTerminalScreen({ screen: agyBoxedCheckbox }).facts.waitsOnPerson,
    ).toBe(true)

    // Checkbox-headed rule box directly under `Select an option` must not be treated as a live input box.
    const checkboxUnderSelectHeader = [
      'Select an option',
      '──────────────────────────────────────────────────────────',
      '> [x] Auth',
      '  [ ] Billing',
      '──────────────────────────────────────────────────────────',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: checkboxUnderSelectHeader }).facts
        .blockedOrModal,
    ).toBe(true)

    // Agy Plan Review, scrolled numbered menu (`↑ 3. / > 4.`), and `●`-headed dialog below old prompt.
    const agyPlanReviewBelowPrompt = [
      '──────────────────────────────────────────────────────────',
      '> refactor the parser and update tests',
      '──────────────────────────────────────────────────────────',
      'Plan review',
      'Review implementation_plan.md before execution.',
      'Approve or provide feedback to revise the plan.',
      '──────────────────────────────────────────────────────────',
      'esc to cancel                   auto · Gemini Neon · xhigh',
    ].join('\n')
    expect(inputBoxShows(agyPlanReviewBelowPrompt)).toBe(false)
    expect(
      inspectTerminalScreen({ screen: agyPlanReviewBelowPrompt, engine: 'agy' })
        .facts.agyInputBoxVisible,
    ).toBe(false)
    expect(
      parseApprovalScreen({
        screen: agyPlanReviewBelowPrompt,
        kind: 'question',
        engine: 'agy',
      }).mode,
    ).toBe('text-input')

    const agyScrolledBelowPrompt = [
      '──────────────────────────────────────────────────────────',
      '> pick a model',
      '──────────────────────────────────────────────────────────',
      'Question 1/1: Select model',
      '  ↑ 3. claude-haiku-4-5',
      '  > 4. gpt-5.4',
      '    5. gemini-2.5-pro',
      '──────────────────────────────────────────────────────────',
      'esc to cancel                   auto · Gemini Neon · xhigh',
    ].join('\n')
    expect(inputBoxShows(agyScrolledBelowPrompt)).toBe(false)
    expect(isScreenDialog(agyScrolledBelowPrompt)).toBe(true)
    expect(
      parseApprovalScreen({
        screen: agyScrolledBelowPrompt,
        kind: 'question',
        engine: 'agy',
      }).options?.map((o) => o.label),
    ).toEqual(['claude-haiku-4-5', 'gpt-5.4', 'gemini-2.5-pro'])

    const bulletDialogBelowPrompt = [
      '──────────────────────────────────────────────────────────',
      '> deploy',
      '──────────────────────────────────────────────────────────',
      '● Deploy to production?',
      '  → Yes, deploy',
      '    No, cancel',
      '──────────────────────────────────────────────────────────',
      '  Enter to select · Esc to cancel',
    ].join('\n')
    expect(inputBoxShows(bulletDialogBelowPrompt)).toBe(false)
    expect(isScreenDialog(bulletDialogBelowPrompt)).toBe(true)
    expect(
      inspectTerminalScreen({ screen: bulletDialogBelowPrompt }).facts
        .waitsOnPerson,
    ).toBe(true)
    expect(
      parseUnreportedApprovalScreen({
        screen: bulletDialogBelowPrompt,
        kind: 'question',
        engine: 'agy',
      })?.options?.map((o) => o.label),
    ).toEqual(['Yes, deploy', 'No, cancel'])

    // Pi / Vela spinner top border directly beneath a numbered reply does not wrap into Option 2.
    const piSpinnerBelowNumbered = [
      'Which plan?',
      '  1. Plan A',
      '  2. Plan B',
      '── ⠋ Retrying (1/3) in 2s... (escape to cancel) ────────────────────────',
      '',
      '────────────────────────────────────────────────────────────────────────',
      ' ~/codes/wcg/Vela',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: piSpinnerBelowNumbered,
        kind: 'question',
        engine: 'pi',
      }).mode,
    ).toBe('inline-terminal')
  })
})
