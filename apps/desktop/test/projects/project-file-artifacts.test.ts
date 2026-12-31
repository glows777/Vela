import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { dispatchArtifactsRequest } from '../../src/main/artifacts/dispatch.ts'
import { createArtifactRequestHandler } from '../../src/main/artifacts/handler.ts'
import { openZipArchive } from '../../src/main/artifacts/office-zip-preview.ts'
import { createArtifactRegistry } from '../../src/main/artifacts/registry.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  SessionArtifactsContext,
  type SessionArtifactsContextValue,
} from '../../src/renderer/artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../../src/renderer/artifacts/artifact-types.ts'
import {
  buildProjectLibraryRegisterInput,
  loadProjectLibraryArtifactContent,
  type ProjectLibraryFileReader,
} from '../../src/renderer/artifacts/project-library-loader.ts'
import {
  buildProjectLibraryArtifactItem,
  detectProjectLibraryPreviewKind,
  discoverProjectMessageArtifacts,
  resolveProjectLibraryPathFromHostPath,
} from '../../src/renderer/artifacts/project-message-artifacts.ts'
import { ProjectAttachedOutputs } from '../../src/renderer/projects/project-attached-outputs.tsx'
import { openAttachedOutput } from '../../src/renderer/projects/project-message-helpers.ts'
import { listProjectLibraryTree } from '../../src/renderer/projects/projects-resources-actions.ts'
import {
  getProjectsStoreSnapshot,
  resetProjectsStoreForTest,
  syncProjectLibraryScope,
  updateProjectsStoreState,
} from '../../src/renderer/projects/projects-store.ts'
import {
  ARTIFACT_MAX_BYTES,
  type ArtifactSessionHandle,
  isAllowedInlineBinaryArtifactMime,
  resolveInlineBinaryArtifactKind,
} from '../../src/shared/artifacts.ts'
import type { ProjectMessage } from '../../src/shared/projects.ts'
import {
  makeMinimalDocx,
  makeMinimalPptx,
  makeMinimalXlsx,
  makeMinimalZip,
} from '../fixtures/office-zip-fixtures.ts'

const scratchDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

const makeProjectMessage = (
  id: string,
  overrides: Partial<ProjectMessage> = {},
): ProjectMessage => ({
  projectSlug: 'vela-leader',
  timestamp: 1_760_000_000_000,
  target: 'channel',
  author: { kind: 'coordinator' },
  content: 'Summary ready.',
  ...overrides,
  id,
})

const makeSampleXlsx = () => makeMinimalXlsx('Summary', 'Metric', 'Parity22')
const makeSampleDocx = () => makeMinimalDocx('Project Parity Proposal')
const makeSamplePptx = () => makeMinimalPptx('Q1 Deck Slide One')
const makeSampleZip = () =>
  makeMinimalZip('notes/readme.txt', 'Archive inspection content')

