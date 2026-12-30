/**
 * PR CHANGELOG completeness gate.
 *
 * Ensures user-facing code changes under `apps/desktop/src/**` (excluding
 * `apps/desktop/src/main/testing/**`) update `apps/desktop/CHANGELOG.md` under
 * `## [Unreleased]`, changes under `packages/vela/src/**` update root
 * `CHANGELOG.md` under `## [Unreleased]`, and Desktop-only PRs do not place
 * entries in root `CHANGELOG.md` by mistake.
 *
 * Bypassed when PR labels (`VELA_PR_LABELS`) include `skip-changelog`.
 *
 * Usage:
 *   bun scripts/check-changelog-pr.ts <base-ref> [head-ref]
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { UNRELEASED, unreleasedEntries } from './changelog.ts'

export const SKIP_CHANGELOG_LABEL = 'skip-changelog'
export const ROOT_CHANGELOG_PATH = 'CHANGELOG.md'
export const DESKTOP_CHANGELOG_PATH = 'apps/desktop/CHANGELOG.md'

export interface ChangelogPrInput {
  changedFiles: readonly string[]
  labels: readonly string[]
  rootChangelogBase: string | null
  rootChangelogHead: string | null
  desktopChangelogBase: string | null
  desktopChangelogHead: string | null
}

export interface ChangelogPrResult {
  ok: boolean
  skipped: boolean
  reason?: string
  errors: string[]
}

/** Parses `VELA_PR_LABELS` from a JSON array (strings or `{ name }` objects) or comma-separated string. */
export function parsePrLabels(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      throw new Error(
        `Invalid VELA_PR_LABELS JSON: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!Array.isArray(parsed)) {
      throw new Error('VELA_PR_LABELS JSON must be an array')
    }
    return parsed
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim()
        if (
          entry &&
          typeof entry === 'object' &&
          'name' in entry &&
          typeof (entry as { name?: unknown }).name === 'string'
        ) {
          return (entry as { name: string }).name.trim()
        }
        return ''
      })
      .filter(Boolean)
  }
  return trimmed
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}

function normalizeNewlines(text: string): string {
  return text.replaceAll('\r\n', '\n')
}

function readUnreleasedBody(
  changelog: string | null,
  filePath: string,
): { ok: true; body: string } | { ok: false; error: string } {
  if (changelog === null) return { ok: true, body: '' }
  try {
    return {
      ok: true,
      body: unreleasedEntries(normalizeNewlines(changelog)),
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `${filePath}: ${detail}` }
  }
}

function countNonEmptyLines(body: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1)
  }
  return counts
}

function hasAddedNonEmptyLine(baseBody: string, headBody: string): boolean {
  const baseCounts = countNonEmptyLines(baseBody)
  for (const [line, headCount] of countNonEmptyLines(headBody)) {
    if (headCount > (baseCounts.get(line) ?? 0)) return true
  }
  return false
}

function hasUnreleasedChange(
  baseText: string | null,
  headText: string | null,
  filePath: string,
): { ok: true } | { ok: false; error: string } {
  if (headText === null) {
    return { ok: false, error: `${filePath} is missing at PR head.` }
  }
  const head = readUnreleasedBody(headText, filePath)
  if (!head.ok) return head
  if (!head.body) {
    return {
      ok: false,
      error: `${filePath} has no entries under "${UNRELEASED}".`,
    }
  }
  const base = readUnreleasedBody(baseText, filePath)
  const baseBody = base.ok ? base.body : ''
  if (!hasAddedNonEmptyLine(baseBody, head.body)) {
    return {
      ok: false,
      error: `${filePath} has no newly added entry under "${UNRELEASED}" compared to the base commit.`,
    }
  }
  return { ok: true }
}

/** Pure PR changelog rule evaluator. */
export function evaluateChangelogPr(
  input: ChangelogPrInput,
): ChangelogPrResult {
  const labels = new Set(input.labels.map((l) => l.trim().toLowerCase()))
  if (labels.has(SKIP_CHANGELOG_LABEL)) {
    return {
      ok: true,
      skipped: true,
      reason: `PR carries "${SKIP_CHANGELOG_LABEL}" label`,
      errors: [],
    }
  }

  const changedFiles = input.changedFiles
    .map((file) => file.replaceAll('\\', '/').trim())
    .filter(Boolean)
  const changedSet = new Set(changedFiles)

  const desktopSrcChanged = changedFiles.some(
    (file) =>
      file.startsWith('apps/desktop/src/') &&
      !file.startsWith('apps/desktop/src/main/testing/'),
  )
  const velaSrcChanged = changedFiles.some((file) =>
    file.startsWith('packages/vela/src/'),
  )

  const rootChangelogChanged = changedSet.has(ROOT_CHANGELOG_PATH)
  const desktopChangelogChanged = changedSet.has(DESKTOP_CHANGELOG_PATH)
  const nonChangelogFiles = changedFiles.filter(
    (file) => file !== ROOT_CHANGELOG_PATH && file !== DESKTOP_CHANGELOG_PATH,
  )
  const onlyDesktopChanged =
    nonChangelogFiles.length > 0 &&
    nonChangelogFiles.every((file) => file.startsWith('apps/desktop/'))

  const errors: string[] = []

  if (onlyDesktopChanged && rootChangelogChanged && !desktopChangelogChanged) {
    errors.push(
      `Only apps/desktop/** files changed, but root ${ROOT_CHANGELOG_PATH} was modified without ${DESKTOP_CHANGELOG_PATH}. Desktop release notes belong under "${UNRELEASED}" in ${DESKTOP_CHANGELOG_PATH}.`,
    )
  }

  if (desktopSrcChanged) {
    if (!desktopChangelogChanged) {
      errors.push(
        `PR modifies apps/desktop/src/** without updating ${DESKTOP_CHANGELOG_PATH}. Add a bullet under "${UNRELEASED}" in ${DESKTOP_CHANGELOG_PATH} (or add the "${SKIP_CHANGELOG_LABEL}" label for internal refactors/tests).`,
      )
    } else {
      const check = hasUnreleasedChange(
        input.desktopChangelogBase,
        input.desktopChangelogHead,
        DESKTOP_CHANGELOG_PATH,
      )
      if (!check.ok) {
        errors.push(
          `PR modifies apps/desktop/src/**, but ${check.error} Add or update an entry under "${UNRELEASED}" in ${DESKTOP_CHANGELOG_PATH} (or add the "${SKIP_CHANGELOG_LABEL}" label).`,
        )
      }
    }
  }

  if (velaSrcChanged) {
    if (!rootChangelogChanged) {
      errors.push(
        `PR modifies packages/vela/src/** without updating ${ROOT_CHANGELOG_PATH}. Add a bullet under "${UNRELEASED}" in ${ROOT_CHANGELOG_PATH} (or add the "${SKIP_CHANGELOG_LABEL}" label for internal refactors/tests).`,
      )
    } else {
      const check = hasUnreleasedChange(
        input.rootChangelogBase,
        input.rootChangelogHead,
        ROOT_CHANGELOG_PATH,
      )
      if (!check.ok) {
        errors.push(
          `PR modifies packages/vela/src/**, but ${check.error} Add or update an entry under "${UNRELEASED}" in ${ROOT_CHANGELOG_PATH} (or add the "${SKIP_CHANGELOG_LABEL}" label).`,
        )
      }
    }
  }

  return {
    ok: errors.length === 0,
    skipped: false,
    errors,
  }
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
  })
}

function readGitFileAtRev(
  cwd: string,
  rev: string,
  filePath: string,
): string | null {
  try {
    return runGit(cwd, ['show', `${rev}:${filePath}`])
  } catch {
    return null
  }
}

/** Runs the PR changelog check against a Git repository between `baseRef` and `headRef`. */
export function checkChangelogForGitRange(options: {
  cwd: string
  baseRef: string
  headRef: string
  labels: readonly string[]
}): ChangelogPrResult {
  const { cwd, baseRef, headRef, labels } = options
  if (
    labels.some((label) => label.trim().toLowerCase() === SKIP_CHANGELOG_LABEL)
  ) {
    return {
      ok: true,
      skipped: true,
      reason: `PR carries "${SKIP_CHANGELOG_LABEL}" label`,
      errors: [],
    }
  }
  const changedFiles = runGit(cwd, [
    'diff',
    '--name-only',
    `${baseRef}...${headRef}`,
  ])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  let compareBase = baseRef
  try {
    const mb = runGit(cwd, ['merge-base', baseRef, headRef]).trim()
    if (mb) compareBase = mb
  } catch {
    // Fall back to explicit baseRef if merge-base is unavailable.
  }

  return evaluateChangelogPr({
    changedFiles,
    labels,
    rootChangelogBase: readGitFileAtRev(cwd, compareBase, ROOT_CHANGELOG_PATH),
    rootChangelogHead: readGitFileAtRev(cwd, headRef, ROOT_CHANGELOG_PATH),
    desktopChangelogBase: readGitFileAtRev(
      cwd,
      compareBase,
      DESKTOP_CHANGELOG_PATH,
    ),
    desktopChangelogHead: readGitFileAtRev(
      cwd,
      headRef,
      DESKTOP_CHANGELOG_PATH,
    ),
  })
}

if (import.meta.main) {
  const [baseRef, headRef = 'HEAD'] = process.argv.slice(2)
  if (!baseRef) {
    console.error(
      'Usage: bun scripts/check-changelog-pr.ts <base-ref> [head-ref]',
    )
    process.exit(1)
  }
  const cwd = resolve(import.meta.dir, '..')
  const labels = parsePrLabels(process.env.VELA_PR_LABELS)
  const result = checkChangelogForGitRange({ cwd, baseRef, headRef, labels })
  if (result.skipped) {
    console.log(`changelog-pr: skipped (${result.reason})`)
    process.exit(0)
  }
  if (!result.ok) {
    for (const err of result.errors) console.error(`changelog-pr: ${err}`)
    process.exit(1)
  }
  console.log('changelog-pr: ok')
}
