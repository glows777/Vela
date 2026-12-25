import { describe, expect, test } from 'bun:test'
import { parseApprovalScreen } from '../src/main/herdr/approval-parser.ts'

describe('parseApprovalScreen (truth-driven 3A)', () => {
  test('extracts verbatim options from a high-confidence numbered permission menu', () => {
    const screen = [
      'Bash command',
      '  rm -rf build/',
      '',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, and always allow for this session',
      '  3. No',
      '',
      'Esc to cancel',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen,
      kind: 'permission',
      engine: 'claude-code',
    })
    expect(parsed).toEqual({
      kind: 'permission',
      mode: 'numbered',
      title: 'Do you want to proceed?',
      screen,
      options: [
        { label: 'Yes', keys: ['1', 'enter'], primary: true },
        {
          label: 'Yes, and always allow for this session',
          keys: ['2', 'enter'],
        },
        { label: 'No', keys: ['3', 'enter'] },
      ],
    })
  })

  test('supports agy command approval dialog with model footer and rejects folded commands', () => {
    const screen = [
      'Command',
      '────────────────────────',
      'Run this command?',
      '> 1. Yes, run command',
      '  2. No, cancel',
      '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
      'esc to cancel                          Gemini 4 Neon · high',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen,
      kind: 'permission',
      engine: 'agy',
    })
    expect(parsed.mode).toBe('numbered')
    expect(parsed.options).toEqual([
      { label: 'Yes, run command', keys: ['1', 'enter'], primary: true },
      { label: 'No, cancel', keys: ['2', 'enter'] },
    ])

    const folded = [
      'Command',
      '  ⋯ (14 lines hidden)',
      'Run this command?',
      '> 1. Yes, run command',
      '  2. No, cancel',
    ].join('\n')
    expect(
      parseApprovalScreen({ screen: folded, kind: 'permission', engine: 'agy' })
        .mode,
    ).toBe('inline-terminal')
  })

  test('returns text-input for agy plan review expecting feedback', () => {
    const screen = [
      'Plan review',
      '────────────────────────',
      'Review implementation_plan.md before execution.',
      'Approve or provide feedback to revise the plan.',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen,
      kind: 'question',
      engine: 'agy',
      msg: 'Waiting for plan review',
    })
    expect(parsed.mode).toBe('text-input')
    expect(parsed.kind).toBe('question')
    expect(parsed.title).toBe('Waiting for plan review')
    expect(parsed.options).toBeUndefined()
  })

  test('detects (y/n), [Y/n], and [y/N] confirm prompts', () => {
    const yesDefault = parseApprovalScreen({
      screen: 'Overwrite config.json? [Y/n]',
      kind: 'permission',
      engine: 'codex',
    })
    expect(yesDefault.mode).toBe('confirm')
    expect(yesDefault.title).toBe('Overwrite config.json?')
    expect(yesDefault.options).toEqual([
      { label: 'Yes', keys: ['y', 'enter'], primary: true },
      { label: 'No', keys: ['n', 'enter'] },
    ])

    const noDefault = parseApprovalScreen({
      screen: 'Delete branch? (y/N):',
      kind: 'permission',
      engine: 'pi',
    })
    expect(noDefault.mode).toBe('confirm')
    expect(noDefault.options).toEqual([
      { label: 'Yes', keys: ['y', 'enter'] },
      { label: 'No', keys: ['n', 'enter'], primary: true },
    ])
  })

  test('falls back to inline-terminal for ambiguous, unnumbered, non-sequential, multi-select, or auth screens', () => {
    // Color-only / unnumbered highlight menu.
    expect(
      parseApprovalScreen({
        screen: 'Allow network access?\n  Allow\n  Deny',
        kind: 'permission',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')

    // Non-sequential numbering or not starting at 1.
    expect(
      parseApprovalScreen({
        screen: 'Pick one?\n1. Alpha\n3. Gamma',
        kind: 'question',
        engine: 'pi',
      }).mode,
    ).toBe('inline-terminal')
    expect(
      parseApprovalScreen({
        screen: 'Pick one?\n2. Beta\n3. Gamma',
        kind: 'question',
        engine: 'pi',
      }).mode,
    ).toBe('inline-terminal')

    // Plain markdown list with colon header and no cursor/hint.
    expect(
      parseApprovalScreen({
        screen: 'Summary:\n1. Updated parser\n2. Added tests',
        kind: 'permission',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')

    // Multi-select checkboxes.
    expect(
      parseApprovalScreen({
        screen:
          'Select packages?\n1. [x] core\n2. [ ] cli\n↑/↓ Navigate · space Toggle',
        kind: 'question',
        engine: 'agy',
      }).mode,
    ).toBe('inline-terminal')

    // Multiple cursor markers (ambiguous).
    expect(
      parseApprovalScreen({
        screen: 'Choose one?\n> 1. One\n> 2. Two',
        kind: 'question',
        engine: 'codex',
      }).mode,
    ).toBe('inline-terminal')

    // Auth flow without numbered menu.
    expect(
      parseApprovalScreen({
        screen: 'Visit https://example.com/device and enter code ABCD-1234',
        kind: 'auth',
        engine: 'codex',
      }),
    ).toMatchObject({
      kind: 'auth',
      mode: 'inline-terminal',
      title: 'Authentication required',
    })
  })

  test('detects Antigravity ┃ subagent approval bar above live input box and ignores quoted or folded panels', () => {
    const subagentScreen = [
      '● Spawned 1 subagent (ctrl+o to expand)',
      '',
      ' ┃ self needs approval for Bash',
      ' ┃ ──────────────────────────────────────────────────────────────────────────',
      ' ┃',
      ' ┃ ● Bash(touch s5.txt)',
      ' ┃',
      ' ┃ ctrl+k approve · alt+j manage',
      '────────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────────',
      '  ● Agent(self: S5 Shell Runner)  Blocked · Bash · 6s',
      '────────────────────────────────────────────────────────────────────────────────',
      '? for shortcuts                             Gemini 4 Neon · high · 1 subagent(s)',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen: subagentScreen,
      kind: 'permission',
      engine: 'agy',
    })
    expect(parsed).toEqual({
      kind: 'permission',
      mode: 'confirm',
      title: 'self needs approval for Bash',
      screen: subagentScreen,
      options: [
        { label: 'Approve', keys: ['ctrl+k'], primary: true },
        { label: 'Deny', keys: ['alt+j', '2', 'esc'] },
      ],
    })

    // Also works when the subagent status row is absent under the live input box.
    const bare = subagentScreen.replace(
      '  ● Agent(self: S5 Shell Runner)  Blocked · Bash · 6s\n',
      '',
    )
    expect(
      parseApprovalScreen({ screen: bare, kind: 'permission', engine: 'agy' }),
    ).toMatchObject({
      mode: 'confirm',
      title: 'self needs approval for Bash',
    })

    // Quoted bar in prose (not directly above the input box horizontal rule) must not trigger.
    const quoted = [
      '┃ ctrl+k approve · alt+j manage',
      'that is what it said.',
      '────────────────────',
      '> ',
      '────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(
      parseApprovalScreen({ screen: quoted, kind: 'permission', engine: 'agy' })
        .mode,
    ).toBe('inline-terminal')

    // Folded lines inside a ┃ bar must still fail closed to inline-terminal.
    const foldedSubagent = [
      ' ┃ self needs approval for Bash',
      ' ┃ ⋯ (12 lines hidden)',
      ' ┃ ctrl+k approve · alt+j manage',
      '────────────────────────────────────────',
      '>',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: foldedSubagent,
        kind: 'permission',
        engine: 'agy',
      }).mode,
    ).toBe('inline-terminal')

    // Non-agy engines ignore ┃ panel syntax.
    expect(
      parseApprovalScreen({
        screen: subagentScreen,
        kind: 'permission',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')
  })
})
