import { afterEach, describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createHerdrAssistantImageReader } from '../src/main/herdr/assistant-images.ts'
import type { HerdrAttachmentImageClient } from '../src/main/herdr/attachment-images.ts'
import {
  formatLocalImageCacheKey,
  statLocalImageStamp,
} from '../src/main/herdr/image-cache.ts'
import {
  buildAnnotatedAttachment,
  computeExportDimensions,
  isLightHex,
  isMeaningfulMark,
} from '../src/renderer/components/image-annotate-canvas.ts'
import { ImagePreview } from '../src/renderer/components/image-preview.tsx'
import { MessageView } from '../src/renderer/components/message.tsx'
import { ThinkingBlock } from '../src/renderer/components/thinking-block.tsx'
import {
  resetThinkingState,
  setThinkingOpen,
} from '../src/renderer/components/thinking-state.ts'
import {
  EditDiffView,
  extractToolInputFields,
} from '../src/renderer/components/tool-card.tsx'
import {
  formatCompactStepTools,
  formatStepBlockLabel,
  prettyStepToolName,
  summarizeToolGroup,
} from '../src/renderer/components/tool-summary.ts'
import type { Message, MessageToolCall } from '../src/shared/bridge.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'
import { collapseLineDiff, computeLineDiff } from '../src/shared/line-diff.ts'
import {
  collectTurnChanges,
  parseApplyPatchHunks,
  relativeDisplayPath,
} from '../src/shared/turn-changes.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = '.tmp-a4-'): string {
  const dir = mkdtempSync(path.join(import.meta.dir, prefix))
  tempDirs.push(dir)
  return dir
}

function makePng(width: number, height: number, extraBytes = 0): Buffer {
  const buf = Buffer.alloc(33 + extraBytes)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

afterEach(() => {
  resetThinkingState()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slice A4: Thinking Markdown rendering', () => {
  test('renders bold headings, lists, and inline code in ThinkingBlock and step thoughts with allowMdx=false', () => {
    const md = [
      '**Plan**: verify `line-diff.ts`',
      '',
      '- Check **LCS** output',
      '- Ignore <vela-js>const x = 1</vela-js>',
    ].join('\n')

    setThinkingOpen('sess-md', 'm-think-1', true)
    const blockHtml = renderToStaticMarkup(
      createElement(ThinkingBlock, {
        text: md,
        sessionId: 'sess-md',
        blockId: 'm-think-1',
      }),
    )
    expect(blockHtml).toContain('data-thinking-body="true"')
    expect(blockHtml).toContain('<strong>Plan</strong>')
    expect(blockHtml).toContain('<code>line-diff.ts</code>')
    expect(blockHtml).toContain('<li>Check <strong>LCS</strong> output</li>')
    expect(blockHtml).not.toContain('**Plan**')
    expect(blockHtml).not.toContain('<pre class=')
    expect(blockHtml).not.toContain('data-vela-ui=')

    const stepMsg: Message = {
      id: 'm-step-md',
      sessionId: 'sess-md',
      role: 'assistant',
      text: 'Done.',
      createdAt: '2026-12-25T00:00:00.000Z',
      mergedMessageIds: ['m-step-0', 'm-step-md'],
      tools: [
        { id: 't1', name: 'read', input: { path: 'a.ts' }, status: 'done' },
      ],
      blocks: [
        { type: 'thinking', text: '**Step thought** with `code`.' },
        { type: 'tool', id: 't1' },
        { type: 'text', text: 'Done.' },
      ],
    }
    const stepHtml = renderToStaticMarkup(
      createElement(MessageView, {
        message: stepMsg,
        partAnchor: { id: 'm-step-0', ref: null },
      }),
    )
    expect(stepHtml).toContain('data-step-thought="true"')
    expect(stepHtml).toContain('<strong>Step thought</strong>')
    expect(stepHtml).toContain('<code>code</code>')
    expect(stepHtml).not.toContain('**Step thought**')
  })
})

describe('Slice A4: line-level Myers/LCS diff & EditDiffView', () => {
  test('interleaves unchanged context, computes exact old/new line numbers, and collapses long unchanged spans', () => {
    const oldLines = [
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'old value',
      'line 10',
      'line 11',
      'line 12',
    ].join('\n')
    const newLines = [
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'new value',
      'extra line',
      'line 10',
      'line 11',
      'line 12',
    ].join('\n')

    const diff = computeLineDiff(oldLines, newLines, { oldStart: 10 })
    expect(diff.removed).toBe(1)
    expect(diff.added).toBe(2)
    expect(diff.truncated).toBe(false)

    const removedRow = diff.rows.find((r) => r.op === 'remove')
    const addedRows = diff.rows.filter((r) => r.op === 'add')
    expect(removedRow).toEqual({
      op: 'remove',
      oldLine: 18,
      newLine: null,
      text: 'old value',
    })
    expect(addedRows).toEqual([
      { op: 'add', oldLine: null, newLine: 18, text: 'new value' },
      { op: 'add', oldLine: null, newLine: 19, text: 'extra line' },
    ])

    const collapsed = collapseLineDiff(diff.rows, 3)
    expect(collapsed[0]).toEqual({
      kind: 'collapse',
      startIndex: 0,
      hiddenCount: 5,
    })

    const html = renderToStaticMarkup(
      createElement(EditDiffView, {
        input: {
          file_path: 'src/demo.ts',
          old_string: oldLines,
          new_string: newLines,
          StartLine: 10,
        },
      }),
    )
    expect(html).toContain('data-edit-diff="true"')
    expect(html).toContain('data-diff-collapsed="true"')
    expect(html).toContain('Show 5 unchanged lines')
    expect(html).toContain('data-diff-op="remove"')
    expect(html).toContain('data-diff-op="add"')
    expect(html).toContain('data-diff-old-line="true">18</span>')
    expect(html).toContain('data-diff-new-line="true">19</span>')
  })

  test('bounds very large edits without stalling and parses Codex apply_patch hunks', () => {
    const oldBig = Array.from({ length: 800 }, (_, i) => `old-${i}`).join('\n')
    const newBig = Array.from({ length: 800 }, (_, i) => `new-${i}`).join('\n')
    const diff = computeLineDiff(oldBig, newBig, { maxRows: 120 })
    expect(diff.removed).toBe(800)
    expect(diff.added).toBe(800)
    expect(diff.rows).toHaveLength(120)
    expect(diff.truncated).toBe(true)
    expect(diff.totalRows).toBe(1600)

    const patch = [
      '*** Begin Patch',
      '*** Update File: src/old-name.ts',
      '*** Move to: src/new-name.ts',
      '@@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      '+const c = 4',
      '*** End Patch',
    ].join('\n')
    const hunks = parseApplyPatchHunks(patch)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]?.filePath).toBe('src/new-name.ts')
    expect(hunks[0]?.oldStr).toBe('const a = 1\nconst b = 2')
    expect(hunks[0]?.newStr).toBe('const a = 1\nconst b = 3\nconst c = 4')
  })
})

