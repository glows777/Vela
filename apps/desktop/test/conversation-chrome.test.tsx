import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { checkConversationChromeBoundaries } from '../scripts/check.ts'
import {
  ConversationArtifactsTrigger,
  ConversationChrome,
  ConversationComposerDock,
  HerdrViewModeSwitch,
} from '../src/renderer/conversation-chrome/conversation-chrome.tsx'
import { ConversationStatusBannerStack } from '../src/renderer/conversation-chrome/turn-status-banners.tsx'
import { ConversationAlertBanner } from '../src/renderer/conversation-chrome/usage-limit-banner.tsx'
import { ConversationWorkedDivider } from '../src/renderer/conversation-chrome/worked-divider.tsx'
import { I18nProvider } from '../src/renderer/i18n.tsx'
import { makeTerminal } from './support/fixtures.ts'

function render(node: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(createElement(I18nProvider, null, node))
}

describe('conversation-chrome shared shell & primitives', () => {
  test('ConversationChrome renders topbar, findBar, banners, stream, approval, composerDock, and centered empty state', () => {
    const html = render(
      createElement(ConversationChrome, {
        wrapStage: true,
        centered: true,
        ariaLabel: 'Agent chat',
        dataAttrs: { 'data-has-topbar': 'true', 'data-view-mode': 'chat' },
        topbar: createElement('header', null, 'Topbar'),
        findBar: createElement('div', { 'data-find': 'true' }, 'Find'),
        banners: createElement('div', { 'data-banner': 'true' }, 'Banner'),
        stream: createElement('section', { 'data-stream': 'true' }, 'Stream'),
        approval: createElement('div', { 'data-approval': 'true' }, 'Approve'),
        approvalClassName: 'approval-slot',
        composerDock: createElement(
          ConversationComposerDock,
          { variant: 'herdr' },
          createElement('div', { 'data-composer': 'true' }, 'Composer'),
        ),
        afterComposer: createElement(
          'div',
          { 'data-starters': 'true' },
          'Starters',
        ),
      }),
    )

    expect(html).toContain('<main')
    expect(html).toContain('aria-label="Agent chat"')
    expect(html).toContain('data-has-topbar="true"')
    expect(html).toContain('data-find="true"')
    expect(html).toContain('data-banner="true"')
    expect(html).toContain('data-stream="true"')
    expect(html).toContain('class="approval-slot"')
    expect(html).toContain('data-approval="true"')
    expect(html).toContain('data-composer="true"')
    expect(html).toContain('data-starters="true"')
  })

  test('ConversationChrome hides stream when hideStream=true while keeping stageOverlay mounted', () => {
    const html = render(
      createElement(ConversationChrome, {
        wrapStage: true,
        hideStream: true,
        stageOverlay: createElement(
          'div',
          { 'data-terminal-overlay': 'true' },
          'PTY',
        ),
        stream: createElement('div', { 'data-stream': 'true' }, 'Hidden'),
        composerDock: createElement(
          'div',
          { 'data-composer': 'true' },
          'Hidden',
        ),
      }),
    )

    expect(html).toContain('data-terminal-overlay="true"')
    expect(html).not.toContain('data-stream="true"')
    expect(html).not.toContain('data-composer="true"')
  })

  test('ConversationChrome supports flat div shell for modal conversation surfaces', () => {
    const html = render(
      createElement(ConversationChrome, {
        as: 'div',
        className: 'modal-shell',
        topbar: createElement('header', null, 'Thread Header'),
        stream: createElement('div', null, 'Messages'),
        composerDock: createElement(
          ConversationComposerDock,
          { variant: 'compact' },
          createElement('div', null, 'Compact Composer'),
        ),
      }),
    )

    expect(html).toContain('<div class="modal-shell">')
    expect(html).toContain('Thread Header')
    expect(html).toContain('Messages')
    expect(html).toContain('Compact Composer')
  })

  test('ConversationStatusBannerStack prioritizes usageLimit over extraErrorBanner and statusError, and hides snooze/disconnected when disabled', () => {
    const terminal = makeTerminal({ address: 't-chrome', state: 'live' })
    const disconnected = {
      agent: 'claude',
      reason: 'Exited with code 1',
      command: 'claude',
      detectedAtMs: 1_000,
    }
    const snooze = {
      terminal: 't-chrome',
      reason: 'rate_limit',
      resumeAtMs: Date.now() + 120_000,
      createdAtMs: Date.now(),
    }

    const usageHtml = render(
      createElement(ConversationStatusBannerStack, {
        terminal,
        disconnected,
        usageLimit: { signature: 'u1', detail: 'Rate limit reached' },
        onSwitchAndContinue: () => {},
        onDismissUsageLimit: () => {},
        extraErrorBanner: createElement(
          'div',
          { 'data-extra-err': 'true' },
          'Extra',
        ),
        statusError: { signature: 'e1', detail: 'Status err' },
        onDismissStatusError: () => {},
        snooze,
      }),
    )
    expect(usageHtml).toContain('data-herdr-disconnected-banner="t-chrome"')
    expect(usageHtml).toContain('data-herdr-usage-limit="true"')
    expect(usageHtml).not.toContain('data-extra-err="true"')
    expect(usageHtml).not.toContain('data-herdr-error-banner="true"')
    expect(usageHtml).toContain('data-herdr-snooze-banner="true"')

    const extraErrHtml = render(
      createElement(ConversationStatusBannerStack, {
        terminal,
        disconnected,
        extraErrorBanner: createElement(
          ConversationAlertBanner,
          {
            title: 'Turn failed',
            detail: 'Timeout',
            dismissLabel: 'Dismiss',
            dataAttrs: { 'data-extra-err': 'true' },
            onDismiss: () => {},
          },
          null,
        ),
        statusError: { signature: 'e1', detail: 'Status err' },
        onDismissStatusError: () => {},
        snooze,
        disabled: true,
      }),
    )
    expect(extraErrHtml).toContain('data-extra-err="true"')
    expect(extraErrHtml).not.toContain('data-herdr-error-banner="true"')
    expect(extraErrHtml).not.toContain('data-herdr-disconnected-banner=')
    expect(extraErrHtml).not.toContain('data-herdr-snooze-banner=')
  })

  test('ConversationWorkedDivider, ConversationArtifactsTrigger, and HerdrViewModeSwitch render expected semantics', () => {
    const html = render(
      createElement(
        'div',
        null,
        createElement(ConversationWorkedDivider, {
          label: 'Worked for 12s',
          dataAttrs: { 'data-worked-divider': 'true' },
        }),
        createElement(ConversationArtifactsTrigger, {
          count: 0,
          label: 'Artifacts',
          onClick: () => {},
        }),
        createElement(ConversationArtifactsTrigger, {
          count: 3,
          active: true,
          label: '3 artifacts',
          textLabel: 'Artifacts',
          dataAttrs: { 'data-project-artifacts-btn': 'true' },
          onClick: () => {},
        }),
        createElement(HerdrViewModeSwitch, {
          viewMode: 'chat',
          onChangeViewMode: () => {},
          shortcutHint: '⌘J',
        }),
      ),
    )

    expect(html).toContain('Worked for 12s')
    expect(html).toContain('data-project-artifacts-btn="true"')
    expect(html).toContain('data-active="true"')
    expect(html).toContain('>3<')
    expect(html).toContain('role="radiogroup"')
  })

  test('checkConversationChromeBoundaries rejects reverse chrome imports, private herdr imports, and ceiling overflow', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-chrome-boundary-'))
    try {
      const write = (rel: string, body: string) => {
        const abs = join(dir, rel)
        mkdirSync(join(abs, '..'), { recursive: true })
        writeFileSync(abs, body, 'utf8')
      }
      write('src/renderer/herdr/herdr-chat-view.tsx', 'export const A = 1\n')
      write('src/renderer/herdr/private-internal.ts', 'export const B = 2\n')
      write(
        'src/renderer/conversation-chrome/shared.ts',
        "import { A } from '../herdr/herdr-chat-view.tsx'\nexport const C = A\n",
      )
      write(
        'src/renderer/projects/pane.tsx',
        "import { A } from '../herdr/herdr-chat-view.tsx'\nimport { B } from '../herdr/private-internal.ts'\nexport const P = [A, B]\n",
      )

      const violations = await checkConversationChromeBoundaries(dir)
      expect(
        violations.some((v) =>
          v.includes('must not import feature-private module'),
        ),
      ).toBe(true)
      expect(
        violations.some((v) =>
          v.includes(
            'imports private Herdr module src/renderer/herdr/private-internal.ts',
          ),
        ),
      ).toBe(true)

      // Clean boundary: 1 allowed public Herdr import, 0 reverse imports.
      write(
        'src/renderer/conversation-chrome/shared.ts',
        'export const C = 1\n',
      )
      write(
        'src/renderer/projects/pane.tsx',
        "import { A } from '../herdr/herdr-chat-view.tsx'\nexport const P = A\n",
      )
      expect(await checkConversationChromeBoundaries(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