const makeArtifactsContext = (
  items: readonly SessionArtifactItem[],
): SessionArtifactsContextValue => ({
  scope: 'project-main:vela-leader',
  isLocalWorkspace: true,
  artifacts: items,
  activeArtifactId: items.at(-1)?.id ?? null,
  panelOpen: false,
  findInlineArtifact: () => undefined,
  workspaceArtifactsForMessage: (mid) =>
    items.filter((a) => a.messageId === mid && !a.inlineBlockCard),
  openArtifact: () => undefined,
  selectArtifact: () => undefined,
  closeArtifacts: () => undefined,
  sendFeedbackToChat: () => 'sent',
})

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Project-scoped previewable file attachedOutputs discovery & deduplication', () => {
  test('promotes previewable kind=file outputs inside linkedFolders, libraryRoot, repos, and worktreePath and deduplicates them from ProjectAttachedOutputs', () => {
    const msg = makeProjectMessage('msg_docs', {
      target: 'thr_docs',
      author: {
        kind: 'thread',
        threadId: 'thr_docs',
        threadTitle: 'Docs Reorganization',
      },
      attachedOutputs: [
        {
          kind: 'file',
          label: 'direction/README.md',
          pathOrUrl:
            '/Users/dev/vela-leader/claude context/direction/README.md',
        },
        {
          kind: 'file',
          label: 'Library Spec',
          pathOrUrl:
            '/Users/dev/.vela/projects/vela-leader/library/Artifacts/spec.md',
        },
        {
          kind: 'file',
          label: 'Relative Library Brief',
          pathOrUrl: 'Artifacts/brief.pdf',
        },
        {
          kind: 'file',
          label: 'Repo Architecture',
          pathOrUrl: '/Users/dev/vela-leader/Vela/docs/arch.md',
        },
        {
          kind: 'file',
          label: 'Worktree Report',
          pathOrUrl: '/Users/dev/.vela/worktrees/wt-1/reports/metrics.xlsx',
        },
        {
          kind: 'file',
          label: 'Library Nested Dir',
          pathOrUrl:
            '/Users/dev/.vela/projects/vela-leader/library/library/report.pdf',
        },
        {
          kind: 'file',
          label: 'Non-previewable TS',
          pathOrUrl: '/Users/dev/vela-leader/Vela/src/index.ts',
        },
        {
          kind: 'file',
          label: 'Repo TSX Source',
          pathOrUrl:
            '/Users/dev/vela-leader/Vela/apps/desktop/src/project-message-stream.tsx',
        },
        {
          kind: 'file',
          label: 'Uploaded Herdr Photo',
          pathOrUrl:
            '/Users/dev/.local/state/herdr-core/default/files/t1/shot.png',
        },
        {
          kind: 'url',
          label: 'PR #1451',
          pathOrUrl: 'https://github.com/glows777/Vela/pull/1451',
        },
      ],
    })

    const discovered = discoverProjectMessageArtifacts([msg], {
      projectKey: 'vela-leader',
      libraryRootPath: '/Users/dev/.vela/projects/vela-leader/library',
      linkedFolders: [
        {
          id: 'lf_ctx',
          hostPath: '/Users/dev/vela-leader/claude context',
        },
      ],
      repos: [
        {
          id: 'repo_vela',
          path: '/Users/dev/vela-leader/Vela',
          machine: null,
        },
      ],
      worktreePath: '/Users/dev/.vela/worktrees/wt-1',
      workspaceTarget: { kind: 'herdr', address: 't-wt-1' },
      workspaceCwd: '/Users/dev/.vela/worktrees/wt-1',
      workspaceScopes: [
        {
          rootPath: '/Users/dev/vela-leader/Vela',
          target: { kind: 'herdr', address: 't-repo-main' },
          machine: null,
        },
      ],
    })

    expect(
      discovered.map((item) => ({
        title: item.title,
        kind: item.kind,
        sourceKind: item.source.kind,
        path:
          item.source.kind === 'project-library' ||
          item.source.kind === 'workspace'
            ? item.source.path
            : null,
      })),
    ).toEqual([
      {
        title: 'direction/README.md',
        kind: 'markdown',
        sourceKind: 'project-library',
        path: '@linked/lf_ctx/direction/README.md',
      },
      {
        title: 'Library Spec',
        kind: 'markdown',
        sourceKind: 'project-library',
        path: 'Artifacts/spec.md',
      },
      {
        title: 'Relative Library Brief',
        kind: 'pdf',
        sourceKind: 'project-library',
        path: 'Artifacts/brief.pdf',
      },
      {
        title: 'Repo Architecture',
        kind: 'markdown',
        sourceKind: 'workspace',
        path: 'docs/arch.md',
      },
      {
        title: 'Worktree Report',
        kind: 'spreadsheet',
        sourceKind: 'workspace',
        path: 'reports/metrics.xlsx',
      },
      {
        title: 'Library Nested Dir',
        kind: 'pdf',
        sourceKind: 'project-library',
        path: 'library/report.pdf',
      },
    ])

    // Local promoted artifacts carry revealPath so <ArtifactsPanel /> keeps Reveal in Finder accessible
    const linkedItem = discovered[0]!
    expect(linkedItem.source).toMatchObject({
      kind: 'project-library',
      revealPath: '/Users/dev/vela-leader/claude context/direction/README.md',
    })
    const repoItem = discovered[3]!
    expect(repoItem.source).toMatchObject({
      kind: 'workspace',
      target: { kind: 'herdr', address: 't-repo-main' },
      path: 'docs/arch.md',
      revealPath: '/Users/dev/vela-leader/Vela/docs/arch.md',
    })

    // ProjectAttachedOutputs deduplicates BOTH promoted project-library AND promoted workspace file outputs
    const markup = renderToStaticMarkup(
      createElement(
        SessionArtifactsContext.Provider,
        { value: makeArtifactsContext(discovered) },
        createElement(ProjectAttachedOutputs, {
          messageId: 'msg_docs',
          outputs: msg.attachedOutputs!,
          sourceThreadId: 'thr_docs',
          terminalAddress: 't-wt-1',
        }),
      ),
    )

    expect(markup).not.toContain('direction/README.md')
    expect(markup).not.toContain('Library Spec')
    expect(markup).not.toContain('Relative Library Brief')
    expect(markup).not.toContain('Repo Architecture')
    expect(markup).not.toContain('Worktree Report')
    // Non-promoted outputs remain intact (including repo .tsx source code)
    expect(markup).toContain('Non-previewable TS')
    expect(markup).toContain('Repo TSX Source')
    expect(markup).toContain('PR #1451')
    expect(markup).toContain('data-project-attached-images="true"')

    // Literal managed subdirectory named `library/` is never stripped from absolute host paths
    expect(
      resolveProjectLibraryPathFromHostPath(
        '/project/library/library/report.pdf',
        { libraryRootPath: '/project/library' },
      ),
    ).toEqual({
      libraryPath: 'library/report.pdf',
      hostPath: '/project/library/library/report.pdf',
    })
  })

  test('filtered listProjectLibraryTree preserves authoritative linked-folder scope in projects store', async () => {
    resetProjectsStoreForTest()
    const g = globalThis as unknown as {
      window?: { vela?: { projects?: Record<string, unknown> } }
    }
    const prevWindow = g.window
    const unfilteredTree = {
      rootPath: '/Users/dev/.vela/projects/vela-leader/library',
      totalFiles: 1,
      totalFolders: 1,
      linkedFolderCount: 1,
      brokenLinkedFolders: 0,
      nodes: [
        {
          kind: 'linked_folder' as const,
          path: '@linked/lf_docs',
          name: 'docs',
          sizeBytes: 120,
          updatedAt: 1,
          linkedFolderId: 'lf_docs',
          linkedHostPath: '/Users/dev/docs',
          readOnly: true,
          broken: false,
        },
      ],
    }
    const filteredImagesTree = {
      ...unfilteredTree,
      totalFiles: 0,
      nodes: [],
    }
    g.window = {
      vela: {
        projects: {
          library: async (input: { type?: string }) =>
            input.type === 'images' ? filteredImagesTree : unfilteredTree,
        },
      },
    }
    try {
      updateProjectsStoreState((prev) => ({
        ...prev,
        detailsByKey: {
          ...prev.detailsByKey,
          'vela-leader': {
            project: {} as never,
            instructions: '',
            threads: [],
            pendingProposals: [],
            pendingP2PApprovals: [],
            p2pGrants: [],
            todosByThreadId: {},
            loadedAt: 1,
            loading: false,
            error: null,
          },
        },
      }))
      syncProjectLibraryScope('vela-leader', unfilteredTree)
      const expectedLinked = [
        {
          id: 'lf_docs',
          name: 'docs',
          hostPath: '/Users/dev/docs',
          addedAt: 1,
        },
      ]
      expect(
        getProjectsStoreSnapshot().detailsByKey['vela-leader']?.linkedFolders,
      ).toEqual(expectedLinked)

      await listProjectLibraryTree('vela-leader', { type: 'images' })
      // Filtered tree MUST NOT wipe linkedFolders cached from the unfiltered tree
      expect(
        getProjectsStoreSnapshot().detailsByKey['vela-leader']?.linkedFolders,
      ).toEqual(expectedLinked)
    } finally {
      g.window = prevWindow
      resetProjectsStoreForTest()
    }
  })

  test('strictly rejects out-of-project paths, prefix confusion (/foo/bar-evil), traversal (..), broken linked folders, human messages, and machine mismatches', () => {
    const humanMsg = makeProjectMessage('msg_human', {
      author: { kind: 'human' },
      attachedOutputs: [
        {
          kind: 'file',
          label: 'Human Doc',
          pathOrUrl: '/foo/bar/spec.md',
        },
        {
          kind: 'file',
          label: 'Human Photo',
          pathOrUrl: '/foo/bar/photo.png',
        },
      ],
    })

    const evilAgentMsg = makeProjectMessage('msg_evil', {
      attachedOutputs: [
        { kind: 'file', label: 'Etc Passwd', pathOrUrl: '/etc/passwd' },
        { kind: 'file', label: 'Etc Md', pathOrUrl: '/etc/passwd.md' },
        {
          kind: 'file',
          label: 'Other User Secret',
          pathOrUrl: '/Users/other/secret.md',
        },
        {
          kind: 'file',
          label: 'Linked Prefix Confusion',
          pathOrUrl: '/foo/bar-evil/README.md',
        },
        {
          kind: 'file',
          label: 'Repo Prefix Confusion',
          pathOrUrl: '/work/repo-evil/docs.md',
        },
        {
          kind: 'file',
          label: 'Worktree Prefix Confusion',
          pathOrUrl: '/wt/th1-evil/spec.md',
        },
        {
          kind: 'file',
          label: 'Library Prefix Confusion',
          pathOrUrl: '/lib/root-evil/notes.md',
        },
        {
          kind: 'file',
          label: 'Linked Traversal',
          pathOrUrl: '/foo/bar/../secret.md',
        },
        {
          kind: 'file',
          label: 'Relative Traversal',
          pathOrUrl: '../outside.md',
        },
        {
          kind: 'file',
          label: 'Dot Git Escape',
          pathOrUrl: '/work/repo/.git/HEAD.md',
        },
        {
          kind: 'file',
          label: 'NUL Byte',
          pathOrUrl: '/foo/bar/a\0b.md',
        },
        {
          kind: 'file',
          label: 'Empty Segment',
          pathOrUrl: '/foo/bar//a.md',
        },
        {
          kind: 'file',
          label: 'Home Path',
          pathOrUrl: '~/secret.md',
        },
        {
          kind: 'file',
          label: 'Broken Linked Folder',
          pathOrUrl: '/broken/dir/a.md',
        },
        {
          kind: 'file',
          label: 'Remote SSH Repo Mismatch',
          pathOrUrl: '/srv/remote-repo/spec.md',
        },
      ],
    })

    const discovered = discoverProjectMessageArtifacts(
      [humanMsg, evilAgentMsg],
      {
        projectKey: 'apollo',
        libraryRootPath: '/lib/root',
        linkedFolders: [
          { id: 'lf_ok', hostPath: '/foo/bar' },
          { id: 'lf_broken', hostPath: '/broken/dir', broken: true },
          { id: 'lf_slash', hostPath: '/' },
        ],
        repos: [
          { id: 'r_local', path: '/work/repo', machine: null },
          { id: 'r_ssh', path: '/srv/remote-repo', machine: 'ssh-box' },
        ],
        worktreePath: '/wt/th1',
        workspaceTarget: { kind: 'herdr', address: 't-local' },
        workspaceCwd: '/work/repo',
        workspaceScopes: [
          {
            rootPath: '/wt/th1',
            target: { kind: 'herdr', address: 't-wt1' },
            machine: null,
          },
          {
            rootPath: '/srv/remote-repo',
            target: { kind: 'herdr', address: 't-local-wrong' },
            machine: null,
          },
        ],
      },
    )

    expect(discovered).toEqual([])
  })

  test('remote project linkedFolders promote all previewable formats without local revealPath, and openAttachedOutput safely routes linked-folder chip fallbacks', async () => {
    const msg = makeProjectMessage('msg_remote', {
      attachedOutputs: [
        {
          kind: 'file',
          label: 'Remote Deck',
          pathOrUrl: '/remote/docs/pitch.pptx',
        },
      ],
    })

    const discovered = discoverProjectMessageArtifacts([msg], {
      projectKey: '@mac-mini/apollo',
      isRemote: true,
      linkedFolders: [{ id: 'lf_remote', hostPath: '/remote/docs' }],
    })

    expect(discovered).toHaveLength(1)
    expect(discovered[0]!.kind).toBe('presentation')
    expect(discovered[0]!.source).toEqual({
      kind: 'project-library',
      projectKey: '@mac-mini/apollo',
      path: '@linked/lf_remote/pitch.pptx',
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      messageId: 'msg_remote',
    })

    const opened: string[] = []
    const err = await openAttachedOutput(msg.attachedOutputs![0]!, {
      isRemote: true,
      invalidUrlMessage: 'Invalid URL',
      invalidPathMessage: 'Invalid path',
      remoteFileUnavailableMessage: 'Remote unavailable',
      linkedFolders: [{ id: 'lf_remote', hostPath: '/remote/docs' }],
      onOpenArtifact: (out) => {
        opened.push(out.pathOrUrl)
      },
    })
    expect(err).toBeNull()
    expect(opened).toEqual(['@linked/lf_remote/pitch.pptx'])
  })
})

