import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  installPersonalSkill,
  listPersonalSkills,
  readPersonalSkillContent,
} from '../../src/main/integrations/personal-skill-installer.ts'
import {
  isValidSkillSlug,
  parseAndValidateSkillMarkdown,
  sanitizeSkillMarkdownFrontmatter,
  stripOuterMarkdownFence,
} from '../../src/shared/herdr-skill-extraction.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const tempDirs: string[] = []

function makeHome(prefix = 'vela-personal-skill-'): string {
  return makeTrackedTempDir(tempDirs, prefix, { realpath: true })
}

function validSkillMd(
  name: string,
  description = 'Deploy staging builds safely with smoke verification.',
  body = '# Deploy Staging\n\n1. Run `bun run test`.\n2. Run `bun run deploy:staging`.',
): string {
  return `---\nname: ${name}\ndescription: ${description}\nallowed-tools:\n  - Bash\n  - Read\n---\n\n${body}\n`
}

afterEach(() => {
  cleanupTrackedTempDirs(tempDirs)
})

describe('Pure slug & YAML frontmatter validators', () => {
  test('validates canonical lowercase kebab-case skill slugs strictly', () => {
    expect(isValidSkillSlug('deploy-staging')).toBe(true)
    expect(isValidSkillSlug('a1')).toBe(true)
    expect(isValidSkillSlug(`a${'b'.repeat(62)}`)).toBe(true)

    expect(isValidSkillSlug('')).toBe(false)
    expect(isValidSkillSlug('a')).toBe(false)
    expect(isValidSkillSlug(`a${'b'.repeat(63)}`)).toBe(false)
    expect(isValidSkillSlug('Deploy-Staging')).toBe(false)
    expect(isValidSkillSlug('-leading-dash')).toBe(false)
    expect(isValidSkillSlug('../escape')).toBe(false)
    expect(isValidSkillSlug('nested/skill')).toBe(false)
    expect(isValidSkillSlug('has space')).toBe(false)
    expect(isValidSkillSlug('has_underscore')).toBe(false)
    expect(isValidSkillSlug(null)).toBe(false)
  })

  test('parses valid SKILL.md frontmatter and auto-quotes descriptions containing colon-space', () => {
    const raw = stripOuterMarkdownFence(
      '```markdown\n---\nname: deploy-staging\ndescription: Trigger: deploy and verify staging\nallowed-tools:\n  - Bash\n---\n\n# Steps\nRun checks.\n```',
    )
    const sanitized = sanitizeSkillMarkdownFrontmatter(raw)
    expect(sanitized).toContain(
      'description: "Trigger: deploy and verify staging"',
    )

    const parsed = parseAndValidateSkillMarkdown(sanitized, 'deploy-staging')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.name).toBe('deploy-staging')
    expect(parsed.description).toBe('Trigger: deploy and verify staging')
    expect(parsed.frontmatter['allowed-tools']).toEqual(['Bash'])
    expect(parsed.body).toContain('Run checks.')
  })

  test('rejects invalid YAML frontmatter, mismatched slug, control characters, unsafe tags, and empty bodies', () => {
    expect(parseAndValidateSkillMarkdown('# No frontmatter').ok).toBe(false)
    expect(
      parseAndValidateSkillMarkdown('---\nname: foo-bar\ndescription: ok\n').ok,
    ).toBe(false)
    expect(
      parseAndValidateSkillMarkdown(
        '---\nname: foo-bar\ndescription: ok\n---\n\n   \n',
      ).ok,
    ).toBe(false)
    expect(
      parseAndValidateSkillMarkdown(validSkillMd('other-slug'), 'expected-slug')
        .ok,
    ).toBe(false)
    expect(
      parseAndValidateSkillMarkdown(
        '---\nname: foo-bar\ndescription: ""\n---\n\nBody',
      ).ok,
    ).toBe(false)
    expect(
      parseAndValidateSkillMarkdown(
        '---\nname: foo-bar\nname: foo-bar\ndescription: dup\n---\n\nBody',
      ).ok,
    ).toBe(false)
    expect(
      parseAndValidateSkillMarkdown(
        '---\nname: foo-bar\ndescription: !!js/function "() => {}"\n---\n\nBody',
      ).ok,
    ).toBe(false)
    expect(
      parseAndValidateSkillMarkdown(
        '---\nname: foo-bar\ndescription: ok\n---\n\nBody with \x07 bell',
      ).ok,
    ).toBe(false)
  })
})

