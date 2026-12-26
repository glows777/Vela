import { afterEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'

const scratchDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function makeEnv() {
  const agentDir = makeTempDir('vela-lib-sec-')
  const store = new ProjectStore({ agentDir, env: {} })
  const library = new ProjectLibraryService({ agentDir, env: {}, store })
  return { agentDir, store, library }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ProjectLibraryService security containment', () => {
  test('rejects path traversal, NUL bytes, absolute paths, backslashes, and reserved metadata tampering', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Security Paths' })

    const invalidManagedPaths = [
      '',
      '   ',
      '../secret.txt',
      'a/../../secret.txt',
      'a\\..\\secret.txt',
      './note.md',
      'a//b.md',
      '/etc/passwd',
      'C:/Windows/win.ini',
      'bad\0name.md',
      '.manifest.json',
      '.MANIFEST.JSON',
      'nested/.manifest.json',
      '.manifest.json.tmp.123.abc',
      '@linked',
      '@linked/lnk_1/file.md',
      'artifacts/wrong-case.md',
    ]

    for (const badPath of invalidManagedPaths) {
      await expect(
        library.writeFile(proj.slug, { relativePath: badPath, content: 'x' }),
      ).rejects.toThrow()
      await expect(library.createFolder(proj.slug, badPath)).rejects.toThrow()
    }

    // Reading reserved metadata or traversal paths fails loudly
    for (const badRead of [
      '../project.json',
      'Artifacts/../../project.json',
      '/etc/passwd',
      'bad\0.md',
      '.manifest.json',
      '.MANIFEST.JSON',
      'Artifacts',
    ]) {
      await expect(library.readFile(proj.slug, badRead)).rejects.toThrow()
    }

    // Registering artifacts outside Artifacts/ or with traversal fails loudly
    for (const badArtifact of [
      '../outside.md',
      'Artifacts/../outside.md',
      'Artifacts',
      '/tmp/evil.md',
      '.manifest.json',
      'artifacts/lower.md',
    ]) {
      await expect(
        library.registerArtifact(proj.slug, {
          relativePath: badArtifact,
          content: 'evil',
          sourceThreadId: 'thr_1',
        }),
      ).rejects.toThrow()
    }

    // Removing reserved metadata or traversal paths fails loudly
    for (const badRemove of [
      '../project.json',
      '.manifest.json',
      '.MANIFEST.JSON',
      'Artifacts',
      'artifacts',
    ]) {
      await expect(library.removeEntry(proj.slug, badRemove)).rejects.toThrow()
    }

    // Uploading a source file whose basename is `.manifest.json` fails loudly
    const uploadSrc = makeTempDir('vela-upload-reserved-')
    const badSrcFile = join(uploadSrc, '.manifest.json')
    writeFileSync(badSrcFile, '{}')
    await expect(
      library.uploadFile(proj.slug, { sourcePath: badSrcFile }),
    ).rejects.toThrow(/reserved library metadata/i)

    // Cross-project isolation: linking Vela's agentDir or another project's directory fails loudly
    const otherProj = await store.createProject({ name: 'Other Private' })
    await expect(
      library.linkLocalFolder(proj.slug, {
        hostPath: store.layoutFor(otherProj.slug).projectDir,
      }),
    ).rejects.toThrow(/private data root/i)
    await expect(
      library.linkLocalFolder(proj.slug, { hostPath: store.root.agentDir }),
    ).rejects.toThrow(/private data root/i)
  })

  test('rejects symlinks and hardlinks inside managed library/ and .manifest.json tampering', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Symlink Guard' })
    const layout = store.layoutFor(proj.slug)

    const outside = makeTempDir('vela-outside-secret-')
    const secretFile = join(outside, 'secret.txt')
    writeFileSync(secretFile, 'TOP SECRET')

    // 1. Symlinked file inside library/ pointing outside
    const evilFileLink = join(layout.libraryDir, 'evil.txt')
    symlinkSync(secretFile, evilFileLink)
    await expect(library.listTree(proj.slug)).rejects.toThrow(/symbolic link/i)
    await expect(library.readFile(proj.slug, 'evil.txt')).rejects.toThrow(
      /symbolic link/i,
    )
    await expect(
      library.writeFile(proj.slug, {
        relativePath: 'evil.txt',
        content: 'overwrite attempt',
      }),
    ).rejects.toThrow(/symbolic link/i)
    await expect(library.removeEntry(proj.slug, 'evil.txt')).rejects.toThrow(
      /symbolic link/i,
    )
    rmSync(evilFileLink)

    // 2. Symlinked directory inside library/ pointing outside
    const evilDirLink = join(layout.libraryDir, 'escape-dir')
    symlinkSync(outside, evilDirLink)
    await expect(
      library.readFile(proj.slug, 'escape-dir/secret.txt'),
    ).rejects.toThrow(/symbolic link/i)
    await expect(
      library.writeFile(proj.slug, {
        relativePath: 'escape-dir/pwn.txt',
        content: 'nope',
      }),
    ).rejects.toThrow(/symbolic link/i)
    await expect(
      library.createFolder(proj.slug, 'escape-dir/sub'),
    ).rejects.toThrow(/symbolic link/i)
    rmSync(evilDirLink)

    // 3. Dangling symlink inside Artifacts/
    const dangling = join(layout.artifactsDir, 'dangling.md')
    symlinkSync(join(outside, 'missing.md'), dangling)
    await expect(
      library.registerArtifact(proj.slug, {
        relativePath: 'dangling.md',
        sourceThreadId: 'thr_1',
      }),
    ).rejects.toThrow(/symbolic link/i)
    rmSync(dangling)

    // 4. Hard-linked file inside library/
    const hardLinked = join(layout.libraryDir, 'hard.txt')
    linkSync(secretFile, hardLinked)
    await expect(library.listTree(proj.slug)).rejects.toThrow(/hard-linked/i)
    await expect(library.readFile(proj.slug, 'hard.txt')).rejects.toThrow(
      /hard-linked/i,
    )
    await expect(
      library.writeFile(proj.slug, { relativePath: 'hard.txt', content: 'x' }),
    ).rejects.toThrow(/hard-linked/i)
    await expect(library.removeEntry(proj.slug, 'hard.txt')).rejects.toThrow(
      /hard-linked/i,
    )
    rmSync(hardLinked)

    // 5. Symlinked .manifest.json tampering
    const fakeManifest = join(outside, 'fake-manifest.json')
    writeFileSync(
      fakeManifest,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 1,
        linkedFolders: [],
        artifacts: {},
      }),
    )
    rmSync(layout.libraryManifestFile)
    symlinkSync(fakeManifest, layout.libraryManifestFile)
    await expect(library.listTree(proj.slug)).rejects.toThrow(/symbolic link/i)
    rmSync(layout.libraryManifestFile)

    // 6. Hard-linked .manifest.json tampering
    linkSync(fakeManifest, layout.libraryManifestFile)
    await expect(library.listTree(proj.slug)).rejects.toThrow(/hard-linked/i)
  })

  test('confines linked local folder reads strictly inside canonical realpath and blocks symlink escapes & root swaps', async () => {
    const { store, library } = makeEnv()
    const proj = await store.createProject({ name: 'Linked Containment' })

    const outside = makeTempDir('vela-linked-outside-')
    const outsideSecret = join(outside, 'creds.txt')
    writeFileSync(outsideSecret, 'DO NOT EXPOSE')

    const linkedDir = makeTempDir('vela-linked-safe-')
    mkdirSync(join(linkedDir, 'sub'), { recursive: true })
    writeFileSync(join(linkedDir, 'sub', 'inside.md'), 'Safe inside content')
    // Valid in-bounds file symlink (strictly inside linkedDir)
    symlinkSync(
      join(linkedDir, 'sub', 'inside.md'),
      join(linkedDir, 'alias-inside.md'),
    )
    // Escaping file symlink (points outside linkedDir)
    symlinkSync(outsideSecret, join(linkedDir, 'escape-file.txt'))
    // Escaping directory symlink (points outside linkedDir)
    symlinkSync(outside, join(linkedDir, 'escape-dir'))
    // Dangling symlink
    symlinkSync(join(outside, 'no-such-file'), join(linkedDir, 'dangling.txt'))
    // Self-referential directory symlink cycle
    symlinkSync(linkedDir, join(linkedDir, 'loop'))

    const linked = await library.linkLocalFolder(proj.slug, {
      hostPath: linkedDir,
      name: 'docs',
    })

    // listTree does not loop infinitely and NEVER leaks escaping symlinks or external dir entries
    const tree = await library.listTree(proj.slug)
    const linkedNode = tree.nodes.find((n) => n.linkedFolderId === linked.id)!
    const childNames = linkedNode.children!.map((c) => c.name)
    expect(childNames).toContain('sub')
    expect(childNames).toContain('alias-inside.md')
    expect(childNames).not.toContain('escape-file.txt')
    expect(childNames).not.toContain('escape-dir')
    expect(childNames).not.toContain('dangling.txt')
    expect(childNames).not.toContain('loop')

    // In-bounds symlink reads safely
    const safeRead = await library.readFile(
      proj.slug,
      `@linked/${linked.id}/alias-inside.md`,
    )
    expect(safeRead.content).toBe('Safe inside content')

    // Escaping symlinks, traversal, and dangling links are all loudly rejected on readFile
    await expect(
      library.readFile(proj.slug, `@linked/${linked.id}/escape-file.txt`),
    ).rejects.toThrow(/escaping linked folder/i)
    await expect(
      library.readFile(proj.slug, `@linked/${linked.id}/escape-dir/creds.txt`),
    ).rejects.toThrow(/escaping linked folder/i)
    await expect(
      library.readFile(proj.slug, `@linked/${linked.id}/dangling.txt`),
    ).rejects.toThrow(/dangling/i)
    await expect(
      library.readFile(proj.slug, `@linked/${linked.id}/../creds.txt`),
    ).rejects.toThrow(/traversal/i)
    await expect(
      library.readFile(proj.slug, '../creds.txt', {
        linkedFolderId: linked.id,
      }),
    ).rejects.toThrow(/traversal/i)

    // Swapping the linked folder root itself with a symlink to `outside` after linking is caught loudly
    rmSync(linkedDir, { recursive: true, force: true })
    symlinkSync(outside, linkedDir)
    const statuses = await library.listLinkedFolders(proj.slug)
    expect(statuses[0]!.exists).toBe(false)
    expect(statuses[0]!.brokenReason).toMatch(/symbolic link/i)
    await expect(
      library.readFile(proj.slug, `@linked/${linked.id}/creds.txt`),
    ).rejects.toThrow(/symbolic link/i)
  })
})
