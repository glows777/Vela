/**
 * Read-only zero-write Git probes for `worktree-landed.ts` (`diff-tree`, `ls-tree`,
 * and `git merge-file -p -q --object-id`) that identify unmerged/conflicting
 * worktrees and extract conflict evidence paths without writing loose Git objects.
 */

import type { HerdrWorktreeLandedReason } from '../../shared/herdr-worktree.ts'

export type WorktreeGitExecResult = {
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
}

export type WorktreeGitRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<WorktreeGitExecResult>

export type CacheableLandedReason = Extract<
  HerdrWorktreeLandedReason,
  'same_commit' | 'ancestor' | 'patch_equivalent' | 'unmerged'
>

export type LandedCheckComputation = {
  landed: boolean
  reason: CacheableLandedReason
  mergeBaseSha?: string
  evidencePaths?: string[]
}

export const MAX_EVIDENCE_PATHS = 4
export const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i

const MAX_DIFF_TREE_CANDIDATES = 64
const MAX_MERGE_FILE_PROBES = 4
const ZERO_OID_RE = /^0{40,64}$/
const REGULAR_FILE_MODES = new Set(['100644', '100755'])

function isMergeFileObjectIdUnsupported(stderr: string): boolean {
  const lower = stderr.toLowerCase()
  return (
    lower.includes('unknown option') ||
    lower.includes('unrecognized option') ||
    lower.includes('usage: git merge-file')
  )
}

type DiffTreeRawEntry = {
  baseMode: string
  headMode: string
  baseOid: string
  headOid: string
  path: string
}

function parseDiffTreeRawZ(stdout: string): DiffTreeRawEntry[] {
  const out: DiffTreeRawEntry[] = []
  if (!stdout) return out
  const tokens = stdout.split('\0')
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]
    const filePath = tokens[i + 1]
    if (!meta || !filePath || !meta.startsWith(':')) continue
    const match =
      /^:([0-7]{6})\s+([0-7]{6})\s+([0-9a-f]{40,64})\s+([0-9a-f]{40,64})\s+\S+$/i.exec(
        meta,
      )
    if (!match) continue
    out.push({
      baseMode: match[1]!,
      headMode: match[2]!,
      baseOid: match[3]!.toLowerCase(),
      headOid: match[4]!.toLowerCase(),
      path: filePath,
    })
  }
  return out
}

function parseLsTreeZ(
  stdout: string,
): Map<string, { mode: string; oid: string }> {
  const out = new Map<string, { mode: string; oid: string }>()
  if (!stdout) return out
  for (const record of stdout.split('\0')) {
    if (!record) continue
    const tabIdx = record.indexOf('\t')
    if (tabIdx <= 0) continue
    const meta = record.slice(0, tabIdx)
    const filePath = record.slice(tabIdx + 1)
    const parts = meta.split(/\s+/)
    const mode = parts[0]
    const oid = parts[2]
    if (mode && oid && HEX_SHA_RE.test(oid) && filePath) {
      out.set(filePath, { mode, oid: oid.toLowerCase() })
    }
  }
  return out
}

export function extractMergeTreeConflictPaths(stdout: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const line of stdout.split(/\r?\n/)) {
    const tabIdx = line.indexOf('\t')
    if (tabIdx <= 0) continue
    const meta = line.slice(0, tabIdx)
    const filePath = line.slice(tabIdx + 1)
    if (!filePath || seen.has(filePath)) continue
    if (/^[0-7]{6}\s+[0-9a-f]{40,64}\s+[1-3]$/i.test(meta)) {
      seen.add(filePath)
      paths.push(filePath)
      if (paths.length >= MAX_EVIDENCE_PATHS) break
    }
  }
  return paths
}

/**
 * Attempts to decide `patch_equivalent` or `unmerged` using strictly read-only
 * Git commands (`diff-tree`, `ls-tree`, `merge-file -p -q --object-id`) so
 * unmerged and conflicting worktrees write zero loose objects to `.git/objects`.
 */
export async function tryZeroWriteShortCircuit(
  runGit: WorktreeGitRunner,
  worktreePath: string,
  headSha: string,
  baseSha: string,
  mergeBaseSha: string,
): Promise<LandedCheckComputation | null> {
  const diffRes = await runGit(
    ['diff-tree', '-r', '--raw', '--no-renames', '-z', mergeBaseSha, headSha],
    worktreePath,
  )
  if (diffRes.timedOut || diffRes.code !== 0) {
    return null
  }
  const entries = parseDiffTreeRawZ(diffRes.stdout)
  if (entries.length === 0) {
    return { landed: true, reason: 'patch_equivalent' }
  }

  const candidates = entries.slice(0, MAX_DIFF_TREE_CANDIDATES)
  const candidatePaths = candidates.map((entry) => entry.path)
  const lsRes = await runGit(
    ['ls-tree', '-r', '-z', baseSha, '--', ...candidatePaths],
    worktreePath,
  )
  if (lsRes.timedOut || lsRes.code !== 0) {
    return null
  }
  const mainMap = parseLsTreeZ(lsRes.stdout)

  const untouchedEvidence: string[] = []
  const threeWayCandidates: Array<{
    path: string
    mainOid: string
    baseOid: string
    headOid: string
  }> = []

  for (const entry of candidates) {
    const mainEntry = mainMap.get(entry.path)
    const isAdded = ZERO_OID_RE.test(entry.baseOid)
    const isDeleted = ZERO_OID_RE.test(entry.headOid)
    const untouchedOnBase =
      (isAdded && !mainEntry) ||
      (!isAdded &&
        mainEntry !== undefined &&
        mainEntry.mode === entry.baseMode &&
        mainEntry.oid === entry.baseOid)

    if (untouchedOnBase) {
      untouchedEvidence.push(entry.path)
      if (untouchedEvidence.length >= MAX_EVIDENCE_PATHS) break
      continue
    }

    if (
      mainEntry &&
      !isAdded &&
      !isDeleted &&
      REGULAR_FILE_MODES.has(entry.baseMode) &&
      REGULAR_FILE_MODES.has(entry.headMode) &&
      REGULAR_FILE_MODES.has(mainEntry.mode) &&
      mainEntry.oid !== entry.headOid
    ) {
      threeWayCandidates.push({
        path: entry.path,
        mainOid: mainEntry.oid,
        baseOid: entry.baseOid,
        headOid: entry.headOid,
      })
    }
  }

  if (untouchedEvidence.length > 0) {
    return {
      landed: false,
      reason: 'unmerged',
      mergeBaseSha,
      evidencePaths: untouchedEvidence,
    }
  }

  for (const probe of threeWayCandidates.slice(0, MAX_MERGE_FILE_PROBES)) {
    const res = await runGit(
      [
        'merge-file',
        '-p',
        '-q',
        '--object-id',
        probe.mainOid,
        probe.baseOid,
        probe.headOid,
      ],
      worktreePath,
    )
    if (res.timedOut) break
    if (res.code !== null && res.code > 0 && res.code < 128) {
      return {
        landed: false,
        reason: 'unmerged',
        mergeBaseSha,
        evidencePaths: [probe.path],
      }
    }
    if (res.code !== 0 && isMergeFileObjectIdUnsupported(res.stderr)) {
      break
    }
  }

  return null
}
