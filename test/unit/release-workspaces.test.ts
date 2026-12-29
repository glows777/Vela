import { expect, test } from 'bun:test'

const packages = ['core', 'channels', 'mcp', 'rag', 'lark', 'vela'].map(
  (key) => ({
    key,
    name: '@glows777/vela' + (key === 'vela' ? '' : '-' + key),
    version: '0.4.0',
    dependencies:
      key === 'core' ? {} : { '@glows777/vela-core': 'workspace:*' },
  }),
)
test('lockstep publication skips existing matching artifacts and publishes dependency order', async () => {
  const { publishMissing } = await import('../../scripts/workspaces.ts')
  const existing = new Map<string, { gitHead: string }>([
    [packages[0]!.name, { gitHead: 'commit' }],
  ])
  const published: string[] = []
  await publishMissing(packages, 'commit', {
    lookup: async (name) => existing.get(name),
    publish: async (pkg) => {
      published.push(pkg.key)
      existing.set(pkg.name, { gitHead: 'commit' })
    },
  })
  expect(published).toEqual(['channels', 'mcp', 'rag', 'lark', 'vela'])
  expect(existing.size).toBe(6)
})
test('registry errors never become absent versions and conflicting artifacts stop publication', async () => {
  const { publishMissing } = await import('../../scripts/workspaces.ts')
  const published: string[] = []
  await expect(
    publishMissing(packages, 'commit', {
      lookup: async () => {
        throw new Error('registry authentication failed')
      },
      publish: async (pkg) => {
        published.push(pkg.key)
      },
    }),
  ).rejects.toThrow('authentication')
  await expect(
    publishMissing(packages, 'commit', {
      lookup: async () => ({ gitHead: 'different-commit' }),
      publish: async (pkg) => {
        published.push(pkg.key)
      },
    }),
  ).rejects.toThrow('different')
  expect(published).toEqual([])
})
test('a partial publish can resume only missing packages from the same release commit', async () => {
  const { publishMissing } = await import('../../scripts/workspaces.ts')
  const existing = new Map<string, { gitHead: string }>()
  const published: string[] = []
  let fail = true
  const io = {
    lookup: async (name: string) => existing.get(name),
    publish: async (pkg: { name: string; key: string }) => {
      if (pkg.key === 'rag' && fail) throw new Error('publish interrupted')
      published.push(pkg.key)
      existing.set(pkg.name, { gitHead: 'commit' })
    },
  }
  await expect(publishMissing(packages, 'commit', io)).rejects.toThrow(
    'interrupted',
  )
  fail = false
  await publishMissing(packages, 'commit', io)
  expect(published).toEqual(['core', 'channels', 'mcp', 'rag', 'lark', 'vela'])
})

test('a published version the registry does not serve yet is polled until it appears', async () => {
  const { publishMissing } = await import('../../scripts/workspaces.ts')
  const existing = new Map<string, { gitHead: string }>()
  const hidden = new Map<string, number>()
  let sleeps = 0
  await publishMissing(packages, 'commit', {
    lookup: async (name) => {
      const left = hidden.get(name) ?? 0
      if (left > 0) {
        hidden.set(name, left - 1)
        return undefined
      }
      return existing.get(name)
    },
    publish: async (pkg) => {
      existing.set(pkg.name, { gitHead: 'commit' })
      hidden.set(pkg.name, 2)
    },
    sleep: async () => {
      sleeps++
    },
  })
  expect(existing.size).toBe(6)
  expect(sleeps).toBe(12)
})
test('a published version that never becomes visible stops publication', async () => {
  const { publishMissing } = await import('../../scripts/workspaces.ts')
  const published: string[] = []
  await expect(
    publishMissing(packages, 'commit', {
      lookup: async () => undefined,
      publish: async (pkg) => {
        published.push(pkg.key)
      },
      sleep: async () => {},
    }),
  ).rejects.toThrow('not visible after publishing')
  expect(published).toEqual(['core'])
})

test('release preparation installs Bun before running the workspace status command', async () => {
  const { parse } = await import('yaml')
  const workflow = parse(
    await Bun.file(
      new URL('../../.github/workflows/release.yml', import.meta.url),
    ).text(),
  )
  const steps: { uses?: string; run?: string }[] = workflow.jobs.prepare.steps
  const status = steps.findIndex((step) =>
    step.run?.includes('bun scripts/release.ts --status'),
  )
  expect(status).toBeGreaterThan(0)
  expect(
    steps
      .slice(0, status)
      .some((step) => step.uses?.startsWith('oven-sh/setup-bun@')),
  ).toBe(true)
})

