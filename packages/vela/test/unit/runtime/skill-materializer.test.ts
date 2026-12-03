import { expect, test } from 'bun:test'
import { mkdir, rename, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tempDir } from '@glows777/vela/testing'
import { resolveSkillBundles } from '../../../src/runtime/skill-materializer.ts'

test('owner skill selection snapshots only named bundles, preserves scripts and hashes contents deterministically', async () => {
  const dir = tempDir()
  const skill = join(dir.path, 'skills', 'review')
  try {
    for (const sub of ['node_modules/pkg', '.git', 'scripts'])
      await mkdir(join(skill, sub), { recursive: true })
    await writeFile(join(skill, 'SKILL.md'), 'review')
    await writeFile(join(skill, 'scripts/run'), 'one', { mode: 0o700 })
    await writeFile(join(skill, '.git/config'), 'private')
    await writeFile(join(skill, 'node_modules/pkg/ignored'), 'private')
    await symlink('scripts/run', join(skill, 'helper'))
    await symlink('.git/config', join(skill, 'excluded'))
    const load = () =>
      resolveSkillBundles(dir.path, ['workspace-only', 'review', 'review'])
    const [first] = await load()
    expect(first?.name).toBe('review')
    expect(first?.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(first?.files.map((f) => f.path)).toEqual([
      'SKILL.md',
      'helper',
      'scripts/run',
    ])
    expect(first?.files.at(-1)?.executable).toBe(true)
    await writeFile(join(skill, '.git/config'), 'other')
    expect((await load()).map((s) => s.digest)).toEqual([first!.digest])
    await rename(join(skill, 'helper'), join(skill, 'helper-two'))
    expect((await load())[0]?.digest).not.toBe(first!.digest)
    await rename(join(skill, 'helper-two'), join(skill, 'helper'))
    await writeFile(join(skill, 'scripts/run'), 'two')
    expect((await load())[0]?.digest).not.toBe(first!.digest)
    expect(await resolveSkillBundles(dir.path, [])).toEqual([])
    await writeFile(
      join(skill, 'SKILL.md'),
      '---\nname: other\ndescription: Another skill\n---\n',
    )
    await expect(load()).rejects.toThrow(/selected skill name review/)
    await symlink('../..', join(skill, 'outside'))
    await expect(load()).rejects.toThrow(/outside|escape/)
    for (const name of [
      '*',
      '../review',
      'Foo',
      'a--b',
      '-a',
      'a-',
      'x'.repeat(65),
    ])
      await expect(resolveSkillBundles(dir.path, [name])).rejects.toThrow(
        /skill name/i,
      )
  } finally {
    dir.cleanup()
  }
})

test('limits apply to the sum of selected bundles and an aborted resolve reads no files', async () => {
  const dir = tempDir()
  try {
    const skills = join(dir.path, 'skills')
    for (const name of ['one', 'two']) {
      await mkdir(join(skills, name), { recursive: true })
      const file = join(skills, name, 'SKILL.md')
      await writeFile(file, '')
      await truncate(file, 9 * 1024 * 1024)
    }
    const names = ['one', 'two']
    await expect(resolveSkillBundles(dir.path, names)).rejects.toThrow(/16 MiB/)
    await expect(
      resolveSkillBundles(
        dir.path,
        names,
        AbortSignal.abort(Error('cancelled')),
      ),
    ).rejects.toThrow('cancelled')
    for (const name of names) await truncate(join(skills, name, 'SKILL.md'), 0)
    for (let batch = 0; batch < 32; batch++)
      await Promise.all(
        Array.from({ length: 32 }, (_, i) =>
          writeFile(join(skills, 'one', `file-${batch}-${i}`), ''),
        ),
      )
    await expect(resolveSkillBundles(dir.path, names)).rejects.toThrow(
      /1024-file/,
    )
    await symlink(skills, join(skills, 'alias'))
    await expect(resolveSkillBundles(dir.path, ['alias'])).rejects.toThrow(
      /directory inside/,
    )
  } finally {
    dir.cleanup()
  }
})
