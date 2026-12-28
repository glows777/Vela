import { describe, expect, test } from 'bun:test'
import {
  countClaudeSetEffortLines,
  countClaudeSetModelLines,
  parseClaudeSwitchConfirmDialog,
} from '../src/main/herdr/adapters/claude/fallback-picker.ts'
import {
  countCodexModelChangedLines,
  countCodexUnexpectedArgLines,
  parseCodexModelChangedNotice,
} from '../src/main/herdr/adapters/codex/fallback-picker.ts'
import {
  detectAdapterOpenModal as detectOpenModal,
  extractAttachFirstPaint,
  hasAdapterComposerAnchor as hasComposerAnchor,
  hasAdapterComposerDraft as hasComposerDraft,
  parseAdapterModelScreen as parseModelScreen,
} from '../src/main/herdr/adapters/fallback-model-dispatch.ts'
import { detectPiModelSelector } from '../src/main/herdr/adapters/pi/fallback-screen.ts'
import {
  countVelaSetEffortLines,
  countVelaSetModelLines,
  detectVelaModelSelector,
  readVelaUnsupportedEffortLines,
} from '../src/main/herdr/adapters/vela/fallback-screen.ts'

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

    // Unquoted Claude Set model preserves decimals (4.6, 5.5) while trimming trailing sentence punctuation
    expect(
      parseModelScreen(
        'claude',
        'Set model to Opus 4.6\n──────────\n❯ \n──────────\n? for shortcuts',
      ).setModelText,
    ).toBe('Opus 4.6')
    expect(
      parseModelScreen(
        'claude',
        'Set model to Claude Sonnet 5.5 · Flashway. Cache reset.\n──────────\n❯ \n──────────\n? for shortcuts',
      ).setModelText,
    ).toBe('Claude Sonnet 5.5 · Flashway')
    expect(
      parseModelScreen(
        'claude',
        'Set model to default (claude-opus-4.6).\n──────────\n❯ \n──────────\n? for shortcuts',
      ).setModelText,
    ).toBe('claude-opus-4.6')
  })

  test('anchors footer mode parsing below composer so prose mentioning plan mode never pollutes mode', () => {
    const claudeProse = [
      'Assistant: Next we should enable plan mode on this branch.',
      'We can also try accept edits on the docs.',
      '────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(parseModelScreen('claude', claudeProse).mode).toBe('default')

    const agyProse = [
      'Assistant: Remember to test plan mode before merging.',
      '────────────────────────────────────',
      '> ',
      '────────────────────────────────────',
      '~/repo (main)     Gemini 4 Neon · Extra Low',
    ].join('\n')
    expect(parseModelScreen('agy', agyProse)).toEqual({
      model: null,
      modelLabel: 'Gemini 4 Neon',
      effort: 'extra-low',
      mode: 'default',
    })

    const codexProse = [
      'Assistant: Let us stay out of plan mode for now.',
      '› ',
      '  GPT-5.4 high · 95% left',
      '  ? for shortcuts',
    ].join('\n')
    expect(parseModelScreen('codex', codexProse).mode).toBe('default')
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

    // Codex 0.180.0 multi-word display name footer + "Model changed to" notice
    const codexV0180 = [
      '• Model changed to gpt-6.2-astra low for this session only',
      '• Model changed to gpt-6.2-astra medium for this session only',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.2 Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n')
    expect(hasComposerAnchor('codex', codexV0180)).toBe(true)
    expect(hasComposerDraft('codex', codexV0180)).toBe(false)
    expect(parseModelScreen('codex', codexV0180)).toEqual({
      model: 'gpt-6.2 Astra',
      modelLabel: 'gpt-6.2 Astra',
      effort: 'medium',
      mode: 'default',
      setModelText: 'gpt-6.2-astra',
      setEffortText: 'medium',
    })
    expect(countCodexModelChangedLines(codexV0180)).toBe(2)
    expect(parseCodexModelChangedNotice(codexV0180)).toEqual({
      model: 'gpt-6.2-astra',
      effort: 'medium',
    })
    expect(
      countCodexUnexpectedArgLines(
        '\x1b[31mError: Unexpected argument "gpt-6.2-astra"\x1b[0m',
      ),
    ).toBe(1)

    // Codex 0.180.0 resumed-session "default" effort footer must parse model cleanly without false draft_present
    const codexDefaultEffortFooter = [
      '› Ask Codex to do anything',
      '',
      '  GPT-6.3 Astra default · /tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n')
    expect(hasComposerAnchor('codex', codexDefaultEffortFooter)).toBe(true)
    expect(hasComposerDraft('codex', codexDefaultEffortFooter)).toBe(false)
    expect(parseModelScreen('codex', codexDefaultEffortFooter)).toEqual({
      model: 'gpt-6.3 Astra',
      modelLabel: 'gpt-6.3 Astra',
      effort: null,
      mode: 'default',
    })

    // Non-reasoning Codex footer with path separator must not trigger false draft_present
    const codexNoEffortFooter = [
      '› Ask Codex to do anything',
      '  my-fast-model · ~/codes/vela',
      '  ? for shortcuts',
    ].join('\n')
    expect(hasComposerAnchor('codex', codexNoEffortFooter)).toBe(true)
    expect(hasComposerDraft('codex', codexNoEffortFooter)).toBe(false)
    expect(parseModelScreen('codex', codexNoEffortFooter)).toMatchObject({
      model: 'my-fast-model',
      effort: null,
      mode: 'default',
    })

    // Codex 0.180.0 seasonal Braille snowfall overlays across idle composer box must not trigger draft_present,
    // while real typed drafts alongside Braille snow must still be detected as drafts.
    const codexBrailleIdle = [
      '›⠁Ask Codex to do anything         ⠈      ⠁',
      '       ⢀            ⠠     ⠄         ⠠',
      '  GPT-6.3 Astra high · /private/tmp/work · Context 0% used · 5h 100% left · weekly 94% left',
      '  ← for agents · ? for shortcuts   ⠄',
      '         ⠠      ⠁',
    ].join('\n')
    expect(hasComposerAnchor('codex', codexBrailleIdle)).toBe(true)
    expect(hasComposerDraft('codex', codexBrailleIdle)).toBe(false)
    expect(parseModelScreen('codex', codexBrailleIdle)).toMatchObject({
      model: 'gpt-6.3 Astra',
      effort: 'high',
      mode: 'default',
    })

    const codexBrailleTypedDraft = [
      '›⠁fix auth timeout         ⠈      ⠁',
      '       ⢀            ⠠     ⠄         ⠠',
      '  GPT-6.3 Astra high · /private/tmp/work · Context 0% used',
      '  ← for agents · ? for shortcuts',
    ].join('\n')
    expect(hasComposerDraft('codex', codexBrailleTypedDraft)).toBe(true)

    const codexBrailleContinuationDraft = [
      '›⠁Ask Codex to do anything         ⠈',
      '  second line draft ⢀  ⠠',
      '  GPT-6.3 Astra high · /private/tmp/work',
      '  ? for shortcuts',
    ].join('\n')
    expect(hasComposerDraft('codex', codexBrailleContinuationDraft)).toBe(true)

    // Path-like continuation lines inside an unboxed Codex composer must remain drafts (never misclassified as footer)
    const codexPathLikeDraft = [
      '› ',
      'files to inspect · /tmp/example',
      '  GPT-6.3 Astra high · /repo',
      '  ? for shortcuts',
    ].join('\n')
    expect(hasComposerDraft('codex', codexPathLikeDraft)).toBe(true)

    const codexSingleWordPathDraft = [
      '› ',
      'foo · /tmp/example',
      '  GPT-6.3 Astra high · /repo',
      '  ? for shortcuts',
    ].join('\n')
    expect(hasComposerDraft('codex', codexSingleWordPathDraft)).toBe(true)
  })

  test('parses Vela footer (standard, planLabel, (no model), slash-in-model, background tasks) and confirmation lines', () => {
    const velaStandard = [
      '[model] Session now uses anthropic/claude-sonnet-4-5',
      '[thinking] Session now uses: high',
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · 20261218-153000-a1b2',
      ' ↑1.2k ↓340 $0.08 12%        anthropic/claude-sonnet-4-5 · high',
    ].join('\n')
    expect(parseModelScreen('vela', velaStandard)).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
      modelLabel: 'anthropic/claude-sonnet-4-5',
      effort: 'high',
      mode: null,
      setModelText: 'anthropic/claude-sonnet-4-5',
      setEffortText: 'high',
    })
    expect(countVelaSetModelLines(velaStandard)).toBe(1)
    expect(countVelaSetEffortLines(velaStandard)).toBe(1)

    const velaPlanAndBg = [
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · my-session',
      ' ↑4.2k ↓910 38%     openrouter/anthropic/claude-opus-4-5 · xhigh · ChatGPT plan',
      ' 2 background tasks · bg-1, bg-2',
    ].join('\n')
    expect(parseModelScreen('vela', velaPlanAndBg)).toEqual({
      model: 'openrouter/anthropic/claude-opus-4-5',
      modelLabel: 'openrouter/anthropic/claude-opus-4-5',
      effort: 'xhigh',
      mode: null,
      setModelText: null,
      setEffortText: null,
    })

    const velaNoModel = [
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · new-session',
      ' ↑0 ↓0 0%                 (no model) · medium',
    ].join('\n')
    expect(parseModelScreen('vela', velaNoModel)).toEqual({
      model: null,
      modelLabel: null,
      effort: 'medium',
      mode: null,
      setModelText: null,
      setEffortText: null,
    })

    const unsupported = readVelaUnsupportedEffortLines(
      '[thinking] openai/gpt-4o-mini does not support xhigh; using off (switching to a model that supports xhigh uses it)',
    )
    expect(unsupported).toEqual({
      count: 1,
      lastMessage:
        'openai/gpt-4o-mini does not support xhigh; using off (switching to a model that supports xhigh uses it)',
      lastTarget: 'xhigh',
    })

    // 80-col wrapped unsupported-effort notice collapses whitespace to a clean single line
    const wrappedUnsupported = readVelaUnsupportedEffortLines(
      [
        '[thinking] openai/gpt-4o-mini does not support',
        '  xhigh; using off   (switching to a model that',
        '  supports xhigh uses it)',
      ].join('\n'),
    )
    expect(wrappedUnsupported).toEqual({
      count: 1,
      lastMessage:
        'openai/gpt-4o-mini does not support xhigh; using off (switching to a model that supports xhigh uses it)',
      lastTarget: 'xhigh',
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

  test('detects drafts with dim right borders, trailing ghost text, and >14-line multiline input; fails closed without anchor', () => {
    // Boxed Agy draft with dim right border must NOT be mistaken for dim placeholder
    const boxedAgyDraft = [
      '╭────────────────────────────────────────╮',
      '\x1b[90m│\x1b[0m > deploy prod now   \x1b[90m│\x1b[0m',
      '╰────────────────────────────────────────╯',
      '~/repo     Gemini 4 Neon · high',
    ].join('\n')
    expect(hasComposerDraft('agy', boxedAgyDraft)).toBe(true)

    // Boxed Agy genuine dim placeholder IS allowed
    const boxedAgyPlaceholder = [
      '╭────────────────────────────────────────╮',
      '\x1b[90m│\x1b[0m > \x1b[90mAsk anything\x1b[0m \x1b[90m│\x1b[0m',
      '╰────────────────────────────────────────╯',
      '~/repo     Gemini 4 Neon · high',
    ].join('\n')
    expect(hasComposerDraft('agy', boxedAgyPlaceholder)).toBe(false)

    // Non-dim user text followed by dim ghost completion is a real draft
    const ghostAfterDraft = [
      '────────────────────────────────────',
      '❯ fix bug\x1b[2m in auth.ts\x1b[0m',
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(hasComposerDraft('claude', ghostAfterDraft)).toBe(true)

    // Extended background (48;2;r;g;b and 48;5;90) and underline color (58;2;...) MUST NOT misparse as dim
    const darkBgTruecolorDraft = [
      '────────────────────────────────────',
      '❯ \x1b[48;2;24;24;27mdeploy prod now\x1b[0m',
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(hasComposerDraft('claude', darkBgTruecolorDraft)).toBe(true)

    const darkBg256Draft = [
      '────────────────────────────────────',
      '> \x1b[48;5;90mdeploy prod now\x1b[0m',
      '────────────────────────────────────',
      '~/repo     Gemini 4 Neon · high',
    ].join('\n')
    expect(hasComposerDraft('agy', darkBg256Draft)).toBe(true)

    const underlineTruecolorPiDraft = [
      '────────────────────────────────────',
      '\x1b[58;2;24;24;27mfix parser\x1b[0m',
      '────────────────────────────────────',
      '~/repo (main)',
      '0.0%/262k (magpie) codex/gpt-6.3-astra • high',
    ].join('\n')
    expect(hasComposerDraft('pi', underlineTruecolorPiDraft)).toBe(true)

    // Multiline drafts taller than 14 lines (Claude) and 12 lines (Pi) are detected across full viewport
    const longClaudeDraft = [
      '────────────────────────────────────',
      '❯ line 1',
      ...Array.from({ length: 18 }, (_, i) => `line ${i + 2}`),
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(hasComposerDraft('claude', longClaudeDraft)).toBe(true)

    const longPiDraft = [
      '────────────────────────────────────',
      ...Array.from({ length: 18 }, (_, i) => `draft row ${i + 1}`),
      '────────────────────────────────────',
      '~/repo (main)',
      '0.0%/262k (magpie) codex/gpt-6.3-astra • high',
    ].join('\n')
    expect(hasComposerDraft('pi', longPiDraft)).toBe(true)

    // Missing composer anchor fails closed
    expect(hasComposerAnchor('claude', '')).toBe(false)
    expect(hasComposerAnchor('claude', 'Just some arbitrary log output')).toBe(
      false,
    )
    expect(
      hasComposerAnchor(
        'pi',
        'overflowed text line 1\noverflowed text line 2\n────────────────────\n0.0%/262k (magpie) codex/gpt-6.3-astra • high',
      ),
    ).toBe(false)
  })

  test('ignores modal/selector keywords in chat prose above an intact idle composer', () => {
    const claudeChat = [
      'Assistant: Use /model to select model or answer Switch model? when prompted.',
      '────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(detectOpenModal('claude', claudeChat)).toBe(false)

    const piChat = [
      'Assistant: You can open Select model with ↑↓ navigate to pick one.',
      '────────────────────────────────────',
      '',
      '────────────────────────────────────',
      '~/repo (main)',
      '0.0%/262k (magpie) codex/gpt-6.3-astra • high',
    ].join('\n')
    expect(detectPiModelSelector(piChat)).toBe(false)
    expect(detectOpenModal('pi', piChat)).toBe(false)
  })

  test('detects bordered Pi model selector and bordered unnumbered Claude/Agy modals while rejecting composer anchor', () => {
    const borderedPiSelector = [
      '────────────────────────────────────',
      'Select model',
      '❯ magpie/codex/gpt-6.3-astra (active)',
      '↑↓ navigate · enter select · esc cancel',
      '────────────────────────────────────',
      '~/codes/vela (main)',
      '12.4%/272k (magpie) codex/gpt-6.3-astra • high',
    ].join('\n')
    expect(detectPiModelSelector(borderedPiSelector)).toBe(true)
    expect(detectOpenModal('pi', borderedPiSelector)).toBe(true)
    expect(hasComposerAnchor('pi', borderedPiSelector)).toBe(false)

    const borderedClaudePicker = [
      '────────────────────────────────────',
      'Select model',
      '❯ Claude Opus 5.5',
      '  Claude Sonnet 5.5',
      '↑/↓ to navigate · Enter to confirm · Esc to cancel',
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(detectOpenModal('claude', borderedClaudePicker)).toBe(true)
    expect(hasComposerAnchor('claude', borderedClaudePicker)).toBe(false)

    const borderedAgyPicker = [
      '╭────────────────────────────────────╮',
      '│ Choose an option                   │',
      '│ > Option A                         │',
      '│   Option B                         │',
      '╰────────────────────────────────────╯',
      '~/repo     Gemini 4 Neon · high',
    ].join('\n')
    expect(hasComposerAnchor('agy', borderedAgyPicker)).toBe(false)
  })
})

describe('parseClaudeSwitchConfirmDialog & detectPiModelSelector', () => {
  test('parses bottom-anchored Claude Switch model? dialog and rejects unanchored or cursorless matches', () => {
    const yesDefault = [
      'Switch model?',
      'Switching models will invalidate the prompt cache.',
      '❯ 1. Yes, switch to Claude Sonnet 5.5 · Flashway',
      '  2. No, go back',
      'Enter to confirm · Esc to cancel',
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

    // Cursorless dialog MUST return null (never guess Enter)
    const noCursor = [
      'Switch model?',
      '  1. Yes, switch to Opus 4.6',
      '  2. No, go back',
    ].join('\n')
    expect(parseClaudeSwitchConfirmDialog(noCursor)).toBeNull()

    // Scrollback Switch model? above an unrelated active tool approval prompt MUST return null
    const scrollbackAboveApproval = [
      'Switch model?',
      '❯ 1. Yes, switch to Claude Sonnet 5.5 · Flashway',
      '  2. No, go back',
      '',
      'Allow running rm -rf build?',
      '❯ 1. Yes',
      '  2. No',
    ].join('\n')
    expect(parseClaudeSwitchConfirmDialog(scrollbackAboveApproval)).toBeNull()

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

  test('supports Claude custom statusLine footers, non-Claude gateway banners, with-effort/top-effort hints, and ANSI faint+color dim placeholders', () => {
    // Turn-0 remote Claude with custom statusLine (no ctx/%/$) and non-Claude gateway banner
    const remoteCustomStatusLine = [
      ' ▐▛███▛█   Claude Code v2.1.351',
      '▝▜██████▀  DeepSeek V4.1 Flash · xinze-ant · API Usage Billing',
      ' ▝▝   ▝▝   ~/codes/xinze/duplex-ai-extension',
      '────────────────────────────────────────────────────',
      '❯\u00a0Try "fix typecheck errors"',
      '────────────────────────────────────────────────────',
      '  duplex-ai-extension on main DeepSeek V4.1 Flash · xinze-ant',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n')
    expect(hasComposerAnchor('claude', remoteCustomStatusLine)).toBe(true)
    expect(hasComposerDraft('claude', remoteCustomStatusLine)).toBe(false)
    expect(detectOpenModal('claude', remoteCustomStatusLine)).toBe(false)
    expect(parseModelScreen('claude', remoteCustomStatusLine)).toEqual({
      model: null,
      modelLabel: 'DeepSeek V4.1 Flash · xinze-ant',
      effort: null,
      mode: 'bypassPermissions',
      setModelText: null,
      setEffortText: null,
    })

    // Turn-0 local Claude with custom statusLine alone in default mode + `with high effort` banner + top `● high · /effort`
    const localDefaultCustomStatusLine = [
      ' ▐▛███▛█   Claude Code v2.1.347',
      '▝▜██████▀  Claude Opus 5.5 · Flashway with high effort · API Usage Billing',
      ' ▝▝   ▝▝   ~/codes/wcg/vela-leader/Vela',
      '                                         ● xhigh · /effort',
      '────────────────────────────────────────────────────',
      '❯\u00a0',
      '────────────────────────────────────────────────────',
      '  ~/codes/wcg/vela-leader/Vela main Opus 5.5',
    ].join('\n')
    expect(hasComposerAnchor('claude', localDefaultCustomStatusLine)).toBe(true)
    expect(parseModelScreen('claude', localDefaultCustomStatusLine)).toEqual({
      model: null,
      modelLabel: 'Claude Opus 5.5 · Flashway',
      effort: 'xhigh',
      mode: 'default',
      setModelText: null,
      setEffortText: null,
    })

    // Built-in Anthropic billing banner still drops `API Usage Billing` while keeping `with medium effort`
    const builtInBanner = [
      ' ▐▛███▛█   Claude Code v2.1.347',
      '▝▜██████▀  Opus 4.6 with medium effort · API Usage Billing',
      '────────────────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(parseModelScreen('claude', builtInBanner)).toMatchObject({
      modelLabel: 'Opus 4.6',
      effort: 'medium',
      mode: 'default',
    })

    // Context window suffix `(1M context)` preceding `with <effort> effort` is stripped cleanly for built-in and dual-gateway banners
    const contextWithEffort = [
      ' ▐▛███▛█   Claude Code v2.1.351',
      '▝▜██████▀  Opus 4.6 (1M context) with medium effort · Claude Max',
      '────────────────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(parseModelScreen('claude', contextWithEffort)).toMatchObject({
      modelLabel: 'Opus 4.6',
      effort: 'medium',
    })

    const gatewayContextWithEffort = [
      ' ▐▛███▛█   Claude Code v2.1.351',
      '▝▜██████▀  DeepSeek V4.1 Flash (1M context) with high effort · xinze-ant · API Usage Billing',
      '────────────────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(parseModelScreen('claude', gatewayContextWithEffort)).toMatchObject({
      modelLabel: 'DeepSeek V4.1 Flash · xinze-ant',
      effort: 'high',
    })

    // 2-part org / cloud-provider banners do not append account/provider metadata onto modelLabel
    for (const [bannerLine, expectedLabel] of [
      ["Opus 4.6 · Acme's Organization", 'Opus 4.6'],
      ['Sonnet 4.6 · AWS Bedrock', 'Sonnet 4.6'],
      ['Opus 4.6 · Vertex AI', 'Opus 4.6'],
      ['Sonnet 4.6 · Foundry', 'Sonnet 4.6'],
      ['Opus 4.6 · Anthropic Console', 'Opus 4.6'],
      ['Opus 4.6 · Acme Corp', 'Opus 4.6'],
    ] as const) {
      const screen = [
        ' ▐▛███▛█   Claude Code v2.1.351',
        `▝▜██████▀  ${bannerLine}`,
        '────────────────────────────────────────────────────',
        '❯ ',
        '────────────────────────────────────────────────────',
        '? for shortcuts',
      ].join('\n')
      expect(parseModelScreen('claude', screen).modelLabel).toBe(expectedLabel)
    }

    // Fail-closed: approvals, Y/N prompts, questions, interactive overlays (Ctrl+R / modal footers), extra prompts below a divider, or top-clipped fragments must NOT anchor
    for (const unsafeScreen of [
      '────────────\n❯ \n────────────\nAllow bash?\n1. Yes\n2. No',
      '────────────\n❯ \n────────────\nOverwrite file? [y/N]',
      '────────────\n❯ \n────────────\nProceed with destructive push?',
      '────────────\n❯ \n────────────\n❯ sub-prompt',
      '❯ \n────────────\n  custom status line without top divider',
    ]) {
      expect(hasComposerAnchor('claude', unsafeScreen)).toBe(false)
    }

    for (const overlayScreen of [
      "────────────\n❯ \n────────────\n(reverse-i-search)`': ",
      '────────────\n❯ \n────────────\nEnter to submit · Esc to exit',
      '────────────\n❯ \n────────────\n← → to adjust · Enter to confirm · Esc to exit',
      '────────────\n❯ \n────────────\nPress Esc to return',
    ]) {
      expect(hasComposerAnchor('claude', overlayScreen)).toBe(false)
      expect(detectOpenModal('claude', overlayScreen)).toBe(true)
    }

    // Attach first-paint extraction strips trailing live CSI ?2026h frames and preserves ECMA-48 CSI/CAN + orthogonal SGR faint+color
    const rawAttach = [
      '\x18\x1b[!p\x1b[H\x1b[2J\x1b[=0;1u────────────────────────────────────\x1b[0m',
      '\x1b[0m\x1b[38;2;95;95;95m❯\u00a0\x1b[0m\x1b[2m\x1b[38;5;5m直接对单声道跑停顿统一 1s。\x1b[0m',
      '\x1b[0m\x1b[38;2;138;138;138m────────────────────────────────────\x1b[0m',
      '  \x1b[1m\x1b[38;5;4mduplex-ai-extension \x1b[0m\x1b[2mDeepSeek\x1b[0m\x1b[>4;2m\x1b[47;3H\x1b[=5;1u\x1b]7501;state=idle\x1b\\\x1b[?2026h\x1b[10;1Hstale live frame',
    ].join('\r\n')
    const paint = extractAttachFirstPaint(rawAttach)
    expect(paint).not.toContain('stale live frame')
    expect(hasComposerAnchor('claude', paint)).toBe(true)
    expect(hasComposerDraft('claude', paint)).toBe(false)

    // Non-dim user text (including near-black 256-color 38;5;233) is still rejected as a real draft
    const nearBlackDraft = [
      '────────────────────────────────────',
      '❯\u00a0\x1b[38;5;233mhello world\x1b[0m',
      '────────────────────────────────────',
      '  ~/repo main Opus 5.5',
    ].join('\n')
    expect(hasComposerDraft('claude', nearBlackDraft)).toBe(true)
  })

  test('Agy 1.6.0 colon mode placeholders and Best-of-N mode parse cleanly without draft_present', () => {
    for (const [placeholder, footer, expectedMode] of [
      [
        '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
        '? for shortcuts        auto · Gemini 4 Neon · xhigh',
        'auto',
      ],
      [
        '> Plan mode: research & plan only (shift+tab to cycle)',
        '? for shortcuts        plan · Gemini 4 Neon · xhigh',
        'plan',
      ],
      [
        '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
        '? for shortcuts        accept-edits · Gemini 4 Neon · xhigh',
        'accept-edits',
      ],
      [
        '> Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)',
        '? for shortcuts        best-of-n · Gemini 4 Neon · xhigh',
        'best-of-n',
      ],
    ] as const) {
      const screen = [
        '────────────────────────────────────',
        placeholder,
        '────────────────────────────────────',
        footer,
      ].join('\n')
      expect(hasComposerAnchor('agy', screen)).toBe(true)
      expect(hasComposerDraft('agy', screen)).toBe(false)
      expect(parseModelScreen('agy', screen)).toMatchObject({
        modelLabel: 'Gemini 4 Neon',
        effort: 'xhigh',
        mode: expectedMode,
      })
    }

    // Real user draft mentioning a mode name is still rejected
    const realDraft = [
      '────────────────────────────────────',
      '> auto mode broke on this repo',
      '────────────────────────────────────',
      '? for shortcuts        auto · Gemini 4 Neon · xhigh',
    ].join('\n')
    expect(hasComposerDraft('agy', realDraft)).toBe(true)
  })

  test('detects Vela composer anchor, drafts, and SearchSelect picker without prose false-positives', () => {
    const idleVela = [
      'Assistant: Search: check packages/vela/src/cli/tui/footer.ts for details.',
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · session-1',
      ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
    ].join('\n')
    expect(hasComposerAnchor('vela', idleVela)).toBe(true)
    expect(hasComposerDraft('vela', idleVela)).toBe(false)
    expect(detectVelaModelSelector(idleVela)).toBe(false)
    expect(detectOpenModal('vela', idleVela)).toBe(false)

    const draftVela = [
      '────────────────────────────────────────────────',
      ' refactor the model service',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · session-1',
      ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
    ].join('\n')
    expect(hasComposerAnchor('vela', draftVela)).toBe(true)
    expect(hasComposerDraft('vela', draftVela)).toBe(true)

    const velaSearchSelect = [
      '───',
      ' Select Model',
      ' Current: anthropic/claude-sonnet-4-5',
      '',
      ' Search: ',
      ' → anthropic/claude-sonnet-4-5 ✓',
      '   openai/gpt-5.4',
      '',
      ' Type to search · ↑↓ navigate · Enter switch session · Esc cancel',
      ' ~/codes/vela · session-1',
      ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
    ].join('\n')
    expect(hasComposerAnchor('vela', velaSearchSelect)).toBe(false)
    expect(detectVelaModelSelector(velaSearchSelect)).toBe(true)
    expect(detectOpenModal('vela', velaSearchSelect)).toBe(true)

    const velaSearchOnly = [
      ' Search: opus',
      ' → anthropic/claude-opus-4-6',
      ' ~/codes/vela · session-1',
      ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
    ].join('\n')
    expect(hasComposerAnchor('vela', velaSearchOnly)).toBe(false)
    expect(detectVelaModelSelector(velaSearchOnly)).toBe(true)
    expect(detectOpenModal('vela', velaSearchOnly)).toBe(true)

    // Bare `~` footer when cwd === homedir() (no trailing slash) anchors composer and ignores prose above
    const homeDirVela = [
      'Assistant: Search: run rg in your home directory to inspect dotfiles.',
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~ · ses_123',
      ' ↑800 ↓200 $0.02 4%      anthropic/claude-sonnet-4-5 · high',
    ].join('\n')
    expect(hasComposerAnchor('vela', homeDirVela)).toBe(true)
    expect(hasComposerDraft('vela', homeDirVela)).toBe(false)
    expect(detectVelaModelSelector(homeDirVela)).toBe(false)
    expect(detectOpenModal('vela', homeDirVela)).toBe(false)
    expect(parseModelScreen('vela', homeDirVela)).toMatchObject({
      model: 'anthropic/claude-sonnet-4-5',
      effort: 'high',
    })
  })
})
