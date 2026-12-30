import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  buildHerdrTranscriptActionsMap,
  collectHerdrRetryTargets,
} from '../../src/renderer/herdr/herdr-message-actions.tsx'
import { I18nProvider } from '../../src/renderer/i18n.tsx'
import {
  formatProjectForwardedLabel,
  ProjectForwardedTurn,
} from '../../src/renderer/projects/project-forwarded-turn.tsx'
import type { DisplayMessage } from '../../src/shared/bridge.ts'
import type { HerdrTerminal } from '../../src/shared/herdr.ts'
import { createTranslator } from '../../src/shared/i18n/index.ts'
import {
  isProjectInterAgentMessage,
  PROJECT_ROLE_LABEL_KEY,
} from '../../src/shared/projects.ts'
import {
  classifyLeadingThreadForwardedMessage,
  isProjectThreadTerminal,
  parseProjectForwardedMessage,
} from '../../src/shared/projects-forwarded.ts'

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  const now = Date.UTC(2026, 11, 28, 10, 0, 0)
  return {
    address: 't1',
    machine: null,
    engine: 'agy',
    name: null,
    title: 'Project Session',
    labels: {},
    argv: ['agy'],
    cwd: '/tmp/project',
    state: 'live',
    created_ms: now,
    finished_ms: null,
    pid: 1234,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'done', app: 'agy' },
    status_ms: now,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-t1',
    ...overrides,
  }
}

function makeMsg(
  id: string,
  role: 'user' | 'assistant' | 'system',
  text: string,
): DisplayMessage {
  return {
    id,
    sessionId: 't1',
    role,
    text,
    createdAt: '2026-12-28T10:12:00.000Z',
  }
}

const SINGLE_THREAD_UPDATE = [
  '[Project Thread Update]',
  '',
  '- [[thread:thr_33b4f780c45b]] (诊断最新通话 handoff 失败日志 (v2)) — waiting for human input · agy',
  '  Approval required: Do you trust the contents of this project?',
  '  Output (head 1/3 + tail 2/3):',
  '  Sign in required',
  '',
  'Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).',
].join('\n')

const COALESCED_THREAD_UPDATE = [
  '[Project Thread Update · 2 updates coalesced]',
  '',
  '- [[thread:thr_1]] (Fix auth) — completed · claude',
  '- [[thread:thr_2]] (Check logs) — failed · codex · exit 1',
  '',
  'Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).',
].join('\n')

const ROUTINE_WAKE_UPDATE = [
  '[Project Thread Update]',
  '',
  '- Routine `Nightly CI` — completed · claude',
  '',
  'Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).',
].join('\n')

const CROSS_PROJECT_ASK = [
  '[Cross-Project Message · ask · from Duplex Gateway (duplex-gateway)]',
  'correlationId: corr_abc123 | hop: 1/3 | fromThread: thr_9',
  '',
  'Please confirm the latest handoff protocol version.',
  '',
  'Reply using: `vela project message reply --correlation-id corr_abc123 "<your reply>"`',
].join('\n')

const MAIN_HANDOFF = [
  '# Project Main Coordinator Handoff — Vela Core (`vela-core`)',
  '',
  'Previous Main session `main_prev_1` (claude, terminal `t0`) has been archived as read-only.',
  '',
  '## Next Steps',
  '- Run `vela project info` first to load project goal.',
].join('\n')

const LEGACY_MAIN_HANDOFF = [
  '# Project Main Coordinator Handoff — Vela Core (`vela-core`)',
  '',
  '## Project Goal',
  'Ship Projects v2 cleanly.',
  '',
  '## Active work',
  '- [[thread:thr_1]] **Fix auth** (claude)',
].join('\n')

const EMDASH_TITLE_THREAD_UPDATE = [
  '[Project Thread Update]',
  '',
  '- [[thread:thr_em]] (Refactor auth — phase 2) — completed · claude',
  '',
  'Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).',
].join('\n')

