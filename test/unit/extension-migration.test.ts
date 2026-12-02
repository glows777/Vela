import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { stampRelease, unreleasedEntries } from '../../scripts/changelog.ts'

const UNRELEASED = '## [Unreleased]'
const SYNTHETIC_ENTRY =
  '- Synthetic entry so the release stamp has something to cut.'

function migrationImports(bullet: string): { name: string; from: string }[] {
  return [
    ...bullet.matchAll(/`([A-Za-z0-9]+)` from `(@glows777\/vela[^`]*)`/g),
  ].map((match) => ({
    name: match[1] ?? '',
    from: match[2] ?? '',
  }))
}

function removedAliasBullet(changelog: string): string {
  const bullet = changelog
    .split('\n- ')
    .find((part) => part.includes("unused alias of the channel package's"))
  if (bullet === undefined)
    throw new Error('missing the removed LoadedExtension breaking bullet')
  return bullet
}

/** The `[Unreleased]` entries a release would cut: everything above a trailing `### Deferred to …` block. */
function releasableEntries(changelog: string): string {
  const body = unreleasedEntries(changelog)
  const deferredAt = body.search(/^### Deferred to /m)
  return (deferredAt === -1 ? body : body.slice(0, deferredAt)).trim()
}

/**
 * A stamped tree keeps only the entries deferred to the next version under `[Unreleased]` (#648), so
 * it has nothing for `stampRelease()` to cut. Add the one release entry a real release would have.
 */
function withReleasableEntry(changelog: string): string {
  if (releasableEntries(changelog) !== '') return changelog
  return changelog.replace(
    UNRELEASED,
    `${UNRELEASED}\n\n### Added\n\n${SYNTHETIC_ENTRY}`,
  )
}

function expectBreakingMigration(changelog: string) {
  const bullet = removedAliasBullet(changelog)
  expect(migrationImports(bullet)).toEqual([
    {
      name: 'LoadedChannelExtension',
      from: '@glows777/vela-channels',
    },
  ])
}

test('CHANGELOG release stamping preserves breaking migration bullets', async () => {
  const source = await Bun.file(
    join(import.meta.dir, '../../CHANGELOG.md'),
  ).text()
  const changelog = withReleasableEntry(source)
  const stamped = stampRelease(changelog, '9.9.9', '2026-01-01')
  // Only entries deferred to a later version may stay behind; anything else is released.
  const leftover = unreleasedEntries(stamped)
  if (leftover !== '')
    expect(leftover.startsWith('### Deferred to ')).toBe(true)
  for (const text of [changelog, stamped]) expectBreakingMigration(text)
})

test('a CHANGELOG already stamped for 0.9.0 still stamps the next release', async () => {
  const source = await Bun.file(
    join(import.meta.dir, '../../CHANGELOG.md'),
  ).text()
  const breakingBullet = removedAliasBullet(source).split('\n')[0] ?? ''
  // What `bun run release 0.9.0` leaves behind: 0.9.0 holds the breaking changes and `[Unreleased]`
  // keeps only what was deferred to 0.9.1 (#648).
  const post090Stamp = [
    '# Changelog',
    '',
    UNRELEASED,
    '',
    '### Deferred to 0.9.1',
    '',
    '- An entry held back for 0.9.1.',
    '',
    '## [0.9.0] - 2026-01-01',
    '',
    '### Breaking changes',
    '',
    `- ${breakingBullet}`,
    '',
  ].join('\n')

  expect(releasableEntries(post090Stamp)).toBe('')
  expect(() => stampRelease(post090Stamp, '9.9.9', '2026-01-01')).toThrow(
    'nothing to release',
  )

  const changelog = withReleasableEntry(post090Stamp)
  const stamped = stampRelease(changelog, '9.9.9', '2026-01-01')
  expect(unreleasedEntries(stamped)).toBe(
    '### Deferred to 0.9.1\n\n- An entry held back for 0.9.1.',
  )
  for (const text of [changelog, stamped]) expectBreakingMigration(text)
})
