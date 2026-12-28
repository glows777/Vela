import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractReferencedPaths } from '../../src/main/projects/memory-format.ts'
import {
  assertSafeMemoryFilename,
  bm25SearchMemories,
  buildMemoryIndexContent,
  localPathExists,
  MAX_MEMORY_INDEX_ENTRIES,
  memorySlug,
  ProjectMemoryService,
  parseMemoryFrontmatter,
  serializeMemoryEntry,
} from '../../src/main/projects/memory-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  PROJECT_MEMORY_INDEX_FILE,
  PROJECT_MEMORY_MAX_INDEX_LINES,
  PROJECT_MEMORY_MAX_NOTE_CHARS,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []

function makeHarness(): {
  agentDir: string
  workspaceDir: string
  store: ProjectStore
  memory: ProjectMemoryService
} {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-mem-agent-'))
  const workspaceDir = mkdtempSync(join(tmpdir(), 'vela-mem-ws-'))
  scratchDirs.push(agentDir, workspaceDir)
  const store = new ProjectStore({ agentDir, env: {} })
  const memory = new ProjectMemoryService({
    agentDir,
    env: {},
    store,
    defaultProjectDir: workspaceDir,
  })
  return { agentDir, workspaceDir, store, memory }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ProjectMemoryService', () => {
  test('round-trips YAML frontmatter safely and validates filenames and slugs', () => {
    const raw = serializeMemoryEntry({
      name: 'API: v2 [draft] "quotes"',
      description: 'Colon: true # special',
      type: 'project',
      content: 'Paragraph 1\n\n---\n\nParagraph 2',
      lastWriteAt: 1_700_000_000_000,
      lastReadAt: 1_700_000_000_010,
      sourceThreadId: 'thr_alpha',
      sources: ['thr_alpha', 'thr_beta'],
    })
    const parsed = parseMemoryFrontmatter(raw)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.entry.name).toBe('API: v2 [draft] "quotes"')
      expect(parsed.entry.description).toBe('Colon: true # special')
      expect(parsed.entry.content).toBe('Paragraph 1\n\n---\n\nParagraph 2')
      expect(parsed.entry.sourceThreadId).toBe('thr_alpha')
      expect(parsed.entry.sources).toEqual(['thr_alpha', 'thr_beta'])
    }

    // Punctuation names never collide
    expect(memorySlug('C++')).not.toBe(memorySlug('C#'))
    expect(memorySlug('Build Rules')).toBe('build-rules')

    // Filename traversal & reserved index rejected
    expect(assertSafeMemoryFilename('project_arch.md')).toBe('project_arch.md')
    expect(
      assertSafeMemoryFilename(PROJECT_MEMORY_INDEX_FILE, { allowIndex: true }),
    ).toBe(PROJECT_MEMORY_INDEX_FILE)
    for (const bad of [
      PROJECT_MEMORY_INDEX_FILE,
      '../escape.md',
      'sub/file.md',
      '.hidden.md',
      'file.txt',
      'foo(bar).md',
      'bad\0.md',
    ]) {
      expect(() => assertSafeMemoryFilename(bad)).toThrow()
    }
  })

  test('enforces dual-layer Account + Project memory reads gated by useAccountMemory', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({
      name: 'Dual Layer',
      useAccountMemory: true,
    })

    const acct = await memory.save(
      { layer: 'account' },
      {
        name: 'Global Style',
        description: 'User coding preferences',
        type: 'user',
        content: 'Prefer concise English commit messages and strict typing.',
        sourceThreadId: 'thr_global',
      },
    )
    const local = await memory.save(
      { layer: 'project', slug: proj.slug },
      {
        name: 'Atomic Storage Rule',
        description: 'Project persistence rule',
        type: 'project',
        content:
          'Never mutate SQLite schema for Projects v2; use atomic rename.',
        sourceThreadId: 'thr_proj_1',
      },
    )

    // Verify 0600 file perms and 0700 dir perms on both layers
    expect(statSync(acct.filePath).mode & 0o777).toBe(0o600)
    expect(statSync(local.filePath).mode & 0o777).toBe(0o600)
    expect(statSync(store.root.accountMemoryDir).mode & 0o777).toBe(0o700)
    expect(statSync(store.layoutFor(proj.slug).memoryDir).mode & 0o777).toBe(
      0o700,
    )
    expect(
      statSync(store.layoutFor(proj.slug).memoryIndexFile).mode & 0o777,
    ).toBe(0o600)

    // useAccountMemory = true exposes both layers in listEntries, listFiles, and BM25 search
    const both = await memory.listEntries(proj.slug)
    expect(both.map((e) => e.layer).sort()).toEqual(['account', 'project'])
    const hitsBoth = await memory.search(proj.slug, 'commit messages')
    expect(hitsBoth).toHaveLength(1)
    expect(hitsBoth[0]!.entry.layer).toBe('account')

    // Toggle useAccountMemory = false -> account memory is completely isolated
    await store.updateProject(proj.slug, { useAccountMemory: false })
    const projectOnly = await memory.listEntries(proj.slug)
    expect(projectOnly.map((e) => e.layer)).toEqual(['project'])
    expect(await memory.search(proj.slug, 'commit messages')).toEqual([])
    const filesOnly = await memory.listFiles(proj.slug)
    expect(filesOnly.every((f) => f.layer === 'project')).toBe(true)

    // CJK BM25 search works on project entries
    await memory.save(
      { layer: 'project', slug: proj.slug },
      {
        name: '并发规范',
        description: '多进程锁要求',
        type: 'feedback',
        content: '必须使用跨进程原子锁防止并发丢更新。',
        sourceThreadId: 'thr_cjk',
      },
    )
    const cjkHits = await memory.search(proj.slug, '原子锁')
    expect(cjkHits.length).toBeGreaterThan(0)
    expect(cjkHits[0]!.entry.name).toBe('并发规范')
    expect(
      bm25SearchMemories(
        cjkHits.map((h) => h.entry),
        '原子锁',
        1,
      ),
    ).toHaveLength(1)
  })

  test('supports quickAddNote, appendNote, Settings > Memory file drill-in, deleteEntry, and 16K cap', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({ name: 'Drill In' })
    const target = { layer: 'project' as const, slug: proj.slug }

    const quick = await memory.quickAddNote(target, {
      text: 'Always run bun run quality before pushing.',
      sourceThreadId: 'thr_ui',
    })
    expect(quick.sourceThreadId).toBe('thr_ui')

    // Quick-adding a second distinct note with same prefix does not clobber the first
    const quick2 = await memory.quickAddNote(target, {
      text: 'Always run bun run quality before pushing.\nAlso check zero leaks.',
      name: quick.name,
      sourceThreadId: 'thr_ui_2',
    })
    expect(quick2.filename).not.toBe(quick.filename)

    // Atomic append merges content and provenance
    const appended1 = await memory.appendNote(target, {
      name: 'Release Log',
      addition: '- Item 1',
      sourceThreadId: 'thr_a',
    })
    const appended2 = await memory.appendNote(target, {
      name: 'Release Log',
      addition: '- Item 2',
      sourceThreadId: 'thr_b',
    })
    expect(appended2.filename).toBe(appended1.filename)
    expect(appended2.content).toBe('- Item 1\n- Item 2')
    expect(appended2.sourceThreadId).toBe('thr_b')
    expect(appended2.sources).toEqual(['thr_a', 'thr_b'])

    // Settings > Memory file list & drill-in read for both MEMORY.md and topic files
    const files = await memory.listLayerFiles(target)
    expect(files[0]!.filename).toBe(PROJECT_MEMORY_INDEX_FILE)
    expect(files[0]!.kind).toBe('index')
    expect(files[0]!.entryCount).toBe(3)

    const indexDetail = await memory.readFile(target, PROJECT_MEMORY_INDEX_FILE)
    expect(indexDetail?.kind).toBe('index')
    expect(indexDetail?.rawContent).toContain(appended2.filename)

    const topicDetail = await memory.readFile(target, appended2.filename, {
      touchReadAt: true,
    })
    expect(topicDetail?.entry?.content).toBe('- Item 1\n- Item 2')
    expect(topicDetail?.entry?.lastReadAt).toBeGreaterThanOrEqual(
      appended2.lastReadAt ?? 0,
    )

    // Oversized note rejected loudly
    await expect(
      memory.save(target, {
        name: 'Too Big',
        description: 'overflow',
        type: 'project',
        content: 'z'.repeat(PROJECT_MEMORY_MAX_NOTE_CHARS + 1),
      }),
    ).rejects.toThrow(/16000/)

    // Delete removes topic file and updates MEMORY.md
    expect(await memory.deleteEntry(target, quick.filename)).toBe(true)
    expect(await memory.deleteEntry(target, quick.filename)).toBe(false)
    expect(await memory.get(target, quick.filename)).toBeNull()
    expect(await memory.loadIndex(target)).not.toContain(quick.filename)

    // Missing project slug fails loudly on all project-layer mutations without creating ghost dirs
    const ghostTarget = { layer: 'project' as const, slug: 'ghost-memory' }
    await expect(
      memory.save(ghostTarget, {
        name: 'Ghost Note',
        description: 'Should fail',
        type: 'project',
        content: 'nope',
      }),
    ).rejects.toThrow(/does not exist/i)
    await expect(
      memory.appendNote(ghostTarget, { name: 'Ghost', addition: 'nope' }),
    ).rejects.toThrow(/does not exist/i)
    await expect(
      memory.quickAddNote(ghostTarget, { text: 'nope' }),
    ).rejects.toThrow(/does not exist/i)
    await expect(
      memory.deleteEntry(ghostTarget, 'project_x.md'),
    ).rejects.toThrow(/does not exist/i)
    await expect(memory.rebuildIndex(ghostTarget)).rejects.toThrow(
      /does not exist/i,
    )
    expect(existsSync(store.layoutFor('ghost-memory').projectDir)).toBe(false)
    const createdLater = await store.createProject({
      name: 'Ghost Memory',
      slug: 'ghost-memory',
    })
    expect(createdLater.slug).toBe('ghost-memory')
  })

  test('strictly caps MEMORY.md at <= 200 lines even with > 200 entries on disk', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({ name: 'Large Index' })
    const target = { layer: 'project' as const, slug: proj.slug }

    // Write 205 topic files directly + rebuild index (fast deterministic verification)
    const memoryDir = store.layoutFor(proj.slug).memoryDir
    for (let i = 1; i <= 205; i++) {
      const filename = `project_note-${String(i).padStart(3, '0')}.md`
      const raw = serializeMemoryEntry({
        name: `Note ${i}`,
        description: `Description ${i}`,
        type: 'project',
        content: `Body for note ${i}`,
        lastWriteAt: 1_700_000_000_000 + i,
        lastReadAt: 1_700_000_000_000 + i,
      })
      writeFileSync(join(memoryDir, filename), raw, { mode: 0o600 })
    }

    const rebuilt = await memory.rebuildIndex(target)
    expect(rebuilt.entryCount).toBe(205)
    expect(rebuilt.indexLines).toBeLessThanOrEqual(
      PROJECT_MEMORY_MAX_INDEX_LINES,
    )

    const indexDetail = await memory.readFile(target, PROJECT_MEMORY_INDEX_FILE)
    expect(indexDetail).not.toBeNull()
    const raw = indexDetail!.rawContent
    expect(raw.split('\n').length).toBeLessThanOrEqual(
      PROJECT_MEMORY_MAX_INDEX_LINES,
    )
    expect(raw.trimEnd().split('\n').length).toBeLessThanOrEqual(
      PROJECT_MEMORY_MAX_INDEX_LINES,
    )
    expect(raw).toContain('more entries stored on disk')

    // All 205 entries remain searchable and readable
    expect(await memory.listLayerEntries(target)).toHaveLength(205)
    expect(await memory.searchLayer(target, 'Note 1', 5)).not.toHaveLength(0)

    // Pure builder cap check
    const built = buildMemoryIndexContent(await memory.listLayerEntries(target))
    expect(built.split('\n').length).toBeLessThanOrEqual(
      PROJECT_MEMORY_MAX_INDEX_LINES,
    )
    expect(MAX_MEMORY_INDEX_ENTRIES).toBe(198)

    // Truncated loadIndex respects maxChars
    const truncated = await memory.loadIndex(target, 300)
    expect(truncated).toContain('more entries not shown')
  })

  test('lint detects stale_path, duplicate_name, orphan_index, missing_index, malformed_frontmatter, and symlink escape throws', async () => {
    const { workspaceDir, store, memory } = makeHarness()
    const proj = await store.createProject({
      name: 'Lint Lab',
      useAccountMemory: false,
    })
    const target = { layer: 'project' as const, slug: proj.slug }
    const memoryDir = store.layoutFor(proj.slug).memoryDir

    mkdirSync(join(workspaceDir, 'src'), { recursive: true })
    writeFileSync(join(workspaceDir, 'src/real.ts'), 'export const x = 1\n')

    await memory.save(target, {
      name: 'Paths Note',
      description: 'Checks paths',
      type: 'project',
      content: 'Valid src/real.ts and missing src/ghost.ts.',
    })

    // Duplicate name across two files
    await memory.save(target, {
      name: 'Shared Topic',
      description: 'First',
      type: 'project',
      content: 'First body',
      filename: 'project_shared-a.md',
    })
    await memory.save(target, {
      name: 'Shared Topic',
      description: 'Second',
      type: 'feedback',
      content: 'Second body',
      filename: 'feedback_shared-b.md',
    })

    // Malformed frontmatter file
    writeFileSync(
      join(memoryDir, 'project_broken.md'),
      'no frontmatter here\n',
      {
        mode: 0o600,
      },
    )

    // Introduce orphan link and omit one entry in MEMORY.md
    writeFileSync(
      join(memoryDir, PROJECT_MEMORY_INDEX_FILE),
      '# Memory Index\n- [Ghost](project_ghost.md) — missing\n',
      { mode: 0o600 },
    )

    const reports = await memory.lint(proj.slug)
    const kinds = new Set(reports.flatMap((r) => r.issues.map((i) => i.kind)))
    expect(kinds.has('stale_path')).toBe(true)
    expect(kinds.has('duplicate_name')).toBe(true)
    expect(kinds.has('malformed_frontmatter')).toBe(true)
    expect(kinds.has('orphan_index')).toBe(true)
    expect(kinds.has('missing_index')).toBe(true)

    // Reading malformed file via readFile surfaces parseError; get throws loudly
    const detail = await memory.readFile(target, 'project_broken.md')
    expect(detail?.entry).toBeNull()
    expect(detail?.parseError).toBeTruthy()
    await expect(memory.get(target, 'project_broken.md')).rejects.toThrow(
      /Malformed memory file/i,
    )

    // Symlink inside memory directory is rejected loudly
    const outside = mkdtempSync(join(tmpdir(), 'vela-mem-out-'))
    scratchDirs.push(outside)
    const secret = join(outside, 'secret.md')
    writeFileSync(secret, 'secret')
    symlinkSync(secret, join(memoryDir, 'project_escape.md'))
    await expect(memory.listLayerEntries(target)).rejects.toThrow(
      /symbolic link/i,
    )
  })

  test('lint preserves multi-char extensions (.json/.tsx/.jsx/.mdx/.yaml), expands ~/ paths, and ignores URLs', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'vela-mem-home-'))
    scratchDirs.push(fakeHome)

    const { workspaceDir, store, memory } = makeHarness()
    const proj = await store.createProject({
      name: 'Path Lint',
      useAccountMemory: false,
    })
    const target = { layer: 'project' as const, slug: proj.slug }

    // Create real workspace files with longer extensions and a real ~/.vela/settings.json
    mkdirSync(join(workspaceDir, 'src'), { recursive: true })
    mkdirSync(join(workspaceDir, 'docs'), { recursive: true })
    writeFileSync(join(workspaceDir, 'src', 'App.tsx'), 'export const A = 1\n')
    writeFileSync(join(workspaceDir, 'src', 'Btn.jsx'), 'export const B = 2\n')
    writeFileSync(join(workspaceDir, 'src', 'settings.json'), '{"ok":true}\n')
    writeFileSync(join(workspaceDir, 'docs', 'guide.mdx'), '# Guide\n')
    writeFileSync(join(workspaceDir, 'docs', 'config.yaml'), 'mode: strict\n')

    mkdirSync(join(fakeHome, '.vela'), { recursive: true })
    writeFileSync(join(fakeHome, '.vela', 'settings.json'), '{"v":1}\n')

    // All existing references (including backticks, quotes, parens, and external URLs) must pass with zero lint issues
    await memory.save(target, {
      name: 'Valid Extensions And Home',
      description: 'Valid files with multi-char extensions and tilde paths',
      type: 'project',
      content: [
        'Use `src/App.tsx`, "src/Btn.jsx", (src/settings.json), and \'docs/guide.mdx\'.',
        'Config lives in docs/config.yaml and `~/.vela/settings.json`.',
        'Ignore URLs like https://example.com/nonexistent/path.json and [spec](https://github.com/glows777/Vela/blob/main/missing.mdx).',
        'Ignore non-tracked extensions like foo.jsonl, bar.tsbuildinfo, and baz.ts.bak.',
      ].join('\n'),
    })

    const cleanReports = await memory.lint(proj.slug, { homeDir: fakeHome })
    expect(cleanReports).toEqual([])

    // Missing longer-extension and ~/ paths must report full, non-truncated paths as stale_path
    await memory.save(target, {
      name: 'Missing Paths',
      description: 'Missing files should report exact full paths',
      type: 'project',
      content:
        'Missing `~/.vela/missing.json`, src/Gone.tsx, src/Gone.jsx, docs/gone.mdx, and docs/gone.yaml.',
    })

    const staleReports = await memory.lint(proj.slug, { homeDir: fakeHome })
    expect(staleReports).toHaveLength(1)
    const messages = staleReports[0]!.issues
      .filter((i) => i.kind === 'stale_path')
      .map((i) => i.message)
    expect(messages).toEqual([
      'Referenced path does not exist: ~/.vela/missing.json',
      'Referenced path does not exist: src/Gone.tsx',
      'Referenced path does not exist: src/Gone.jsx',
      'Referenced path does not exist: docs/gone.mdx',
      'Referenced path does not exist: docs/gone.yaml',
    ])

    // Direct helper checks for extractReferencedPaths edge cases & localPathExists ~ / ~/ expansion
    expect(
      extractReferencedPaths(
        [
          'Paths: `./rel.tsx`, "../up.jsx", (a/b.json), "c.mdx", \'d.yaml\', e.yml, ~/.env, ~/.vela/settings.json.',
          'Line ref: apps/desktop/src/main/projects/memory-format.ts:39-40',
          'Ignore URLs: https://example.com/view?file=x.json http://localhost:3000/api.ts file:///tmp/a.md',
          'Ignore SSH/user-tilde/suffixes: git@github.com:org/repo/a.ts ~other/a.ts foo.jsonl bar.ts.bak dir.js/sub',
        ].join('\n'),
      ),
    ).toEqual([
      './rel.tsx',
      '../up.jsx',
      'a/b.json',
      'c.mdx',
      'd.yaml',
      'e.yml',
      '~/.env',
      '~/.vela/settings.json',
      'apps/desktop/src/main/projects/memory-format.ts',
    ])

    expect(await localPathExists('~', workspaceDir, fakeHome)).toBe(true)
    expect(
      await localPathExists('~/.vela/settings.json', workspaceDir, fakeHome),
    ).toBe(true)
    expect(
      await localPathExists('~/.vela/missing.json', workspaceDir, fakeHome),
    ).toBe(false)
    expect(await localPathExists('~', workspaceDir)).toBe(true)
    expect(
      await localPathExists('~other/file.json', workspaceDir, fakeHome),
    ).toBe(false)

    // Constructor-level homeDir option is honored by lint/lintLayer without per-call override
    const scopedMemory = new ProjectMemoryService({
      agentDir: store.root.agentDir,
      env: {},
      store,
      defaultProjectDir: workspaceDir,
      homeDir: fakeHome,
    })
    const scopedReports = await scopedMemory.lint(proj.slug)
    expect(scopedReports).toHaveLength(1)
    expect(scopedReports[0]!.issues.map((i) => i.message)).toEqual(messages)
  })
})