describe('Slice A4: generic/MCP tool fields, smart step summaries, and collapsed tool images', () => {
  test('extractToolInputFields omits the primary header argument and keeps ordered secondary fields', () => {
    const fields = extractToolInputFields(
      'mcp__linear__update_issue',
      {
        id: 'ENG-42',
        state: 'In Progress',
        url: 'https://linear.app/vela/issue/ENG-42',
        labels: ['desktop', 'herdr'],
        empty: '   ',
        skipped: null,
      },
      'ENG-42',
    )
    expect(fields).toEqual([
      { key: 'state', value: 'In Progress' },
      { key: 'url', value: 'https://linear.app/vela/issue/ENG-42' },
      { key: 'labels', value: '["desktop","herdr"]' },
    ])
  })

  test('deduplicates repeated edits to the same file and surfaces actual tool names instead of "1 other step"', () => {
    expect(prettyStepToolName('mcp__linear__get_issue')).toBe('Get issue')
    expect(prettyStepToolName('default_api:read_resource')).toBe(
      'Read resource',
    )

    const repeatedEdits: MessageToolCall[] = [
      {
        id: 'e1',
        name: 'Edit',
        input: {
          file_path: '/repo/src/a.ts',
          old_string: '1',
          new_string: '2',
        },
        status: 'done',
      },
      {
        id: 'e2',
        name: 'Edit',
        input: {
          file_path: '/repo/src/a.ts',
          old_string: '2',
          new_string: '3',
        },
        status: 'done',
      },
      {
        id: 'e3',
        name: 'Edit',
        input: {
          file_path: '/repo/src/b.ts',
          old_string: 'x',
          new_string: 'y',
        },
        status: 'done',
      },
    ]
    expect(summarizeToolGroup(repeatedEdits).label).toBe('Edited 2 files')
    expect(formatCompactStepTools(repeatedEdits, false)).toBe('Edited 2 files')

    const singleMcp: MessageToolCall[] = [
      {
        id: 'm1',
        name: 'mcp__linear__get_issue',
        input: { id: 'ENG-42' },
        status: 'done',
      },
    ]
    expect(formatCompactStepTools(singleMcp, false)).toBe('Get issue ENG-42')
    expect(
      formatStepBlockLabel({
        tools: [
          {
            id: 'c1',
            name: 'Bash',
            input: { command: 'bun test' },
            status: 'done',
          },
          ...singleMcp,
        ],
        hasThinking: true,
        durationMs: 4000,
      }),
    ).toBe('Thought for 4s · Ran 1 command, Get issue ENG-42')

    const sameMcpTwice: MessageToolCall[] = [
      { id: 's1', name: 'mcp__slack__post_message', status: 'done' },
      { id: 's2', name: 'mcp__slack__post_message', status: 'done' },
    ]
    expect(formatCompactStepTools(sameMcpTwice, false)).toBe('Post message ×2')
  })

  test('renders tool-result images in a compact strip beneath a collapsed settled step run', () => {
    const msg: Message = {
      id: 'm-img-step',
      sessionId: 'sess-img',
      role: 'assistant',
      text: 'Screenshot captured.',
      createdAt: '2026-12-25T00:00:00.000Z',
      tools: [
        {
          id: 'shot-1',
          name: 'take_screenshot',
          status: 'done',
          resultBlocks: [
            {
              type: 'image',
              index: 0,
              image: {
                name: 'preview.png',
                ref: { kind: 'message', messageId: 'm-img-step', part: 0 },
              },
            },
          ],
        },
      ],
      blocks: [
        { type: 'tool', id: 'shot-1' },
        { type: 'text', text: 'Screenshot captured.' },
      ],
    }
    const closedHtml = renderToStaticMarkup(
      createElement(MessageView, { message: msg }),
    )
    expect(closedHtml).toContain('data-step-collapsed-images="true"')
    expect(closedHtml).toContain('Take screenshot')
    expect(closedHtml).toContain('Screenshot captured.')
  })
})

