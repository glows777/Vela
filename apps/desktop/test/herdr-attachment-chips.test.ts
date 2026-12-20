import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  HerdrAttachmentChips,
  isImageAttachmentName,
  parseHerdrMessageAttachments,
} from '../src/renderer/herdr/herdr-attachment-chips.tsx'
import { HerdrTranscriptBody } from '../src/renderer/herdr/herdr-transcript.tsx'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'

function makeTerminal(): HerdrTerminal {
  return {
    address: 't12',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: {},
    argv: ['claude'],
    cwd: '/repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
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
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-t12',
  }
}

describe('parseHerdrMessageAttachments', () => {
  test('classifies image vs non-image attachment names', () => {
    expect(isImageAttachmentName('image-8.png')).toBe(true)
    expect(isImageAttachmentName('PHOTO.JPEG')).toBe(true)
    expect(isImageAttachmentName('mock.webp')).toBe(true)
    expect(isImageAttachmentName('capture.heic')).toBe(true)
    expect(isImageAttachmentName('report.pdf')).toBe(false)
    expect(isImageAttachmentName('notes.md')).toBe(false)
    expect(isImageAttachmentName('Makefile')).toBe(false)
  })

  test('extracts standalone herdr-core upload path lines and strips surrounding blank lines', () => {
    const imgPath =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/image-8.png'
    const pdfPath =
      '/home/bob/.local/state/herdr-core/work/files/t7/design spec (v2).pdf'
    const tildePath = '~/.local/state/herdr-core/files/t3/trace.log'
    const quotedPath =
      "'/Users/alice/Library/Application Support/herdr-core/default/files/t1/Screenshot 2026-12-18 at 10.12.34 AM.png'"
    const macScreenshot =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/Screenshot 2026-12-18 at 10.12.34 AM.png'
    const versionedFile =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/spec v1.2 final.pdf'

    const parsed = parseHerdrMessageAttachments(
      [
        'Please check these files:',
        '',
        imgPath,
        pdfPath,
        tildePath,
        quotedPath,
        macScreenshot,
        versionedFile,
      ].join('\n'),
    )

    expect(parsed.text).toBe('Please check these files:')
    expect(parsed.attachments).toEqual([
      { name: 'image-8.png', path: imgPath, isImage: true },
      { name: 'design spec (v2).pdf', path: pdfPath, isImage: false },
      { name: 'trace.log', path: tildePath, isImage: false },
      {
        name: 'Screenshot 2026-12-18 at 10.12.34 AM.png',
        path: quotedPath.slice(1, -1),
        isImage: true,
      },
      {
        name: 'Screenshot 2026-12-18 at 10.12.34 AM.png',
        path: macScreenshot,
        isImage: true,
      },
      {
        name: 'spec v1.2 final.pdf',
        path: versionedFile,
        isImage: false,
      },
    ])
  })

  test('extracts Windows drive and extended-length herdr-core upload paths while preserving original paths', () => {
    const winBackslash =
      'C:\\Users\\alice\\.local\\state\\herdr-core\\default\\files\\t12\\image-8.png'
    const winForward =
      'C:/Users/alice/AppData/Local/herdr-core/work/files/t7/report v2.1 final.pdf'
    const winExtended =
      '\\\\?\\C:\\Users\\Alice Smith\\AppData\\Local\\herdr-core\\default\\files\\t4\\Screenshot 2026-12-18 at 10.12.34 AM.png'

    const parsed = parseHerdrMessageAttachments(
      ['Windows uploads:', winBackslash, winForward, winExtended].join('\n'),
    )
    expect(parsed.text).toBe('Windows uploads:')
    expect(parsed.attachments).toEqual([
      { name: 'image-8.png', path: winBackslash, isImage: true },
      { name: 'report v2.1 final.pdf', path: winForward, isImage: false },
      {
        name: 'Screenshot 2026-12-18 at 10.12.34 AM.png',
        path: winExtended,
        isImage: true,
      },
    ])
  })

  test('preserves /cmd + path, multi-path lines, and /etc/hosts vs path verbatim without dropping text', () => {
    const slashCmdPath =
      '/review /Users/me/.local/state/herdr-core/default/files/t12/image-8.png'
    expect(parseHerdrMessageAttachments(slashCmdPath)).toEqual({
      text: slashCmdPath,
      attachments: [],
    })

    const multiPath =
      '/Users/me/.local/state/herdr-core/default/files/t12/a.png /Users/me/.local/state/herdr-core/default/files/t12/b.png'
    expect(parseHerdrMessageAttachments(multiPath)).toEqual({
      text: multiPath,
      attachments: [],
    })

    const comparePaths =
      '/etc/hosts vs /Users/me/.local/state/herdr-core/default/files/t12/a.png'
    expect(parseHerdrMessageAttachments(comparePaths)).toEqual({
      text: comparePaths,
      attachments: [],
    })

    const multiWinPath =
      'C:\\foo C:\\Users\\alice\\herdr-core\\default\\files\\t12\\a.png'
    expect(parseHerdrMessageAttachments(multiWinPath)).toEqual({
      text: multiWinPath,
      attachments: [],
    })
  })

  test('handles attachment-only messages cleanly with empty body text', () => {
    const onlyPath =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/image-8.png'
    expect(parseHerdrMessageAttachments(onlyPath)).toEqual({
      text: '',
      attachments: [{ name: 'image-8.png', path: onlyPath, isImage: true }],
    })
  })

  test('preserves fenced code blocks, inline prose, trailing prose, and non-Herdr paths untouched', () => {
    const insideBacktickFence = [
      'Here is the path layout:',
      '```txt',
      '/Users/glows777/.local/state/herdr-core/default/files/t12/image-8.png',
      '```',
      'And tilde fence:',
      '~~~',
      '/Users/glows777/.local/state/herdr-core/default/files/t12/other.pdf',
      '~~~',
    ].join('\n')
    expect(parseHerdrMessageAttachments(insideBacktickFence)).toEqual({
      text: insideBacktickFence,
      attachments: [],
    })

    const inlineProse =
      'Look at /Users/glows777/.local/state/herdr-core/default/files/t12/image-8.png in the logs.'
    expect(parseHerdrMessageAttachments(inlineProse)).toEqual({
      text: inlineProse,
      attachments: [],
    })

    const trailingProse =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/image-8.png looks broken'
    expect(parseHerdrMessageAttachments(trailingProse)).toEqual({
      text: trailingProse,
      attachments: [],
    })

    const nonHerdrPaths = [
      '/Users/glows777/codes/vela/apps/desktop/src/main.ts',
      '/Users/glows777/.local/state/herdr-core/default/default.sock',
      '/Users/glows777/herdr-core/README.md',
      '/tmp/herdr-core/default/files/bad tid/file.png',
    ].join('\n')
    expect(parseHerdrMessageAttachments(nonHerdrPaths)).toEqual({
      text: nonHerdrPaths,
      attachments: [],
    })
  })
})

