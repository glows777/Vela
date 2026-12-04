import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkRepoHygiene } from '../../scripts/check-repo-hygiene.ts'

const REPO_ROOT = resolve(import.meta.dir, '../..')
const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

async function makeFixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vela-hygiene-'))
  dirs.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return root
}

test('checkRepoHygiene passes cleanly on repository root', async () => {
  expect(await checkRepoHygiene(REPO_ROOT)).toEqual([])
})

test('checkRepoHygiene catches unreferenced root patches and allows referenced patches', async () => {
  const bad = await makeFixture({
    'stray.patch': 'diff --git a/x b/x\n',
    'package.json': JSON.stringify({ name: 'test', private: true }),
  })
  expect((await checkRepoHygiene(bad)).join('\n')).toContain(
    'stray.patch: unreferenced working patch at repository root',
  )

  const good = await makeFixture({
    'expected.patch': 'diff --git a/x b/x\n',
    'package.json': JSON.stringify({ name: 'test', private: true }),
    'scripts/apply.ts': 'export const patch = "expected.patch"\n',
  })
  expect(await checkRepoHygiene(good)).toEqual([])
})

test('checkRepoHygiene catches banned dotenv and better-sqlite3 dependencies and imports', async () => {
  const bad = await makeFixture({
    'package.json': JSON.stringify({
      name: 'test',
      private: true,
      dependencies: { dotenv: '^16.0.0' },
    }),
    'packages/vela/package.json': JSON.stringify({
      name: '@glows777/vela',
      dependencies: { 'better-sqlite3': '^11.0.0' },
    }),
    'packages/vela/src/env.ts': "import 'dotenv/config'\n",
    'scripts/db.ts': "import Database from 'better-sqlite3'\nvoid Database\n",
  })
  const output = (await checkRepoHygiene(bad)).join('\n')
  expect(output).toContain('package.json: banned dependency "dotenv"')
  expect(output).toContain(
    'packages/vela/package.json: banned dependency "better-sqlite3"',
  )
  expect(output).toContain(
    'packages/vela/src/env.ts:1: banned package import "dotenv"',
  )
  expect(output).toContain(
    'scripts/db.ts:1: banned package import "better-sqlite3"',
  )
})
