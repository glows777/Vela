import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canonicalP2PKey,
  DEFAULT_PROJECT_ENGINE_DEFAULTS,
  ProjectStore,
} from '../../src/main/projects/store.ts'
import {
  DEFAULT_WORKTREE_SETUP_SCRIPT,
  type LibraryArtifactProvenance,
  type LibraryLinkedFolder,
  type LibraryManifest,
  type LibraryNode,
  type LibraryNodeKind,
  PROJECT_GOAL_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  type ProjectRoutine,
  type ProjectThreadRef,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []

function makeStore(): { agentDir: string; store: ProjectStore } {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-store-'))
  scratchDirs.push(agentDir)
  return { agentDir, store: new ProjectStore({ agentDir, env: {} }) }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ProjectStore atomic CRUD', () => {
  test('creates, reads, lists, updates, archives, unarchives, and deletes projects with 0600/0700 perms', async () => {
    const { store } = makeStore()

    const alpha = await store.createProject({
      name: 'Alpha Workspace',
      goal: 'Ship Projects v2',
      repos: [
        {
          id: 'repo-main',
          path: '/tmp/alpha',
          machine: null,
          defaultBranch: 'main',
          label: 'local',
        },
        {
          id: 'repo-remote',
          path: '/Users/dev/alpha',
          machine: 'mbp',
          defaultBranch: 'main',
        },
      ],
      pinned: true,
    })

    expect(alpha.slug).toBe('alpha-workspace')
    expect(alpha.engineDefaults).toEqual(DEFAULT_PROJECT_ENGINE_DEFAULTS)
    expect(alpha.worktreeSetupScript).toBe(DEFAULT_WORKTREE_SETUP_SCRIPT)
    expect(alpha.useAccountMemory).toBe(true)
    expect(alpha.p2pEnabled).toBe(true)
    expect(alpha.archived).toBe(false)

    // Verify private permissions on dirs & files
    const layout = store.layoutFor(alpha.slug)
    expect(statSync(layout.projectDir).mode & 0o777).toBe(0o700)
    expect(statSync(layout.workspaceDir).mode & 0o777).toBe(0o700)
    expect(statSync(layout.memoryDir).mode & 0o777).toBe(0o700)
    expect(statSync(layout.managedMemoryDir).mode & 0o777).toBe(0o700)
    expect(statSync(layout.libraryDir).mode & 0o777).toBe(0o700)
    expect(statSync(layout.artifactsDir).mode & 0o777).toBe(0o700)
    expect(statSync(layout.projectFile).mode & 0o777).toBe(0o600)
    expect(statSync(layout.instructionsFile).mode & 0o777).toBe(0o600)
    expect(statSync(layout.threadsFile).mode & 0o777).toBe(0o600)
    expect(statSync(layout.routinesFile).mode & 0o777).toBe(0o600)
    expect(statSync(layout.memoryIndexFile).mode & 0o777).toBe(0o600)
    expect(statSync(layout.libraryManifestFile).mode & 0o777).toBe(0o600)

    // Duplicate display name auto-suffixes slug; explicit duplicate slug rejects loudly
    const alpha2 = await store.createProject({ name: 'Alpha Workspace' })
    expect(alpha2.slug).toBe('alpha-workspace-2')
    await expect(
      store.createProject({ name: 'Dup', slug: 'alpha-workspace' }),
    ).rejects.toThrow(/already exists/i)

    // Pinned sorts ahead of unpinned
    const activeList = await store.listProjects()
    expect(activeList.map((p) => p.slug)).toEqual([
      'alpha-workspace',
      'alpha-workspace-2',
    ])

    // Archive hides by default without deleting files, unarchive restores
    await store.writeInstructions(alpha.slug, 'Keep changes small.')
    await store.archiveProject(alpha.slug)
    expect((await store.listProjects()).map((p) => p.slug)).toEqual([
      'alpha-workspace-2',
    ])
    expect(
      (await store.listProjects({ includeArchived: true })).map((p) => p.slug),
    ).toEqual(['alpha-workspace', 'alpha-workspace-2'])
    expect(await store.readInstructions(alpha.slug)).toBe('Keep changes small.')

    await store.unarchiveProject(alpha.slug)
    expect((await store.getProject(alpha.slug))?.archived).toBe(false)

    // Delete removes project cleanly
    expect(await store.deleteProject(alpha2.slug)).toBe(true)
    expect(await store.deleteProject(alpha2.slug)).toBe(false)
    expect(await store.getProject(alpha2.slug)).toBeNull()

    // Updating a missing slug never leaves a ghost directory that blocks later createProject
    await expect(
      store.updateProject('ghost-slug', { name: 'Ghost' }),
    ).rejects.toThrow(/does not exist/i)
    expect(existsSync(store.layoutFor('ghost-slug').projectDir)).toBe(false)
    const createdGhost = await store.createProject({
      name: 'Ghost',
      slug: 'ghost-slug',
    })
    expect(createdGhost.slug).toBe('ghost-slug')
  })

  test('enforces goal <= 8,000 chars and instructions.md <= 16,000 chars loudly', async () => {
    const { store } = makeStore()
    await expect(
      store.createProject({
        name: 'Too Long Goal',
        goal: 'g'.repeat(PROJECT_GOAL_MAX_CHARS + 1),
      }),
    ).rejects.toThrow(/8000/)

    const proj = await store.createProject({ name: 'Limits' })
    const exactMax = 'x'.repeat(PROJECT_INSTRUCTIONS_MAX_CHARS)
    await store.writeInstructions(proj.slug, exactMax)
    expect(await store.readInstructions(proj.slug)).toBe(exactMax)

    await expect(
      store.writeInstructions(
        proj.slug,
        'x'.repeat(PROJECT_INSTRUCTIONS_MAX_CHARS + 1),
      ),
    ).rejects.toThrow(/16000/)

    // active-work.md round-trips cleanly
    await store.writeActiveWork(
      proj.slug,
      '## Active work\n- Slice A1 in progress\n',
    )
    expect(await store.readActiveWork(proj.slug)).toContain('Slice A1')
  })

  test('manages threads.json, routines.json, and throws loudly on corrupt JSON', async () => {
    const { store } = makeStore()
    const proj = await store.createProject({ name: 'Runtime' })
    const now = Date.now()

    const thread: ProjectThreadRef = {
      id: 'thr_1',
      title: 'Implement atomic storage',
      rootMessageId: 'msg_root01',
      terminalAddress: 'mbp/t42',
      machine: 'mbp',
      engine: 'codex',
      repoId: 'repo-1',
      worktreePath: '/tmp/wt/a1',
      branch: 'projects-v2/a1',
      baseRef: 'origin/main',
      status: 'working',
      pinned: false,
      createdAt: now,
      updatedAt: now,
    }
    await store.upsertThread(proj.slug, thread)
    await store.upsertThread(proj.slug, {
      ...thread,
      status: 'ready_for_review',
    })
    const threads = await store.listThreads(proj.slug)
    expect(threads).toHaveLength(1)
    expect(threads[0]!.status).toBe('ready_for_review')
    expect(threads[0]!.rootMessageId).toBe('msg_root01')
    expect(await store.removeThread(proj.slug, 'thr_1')).toBe(true)
    expect(await store.removeThread(proj.slug, 'thr_1')).toBe(false)

    const routine: ProjectRoutine = {
      id: 'rtn_1',
      name: 'Nightly audit',
      prompt: 'Check CI health',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'UTC' },
      engine: { engine: 'claude', effort: 'medium' },
      lastRunAt: now,
      lastRunStatus: 'no_output',
      createdAt: now,
      updatedAt: now,
    }
    await store.upsertRoutine(proj.slug, routine)
    expect(await store.listRoutines(proj.slug)).toHaveLength(1)
    expect(await store.removeRoutine(proj.slug, 'rtn_1')).toBe(true)

    // Corrupt threads.json fails loudly rather than silently returning []
    writeFileSync(store.layoutFor(proj.slug).threadsFile, '{"not":"an array"}')
    await expect(store.listThreads(proj.slug)).rejects.toThrow(
      /expected an array/i,
    )
  })

  test('manages canonical undirected P2P grants and revokes all grants when p2pEnabled turns off or project is deleted', async () => {
    const { store } = makeStore()
    const a = await store.createProject({ name: 'Beta' })
    const b = await store.createProject({ name: 'Alpha' })
    const c = await store.createProject({ name: 'Gamma' })

    expect(canonicalP2PKey('beta', 'alpha')).toEqual({
      key: 'alpha:beta',
      projects: ['alpha', 'beta'],
    })
    expect(() => canonicalP2PKey('alpha', 'alpha')).toThrow(/itself/i)

    const grant = await store.grantP2PAlwaysAllow(a.slug, b.slug)
    expect(grant.key).toBe('alpha:beta')
    expect(await store.hasP2PGrant('alpha', 'beta')).toBe(true)
    expect(await store.hasP2PGrant('beta', 'alpha')).toBe(true)

    await store.grantP2PAlwaysAllow(b.slug, c.slug)
    expect((await store.listP2PGrants('alpha')).map((g) => g.key)).toEqual([
      'alpha:beta',
      'alpha:gamma',
    ])

    // Non-existent project slug cannot receive Always allow grants
    await expect(
      store.grantP2PAlwaysAllow('alpha', 'nonexistent-peer'),
    ).rejects.toThrow(/does not exist/i)

    // Disabling p2pEnabled immediately clears all Always allow grants for that project
    await store.updateProject('alpha', { p2pEnabled: false })
    expect(await store.hasP2PGrant('alpha', 'beta')).toBe(false)
    expect(await store.hasP2PGrant('alpha', 'gamma')).toBe(false)
    await expect(store.grantP2PAlwaysAllow('alpha', 'beta')).rejects.toThrow(
      /p2pEnabled is false/i,
    )

    // Re-enabling allows new grant; revoking and deleting clean up properly
    await store.updateProject('alpha', { p2pEnabled: true })
    await store.grantP2PAlwaysAllow('beta', 'gamma')
    await store.grantP2PAlwaysAllow('alpha', 'beta')
    expect(await store.revokeP2PGrant('beta', 'alpha')).toBe(true)
    expect(await store.revokeP2PGrant('beta', 'alpha')).toBe(false)

    await store.deleteProject('gamma')
    expect(await store.hasP2PGrant('beta', 'gamma')).toBe(false)
  })

  test('verifies shared Library domain contract shapes for Slice A2 consumers', () => {
    const kind: LibraryNodeKind = 'file'
    const folder: LibraryLinkedFolder = {
      id: 'lnk_1',
      name: 'docs',
      hostPath: '/tmp/docs',
      addedAt: 1,
    }
    const provenance: LibraryArtifactProvenance = {
      relativePath: 'Artifacts/report.md',
      sourceThreadId: 'thr_1',
      sourceThreadTitle: 'Audit thread',
      createdAt: 1,
    }
    const node: LibraryNode = {
      path: 'Artifacts/report.md',
      name: 'report.md',
      kind,
      sizeBytes: 128,
      updatedAt: 1,
      sourceThreadId: provenance.sourceThreadId,
    }
    const manifest: LibraryManifest = {
      schemaVersion: 1,
      updatedAt: 1,
      linkedFolders: [folder],
      artifacts: { [provenance.relativePath]: provenance },
    }
    expect(node.kind).toBe('file')
    expect(manifest.linkedFolders).toHaveLength(1)
  })
})