test('the npm release runs both component checks and Desktop releases use their own version and notes', async () => {
  const { cp, mkdir, mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { $ } = await import('bun')
  const dir = await mkdtemp(join(tmpdir(), 'vela-release-test-'))
  const repo = join(dir, 'repo')
  const run = new $.Shell().cwd(repo)
  try {
    await mkdir(repo)
    await run`git init -q -b main`
    await run`git config user.name 'Release Test'`
    await run`git config user.email release@example.org`
    await run`git config commit.gpgsign false`
    await run`git config tag.gpgsign false`
    for (const file of ['release.ts', 'changelog.ts', 'workspaces.ts']) {
      await cp(
        join(import.meta.dir, '../../scripts', file),
        join(repo, 'scripts', file),
      )
    }
    const manifest = (name: string, version: string) =>
      JSON.stringify({ name, version }, null, 2)
    const scripts = Object.fromEntries(
      ['desktop:check', 'core:check', 'cli:check'].map((name) => [
        name,
        `echo ${name} >> checks.log`,
      ]),
    )
    await Bun.write(
      join(repo, 'package.json'),
      JSON.stringify(
        {
          name: 'fixture',
          version: '1.0.0',
          workspaces: ['apps/*', 'packages/*'],
          scripts,
        },
        null,
        2,
      ),
    )
    await Bun.write(join(repo, '.gitignore'), 'node_modules/\nchecks.log\n')
    await Bun.write(
      join(repo, 'apps/desktop/package.json'),
      manifest('desktop', '2.0.0'),
    )
    await Bun.write(
      join(repo, 'packages/vela/package.json'),
      manifest('vela', '1.0.0'),
    )
    const desktopNotes = '## [Unreleased]\n\n- Download the app.\n'
    const npmNotes = '## [Unreleased]\n\n- Use the SDK.\n'
    await Bun.write(join(repo, 'apps/desktop/CHANGELOG.md'), desktopNotes)
    await Bun.write(join(repo, 'CHANGELOG.md'), npmNotes)
    await run`bun install --lockfile-only --ignore-scripts`.quiet()
    await run`git add .`
    await run`git commit -qm fixture`
    await run`git init --bare -q ${join(dir, 'origin.git')}`
    await run`git remote add origin ${join(dir, 'origin.git')}`
    await run`git push -qu origin main`

    await run`bun scripts/release.ts desktop patch`.quiet()
    const desktopTag = 'desktop-v2.0.1'
    const desktopVersion = await Bun.file(
      join(repo, 'apps/desktop/package.json'),
    ).json()
    expect(desktopVersion.version).toBe('2.0.1')
    expect(await Bun.file(join(repo, 'CHANGELOG.md')).text()).toBe(npmNotes)
    expect(
      (await run`git diff HEAD^ -- package.json packages/vela`.text()).trim(),
    ).toBe('')
    expect(
      (
        await run`env TAG=${desktopTag} bun scripts/release.ts --notes desktop`.text()
      ).trim(),
    ).toBe('- Download the app.')

    await mkdir(join(repo, 'apps/desktop/scripts'), { recursive: true })
    await Bun.write(
      join(repo, 'apps/desktop/scripts/release-macos-local.sh'),
      '#!/bin/bash\necho "uploaded:$TAG" >> upload.log\n',
    )
    await run`bun scripts/release.ts desktop --upload-macos`.quiet()
    await run`bun scripts/release.ts --upload-macos desktop`.quiet()
    expect(await Bun.file(join(repo, 'upload.log')).text()).toBe(
      `uploaded:${desktopTag}\nuploaded:${desktopTag}\n`,
    )
    const wrongCoreUpload =
      await run`bun scripts/release.ts core --upload-macos`.quiet().nothrow()
    expect(wrongCoreUpload.exitCode).not.toBe(0)
    expect(wrongCoreUpload.stderr.toString()).toContain(
      '--upload-macos is only supported for desktop',
    )
    await rm(join(repo, 'apps/desktop/scripts'), {
      recursive: true,
      force: true,
    })
    await rm(join(repo, 'upload.log'), { force: true })

    await run`bun scripts/release.ts patch`.quiet()
    expect(await Bun.file(join(repo, 'checks.log')).text()).toBe(
      'desktop:check\ncore:check\ncli:check\n',
    )
    const npmVersion = await Bun.file(
      join(repo, 'packages/vela/package.json'),
    ).json()
    expect(npmVersion.version).toBe('1.0.1')
    expect((await run`git diff HEAD^ -- apps`.text()).trim()).toBe('')
    const tags = await run`git ls-remote --tags --refs origin`.text()
    expect(tags).toContain('refs/tags/v1.0.1')
    expect(tags.trim().split('\n')).toHaveLength(2)
    expect(tags).toContain(`refs/tags/${desktopTag}`)
    const stale =
      await run`env TAG=${desktopTag} bun scripts/release.ts --notes desktop`
        .quiet()
        .nothrow()
    expect(stale.exitCode).not.toBe(0)
    expect(stale.stderr.toString()).toContain(
      'checkout is not the tagged release commit',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
