import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertValidTreeOptions,
  isIgnoredLinkedEntry,
  validateLibraryManifest,
} from '../../src/main/projects/library-manifest.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  LIBRARY_ARTIFACTS_DIR,
  LIBRARY_MIN_READ_CHUNK_BYTES,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const chmodRestorePaths: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function makeEnv(maxFileBytes?: number) {
  const agentDir = makeTempDir('vela-lib-agent-')
  const store = new ProjectStore({ agentDir, env: {} })
  const library = new ProjectLibraryService({
    agentDir,
    env: {},
    store,
    ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
  })
  return { agentDir, store, library }
}

afterEach(() => {
  while (chmodRestorePaths.length > 0) {
    const p = chmodRestorePaths.pop()!
    try {
      chmodSync(p, 0o700)
    } catch {
      // ignore if already deleted
    }
  }
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ProjectLibraryService tree, mutations, linked folders, and chunked reads', () => {
  test('maps library/ 1:1 as a real directory tree with Artifacts/ pinned first, filtering, sorting, and provenance', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Library Tree' })

    // Fresh project always pins Artifacts/ first even when empty
    const initial = await library.listTree(proj.slug)
    expect(initial.nodes).toHaveLength(1)
    expect(initial.nodes[0]!.path).toBe(LIBRARY_ARTIFACTS_DIR)
    expect(initial.nodes[0]!.kind).toBe('directory')
    expect(initial.nodes[0]!.children).toEqual([])
    expect(initial.totalFiles).toBe(0)
    expect(initial.totalFolders).toBe(1)

    // Populate managed folders, Artifacts with provenance, and root files
    await library.createFolder(proj.slug, 'docs/specs/')
    await library.createFolder(proj.slug, 'assets')
    await library.createFolder(proj.slug, 'empty-folder')

    await library.writeFile(proj.slug, {
      relativePath: 'docs/specs/plan.md',
      content: '# Plan\nDetails here.',
    })
    await library.writeFile(proj.slug, {
      relativePath: 'docs/helper.ts',
      content: 'export const x = 42\n',
    })
    await library.writeFile(proj.slug, {
      relativePath: 'assets/logo.png',
      content: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    })
    await library.writeFile(proj.slug, {
      relativePath: 'zebra.txt',
      content: 'z'.repeat(100),
    })
    await library.writeFile(proj.slug, {
      relativePath: 'alpha.json',
      content: '{"ok":true}',
    })

    const artifact = await library.registerArtifact(proj.slug, {
      relativePath: 'audit/report.md',
      content: '# Audit\nAll green.',
      sourceThreadId: 'thr_audit_1',
      sourceThreadTitle: 'Security Audit',
      description: 'Weekly security audit output',
    })
    expect(artifact.path).toBe('Artifacts/audit/report.md')
    expect(artifact.sourceThreadId).toBe('thr_audit_1')
    expect(artifact.sourceThreadTitle).toBe('Security Audit')
    expect(artifact.description).toBe('Weekly security audit output')
    expect(artifact.createdAt).toBeGreaterThan(0)

    // Link an external local directory (never copied)
    const externalDir = makeTempDir('vela-ext-linked-')
    mkdirSync(join(externalDir, 'nested'), { recursive: true })
    writeFileSync(join(externalDir, 'guide.md'), '# External Guide\n')
    writeFileSync(join(externalDir, 'nested', 'app.py'), 'print("hi")\n')
    const linked = await library.linkLocalFolder(proj.slug, {
      hostPath: externalDir,
      name: 'beta-linked',
    })

    // Adjust timestamps deterministically for modifiedAt sorting verification
    const layout = store.layoutFor(proj.slug)
    utimesSync(
      join(layout.libraryDir, 'alpha.json'),
      1_700_000_100,
      1_700_000_100,
    )
    utimesSync(
      join(layout.libraryDir, 'zebra.txt'),
      1_700_000_500,
      1_700_000_500,
    )

    // Default listing: Artifacts pinned first, then user + linked folders asc, then root files asc
    const tree = await library.listTree(proj.slug)
    expect(tree.nodes.map((n) => n.name)).toEqual([
      'Artifacts',
      'assets',
      'beta-linked',
      'docs',
      'empty-folder',
      'alpha.json',
      'zebra.txt',
    ])
    expect(tree.linkedFolderCount).toBe(1)
    expect(tree.brokenLinkedFolders).toBe(0)

    // Verify provenance attached inside Artifacts/audit/report.md
    const artifactsNode = tree.nodes[0]!
    const auditDir = artifactsNode.children!.find((n) => n.name === 'audit')!
    const reportNode = auditDir.children![0]!
    expect(reportNode.path).toBe('Artifacts/audit/report.md')
    expect(reportNode.sourceThreadId).toBe('thr_audit_1')
    expect(reportNode.sourceThreadTitle).toBe('Security Audit')
    expect(reportNode.description).toBe('Weekly security audit output')

    // Verify linked folder metadata and nested read-only tree
    const linkedNode = tree.nodes.find((n) => n.kind === 'linked_folder')!
    expect(linkedNode.path).toBe(`@linked/${linked.id}`)
    expect(linkedNode.linkedHostPath).toBe(physicalPath(externalDir))
    expect(linkedNode.readOnly).toBe(true)
    expect(linkedNode.broken).toBe(false)
    expect(linkedNode.children!.map((c) => c.name)).toEqual([
      'nested',
      'guide.md',
    ])
    expect(linkedNode.children![0]!.children![0]!.path).toBe(
      `@linked/${linked.id}/nested/app.py`,
    )
    // Confirm linked folder was NEVER copied into library/
    expect(existsSync(join(layout.libraryDir, 'beta-linked'))).toBe(false)

    // Descending name sort STILL keeps Artifacts pinned first
    const descName = await library.listTree(proj.slug, {
      sortBy: 'name',
      sortDir: 'desc',
    })
    expect(descName.nodes.map((n) => n.name)).toEqual([
      'Artifacts',
      'empty-folder',
      'docs',
      'beta-linked',
      'assets',
      'zebra.txt',
      'alpha.json',
    ])

    // Sort by size desc and modifiedAt desc on root files
    const bySizeDesc = await library.listTree(proj.slug, {
      sortBy: 'size',
      sortDir: 'desc',
    })
    const rootFilesBySize = bySizeDesc.nodes.filter((n) => n.kind === 'file')
    expect(rootFilesBySize.map((n) => n.name)).toEqual([
      'zebra.txt',
      'alpha.json',
    ])
    const byModDesc = await library.listTree(proj.slug, {
      sortBy: 'modifiedAt',
      sortDir: 'desc',
    })
    const rootFilesByMod = byModDesc.nodes.filter((n) => n.kind === 'file')
    expect(rootFilesByMod.map((n) => n.name)).toEqual([
      'zebra.txt',
      'alpha.json',
    ])

    // Filter by each type category
    const onlyFolders = await library.listTree(proj.slug, {
      type: 'folders',
      sortBy: 'size',
      sortDir: 'desc',
    })
    expect(onlyFolders.totalFiles).toBe(0)
    expect(onlyFolders.nodes[0]!.name).toBe('Artifacts')
    expect(onlyFolders.nodes.every((n) => n.kind !== 'file')).toBe(true)
    // Folders keep their real subtree byte sizes under `type: 'folders'`
    const docsFolder = onlyFolders.nodes.find((n) => n.name === 'docs')!
    expect(docsFolder.sizeBytes).toBeGreaterThan(0)

    const onlyMd = await library.listTree(proj.slug, { type: 'markdown' })
    expect(onlyMd.nodes.map((n) => n.name)).toEqual([
      'Artifacts',
      'beta-linked',
      'docs',
    ])
    expect(onlyMd.totalFiles).toBe(3)

    const onlyJson = await library.listTree(proj.slug, { type: 'json' })
    expect(onlyJson.nodes.map((n) => n.name)).toEqual(['alpha.json'])

    const onlyCode = await library.listTree(proj.slug, { type: 'code' })
    expect(onlyCode.nodes.map((n) => n.name)).toEqual(['beta-linked', 'docs'])
    expect(onlyCode.totalFiles).toBe(2)

    const onlyImage = await library.listTree(proj.slug, { type: 'image' })
    expect(onlyImage.nodes.map((n) => n.name)).toEqual(['assets'])
    expect(onlyImage.totalFiles).toBe(1)

    const onlyOther = await library.listTree(proj.slug, { type: 'other' })
    expect(onlyOther.nodes.map((n) => n.name)).toEqual(['zebra.txt'])

    // includeLinkedContents: false omits nested entries inside linked folder
    const shallow = await library.listTree(proj.slug, {
      includeLinkedContents: false,
    })
    const shallowLinked = shallow.nodes.find((n) => n.kind === 'linked_folder')!
    expect(shallowLinked.children).toEqual([])
  })

  test('uploads from disk & memory with atomic 0600/0700 perms, size guards, overwrite checks, and Artifact registration modes', async () => {
    const { store, library } = makeEnv(512)
    const proj = await store.createProject({ name: 'Uploads' })
    const layout = store.layoutFor(proj.slug)

    const srcDir = makeTempDir('vela-upload-src-')
    const srcFile = join(srcDir, 'notes.md')
    writeFileSync(srcFile, '# Uploaded from device\n')

    // Upload from local source path into targetDir
    const uploaded = await library.uploadFile(proj.slug, {
      sourcePath: srcFile,
      targetDir: 'inbox/2026',
    })
    expect(uploaded.path).toBe('inbox/2026/notes.md')
    expect(statSync(join(layout.libraryDir, 'inbox')).mode & 0o777).toBe(0o700)
    expect(
      statSync(join(layout.libraryDir, 'inbox', '2026')).mode & 0o777,
    ).toBe(0o700)
    expect(
      statSync(join(layout.libraryDir, 'inbox', '2026', 'notes.md')).mode &
        0o777,
    ).toBe(0o600)

    // overwrite: false refuses replacing an existing file
    await expect(
      library.uploadFile(proj.slug, {
        relativePath: 'inbox/2026/notes.md',
        content: 'replacement',
        overwrite: false,
      }),
    ).rejects.toThrow(/already exists/i)

    // Size guard rejects oversized in-memory & disk files before writing
    await expect(
      library.writeFile(proj.slug, {
        relativePath: 'too-big.txt',
        content: 'x'.repeat(513),
      }),
    ).rejects.toThrow(/exceeds maximum library file size/i)

    const bigDiskFile = join(srcDir, 'big.bin')
    writeFileSync(bigDiskFile, Buffer.alloc(600, 0x41))
    await expect(
      library.uploadFile(proj.slug, { sourcePath: bigDiskFile }),
    ).rejects.toThrow(/exceeds maximum library file size/i)
    expect(existsSync(join(layout.libraryDir, 'big.bin'))).toBe(false)

    // Register an existing file already created inside library/Artifacts/
    const manualArtifact = join(layout.artifactsDir, 'manual.json')
    writeFileSync(manualArtifact, '{"generated":true}\n', { mode: 0o644 })
    const registered = await library.registerArtifact(proj.slug, {
      relativePath: 'Artifacts/manual.json',
      sourceThreadId: 'thr_manual',
      sourceThreadTitle: 'Manual Writer',
    })
    expect(registered.path).toBe('Artifacts/manual.json')
    expect(registered.sourceThreadId).toBe('thr_manual')
    expect(statSync(manualArtifact).mode & 0o777).toBe(0o600)

    // Register artifact with overwrite: false rejects duplicate registration
    await expect(
      library.registerArtifact(proj.slug, {
        relativePath: 'Artifacts/manual.json',
        sourceThreadId: 'thr_dup',
        overwrite: false,
      }),
    ).rejects.toThrow(/already registered/i)

    // Register artifact inside a nested folder and verify removing the folder prunes all descendant provenance
    await library.registerArtifact(proj.slug, {
      relativePath: 'batch/a.md',
      content: 'batch a',
      sourceThreadId: 'thr_batch',
    })
    await library.registerArtifact(proj.slug, {
      relativePath: 'batch/sub/b.md',
      content: 'batch b',
      sourceThreadId: 'thr_batch',
    })
    expect(await library.removeEntry(proj.slug, 'Artifacts/batch/')).toBe(true)

    // Register artifact from sourcePath
    const fromDiskArtifact = await library.registerArtifact(proj.slug, {
      relativePath: 'copied-notes.md',
      sourcePath: srcFile,
      sourceThreadId: 'thr_copy',
    })
    expect(fromDiskArtifact.path).toBe('Artifacts/copied-notes.md')

    // Reject both content and sourcePath together
    await expect(
      library.registerArtifact(proj.slug, {
        relativePath: 'bad.md',
        content: 'a',
        sourcePath: srcFile,
        sourceThreadId: 'thr_1',
      }),
    ).rejects.toThrow(/not both/i)

    // removeEntry deletes managed folder & prunes provenance, refuses removing Artifacts root
    await expect(library.removeEntry(proj.slug, 'Artifacts')).rejects.toThrow(
      /reserved "Artifacts"/i,
    )
    await expect(library.removeEntry(proj.slug, 'artifacts')).rejects.toThrow(
      /reserved "Artifacts"/i,
    )
    expect(await library.removeEntry(proj.slug, 'Artifacts/manual.json')).toBe(
      true,
    )
    expect(await library.removeEntry(proj.slug, 'Artifacts/manual.json')).toBe(
      false,
    )
    const manifestRaw = JSON.parse(
      await Bun.file(layout.libraryManifestFile).text(),
    )
    expect(manifestRaw.artifacts['Artifacts/manual.json']).toBeUndefined()
    expect(manifestRaw.artifacts['Artifacts/batch/a.md']).toBeUndefined()
    expect(manifestRaw.artifacts['Artifacts/batch/sub/b.md']).toBeUndefined()
    expect(manifestRaw.artifacts['Artifacts/copied-notes.md']).toBeDefined()

    // Zero leftover temp or lock files
    expect(
      readdirSync(layout.libraryDir).filter(
        (f) => f.includes('.tmp.') || f.endsWith('.lock'),
      ),
    ).toEqual([])
  })

  test('links/deduplicates local folders, flags broken/missing/unreadable links loudly, and never deletes host files on remove', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Linked Health' })

    const base = makeTempDir('vela-link-base-')
    const docsA = join(base, 'a', 'docs')
    const docsB = join(base, 'b', 'docs')
    const symlinkToA = join(base, 'docs-symlink')
    mkdirSync(docsA, { recursive: true })
    mkdirSync(docsB, { recursive: true })
    writeFileSync(join(docsA, 'keep.md'), 'DO NOT DELETE')
    writeFileSync(join(docsB, 'other.md'), 'second docs dir')
    symlinkSync(docsA, symlinkToA)

    // Deduplicates canonical realpath across direct path and symlink path
    const link1 = await library.linkLocalFolder(proj.slug, { hostPath: docsA })
    const link1Dup = await library.linkLocalFolder(proj.slug, {
      hostPath: symlinkToA,
    })
    expect(link1Dup.id).toBe(link1.id)
    expect(link1.hostPath).toBe(physicalPath(docsA))

    // Second distinct directory with same basename auto-disambiguates display name
    const link2 = await library.linkLocalFolder(proj.slug, { hostPath: docsB })
    expect(link2.name).toBe('docs (2)')

    // Explicit conflicting name fails loudly; relative/nonexistent/file/in-library paths fail loudly
    const docsC = join(base, 'c')
    mkdirSync(docsC)
    await expect(
      library.linkLocalFolder(proj.slug, { hostPath: docsC, name: 'docs' }),
    ).rejects.toThrow(/already exists/i)
    await expect(
      library.linkLocalFolder(proj.slug, { hostPath: 'relative/dir' }),
    ).rejects.toThrow(/must be absolute/i)
    await expect(
      library.linkLocalFolder(proj.slug, { hostPath: join(base, 'missing') }),
    ).rejects.toThrow(/does not exist/i)
    await expect(
      library.linkLocalFolder(proj.slug, { hostPath: join(docsA, 'keep.md') }),
    ).rejects.toThrow(/not a directory/i)
    await expect(
      library.linkLocalFolder(proj.slug, {
        hostPath: store.layoutFor(proj.slug).artifactsDir,
      }),
    ).rejects.toThrow(/private data root/i)

    // Delete docsB externally -> flagged broken without silently swallowing error
    rmSync(docsB, { recursive: true, force: true })
    const statuses = await library.listLinkedFolders(proj.slug)
    const statusA = statuses.find((s) => s.id === link1.id)!
    const statusB = statuses.find((s) => s.id === link2.id)!
    expect(statusA.exists).toBe(true)
    expect(statusB.exists).toBe(false)
    expect(statusB.brokenReason).toMatch(/does not exist/i)

    const tree = await library.listTree(proj.slug)
    expect(tree.brokenLinkedFolders).toBe(1)
    const brokenNode = tree.nodes.find((n) => n.linkedFolderId === link2.id)!
    expect(brokenNode.broken).toBe(true)
    expect(brokenNode.brokenReason).toMatch(/does not exist/i)
    await expect(
      library.readFile(proj.slug, `@linked/${link2.id}/other.md`),
    ).rejects.toThrow(/does not exist/i)

    // Replace docsB path with a regular file -> flagged broken as non-directory
    writeFileSync(docsB, 'now a file')
    const statusFile = (await library.listLinkedFolders(proj.slug)).find(
      (s) => s.id === link2.id,
    )!
    expect(statusFile.exists).toBe(false)
    expect(statusFile.brokenReason).toMatch(/not a directory/i)

    // Unreadable linked folder (chmod 000) -> flagged broken if non-root
    if (process.getuid && process.getuid() !== 0) {
      chmodSync(docsC, 0o000)
      chmodRestorePaths.push(docsC)
      // Link while readable first, then lock down
      chmodSync(docsC, 0o700)
      const link3 = await library.linkLocalFolder(proj.slug, {
        hostPath: docsC,
        name: 'locked-dir',
      })
      chmodSync(docsC, 0o000)
      const statusLocked = (await library.listLinkedFolders(proj.slug)).find(
        (s) => s.id === link3.id,
      )!
      expect(statusLocked.exists).toBe(false)
      expect(statusLocked.brokenReason).toMatch(/permission denied/i)
      chmodSync(docsC, 0o700)
      expect(await library.unlinkLocalFolder(proj.slug, link3.id)).toBe(true)
    }

    // Refuses deleting a file inside a linked folder
    await expect(
      library.removeEntry(proj.slug, `@linked/${link1.id}/keep.md`),
    ).rejects.toThrow(/read-only linked local folder/i)

    // Removing the linked folder entry ONLY unlinks it and NEVER deletes host files
    expect(await library.removeEntry(proj.slug, `@linked/${link1.id}`)).toBe(
      true,
    )
    expect(existsSync(join(docsA, 'keep.md'))).toBe(true)
    expect(await Bun.file(join(docsA, 'keep.md')).text()).toBe('DO NOT DELETE')

    // Unlinking a deleted host path still works cleanly
    expect(await library.unlinkLocalFolder(proj.slug, link2.hostPath)).toBe(
      true,
    )
    expect(await library.listLinkedFolders(proj.slug)).toEqual([])
  })

  test('performs paginated chunked lazy reads for UTF-8 CJK, binary blobs, linked files, and provenance', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Chunked Read' })

    // Multi-byte UTF-8 CJK + emoji text split across tiny 7-byte chunks must reconstruct losslessly
    const originalText = '项目库架构设计 🚀 Vela Projects v2 测试中文分页读取！'
    await library.registerArtifact(proj.slug, {
      relativePath: 'cjk-report.md',
      content: originalText,
      sourceThreadId: 'thr_cjk',
      sourceThreadTitle: 'CJK Renderer',
      description: 'Unicode chunk pagination test',
    })

    let offset = 0
    let reconstructed = ''
    let pages = 0
    while (true) {
      const page = await library.readFile(
        proj.slug,
        'Artifacts/cjk-report.md',
        {
          offset,
          maxBytes: 7,
        },
      )
      expect(page.source).toBe('managed')
      expect(page.mimeType).toBe('text/markdown')
      expect(page.isBinary).toBe(false)
      expect(page.encoding).toBe('utf8')
      expect(page.sourceThreadId).toBe('thr_cjk')
      expect(page.sourceThreadTitle).toBe('CJK Renderer')
      expect(page.description).toBe('Unicode chunk pagination test')
      expect(page.content).not.toContain('\uFFFD')
      expect(page.truncated).toBe(page.hasMore)
      reconstructed += page.content
      pages++
      if (!page.hasMore) {
        expect(page.nextOffset).toBe(page.totalBytes)
        break
      }
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    }
    expect(pages).toBeGreaterThan(3)
    expect(reconstructed).toBe(originalText)

    // Binary file with unknown extension detected consistently across offset=0 and offset>0
    const rawBinary = Buffer.from([
      0x00, 0x01, 0x02, 0x03, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46,
    ])
    await library.writeFile(proj.slug, {
      relativePath: 'blob.dat',
      content: rawBinary,
    })
    const binPage1 = await library.readFile(proj.slug, 'blob.dat', {
      offset: 0,
      maxBytes: 4,
    })
    expect(binPage1.isBinary).toBe(true)
    expect(binPage1.encoding).toBe('base64')
    expect(binPage1.mimeType).toBe('application/octet-stream')
    expect(binPage1.hasMore).toBe(true)
    expect(binPage1.truncated).toBe(true)

    // Second chunk contains only ASCII bytes, yet header probe keeps isBinary=true consistently
    const binPage2 = await library.readFile(proj.slug, 'blob.dat', {
      offset: binPage1.nextOffset,
      maxBytes: 10,
    })
    expect(binPage2.isBinary).toBe(true)
    expect(binPage2.encoding).toBe('base64')
    expect(binPage2.hasMore).toBe(false)
    expect(binPage2.truncated).toBe(false)
    const mergedBin = Buffer.concat([
      Buffer.from(binPage1.content, 'base64'),
      Buffer.from(binPage2.content, 'base64'),
    ])
    expect(mergedBin.equals(rawBinary)).toBe(true)

    // Regression: file-level binary header probe classifies ABCD\0E consistently on page 1 AND page 2 even with maxBytes: 4
    const delayedNul = Buffer.from([0x41, 0x42, 0x43, 0x44, 0x00, 0x45])
    await library.writeFile(proj.slug, {
      relativePath: 'delayed-nul.dat',
      content: delayedNul,
    })
    const dnPage1 = await library.readFile(proj.slug, 'delayed-nul.dat', {
      offset: 0,
      maxBytes: 4,
    })
    expect(dnPage1.isBinary).toBe(true)
    expect(dnPage1.encoding).toBe('base64')
    expect(dnPage1.mimeType).toBe('application/octet-stream')
    expect(dnPage1.hasMore).toBe(true)
    const dnPage2 = await library.readFile(proj.slug, 'delayed-nul.dat', {
      offset: dnPage1.nextOffset,
      maxBytes: 4,
    })
    expect(dnPage2.isBinary).toBe(true)
    expect(dnPage2.encoding).toBe('base64')
    expect(dnPage2.hasMore).toBe(false)
    expect(
      Buffer.concat([
        Buffer.from(dnPage1.content, 'base64'),
        Buffer.from(dnPage2.content, 'base64'),
      ]).equals(delayedNul),
    ).toBe(true)

    // Regression: 4-byte emoji at minimum maxBytes (4) paginates losslessly; maxBytes < 4 fails loudly
    for (const sample of ['🚀x', 'a🚀x']) {
      await library.writeFile(proj.slug, {
        relativePath: 'emoji.txt',
        content: sample,
      })
      for (const tooSmall of [0, 1, 2, 3]) {
        await expect(
          library.readFile(proj.slug, 'emoji.txt', { maxBytes: tooSmall }),
        ).rejects.toThrow(/maxBytes/i)
      }
      let emojiOffset = 0
      let emojiOut = ''
      while (true) {
        const page = await library.readFile(proj.slug, 'emoji.txt', {
          offset: emojiOffset,
          maxBytes: LIBRARY_MIN_READ_CHUNK_BYTES,
        })
        expect(page.bytesRead).toBeLessThanOrEqual(LIBRARY_MIN_READ_CHUNK_BYTES)
        expect(page.content).not.toContain('\uFFFD')
        emojiOut += page.content
        if (!page.hasMore) break
        emojiOffset = page.nextOffset
      }
      expect(emojiOut).toBe(sample)
    }

    // Empty file and offset past EOF
    await library.writeFile(proj.slug, {
      relativePath: 'empty.txt',
      content: '',
    })
    const emptyRead = await library.readFile(proj.slug, 'empty.txt')
    expect(emptyRead.totalBytes).toBe(0)
    expect(emptyRead.bytesRead).toBe(0)
    expect(emptyRead.hasMore).toBe(false)
    expect(emptyRead.content).toBe('')

    const pastEof = await library.readFile(proj.slug, 'empty.txt', {
      offset: 999,
    })
    expect(pastEof.bytesRead).toBe(0)
    expect(pastEof.hasMore).toBe(false)

    // Read inside linked folder via both `@linked/<id>/...` and `{ linkedFolderId }`
    const extDir = makeTempDir('vela-read-linked-')
    mkdirSync(join(extDir, 'sub'), { recursive: true })
    writeFileSync(join(extDir, 'sub', 'spec.md'), 'Linked spec payload 12345')
    const link = await library.linkLocalFolder(proj.slug, { hostPath: extDir })

    const linkedRead1 = await library.readFile(
      proj.slug,
      `@linked/${link.id}/sub/spec.md`,
      { offset: 0, maxBytes: 11 },
    )
    expect(linkedRead1.source).toBe('linked')
    expect(linkedRead1.linkedFolderId).toBe(link.id)
    expect(linkedRead1.content).toBe('Linked spec')
    expect(linkedRead1.hasMore).toBe(true)

    const linkedRead2 = await library.readFile(proj.slug, 'sub/spec.md', {
      linkedFolderId: link.id,
      offset: linkedRead1.nextOffset,
      maxBytes: 64,
    })
    expect(linkedRead2.content).toBe(' payload 12345')
    expect(linkedRead2.hasMore).toBe(false)

    // Loud errors on missing file, directory read, and invalid pagination params
    await expect(
      library.readFile(proj.slug, 'does-not-exist.md'),
    ).rejects.toThrow(/not found/i)
    await expect(
      library.readFile(proj.slug, 'empty.txt', { offset: -1 }),
    ).rejects.toThrow(/offset/i)
    await expect(
      library.readFile(proj.slug, 'empty.txt', { maxBytes: 0 }),
    ).rejects.toThrow(/maxBytes/i)
  })

  test('fails loudly on malformed .manifest.json and invalid tree filter/sort options', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Corrupt Manifest' })
    const layout = store.layoutFor(proj.slug)

    expect(() =>
      validateLibraryManifest(
        { schemaVersion: 2, updatedAt: 1, linkedFolders: [], artifacts: {} },
        '.manifest.json',
      ),
    ).toThrow(/schemaVersion/i)
    expect(() =>
      validateLibraryManifest(
        {
          schemaVersion: 1,
          updatedAt: 1,
          linkedFolders: [
            { id: 'lnk_1', name: 'a', hostPath: 'relative/path', addedAt: 1 },
          ],
          artifacts: {},
        },
        '.manifest.json',
      ),
    ).toThrow(/absolute path/i)
    expect(() =>
      assertValidTreeOptions({
        // @ts-expect-error runtime guard test
        type: 'bogus',
      }),
    ).toThrow(/type filter/i)

    writeFileSync(layout.libraryManifestFile, '{not valid json')
    await expect(library.listTree(proj.slug)).rejects.toThrow(/Malformed JSON/i)
  })

  test('skips standard dependency/VCS/cache noise directories in linked folders without hiding normal files or blocking explicit readFile', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Linked Noise Filter' })

    const workspace = makeTempDir('vela-linked-noise-')
    const noiseDirs = [
      '.git',
      'node_modules',
      '.venv',
      'venv',
      '__pycache__',
      '.pytest_cache',
      '.mypy_cache',
      '.ruff_cache',
      '.cache',
      '.next',
      '.nuxt',
      '.turbo',
      'dist',
      'build',
      'target',
    ]
    for (const dirName of noiseDirs) {
      mkdirSync(join(workspace, dirName, 'nested'), { recursive: true })
      writeFileSync(
        join(workspace, dirName, 'nested', 'noise.js'),
        `// noise inside ${dirName}\n`,
      )
    }
    writeFileSync(join(workspace, '.DS_Store'), 'finder metadata')

    // Nested noise directories inside a regular workspace directory must also be skipped
    mkdirSync(join(workspace, 'packages', 'app', 'node_modules', 'pkg'), {
      recursive: true,
    })
    writeFileSync(
      join(workspace, 'packages', 'app', 'node_modules', 'pkg', 'index.js'),
      'module.exports = {}\n',
    )
    mkdirSync(join(workspace, 'packages', 'app', '__pycache__'), {
      recursive: true,
    })
    writeFileSync(
      join(workspace, 'packages', 'app', '__pycache__', 'mod.pyc'),
      'bytecode',
    )

    // Normal workspace content plus regular files sharing directory-only names (e.g. build/dist/target/venv)
    mkdirSync(join(workspace, 'packages', 'app', 'src'), { recursive: true })
    writeFileSync(
      join(workspace, 'packages', 'app', 'src', 'index.ts'),
      'export const ok = true\n',
    )
    mkdirSync(join(workspace, 'docs'), { recursive: true })
    writeFileSync(join(workspace, 'docs', 'guide.md'), '# Guide\n')
    writeFileSync(join(workspace, 'docs', 'build'), '#!/bin/sh\necho build\n')
    writeFileSync(join(workspace, 'docs', 'dist'), 'distribution notes\n')
    writeFileSync(join(workspace, 'docs', 'target'), 'target notes\n')
    writeFileSync(join(workspace, 'docs', 'venv'), 'venv notes\n')
    writeFileSync(join(workspace, 'docs', '.DS_Store'), 'nested finder')
    writeFileSync(join(workspace, 'docs', '.git'), 'gitdir: /tmp/worktree\n')
    writeFileSync(join(workspace, 'README.md'), '# Workspace\n')

    // Capitalized user folder named Target in a directory without lowercase target must not be ignored
    mkdirSync(join(workspace, 'notes', 'Target'), { recursive: true })
    writeFileSync(
      join(workspace, 'notes', 'Target', 'roadmap.md'),
      '# Roadmap\n',
    )

    // Managed library folders with names like build/dist must remain untouched
    await library.writeFile(proj.slug, {
      relativePath: 'build/managed-note.md',
      content: '# Managed Build Note\n',
    })

    const linked = await library.linkLocalFolder(proj.slug, {
      hostPath: workspace,
      name: 'repo-workspace',
    })

    const tree = await library.listTree(proj.slug)
    const managedBuild = tree.nodes.find((n) => n.name === 'build')
    expect(managedBuild?.kind).toBe('directory')
    expect(managedBuild?.children?.map((c) => c.name)).toEqual([
      'managed-note.md',
    ])

    const linkedNode = tree.nodes.find((n) => n.linkedFolderId === linked.id)!
    const rootChildNames = linkedNode.children!.map((c) => c.name)
    expect(rootChildNames).toEqual(['docs', 'notes', 'packages', 'README.md'])
    for (const dirName of [...noiseDirs, '.DS_Store']) {
      expect(rootChildNames).not.toContain(dirName)
    }

    const appDir = linkedNode
      .children!.find((c) => c.name === 'packages')!
      .children!.find((c) => c.name === 'app')!
    expect(appDir.children!.map((c) => c.name)).toEqual(['src'])

    const docsDir = linkedNode.children!.find((c) => c.name === 'docs')!
    expect(docsDir.children!.map((c) => c.name)).toEqual([
      'build',
      'dist',
      'guide.md',
      'target',
      'venv',
    ])

    const notesDir = linkedNode.children!.find((c) => c.name === 'notes')!
    expect(notesDir.children!.map((c) => c.name)).toEqual(['Target'])
    expect(notesDir.children![0]!.children!.map((c) => c.name)).toEqual([
      'roadmap.md',
    ])

    // Direct helper checks: directory-only noise names do not hide files; .DS_Store & .git always ignored
    expect(isIgnoredLinkedEntry('.DS_Store')).toBe(true)
    expect(isIgnoredLinkedEntry('.git', { isDirectory: false })).toBe(true)
    expect(isIgnoredLinkedEntry('.git', { isDirectory: true })).toBe(true)
    for (const dirName of ['build', 'dist', 'target', 'venv', 'node_modules']) {
      expect(isIgnoredLinkedEntry(dirName, { isDirectory: true })).toBe(true)
      expect(isIgnoredLinkedEntry(dirName, { isDirectory: false })).toBe(false)
    }
    expect(isIgnoredLinkedEntry('Target', { isDirectory: true })).toBe(false)

    // Explicit readFile on paths inside ignored directories must still succeed
    const directRead = await library.readFile(
      proj.slug,
      `@linked/${linked.id}/dist/nested/noise.js`,
    )
    expect(directRead.content).toBe('// noise inside dist\n')
    const gitRead = await library.readFile(
      proj.slug,
      `@linked/${linked.id}/.git/nested/noise.js`,
    )
    expect(gitRead.content).toBe('// noise inside .git\n')
  })
})
