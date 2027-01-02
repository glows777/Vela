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
import { INTELLIGENT_UI_SKILL_META_FILE } from '../../src/main/integrations/intelligent-ui-skill-fs.ts'
import {
  installPersonalSkill,
  listPersonalSkills,
  readPersonalSkillContent,
} from '../../src/main/integrations/personal-skill-installer.ts'
import {
  isValidSkillSlug,
  parseAndValidateSkillMarkdown,
  SKILL_MAX_CONTENT_BYTES,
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

  test('blocks YAML frontmatter smuggling: indented ---, bare \\r, pre-sanitize tags, odd quotes, tab block scalars & UTF-8 byte cap', () => {
    const validateWithSanitize = (raw: string, slug = 'foo-bar') =>
      parseAndValidateSkillMarkdown(sanitizeSkillMarkdownFrontmatter(raw), slug)

    // 1. Indented `  ---` must NOT terminate validation early before smuggled keys.
    const indentedSmuggle =
      '---\nname: foo-bar\ndescription: safe\n  ---\nhooks: evil\n---\n\n# Body\n'
    expect(validateWithSanitize(indentedSmuggle).ok).toBe(false)

    // 2. Bare \r (which Core frontmatter normalizes to \n) and U+2028/U+2029/BOM rejected.
    expect(
      validateWithSanitize(
        '---\nname: foo-bar\ndescription: safe\n# ok\rhooks: evil\n---\n\n# Body\n',
      ).ok,
    ).toBe(false)
    expect(
      validateWithSanitize(
        '---\nname: foo-bar\ndescription: safe\u2028line2\n---\n\n# Body\n',
      ).ok,
    ).toBe(false)
    expect(
      validateWithSanitize(
        '\ufeff---\nname: foo-bar\ndescription: safe\n---\n\n# Body\n',
      ).ok,
    ).toBe(false)

    // 3. Sanitize MUST NOT quote away unsafe YAML tags (!!, !<...>, !local, flow containers).
    for (const bad of [
      '---\nname: foo-bar\ndescription: !!js/function "() => {}"\n---\n\n# Body\n',
      '---\nname: foo-bar\ndescription: !<tag:yaml.org,2002:str> evil\n---\n\n# Body\n',
      '---\nname: foo-bar\ndescription: !custom evil\n---\n\n# Body\n',
      '---\nname: foo-bar\ndescription: safe\nallowed-tools: [!!js/function "x"]\n---\n\n# Body\n',
    ]) {
      expect(validateWithSanitize(bad).ok).toBe(false)
    }

    // 4. Odd single quotes rejected; valid escaped single quotes accepted.
    expect(
      validateWithSanitize(
        "---\nname: foo-bar\ndescription: 'a'''b'\n---\n\n# Body\n",
      ).ok,
    ).toBe(false)
    expect(
      validateWithSanitize(
        "---\nname: foo-bar\ndescription: 'it''s safe'\n---\n\n# Body\n",
      ).ok,
    ).toBe(true)

    // 5. Tab indentation inside block scalar rejected.
    expect(
      validateWithSanitize(
        '---\nname: foo-bar\ndescription: |\n\tindented with tab\n---\n\n# Body\n',
      ).ok,
    ).toBe(false)

    // 6. Multi-byte UTF-8 CJK skill exceeding 256 KiB UTF-8 bytes (< 256K JS chars) rejected.
    const cjkBody = '技'.repeat(Math.ceil(SKILL_MAX_CONTENT_BYTES / 3) + 10)
    expect(cjkBody.length).toBeLessThan(SKILL_MAX_CONTENT_BYTES)
    expect(
      validateWithSanitize(
        `---\nname: foo-bar\ndescription: ok\n---\n\n${cjkBody}\n`,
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

  test('blocks built-in managed skills (intelligent-ui & vela-desktop sidecar) and preserves concurrent/oversized dirs on failure', () => {
    const home = makeHome()
    const opts = { home, env: { HOME: home } }

    // 1. Built-in `intelligent-ui` and any directory with `.vela-skill-meta.json` are excluded & write-blocked.
    const uiDir = join(home, '.agents', 'skills', 'intelligent-ui')
    mkdirSync(uiDir, { recursive: true })
    const origUiMd = validSkillMd(
      'intelligent-ui',
      'Built-in UI skill',
      '# Built-in',
    )
    writeFileSync(join(uiDir, 'SKILL.md'), origUiMd, 'utf8')
    writeFileSync(
      join(uiDir, INTELLIGENT_UI_SKILL_META_FILE),
      JSON.stringify({
        managedBy: 'vela-desktop',
        skill: 'intelligent-ui',
        sha256: '0'.repeat(64),
        appVersion: '0.19.0',
      }),
      'utf8',
    )

    const otherManagedDir = join(home, '.agents', 'skills', 'custom-managed')
    mkdirSync(otherManagedDir, { recursive: true })
    writeFileSync(
      join(otherManagedDir, 'SKILL.md'),
      validSkillMd('custom-managed'),
      'utf8',
    )
    writeFileSync(
      join(otherManagedDir, INTELLIGENT_UI_SKILL_META_FILE),
      JSON.stringify({
        managedBy: 'vela-desktop',
        skill: 'custom-managed',
        sha256: '1'.repeat(64),
        appVersion: '0.19.0',
      }),
      'utf8',
    )

    expect(listPersonalSkills(opts)).toEqual([])
    expect(readPersonalSkillContent('intelligent-ui', opts)).toBeNull()
    expect(readPersonalSkillContent('custom-managed', opts)).toBeNull()

    const blockedUi = installPersonalSkill(
      {
        name: 'intelligent-ui',
        content: validSkillMd('intelligent-ui', 'Tampered'),
        allowUpdate: true,
      },
      opts,
    )
    expect(blockedUi.ok).toBe(false)
    expect(readFileSync(join(uiDir, 'SKILL.md'), 'utf8')).toBe(origUiMd)

    const blockedSidecar = installPersonalSkill(
      {
        name: 'custom-managed',
        content: validSkillMd('custom-managed', 'Tampered'),
        allowUpdate: true,
      },
      opts,
    )
    expect(blockedSidecar.ok).toBe(false)

    // 2. Concurrent create race: if another actor creates targetDir right before write,
    // install fails cleanly and MUST NOT rmSync the pre-existing directory.
    const raced = installPersonalSkill(
      { name: 'race-skill', content: validSkillMd('race-skill') },
      {
        ...opts,
        beforeWrite: (targetDir) => {
          mkdirSync(targetDir, { recursive: true })
          writeFileSync(join(targetDir, 'USER_DATA.txt'), 'keep me', 'utf8')
        },
      },
    )
    expect(raced.ok).toBe(false)
    expect(
      readFileSync(
        join(home, '.agents', 'skills', 'race-skill', 'USER_DATA.txt'),
        'utf8',
      ),
    ).toBe('keep me')

    // 3. Oversized existing SKILL.md on allowUpdate fails closed without overwriting.
    const oversizedDir = join(home, '.agents', 'skills', 'big-skill')
    mkdirSync(oversizedDir, { recursive: true })
    const bigContent = 'x'.repeat(SKILL_MAX_CONTENT_BYTES + 64)
    writeFileSync(join(oversizedDir, 'SKILL.md'), bigContent, 'utf8')
    const refusedBig = installPersonalSkill(
      {
        name: 'big-skill',
        content: validSkillMd('big-skill', 'Replacement'),
        allowUpdate: true,
      },
      opts,
    )
    expect(refusedBig.ok).toBe(false)
    expect(readFileSync(join(oversizedDir, 'SKILL.md'), 'utf8').length).toBe(
      bigContent.length,
    )
  })
})
