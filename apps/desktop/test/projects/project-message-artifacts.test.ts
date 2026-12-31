import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { dispatchArtifactsRequest } from '../../src/main/artifacts/dispatch.ts'
import { createArtifactRequestHandler } from '../../src/main/artifacts/handler.ts'
import { createArtifactRegistry } from '../../src/main/artifacts/registry.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  artifactFeedbackPath,
  type SessionArtifactItem,
  saveArtifactItem,
  suggestedArtifactSaveName,
} from '../../src/renderer/artifacts/artifact-types.ts'
import {
  buildProjectLibraryRegisterInput,
  loadProjectLibraryArtifactContent,
  type ProjectLibraryFileReader,
} from '../../src/renderer/artifacts/project-library-loader.ts'
import {
  buildProjectLibraryArtifactItem,
  detectProjectLibraryPreviewKind,
  discoverProjectMessageArtifacts,
} from '../../src/renderer/artifacts/project-message-artifacts.ts'
import { useArtifactStageData } from '../../src/renderer/artifacts/use-artifact-stage-data.ts'
import {
  ARTIFACT_MAX_BYTES,
  type ArtifactSessionHandle,
} from '../../src/shared/artifacts.ts'
import type { Message } from '../../src/shared/bridge.ts'
import type { OpenArtifactsArtifactCard } from '../../src/shared/open-artifacts.ts'
import {
  type LibraryNode,
  type LibraryReadFileResult,
  normalizeSafeLibraryRelativePath,
  type ProjectMessage,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function makeProjectMessage(
  id: string,
  overrides: Partial<ProjectMessage> = {},
): ProjectMessage {
  return {
    id,
    projectSlug: 'apollo',
    target: 'channel',
    author: { kind: 'coordinator' },
    content: '',
    timestamp: 1_760_000_000_000,
    ...overrides,
  }
}

const SAMPLE_HTML_DOC = [
  '<!doctype html>',
  '<html><head><title>Launch Metrics</title></head>',
  '<body><main><h1>Launch Metrics</h1><p>Ready for review.</p></main></body>',
  '</html>',
].join('\n')

const SAMPLE_TSX_COMPONENT = [
  'export default function ReleaseWidget() {',
  '  const rows = ["alpha", "beta", "gamma"]',
  '  return (',
  '    <section className="card">',
  '      <h2>Release Widget</h2>',
  '      <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul>',
  '    </section>',
  '  )',
  '}',
].join('\n')

const SAMPLE_MERMAID = [
  '%% title: Delivery Flow',
  'flowchart LR',
  '  Thread --> Library',
  '  Library --> Panel',
].join('\n')

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8n8AAAAASUVORK5CYII='

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('discoverProjectMessageArtifacts and buildProjectLibraryArtifactItem', () => {
  test('discovers inline fenced artifacts, safe previewable attachedOutputs, versioning, and rejects unsafe paths & human/system messages', () => {
    const messages: ProjectMessage[] = [
      makeProjectMessage('msg_human', {
        author: { kind: 'human' },
        content: `\`\`\`html\n${SAMPLE_HTML_DOC}\n\`\`\``,
        attachedOutputs: [
          {
            kind: 'artifact',
            label: 'Ignored Human',
            pathOrUrl: 'Artifacts/human.html',
          },
        ],
      }),
      makeProjectMessage('msg_sys', {
        author: { kind: 'system' },
        content: `\`\`\`mermaid\n${SAMPLE_MERMAID}\n\`\`\``,
      }),
      makeProjectMessage('msg_c1', {
        timestamp: 1_760_000_001_000,
        content: [
          'Short snippet:',
          '```html',
          '<div>hi</div>',
          '```',
          '```html',
          SAMPLE_HTML_DOC,
          '```',
          '```tsx',
          SAMPLE_TSX_COMPONENT,
          '```',
          '```mermaid',
          SAMPLE_MERMAID,
          '```',
        ].join('\n'),
        attachedOutputs: [
          {
            kind: 'artifact',
            label: 'Dashboard v1',
            pathOrUrl: './library/Artifacts/dashboard.html',
          },
          {
            kind: 'artifact',
            label: 'Dashboard v1 dup',
            pathOrUrl: 'Artifacts/dashboard.html',
          },
          {
            kind: 'artifact',
            label: 'Architecture Spec',
            pathOrUrl: 'Artifacts/spec.md',
          },
          {
            kind: 'artifact',
            label: 'Preview Shot',
            pathOrUrl: 'Artifacts/shot.png',
          },
          {
            kind: 'artifact',
            label: 'Board PDF',
            pathOrUrl: 'Artifacts/board.pdf',
          },
          {
            kind: 'artifact',
            label: 'Raw JSON',
            pathOrUrl: 'Artifacts/data.json',
          },
          {
            kind: 'file',
            label: 'Source File',
            pathOrUrl: 'src/index.ts',
          },
          {
            kind: 'url',
            label: 'PR',
            pathOrUrl: 'https://github.com/glows777/Vela/pull/1388',
          },
          {
            kind: 'artifact',
            label: 'Traversal',
            pathOrUrl: '../secrets.html',
          },
          {
            kind: 'artifact',
            label: 'Absolute',
            pathOrUrl: '/etc/passwd.html',
          },
          {
            kind: 'artifact',
            label: 'Home',
            pathOrUrl: '~/notes.md',
          },
          {
            kind: 'artifact',
            label: 'Drive',
            pathOrUrl: 'C:\\temp\\bad.html',
          },
          {
            kind: 'artifact',
            label: 'URI',
            pathOrUrl: 'file:///tmp/bad.html',
          },
        ],
      }),
      makeProjectMessage('msg_t1', {
        target: 'thr_ui',
        author: { kind: 'thread', threadId: 'thr_ui', threadTitle: 'UI' },
        timestamp: 1_760_000_002_000,
        content: 'Updated dashboard deliverable.',
        attachedOutputs: [
          {
            kind: 'artifact',
            label: 'Dashboard v2',
            pathOrUrl: 'Artifacts/dashboard.html',
          },
        ],
      }),
    ]

    const discovered = discoverProjectMessageArtifacts(messages, {
      projectKey: 'apollo',
    })

    expect(
      discovered.map((item) => ({
        id: item.id,
        kind: item.kind,
        sourceKind: item.source.kind,
        version: item.version,
        versionCount: item.versionCount,
      })),
    ).toEqual([
      {
        id: 'inline:msg_c1:0',
        kind: 'html',
        sourceKind: 'inline',
        version: 1,
        versionCount: 1,
      },
      {
        id: 'inline:msg_c1:1',
        kind: 'jsx',
        sourceKind: 'inline',
        version: 1,
        versionCount: 1,
      },
      {
        id: 'inline:msg_c1:2',
        kind: 'mermaid',
        sourceKind: 'inline',
        version: 1,
        versionCount: 1,
      },
      {
        id: 'project-library:msg_c1:Artifacts/dashboard.html',
        kind: 'html',
        sourceKind: 'project-library',
        version: 1,
        versionCount: 2,
      },
      {
        id: 'project-library:msg_c1:Artifacts/spec.md',
        kind: 'markdown',
        sourceKind: 'project-library',
        version: 1,
        versionCount: 1,
      },
      {
        id: 'project-library:msg_c1:Artifacts/shot.png',
        kind: 'image',
        sourceKind: 'project-library',
        version: 1,
        versionCount: 1,
      },
      {
        id: 'project-library:msg_c1:Artifacts/board.pdf',
        kind: 'pdf',
        sourceKind: 'project-library',
        version: 1,
        versionCount: 1,
      },
      {
        id: 'project-library:msg_t1:Artifacts/dashboard.html',
        kind: 'html',
        sourceKind: 'project-library',
        version: 2,
        versionCount: 2,
      },
    ])

    const v2Dash = discovered.at(-1)!
    expect(v2Dash.source).toEqual({
      kind: 'project-library',
      projectKey: 'apollo',
      path: 'Artifacts/dashboard.html',
      mime: 'text/html; charset=utf-8',
      messageId: 'msg_t1',
      sourceThreadId: 'thr_ui',
    })
    expect(artifactFeedbackPath(v2Dash)).toBe('Artifacts/dashboard.html')
    expect(suggestedArtifactSaveName(v2Dash)).toBe('dashboard.html')
  })

  test('merges and deduplicates 2A dual-track Open Artifacts with ownership and anchor resolution', () => {
    const messages: ProjectMessage[] = [
      makeProjectMessage('msg_1', {
        timestamp: 1_760_000_001_000,
        content: 'Created pitch deck at open-artifacts://artifact/art_owned_1',
      }),
      makeProjectMessage('msg_2', {
        timestamp: 1_760_000_002_000,
        content: 'Follow-up summary ready.',
      }),
    ]
    const sessionMessages: Message[] = [
      {
        id: 'herdr_1',
        sessionId: 'proj-main',
        role: 'assistant',
        text: 'Opened http://127.0.0.1:4800/a/art_unowned_session',
        createdAt: '2026-12-30T10:00:00.000Z',
      },
    ]
    const oaCards: OpenArtifactsArtifactCard[] = [
      {
        id: 'art_owned_1',
        url: 'open-artifacts://artifact/art_owned_1',
        viewUrl: 'http://127.0.0.1:4800/a/art_owned_1',
        type: 'deck',
        title: 'Pitch Deck (Old)',
        root: '/work/deck',
        session: 'vela-proj-main',
        ownerHarness: 'vela',
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
      {
        id: 'art_owned_1',
        url: 'open-artifacts://artifact/art_owned_1',
        viewUrl: 'http://127.0.0.1:4800/a/art_owned_1',
        type: 'deck',
        title: 'Pitch Deck (Latest)',
        root: '/work/deck',
        session: 'vela-proj-main',
        ownerHarness: 'vela',
        updatedAt: '2026-12-30T10:05:00.000Z',
      },
      {
        id: 'art_native_2',
        url: 'open-artifacts://artifact/art_native_2',
        viewUrl: 'http://127.0.0.1:4800/a/art_native_2',
        type: 'canvas',
        title: 'Design Canvas',
        root: '/work/canvas',
        session: 'claude-sess-99',
        ownerHarness: 'claude-code',
        updatedAt: '2026-12-30T10:06:00.000Z',
      },
      {
        id: 'art_unowned_session',
        url: 'open-artifacts://artifact/art_unowned_session',
        viewUrl: 'http://127.0.0.1:4800/a/art_unowned_session',
        type: 'doc',
        title: 'Session Doc',
        root: '/work/doc',
        session: null,
        updatedAt: '2026-12-30T10:07:00.000Z',
      },
      {
        id: 'art_other_session',
        url: 'open-artifacts://artifact/art_other_session',
        viewUrl: 'http://127.0.0.1:4800/a/art_other_session',
        type: 'deck',
        title: 'Other Chat Deck',
        root: '/work/other',
        session: 'different-session',
        ownerHarness: 'vela',
        updatedAt: '2026-12-30T10:08:00.000Z',
      },
      {
        id: 'art_unrelated_unowned',
        url: 'open-artifacts://artifact/art_unrelated_unowned',
        viewUrl: 'http://127.0.0.1:4800/a/art_unrelated_unowned',
        type: 'doc',
        title: 'Unrelated',
        root: '/work/unrelated',
        session: null,
        updatedAt: '2026-12-30T10:09:00.000Z',
      },
    ]

    const items = discoverProjectMessageArtifacts(messages, {
      projectKey: 'apollo',
      openArtifacts: oaCards,
      openArtifactsSessionKey: 'vela-proj-main',
      openArtifactsNativeBinding: {
        harness: 'claude-code',
        sessionId: 'claude-sess-99',
      },
      sessionMessages,
    })

    expect(
      items.map((item) => ({
        id: item.id,
        title: item.title,
        messageId: item.messageId,
      })),
    ).toEqual([
      {
        id: 'oa:art_owned_1',
        title: 'Pitch Deck (Latest)',
        messageId: 'msg_1',
      },
      {
        id: 'oa:art_native_2',
        title: 'Design Canvas',
        messageId: 'msg_2',
      },
      {
        id: 'oa:art_unowned_session',
        title: 'Session Doc',
        messageId: 'msg_2',
      },
    ])

    // Unattached / remote callers without sessionKey or nativeBinding skip Open Artifacts cleanly
    const unattached = discoverProjectMessageArtifacts(messages, {
      projectKey: '@remote/apollo',
      openArtifacts: oaCards,
      sessionMessages,
    })
    expect(unattached).toEqual([])

    // normalizeSafeLibraryRelativePath rejects all C0 and DEL control characters
    for (const bad of [
      'Artifacts/a\x00b.html',
      'Artifacts/a\x01b.html',
      'Artifacts/a\nb.html',
      'Artifacts/a\rb.html',
      'Artifacts/a\tb.html',
      'Artifacts/a\x7fb.html',
    ]) {
      expect(normalizeSafeLibraryRelativePath(bad)).toBeNull()
    }
  })

  test('buildProjectLibraryArtifactItem maps previewable LibraryNodes and returns null for folders, broken entries, unsafe paths, and non-previewable files', () => {
    expect(detectProjectLibraryPreviewKind('Artifacts/app.tsx')).toBe('jsx')
    expect(detectProjectLibraryPreviewKind('Artifacts/flow.mmd')).toBe(
      'mermaid',
    )
    expect(detectProjectLibraryPreviewKind('Artifacts/data.json')).toBeNull()
    expect(detectProjectLibraryPreviewKind('Artifacts/archive.zip')).toBe(
      'archive',
    )

    const htmlItem = buildProjectLibraryArtifactItem('@mbp/apollo', {
      path: 'Artifacts/demo.html',
      name: 'demo.html',
      kind: 'file',
      sizeBytes: 512,
      updatedAt: 1_760_000_000_000,
      mimeType: 'text/html',
      sourceThreadId: 'thr_1',
    })
    expect(htmlItem).toMatchObject({
      id: 'project-library:@mbp/apollo:Artifacts/demo.html',
      kind: 'html',
      title: 'demo.html',
      version: 1,
      versionCount: 1,
      source: {
        kind: 'project-library',
        projectKey: '@mbp/apollo',
        path: 'Artifacts/demo.html',
        sourceThreadId: 'thr_1',
      },
    })

    const linkedPrefixed = buildProjectLibraryArtifactItem('apollo', {
      path: '@linked/lf1/diagrams/flow.svg',
      name: 'flow.svg',
      kind: 'file',
      sizeBytes: 120,
      updatedAt: 1_760_000_000_000,
      linkedFolderId: 'lf1',
    })
    expect(linkedPrefixed?.source).toEqual({
      kind: 'project-library',
      projectKey: 'apollo',
      path: '@linked/lf1/diagrams/flow.svg',
      mime: 'image/svg+xml',
    })

    const linkedRelative = buildProjectLibraryArtifactItem('apollo', {
      path: 'diagrams/flow.svg',
      name: 'flow.svg',
      kind: 'file',
      sizeBytes: 120,
      updatedAt: 1_760_000_000_000,
      linkedFolderId: 'lf1',
    })
    expect(linkedRelative?.source).toMatchObject({
      kind: 'project-library',
      linkedFolderId: 'lf1',
    })

    for (const badNode of [
      {
        path: 'Artifacts',
        name: 'Artifacts',
        kind: 'directory',
        sizeBytes: 0,
        updatedAt: 0,
      },
      {
        path: '@linked/lf1',
        name: 'Docs',
        kind: 'linked_folder',
        sizeBytes: 0,
        updatedAt: 0,
      },
      {
        path: 'Artifacts/broken.html',
        name: 'broken.html',
        kind: 'file',
        sizeBytes: 0,
        updatedAt: 0,
        broken: true,
      },
      {
        path: '../escape.html',
        name: 'escape.html',
        kind: 'file',
        sizeBytes: 10,
        updatedAt: 0,
      },
      {
        path: 'src/app.ts',
        name: 'app.ts',
        kind: 'file',
        sizeBytes: 200,
        updatedAt: 0,
      },
      {
        path: 'data/raw.bin',
        name: 'raw.bin',
        kind: 'file',
        sizeBytes: 200,
        updatedAt: 0,
      },
    ] satisfies LibraryNode[]) {
      expect(buildProjectLibraryArtifactItem('apollo', badNode)).toBeNull()
    }
  })
})

describe('Project Library artifact loading, sandbox registration, and error handling', () => {
  test('loads real ProjectLibraryService HTML, TSX, Markdown, and base64 PNG/PDF files and registers them cleanly into vela-artifact://', async () => {
    const agentDir = makeTempDir('vela-lib-art-agent-')
    const linkedHostDir = makeTempDir('vela-lib-linked-')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })

    const proj = await store.createProject({ name: 'Atlas', slug: 'atlas' })
    await libraryService.registerArtifact(proj.slug, {
      relativePath: 'preview.html',
      content: SAMPLE_HTML_DOC,
      sourceThreadId: 'thr_1',
    })
    await libraryService.registerArtifact(proj.slug, {
      relativePath: 'widget.tsx',
      content: SAMPLE_TSX_COMPONENT,
      sourceThreadId: 'thr_1',
    })
    await libraryService.registerArtifact(proj.slug, {
      relativePath: 'notes.md',
      content: '# Release Notes\n\nAll checks green.',
      sourceThreadId: 'thr_1',
    })
    const pngBytes = Buffer.from(SAMPLE_PNG_BASE64, 'base64')
    await libraryService.registerArtifact(proj.slug, {
      relativePath: 'shot.png',
      content: pngBytes,
      sourceThreadId: 'thr_1',
    })
    mkdirSync(join(linkedHostDir, 'docs'), { recursive: true })
    writeFileSync(
      join(linkedHostDir, 'docs', 'deck.pdf'),
      '%PDF-1.4\n%%EOF\n',
      'utf8',
    )
    const linked = await libraryService.linkLocalFolder(proj.slug, {
      hostPath: linkedHostDir,
      name: 'ExternalDocs',
    })

    const readFromService: ProjectLibraryFileReader = async (
      projectKey,
      targetPath,
      opts,
    ) => libraryService.readFile(projectKey, targetPath, opts)

    const registry = createArtifactRegistry({ maxEntries: 16 })
    const handler = createArtifactRequestHandler(registry, {
      async readAsset() {
        throw new Error('unused')
      },
    })
    cleanupCallbacks.push(() => registry.dispose())

    const loadItem = async (node: LibraryNode) => {
      const item = buildProjectLibraryArtifactItem(proj.slug, node)!
      const loaded = await loadProjectLibraryArtifactContent(
        item.source as Extract<
          SessionArtifactItem['source'],
          { kind: 'project-library' }
        >,
        item.kind,
        readFromService,
      )
      return { item, loaded }
    }

    // 1. HTML -> registered inline & bridge-injected by vela-artifact://
    const { item: htmlItem, loaded: htmlLoaded } = await loadItem({
      path: 'Artifacts/preview.html',
      name: 'preview.html',
      kind: 'file',
      sizeBytes: SAMPLE_HTML_DOC.length,
      updatedAt: Date.now(),
    })
    expect(htmlLoaded).toMatchObject({
      encoding: 'utf8',
      text: SAMPLE_HTML_DOC,
    })
    const htmlHandle = (await dispatchArtifactsRequest(
      {
        method: 'register',
        input: buildProjectLibraryRegisterInput(
          'project:atlas',
          htmlItem,
          htmlLoaded,
        )!,
      },
      { registry },
    )) as ArtifactSessionHandle
    const htmlRes = await handler({ method: 'GET', url: htmlHandle.url })
    expect(htmlRes.status).toBe(200)
    expect(await htmlRes.text()).toContain('Launch Metrics')

    // 2. TSX (library-content returns text/tsx -> normalized to safe MIME & transpiled!)
    const { item: tsxItem, loaded: tsxLoaded } = await loadItem({
      path: 'Artifacts/widget.tsx',
      name: 'widget.tsx',
      kind: 'file',
      sizeBytes: SAMPLE_TSX_COMPONENT.length,
      updatedAt: Date.now(),
    })
    const tsxReg = buildProjectLibraryRegisterInput(
      'project:atlas',
      tsxItem,
      tsxLoaded,
    )!
    expect(tsxReg.source).toMatchObject({ kind: 'inline', language: 'tsx' })
    const tsxHandle = (await dispatchArtifactsRequest(
      { method: 'register', input: tsxReg },
      { registry },
    )) as ArtifactSessionHandle
    const tsxRes = await handler({ method: 'GET', url: tsxHandle.url })
    expect(tsxRes.status).toBe(200)
    expect(tsxRes.headers.get('content-type')).toBe('text/html; charset=utf-8')

    // 3. Markdown -> unframed, saveArtifactItem saves UTF-8 text cleanly
    const { item: mdItem, loaded: mdLoaded } = await loadItem({
      path: 'Artifacts/notes.md',
      name: 'notes.md',
      kind: 'file',
      sizeBytes: 36,
      updatedAt: Date.now(),
    })
    expect(
      buildProjectLibraryRegisterInput('project:atlas', mdItem, mdLoaded),
    ).toBeNull()
    const savedCalls: unknown[] = []
    const saveRes = await saveArtifactItem({
      bridge: {
        register: async () => {
          throw new Error('should not register markdown')
        },
        revoke: async () => true,
        saveFile: async (input) => {
          savedCalls.push(input)
          return { saved: true, path: '/tmp/notes.md' }
        },
      },
      scope: 'project:atlas',
      item: mdItem,
      activeHandle: null,
      resolveSourceText: async () =>
        mdLoaded.encoding === 'utf8' ? mdLoaded.text : '',
    })
    expect(saveRes.saved).toBe(true)
    expect(savedCalls[0]).toMatchObject({
      text: '# Release Notes\n\nAll checks green.',
      mime: 'text/markdown; charset=utf-8',
    })

    // 4. Base64 PNG image -> registered via inline-binary & served verbatim
    const { item: pngItem, loaded: pngLoaded } = await loadItem({
      path: 'Artifacts/shot.png',
      name: 'shot.png',
      kind: 'file',
      sizeBytes: pngBytes.byteLength,
      updatedAt: Date.now(),
    })
    expect(pngLoaded).toMatchObject({
      encoding: 'base64',
      dataBase64: SAMPLE_PNG_BASE64,
      mime: 'image/png',
    })
    const pngHandle = (await dispatchArtifactsRequest(
      {
        method: 'register',
        input: buildProjectLibraryRegisterInput(
          'project:atlas',
          pngItem,
          pngLoaded,
        )!,
      },
      { registry },
    )) as ArtifactSessionHandle
    const pngRes = await handler({ method: 'GET', url: pngHandle.url })
    expect(pngRes.status).toBe(200)
    expect(Buffer.from(await pngRes.arrayBuffer()).toString('base64')).toBe(
      SAMPLE_PNG_BASE64,
    )

    // 5. Linked folder PDF (@linked/<id>/...) -> reads without dual linkedFolderId error & serves PDF
    const { item: pdfItem, loaded: pdfLoaded } = await loadItem({
      path: `@linked/${linked.id}/docs/deck.pdf`,
      name: 'deck.pdf',
      kind: 'file',
      sizeBytes: 16,
      updatedAt: Date.now(),
      linkedFolderId: linked.id,
    })
    const pdfHandle = (await dispatchArtifactsRequest(
      {
        method: 'register',
        input: buildProjectLibraryRegisterInput(
          'project:atlas',
          pdfItem,
          pdfLoaded,
        )!,
      },
      { registry },
    )) as ArtifactSessionHandle
    const pdfRes = await handler({ method: 'GET', url: pdfHandle.url })
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf')
    expect(Buffer.from(await pdfRes.arrayBuffer()).toString('utf8')).toBe(
      '%PDF-1.4\n%%EOF\n',
    )
  })

  test('concatenates non-3-aligned multi-chunk base64 images cleanly and surfaces size-limit & malformed errors loudly', async () => {
    const rawPng = Buffer.from(SAMPLE_PNG_BASE64, 'base64')
    const chunkSlices = [
      rawPng.subarray(0, 7),
      rawPng.subarray(7, 17),
      rawPng.subarray(17),
    ]
    let calls = 0
    const multiChunkReader: ProjectLibraryFileReader = async (
      _projectKey,
      targetPath,
      opts,
    ): Promise<LibraryReadFileResult> => {
      const idx = calls++
      const slice = chunkSlices[idx]!
      const offset = opts?.offset ?? 0
      const nextOffset = offset + slice.byteLength
      const hasMore = idx < chunkSlices.length - 1
      return {
        path: targetPath,
        name: 'multi.png',
        source: 'managed',
        mimeType: 'image/png',
        isBinary: true,
        encoding: 'base64',
        content: slice.toString('base64'),
        offset,
        bytesRead: slice.byteLength,
        totalBytes: rawPng.byteLength,
        nextOffset,
        hasMore,
        truncated: hasMore,
        updatedAt: Date.now(),
      }
    }

    const loaded = await loadProjectLibraryArtifactContent(
      {
        kind: 'project-library',
        projectKey: '@remote/apollo',
        path: 'Artifacts/multi.png',
        mime: 'image/png',
      },
      'image',
      multiChunkReader,
    )
    expect(calls).toBe(3)
    expect(loaded).toEqual({
      encoding: 'base64',
      dataBase64: SAMPLE_PNG_BASE64,
      mime: 'image/png',
      totalBytes: rawPng.byteLength,
    })

    // Oversized file (> ARTIFACT_MAX_BYTES) fails immediately on first chunk
    let oversizeCalls = 0
    await expect(
      loadProjectLibraryArtifactContent(
        {
          kind: 'project-library',
          projectKey: 'apollo',
          path: 'Artifacts/huge.png',
        },
        'image',
        async () => {
          oversizeCalls++
          return {
            path: 'Artifacts/huge.png',
            name: 'huge.png',
            source: 'managed',
            mimeType: 'image/png',
            isBinary: true,
            encoding: 'base64',
            content: 'AAAA',
            offset: 0,
            bytesRead: 3,
            totalBytes: ARTIFACT_MAX_BYTES + 1,
            nextOffset: 3,
            hasMore: true,
            truncated: true,
            updatedAt: Date.now(),
          }
        },
      ),
    ).rejects.toThrow(/exceeds the .* preview limit/i)
    expect(oversizeCalls).toBe(1)

    // Stalled pagination fails loudly instead of looping forever
    await expect(
      loadProjectLibraryArtifactContent(
        {
          kind: 'project-library',
          projectKey: 'apollo',
          path: 'Artifacts/stalled.md',
        },
        'markdown',
        async () => ({
          path: 'Artifacts/stalled.md',
          name: 'stalled.md',
          source: 'managed',
          mimeType: 'text/markdown',
          isBinary: false,
          encoding: 'utf8',
          content: 'part',
          offset: 0,
          bytesRead: 4,
          totalBytes: 10,
          nextOffset: 0,
          hasMore: true,
          truncated: true,
          updatedAt: Date.now(),
        }),
      ),
    ).rejects.toThrow(/Failed to advance/i)

    // Binary file masquerading as HTML & empty binary image fail loudly
    const htmlItem = buildProjectLibraryArtifactItem('apollo', {
      path: 'Artifacts/corrupt.html',
      name: 'corrupt.html',
      kind: 'file',
      sizeBytes: 10,
      updatedAt: 0,
    })!
    expect(() =>
      buildProjectLibraryRegisterInput('project:apollo', htmlItem, {
        encoding: 'base64',
        dataBase64: SAMPLE_PNG_BASE64,
        mime: 'application/octet-stream',
        totalBytes: 10,
      }),
    ).toThrow(/Cannot preview binary Project Library file/i)

    const emptyImg = buildProjectLibraryArtifactItem('apollo', {
      path: 'Artifacts/empty.png',
      name: 'empty.png',
      kind: 'file',
      sizeBytes: 0,
      updatedAt: 0,
    })!
    expect(() =>
      buildProjectLibraryRegisterInput('project:apollo', emptyImg, {
        encoding: 'base64',
        dataBase64: '',
        mime: 'image/png',
        totalBytes: 0,
      }),
    ).toThrow(/empty or cannot be previewed/i)

    // Mismatched or parameterized reported MIME falls back to safe extension MIME; ?/# entryPath throws loudly
    const mismatchedMimeReg = buildProjectLibraryRegisterInput(
      'project:apollo',
      emptyImg,
      {
        encoding: 'base64',
        dataBase64: SAMPLE_PNG_BASE64,
        mime: 'image/jpeg',
        totalBytes: 68,
      },
    )
    expect(mismatchedMimeReg?.source).toMatchObject({
      kind: 'inline-binary',
      entryPath: 'empty.png',
      mime: 'image/png',
    })
    const querySmuggleItem: SessionArtifactItem = {
      ...emptyImg,
      source: {
        kind: 'project-library',
        projectKey: 'apollo',
        path: 'Artifacts/photo.png?x=.html',
      },
    }
    expect(() =>
      buildProjectLibraryRegisterInput('project:apollo', querySmuggleItem, {
        encoding: 'base64',
        dataBase64: SAMPLE_PNG_BASE64,
        mime: 'image/png',
        totalBytes: 68,
      }),
    ).toThrow(/query or fragment/i)

    // Invalid PDF bytes without %PDF- header fail loudly instead of opening a dead viewer;
    // valid PDFs (including leading preamble within 1024 bytes) and local revealPath pass cleanly.
    const pdfItem = buildProjectLibraryArtifactItem(
      'apollo',
      {
        kind: 'file',
        path: 'Artifacts/brief.pdf',
        name: 'brief.pdf',
        sizeBytes: 128,
        updatedAt: Date.now(),
        source: 'managed',
        mimeType: 'application/pdf',
      },
      '/Users/dev/.vela/projects/apollo/library/Artifacts/brief.pdf',
    )!
    expect(pdfItem.source).toMatchObject({
      kind: 'project-library',
      revealPath:
        '/Users/dev/.vela/projects/apollo/library/Artifacts/brief.pdf',
    })
    expect(() =>
      buildProjectLibraryRegisterInput('project:apollo', pdfItem, {
        encoding: 'base64',
        dataBase64: Buffer.from('plain text masquerading as pdf').toString(
          'base64',
        ),
        mime: 'application/pdf',
        totalBytes: 30,
      }),
    ).toThrow(/valid PDF header/i)
    const preamblePdfReg = buildProjectLibraryRegisterInput(
      'project:apollo',
      pdfItem,
      {
        encoding: 'base64',
        dataBase64: Buffer.from('\uFEFF%PDF-1.7\n%%EOF\n').toString('base64'),
        mime: 'application/pdf',
        totalBytes: 18,
      },
    )
    expect(preamblePdfReg?.source).toMatchObject({
      kind: 'inline-binary',
      entryPath: 'brief.pdf',
      mime: 'application/pdf',
    })

    // useArtifactStageData renders cleanly with a project-library active artifact
    function StageProbe({ item }: { item: SessionArtifactItem }) {
      const stage = useArtifactStageData({
        scope: 'project:apollo',
        active: item,
        mode: 'preview',
        reloadNonce: 0,
        readLibraryFile: multiChunkReader,
      })
      return createElement(
        'div',
        { 'data-has-handle': String(Boolean(stage.handle)) },
        stage.sourceText,
      )
    }
    expect(
      renderToStaticMarkup(createElement(StageProbe, { item: htmlItem })),
    ).toContain('data-has-handle="false"')
  })
})