describe('Personal multi-engine skill installer (~/.agents/skills/)', () => {
  test('installs atomically, lists installed skills, and mirrors symlinks to installed engines', () => {
    const home = makeHome()
    mkdirSync(join(home, '.claude'), { recursive: true })
    mkdirSync(join(home, '.gemini'), { recursive: true })
    mkdirSync(join(home, '.pi'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })

    const res = installPersonalSkill(
      {
        name: 'deploy-staging',
        content: validSkillMd('deploy-staging'),
      },
      { home, env: { HOME: home } },
    )

    expect(res.ok).toBe(true)
    expect(res.action).toBe('created')
    expect(res.name).toBe('deploy-staging')
    expect(res.path).toBe(join(home, '.agents', 'skills', 'deploy-staging'))
    expect(res.syncedEngines).toEqual(['vela', 'codex', 'claude', 'agy', 'pi'])

    const expectedReal = realpathSync(res.path)
    for (const linkPath of [
      join(home, '.claude', 'skills', 'deploy-staging'),
      join(home, '.gemini', 'config', 'skills', 'deploy-staging'),
      join(home, '.pi', 'agent', 'skills', 'deploy-staging'),
    ]) {
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
      expect(realpathSync(linkPath)).toBe(expectedReal)
    }

    const listed = listPersonalSkills({ home, env: { HOME: home } })
    expect(listed).toEqual([
      {
        name: 'deploy-staging',
        description: 'Deploy staging builds safely with smoke verification.',
        path: res.path,
      },
    ])

    const read = readPersonalSkillContent('deploy-staging', {
      home,
      env: { HOME: home },
    })
    expect(read?.content).toContain('# Deploy Staging')
  })

  test('refuses path traversal, symlink escapes, and overwriting without allowUpdate', () => {
    const home = makeHome()
    const outside = makeHome('vela-outside-')
    const opts = { home, env: { HOME: home } }

    // Path traversal slug rejected before touching disk.
    const traversal = installPersonalSkill(
      { name: '../evil', content: validSkillMd('deploy-staging') },
      opts,
    )
    expect(traversal.ok).toBe(false)
    expect(existsSync(join(home, '.agents'))).toBe(false)

    // First install succeeds.
    const first = installPersonalSkill(
      { name: 'release-check', content: validSkillMd('release-check') },
      opts,
    )
    expect(first.ok).toBe(true)

    // Refuses overwrite when allowUpdate is omitted/false.
    const conflict = installPersonalSkill(
      {
        name: 'release-check',
        content: validSkillMd('release-check', 'Updated description'),
      },
      opts,
    )
    expect(conflict.ok).toBe(false)
    expect(conflict.error).toContain('already exists')

    // Symlink escape at target dir refused even when allowUpdate: true.
    const escapedTarget = join(home, '.agents', 'skills', 'escape-link')
    symlinkSync(outside, escapedTarget, 'dir')
    const escaped = installPersonalSkill(
      {
        name: 'escape-link',
        content: validSkillMd('escape-link'),
        allowUpdate: true,
      },
      opts,
    )
    expect(escaped.ok).toBe(false)
    expect(escaped.error).toContain('symlink')

    // listPersonalSkills skips symlinked skill directories.
    expect(listPersonalSkills(opts).map((s) => s.name)).toEqual([
      'release-check',
    ])
  })

  test('updates existing skill preserving extra files and never clobbers unmanaged engine entries', () => {
    const home = makeHome()
    mkdirSync(join(home, '.claude', 'skills', 'my-flow'), { recursive: true })
    writeFileSync(
      join(home, '.claude', 'skills', 'my-flow', 'SKILL.md'),
      'manual claude override',
      'utf8',
    )
    mkdirSync(join(home, '.pi'), { recursive: true })

    const sharedDir = join(home, '.agents', 'skills', 'my-flow')
    mkdirSync(join(sharedDir, 'scripts'), { recursive: true })
    writeFileSync(
      join(sharedDir, 'SKILL.md'),
      validSkillMd('my-flow', 'Old'),
      'utf8',
    )
    writeFileSync(
      join(sharedDir, 'scripts', 'run.sh'),
      '#!/bin/sh\necho ok\n',
      'utf8',
    )

    const updated = installPersonalSkill(
      {
        name: 'my-flow',
        content: validSkillMd('my-flow', 'New merged description', '# Merged'),
        allowUpdate: true,
      },
      { home, env: { HOME: home } },
    )
    expect(updated.ok).toBe(true)
    expect(updated.action).toBe('updated')
    // Claude had an unmanaged directory -> untouched and not listed as synced; pi linked cleanly.
    expect(updated.syncedEngines).toEqual(['vela', 'pi'])
    expect(
      readFileSync(
        join(home, '.claude', 'skills', 'my-flow', 'SKILL.md'),
        'utf8',
      ),
    ).toBe('manual claude override')
    expect(
      lstatSync(
        join(home, '.pi', 'agent', 'skills', 'my-flow'),
      ).isSymbolicLink(),
    ).toBe(true)
    // Extra helper file inside shared skill dir is preserved.
    expect(
      readFileSync(join(sharedDir, 'scripts', 'run.sh'), 'utf8'),
    ).toContain('echo ok')
    expect(readFileSync(join(sharedDir, 'SKILL.md'), 'utf8')).toContain(
      'New merged description',
    )
  })

  test('rolls back cleanly when post-write verification fails on both create and update', () => {
    const home = makeHome()
    const opts = { home, env: { HOME: home } }

    // Rollback on create removes newly created directory completely.
    const failedCreate = installPersonalSkill(
      { name: 'rollback-create', content: validSkillMd('rollback-create') },
      { ...opts, verifyAfterWrite: () => false },
    )
    expect(failedCreate.ok).toBe(false)
    expect(existsSync(join(home, '.agents', 'skills', 'rollback-create'))).toBe(
      false,
    )

    // Rollback on update restores previous SKILL.md verbatim.
    const initialContent = validSkillMd(
      'rollback-update',
      'Original v1',
      '# V1',
    )
    const created = installPersonalSkill(
      { name: 'rollback-update', content: initialContent },
      opts,
    )
    expect(created.ok).toBe(true)

    const failedUpdate = installPersonalSkill(
      {
        name: 'rollback-update',
        content: validSkillMd('rollback-update', 'Corrupted v2', '# V2'),
        allowUpdate: true,
      },
      { ...opts, verifyAfterWrite: () => false },
    )
    expect(failedUpdate.ok).toBe(false)
    expect(
      readFileSync(
        join(home, '.agents', 'skills', 'rollback-update', 'SKILL.md'),
        'utf8',
      ),
    ).toBe(initialContent)
  })
})