const HC_QUOTED_THREAD_UPDATE = [
  '[Project Thread Update]',
  '',
  '- [[thread:thr_hc]] (Check subagent output) — completed · claude',
  '  Output (head 1/3 + tail 2/3):',
  '  <hc from="sub1">All checks passed</hc>',
  '',
  'Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).',
].join('\n')

const ROUTINE_TRIGGER = [
  '[Routine: Nightly Audit (cron)]',
  'Run dependency checks and summarize regressions.',
  'If nothing requires action or reporting, reply with exactly: (no output)',
].join('\n')

describe('parseProjectForwardedMessage', () => {
  test('parses single thread wake updates including nested parentheses in title', () => {
    const parsed = parseProjectForwardedMessage(SINGLE_THREAD_UPDATE)
    expect(parsed).toEqual({
      kind: 'thread_update',
      count: 1,
      threadId: 'thr_33b4f780c45b',
      threadTitle: '诊断最新通话 handoff 失败日志 (v2)',
      state: 'waiting_human',
      body: SINGLE_THREAD_UPDATE,
    })
  })

  test('parses coalesced thread updates and routine wake updates', () => {
    const coalesced = parseProjectForwardedMessage(COALESCED_THREAD_UPDATE)
    expect(coalesced?.kind).toBe('thread_update')
    if (coalesced?.kind === 'thread_update') {
      expect(coalesced.count).toBe(2)
      expect(coalesced.threadTitle).toBeUndefined()
    }

    const routineWake = parseProjectForwardedMessage(ROUTINE_WAKE_UPDATE)
    expect(routineWake).toEqual({
      kind: 'thread_update',
      count: 1,
      routineName: 'Nightly CI',
      state: 'completed',
      body: ROUTINE_WAKE_UPDATE,
    })
  })

  test('parses cross-project P2P messages, Main handoffs, and Routine triggers', () => {
    expect(parseProjectForwardedMessage(CROSS_PROJECT_ASK)).toEqual({
      kind: 'cross_project',
      mode: 'ask',
      fromName: 'Duplex Gateway',
      fromSlug: 'duplex-gateway',
      body: CROSS_PROJECT_ASK,
    })

    expect(parseProjectForwardedMessage(MAIN_HANDOFF)).toEqual({
      kind: 'main_handoff',
      projectName: 'Vela Core',
      projectSlug: 'vela-core',
      body: MAIN_HANDOFF,
    })

    expect(parseProjectForwardedMessage(LEGACY_MAIN_HANDOFF)).toEqual({
      kind: 'main_handoff',
      projectName: 'Vela Core',
      projectSlug: 'vela-core',
      body: LEGACY_MAIN_HANDOFF,
    })

    expect(parseProjectForwardedMessage(EMDASH_TITLE_THREAD_UPDATE)).toEqual({
      kind: 'thread_update',
      count: 1,
      threadId: 'thr_em',
      threadTitle: 'Refactor auth — phase 2',
      state: 'completed',
      body: EMDASH_TITLE_THREAD_UPDATE,
    })

    expect(parseProjectForwardedMessage(ROUTINE_TRIGGER)).toEqual({
      kind: 'routine_trigger',
      routineName: 'Nightly Audit',
      triggerKind: 'cron',
      body: ROUTINE_TRIGGER,
    })
  })

  test('does not false-positive on ordinary human prompts mentioning runtime tags', () => {
    expect(
      parseProjectForwardedMessage(
        'Can you collapse [Project Thread Update] messages by default?',
      ),
    ).toBeNull()
    expect(parseProjectForwardedMessage('[Project Thread Update]')).toBeNull()
    expect(
      parseProjectForwardedMessage(
        '[Cross-Project Message · notify · from Foo (foo)]\njust talking',
      ),
    ).toBeNull()
    expect(
      parseProjectForwardedMessage(
        '# Project Main Coordinator Handoff — Foo (`foo`)\nno next steps here',
      ),
    ).toBeNull()
    expect(
      parseProjectForwardedMessage('[Routine: Check (manual)]\nhello'),
    ).toBeNull()
  })

  test('stays strictly linear O(N) on 50 KB adversarial whitespace headers (zero ReDoS)', () => {
    const spaces = ' '.repeat(50_000)
    const inputs = [
      `[Routine: ${spaces}]`,
      `[Cross-Project Message · ask · from ${spaces}!`,
      `# Project Main Coordinator Handoff — ${spaces}!`,
      `[Project Thread Update · ${spaces}!]`,
    ]
    const started = performance.now()
    for (const input of inputs) {
      expect(parseProjectForwardedMessage(input)).toBeNull()
    }
    expect(performance.now() - started).toBeLessThan(50)
  })

  test('classifies leading thread prompts while preserving routine trigger metadata', () => {
    expect(
      classifyLeadingThreadForwardedMessage(
        'Inspect handoff logs on main and report root cause.',
      ),
    ).toEqual({
      kind: 'forwarded_prompt',
      body: 'Inspect handoff logs on main and report root cause.',
    })

    expect(classifyLeadingThreadForwardedMessage(ROUTINE_TRIGGER)?.kind).toBe(
      'routine_trigger',
    )
    expect(classifyLeadingThreadForwardedMessage('   ')).toBeNull()
  })

  test('detects project worker thread terminals via vela.role=thread', () => {
    expect(
      isProjectThreadTerminal(
        makeTerminal({ labels: { [PROJECT_ROLE_LABEL_KEY]: 'thread' } }),
      ),
    ).toBe(true)
    expect(
      isProjectThreadTerminal(
        makeTerminal({ labels: { [PROJECT_ROLE_LABEL_KEY]: 'main' } }),
      ),
    ).toBe(false)
    expect(isProjectThreadTerminal(makeTerminal())).toBe(false)
  })
})

