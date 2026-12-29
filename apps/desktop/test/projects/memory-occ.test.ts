import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  computeMemoryVersion,
  MemoryVersionConflictError,
  PROJECT_MEMORY_TRUST_NOTICE,
  ProjectMemoryService,
  type VirtualMemoryAppendInput,
  type VirtualMemoryDeleteInput,
  type VirtualMemoryDeleteResult,
  type VirtualMemoryListOptions,
  type VirtualMemoryListResult,
  type VirtualMemoryStrReplaceInput,
  type VirtualMemoryWriteInput,
} from '../../src/main/projects/memory-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  PROJECT_MEMORY_INDEX_FILE,
  PROJECT_MEMORY_MAX_DESCRIPTION_CHARS,
  PROJECT_MEMORY_MAX_INDEX_LINES,
  PROJECT_MEMORY_MAX_TOPIC_BYTES,
  type ProjectMemoryConflictDetail,
  type ProjectMemoryReadResult,
  type ProjectMemoryVirtualEntry,
} from '../../src/shared/projects.ts'
import { PROJECTS_RESOURCE_MODELS } from '../../src/shared/protocol/projects-wire-resources.ts'
import { ProjectThreadRefSchema } from '../../src/shared/protocol/projects-wire-schemas.ts'

const scratchDirs: string[] = []

function makeHarness() {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-mem-occ-'))
  scratchDirs.push(agentDir)
  const store = new ProjectStore({ agentDir, env: {} })
  const memory = new ProjectMemoryService({ agentDir, env: {}, store })
  return { agentDir, store, memory }
}

