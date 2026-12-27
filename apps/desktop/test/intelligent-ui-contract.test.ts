import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  parseTranscript,
  toIndexedLines,
} from '../src/main/herdr/parsers/index.ts'
import { normalizeSessionTitle } from '../src/main/herdr/parsers/normalize.ts'
import {
  toDesktopMessage,
  visibleUserMessageText,
} from '../src/main/herdr/vela-message-helpers.ts'
import { summarizeVelaCandidateTitle } from '../src/main/herdr/vela-remote.ts'
import { MessageView } from '../src/renderer/components/message.tsx'
import { buildHomeHerdrLaunch } from '../src/renderer/home/home-helpers.ts'
import {
  formatUiTurnPrompt,
  hasUiTurnContract,
  resolveUiSlashSubmission,
  UI_COMMAND_EMPTY_HINT,
} from '../src/renderer/intelligent-ui/ui-command.ts'
import { normalizeUserTurnDisplay } from '../src/shared/display-projection/plain-preview.ts'
import { projectCanonicalTurns } from '../src/shared/herdr-projectors/turn-merge.ts'
import { stripUiTurnContract } from '../src/shared/intelligent-ui/ui-turn-contract.ts'

describe('#1206 & H1: single host projection point hides per-turn /ui contract cleanly', () => {
  test('stripUiTurnContract removes complete and truncated contracts while preserving quotes, attachments, and normal prose', () => {
    const request = 'capacity estimator with tabs and a slider'
    const expanded = formatUiTurnPrompt(request)

    expect(hasUiTurnContract(expanded)).toBe(true)
    expect(hasUiTurnContract(request)).toBe(false)
    expect(stripUiTurnContract(expanded)).toBe(request)
    expect(stripUiTurnContract(`> quoted\n\n${expanded}`)).toBe(
      `> quoted\n\n${request}`,
    )
    expect(
      stripUiTurnContract(`${expanded}\n/tmp/herdr/files/t1/shot.png`),
    ).toBe(`${request}\n/tmp/herdr/files/t1/shot.png`)
    expect(
      stripUiTurnContract(expanded.replace(/\s+/g, ' ').slice(0, 180)),
    ).toBe(request)
    expect(
      stripUiTurnContract(
        `${'x'.repeat(150)} [For this turn only: use the \`int`,
      ),
    ).toBe('x'.repeat(150))
    expect(
      stripUiTurnContract(
        `${request}\n\n[For this turn only: use the \`intel…`,
      ),
    ).toBe(request)
    expect(
      stripUiTurnContract(`${request} [For this turn only: use the \`intel...`),
    ).toBe(request)
    expect(
      stripUiTurnContract('hello [For this turn only: keep answers short]'),
    ).toBe('hello [For this turn only: keep answers short]')
  })

  test('host projection (normalizeUserTurnDisplay + projectCanonicalTurns) strips /ui contract cleanly without renderer stripping', () => {
    const request = 'capacity estimator with tabs and a slider'
    const slash = resolveUiSlashSubmission(`/ui ${request}`)
    expect(slash).toEqual({
      kind: 'expand',
      request,
      expandedText: formatUiTurnPrompt(request),
    })
    const expanded = formatUiTurnPrompt(request)

    expect(resolveUiSlashSubmission('/ui')).toEqual({
      kind: 'empty',
      hint: UI_COMMAND_EMPTY_HINT,
    })

    // Single host projection boundary produces clean displayText and plainSummary.
    expect(normalizeUserTurnDisplay(expanded).displayText).toBe(request)
    expect(normalizeSessionTitle(expanded)).toBe(request)
    expect(summarizeVelaCandidateTitle(expanded)).toBe(request)
    expect(visibleUserMessageText(expanded)).toBe(request)
    expect(
      toDesktopMessage({
        id: 'm-ui-1',
        sessionId: 'sess-1',
        runId: 'run-1',
        kind: 'message',
        role: 'user',
        text: expanded,
        content: [{ type: 'text', text: expanded }],
        createdAt: '2026-12-24T12:00:00.000Z',
      })?.text,
    ).toBe(request)

    const canonical = projectCanonicalTurns([
      {
        id: 'm-ui-raw',
        sessionId: 'sess-1',
        role: 'user',
        text: expanded,
        createdAt: '2026-12-24T12:00:00.000Z',
      },
    ])
    expect(canonical[0]?.displayText).toBe(request)

    const html = renderToStaticMarkup(
      createElement(MessageView, {
        message: {
          ...canonical[0]!.message,
          text: canonical[0]!.displayText!,
        },
        hideActions: true,
      }),
    )
    expect(html).toContain(request)
    expect(html).not.toContain('For this turn only')
  })

  test('Herdr transcripts and Home-launched Herdr agents hide contract in display while sending full wire contract', () => {
    const request = 'latency estimator with sliders'
    const expanded = formatUiTurnPrompt(request)

    const claudeLine = JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      timestamp: '2026-12-24T12:00:00.000Z',
      message: {
        role: 'user',
        content: `${expanded}\n/tmp/herdr/files/t1/shot.png`,
      },
    })
    const parsedClaude = parseTranscript(
      'claude',
      toIndexedLines(claudeLine),
      'sess-claude-1',
    )
    expect(parsedClaude.messages).toHaveLength(1)
    expect(parsedClaude.messages[0]!.text).toBe(
      `${request}\n/tmp/herdr/files/t1/shot.png`,
    )

    const launch = buildHomeHerdrLaunch({
      agent: 'claude',
      text: expanded,
      cwd: '/tmp/work',
    })
    expect(launch.firstMessage).toBe(request)
    expect(launch.firstMessage).not.toContain('For this turn only')
    expect(JSON.stringify(launch.input)).toContain('For this turn only')
  })
})
