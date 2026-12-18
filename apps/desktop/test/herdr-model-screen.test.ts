import { describe, expect, test } from 'bun:test'
import {
  countClaudeSetEffortLines,
  countClaudeSetModelLines,
  detectOpenModal,
  detectPiModelSelector,
  hasComposerDraft,
  parseClaudeSwitchConfirmDialog,
  parseModelScreen,
} from '../src/main/herdr/model-screen.ts'

describe('parseModelScreen', () => {
  test('parses Claude modes, Set model/effort confirmations, and start banner', () => {
    const bannerScreen = [
      ' ▐▛███▜▌   Claude Code v2.1.347',
      '▝▜█████▛▘  Claude Opus 5.5 · Flashway · high',
      '  ▘▘ ▝▝    ~/codes/vela',
      '──────────────────────────────────────────────',
      '❯ Try "fix typecheck errors"',
      '──────────────────────────────────────────────',
      '⏵⏵ accept edits on (shift+tab to cycle)',
    ].join('\n')

    expect(parseModelScreen('claude', bannerScreen)).toEqual({
      model: null,
      modelLabel: 'Claude Opus 5.5 · Flashway',
      effort: null,
      mode: 'acceptEdits',
      setModelText: null,
      setEffortText: null,
    })

    const switchedScreen = [
      '\x1b[1mSet model to `flashway/claude-sonnet-5-5`\x1b[0m (Claude Sonnet 5.5 · Flashway)',
      'Set effort level to xhigh (this session only)',
      '──────────────────────────────────────────────',
      '❯ ',
      '──────────────────────────────────────────────',
      '⏸ plan mode on (shift+tab to cycle)',
    ].join('\n')

    expect(parseModelScreen('claude', switchedScreen)).toMatchObject({
      mode: 'plan',
      setModelText: 'flashway/claude-sonnet-5-5',
      setEffortText: 'xhigh',
      effort: 'xhigh',
    })
    expect(countClaudeSetModelLines(switchedScreen)).toBe(1)
    expect(countClaudeSetEffortLines(switchedScreen)).toBe(1)

    expect(
      parseModelScreen(
        'claude',
        '──────────\n❯\n──────────\nauto mode on (shift+tab to cycle)',
      ).mode,
    ).toBe('auto')
    expect(
      parseModelScreen(
        'claude',
        '──────────\n❯\n──────────\nbypass permissions on (shift+tab to cycle)',
      ).mode,
    ).toBe('bypassPermissions')
    expect(
      parseModelScreen('claude', '──────────\n❯\n──────────\n? for shortcuts')
        .mode,
    ).toBe('default')
  })

  test('parses Agy footer stripping tasks/usage suffixes and handles 2-part, 3-part, and standalone rows', () => {
    const twoPart = [
      '────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────',
      '~/repo (main)     Gemini 4 Neon · medium · 2 tasks · /tasks ▇ 82% resets 3h',
    ].join('\n')
    expect(parseModelScreen('agy', twoPart)).toEqual({
      model: null,
      modelLabel: 'Gemini 4 Neon',
      effort: 'medium',
      mode: 'default',
    })

    const threePart = [
      '────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────',
      '~/repo (main)     accept edits · Claude Opus 5.5 · high · 1 task · /tasks',
    ].join('\n')
    expect(parseModelScreen('agy', threePart)).toEqual({
      model: null,
      modelLabel: 'Claude Opus 5.5',
      effort: 'high',
      mode: 'accept-edits',
    })

    const planStandalone = [
      '────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────',
      '~/repo (main)     plan · Orchestrator (Neon)',
    ].join('\n')
    expect(parseModelScreen('agy', planStandalone)).toEqual({
      model: null,
      modelLabel: 'Orchestrator (Neon)',
      effort: null,
      mode: 'plan',
    })

    const defaultStandalone = [
      '────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────',
      '~/repo (main)     Orchestrator (Carbon)',
    ].join('\n')
    expect(parseModelScreen('agy', defaultStandalone)).toEqual({
      model: null,
      modelLabel: 'Orchestrator (Carbon)',
      effort: null,
      mode: 'default',
    })
  })

  test('parses Pi footer including slash-in-model IDs and thinking off', () => {
    const piSlash = [
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      '~/codes/vela (main)',
      '12.4%/272k $0.08  (magpie) codex/gpt-6.3-astra • xhigh',
    ].join('\n')
    expect(parseModelScreen('pi', piSlash)).toEqual({
      model: 'magpie/codex/gpt-6.3-astra',
      modelLabel: 'magpie/codex/gpt-6.3-astra',
      effort: 'xhigh',
      mode: null,
    })

    const piOff =
      '0.0%/262k $0.00  (anthropic) claude-sonnet-4-5 • thinking off'
    expect(parseModelScreen('pi', piOff)).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
      modelLabel: 'anthropic/claude-sonnet-4-5',
      effort: 'off',
      mode: null,
    })
  })

  test('parses Codex footer normalizing ^GPT- to lowercase and detecting Plan mode', () => {
    const codexDefault = [
      '› Explain this codebase',
      '  GPT-5.4 high · 95% left · ~/codes/vela',
      '  ? for shortcuts',
    ].join('\n')
    expect(parseModelScreen('codex', codexDefault)).toEqual({
      model: 'gpt-5.4',
      modelLabel: 'gpt-5.4',
      effort: 'high',
      mode: 'default',
    })

    const codexPlan = [
      '› ',
      '  Plan mode · shift+tab to cycle',
      '  o3 ultra · 100% left · ~/codes/vela',
      '  ? for shortcuts',
    ].join('\n')
    expect(parseModelScreen('codex', codexPlan)).toEqual({
      model: 'o3',
      modelLabel: 'o3',
      effort: 'ultra',
      mode: 'plan',
    })
  })
})