describe('Slice A4: persistent turn-footer +N -M changed-files summary', () => {
  test('aggregates edits, writes, and apply_patch hunks per file and renders persistent pill', () => {
    const tools: MessageToolCall[] = [
      {
        id: 't-edit',
        name: 'Edit',
        input: {
          file_path: '/repo/src/app.ts',
          old_string: 'const a = 1\nconst b = 2',
          new_string: 'const a = 1\nconst b = 3\nconst c = 4',
        },
        status: 'done',
      },
      {
        id: 't-write',
        name: 'Write',
        input: {
          file_path: '/repo/src/new.ts',
          content: '  export const ok = true\n  export const n = 1\n',
        },
        status: 'done',
      },
      {
        id: 't-err',
        name: 'Edit',
        input: {
          file_path: '/repo/src/ignored.ts',
          old_string: 'x',
          new_string: 'y',
        },
        isError: true,
        status: 'error',
      },
    ]

    const summary = collectTurnChanges(tools)
    expect(summary.files.map((f) => f.path)).toEqual([
      '/repo/src/app.ts',
      '/repo/src/new.ts',
    ])
    expect(summary.files[1]?.hunks[0]?.newStr).toBe(
      '  export const ok = true\n  export const n = 1\n',
    )
    expect(summary.totalAdded).toBe(4)
    expect(summary.totalRemoved).toBe(1)
    expect(relativeDisplayPath('/repo/src/app.ts', '/repo')).toEqual({
      rel: 'src/app.ts',
      dir: 'src',
      base: 'app.ts',
    })

    const msg: Message = {
      id: 'm-chg-1',
      sessionId: 'sess-chg',
      role: 'assistant',
      text: 'Updated files.',
      createdAt: '2026-12-25T00:00:00.000Z',
      tools,
      blocks: [
        { type: 'tool', id: 't-edit' },
        { type: 'tool', id: 't-write' },
        { type: 'text', text: 'Updated files.' },
      ],
    }
    const html = renderToStaticMarkup(
      createElement(MessageView, { message: msg }),
    )
    expect(html).toContain('data-turn-footer="true"')
    expect(html).toContain('data-turn-changes-pill="true"')
    expect(html).toContain('+4')
    expect(html).toContain('−1')
  })
})

