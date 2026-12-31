import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantImageContext } from '../src/renderer/components/assistant-image-context.ts'
import { ComposerAttachmentStrip } from '../src/renderer/components/composer-attachments.tsx'
import type { DraftFile } from '../src/renderer/components/draft-files.ts'
import { LocalMarkdownImage } from '../src/renderer/components/image-preview.tsx'
import { chatStyles } from '../src/renderer/herdr/herdr-chat-styles.ts'
import { revealDeliverableFile } from '../src/renderer/herdr/herdr-file-cards.tsx'
import { I18nProvider } from '../src/renderer/i18n.tsx'
import { projectStyles } from '../src/renderer/projects/project-styles.ts'

describe('P3-1 & P3-5: Bounded Tasks/Approval scroll containers and SVG/media degradation boundaries', () => {
  test('bounds TasksPopover, inlineTasksCard, approvalSlot, and sibling unbounded overlays to max-h-[33vh] overflow-y-auto', () => {
    for (const classes of [
      projectStyles.tasksPopover,
      projectStyles.inlineTasksCard,
      projectStyles.p2pPreview,
      projectStyles.askCmd,
      chatStyles.approvalSlot,
    ]) {
      expect(classes).toContain('max-h-[33vh]')
      expect(classes).toContain('overflow-y-auto')
    }
  })

  test('hides Annotate button on .svg composer attachments while keeping it on raster images', () => {
    const svgAttachment: DraftFile = {
      id: 'att-svg',
      name: 'diagram.svg',
      image: true,
      ready: {
        name: 'diagram.svg',
        mimeType: 'image/svg+xml',
        size: 128,
        dataBase64: Buffer.from('<svg></svg>').toString('base64'),
      },
    }
    const pngAttachment: DraftFile = {
      id: 'att-png',
      name: 'screenshot.png',
      image: true,
      ready: {
        name: 'screenshot.png',
        mimeType: 'image/png',
        size: 128,
        dataBase64: 'iVBORw0KGgo=',
      },
    }

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ComposerAttachmentStrip, {
          draftKey: 'test-draft',
          attachments: [svgAttachment, pngAttachment],
          reduced: true,
          onExitComplete: () => {},
          onRetry: () => {},
          onRemove: () => {},
          onReplace: () => {},
        }),
      ),
    )

    expect(html).not.toContain('data-composer-annotate="att-svg"')
    expect(html).toContain('data-composer-annotate="att-png"')
  })

  test('degrades unavailable standalone ![](path) markdown images into a file placeholder card instead of an empty gap', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          AssistantImageContext.Provider,
          {
            value: {
              scopeKey: 'herdr:t1',
              refreshKey: '1',
              readImage: async () => undefined,
            },
          },
          createElement(LocalMarkdownImage, {
            path: 'docs/removed-diagram.png',
            alt: '',
            block: false,
            initialPreview: null,
          } as never),
        ),
      ),
    )

    expect(html).toContain('data-assistant-image-fallback="true"')
    expect(html).toContain('removed-diagram.png')
  })

  test('revealDeliverableFile surfaces actionable errors instead of swallowing missing worktree/file failures', async () => {
    const failed = await revealDeliverableFile({
      relPath: 'out/report.pdf',
      fullPath: '/tmp/deleted-worktree/out/report.pdf',
      cacheKey: 'local\0out/report.pdf',
      revealPath: async () => {
        throw new Error('ENOENT: worktree deleted')
      },
      fallbackMessage: 'Unable to reveal file',
    })
    expect(failed).toEqual({
      ok: false,
      message: 'ENOENT: worktree deleted',
    })

    const ok = await revealDeliverableFile({
      relPath: 'out/report.pdf',
      fullPath: '/tmp/valid-worktree/out/report.pdf',
      cacheKey: 'local\0out/report.pdf',
      revealPath: async () => {},
      fallbackMessage: 'Unable to reveal file',
    })
    expect(ok).toEqual({ ok: true })
  })
})