describe('hasComposerDraft & detectOpenModal', () => {
  test('allows empty prompts and placeholders, but refuses user-typed draft text', () => {
    // Claude placeholder OK
    expect(
      hasComposerDraft(
        'claude',
        '────────────\n❯ Try "fix tests"\n────────────\n? for shortcuts',
      ),
    ).toBe(false)
    // Claude user draft refused
    expect(
      hasComposerDraft(
        'claude',
        '────────────\n❯ please refactor auth\n────────────\n? for shortcuts',
      ),
    ).toBe(true)
    // Claude dim ANSI placeholder OK
    expect(
      hasComposerDraft(
        'claude',
        '────────────\n❯ \x1b[2mcustom hint text\x1b[0m\n────────────',
      ),
    ).toBe(false)

    // Agy placeholder OK, draft refused
    expect(
      hasComposerDraft(
        'agy',
        '────────────\n> Ask anything...\n────────────\n~/repo  Gemini 4 Neon · high',
      ),
    ).toBe(false)
    expect(
      hasComposerDraft(
        'agy',
        '────────────\n> deploy the staging build\n────────────\n~/repo  Gemini 4 Neon · high',
      ),
    ).toBe(true)

    // Pi empty editor OK, draft refused
    expect(
      hasComposerDraft(
        'pi',
        '────────────\n\n────────────\n0.0%/262k (magpie) codex/gpt-6.3-astra • high',
      ),
    ).toBe(false)
    expect(
      hasComposerDraft(
        'pi',
        '────────────\nfix the parser bug\n────────────\n0.0%/262k (magpie) codex/gpt-6.3-astra • high',
      ),
    ).toBe(true)

    // Codex placeholder OK, draft refused
    expect(
      hasComposerDraft(
        'codex',
        '› Improve documentation in @filename\n  GPT-5.4 high · 100% left\n  ? for shortcuts',
      ),
    ).toBe(false)
    expect(
      hasComposerDraft(
        'codex',
        '› check tests\n  GPT-5.4 high · 100% left\n  ? for shortcuts',
      ),
    ).toBe(true)
  })

  test('detects modals accurately without false-positives on assistant numbered lists above idle composer', () => {
    const assistantNumberedList = [
      'Which approach do you prefer?',
      '1. Keep the existing queue',
      '2. Replace with keyed lock',
      '────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(detectOpenModal('claude', assistantNumberedList)).toBe(false)

    const approvalPrompt = [
      'Allow running git push?',
      '❯ 1. Yes',
      '  2. No',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(detectOpenModal('claude', approvalPrompt)).toBe(true)

    const ynConfirm = 'Overwrite existing file? [y/N]'
    expect(detectOpenModal('agy', ynConfirm)).toBe(true)
  })
})

describe('parseClaudeSwitchConfirmDialog & detectPiModelSelector', () => {
  test('parses Claude Switch model? confirmation dialog with cursor position', () => {
    const yesDefault = [
      'Switch model?',
      'Switching models will invalidate the prompt cache.',
      '❯ 1. Yes, switch to Claude Sonnet 5.5 · Flashway',
      '  2. No, go back',
    ].join('\n')
    expect(parseClaudeSwitchConfirmDialog(yesDefault)).toEqual({
      confirmLabel: 'Claude Sonnet 5.5 · Flashway',
      yesSelected: true,
      noSelected: false,
    })

    const noSelected = [
      'Switch model?',
      '  1. Yes, switch to Opus 4.6',
      '❯ 2. No, go back',
    ].join('\n')
    expect(parseClaudeSwitchConfirmDialog(noSelected)).toEqual({
      confirmLabel: 'Opus 4.6',
      yesSelected: false,
      noSelected: true,
    })

    expect(
      parseClaudeSwitchConfirmDialog('Allow bash?\n1. Yes\n2. No'),
    ).toBeNull()
  })

  test('detects unexpected Pi model selector', () => {
    const selector = [
      'Select model',
      '❯ magpie/codex/gpt-6.3-astra (active)',
      '  magpie/flashway/claude-opus-5-5',
      '↑↓ navigate · enter select · esc cancel',
    ].join('\n')
    expect(detectPiModelSelector(selector)).toBe(true)

    const idlePi = [
      '────────────────────────',
      '',
      '────────────────────────',
      '0.0%/262k (magpie) codex/gpt-6.3-astra • high',
    ].join('\n')
    expect(detectPiModelSelector(idlePi)).toBe(false)
  })
})
