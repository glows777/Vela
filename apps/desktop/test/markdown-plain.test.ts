import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  composerDraft,
  discardComposerDraft,
  transferComposerDraft,
} from '../src/renderer/components/composer-drafts.ts'
import {
  composeReplyMessages,
  formatReplyQuotePrefix,
  markdownToPlainText,
  replyQuotePreview,
} from '../src/renderer/components/markdown-plain.ts'
import { MessageView } from '../src/renderer/components/message.tsx'
import { MessageActionBar } from '../src/renderer/components/message-actions.tsx'
import {
  buildHerdrMessageActions,
  collectHerdrRetryTargets,
  isHerdrBranchableEngine,
  isHerdrConversationResendEngine,
  isHerdrNativeRewindEngine,
} from '../src/renderer/herdr/herdr-message-actions.tsx'
import { supportsHerdrRewindCommand } from '../src/renderer/herdr/use-herdr-commands.ts'

describe('markdownToPlainText', () => {
  test('strips headings, emphasis, strikethrough, and preserves identifiers & math', () => {
    const md = [
      '# Main Heading',
      '## Sub Heading ##',
      '',
      'Use **bold**, __also bold__, *italic*, _also italic_, ***both***, and ~~old~~.',
      'Keep snake_case_var, foo__bar__baz, Array<string>, and 2 * 3 * 4 intact.',
      'Escaped \\*literal\\* stars stay literal.',
    ].join('\n')
    expect(markdownToPlainText(md)).toBe(
      [
        'Main Heading',
        'Sub Heading',
        '',
        'Use bold, also bold, italic, also italic, both, and old.',
        'Keep snake_case_var, foo__bar__baz, Array<string>, and 2 * 3 * 4 intact.',
        'Escaped *literal* stars stay literal.',
      ].join('\n'),
    )
  })

  test('strips fenced code markers while preserving code content verbatim', () => {
    const md = [
      'Before:',
      '```ts',
      '# not a heading',
      'const x = "**not bold**" // _keep_underscores_',
      '```',
      '~~~bash',
      'echo "hello"',
      '~~~',
      'After.',
    ].join('\n')
    expect(markdownToPlainText(md)).toBe(
      [
        'Before:',
        '# not a heading',
        'const x = "**not bold**" // _keep_underscores_',
        'echo "hello"',
        'After.',
      ].join('\n'),
    )
  })

  test('strips inline code backticks without mangling inner markdown characters', () => {
    expect(
      markdownToPlainText(
        'Run `foo_bar *baz*` and `` `nested` `` with `1.2.6.1`.',
      ),
    ).toBe('Run foo_bar *baz* and `nested` with 1.2.6.1.')
  })

  test('converts links, images, reference links, and autolinks cleanly', () => {
    const md = [
      'Read [**Vela** docs](https://velab.si/docs_(v1) "Docs") and [ref][1].',
      'See ![Chart](https://img.test/a.png) and [![Logo](https://img.test/l.png)](https://velab.si).',
      'Visit <https://velab.si> or <mailto:hi@velab.si>.',
      '',
      '[1]: https://velab.si/ref',
    ].join('\n')
    expect(markdownToPlainText(md)).toBe(
      [
        'Read Vela docs and ref.',
        'See Chart and Logo.',
        'Visit https://velab.si or hi@velab.si.',
      ].join('\n'),
    )
  })

  test('strips blockquotes, horizontal rules, table separators & outer pipes, and normalizes lists & blank lines', () => {
    const md = [
      '> **Note:** quoted line',
      '> > nested quote',
      '',
      '---',
      '',
      '| Round | Result | Latency |',
      '|:---|:---:|---:|',
      '| #1 | **FAIL** | `7.81s` |',
      '| #2 | ok \\| warn | 1.20s |',
      '',
      '',
      '',
      '* First *item*',
      '+ Second item',
      '  - Nested item',
      '1. Numbered item',
    ].join('\r\n')
    expect(markdownToPlainText(md)).toBe(
      [
        'Note: quoted line',
        'nested quote',
        '',
        'Round | Result | Latency',
        '#1 | FAIL | 7.81s',
        '#2 | ok | warn | 1.20s',
        '',
        '- First item',
        '- Second item',
        '  - Nested item',
        '1. Numbered item',
      ].join('\n'),
    )
  })
})