describe('ProjectForwardedTurn formatting & default-collapsed rendering', () => {
  test('formats concise bilingual labels for all 5 forwarded categories', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    const single = parseProjectForwardedMessage(SINGLE_THREAD_UPDATE)!
    expect(formatProjectForwardedLabel(single, tEn)).toBe(
      'Thread update · 诊断最新通话 handoff 失败日志 (v2) (waiting for input)',
    )
    expect(formatProjectForwardedLabel(single, tZh)).toBe(
      '线程进展转发 · 诊断最新通话 handoff 失败日志 (v2)（等待确认）',
    )

    const coalesced = parseProjectForwardedMessage(COALESCED_THREAD_UPDATE)!
    expect(formatProjectForwardedLabel(coalesced, tEn)).toBe(
      '2 thread updates forwarded',
    )
    expect(formatProjectForwardedLabel(coalesced, tZh)).toBe('2 条线程进展转发')

    const p2p = parseProjectForwardedMessage(CROSS_PROJECT_ASK)!
    expect(formatProjectForwardedLabel(p2p, tEn)).toBe(
      'Message forwarded from Duplex Gateway',
    )
    expect(formatProjectForwardedLabel(p2p, tZh)).toBe(
      '来自 Duplex Gateway 的跨项目转发消息',
    )

    const handoff = parseProjectForwardedMessage(MAIN_HANDOFF)!
    expect(formatProjectForwardedLabel(handoff, tEn)).toBe(
      'Main handoff context · Vela Core',
    )
    expect(formatProjectForwardedLabel(handoff, tZh)).toBe(
      '项目主对话交接上下文 · Vela Core',
    )

    const routine = parseProjectForwardedMessage(ROUTINE_TRIGGER)!
    expect(formatProjectForwardedLabel(routine, tEn)).toBe(
      'Routine triggered · Nightly Audit',
    )
    expect(formatProjectForwardedLabel(routine, tZh)).toBe(
      '定时任务触发 · Nightly Audit',
    )
  })

  test('renders default-collapsed disclosure with hidden find-revealable body and no data-role=user', () => {
    const item = parseProjectForwardedMessage(SINGLE_THREAD_UPDATE)!
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ProjectForwardedTurn, { item, messageId: 'u-update-1' }),
      ),
    )
    expect(html).toContain('data-reading-id="u-update-1"')
    expect(html).toContain('data-project-forwarded="thread_update"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('data-role="user"')
    expect(html).toContain('data-find-revealable="true"')
    expect(html).toContain('data-open="false"')
    expect(html).toContain('hidden=""')
    expect(html).toContain('Sign in required')
  })
})

