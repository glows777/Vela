/**
 * Atomic filesystem persistence for pending & recently resolved cross-project
 * 3-button P2P approval requests (`<projectsRoot>/p2p-pending.json`, mode 0600).
 */

import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  P2P_MAX_BODY_CHARS,
  type P2PApprovalDecision,
  type P2PApprovalRequest,
  type P2PApprovalStatus,
  type P2PMessageMode,
} from '../../shared/projects.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readJsonStrict,
  withFileLock,
  writeJsonAtomic,
} from './atomic-fs.ts'
import { ProjectP2PError } from './p2p-delivery.ts'
import {
  assertContainedPath,
  assertValidProjectSlug,
  type VelaProjectsRootLayout,
} from './paths.ts'
import {
  assertFiniteTimestamp,
  assertNonEmptyString,
  isRecord,
} from './store-schemas.ts'

const MAX_P2P_PENDING_BYTES = 4 * 1024 * 1024
const MAX_RESOLVED_HISTORY = 200
const VALID_MODES = new Set<P2PMessageMode>(['notify', 'ask'])
const VALID_DECISIONS = new Set<P2PApprovalDecision>([
  'allow_once',
  'always_allow',
  'deny',
])
const VALID_STATUSES = new Set<P2PApprovalStatus>([
  'pending',
  'allowed_once',
  'always_allowed',
  'denied',
  'revoked',
  'expired',
])

type P2PPendingTable = {
  schemaVersion: 1
  updatedAt: number
  requests: Record<string, P2PApprovalRequest>
}

function emptyPendingTable(now = Date.now()): P2PPendingTable {
  return { schemaVersion: 1, updatedAt: now, requests: {} }
}

function pendingFileOf(root: VelaProjectsRootLayout): string {
  return assertContainedPath(
    root.projectsRoot,
    join(root.projectsRoot, 'p2p-pending.json'),
  )
}

function pendingLockFileOf(root: VelaProjectsRootLayout): string {
  return assertContainedPath(
    root.projectsRoot,
    join(root.projectsRoot, '.p2p-pending.lock'),
  )
}