describe('HerdrAttachmentChips & clean HerdrTranscriptBody send rendering', () => {
  test('renders raster image previews, non-image/non-raster pills, no raw Herdr paths in bubble text, and zero Sending… text', () => {
    const uploadedPath =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/image-8.png'
    const uploadedPdfPath =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/spec.pdf'
    const uploadedSvgPath =
      '/Users/glows777/.local/state/herdr-core/default/files/t12/diagram.svg'
    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const messages: Message[] = [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: `Fix this layout\n${uploadedPath}\n${uploadedPdfPath}\n${uploadedSvgPath}`,
        createdAt: '2026-12-18T10:00:00.000Z',
      },
      {
        id: 'u2',
        sessionId: 's1',
        role: 'user',
        text: uploadedPath,
        createdAt: '2026-12-18T10:01:00.000Z',
      },
    ]
    const optimisticMessages: Message[] = [
      {
        id: 'pending:send:t12:1',
        sessionId: 't12',
        role: 'user',
        text: 'Uploading now',
        createdAt: '2026-12-18T10:02:00.000Z',
      },
    ]
    const optimisticAttachments = new Map([
      [
        'pending:send:t12:1',
        [
          { name: 'notes.txt', isImage: false },
          { name: 'shot.png', isImage: true, preview: tinyPngDataUrl },
        ],
      ],
    ])

    const state: HerdrTranscriptState<Message> = {
      terminal: 't12',
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 's1',
        source: 'pid',
      },
      messages,
      hasEarlier: false,
      totalLines: 2,
    }

    const html = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal(),
        title: 'Claude',
        state,
        optimisticMessages,
        optimisticAttachments,
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    )

    // Persisted message displays raster image preview + non-image/SVG pills + clean caption, never raw path inside bubble text.
    expect(html).toContain('Fix this layout')
    expect(html).toContain('data-herdr-attachment-image="true"')
    expect(html).toContain(`data-attachment-path="${uploadedPath}"`)
    expect(html).toContain(`title="${uploadedPdfPath}"`)
    expect(html).toContain(`data-attachment-path="${uploadedPdfPath}"`)
    expect(html).toContain('>spec.pdf<')
    expect(html).toContain(`data-attachment-path="${uploadedSvgPath}"`)
    expect(html).toContain('data-attachment-kind="image"')
    expect(html).toContain('>diagram.svg<')
    expect(html).not.toContain(`>${uploadedPath}<`)

    // Attachment-only message (u2) renders its image preview without an empty user bubble.
    expect(html.match(/vela-bubble/g) ?? []).toHaveLength(2) // u1 + pending:send:t12:1 only

    // Optimistic message renders Frame-0 <img> preview + file chip with ZERO Sending… clutter.
    expect(html).toContain('Uploading now')
    expect(html).toContain('>notes.txt<')
    expect(html).toContain('data-attachment-kind="file"')
    expect(html).toContain(`src="${tinyPngDataUrl}"`)
    expect(html).toContain('alt="shot.png"')
    expect(html).not.toContain('Sending…')
    expect(html).not.toContain('Waiting for idle…')

    // Direct chip component without terminalAddress falls back to pill for path-only image, and returns empty markup when empty.
    expect(
      renderToStaticMarkup(
        createElement(HerdrAttachmentChips, {
          attachments: [
            { name: 'image-8.png', path: uploadedPath, isImage: true },
          ],
        }),
      ),
    ).toContain('data-herdr-attachment-chip="true"')
    expect(
      renderToStaticMarkup(
        createElement(HerdrAttachmentChips, { attachments: [] }),
      ),
    ).toBe('')
  })
})
