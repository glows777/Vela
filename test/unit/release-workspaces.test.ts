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

test('registryVersion cache-busts Fastly CDN lookups and publishMissing uses progressive backoff delays', async () => {
  const { publishMissing, registryVersion, VISIBILITY_DELAYS_MS } =
    await import('../../scripts/workspaces.ts')
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const tick = 1_700_000_000_000
  const stubFetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.includes('404-pkg')) return new Response(null, { status: 404 })
    if (url.includes('500-pkg')) return new Response(null, { status: 500 })
    return Response.json({ gitHead: 'abc123' })
  }) as typeof fetch

  const first = await registryVersion(
    '@glows777/vela',
    '0.14.0',
    'https://registry.npmjs.org/',
    { fetcher: stubFetch, now: () => tick },
  )
  const second = await registryVersion(
    '@glows777/vela',
    '0.14.0',
    'https://registry.npmjs.org',
    { fetcher: stubFetch, now: () => tick },
  )
  expect(first).toEqual({ gitHead: 'abc123' })
  expect(second).toEqual({ gitHead: 'abc123' })
  expect(calls[0]!.url).toMatch(
    /^https:\/\/registry\.npmjs\.org\/%40glows777%2Fvela\/0\.14\.0\?_=\d+-\d+$/,
  )
  // Even within the same millisecond, unique nonces avoid hitting a negative-cached URL.
  expect(calls[1]!.url).not.toBe(calls[0]!.url)
  expect(calls[0]!.init).toMatchObject({
    cache: 'no-store',
    headers: {
      'Cache-Control': 'no-cache, no-store',
      Pragma: 'no-cache',
    },
  })

  const bare = await registryVersion(
    '@glows777/vela',
    '0.14.0',
    'https://registry.npmjs.org',
    { cacheBust: false, fetcher: stubFetch },
  )
  expect(bare).toEqual({ gitHead: 'abc123' })
  expect(calls[2]!.url).toBe(
    'https://registry.npmjs.org/%40glows777%2Fvela/0.14.0',
  )
  expect(calls[2]!.init).toBeUndefined()

  expect(
    await registryVersion('404-pkg', '0.1.0', 'https://registry.npmjs.org', {
      fetcher: stubFetch,
    }),
  ).toBeUndefined()
  await expect(
    registryVersion('500-pkg', '0.1.0', 'https://registry.npmjs.org', {
      fetcher: stubFetch,
    }),
  ).rejects.toThrow('HTTP 500')

  const delays: number[] = []
  let hidden = 6
  await publishMissing([packages[0]!], 'commit', {
    lookup: async () => {
      if (hidden-- > 0) return undefined
      return { gitHead: 'commit' }
    },
    publish: async () => {},
    sleep: async (ms) => {
      delays.push(ms)
    },
  })
  expect(VISIBILITY_DELAYS_MS).toEqual([2_000, 3_000, 5_000, 10_000])
  expect(delays).toEqual([2_000, 3_000, 5_000, 10_000, 15_000])
})

test('release preparation installs Bun before running the workspace status command and notifies vela-website', async () => {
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

  const releaseSteps: Array<{
    run?: string
    'continue-on-error'?: boolean
  }> = workflow.jobs['github-release'].steps
  const websiteStep = releaseSteps.find((step) =>
    step.run?.includes('vela-website/dispatches'),
  )
  expect(websiteStep?.run).toContain('event_type=vela-released')
  expect(websiteStep?.run).toContain('client_payload[component]=core')
  expect(websiteStep?.['continue-on-error']).toBe(true)
})