async function existsNoFollow(targetPath: string): Promise<boolean> {
  const info = await lstat(targetPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  return info !== null
}

function validateApprovalRequest(
  raw: unknown,
  key: string,
  filePath: string,
): P2PApprovalRequest {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid P2P approval request "${key}" in ${filePath}: expected an object.`,
    )
  }
  const id = assertNonEmptyString(raw.id, `requests.${key}.id`, filePath)
  if (id !== key) {
    throw new Error(
      `Mismatched P2P approval request key "${key}" vs id "${id}" in ${filePath}.`,
    )
  }
  const fromProjectSlug = assertValidProjectSlug(
    assertNonEmptyString(
      raw.fromProjectSlug,
      `requests.${key}.fromProjectSlug`,
      filePath,
    ),
  )
  const toProjectSlug = assertValidProjectSlug(
    assertNonEmptyString(
      raw.toProjectSlug,
      `requests.${key}.toProjectSlug`,
      filePath,
    ),
  )
  const fromThreadId =
    raw.fromThreadId === undefined
      ? undefined
      : assertNonEmptyString(
          raw.fromThreadId,
          `requests.${key}.fromThreadId`,
          filePath,
        )
  if (
    typeof raw.mode !== 'string' ||
    !VALID_MODES.has(raw.mode as P2PMessageMode)
  ) {
    throw new Error(`Invalid P2P mode for "${key}" in ${filePath}.`)
  }
  const body = assertNonEmptyString(raw.body, `requests.${key}.body`, filePath)
  if (body.length > P2P_MAX_BODY_CHARS) {
    throw new Error(
      `P2P approval body for "${key}" in ${filePath} exceeds ${P2P_MAX_BODY_CHARS} characters.`,
    )
  }
  const correlationId = assertNonEmptyString(
    raw.correlationId,
    `requests.${key}.correlationId`,
    filePath,
  )
  if (
    typeof raw.hop !== 'number' ||
    !Number.isInteger(raw.hop) ||
    raw.hop < 1
  ) {
    throw new Error(`Invalid hop for "${key}" in ${filePath}.`)
  }
  const createdAt = assertFiniteTimestamp(
    raw.createdAt,
    `requests.${key}.createdAt`,
    filePath,
  )
  const resolvedAt =
    raw.resolvedAt === undefined
      ? undefined
      : assertFiniteTimestamp(
          raw.resolvedAt,
          `requests.${key}.resolvedAt`,
          filePath,
        )
  if (
    raw.decision !== undefined &&
    (typeof raw.decision !== 'string' ||
      !VALID_DECISIONS.has(raw.decision as P2PApprovalDecision))
  ) {
    throw new Error(`Invalid decision for "${key}" in ${filePath}.`)
  }
  if (
    typeof raw.status !== 'string' ||
    !VALID_STATUSES.has(raw.status as P2PApprovalStatus)
  ) {
    throw new Error(`Invalid status for "${key}" in ${filePath}.`)
  }
  return {
    id,
    fromProjectSlug,
    toProjectSlug,
    ...(fromThreadId !== undefined ? { fromThreadId } : {}),
    mode: raw.mode as P2PMessageMode,
    body,
    correlationId,
    hop: raw.hop,
    createdAt,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    ...(raw.decision !== undefined
      ? { decision: raw.decision as P2PApprovalDecision }
      : {}),
    status: raw.status as P2PApprovalStatus,
  }
}

function validatePendingTable(raw: unknown, filePath: string): P2PPendingTable {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid P2P pending table in ${filePath}: expected an object.`,
    )
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Unsupported P2P pending schemaVersion in ${filePath}: expected 1.`,
    )
  }
  const updatedAt = assertFiniteTimestamp(raw.updatedAt, 'updatedAt', filePath)
  if (!isRecord(raw.requests)) {
    throw new Error(`Invalid requests map in ${filePath}: expected an object.`)
  }
  const requests: Record<string, P2PApprovalRequest> = {}
  for (const [key, value] of Object.entries(raw.requests)) {
    requests[key] = validateApprovalRequest(value, key, filePath)
  }
  return { schemaVersion: 1, updatedAt, requests }
}

function serializedTableByteLength(table: P2PPendingTable): number {
  return Buffer.byteLength(`${JSON.stringify(table, null, 2)}\n`, 'utf8')
}

function fitPendingTableToByteLimit(
  updatedAt: number,
  requests: Record<string, P2PApprovalRequest>,
): P2PPendingTable {
  const pending: P2PApprovalRequest[] = []
  const resolved: P2PApprovalRequest[] = []
  for (const item of Object.values(requests)) {
    if (item.status === 'pending') pending.push(item)
    else resolved.push(item)
  }
  resolved.sort(
    (a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt),
  )
  const cappedResolved = resolved.slice(0, MAX_RESOLVED_HISTORY)

  const buildCandidate = (resolvedCount: number): P2PPendingTable => {
    const kept: Record<string, P2PApprovalRequest> = {}
    for (const item of pending) kept[item.id] = item
    for (let i = 0; i < resolvedCount; i++) {
      const item = cappedResolved[i]!
      kept[item.id] = item
    }
    return { schemaVersion: 1, updatedAt, requests: kept }
  }

  const fullCandidate = buildCandidate(cappedResolved.length)
  if (serializedTableByteLength(fullCandidate) <= MAX_P2P_PENDING_BYTES) {
    return fullCandidate
  }

  const pendingOnly = buildCandidate(0)
  if (serializedTableByteLength(pendingOnly) > MAX_P2P_PENDING_BYTES) {
    throw new ProjectP2PError(
      'invalid_request',
      `P2P pending approval table exceeds the ${MAX_P2P_PENDING_BYTES}-byte storage limit; resolve or revoke pending approvals before queuing more.`,
    )
  }

  let lo = 0
  let hi = cappedResolved.length - 1
  let best = pendingOnly
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = buildCandidate(mid)
    if (serializedTableByteLength(candidate) <= MAX_P2P_PENDING_BYTES) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

async function readPendingTable(
  root: VelaProjectsRootLayout,
): Promise<P2PPendingTable> {
  const table = await readJsonStrict(
    pendingFileOf(root),
    validatePendingTable,
    { rootBoundary: root.projectsRoot, maxBytes: MAX_P2P_PENDING_BYTES },
  )
  return table ?? emptyPendingTable()
}

async function mutateP2PPendingTable<R>(
  root: VelaProjectsRootLayout,
  mutate: (requests: Record<string, P2PApprovalRequest>) => {
    next?: Record<string, P2PApprovalRequest>
    result: R
  },
  options?: { ensureRoot?: boolean; now?: () => number },
): Promise<R> {
  if (options?.ensureRoot) {
    await ensurePrivateDir(root.agentDir, { mode: PRIVATE_DIR_MODE })
    await ensurePrivateDir(root.projectsRoot, {
      rootBoundary: root.agentDir,
      mode: PRIVATE_DIR_MODE,
    })
  } else if (!(await existsNoFollow(root.projectsRoot))) {
    return mutate({}).result
  }
  return await withFileLock(
    pendingLockFileOf(root),
    async () => {
      const table = await readPendingTable(root)
      const outcome = mutate({ ...table.requests })
      if (outcome.next !== undefined) {
        const now = options?.now ? options.now() : Date.now()
        const nextTable = fitPendingTableToByteLimit(
          Math.max(now, table.updatedAt + 1),
          outcome.next,
        )
        await writeJsonAtomic(pendingFileOf(root), nextTable, {
          rootBoundary: root.projectsRoot,
          mode: PRIVATE_FILE_MODE,
        })
      }
      return outcome.result
    },
    { rootBoundary: root.projectsRoot },
  )
}

export async function readP2PApprovalRequest(
  root: VelaProjectsRootLayout,
  approvalId: string,
): Promise<P2PApprovalRequest | null> {
  const table = await readPendingTable(root)
  return table.requests[approvalId] ?? null
}

export async function listPendingP2PApprovalsInStore(
  root: VelaProjectsRootLayout,
  projectSlug?: string,
): Promise<P2PApprovalRequest[]> {
  const filterSlug = projectSlug
    ? assertValidProjectSlug(projectSlug)
    : undefined
  const table = await readPendingTable(root)
  return Object.values(table.requests)
    .filter(
      (req) =>
        req.status === 'pending' &&
        (!filterSlug ||
          req.fromProjectSlug === filterSlug ||
          req.toProjectSlug === filterSlug),
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

export async function insertPendingP2PApproval(
  root: VelaProjectsRootLayout,
  record: P2PApprovalRequest,
  now: () => number,
): Promise<void> {
  await mutateP2PPendingTable(
    root,
    (requests) => {
      requests[record.id] = record
      return { next: requests, result: undefined }
    },
    { ensureRoot: true, now },
  )
}

/**
 * Conditionally transitions a `pending` approval record without EVER
 * overwriting an already `revoked`, `expired`, `denied`, or resolved state.
 */
export async function transitionPendingP2PApproval(
  root: VelaProjectsRootLayout,
  approvalId: string,
  patch: {
    status: Exclude<P2PApprovalStatus, 'pending'>
    decision?: P2PApprovalDecision
  },
  now: () => number,
): Promise<{ transitioned: boolean; record: P2PApprovalRequest | null }> {
  return await mutateP2PPendingTable<{
    transitioned: boolean
    record: P2PApprovalRequest | null
  }>(
    root,
    (requests) => {
      const cur = requests[approvalId]
      if (!cur) return { result: { transitioned: false, record: null } }
      if (cur.status !== 'pending') {
        return { result: { transitioned: false, record: cur } }
      }
      const next: P2PApprovalRequest = {
        ...cur,
        status: patch.status,
        ...(patch.decision !== undefined ? { decision: patch.decision } : {}),
        resolvedAt: now(),
      }
      requests[approvalId] = next
      return { next: requests, result: { transitioned: true, record: next } }
    },
    { ensureRoot: true, now },
  )
}

export async function revokePendingP2PApprovalsFor(
  root: VelaProjectsRootLayout,
  safeSlug: string,
  now: () => number,
): Promise<P2PApprovalRequest[]> {
  const revokedAt = now()
  return await mutateP2PPendingTable<P2PApprovalRequest[]>(
    root,
    (requests) => {
      const changed: P2PApprovalRequest[] = []
      for (const req of Object.values(requests)) {
        if (req.status !== 'pending') continue
        if (
          req.fromProjectSlug !== safeSlug &&
          req.toProjectSlug !== safeSlug
        ) {
          continue
        }
        const updated: P2PApprovalRequest = {
          ...req,
          status: 'revoked',
          resolvedAt: revokedAt,
        }
        requests[req.id] = updated
        changed.push(updated)
      }
      return changed.length > 0
        ? { next: requests, result: changed }
        : { result: changed }
    },
    { now },
  )
}