describe('Full 22-extension Project Library & Office/ZIP format parity', () => {
  test('detectProjectLibraryPreviewKind supports all 22 previewable extensions including xlsx/docx/pptx/zip', () => {
    expect(detectProjectLibraryPreviewKind('Artifacts/budget.xlsx')).toBe(
      'spreadsheet',
    )
    expect(detectProjectLibraryPreviewKind('Artifacts/proposal.docx')).toBe(
      'document',
    )
    expect(detectProjectLibraryPreviewKind('Artifacts/deck.pptx')).toBe(
      'presentation',
    )
    expect(detectProjectLibraryPreviewKind('Artifacts/bundle.zip')).toBe(
      'archive',
    )
    expect(detectProjectLibraryPreviewKind('Artifacts/raw.json')).toBeNull()
    expect(detectProjectLibraryPreviewKind('src/index.ts')).toBeNull()

    expect(
      isAllowedInlineBinaryArtifactMime(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ),
    ).toBe(true)
    expect(
      isAllowedInlineBinaryArtifactMime(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe(true)
    expect(
      isAllowedInlineBinaryArtifactMime(
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ),
    ).toBe(true)
    expect(isAllowedInlineBinaryArtifactMime('application/zip')).toBe(true)

    expect(
      resolveInlineBinaryArtifactKind(
        'budget.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ),
    ).toBe('spreadsheet')
    expect(
      resolveInlineBinaryArtifactKind(
        'proposal.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe('document')
    expect(
      resolveInlineBinaryArtifactKind(
        'deck.pptx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ),
    ).toBe('presentation')
    expect(
      resolveInlineBinaryArtifactKind('bundle.zip', 'application/zip'),
    ).toBe('archive')
  })

  test('loads xlsx/docx/pptx/zip from Project Library (managed + linked), registers via inline-binary, renders offline HTML with strict headers, and rejects invalid ZIP magic bytes', async () => {
    const homeDir = makeTempDir('vela-office-lib-home-')
    const linkedDir = makeTempDir('vela-office-lib-linked-')
    const store = new ProjectStore({ homeDir })
    const library = new ProjectLibraryService({ store })

    await store.createProject({
      name: 'Apollo',
      slug: 'apollo',
      repos: [],
    })
    const linked = await library.linkLocalFolder('apollo', {
      hostPath: linkedDir,
      name: 'Deliverables',
    })

    const fixtures = [
      {
        name: 'budget.xlsx',
        relPath: 'Artifacts/budget.xlsx',
        bytes: makeSampleXlsx(),
        expectedKind: 'spreadsheet' as const,
        expectedText: 'Parity22',
      },
      {
        name: 'proposal.docx',
        relPath: 'Artifacts/proposal.docx',
        bytes: makeSampleDocx(),
        expectedKind: 'document' as const,
        expectedText: 'Project Parity Proposal',
      },
      {
        name: 'deck.pptx',
        relPath: `@linked/${linked.id}/deck.pptx`,
        diskPath: join(linkedDir, 'deck.pptx'),
        bytes: makeSamplePptx(),
        expectedKind: 'presentation' as const,
        expectedText: 'Q1 Deck Slide One',
      },
      {
        name: 'bundle.zip',
        relPath: 'Artifacts/bundle.zip',
        bytes: makeSampleZip(),
        expectedKind: 'archive' as const,
        expectedText: 'Archive inspection content',
      },
    ]

    for (const fx of fixtures) {
      if (fx.diskPath) {
        mkdirSync(linkedDir, { recursive: true })
        writeFileSync(fx.diskPath, fx.bytes)
      } else {
        await library.writeFile('apollo', {
          relativePath: fx.relPath,
          content: fx.bytes,
        })
      }
    }

    const reader: ProjectLibraryFileReader = async (_key, targetPath, opts) =>
      library.readFile('apollo', targetPath, opts)

    const registry = createArtifactRegistry({ maxEntries: 16 })
    const handler = createArtifactRequestHandler(registry, {
      async readAsset() {
        throw new Error('unused')
      },
    })

    try {
      for (const fx of fixtures) {
        const item = buildProjectLibraryArtifactItem('apollo', {
          path: fx.relPath,
          name: fx.name,
          kind: 'file',
          sizeBytes: fx.bytes.byteLength,
          updatedAt: Date.now(),
        })
        expect(item).not.toBeNull()
        expect(item!.kind).toBe(fx.expectedKind)

        const loaded = await loadProjectLibraryArtifactContent(
          item!.source as Extract<
            SessionArtifactItem['source'],
            { kind: 'project-library' }
          >,
          item!.kind,
          reader,
        )
        expect(loaded.encoding).toBe('base64')

        const registerInput = buildProjectLibraryRegisterInput(
          'project:apollo',
          item!,
          loaded,
        )
        expect(registerInput).not.toBeNull()
        expect(registerInput!.source.kind).toBe('inline-binary')

        const handle = (await dispatchArtifactsRequest(
          { method: 'register', input: registerInput },
          { registry },
        )) as ArtifactSessionHandle
        expect(handle.kind).toBe(fx.expectedKind)

        const res = await handler({ method: 'GET', url: handle.url })
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
        expect(res.headers.get('x-content-type-options')).toBe('nosniff')
        const csp = res.headers.get('content-security-policy') ?? ''
        expect(csp).toContain("default-src 'none'")
        expect(csp).toContain("connect-src 'none'")
        expect(csp).toContain("object-src 'none'")
        const html = await res.text()
        expect(html).toContain(fx.expectedText)
      }

      // Strict ZIP magic-byte enforcement: disguised HTML/text MUST be rejected in loader, registry, and openZipArchive
      const disguisedBytes = Buffer.from(
        '<html><script>alert(1)</script></html>',
        'utf8',
      )
      const fakeXlsx = buildProjectLibraryArtifactItem('apollo', {
        path: 'Artifacts/fake.xlsx',
        name: 'fake.xlsx',
        kind: 'file',
        sizeBytes: disguisedBytes.byteLength,
        updatedAt: Date.now(),
      })!
      expect(() =>
        buildProjectLibraryRegisterInput('project:apollo', fakeXlsx, {
          encoding: 'base64',
          dataBase64: disguisedBytes.toString('base64'),
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          totalBytes: disguisedBytes.byteLength,
        }),
      ).toThrow(/valid ZIP/i)

      await expect(
        dispatchArtifactsRequest(
          {
            method: 'register',
            input: {
              scope: 'project:apollo',
              source: {
                kind: 'inline-binary',
                id: 'fake-zip',
                entryPath: 'fake.zip',
                mime: 'application/zip',
              },
              dataBase64: disguisedBytes.toString('base64'),
            },
          },
          { registry },
        ),
      ).rejects.toThrow(/valid ZIP/i)

      // Polyglot bytes (HTML prefix + valid ZIP appended) rejected by openZipArchive magic check
      const polyglot = Buffer.concat([
        Buffer.from('<html>evil</html>', 'utf8'),
        Buffer.from(makeSampleZip()),
      ])
      expect(() => openZipArchive(polyglot)).toThrow(/ZIP magic/i)

      // Invalid raster image bytes disguised as PNG rejected strictly in inline-binary registration
      await expect(
        dispatchArtifactsRequest(
          {
            method: 'register',
            input: {
              scope: 'project:apollo',
              source: {
                kind: 'inline-binary',
                id: 'fake-png',
                entryPath: 'fake.png',
                mime: 'image/png',
              },
              dataBase64: disguisedBytes.toString('base64'),
            },
          },
          { registry },
        ),
      ).rejects.toThrow(/header does not match image\/png/i)

      // Oversized archive rejected at ARTIFACT_MAX_BYTES boundary
      await expect(
        loadProjectLibraryArtifactContent(
          {
            kind: 'project-library',
            projectKey: 'apollo',
            path: 'Artifacts/huge.xlsx',
          },
          'spreadsheet',
          async () => ({
            path: 'Artifacts/huge.xlsx',
            name: 'huge.xlsx',
            source: 'managed',
            mimeType:
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            isBinary: true,
            encoding: 'base64',
            content: 'UEsDBA==',
            offset: 0,
            bytesRead: 4,
            totalBytes: ARTIFACT_MAX_BYTES + 1,
            nextOffset: 4,
            hasMore: true,
            truncated: true,
            updatedAt: Date.now(),
          }),
        ),
      ).rejects.toThrow(/exceeds the .* preview limit/i)
    } finally {
      registry.dispose()
    }
  })
})