describe('Herdr message actions exclude folded forwarded turns', () => {
  test('omits user actions and clears retry target after runtime-injected project updates', () => {
    const messages: DisplayMessage[] = [
      makeMsg('u1', 'user', 'Open a thread to inspect handoff failure'),
      makeMsg('a1', 'assistant', 'Started the diagnostic thread.'),
      makeMsg('u2', 'user', SINGLE_THREAD_UPDATE),
      makeMsg('a2', 'assistant', 'The thread is waiting for trust approval.'),
      makeMsg('u3', 'user', 'Approved, continue checking.'),
      makeMsg('a3', 'assistant', 'Found the root cause.'),
    ]
    const targets = collectHerdrRetryTargets(messages)
    expect(targets.get('u1')?.messageId).toBe('u1')
    expect(targets.get('a1')?.messageId).toBe('u1')
    expect(targets.has('u2')).toBe(false)
    // Assistant reply to a system wake must NOT inherit the earlier human prompt as its retry target.
    expect(targets.has('a2')).toBe(false)
    expect(targets.get('u3')?.messageId).toBe('u3')
    expect(targets.get('a3')?.messageId).toBe('u3')

    const mainTerm = makeTerminal({
      labels: { [PROJECT_ROLE_LABEL_KEY]: 'main' },
    })
    const actions = buildHerdrTranscriptActionsMap({
      messages,
      assistantLabel: 'Antigravity',
      bindingEngine: 'agy',
      terminal: mainTerm,
      callbacks: {
        onReply: () => {},
        onRetry: () => {},
        onEdit: () => {},
        onRewind: () => {},
      },
      t: createTranslator('en'),
    })
    expect(actions.has('u1')).toBe(true)
    expect(actions.has('u2')).toBe(false)
    expect(actions.get('a2')?.onRetry).toBeUndefined()
    expect(actions.has('u3')).toBe(true)
    expect(actions.get('a3')?.onRetry).toBeDefined()

    // Forwarded updates quoting <hc> markup in Output still take precedence and clear lastTurn.
    const hcQuotedTargets = collectHerdrRetryTargets([
      makeMsg('h1', 'user', 'Kick off check'),
      makeMsg('ha1', 'assistant', 'Started.'),
      makeMsg('h2', 'user', HC_QUOTED_THREAD_UPDATE),
      makeMsg('ha2', 'assistant', 'Saw subagent completion.'),
    ])
    expect(hcQuotedTargets.has('h2')).toBe(false)
    expect(hcQuotedTargets.has('ha2')).toBe(false)
  })

  test('excludes leading forwarded prompt on vela.role=thread when hasEarlier is false', () => {
    const messages: DisplayMessage[] = [
      makeMsg('u0', 'user', 'Forwarded task brief from coordinator'),
      makeMsg('a0', 'assistant', 'Working on it.'),
      makeMsg('u1', 'user', 'Please focus on timeline.py too'),
      makeMsg('a1', 'assistant', 'Checked timeline.py.'),
    ]
    const threadTerm = makeTerminal({
      labels: { [PROJECT_ROLE_LABEL_KEY]: 'thread' },
    })

    const actions = buildHerdrTranscriptActionsMap({
      messages,
      assistantLabel: 'Antigravity',
      bindingEngine: 'agy',
      terminal: threadTerm,
      hasEarlier: false,
      callbacks: {
        onReply: () => {},
        onRetry: () => {},
        onEdit: () => {},
      },
      t: createTranslator('en'),
    })
    expect(actions.has('u0')).toBe(false)
    expect(actions.get('a0')?.onRetry).toBeUndefined()
    expect(actions.has('u1')).toBe(true)
    expect(actions.get('a1')?.onRetry).toBeDefined()

    // When paginated (hasEarlier: true), index 0 is NOT the thread's initial prompt.
    const pagedActions = buildHerdrTranscriptActionsMap({
      messages,
      assistantLabel: 'Antigravity',
      bindingEngine: 'agy',
      terminal: threadTerm,
      hasEarlier: true,
      callbacks: { onRetry: () => {}, onEdit: () => {} },
      t: createTranslator('en'),
    })
    expect(pagedActions.has('u0')).toBe(true)
  })

  test('classifies Projects v3 Wake Context inter-agent envelopes and isProjectInterAgentMessage cleanly', () => {
    const relayEnvelope = [
      '[Wake Context — applies to this wake turn only]',
      'current_time: 2026-12-30T01:28:00.000Z',
      'wake_reason: relay',
      'user_presence: active_conversation',
      '',
      '--- Event (type=relay, time=2026-12-30T01:28:00.000Z, message_id=msg_1, thread_id=thr_1) ---',
      'Read library/gateway-redesign/README.md first.',
    ].join('\n')
    const threadMsgEnvelope = [
      '[Wake Context — applies to this wake turn only]',
      'current_time: 2026-12-30T01:29:00.000Z',
      'wake_reason: thread_message',
      'user_presence: present',
      '',
      '--- Event (type=thread_message, time=2026-12-30T01:29:00.000Z, thread_id=thr_1, thread_title="Gateway v7") ---',
      'Finished reading docs.',
    ].join('\n')
    const userEnvelope = [
      '[Wake Context — applies to this wake turn only]',
      'current_time: 2026-12-30T01:28:00.000Z',
      'wake_reason: user_message',
      '',
      '--- Event (type=user_message, time=2026-12-30T01:28:00.000Z) ---',
      'Open a thread to discuss v7.',
    ].join('\n')
    const nudgeEnvelope = [
      '[Wake Context — applies to this wake turn only]',
      'wake_reason: turn_unclosed_nudge',
      '',
      'Your previous wake turn ended without calling post_message.',
    ].join('\n')
    const p2pEnvelope = [
      '[Wake Context — applies to this wake turn only]',
      'wake_reason: p2p_message',
      '',
      '[Cross-Project Message · notify · from Backend (backend)]',
      'correlationId: corr_1',
      'API v2 deployed.',
    ].join('\n')

    const parsedRelay = parseProjectForwardedMessage(relayEnvelope)
    expect(parsedRelay).toMatchObject({
      kind: 'coordinator_relay',
      threadId: 'thr_1',
    })
    const parsedThread = parseProjectForwardedMessage(threadMsgEnvelope)
    expect(parsedThread).toMatchObject({
      kind: 'thread_update',
      count: 1,
      threadId: 'thr_1',
      threadTitle: 'Gateway v7',
    })
    expect(parseProjectForwardedMessage(userEnvelope)).toBeNull()
    expect(parseProjectForwardedMessage(nudgeEnvelope)).toMatchObject({
      kind: 'project_wake',
      wakeReason: 'turn_unclosed_nudge',
    })
    expect(parseProjectForwardedMessage(p2pEnvelope)).toMatchObject({
      kind: 'cross_project',
      mode: 'notify',
      fromName: 'Backend',
      fromSlug: 'backend',
    })

    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')
    expect(formatProjectForwardedLabel(parsedRelay!, tEn)).toBe(
      'Message from Coordinator',
    )
    expect(formatProjectForwardedLabel(parsedRelay!, tZh)).toBe(
      '来自 Coordinator 的转发消息',
    )

    expect(isProjectInterAgentMessage('thr_1', { kind: 'coordinator' })).toBe(
      true,
    )
    expect(
      isProjectInterAgentMessage('channel', {
        kind: 'thread',
        threadId: 'thr_1',
      }),
    ).toBe(true)
    expect(isProjectInterAgentMessage('channel', { kind: 'coordinator' })).toBe(
      false,
    )
    expect(
      isProjectInterAgentMessage('thr_1', {
        kind: 'thread',
        threadId: 'thr_1',
      }),
    ).toBe(false)
    expect(isProjectInterAgentMessage('thr_1', { kind: 'human' })).toBe(false)
  })
})