describe('Slice A4: local image mtimeMs+size cache-busting & Annotate helpers', () => {
  test('busts local assistant-image preview cache immediately on in-place size or mtime overwrite', async () => {
    const root = makeTempDir('vela-a4-img-')
    const home = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    const imgPath = path.join(cwd, 'plot.png')
    const linkPath = path.join(cwd, 'link.png')
    mkdirSync(home, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const fixedTime = new Date('2026-12-25T00:00:00.000Z')
    writeFileSync(imgPath, makePng(640, 480, 0))
    utimesSync(imgPath, fixedTime, fixedTime)
    symlinkSync(imgPath, linkPath)

    expect(statLocalImageStamp(linkPath, home)).toBeNull()
    const stamp1 = statLocalImageStamp(imgPath, home)
    expect(stamp1).not.toBeNull()

    const keyA = formatLocalImageCacheKey(imgPath, {
      mtimeMs: 1000,
      size: 100,
      ino: 7,
    })
    const keyB = formatLocalImageCacheKey(imgPath, {
      mtimeMs: 1000,
      size: 101,
      ino: 7,
    })
    expect(keyA).not.toBe(keyB)

    const terminal: HerdrTerminal = {
      address: 't-local',
      machine: null,
      engine: 'claude',
      name: null,
      title: 'Claude',
      labels: {},
      argv: ['claude'],
      cwd,
      state: 'live',
      created_ms: 1_700_000_000_000,
      finished_ms: null,
      pid: 1000,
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
      identity: 'id-t-local',
    }
    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({ socketPath: null, terminals: [terminal] }),
      machineExec: async () => {
        throw new Error('unused')
      },
    }

    let resizeCalls = 0
    const reader = createHerdrAssistantImageReader({
      client,
      home,
      env: { HOME: home },
      resizeImage: (bytes) => {
        resizeCalls++
        return `data:image/png;base64,${bytes.toString('base64')}`
      },
    })

    const first = await reader.read('t-local', imgPath, { thumbnail: true })
    const cached = await reader.read('t-local', imgPath, { thumbnail: true })
    expect(first).toBe(cached)
    expect(resizeCalls).toBe(1)

    // Overwrite in place with different size at the EXACT same mtime -> must bust immediately.
    writeFileSync(imgPath, makePng(640, 480, 16))
    utimesSync(imgPath, fixedTime, fixedTime)
    const afterSizeChange = await reader.read('t-local', imgPath, {
      thumbnail: true,
    })
    expect(afterSizeChange).not.toBe(first)
    expect(resizeCalls).toBe(2)

    // Overwrite mtime with identical size -> must bust immediately too.
    const later = new Date('2026-12-25T00:00:10.000Z')
    utimesSync(imgPath, later, later)
    await reader.read('t-local', imgPath, { thumbnail: true })
    expect(resizeCalls).toBe(3)
  })

  test('validates annotation canvas helpers and renders hover Annotate pill on loaded ImagePreview', () => {
    expect(isLightHex('#ffffff')).toBe(true)
    expect(isLightHex('#e05a3e')).toBe(false)
    expect(computeExportDimensions(4096, 2048)).toEqual({
      width: 2048,
      height: 1024,
    })
    expect(computeExportDimensions(800, 600)).toEqual({
      width: 800,
      height: 600,
    })
    expect(
      isMeaningfulMark({
        id: 1,
        tool: 'rect',
        color: '#e05a3e',
        from: { x: 0.1, y: 0.1 },
        to: { x: 0.101, y: 0.101 },
      }),
    ).toBe(false)
    expect(
      isMeaningfulMark({
        id: 2,
        tool: 'arrow',
        color: '#e05a3e',
        from: { x: 0.1, y: 0.1 },
        to: { x: 0.4, y: 0.4 },
      }),
    ).toBe(true)

    const att = buildAnnotatedAttachment('Screenshot 1.png', 'AAAA', 3)
    expect(att.name).toBe('annotated-screenshot-1.png')
    expect(att.isImage).toBe(true)
    expect(att.mimeType).toBe('image/png')
    expect(att.dataBase64).toBe('AAAA')
    expect(att.size).toBe(3)

    const previewHtml = renderToStaticMarkup(
      createElement(ImagePreview, {
        name: 'diagram.png',
        initialSrc: 'data:image/png;base64,AAAA',
        load: async () => 'data:image/png;base64,AAAA',
      }),
    )
    expect(previewHtml).toContain('data-image-annotate="true"')
    expect(previewHtml).toContain('aria-label="Annotate diagram.png"')
    expect(previewHtml).toContain('invisible opacity-0')

    const missingHtml = renderToStaticMarkup(
      createElement(ImagePreview, { name: 'missing.png' }),
    )
    expect(missingHtml).not.toContain('data-image-annotate="true"')
  })
})
