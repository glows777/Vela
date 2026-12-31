/**
 * Strict runtime schema validators for Projects `proposals.json` records.
 */

import type {
  ProjectThreadProposal,
  ProjectThreadProposalItem,
  ProjectThreadProposalItemStatus,
  ProjectThreadProposalStatus,
} from '../../shared/projects.ts'
import { assertValidProjectSlug } from './paths.ts'
import {
  assertFiniteTimestamp,
  assertNonEmptyString,
  isRecord,
  validateEngineTarget,
} from './store-schemas.ts'

const VALID_PROPOSAL_STATUSES = new Set<ProjectThreadProposalStatus>([
  'pending',
  'resolved',
  'dismissed',
])
const VALID_PROPOSAL_ITEM_STATUSES = new Set<ProjectThreadProposalItemStatus>([
  'pending',
  'started',
  'dismissed',
  'failed',
])

function validateProposalItem(
  raw: unknown,
  label: string,
  filePath: string,
): ProjectThreadProposalItem {
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${label} in ${filePath}: expected an object.`)
  }
  const id = assertNonEmptyString(raw.id, `${label}.id`, filePath)
  const title = assertNonEmptyString(raw.title, `${label}.title`, filePath)
  if (
    typeof raw.status !== 'string' ||
    !VALID_PROPOSAL_ITEM_STATUSES.has(
      raw.status as ProjectThreadProposalItemStatus,
    )
  ) {
    throw new Error(`Invalid ${label}.status in ${filePath}.`)
  }
  const opt = (key: string): string | undefined =>
    raw[key] === undefined
      ? undefined
      : assertNonEmptyString(raw[key], `${label}.${key}`, filePath)
  const description = opt('description')
  const prompt = opt('prompt')
  const quoteMessageId = opt('quoteMessageId')
  const repoId = opt('repoId')
  const repoPath = opt('repoPath')
  const machine =
    raw.machine === undefined
      ? undefined
      : raw.machine === null
        ? null
        : assertNonEmptyString(raw.machine, `${label}.machine`, filePath)
  const branchName = opt('branchName')
  const baseRef = opt('baseRef')
  const engine =
    raw.engine === undefined
      ? undefined
      : validateEngineTarget(raw.engine, `${label}.engine`, filePath)
  const threadId = opt('threadId')
  const error = opt('error')
  const startedAt =
    raw.startedAt === undefined
      ? undefined
      : assertFiniteTimestamp(raw.startedAt, `${label}.startedAt`, filePath)
  const dismissedAt =
    raw.dismissedAt === undefined
      ? undefined
      : assertFiniteTimestamp(raw.dismissedAt, `${label}.dismissedAt`, filePath)
  return {
    id,
    title,
    ...(description !== undefined ? { description } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(quoteMessageId !== undefined ? { quoteMessageId } : {}),
    ...(repoId !== undefined ? { repoId } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    ...(machine !== undefined ? { machine } : {}),
    ...(branchName !== undefined ? { branchName } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    ...(engine !== undefined ? { engine } : {}),
    status: raw.status as ProjectThreadProposalItemStatus,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(dismissedAt !== undefined ? { dismissedAt } : {}),
  }
}

export function validateProposal(
  raw: unknown,
  index: number,
  filePath: string,
): ProjectThreadProposal {
  const prefix = `proposals[${index}]`
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${prefix} in ${filePath}: expected an object.`)
  }
  const id = assertNonEmptyString(raw.id, `${prefix}.id`, filePath)
  const projectSlug = assertValidProjectSlug(
    assertNonEmptyString(raw.projectSlug, `${prefix}.projectSlug`, filePath),
  )
  if (
    typeof raw.status !== 'string' ||
    !VALID_PROPOSAL_STATUSES.has(raw.status as ProjectThreadProposalStatus)
  ) {
    throw new Error(`Invalid ${prefix}.status in ${filePath}.`)
  }
  if (!Array.isArray(raw.items)) {
    throw new Error(
      `Invalid ${prefix}.items in ${filePath}: expected an array.`,
    )
  }
  const items = raw.items.map((item, itemIdx) =>
    validateProposalItem(item, `${prefix}.items[${itemIdx}]`, filePath),
  )
  const summary =
    raw.summary === undefined
      ? undefined
      : assertNonEmptyString(raw.summary, `${prefix}.summary`, filePath)
  const createdByThreadId =
    raw.createdByThreadId === undefined
      ? undefined
      : assertNonEmptyString(
          raw.createdByThreadId,
          `${prefix}.createdByThreadId`,
          filePath,
        )
  const quoteMessageId =
    raw.quoteMessageId === undefined
      ? undefined
      : assertNonEmptyString(
          raw.quoteMessageId,
          `${prefix}.quoteMessageId`,
          filePath,
        )
  const createdAt = assertFiniteTimestamp(
    raw.createdAt,
    `${prefix}.createdAt`,
    filePath,
  )
  const updatedAt = assertFiniteTimestamp(
    raw.updatedAt,
    `${prefix}.updatedAt`,
    filePath,
  )
  return {
    id,
    projectSlug,
    ...(summary !== undefined ? { summary } : {}),
    ...(createdByThreadId !== undefined ? { createdByThreadId } : {}),
    ...(quoteMessageId !== undefined ? { quoteMessageId } : {}),
    status: raw.status as ProjectThreadProposalStatus,
    items,
    createdAt,
    updatedAt,
  }
}

export function validateProposalsList(
  raw: unknown,
  filePath: string,
): ProjectThreadProposal[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid proposals list in ${filePath}: expected an array.`)
  }
  return raw.map((item, idx) => validateProposal(item, idx, filePath))
}