test('release.ts parses flags, checks origin CI Full Offline status, and rejects red CI loudly', async () => {
  const { parseReleaseArgs, resolveReleaseCheckMode } = await import(
    '../../scripts/release.ts'
  )

  expect(parseReleaseArgs(['patch'])).toEqual({
    component: 'core',
    command: 'patch',
    internal: false,
    fullCheck: false,
    includeDmg: undefined,
    dispatchWebsite: false,
  })
  expect(
    parseReleaseArgs(['desktop', '0.17.3', '--no-dmg', '--full-check']),
  ).toEqual({
    component: 'desktop',
    command: '0.17.3',
    internal: false,
    fullCheck: true,
    includeDmg: false,
    dispatchWebsite: false,
  })
  expect(
    parseReleaseArgs(['desktop', '--verify', '--dispatch-website']),
  ).toEqual({
    component: 'desktop',
    command: '--verify',
    internal: true,
    fullCheck: false,
    includeDmg: undefined,
    dispatchWebsite: true,
  })
  expect(parseReleaseArgs(['--upload-macos', 'desktop', '--with-dmg'])).toEqual(
    {
      component: 'desktop',
      command: '--upload-macos',
      internal: true,
      fullCheck: false,
      includeDmg: true,
      dispatchWebsite: false,
    },
  )
  expect(() =>
    parseReleaseArgs(['desktop', 'patch', '--with-dmg', '--no-dmg']),
  ).toThrow('cannot combine --with-dmg and --no-dmg')
  expect(() => parseReleaseArgs(['core', 'patch', '--no-dmg'])).toThrow(
    'only supported for desktop',
  )
  expect(() => parseReleaseArgs(['desktop', 'patch', '--bogus'])).toThrow(
    'unknown option',
  )

  const sha = '99446ed691d4b779db5b00ef995ba837eef3d650'
  expect(
    await resolveReleaseCheckMode({
      remoteUrl: 'https://github.com/glows777/Vela.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => [
        {
          id: 42,
          head_sha: sha,
          head_branch: 'main',
          status: 'completed',
          conclusion: 'success',
          html_url: 'https://github.com/glows777/Vela/actions/runs/42',
        },
      ],
    }),
  ).toEqual({
    mode: 'fast',
    sha,
    runId: 42,
    url: 'https://github.com/glows777/Vela/actions/runs/42',
  })

  // A green run on a non-main branch never authorizes fast release preflight.
  expect(
    await resolveReleaseCheckMode({
      remoteUrl: 'https://github.com/glows777/Vela.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => [
        {
          id: 43,
          head_sha: sha,
          head_branch: 'feat/other-branch',
          status: 'completed',
          conclusion: 'success',
        },
      ],
    }),
  ).toEqual({ mode: 'full', reason: 'no-ci-run' })

  // A skipped CI Full Offline run on main (e.g. paths-ignore release commit) falls back cleanly to full local checks.
  expect(
    await resolveReleaseCheckMode({
      remoteUrl: 'https://github.com/glows777/Vela.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => [
        {
          id: 44,
          head_sha: sha,
          head_branch: 'main',
          status: 'completed',
          conclusion: 'skipped',
        },
      ],
    }),
  ).toEqual({ mode: 'full', reason: 'ci-skipped' })

  expect(
    await resolveReleaseCheckMode({
      remoteUrl: 'https://github.com/glows777/Vela.git',
      headSha: sha,
      fullCheck: true,
      queryCiOffline: async () => {
        throw new Error('should not query when --full-check is passed')
      },
    }),
  ).toEqual({ mode: 'full', reason: 'flag' })

  expect(
    await resolveReleaseCheckMode({
      remoteUrl: '/tmp/local-origin.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => {
        throw new Error('should not query for local origin')
      },
    }),
  ).toEqual({ mode: 'full', reason: 'non-official-origin' })

  await expect(
    resolveReleaseCheckMode({
      remoteUrl: 'git@github.com:glows777/Vela.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => [
        {
          id: 99,
          head_sha: sha,
          head_branch: 'main',
          status: 'completed',
          conclusion: 'failure',
          html_url: 'https://github.com/glows777/Vela/actions/runs/99',
        },
      ],
    }),
  ).rejects.toThrow(/CI Full Offline on origin\/main.*has not passed/)

  await expect(
    resolveReleaseCheckMode({
      remoteUrl: 'git@github.com:glows777/Vela.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => [
        {
          id: 100,
          head_sha: sha,
          head_branch: 'main',
          status: 'in_progress',
          conclusion: null,
        },
      ],
    }),
  ).rejects.toThrow(/in_progress\/pending/)

  expect(
    await resolveReleaseCheckMode({
      remoteUrl: 'https://github.com/glows777/Vela.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => [],
    }),
  ).toEqual({ mode: 'full', reason: 'no-ci-run' })

  expect(
    await resolveReleaseCheckMode({
      remoteUrl: 'https://github.com/glows777/Vela.git',
      headSha: sha,
      fullCheck: false,
      queryCiOffline: async () => {
        throw new Error('gh offline')
      },
    }),
  ).toEqual({
    mode: 'full',
    reason: 'ci-query-failed',
    detail: 'gh offline',
  })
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
      `#!/bin/bash\necho "uploaded:$TAG:dmg=\${VELA_DESKTOP_INCLUDE_DMG:-unset}:lc=\${LC_ALL:-}" >> upload.log\n`,
    )
    await Bun.write(
      join(repo, 'apps/desktop/scripts/verify-published-release.ts'),
      'await Bun.write("verify.log", process.argv.slice(2).join(" ") + "\\n")\n',
    )
    await run`bun scripts/release.ts desktop --upload-macos`.quiet()
    await run`bun scripts/release.ts --upload-macos desktop --no-dmg`.quiet()
    await run`bun scripts/release.ts desktop --upload-macos --with-dmg`.quiet()
    expect(await Bun.file(join(repo, 'upload.log')).text()).toBe(
      [
        `uploaded:${desktopTag}:dmg=unset:lc=C`,
        `uploaded:${desktopTag}:dmg=0:lc=C`,
        `uploaded:${desktopTag}:dmg=1:lc=C`,
        '',
      ].join('\n'),
    )
    await run`bun scripts/release.ts desktop --verify --dispatch-website`.quiet()
    expect(await Bun.file(join(repo, 'verify.log')).text()).toBe(
      `${desktopTag} --dispatch-website\n`,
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
    await rm(join(repo, 'verify.log'), { force: true })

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

test('upload-release-asset streams over HTTP/1.1 via curl, clobbers starter assets across retries, and fails loudly on mismatch or non-HTTPS', async () => {
  const { mkdtemp, rm, symlink } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { uploadReleaseAssets } = await import(
    '../../apps/desktop/scripts/upload-release-asset.ts'
  )

  const dir = await mkdtemp(join(tmpdir(), 'vela-upload-http1-'))
  const payload = new Uint8Array(64 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251
  const dmgPath = join(dir, 'Vela-0.17.1-macos-arm64.dmg')
  const emptyPath = join(dir, 'empty.dmg')
  const linkPath = join(dir, 'link.dmg')
  await Bun.write(dmgPath, payload)
  await Bun.write(emptyPath, new Uint8Array(0))
  await symlink(dmgPath, linkPath)

  const seenRequests: Array<{
    method: string
    path: string
    auth: string | null
    contentType: string | null
    size: number
    firstByte: number
    lastByte: number
  }> = []
  let assetsOnRelease: Array<{
    id: number
    name: string
    state: string
    size: number
  }> = [
    {
      id: 101,
      name: 'Vela-0.17.1-macos-arm64.dmg',
      state: 'uploaded',
      size: 123,
    },
    { id: 102, name: 'unrelated.tar.gz', state: 'uploaded', size: 456 },
  ]
  const deletedAssetIds: number[] = []
  let mode: 'flaky_once' | 'bad_state' | 'bad_size' = 'flaky_once'
  let postCount = 0

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const bytes = new Uint8Array(await req.arrayBuffer())
      seenRequests.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        auth: req.headers.get('authorization'),
        contentType: req.headers.get('content-type'),
        size: bytes.byteLength,
        firstByte: bytes[0] ?? -1,
        lastByte: bytes[bytes.byteLength - 1] ?? -1,
      })
      postCount++
      const name = url.searchParams.get('name') ?? ''
      if (mode === 'flaky_once' && postCount === 1) {
        // Simulate GitHub leaving a partial `starter` asset after a mid-stream failure.
        assetsOnRelease.push({ id: 201, name, state: 'starter', size: 0 })
        return new Response(JSON.stringify({ message: 'proxy drop' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (mode === 'bad_state') {
        return Response.json({ name, state: 'starter', size: bytes.byteLength })
      }
      if (mode === 'bad_size') {
        return Response.json({
          name,
          state: 'uploaded',
          size: bytes.byteLength - 1,
        })
      }
      assetsOnRelease.push({
        id: 300 + postCount,
        name,
        state: 'uploaded',
        size: bytes.byteLength,
      })
      return Response.json({ name, state: 'uploaded', size: bytes.byteLength })
    },
  })

  try {
    const baseUrl = `http://127.0.0.1:${server.port}`
    const common = {
      repo: 'glows777/Vela',
      tag: 'desktop-v0.17.1',
      token: 'ghp_test_token_"quoted"\\slash',
      uploadBaseUrl: baseUrl,
      retryDelayMs: 10,
      resolveReleaseId: async () => 502311403,
      listAssets: async () => [...assetsOnRelease],
      deleteAsset: async (_repo: string, id: number) => {
        deletedAssetIds.push(id)
        assetsOnRelease = assetsOnRelease.filter((a) => a.id !== id)
      },
    }

    // 1. Clobbers old uploaded asset (101), retries after 502, purges starter asset (201), succeeds on attempt 2.
    const receipts = await uploadReleaseAssets({
      ...common,
      files: [dmgPath],
      maxAttempts: 3,
    })
    expect(receipts).toEqual([
      {
        name: 'Vela-0.17.1-macos-arm64.dmg',
        size: payload.byteLength,
        state: 'uploaded',
        attempts: 2,
      },
    ])
    expect(deletedAssetIds).toEqual([101, 201])
    expect(assetsOnRelease.some((a) => a.id === 102)).toBe(true)
    expect(seenRequests).toHaveLength(2)
    expect(seenRequests[1]).toEqual({
      method: 'POST',
      path: '/repos/glows777/Vela/releases/502311403/assets?name=Vela-0.17.1-macos-arm64.dmg',
      auth: 'Bearer ghp_test_token_"quoted"\\slash',
      contentType: 'application/octet-stream',
      size: payload.byteLength,
      firstByte: payload[0]!,
      lastByte: payload[payload.byteLength - 1]!,
    })

    // 2. Rejects non-`uploaded` state and size mismatch loudly.
    mode = 'bad_state'
    await expect(
      uploadReleaseAssets({ ...common, files: [dmgPath], maxAttempts: 1 }),
    ).rejects.toThrow(/state=starter/)

    mode = 'bad_size'
    await expect(
      uploadReleaseAssets({ ...common, files: [dmgPath], maxAttempts: 1 }),
    ).rejects.toThrow(/Uploaded asset verification failed/)

    // 3. Rejects untrusted hosts, URL credentials/query, invalid repos, control chars, duplicate basenames, empty files, and symlinks before spawning curl.
    await expect(
      uploadReleaseAssets({
        ...common,
        uploadBaseUrl: 'http://uploads.example.com',
        files: [dmgPath],
      }),
    ).rejects.toThrow(/Refusing untrusted upload endpoint/)
    await expect(
      uploadReleaseAssets({
        ...common,
        uploadBaseUrl: 'https://evil.example.com',
        files: [dmgPath],
      }),
    ).rejects.toThrow(/Refusing untrusted upload endpoint/)
    await expect(
      uploadReleaseAssets({
        ...common,
        uploadBaseUrl: 'https://uploads.github.com?foo=1',
        files: [dmgPath],
      }),
    ).rejects.toThrow(/credentials, query strings, and fragments/)
    await expect(
      uploadReleaseAssets({
        ...common,
        repo: 'github.com/glows777/Vela',
        files: [dmgPath],
      }),
    ).rejects.toThrow(/Invalid GitHub repository/)
    await expect(
      uploadReleaseAssets({
        ...common,
        token: 'ghp_bad\ntoken',
        files: [dmgPath],
      }),
    ).rejects.toThrow(/invalid control characters/)
    await expect(
      uploadReleaseAssets({ ...common, files: [dmgPath, dmgPath] }),
    ).rejects.toThrow(/Duplicate release asset filename/)
    await expect(
      uploadReleaseAssets({ ...common, files: [emptyPath] }),
    ).rejects.toThrow(/empty \(0 bytes\)/)
    await expect(
      uploadReleaseAssets({ ...common, files: [linkPath] }),
    ).rejects.toThrow(/must be a regular file/)

    // 3b. Glob metacharacters in local path (`[...]`/`{...}`) upload intact thanks to `curl -g`.
    const globPath = join(dir, 'Vela-[0.17.1].dmg')
    await Bun.write(globPath, payload)
    mode = 'flaky_once'
    const globReceipts = await uploadReleaseAssets({
      ...common,
      files: [globPath],
      maxAttempts: 1,
    })
    expect(globReceipts[0]?.name).toBe('Vela-[0.17.1].dmg')
    expect(globReceipts[0]?.size).toBe(payload.byteLength)

    // 4. Execute the real release-macos-local.sh with stubbed external commands to verify
    //    it delegates to upload-release-asset.ts with GH_REPO, tag, and both asset paths
    //    and never invokes `gh release upload`.
    const { mkdir, chmod } = await import('node:fs/promises')
    const scriptDir = join(dir, 'script-repo')
    const binDir = join(dir, 'stub-bin')
    const uploadLog = join(dir, 'upload-invocation.json')
    const draftNotesLog = join(dir, 'draft-notes.txt')
    const deletedDmgLog = join(dir, 'deleted-dmg.log')
    await mkdir(join(scriptDir, 'scripts'), { recursive: true })
    await mkdir(join(scriptDir, 'apps/desktop/scripts'), { recursive: true })
    await mkdir(binDir, { recursive: true })
    await Bun.write(
      join(scriptDir, 'apps/desktop/scripts/release-macos-local.sh'),
      Bun.file(
        new URL(
          '../../apps/desktop/scripts/release-macos-local.sh',
          import.meta.url,
        ),
      ),
    )
    await Bun.write(
      join(scriptDir, 'scripts/release.ts'),
      'console.log("- Release notes")\n',
    )
    await Bun.write(
      join(scriptDir, 'apps/desktop/scripts/package-macos.sh'),
      [
        '#!/bin/bash',
        'set -euo pipefail',
        'v=$(printf "%s" "$TAG" | sed "s/^desktop-v//")',
        `if [[ "\${VELA_DESKTOP_INCLUDE_DMG:-1}" == 1 ]]; then printf "dmg" > "assets/Vela-$v-macos-arm64.dmg"; fi`,
        'printf "tar" > "assets/Vela-$v-macos-arm64.tar.gz"',
        '',
      ].join('\n'),
    )
    await Bun.write(
      join(scriptDir, 'apps/desktop/scripts/verify-macos-archive.ts'),
      'if (process.argv[2] !== "assets") process.exit(2)\n',
    )
    await Bun.write(
      join(scriptDir, 'apps/desktop/scripts/upload-release-asset.ts'),
      `await Bun.write(${JSON.stringify(uploadLog)}, JSON.stringify({ repo: process.env.GH_REPO, argv: process.argv.slice(2) }))\n`,
    )
    await Bun.write(
      join(binDir, 'uname'),
      [
        '#!/bin/bash',
        'case "$1" in',
        '  -s) echo Darwin ;;',
        '  -m) echo arm64 ;;',
        '  *) /usr/bin/uname "$@" ;;',
        'esac',
        '',
      ].join('\n'),
    )
    await Bun.write(
      join(binDir, 'gh'),
      [
        '#!/bin/bash',
        'set -euo pipefail',
        'case "$1 $2" in',
        '  "auth status") exit 0 ;;',
        '  "release view")',
        '    if [[ "$*" == *"--json databaseId"* ]]; then echo "502311403"; exit 0; fi',
        '    echo "true:false"; exit 0 ;;',
        '  "release edit")',
        '    while [[ $# -gt 0 ]]; do',
        `      if [[ "$1" == --notes-file ]]; then cp "$2" ${JSON.stringify(draftNotesLog)}; fi`,
        '      shift',
        '    done',
        '    exit 0 ;;',
        '  "api --paginate")',
        '    has_slurp=0',
        '    has_filter=0',
        '    jq_expr=""',
        '    prev=""',
        '    for arg in "$@"; do',
        '      case "$prev" in',
        '        --jq|-q) jq_expr="$arg" ;;',
        '      esac',
        '      case "$arg" in',
        '        --slurp) has_slurp=1 ;;',
        '        --jq|-q|--template|-t) has_filter=1 ;;',
        `        --jq=*) has_filter=1; jq_expr="\${arg#--jq=}" ;;`,
        `        -q=*) has_filter=1; jq_expr="\${arg#-q=}" ;;`,
        '        --template=*|-t=*) has_filter=1 ;;',
        '      esac',
        '      prev="$arg"',
        '    done',
        '    if [[ "$has_slurp" -eq 1 && "$has_filter" -eq 1 ]]; then',
        "      echo 'the `--slurp` option is not supported with `--jq` or `--template`' >&2",
        '      exit 1',
        '    fi',
        `    if [[ "$jq_expr" != '.[] | select(.name == "Vela-0.17.1-macos-arm64.dmg") | .id' ]]; then`,
        '      echo "unexpected paginated jq expression: $jq_expr" >&2',
        '      exit 1',
        '    fi',
        '    echo "9001"; exit 0 ;;',
        '  "api -X")',
        `    printf '%s\\n' "$*" >> ${JSON.stringify(deletedDmgLog)}; exit 0 ;;`,
        '  "release upload") echo "unexpected gh release upload" >&2; exit 99 ;;',
        '  *) echo "unexpected gh args: $*" >&2; exit 98 ;;',
        'esac',
        '',
      ].join('\n'),
    )
    await chmod(join(binDir, 'uname'), 0o755)
    await chmod(join(binDir, 'gh'), 0o755)

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    const runGit = (...args: string[]) => {
      const p = Bun.spawnSync(['git', ...args], {
        cwd: scriptDir,
        env: gitEnv,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (p.exitCode !== 0) {
        throw new Error(
          `git ${args.join(' ')} failed: ${p.stderr.toString('utf8')}`,
        )
      }
    }
    runGit('init', '-q', '-b', 'main')
    runGit('add', '.')
    runGit('commit', '-qm', 'release fixture')
    runGit('tag', 'desktop-v0.17.1')

    const localRun = Bun.spawnSync(
      ['bash', 'apps/desktop/scripts/release-macos-local.sh'],
      {
        cwd: scriptDir,
        env: {
          ...gitEnv,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          TAG: 'desktop-v0.17.1',
          GH_REPO: 'glows777/Vela',
          VELA_DESKTOP_UPDATE_PUBLIC_KEY: 'test-public-key',
          TMPDIR: dir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    expect(localRun.stderr.toString('utf8')).toBe('')
    expect(localRun.exitCode).toBe(0)
    expect(await Bun.file(uploadLog).json()).toEqual({
      repo: 'glows777/Vela',
      argv: [
        'desktop-v0.17.1',
        'assets/Vela-0.17.1-macos-arm64.dmg',
        'assets/Vela-0.17.1-macos-arm64.tar.gz',
      ],
    })
    expect(await Bun.file(draftNotesLog).text()).toContain(
      '<!-- vela-macos-ready: dmg,tar.gz -->',
    )

    // 4b. With VELA_DESKTOP_INCLUDE_DMG=0, release-macos-local.sh uploads only the tarball,
    //     deletes any stale .dmg asset on the existing draft, and stamps the tar.gz ready marker.
    const noDmgRun = Bun.spawnSync(
      ['bash', 'apps/desktop/scripts/release-macos-local.sh'],
      {
        cwd: scriptDir,
        env: {
          ...gitEnv,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          TAG: 'desktop-v0.17.1',
          GH_REPO: 'glows777/Vela',
          VELA_DESKTOP_UPDATE_PUBLIC_KEY: 'test-public-key',
          VELA_DESKTOP_INCLUDE_DMG: '0',
          TMPDIR: dir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    expect(noDmgRun.stderr.toString('utf8')).toBe('')
    expect(noDmgRun.exitCode).toBe(0)
    expect(await Bun.file(uploadLog).json()).toEqual({
      repo: 'glows777/Vela',
      argv: ['desktop-v0.17.1', 'assets/Vela-0.17.1-macos-arm64.tar.gz'],
    })
    expect(await Bun.file(deletedDmgLog).text()).toContain(
      'DELETE repos/glows777/Vela/releases/assets/9001',
    )
    expect(await Bun.file(draftNotesLog).text()).toContain(
      '<!-- vela-macos-ready: tar.gz -->',
    )

    // 5. Parallel multi-file upload launches concurrent curl streams, lists assets once on attempt 1,
    //    and isolates per-file asset deletions without cross-file interference.
    const tarPath = join(dir, 'Vela-0.17.1-macos-arm64.tar.gz')
    await Bun.write(tarPath, payload.subarray(0, 32 * 1024))
    let inFlight = 0
    let maxInFlight = 0
    let resolveBarrier!: () => void
    const bothArrived = new Promise<void>((r) => {
      resolveBarrier = r
    })
    const parallelServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        const name = url.searchParams.get('name') ?? ''
        const bytes = new Uint8Array(await req.arrayBuffer())
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        if (inFlight >= 2) resolveBarrier()
        await Promise.race([bothArrived, Bun.sleep(2_000)])
        inFlight--
        return Response.json({
          name,
          state: 'uploaded',
          size: bytes.byteLength,
        })
      },
    })
    try {
      let resolveCalls = 0
      let listCalls = 0
      const parallelDeleted: number[] = []
      const parallelReceipts = await uploadReleaseAssets({
        repo: 'glows777/Vela',
        tag: 'desktop-v0.17.1',
        token: 'ghp_parallel_token',
        uploadBaseUrl: `http://127.0.0.1:${parallelServer.port}`,
        files: [dmgPath, tarPath],
        resolveReleaseId: async () => {
          resolveCalls++
          return 777
        },
        listAssets: async () => {
          listCalls++
          return [
            { id: 1, name: 'Vela-0.17.1-macos-arm64.dmg' },
            { id: 2, name: 'Vela-0.17.1-macos-arm64.tar.gz' },
            { id: 3, name: 'Vela-0.17.1-linux-x64.tar.gz' },
          ]
        },
        deleteAsset: async (_repo, id) => {
          parallelDeleted.push(id)
        },
      })
      expect(maxInFlight).toBe(2)
      expect(resolveCalls).toBe(1)
      expect(listCalls).toBe(1)
      expect(parallelDeleted.sort((a, b) => a - b)).toEqual([1, 2])
      expect(parallelReceipts.map((r) => r.name)).toEqual([
        'Vela-0.17.1-macos-arm64.dmg',
        'Vela-0.17.1-macos-arm64.tar.gz',
      ])
    } finally {
      parallelServer.stop(true)
    }
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)