describe('Reply quote serialization', () => {
  test('formats single-line preview and bounded blockquote prefix', () => {
    expect(replyQuotePreview('# Title\n\nUse `cmd` now')).toBe(
      'Title Use cmd now',
    )
    expect(composeReplyMessages(['Hello **world**'], 'My reply')).toBe(
      '> Hello world\n\nMy reply',
    )
    expect(composeReplyMessages(['Line 1\nLine 2'], '')).toBe(
      '> Line 1\n> Line 2',
    )

    const manyLines = Array.from(
      { length: 10 },
      (_, i) => `Line ${i + 1}`,
    ).join('\n')
    const truncatedLines = formatReplyQuotePrefix(manyLines).split('\n')
    expect(truncatedLines).toHaveLength(6)
    expect(truncatedLines.at(-1)).toEndWith('…')

    const longLine = 'a'.repeat(500)
    const truncatedChars = formatReplyQuotePrefix(longLine)
    expect(truncatedChars.startsWith('> ')).toBe(true)
    expect(truncatedChars.length).toBeLessThanOrEqual(403)
    expect(truncatedChars.endsWith('…')).toBe(true)

    // Never split a UTF-16 surrogate pair (emoji) at the 400-code-unit boundary.
    const surrogateEdge = `${'a'.repeat(399)}😀tail`
    const safePrefix = formatReplyQuotePrefix(surrogateEdge)
    expect(safePrefix).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(safePrefix).toBe(`> ${'a'.repeat(399)}…`)

    // Adversarial unmatched link with thousands of spaces stays linear time.
    const started = performance.now()
    expect(markdownToPlainText(`[a](${' '.repeat(5000)}`)).toBe('[a](')
    expect(performance.now() - started).toBeLessThan(100)
  })
})

describe('ComposerDraft replyQuote lifecycle', () => {
  test('serializes quote on send, restores on failure, skips slash commands, and migrates across drafts', async () => {
    const keyA = 'test-reply-a'
    const keyB = 'test-reply-b'
    discardComposerDraft(keyA)
    discardComposerDraft(keyB)
    try {
      const draftA = composerDraft(keyA)
      const quote = {
        messageId: 'm-1',
        authorLabel: 'Vela',
        timestamp: '10:00',
        text: 'Original **answer**',
      }
      draftA.setReplyQuote(quote)
      draftA.write('Follow-up question')

      // Failed delivery restores both raw text and replyQuote without duplicating `> `.
      const delivered: string[] = []
      let acceptNext = false
      draftA.submit(
        draftA.text,
        async (body) => {
          delivered.push(body)
          return acceptNext
        },
        () => true,
      )
      await Promise.resolve()
      await Promise.resolve()
      expect(delivered).toEqual(['> Original answer\n\nFollow-up question'])
      expect(draftA.text).toBe('Follow-up question')
      expect(draftA.replyQuote).toEqual(quote)

      // Slash commands do not consume or prepend the replyQuote.
      draftA.write('/tree')
      const slashSent: string[] = []
      draftA.submit(
        '/tree',
        async (body) => {
          slashSent.push(body)
          return true
        },
        () => true,
      )
      await Promise.resolve()
      await Promise.resolve()
      expect(slashSent).toEqual(['/tree'])
      expect(draftA.replyQuote).toEqual(quote)

      // transferComposerDraft migrates replyQuote to destination draft.
      draftA.write('Moving target')
      transferComposerDraft(keyA, keyB)
      expect(draftA.replyQuote).toBeNull()
      const draftB = composerDraft(keyB)
      expect(draftB.text).toBe('Moving target')
      expect(draftB.replyQuote).toEqual(quote)

      // Successful submit clears replyQuote and delivers blockquote-prefixed text.
      acceptNext = true
      draftB.submit(
        draftB.text,
        async (body) => {
          delivered.push(body)
          return true
        },
        () => true,
      )
      await Promise.resolve()
      await Promise.resolve()
      expect(delivered.at(-1)).toBe('> Original answer\n\nMoving target')
      expect(draftB.replyQuote).toBeNull()
      expect(draftB.text).toBe('')
    } finally {
      discardComposerDraft(keyA)
      discardComposerDraft(keyB)
    }
  })
})

