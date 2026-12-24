import { afterEach, describe, expect, test } from 'bun:test'
import {
  cleanupTestVelas,
  createTestVela,
  fauxText,
} from '@glows777/vela/testing'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  parseTranscript,
  toIndexedLines,
} from '../src/main/herdr/parsers/index.ts'
import { normalizeSessionTitle } from '../src/main/herdr/parsers/normalize.ts'
import { submitDesktopMessage } from '../src/main/runtime-bridge.ts'
import {
  DesktopClientIdTracker,
  fetchDesktopMessages,
  toDesktopMessage,
  visibleUserMessageText,
} from '../src/main/runtime-history.ts'
import { firstTitles } from '../src/main/runtime-listing.ts'
import { MessageView } from '../src/renderer/components/message.tsx'
import { executeDesktopSlashCommand } from '../src/renderer/components/use-slash-executor.ts'
import { buildHomeHerdrLaunch } from '../src/renderer/home/home-helpers.ts'
import {
  formatUiTurnPrompt,
  hasUiTurnContract,
  stripUiTurnContract,
  UI_COMMAND_EMPTY_HINT,
} from '../src/renderer/intelligent-ui/ui-command.ts'
import {
  initialSnapshot,
  submitLocalFlow,
} from '../src/renderer/store-state.ts'
import { firstMessageTitle } from '../src/shared/local-submit.ts'

afterEach(async () => {
  await cleanupTestVelas()
})

describe('#1206: /ui <request> hides per-turn contract from user bubbles & thread titles', () => {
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
      stripUiTurnContract('hello [For this turn only: keep answers short]'),
    ).toBe('hello [For this turn only: keep answers short]')
  })

  test('Projects & standalone runtime flow hides contract in user bubble and thread title while sending full contract to the model', async () => {
    const request = 'capacity estimator with tabs and a slider'
    const slash = await executeDesktopSlashCommand({
      rawText: `/ui ${request}`,
    })
    expect(slash.handled).toBe(false)
    expect(slash.rewrittenText).toBe(formatUiTurnPrompt(request))
    const expanded = slash.rewrittenText!

    // Bare /ui still surfaces its inline hint and never rewrites/sends.
    expect(await executeDesktopSlashCommand({ rawText: '/ui' })).toEqual({
      handled: true,
      notice: UI_COMMAND_EMPTY_HINT,
    })

    // Title helpers strip the contract before truncation.
    expect(firstMessageTitle(expanded)).toBe(request)
    expect(normalizeSessionTitle(expanded)).toBe(request)

    // Optimistic local bubble hides the contract while wire payload keeps it.
    const merged: Array<{ role: string; text: string }> = []
    const submittedWire: string[] = []
    let snap = initialSnapshot
    const outcome = await submitLocalFlow({
      projectId: 'proj-1',
      sessionId: 'sess-ui-1',
      text: expanded,
      getSnapshot: () => snap,
      publish: (change) => {
        snap = { ...snap, ...change }
      },
      mergeMessages: (_sid, incoming) => {
        for (const msg of incoming) {
          merged.push({ role: msg.role, text: msg.text })
        }
      },
      onUnknown: () => {},
      submit: async (_channel, message) => {
        submittedWire.push('text' in message ? message.text : '')
        return { outcome: 'posted', sessionId: 'sess-ui-1', messageId: 'm-1' }
      },
      report: () => {},
      formatError: String,
    })
    expect(outcome).toBe('accepted')
    expect(merged).toEqual([{ role: 'user', text: request }])
    expect(submittedWire).toEqual([expanded])

    // Real Vela runtime + submitDesktopMessage (both Project thread & standalone session).
    const vela = await createTestVela({
      responses: [fauxText('Project reply.'), fauxText('Standalone reply.')],
    })
    const project = await vela.runtime.projects.create({
      name: 'Estimator Project',
      cwd: vela.dir,
      hubSessionId: false,
    })
    const thread = await vela.runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
    })
    const tracker = new DesktopClientIdTracker()

    await submitDesktopMessage(vela.runtime, false, tracker, {
      method: 'submit',
      channel: 'local',
      message: {
        projectId: project.id,
        sessionId: thread.id,
        text: expanded,
        clientMessageId: 'cid-proj-1',
      },
    })
    await vela.runtime.waitForIdle(thread.id)

    // Model received the full per-turn contract while thread title & fetched user bubble stay clean.
    expect(vela.model.calls[0]?.lastUserText).toBe(expanded)
    expect((await vela.runtime.sessions.get(thread.id))?.name).toBe(request)
    const projectHistory = await fetchDesktopMessages(
      vela.runtime,
      { sessionId: thread.id, limit: 20 },
      tracker,
    )
    const projectUser = projectHistory.messages.find((m) => m.role === 'user')
    expect(projectUser?.text).toBe(request)
    expect(projectUser?.text).not.toContain('For this turn only')

    // Standalone session via submitDesktopMessage also avoids autoTitle contract pollution.
    const standaloneRes = await submitDesktopMessage(
      vela.runtime,
      false,
      tracker,
      {
        method: 'submit',
        channel: 'local',
        message: {
          projectId: null,
          cwd: vela.dir,
          text: expanded,
          clientMessageId: 'cid-solo-1',
        },
      },
    )
    await vela.runtime.waitForIdle(standaloneRes.sessionId!)
    const standaloneRec = await vela.runtime.sessions.get(
      standaloneRes.sessionId!,
    )
    expect(standaloneRec?.name).toBe(request)
    expect(vela.model.calls[1]?.lastUserText).toBe(expanded)
    const fallbackTitles = await firstTitles(vela.runtime, [
      { ...standaloneRec!, name: null },
    ])
    expect(fallbackTitles.get(standaloneRec!.id)).toBe(request)

    // MessageView defense-in-depth, visibleUserMessageText, and mid-turn steer matching.
    expect(visibleUserMessageText(expanded)).toBe(request)
    expect(
      toDesktopMessage({
        id: 'm-ui-1',
        sessionId: thread.id,
        runId: 'run-1',
        kind: 'message',
        role: 'user',
        text: expanded,
        content: [{ type: 'text', text: expanded }],
        createdAt: '2026-12-24T12:00:00.000Z',
      })?.text,
    ).toBe(request)

    const html = renderToStaticMarkup(
      createElement(MessageView, {
        message: {
          id: 'm-ui-raw',
          sessionId: thread.id,
          role: 'user',
          text: expanded,
          createdAt: '2026-12-24T12:00:00.000Z',
        },
        hideActions: true,
      }),
    )
    expect(html).toContain(request)
    expect(html).not.toContain('For this turn only')

    tracker.trackSteer(thread.id, expanded, 'cid-steer-1')
    expect(
      tracker.consumeForUserMessage(thread.id, null, request, 'm-steer-1'),
    ).toEqual(['cid-steer-1'])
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
