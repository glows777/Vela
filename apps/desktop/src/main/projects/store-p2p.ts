/**
 * Atomic filesystem persistence helpers for the undirected `p2p-grants.json`
 * cross-project authorization table (`min(A,B):max(A,B)`).
 */

import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  P2PGrant,
  P2PGrantTable,
  ProjectRecord,
} from '../../shared/projects.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readJsonStrict,
  withFileLock,
  writeJsonAtomic,
} from './atomic-fs.ts'
import {
  assertContainedPath,
  assertValidProjectSlug,
  type VelaProjectsRootLayout,
} from './paths.ts'
import { canonicalP2PKey, validateP2PGrantTable } from './store-schemas.ts'

const MAX_P2P_JSON_BYTES = 4 * 1024 * 1024

function createEmptyP2PGrantTable(now = Date.now()): P2PGrantTable {
  return { schemaVersion: 1, updatedAt: now, grants: {} }
}

async function pathExistsNoFollow(targetPath: string): Promise<boolean> {
  const stat = await lstat(targetPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  return stat !== null
}

function p2pLockFileOf(root: VelaProjectsRootLayout): string {
  return assertContainedPath(
    root.projectsRoot,
    join(root.projectsRoot, '.p2p-grants.lock'),
  )
}

async function readP2PTable(
  root: VelaProjectsRootLayout,
): Promise<P2PGrantTable> {
  const table = await readJsonStrict(
    root.p2pGrantsFile,
    validateP2PGrantTable,
    { rootBoundary: root.projectsRoot, maxBytes: MAX_P2P_JSON_BYTES },
  )
  return table ?? createEmptyP2PGrantTable()
}

async function mutateP2PTable<R>(
  root: VelaProjectsRootLayout,
  mutate: (
    table: P2PGrantTable,
  ) =>
    | Promise<{ grants?: Record<string, P2PGrant>; result: R }>
    | { grants?: Record<string, P2PGrant>; result: R },
  ensureRoot = false,
): Promise<R> {
  if (ensureRoot) {
    await ensurePrivateDir(root.agentDir, { mode: PRIVATE_DIR_MODE })
    await ensurePrivateDir(root.projectsRoot, {
      rootBoundary: root.agentDir,
      mode: PRIVATE_DIR_MODE,
    })
  }
  return await withFileLock(
    p2pLockFileOf(root),
    async () => {
      const table = await readP2PTable(root)
      const { grants, result } = await mutate(table)
      if (grants !== undefined) {
        const nextTable: P2PGrantTable = {
          schemaVersion: 1,
          updatedAt: Math.max(Date.now(), table.updatedAt + 1),
          grants,
        }
        await writeJsonAtomic(root.p2pGrantsFile, nextTable, {
          rootBoundary: root.projectsRoot,
          mode: PRIVATE_FILE_MODE,
        })
      }
      return result
    },
    { rootBoundary: root.projectsRoot },
  )
}

export async function listP2PGrantsInStore(
  root: VelaProjectsRootLayout,
  slug?: string,
): Promise<P2PGrant[]> {
  const filterSlug = slug ? assertValidProjectSlug(slug) : undefined
  const table = await readP2PTable(root)
  return Object.values(table.grants)
    .filter((grant) =>
      filterSlug ? grant.projects.includes(filterSlug) : true,
    )
    .sort((a, b) => a.key.localeCompare(b.key))
}

export async function hasP2PGrantInStore(
  root: VelaProjectsRootLayout,
  slugA: string,
  slugB: string,
): Promise<boolean> {
  const { key } = canonicalP2PKey(slugA, slugB)
  const table = await readP2PTable(root)
  return Object.hasOwn(table.grants, key)
}

export async function grantP2PAlwaysAllowInStore(
  root: VelaProjectsRootLayout,
  getProject: (slug: string) => Promise<ProjectRecord | null>,
  slugA: string,
  slugB: string,
): Promise<P2PGrant> {
  const { key, projects } = canonicalP2PKey(slugA, slugB)
  return await mutateP2PTable(
    root,
    async (table) => {
      // Validate inside p2pLockFile so concurrent p2pEnabled=false + revoke cannot race.
      for (const member of projects) {
        const record = await getProject(member)
        if (!record) {
          throw new Error(
            `Cannot grant cross-project messaging: project "${member}" does not exist.`,
          )
        }
        if (!record.p2pEnabled) {
          throw new Error(
            `Cannot grant cross-project messaging for "${member}" because p2pEnabled is false.`,
          )
        }
      }
      const existing = table.grants[key]
      if (existing) return { result: existing }
      const grant: P2PGrant = {
        key,
        projects,
        grantedAt: Math.max(Date.now(), table.updatedAt + 1),
        grantedBy: 'user',
      }
      return {
        grants: { ...table.grants, [key]: grant },
        result: grant,
      }
    },
    true,
  )
}

export async function revokeP2PGrantInStore(
  root: VelaProjectsRootLayout,
  slugA: string,
  slugB: string,
): Promise<boolean> {
  const { key } = canonicalP2PKey(slugA, slugB)
  if (!(await pathExistsNoFollow(root.projectsRoot))) return false
  return await mutateP2PTable(root, (table) => {
    if (!Object.hasOwn(table.grants, key)) return { result: false }
    const nextGrants = { ...table.grants }
    delete nextGrants[key]
    return { grants: nextGrants, result: true }
  })
}

export async function revokeAllP2PGrantsForInStore(
  root: VelaProjectsRootLayout,
  slug: string,
): Promise<number> {
  const safeSlug = assertValidProjectSlug(slug)
  if (!(await pathExistsNoFollow(root.projectsRoot))) return 0
  return await mutateP2PTable(root, (table) => {
    const nextGrants: Record<string, P2PGrant> = {}
    let removed = 0
    for (const [key, grant] of Object.entries(table.grants)) {
      if (grant.projects.includes(safeSlug)) removed++
      else nextGrants[key] = grant
    }
    return removed === 0
      ? { result: 0 }
      : { grants: nextGrants, result: removed }
  })
}