describe('Herdr 5-engine capability matrix & retry target mapping', () => {
  test('gates native GUI rewind, resend, and branching honestly across all 5 engines (local & remote SSH)', () => {
    for (const engine of ['claude', 'codex', 'pi']) {
      expect(isHerdrNativeRewindEngine(engine)).toBe(true)
      expect(isHerdrNativeRewindEngine(engine, false)).toBe(true)
      expect(isHerdrConversationResendEngine(engine)).toBe(true)
      expect(isHerdrBranchableEngine(engine)).toBe(true)
    }
    expect(isHerdrNativeRewindEngine('agy')).toBe(true)
    expect(isHerdrNativeRewindEngine('agy', false)).toBe(true)
    expect(isHerdrConversationResendEngine('agy')).toBe(true)
    expect(isHerdrBranchableEngine('agy')).toBe(false)

    expect(isHerdrNativeRewindEngine('vela')).toBe(true)
    expect(isHerdrNativeRewindEngine('vela', false)).toBe(false)
    expect(isHerdrConversationResendEngine('vela')).toBe(false)
    expect(isHerdrBranchableEngine('vela')).toBe(false)

    expect(isHerdrNativeRewindEngine('unknown')).toBe(false)
    expect(isHerdrNativeRewindEngine('unknown', false)).toBe(false)
    expect(isHerdrConversationResendEngine('unknown')).toBe(false)
    expect(isHerdrBranchableEngine('unknown')).toBe(false)

    // Composer `/rewind` slash menu & interception matrix matches local/remote engine rules.
    const liveLocal = { machine: null, state: 'live' as const }
    const liveRemote = { machine: 'box', state: 'live' as const }
    const finishedRemote = { machine: 'box', state: 'finished' as const }
    for (const engine of ['claude', 'codex', 'pi', 'agy']) {
      expect(supportsHerdrRewindCommand(liveLocal, engine)).toBe(true)
      expect(supportsHerdrRewindCommand(liveRemote, engine)).toBe(true)
    }
    expect(supportsHerdrRewindCommand(liveLocal, 'vela')).toBe(true)
    expect(supportsHerdrRewindCommand(liveRemote, 'vela')).toBe(false)
    expect(supportsHerdrRewindCommand(liveRemote, 'shell')).toBe(false)
    expect(supportsHerdrRewindCommand(finishedRemote, 'claude')).toBe(false)
    expect(supportsHerdrRewindCommand(liveRemote, 'claude', false)).toBe(false)
  })

  test('gates Copy, Reply, Retry, Edit, Rewind, and Branch by engine, locality, terminal state, and role', () => {
    const callbacks = {
      onReply: () => {},
      onRetry: () => {},
      onEdit: () => {},
      onRewind: () => {},
      onBranch: () => {},
    }

    // Live idle local Claude user message gets all 6 actions including native GUI Rewind & Create Branch.
    const claudeUser = buildHerdrMessageActions({
      message: { id: 'u1', role: 'user' },
      cleanText: 'Check logs',
      retryTarget: { messageId: 'u1', prompt: 'Check logs' },
      assistantLabel: 'Claude',
      engine: 'claude',
      isLocal: true,
      terminalState: 'live',
      isWorking: false,
      callbacks,
    })
    expect(Boolean(claudeUser?.copyMarkdown)).toBe(true)
    expect(Boolean(claudeUser?.onReply)).toBe(true)
    expect(Boolean(claudeUser?.onRetry)).toBe(true)
    expect(Boolean(claudeUser?.onEdit)).toBe(true)
    expect(claudeUser?.rewindLabel).toBe('Rewind to here')
    expect(claudeUser?.forkLabel).toBe('Create Branch')

    // Remote Claude session exposes full parity: Copy, Reply, Retry, Edit, Rewind, and Create Branch.
    const remoteClaude = buildHerdrMessageActions({
      message: { id: 'u1', role: 'user' },
      cleanText: 'Check logs',
      retryTarget: { messageId: 'u1', prompt: 'Check logs' },
      assistantLabel: 'Claude',
      engine: 'claude',
      isLocal: false,
      terminalState: 'live',
      isWorking: false,
      callbacks,
    })
    expect(Boolean(remoteClaude?.copyMarkdown)).toBe(true)
    expect(Boolean(remoteClaude?.onReply)).toBe(true)
    expect(Boolean(remoteClaude?.onRetry)).toBe(true)
    expect(Boolean(remoteClaude?.onEdit)).toBe(true)
    expect(remoteClaude?.rewindLabel).toBe('Rewind to here')
    expect(remoteClaude?.forkLabel).toBe('Create Branch')

    // Remote AGY user message gets Copy, Reply, Retry, Edit, Rewind; omits Create Branch.
    const remoteAgyUser = buildHerdrMessageActions({
      message: { id: 'u1', role: 'user' },
      cleanText: 'Check logs',
      retryTarget: { messageId: 'u1', prompt: 'Check logs' },
      assistantLabel: 'Antigravity',
      engine: 'agy',
      isLocal: false,
      terminalState: 'live',
      isWorking: false,
      callbacks,
    })
    expect(Boolean(remoteAgyUser?.copyMarkdown)).toBe(true)
    expect(Boolean(remoteAgyUser?.onReply)).toBe(true)
    expect(Boolean(remoteAgyUser?.onRetry)).toBe(true)
    expect(Boolean(remoteAgyUser?.onEdit)).toBe(true)
    expect(remoteAgyUser?.rewindLabel).toBe('Rewind to here')
    expect(remoteAgyUser?.onFork).toBeUndefined()

    // Remote Vela honestly omits Rewind, Retry, Edit, and Branch while keeping Copy & Reply.
    const remoteVelaUser = buildHerdrMessageActions({
      message: { id: 'u1', role: 'user' },
      cleanText: 'Run tests',
      retryTarget: { messageId: 'u1', prompt: 'Run tests' },
      assistantLabel: 'Vela',
      engine: 'vela',
      isLocal: false,
      terminalState: 'live',
      isWorking: false,
      callbacks,
    })
    expect(Boolean(remoteVelaUser?.copyMarkdown)).toBe(true)
    expect(Boolean(remoteVelaUser?.onReply)).toBe(true)
    expect(remoteVelaUser?.onRetry).toBeUndefined()
    expect(remoteVelaUser?.onEdit).toBeUndefined()
    expect(remoteVelaUser?.onRewind).toBeUndefined()
    expect(remoteVelaUser?.onFork).toBeUndefined()

    // Blocked remote Claude omits destructive actions while keeping Copy & Reply.
    const remoteBlocked = buildHerdrMessageActions({
      message: { id: 'u1', role: 'user' },
      cleanText: 'Check logs',
      retryTarget: { messageId: 'u1', prompt: 'Check logs' },
      assistantLabel: 'Claude',
      engine: 'claude',
      isLocal: false,
      terminalState: 'live',
      isWorking: false,
      isBlocked: true,
      callbacks,
    })
    expect(Boolean(remoteBlocked?.copyMarkdown)).toBe(true)
    expect(Boolean(remoteBlocked?.onReply)).toBe(true)
    expect(remoteBlocked?.onRetry).toBeUndefined()
    expect(remoteBlocked?.onEdit).toBeUndefined()
    expect(remoteBlocked?.onRewind).toBeUndefined()
    expect(remoteBlocked?.onFork).toBeUndefined()

    // Live idle local AGY assistant message gets Copy, Reply, Retry, Rewind; omits Edit (assistant role) and Branch.
    const agyAsst = buildHerdrMessageActions({
      message: { id: 'a1', role: 'assistant' },
      cleanText: 'Logs look clean.',
      retryTarget: { messageId: 'u1', prompt: 'Check logs' },
      assistantLabel: 'Antigravity',
      engine: 'agy',
      isLocal: true,
      terminalState: 'live',
      isWorking: false,
      callbacks,
    })
    expect(Boolean(agyAsst?.copyMarkdown)).toBe(true)
    expect(Boolean(agyAsst?.onReply)).toBe(true)
    expect(Boolean(agyAsst?.onRetry)).toBe(true)
    expect(agyAsst?.onEdit).toBeUndefined()
    expect(agyAsst?.rewindLabel).toBe('Rewind to here')
    expect(agyAsst?.onFork).toBeUndefined()

    // Live idle local Vela user message keeps Copy, Reply, Rewind (code-only); honestly omits Retry, Edit, and Branch.
    const velaUser = buildHerdrMessageActions({
      message: { id: 'u1', role: 'user' },
      cleanText: 'Run tests',
      retryTarget: { messageId: 'u1', prompt: 'Run tests' },
      assistantLabel: 'Vela',
      engine: 'vela',
      isLocal: true,
      terminalState: 'live',
      isWorking: false,
      callbacks,
    })
    expect(Boolean(velaUser?.copyMarkdown)).toBe(true)
    expect(Boolean(velaUser?.onReply)).toBe(true)
    expect(velaUser?.onRetry).toBeUndefined()
    expect(velaUser?.onEdit).toBeUndefined()
    expect(velaUser?.rewindLabel).toBe('Rewind to here')
    expect(velaUser?.onFork).toBeUndefined()

    // Working terminal keeps Copy & Reply, omits Retry, Edit, Rewind, Branch.
    const working = buildHerdrMessageActions({
      message: { id: 'u1', role: 'user' },
      cleanText: 'Check logs',
      retryTarget: { messageId: 'u1', prompt: 'Check logs' },
      assistantLabel: 'Codex',
      engine: 'codex',
      isLocal: true,
      terminalState: 'live',
      isWorking: true,
      callbacks,
    })
    expect(Boolean(working?.copyMarkdown)).toBe(true)
    expect(Boolean(working?.onReply)).toBe(true)
    expect(working?.onRetry).toBeUndefined()
    expect(working?.onEdit).toBeUndefined()
    expect(working?.onRewind).toBeUndefined()
    expect(working?.onFork).toBeUndefined()

    // Finished terminal keeps Copy only.
    const finished = buildHerdrMessageActions({
      message: { id: 'a1', role: 'assistant' },
      cleanText: 'Done.',
      retryTarget: { messageId: 'u1', prompt: 'Check logs' },
      assistantLabel: 'pi',
      engine: 'pi',
      isLocal: true,
      terminalState: 'finished',
      isWorking: false,
      callbacks,
    })
    expect(finished?.copyMarkdown).toBe('Done.')
    expect(finished?.onReply).toBeUndefined()
    expect(finished?.onRetry).toBeUndefined()
    expect(finished?.onRewind).toBeUndefined()
    expect(finished?.onFork).toBeUndefined()
  })

  test('collects clean retry prompts across Herdr attachments and Projects turns', () => {
    const msgs = [
      {
        id: 'a0',
        sessionId: 's',
        role: 'assistant' as const,
        text: 'Welcome',
        createdAt: '2026-12-20T10:00:00Z',
      },
      {
        id: 'u1',
        sessionId: 's',
        role: 'user' as const,
        text: 'Inspect this\n/tmp/herdr-core/files/t1/shot.png',
        createdAt: '2026-12-20T10:01:00Z',
      },
      {
        id: 'a1',
        sessionId: 's',
        role: 'assistant' as const,
        text: 'Looks good.',
        createdAt: '2026-12-20T10:02:00Z',
      },
    ]
    const herdrMap = collectHerdrRetryTargets(msgs)
    expect(herdrMap.has('a0')).toBe(false)
    expect(herdrMap.get('u1')).toEqual({
      messageId: 'u1',
      prompt: 'Inspect this',
    })
    expect(herdrMap.get('a1')).toEqual({
      messageId: 'u1',
      prompt: 'Inspect this',
    })

    const herdrAttachmentOnly = collectHerdrRetryTargets([
      ...msgs,
      {
        id: 'u2-att-only',
        sessionId: 's',
        role: 'user' as const,
        text: '/tmp/herdr-core/files/t1/only.png',
        createdAt: '2026-12-20T10:03:00Z',
      },
      {
        id: 'a2-after-att',
        sessionId: 's',
        role: 'assistant' as const,
        text: 'Saw screenshot.',
        createdAt: '2026-12-20T10:04:00Z',
      },
    ])
    expect(herdrAttachmentOnly.has('u2-att-only')).toBe(false)
    expect(herdrAttachmentOnly.has('a2-after-att')).toBe(false)
  })

  test('merged tip assistant message never inherits Rewind or Edit from earlier tool step and textless bars omit empty menu', () => {
    const html = renderToStaticMarkup(
      createElement(MessageView, {
        message: {
          id: 'step2',
          mergedMessageIds: ['step1', 'step2'],
          sessionId: 's1',
          role: 'assistant',
          text: 'Final answer after tool.',
          createdAt: '2026-12-20T10:05:00Z',
        },
        partActionHandlers: (id) =>
          id === 'step1'
            ? {
                onRewind: () => {},
                rewindLabel: 'Rewind to here',
                onEdit: () => {},
                onFork: () => {},
                branches: {
                  index: 0,
                  count: 2,
                  onPrev: () => {},
                  onNext: () => {},
                },
              }
            : undefined,
      }),
    )
    expect(html).not.toContain('aria-label="Rewind to here"')
    expect(html).not.toContain('aria-label="Edit &amp; resend"')
    expect(html).toContain('aria-label="Previous branch"')

    // Timestamp-only bar with no actions omits the empty ⋯ trigger.
    const timestampOnlyHtml = renderToStaticMarkup(
      createElement(MessageActionBar, {
        messageRole: 'user',
        timestamp: '10:05',
        timestampIso: '2026-12-20T10:05:00Z',
      }),
    )
    expect(timestampOnlyHtml).toContain('10:05')
    expect(timestampOnlyHtml).not.toContain('More message actions')
  })
})
