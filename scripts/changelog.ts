/**
 * CHANGELOG.md helpers shared by the release script and the release workflow.
 * Run directly to print a version's release notes, as the release workflow does:
 *   bun scripts/changelog.ts notes <version>
 */
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const UNRELEASED = '## [Unreleased]'
const REPO_URL = 'https://github.com/glows777/Vela'

/** Body of the section under `heading` (up to the next `## [` heading), or undefined if there is no such heading. */
function sectionBody(changelog: string, heading: string): string | undefined {
  const lines = changelog.split('\n')
  const start = lines.findIndex(
    (line) => line.trimEnd() === heading || line.startsWith(`${heading} `),
  )
  if (start === -1) return undefined
  const end = lines.findIndex((line, i) => i > start && line.startsWith('## ['))
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join('\n')
    .trim()
}

/** Entries under `## [Unreleased]`; throws if the section is missing. */
export function unreleasedEntries(changelog: string): string {
  const body = sectionBody(changelog, UNRELEASED)
  if (body === undefined)
    throw new Error(`CHANGELOG.md has no "${UNRELEASED}" section`)
  return body
}

/**
 * A `### Deferred to <version>` subsection keeps entries out of the release being cut: they stay
 * under `## [Unreleased]`, where that version picks them up. It has to be the last subsection of the
 * body, because everything above it is stamped into the version being released.
 */
const DEFERRED_HEADING = /^### Deferred to (\d+\.\d+\.\d+(?:-rc\.\d+)?)\s*$/m

/** Replaces the body of `## [Unreleased]`, up to the next version heading or the end of the file. */
function replaceUnreleasedBody(changelog: string, body: string): string {
  const lines = changelog.split('\n')
  const start = lines.findIndex(
    (line) =>
      line.trimEnd() === UNRELEASED || line.startsWith(`${UNRELEASED} `),
  )
  if (start === -1)
    throw new Error(`CHANGELOG.md has no "${UNRELEASED}" section`)
  let end = lines.findIndex(
    (line, index) => index > start && line.startsWith('## ['),
  )
  if (end === -1) end = lines.length
  return [...lines.slice(0, start + 1), '', body, '', ...lines.slice(end)].join(
    '\n',
  )
}

/** The body without its trailing deferred subsection, for the notes a candidate publishes. */
function withoutDeferred(body: string): string {
  const at = body.search(DEFERRED_HEADING)
  return at === -1 ? body : body.slice(0, at).trim()
}

type Version = {
  major: number
  minor: number
  patch: number
  rc: number | null
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/

function parseVersion(input: string): Version | undefined {
  const match = VERSION.exec(input)
  if (!match) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    rc: match[4] === undefined ? null : Number(match[4]),
  }
}

function requireVersion(input: string): Version {
  const version = parseVersion(input)
  if (!version) throw new Error(`Not a version: ${input}`)
  return version
}

function compareVersions(left: Version, right: Version): number {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.rc === right.rc) return 0
  if (left.rc === null) return 1
  if (right.rc === null) return -1
  return left.rc - right.rc
}

/** Moves unreleased entries into a release, keeping an empty section for the next one. */
export function stampRelease(
  changelog: string,
  version: string,
  date: string,
): string {
  const body = unreleasedEntries(changelog)
  const deferredAt = body.search(DEFERRED_HEADING)
  if (deferredAt === -1)
    return changelog.replace(
      UNRELEASED,
      `${UNRELEASED}\n\n## [${version}] - ${date}`,
    )
  const target = DEFERRED_HEADING.exec(body)?.[1]
  if (target === version)
    throw new Error(
      `CHANGELOG.md defers entries to ${target}, the version being released: move them into the release's own subsection first`,
    )
  // `### Deferred …` is the last subsection of the body: it belongs to a later version, so it stays
  // under [Unreleased] while everything above it becomes this release's section.
  const deferred = body.slice(deferredAt).trim()
  const released = body.slice(0, deferredAt).trim()
  if (!released)
    throw new Error(
      `CHANGELOG.md has nothing to release under "${UNRELEASED}" besides entries deferred to ${target}`,
    )
  return replaceUnreleasedBody(
    changelog,
    `${deferred}\n\n## [${version}] - ${date}\n\n${released}`,
  )
}

export function releaseChangelog(
  changelog: string,
  version: string,
  date: string,
): string {
  if (requireVersion(version).rc !== null) return changelog
  return stampRelease(changelog, version, date)
}

/** Relative links in release notes do not resolve on a GitHub release page. */
export function releaseNotes(
  changelog: string,
  version: string,
  tag = `v${version}`,
  changelogPath = 'CHANGELOG.md',
): string {
  const parsed = parseVersion(version)
  // A candidate publishes the unreleased entries, so it leaves the deferred ones out, exactly as the
  // final release of the same content would.
  const body =
    parsed !== undefined && parsed.rc !== null
      ? withoutDeferred(unreleasedEntries(changelog))
      : sectionBody(changelog, `## [${version}]`)
  if (!body) throw new Error(`CHANGELOG.md has no entries for ${version}`)
  return body.replace(
    /\]\((?![a-z][a-z0-9+.-]*:|#|\/)([^)\s]+)\)/gi,
    (_, path: string) =>
      `](${new URL(path, `${REPO_URL}/blob/${tag}/${changelogPath}`).href})`,
  )
}

export function nextVersion(current: string, target: string): string {
  const parsed = requireVersion(current)
  if (target === 'major' || target === 'minor' || target === 'patch') {
    if (parsed.rc !== null)
      throw new Error(
        `${current} is a release candidate; pass an explicit version`,
      )
    if (target === 'major') return `${parsed.major + 1}.0.0`
    if (target === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
  }
  const next = requireVersion(target)
  if (compareVersions(next, parsed) <= 0)
    throw new Error(`${target} is not newer than ${current}`)
  return target
}

if (import.meta.main) {
  const [command, version] = process.argv.slice(2)
  if (command !== 'notes' || !version) {
    console.error('Usage: bun scripts/changelog.ts notes <version>')
    process.exit(1)
  }
  const root = resolve(import.meta.dir, '..')
  process.stdout.write(
    `${releaseNotes(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), version)}\n`,
  )
}