function topicDoc(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ProjectMemoryService OCC 2.0 (virtual paths)', () => {
  test('computeMemoryVersion is deterministic across CRLF/LF and ignores volatile lastReadAt touches', async () => {
    const lf =
      '---\nname: Auth\ndescription: Read for auth tokens\ntype: project\nlastWriteAt: 100\nlastReadAt: 100\n---\n\nKeep lastReadAt: 42 in body.\n'
    const crlf = lf
      .replaceAll('\n', '\r\n')
      .replace('lastReadAt: 100', 'lastReadAt: 999999')
    const vLf = computeMemoryVersion(lf)
    const vCrlf = computeMemoryVersion(`\uFEFF${crlf}`)
    expect(vLf).toMatch(/^[0-9a-f]{12}$/)
    expect(vCrlf).toBe(vLf)

    // Body edits (even mentioning "lastReadAt:") MUST change version
    const bodyChanged = lf.replace('lastReadAt: 42', 'lastReadAt: 43')
    expect(computeMemoryVersion(bodyChanged)).not.toBe(vLf)

    // Real touchReadAt through readFile/get does NOT invalidate OCC version
    const { store, memory } = makeHarness()
    const proj = await store.createProject({ name: 'Touch OCC' })
    const saved = await memory.save(
      { layer: 'project', slug: proj.slug },
      {
        name: 'Cache Rule',
        description: 'Prompt cache invariants',
        type: 'project',
        content: 'Keep system prompt static.',
      },
    )
    const vPath = `/channel_private/${saved.filename}`
    const before = await memory.vRead(proj.slug, vPath)
    expect(before).not.toBeNull()

    await memory.readFile(
      { layer: 'project', slug: proj.slug },
      saved.filename,
      {
        touchReadAt: true,
      },
    )
    await memory.get({ layer: 'project', slug: proj.slug }, saved.filename, {
      touchReadAt: true,
    })

    const after = await memory.vRead(proj.slug, vPath)
    expect(after?.version).toBe(before!.version)

    // Regression (P1 #1): canonical v3 vWrite notes (no type/lastWriteAt/lastReadAt) keep
    // identical OCC version after readFile/get touchReadAt, and an exact 4,096-byte vWrite
    // note is never inflated past 4 KB by touchReadAt
    const v3Note = await memory.vWrite(proj.slug, {
      path: '/channel_private/auth.md',
      content: topicDoc('Auth', 'Read for auth tokens', 'Use Bearer tokens.'),
      ifVersion: 'new',
    })
    const touchedV3 = await memory.readFile(
      { layer: 'project', slug: proj.slug },
      'auth.md',
      { touchReadAt: true },
    )
    expect(touchedV3?.entry?.lastReadAt).toBeGreaterThan(0)
    await memory.get({ layer: 'project', slug: proj.slug }, 'auth.md', {
      touchReadAt: true,
    })
    const v3AfterTouch = await memory.vRead(
      proj.slug,
      '/channel_private/auth.md',
    )
    expect(v3AfterTouch?.version).toBe(v3Note.version)
    const v3Replaced = await memory.vStrReplace(proj.slug, {
      path: '/channel_private/auth.md',
      oldStr: 'Use Bearer tokens.',
      newStr: 'Use scoped Bearer tokens.',
      ifVersion: v3Note.version,
    })
    expect(v3Replaced.content).toContain('Use scoped Bearer tokens.')

    const exactHeader = topicDoc('Exact4K', 'Exact 4096-byte note', '')
    const exactBodyLen =
      PROJECT_MEMORY_MAX_TOPIC_BYTES - Buffer.byteLength(exactHeader, 'utf8')
    const exactDoc = topicDoc(
      'Exact4K',
      'Exact 4096-byte note',
      `KEEP${'x'.repeat(exactBodyLen - 4)}`,
    )
    expect(Buffer.byteLength(exactDoc, 'utf8')).toBe(
      PROJECT_MEMORY_MAX_TOPIC_BYTES,
    )
    const exactWritten = await memory.vWrite(proj.slug, {
      path: '/channel_private/exact4k.md',
      content: exactDoc,
      ifVersion: 'new',
    })
    const exactTouched = await memory.readFile(
      { layer: 'project', slug: proj.slug },
      'exact4k.md',
      { touchReadAt: true },
    )
    expect(exactTouched?.sizeBytes).toBe(PROJECT_MEMORY_MAX_TOPIC_BYTES)
    expect(exactTouched?.entry?.lastReadAt).toBeGreaterThan(0)
    const exactAfterTouch = await memory.vRead(
      proj.slug,
      '/channel_private/exact4k.md',
    )
    expect(exactAfterTouch?.sizeBytes).toBe(PROJECT_MEMORY_MAX_TOPIC_BYTES)
    expect(exactAfterTouch?.version).toBe(exactWritten.version)
    expect(
      (await memory.lint(proj.slug)).filter((r) => r.filename === 'exact4k.md'),
    ).toEqual([])
    const exactEdited = await memory.vStrReplace(proj.slug, {
      path: '/channel_private/exact4k.md',
      oldStr: 'KEEP',
      newStr: 'DONE',
      ifVersion: exactWritten.version,
    })
    expect(exactEdited.sizeBytes).toBe(PROJECT_MEMORY_MAX_TOPIC_BYTES)
  })

  test('supports all 6 virtual-path operations, OCC conflict merge-retry, and MEMORY.md maintenance', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({
      name: 'OCC Workflow',
      useAccountMemory: false,
    })

    // 1. vWrite with ifVersion: "new" creates file and updates MEMORY.md
    const writeInput: VirtualMemoryWriteInput = {
      path: '/channel_private/deploy.md',
      content: topicDoc(
        'Deploy Rules',
        'Read before cutting any desktop or CLI release',
        '- Run bun run quality\n- Wait for Liam before tagging',
      ),
      ifVersion: 'new',
    }
    const created: ProjectMemoryReadResult = await memory.vWrite(
      proj.slug,
      writeInput,
    )
    expect(created.path).toBe('/channel_private/deploy.md')
    expect(created.readOnly).toBe(false)
    expect(created.version).toMatch(/^[0-9a-f]{12}$/)
    expect(created.sizeBytes).toBe(Buffer.byteLength(created.content, 'utf8'))

    // MEMORY.md index automatically includes deploy.md
    const indexRead = await memory.vRead(
      proj.slug,
      `/channel_private/${PROJECT_MEMORY_INDEX_FILE}`,
    )
    expect(indexRead?.content).toContain('(deploy.md)')
    expect(indexRead?.content).toContain('Deploy Rules')

    // 2. ifVersion: "new" collision returns MemoryVersionConflictError with currentVersion + currentContent
    let newCollision: unknown
    try {
      await memory.vWrite(proj.slug, {
        path: '/channel_private/deploy.md',
        content: topicDoc('Deploy Rules', 'Duplicate attempt', 'Clobber body'),
        ifVersion: 'new',
      })
    } catch (err) {
      newCollision = err
    }
    expect(newCollision).toBeInstanceOf(MemoryVersionConflictError)
    const collisionDetail: ProjectMemoryConflictDetail = (
      newCollision as MemoryVersionConflictError
    ).detail
    expect(collisionDetail).toEqual({
      path: '/channel_private/deploy.md',
      expectedVersion: 'new',
      currentVersion: created.version,
      currentContent: created.content,
    })

    // 3. Concurrent two-writer OCC conflict -> semantic merge -> retry succeeds
    const readerA = (await memory.vRead(
      proj.slug,
      '/channel_private/deploy.md',
    ))!
    const readerB = (await memory.vRead(
      proj.slug,
      '/channel_private/deploy.md',
    ))!
    expect(readerA.version).toBe(readerB.version)

    const writerA = await memory.vWrite(proj.slug, {
      path: '/channel_private/deploy.md',
      content: `${readerA.content}- Verify Electron leaks=0\n`,
      ifVersion: readerA.version,
    })
    expect(writerA.version).not.toBe(readerA.version)

    let conflictErr: unknown
    try {
      await memory.vWrite(proj.slug, {
        path: '/channel_private/deploy.md',
        content: `${readerB.content}- Sync vela-website docs\n`,
        ifVersion: readerB.version,
      })
    } catch (err) {
      conflictErr = err
    }
    expect(conflictErr).toBeInstanceOf(MemoryVersionConflictError)
    const occ = conflictErr as MemoryVersionConflictError
    expect(occ.code).toBe('version_conflict')
    expect(occ.path).toBe('/channel_private/deploy.md')
    expect(occ.expectedVersion).toBe(readerB.version)
    expect(occ.currentVersion).toBe(writerA.version)
    expect(occ.currentContent).toContain('Verify Electron leaks=0')

    // Writer B merges using occ.currentContent and retries with occ.currentVersion
    const merged = await memory.vWrite(proj.slug, {
      path: '/channel_private/deploy.md',
      content: `${occ.currentContent}- Sync vela-website docs\n`,
      ifVersion: occ.currentVersion,
    })
    expect(merged.content).toContain('Verify Electron leaks=0')
    expect(merged.content).toContain('Sync vela-website docs')

    // 4. vAppend with mandatory 12-char ifVersion
    const appendInput: VirtualMemoryAppendInput = {
      path: '/channel_private/deploy.md',
      content: '- Run bun run i18n:check\n',
      ifVersion: merged.version,
    }
    const appended = await memory.vAppend(proj.slug, appendInput)
    expect(appended.content).toContain('- Run bun run i18n:check')
    await expect(
      memory.vAppend(proj.slug, {
        path: '/channel_private/deploy.md',
        content: '- Stale append\n',
        ifVersion: merged.version,
      }),
    ).rejects.toBeInstanceOf(MemoryVersionConflictError)

    // 5. vStrReplace: unique match succeeds, 0-match & multi-match reject without mutating
    const replaceInput: VirtualMemoryStrReplaceInput = {
      path: '/channel_private/deploy.md',
      oldStr: 'Wait for Liam before tagging',
      newStr: 'Wait for Liam sign-off before git tag',
      ifVersion: appended.version,
    }
    const replaced = await memory.vStrReplace(proj.slug, replaceInput)
    expect(replaced.content).toContain('Wait for Liam sign-off before git tag')

    await expect(
      memory.vStrReplace(proj.slug, {
        path: '/channel_private/deploy.md',
        oldStr: 'string that does not exist',
        newStr: 'noop',
        ifVersion: replaced.version,
      }),
    ).rejects.toThrow(/matched 0 times/i)

    await expect(
      memory.vStrReplace(proj.slug, {
        path: '/channel_private/deploy.md',
        oldStr: '- ',
        newStr: '* ',
        ifVersion: replaced.version,
      }),
    ).rejects.toThrow(/matched multiple times/i)

    // Overlapping multi-match ("aa" in "aaa") also rejected
    const overlapDoc = await memory.vWrite(proj.slug, {
      path: '/channel_private/overlap.md',
      content: topicDoc('Overlap', 'Test overlapping match', 'aaa'),
      ifVersion: 'new',
    })
    await expect(
      memory.vStrReplace(proj.slug, {
        path: '/channel_private/overlap.md',
        oldStr: 'aa',
        newStr: 'bb',
        ifVersion: overlapDoc.version,
      }),
    ).rejects.toThrow(/matched multiple times/i)

    // 6. vDelete removes topic file & updates MEMORY.md, rejects stale version & MEMORY.md
    await expect(
      memory.vDelete(proj.slug, {
        path: `/channel_private/${PROJECT_MEMORY_INDEX_FILE}`,
        ifVersion: indexRead!.version,
      }),
    ).rejects.toThrow(/Cannot delete reserved memory index/i)

    await expect(
      memory.vDelete(proj.slug, {
        path: '/channel_private/deploy.md',
        ifVersion: appended.version,
      }),
    ).rejects.toBeInstanceOf(MemoryVersionConflictError)

    const delInput: VirtualMemoryDeleteInput = {
      path: '/channel_private/deploy.md',
      ifVersion: replaced.version,
    }
    const deleted: VirtualMemoryDeleteResult = await memory.vDelete(
      proj.slug,
      delInput,
    )
    expect(deleted).toEqual({
      path: '/channel_private/deploy.md',
      deleted: true,
    })
    expect(
      await memory.vRead(proj.slug, '/channel_private/deploy.md'),
    ).toBeNull()
    const indexAfterDel = await memory.vRead(
      proj.slug,
      `/channel_private/${PROJECT_MEMORY_INDEX_FILE}`,
    )
    expect(indexAfterDel?.content).not.toContain('(deploy.md)')
  })

  test('enforces read-only /channel_private/managed/ and /account/ layers, useAccountMemory gate, and includePreview', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({
      name: 'Virtual Layers',
      useAccountMemory: true,
    })
    const layout = store.layoutFor(proj.slug)

    // Empty instructions.md is omitted from vList AND returns null on vRead (P2 parity)
    expect(
      await memory.vRead(proj.slug, '/channel_private/managed/instructions.md'),
    ).toBeNull()
    expect(
      (
        await memory.vList(proj.slug, {
          pathPrefix: '/channel_private/managed/',
        })
      ).entries,
    ).toEqual([])

    // Populate instructions.md (projected to /channel_private/managed/instructions.md)
    // and a physical file in memory/managed/policy.md
    await store.writeInstructions(
      proj.slug,
      'Always keep PRs focused and strictly <= 800 lines per file.',
    )
    writeFileSync(
      join(layout.managedMemoryDir, 'policy.md'),
      '---\nname: Security Policy\ndescription: Read before editing auth\n---\n\nNever bypass ACL.\n',
      { mode: 0o600 },
    )

    // Populate account memory and one long-body project topic note
    const acct = await memory.save(
      { layer: 'account' },
      {
        name: 'Global Style',
        description: 'Cross-project preferences',
        type: 'user',
        content: 'Prefer Bun tests and English comments.',
      },
    )
    const longBody = 'A'.repeat(350)
    await memory.vWrite(proj.slug, {
      path: '/channel_private/notes.md',
      content: topicDoc(
        'Long Notes',
        'Read when testing preview cap',
        longBody,
      ),
      ifVersion: 'new',
    })

    // vList with includePreview: true
    const listOpts: VirtualMemoryListOptions = { includePreview: true }
    const allList: VirtualMemoryListResult = await memory.vList(
      proj.slug,
      listOpts,
    )
    expect(allList.trustNotice).toBe(PROJECT_MEMORY_TRUST_NOTICE)
    const paths = allList.entries.map((e: ProjectMemoryVirtualEntry) => e.path)
    expect(paths).toContain('/channel_private/MEMORY.md')
    expect(paths).toContain('/channel_private/notes.md')
    expect(paths).toContain('/channel_private/managed/instructions.md')
    expect(paths).toContain('/channel_private/managed/policy.md')
    expect(paths).toContain(`/account/${acct.filename}`)

    const notesEntry = allList.entries.find(
      (e) => e.path === '/channel_private/notes.md',
    )!
    expect(notesEntry.readOnly).toBe(false)
    expect(notesEntry.preview).toBeDefined()
    expect(notesEntry.preview!.length).toBeLessThanOrEqual(240)
    expect(notesEntry.preview!.endsWith('...')).toBe(true)

    const instEntry = allList.entries.find(
      (e) => e.path === '/channel_private/managed/instructions.md',
    )!
    expect(instEntry.readOnly).toBe(true)
    expect(instEntry.preview).toContain('<= 800 lines')

    // vList without includePreview omits preview property
    const noPreview = await memory.vList(proj.slug, {
      pathPrefix: '/channel_private/managed/',
    })
    expect(noPreview.entries.map((e) => e.path)).toEqual([
      '/channel_private/managed/instructions.md',
      '/channel_private/managed/policy.md',
    ])
    expect(noPreview.entries.every((e) => e.preview === undefined)).toBe(true)
    expect(noPreview.entries.every((e) => e.readOnly)).toBe(true)

    // vRead works on managed/ and account/
    const instRead = await memory.vRead(
      proj.slug,
      '/channel_private/managed/instructions.md',
    )
    expect(instRead?.readOnly).toBe(true)
    expect(instRead?.content).toContain('<= 800 lines')

    const acctRead = await memory.vRead(proj.slug, `/account/${acct.filename}`)
    expect(acctRead?.readOnly).toBe(true)
    expect(acctRead?.content).toContain('Bun tests')

    // Writes/appends/replace/delete to managed/ and /account/ are strictly rejected
    for (const roPath of [
      '/channel_private/managed/instructions.md',
      '/channel_private/managed/new.md',
      `/account/${acct.filename}`,
      '/account/new.md',
    ]) {
      await expect(
        memory.vWrite(proj.slug, {
          path: roPath,
          content: topicDoc('Hack', 'Try write', 'nope'),
          ifVersion: 'new',
        }),
      ).rejects.toThrow(/read-only/i)
      await expect(
        memory.vAppend(proj.slug, {
          path: roPath,
          content: 'nope',
          ifVersion: instRead!.version,
        }),
      ).rejects.toThrow(/read-only/i)
      await expect(
        memory.vStrReplace(proj.slug, {
          path: roPath,
          oldStr: 'a',
          newStr: 'b',
          ifVersion: instRead!.version,
        }),
      ).rejects.toThrow(/read-only/i)
      await expect(
        memory.vDelete(proj.slug, {
          path: roPath,
          ifVersion: instRead!.version,
        }),
      ).rejects.toThrow(/read-only/i)
    }

    // Disabling useAccountMemory hides /account/ in vList and blocks vRead loudly
    await store.updateProject(proj.slug, { useAccountMemory: false })
    const acctListOff = await memory.vList(proj.slug, {
      pathPrefix: '/account/',
    })
    expect(acctListOff.entries).toEqual([])
    await expect(
      memory.vRead(proj.slug, `/account/${acct.filename}`),
    ).rejects.toThrow(/Account memory is disabled/i)

    // Regression (P1 #4): symlinked memory root directory fails closed on vList even if empty
    const emptyExternal = mkdtempSync(join(tmpdir(), 'vela-mem-empty-ext-'))
    scratchDirs.push(emptyExternal)
    await store.updateProject(proj.slug, { useAccountMemory: true })
    rmSync(store.root.accountMemoryDir, { recursive: true, force: true })
    symlinkSync(emptyExternal, store.root.accountMemoryDir)
    await expect(
      memory.vList(proj.slug, { pathPrefix: '/account/' }),
    ).rejects.toThrow(/symlink/i)

    rmSync(layout.managedMemoryDir, { recursive: true, force: true })
    symlinkSync(emptyExternal, layout.managedMemoryDir)
    await expect(
      memory.vList(proj.slug, { pathPrefix: '/channel_private/managed/' }),
    ).rejects.toThrow(/symbolic link/i)
  })

  test('enforces 4 KB UTF-8 byte cap, <= 80-char description, MEMORY.md 200-line cap, and oversized_note lint', async () => {
    const { store, memory } = makeHarness()
    const proj = await store.createProject({
      name: 'Validation',
      useAccountMemory: false,
    })

    // Exact 80-char description passes; 81-char description fails
    const desc80 = 'd'.repeat(PROJECT_MEMORY_MAX_DESCRIPTION_CHARS)
    const ok80 = await memory.vWrite(proj.slug, {
      path: '/channel_private/desc80.md',
      content: topicDoc('Desc80', desc80, 'Valid body'),
      ifVersion: 'new',
    })
    expect(ok80.version).toMatch(/^[0-9a-f]{12}$/)

    const desc81 = 'd'.repeat(PROJECT_MEMORY_MAX_DESCRIPTION_CHARS + 1)
    await expect(
      memory.vWrite(proj.slug, {
        path: '/channel_private/desc81.md',
        content: topicDoc('Desc81', desc81, 'Too long description'),
        ifVersion: 'new',
      }),
    ).rejects.toThrow(/80 characters/i)

    // Missing description fails
    await expect(
      memory.vWrite(proj.slug, {
        path: '/channel_private/nodesc.md',
        content: '---\nname: Missing Desc\n---\n\nBody\n',
        ifVersion: 'new',
      }),
    ).rejects.toThrow(/missing required one-line "description"/i)

    // Multi-byte UTF-8 CJK: character count < 4096 but UTF-8 byte length > 4096 MUST reject!
    const cjkOver4kb = topicDoc('CJK', 'UTF-8 byte guard', '中'.repeat(1500))
    expect(cjkOver4kb.length).toBeLessThan(PROJECT_MEMORY_MAX_TOPIC_BYTES)
    expect(Buffer.byteLength(cjkOver4kb, 'utf8')).toBeGreaterThan(
      PROJECT_MEMORY_MAX_TOPIC_BYTES,
    )
    await expect(
      memory.vWrite(proj.slug, {
        path: '/channel_private/cjk.md',
        content: cjkOver4kb,
        ifVersion: 'new',
      }),
    ).rejects.toThrow(/4096-byte limit/i)

    // vAppend pushing a topic file over 4,096 bytes rejects without modifying the file
    const nearLimitHeader = topicDoc('NearLimit', 'Size boundary test', '')
    const padLen =
      PROJECT_MEMORY_MAX_TOPIC_BYTES -
      Buffer.byteLength(nearLimitHeader, 'utf8') -
      10
    const nearLimit = await memory.vWrite(proj.slug, {
      path: '/channel_private/near.md',
      content: topicDoc('NearLimit', 'Size boundary test', 'a'.repeat(padLen)),
      ifVersion: 'new',
    })
    await expect(
      memory.vAppend(proj.slug, {
        path: '/channel_private/near.md',
        content: 'b'.repeat(64),
        ifVersion: nearLimit.version,
      }),
    ).rejects.toThrow(/4096-byte limit/i)

    // Direct MEMORY.md write allows up to 200 lines (> 4 KB allowed) and rejects 201 lines
    const idxCur = (await memory.vRead(
      proj.slug,
      `/channel_private/${PROJECT_MEMORY_INDEX_FILE}`,
    ))!
    const valid200Lines = [
      '# Memory Index',
      ...Array.from(
        { length: PROJECT_MEMORY_MAX_INDEX_LINES - 1 },
        (_, i) => `- [Topic ${i}](topic_${i}.md) — ${'x'.repeat(25)}`,
      ),
    ].join('\n')
    expect(Buffer.byteLength(valid200Lines, 'utf8')).toBeGreaterThan(
      PROJECT_MEMORY_MAX_TOPIC_BYTES,
    )
    const writtenIdx = await memory.vWrite(proj.slug, {
      path: `/channel_private/${PROJECT_MEMORY_INDEX_FILE}`,
      content: `${valid200Lines}\n`,
      ifVersion: idxCur.version,
    })
    expect(writtenIdx.content).toContain('Topic 198')

    await expect(
      memory.vWrite(proj.slug, {
        path: `/channel_private/${PROJECT_MEMORY_INDEX_FILE}`,
        content: `${valid200Lines}\n- [Overflow](overflow.md) — line 201\n`,
        ifVersion: writtenIdx.version,
      }),
    ).rejects.toThrow(/200 lines/i)

    // Regression (P1 #3): trailing blank newlines cannot bypass the 200-line cap
    await expect(
      memory.vWrite(proj.slug, {
        path: `/channel_private/${PROJECT_MEMORY_INDEX_FILE}`,
        content: `# Memory Index\n${'\n'.repeat(300)}`,
        ifVersion: writtenIdx.version,
      }),
    ).rejects.toThrow(/200 lines/i)

    // Legacy UI save > 4,096 bytes stays compatible, triggers `oversized_note` in lint(),
    // and validates cleanly against wire protocol Zod schemas (P1 #2)
    const legacyLarge = await memory.save(
      { layer: 'project', slug: proj.slug },
      {
        name: 'Legacy Large Runbook',
        description: 'Legacy note over 4KB',
        type: 'project',
        content: 'L'.repeat(5_000),
      },
    )
    const reports = await memory.lint(proj.slug)
    const largeReport = reports.find((r) => r.filename === legacyLarge.filename)
    expect(largeReport).toBeDefined()
    expect(largeReport!.issues.some((i) => i.kind === 'oversized_note')).toBe(
      true,
    )
    expect(
      PROJECTS_RESOURCE_MODELS.ProjectMemoryLintReport.safeParse(largeReport)
        .success,
    ).toBe(true)
    expect(
      ProjectThreadRefSchema.safeParse({
        id: 'thr_1',
        title: 'Wire parity',
        rootMessageId: 'msg_root01',
        terminalAddress: 't1',
        machine: null,
        engine: 'claude',
        status: 'working',
        pinned: false,
        createdAt: 1,
        updatedAt: 1,
      }).success,
    ).toBe(true)
  })
})
