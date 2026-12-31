import { expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import core from '../../../packages/vela/package.json'
import { DAEMON_PROTOCOL_VERSION } from '../../../packages/vela/src/daemon/protocol.ts'
import desktop from '../package.json'
import { updateFeed } from '../scripts/update-feed.ts'
import { verifyMacosArchive } from '../scripts/verify-macos-archive.ts'
import {
  parseVerifyPublishedArgs,
  verifyPublishedRelease,
} from '../scripts/verify-published-release.ts'
import {
  checkDesktopFeed,
  createDesktopFeed,
  desktopAssets,
  desktopChannel,
  digestArtifact,
  readDesktopRelease,
  verifyDesktopArtifact,
  verifyDesktopFeed,
} from '../src/main/updates/feed.ts'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const pin = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const env = {
  TAG: `desktop-v${desktop.version}`,
  VELA_DESKTOP_UPDATE_PUBLIC_KEY: pin,
  VELA_DESKTOP_UPDATE_PRIVATE_KEY: privateKey
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64'),
}
const linux = { platform: 'linux', arch: 'x64', currentVersion: '1.0.0' }
const mac = { platform: 'darwin', arch: 'arm64', currentVersion: '1.0.0' }
const offline = createDesktopFeed(pin, async () => {
  throw new Error('Unexpected request')
})

function metadata(version = '1.1.0', includeDmg = true) {
  return {
    schema: 1,
    version,
    channel: desktopChannel(version),
    coreVersion: '0.12.0',
    protocolVersion: 10,
    assets: desktopAssets(version, { includeDmg }).map(
      ({ name, ...asset }) => ({
        ...asset,
        size: 2,
        sha256: 'a'.repeat(64),
      }),
    ),
  }
}
function signed(data: unknown) {
  const payload = JSON.stringify(data)
  return {
    payload,
    signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
  }
}

test('the tagged producer requires matching keys and all three downloads, then verifies real bytes on both platforms', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-feed-'))
  try {
    const manifest = join(dir, 'desktop-update.json')
    await expect(updateFeed('sign', dir, { TAG: env.TAG })).rejects.toThrow(
      'PUBLIC_KEY',
    )
    await expect(
      updateFeed('sign', dir, { ...env, VELA_DESKTOP_UPDATE_PRIVATE_KEY: '' }),
    ).rejects.toThrow('PRIVATE_KEY')
    await expect(
      updateFeed('sign', dir, { ...env, TAG: 'v9.9.9' }),
    ).rejects.toThrow('Expected tag')
    await expect(updateFeed('sign', dir, env)).rejects.toThrow('ENOENT')
    const assets = desktopAssets(desktop.version)
    for (const { name } of assets) await writeFile(join(dir, name), name)
    const wrong = generateKeyPairSync('ed25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64')
    await expect(
      updateFeed('sign', dir, {
        ...env,
        VELA_DESKTOP_UPDATE_PUBLIC_KEY: wrong,
      }),
    ).rejects.toThrow('signature')
    expect(await Bun.file(manifest).exists()).toBe(false)
    await updateFeed('sign', dir, env)
    await updateFeed('verify', dir, env)
    const envelope = JSON.parse(await readFile(manifest, 'utf8'))
    const currentVersion = desktop.version.includes('-rc.')
      ? '0.0.0-rc.0'
      : '0.0.0'
    for (const request of [mac, linux]) {
      const target = offline.verifyDesktopFeed(envelope, {
        ...request,
        currentVersion,
      })
      const asset = assets.find(
        (a) => a.platform === request.platform && a.format === 'tar.gz',
      )!
      expect(target).toMatchObject({
        version: desktop.version,
        coreVersion: core.version,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        platform: request.platform,
        arch: request.arch,
        url: asset.url,
        size: asset.name.length,
      })
      await verifyDesktopArtifact(target, join(dir, asset.name))
    }
    const first = assets[0]!
    await writeFile(join(dir, first.name), 'X'.repeat(first.name.length))
    await expect(updateFeed('verify', dir, env)).rejects.toThrow('SHA-256')
    await writeFile(join(dir, first.name), first.name)
    await updateFeed('verify', dir, env)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

test('optional DMG releases sign and verify the two tar.gz update archives and reject duplicates or unknown assets', async () => {
  expect(desktopAssets('1.1.0')).toHaveLength(3)
  expect(desktopAssets('1.1.0', { includeDmg: false })).toHaveLength(2)

  // Valid 2-asset (tar.gz-only) feed works on both macOS and Linux.
  const twoAssetEnvelope = signed(metadata('1.1.0', false))
  const parsedTwo = readDesktopRelease(twoAssetEnvelope, pin)
  expect(parsedTwo.assets).toHaveLength(2)
  expect(parsedTwo.assets.every((a) => a.format === 'tar.gz')).toBe(true)
  expect(offline.verifyDesktopFeed(twoAssetEnvelope, mac).version).toBe('1.1.0')
  expect(offline.verifyDesktopFeed(twoAssetEnvelope, linux).version).toBe(
    '1.1.0',
  )

  // Reject missing required tar.gz, duplicate assets, unknown URLs, and corrupt optional DMG.
  const full = metadata('1.1.0', true)
  const [macTar, linuxTar, macDmg] = full.assets
  for (const invalid of [
    { ...full, assets: [macTar, macDmg] },
    { ...full, assets: [macTar, macTar] },
    { ...full, assets: [macTar, linuxTar, macTar] },
    {
      ...full,
      assets: [
        macTar,
        linuxTar,
        {
          ...macDmg,
          url: 'https://github.com/glows777/Vela/releases/download/desktop-v1.1.0/extra.bin',
        },
      ],
    },
    { ...full, assets: [macTar, linuxTar, { ...macDmg, sha256: 'not-hex' }] },
    { ...full, assets: [macTar, linuxTar, { ...macDmg, size: 0 }] },
  ]) {
    expect(() => readDesktopRelease(signed(invalid), pin)).toThrow()
  }

  // Producer with VELA_DESKTOP_INCLUDE_DMG=0 signs only the 2 tar.gz files and verifies cleanly.
  const dir = await mkdtemp(join(tmpdir(), 'desktop-feed-nodmg-'))
  try {
    const assets = desktopAssets(desktop.version, { includeDmg: false })
    for (const { name } of assets) await writeFile(join(dir, name), name)
    await updateFeed('sign', dir, { ...env, VELA_DESKTOP_INCLUDE_DMG: '0' })
    const manifest = JSON.parse(
      await readFile(join(dir, 'desktop-update.json'), 'utf8'),
    )
    expect(readDesktopRelease(manifest, pin).assets).toHaveLength(2)
    await updateFeed('verify', dir, env)
    await writeFile(join(dir, assets[0]!.name), 'corrupted')
    await expect(updateFeed('verify', dir, env)).rejects.toThrow('SHA-256')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

test('a supplied key, unsigned digest or altered payload cannot replace the pinned signature', async () => {
  await expect(checkDesktopFeed(mac)).rejects.toThrow('no Desktop update key')
  const envelope = signed(metadata())
  expect(() => verifyDesktopFeed({ ...envelope, publicKey: pin }, mac)).toThrow(
    'no Desktop update key',
  )
  for (const altered of [
    { payload: envelope.payload, sha256: 'a'.repeat(64) },
    { ...envelope, payload: envelope.payload.replace('0.12.0', '0.13.0') },
    { ...envelope, signature: signed(metadata('1.2.0')).signature },
  ])
    expect(() => offline.verifyDesktopFeed(altered, linux)).toThrow('signature')
})

test('even signed metadata must match the full platform, channel, version and asset contract', () => {
  const data = metadata()
  const [first, ...rest] = data.assets
  for (const altered of [
    { ...data, channel: 'prerelease' },
    { ...data, protocolVersion: 0 },
    { ...data, assets: rest },
    ...[
      { arch: 'x64' },
      { platform: 'linux' },
      { url: 'https://example.org/latest' },
      { size: -1 },
      { sha256: 'abc' },
    ].map((change) => ({
      ...data,
      assets: [{ ...first, ...change }, ...rest],
    })),
  ])
    expect(() => offline.verifyDesktopFeed(signed(altered), mac)).toThrow()
  for (const request of [
    { ...mac, arch: 'x64' },
    { ...linux, platform: 'win32' },
    { ...mac, highestVersion: '1.2.0' },
    { ...mac, currentVersion: '1.1.0' },
    { ...linux, currentVersion: '2.0.0' },
    { ...mac, currentVersion: '1.0.0-rc.1' },
  ])
    expect(() => offline.verifyDesktopFeed(signed(data), request)).toThrow()
})

test('discovery retries a missing manifest, orders paginated Desktop tags numerically and rejects replay', async () => {
  let attempts = 0
  const row = (tag_name: string) => ({
    tag_name,
    prerelease: tag_name.includes('-rc.'),
    draft: false,
  })
  const { checkDesktopFeed } = createDesktopFeed(pin, async (url) => {
    const path = String(url)
    if (path.endsWith('page=1'))
      return Response.json(
        [
          row('v99.0.0'),
          { ...row('desktop-v90.0.0'), draft: true },
          row('desktop-v1.9.0'),
          row('desktop-v2.0.0-rc.10'),
        ],
        { headers: { link: '<ignored>; rel="next"' } },
      )
    if (path.endsWith('page=2'))
      return Response.json([row('desktop-v1.10.0'), row('desktop-v2.0.0-rc.2')])
    if (path.endsWith('/desktop-v2.0.0-rc.10/desktop-update.json'))
      return Response.json(signed(metadata('2.0.0-rc.10')))
    expect(path).toBe(
      'https://github.com/glows777/Vela/releases/download/desktop-v1.10.0/desktop-update.json',
    )
    if (++attempts === 1) return new Response(null, { status: 404 })
    return Response.json(signed(metadata(attempts === 2 ? '1.9.0' : '1.10.0')))
  })
  await expect(checkDesktopFeed(mac)).rejects.toThrow('404')
  await expect(checkDesktopFeed(mac)).rejects.toThrow('selected tag')
  let capturedEnvelope: unknown
  expect(
    (
      await checkDesktopFeed({
        ...mac,
        onEnvelope: (envelope) => {
          capturedEnvelope = envelope
        },
      })
    )?.version,
  ).toBe('1.10.0')
  expect(capturedEnvelope).toMatchObject({
    payload: expect.stringContaining('"1.10.0"'),
  })
  expect(
    await checkDesktopFeed({ ...mac, currentVersion: '1.10.0' }),
  ).toBeNull()
  await expect(
    checkDesktopFeed({ ...mac, highestVersion: '1.11.0' }),
  ).rejects.toThrow('Stale')
  expect(
    (await checkDesktopFeed({ ...linux, currentVersion: '2.0.0-rc.9' }))
      ?.version,
  ).toBe('2.0.0-rc.10')
})

test('a partial draft stays hidden, retry verifies the downloads and a published retry never uploads', async () => {
  const setupFixture = async (prefix: string, includeDmg: boolean) => {
    const root = await mkdtemp(join(tmpdir(), prefix))
    // Only fixture executables are on PATH. There is no GitHub client or token.
    for (const command of ['mktemp', 'cp', 'bun'])
      await symlink(
        command === 'bun' ? process.execPath : Bun.which(command)!,
        join(root, command),
      )
    await symlink(join(import.meta.dir, '../..'), join(root, 'apps'))
    const assetsDir = join(root, 'assets')
    await mkdir(assetsDir)
    await mkdir(join(root, 'remote'))
    await writeFile(join(root, 'desktop-notes.md'), 'notes')
    for (const { name } of desktopAssets(desktop.version, { includeDmg }))
      await writeFile(join(assetsDir, name), name)
    await updateFeed('sign', assetsDir, {
      ...env,
      VELA_DESKTOP_INCLUDE_DMG: includeDmg ? '1' : '0',
    })
    return { root, assetsDir }
  }

  const runPublish = (
    cwd: string,
    opts: {
      viewMode: 'missing' | 'draft' | 'public'
      logFile?: string
      uploadLog?: string
      corruptDmg?: boolean
      forbidEdit?: boolean
      extraEnv?: Record<string, string>
    },
  ) => {
    const result = Bun.spawnSync(
      [
        '/bin/bash',
        '-c',
        `
        gh() {
          if [[ -n "\${LOG_FILE:-}" ]]; then echo "$2" >> "$LOG_FILE"; fi
          case "$2" in
            view)
              if [[ "$*" == *"--json assets"* ]]; then
                for f in remote/*; do echo "\${f#remote/}"; done
                return 0
              fi
              case "$VIEW_MODE" in
                missing) return 1 ;;
                public) echo "false:$RC" ;;
                draft) echo "true:$RC" ;;
              esac ;;
            create) [[ "$4" == --draft ]] ;;
            upload)
              shift 3
              args=()
              for arg in "$@"; do [[ "$arg" == --clobber ]] || args+=("$arg"); done
              if [[ -n "\${UPLOAD_LOG:-}" ]]; then printf '%s\\n' "\${args[@]}" > "$UPLOAD_LOG"; fi
              cp "\${args[@]}" remote/ ;;
            download)
              shift 3
              dir=""
              patterns=()
              while [[ $# -gt 0 ]]; do
                case "$1" in
                  --dir) dir="$2"; shift 2 ;;
                  --pattern) patterns+=("$2"); shift 2 ;;
                  *) shift ;;
                esac
              done
              for p in "\${patterns[@]}"; do cp "remote/$p" "$dir/"; done
              if [[ "\${CORRUPT_DMG:-}" == 1 ]]; then echo broken > "$dir"/Vela-*.dmg; fi ;;
            edit)
              if [[ "\${FORBID_EDIT:-}" == 1 ]]; then echo "unexpected-edit" >&2; return 99; fi
              [[ "$4" == --draft=false && "$*" == *"--notes-file $RUNNER_TEMP/desktop-notes.md"* ]] ;;
            *) return 1 ;;
          esac
        }
        source apps/desktop/scripts/publish-desktop.sh
      `,
      ],
      {
        cwd,
        env: {
          PATH: cwd,
          HOME: cwd,
          RUNNER_TEMP: cwd,
          TAG: env.TAG,
          VELA_DESKTOP_UPDATE_PUBLIC_KEY: pin,
          RC: String(desktop.version.includes('-rc.')),
          VIEW_MODE: opts.viewMode,
          ...(opts.logFile ? { LOG_FILE: opts.logFile } : {}),
          ...(opts.uploadLog ? { UPLOAD_LOG: opts.uploadLog } : {}),
          ...(opts.corruptDmg ? { CORRUPT_DMG: '1' } : {}),
          ...(opts.forbidEdit ? { FORBID_EDIT: '1' } : {}),
          ...opts.extraEnv,
        },
      },
    )
    return { status: result.exitCode, error: result.stderr.toString() }
  }

  const { root: dir } = await setupFixture('desktop-draft-', true)
  try {
    expect(
      runPublish(dir, {
        viewMode: 'missing',
        logFile: 'partial.log',
        corruptDmg: true,
      }).error,
    ).toContain('SHA-256')
    expect(await readFile(join(dir, 'partial.log'), 'utf8')).toBe(
      'view\ncreate\nupload\ndownload\n',
    )
    expect(
      runPublish(dir, { viewMode: 'draft', logFile: 'draft.log' }).status,
    ).toBe(0)
    expect(await readFile(join(dir, 'draft.log'), 'utf8')).toBe(
      'view\nupload\ndownload\nview\nedit\n',
    )
    expect(
      runPublish(dir, { viewMode: 'public', logFile: 'public.log' }).status,
    ).toBe(0)
    expect(await readFile(join(dir, 'public.log'), 'utf8')).toBe(
      'view\ndownload\n',
    )

    // Hybrid 2A mode: macOS assets are already in the Draft Release, so publish uploads only Linux + manifest.
    expect(
      runPublish(dir, {
        viewMode: 'draft',
        uploadLog: 'hybrid-uploaded.txt',
        extraEnv: { VELA_DESKTOP_MACOS_IN_DRAFT: '1' },
      }).status,
    ).toBe(0)
    expect(
      (await readFile(join(dir, 'hybrid-uploaded.txt'), 'utf8'))
        .trim()
        .split('\n'),
    ).toEqual([
      `assets/Vela-${desktop.version}-linux-x64.tar.gz`,
      'assets/desktop-update.json',
    ])

    // If the Draft Release is absent even with VELA_DESKTOP_MACOS_IN_DRAFT=1, upload all four files.
    expect(
      runPublish(dir, {
        viewMode: 'missing',
        uploadLog: 'fresh-uploaded.txt',
        extraEnv: { VELA_DESKTOP_MACOS_IN_DRAFT: '1' },
      }).status,
    ).toBe(0)
    expect(
      (await readFile(join(dir, 'fresh-uploaded.txt'), 'utf8'))
        .trim()
        .split('\n'),
    ).toHaveLength(4)

    // Optional-DMG 2-asset release (VELA_DESKTOP_INCLUDE_DMG=0) rejects unsigned extra assets,
    // publishes 3 files cleanly, and supports published retries without local assets/.
    const { root: noDmgDir, assetsDir: noDmgAssets } = await setupFixture(
      'desktop-draft-nodmg-',
      false,
    )
    try {
      const orphanDmg = join(
        noDmgDir,
        'remote',
        `Vela-${desktop.version}-macos-arm64.dmg`,
      )
      await writeFile(orphanDmg, 'stale-unsigned-dmg')
      const orphanBlock = runPublish(noDmgDir, {
        viewMode: 'draft',
        forbidEdit: true,
        extraEnv: { VELA_DESKTOP_INCLUDE_DMG: '0' },
      })
      expect(orphanBlock.status).not.toBe(0)
      expect(orphanBlock.error).toContain('unexpected or unsigned asset')
      await rm(orphanDmg)

      const noDmgDraft = runPublish(noDmgDir, {
        viewMode: 'missing',
        uploadLog: 'nodmg-uploaded.txt',
        extraEnv: { VELA_DESKTOP_INCLUDE_DMG: '0' },
      })
      expect(noDmgDraft.error).toBe('')
      expect(noDmgDraft.status).toBe(0)
      expect(
        (await readFile(join(noDmgDir, 'nodmg-uploaded.txt'), 'utf8'))
          .trim()
          .split('\n'),
      ).toEqual([
        `assets/Vela-${desktop.version}-macos-arm64.tar.gz`,
        `assets/Vela-${desktop.version}-linux-x64.tar.gz`,
        'assets/desktop-update.json',
      ])

      // Published retry without local assets/ verifies signature + declared assets via readDesktopRelease.
      await rm(noDmgAssets, { recursive: true, force: true })
      const publishedRetry = runPublish(noDmgDir, { viewMode: 'public' })
      expect(publishedRetry.error).toBe('')
      expect(publishedRetry.status).toBe(0)
    } finally {
      await rm(noDmgDir, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

test('verifyMacosArchive checks archive safety, updater trust anchors, Mach-O magic, and UDIF DMG trailer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verify-macos-archive-'))
  try {
    const version = '0.16.2'
    const tag = `desktop-v${version}`
    const assetsDir = join(dir, 'assets')
    await mkdir(assetsDir, { recursive: true })

    const validDmg = Buffer.alloc(1024)
    validDmg.write('koly', 512, 'ascii')
    const writeValidDmg = () =>
      writeFile(join(assetsDir, `Vela-${version}-macos-arm64.dmg`), validDmg)
    await writeValidDmg()

    const machoHeader = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])

    const packArchive = async (opts: {
      plistVersion?: string
      bundleId?: string
      plistSigning?: string
      plistKey?: string
      plistComment?: boolean
      asarBody?: string
      asarSymlink?: boolean
      updaterBody?: string
      desktopJson?: string
      execBytes?: Buffer
      extraRoot?: string
    }) => {
      const stage = join(dir, 'stage')
      await rm(stage, { recursive: true, force: true })
      await mkdir(
        join(
          stage,
          'Vela.app/Contents/Resources/app.asar.unpacked/.vite/build',
        ),
        { recursive: true },
      )
      await mkdir(join(stage, 'Vela.app/Contents/MacOS'), { recursive: true })
      const comment = opts.plistComment
        ? '<!-- <key>CFBundleIdentifier</key><string>dev.vela.desktop</string> -->\n'
        : ''
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  ${comment}<key>CFBundleShortVersionString</key><string>${opts.plistVersion ?? version}</string>
  <key>CFBundleIdentifier</key><string>${opts.bundleId ?? 'dev.vela.desktop'}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>Vela</string>
  <key>VelaUpdatePublicKey</key><string>${opts.plistKey ?? pin}</string>
  <key>VelaUpdateSigning</key><string>${opts.plistSigning ?? 'personal'}</string>
</dict></plist>`
      await writeFile(join(stage, 'Vela.app/Contents/Info.plist'), plist)
      await writeFile(
        join(stage, 'Vela.app/Contents/MacOS/Vela'),
        opts.execBytes ?? machoHeader,
      )
      const asarPath = join(stage, 'Vela.app/Contents/Resources/app.asar')
      if (opts.asarSymlink) {
        await symlink('../Info.plist', asarPath)
      } else {
        await writeFile(asarPath, opts.asarBody ?? `header-${pin}-trailer`)
      }
      await writeFile(
        join(
          stage,
          'Vela.app/Contents/Resources/app.asar.unpacked/.vite/build/desktop-update.mjs',
        ),
        opts.updaterBody ?? `const PIN = "${pin}"\n`,
      )
      await writeFile(
        join(
          stage,
          'Vela.app/Contents/Resources/app.asar.unpacked/.vite/build/desktop.json',
        ),
        opts.desktopJson ??
          JSON.stringify({ version, coreVersion: core.version }),
      )
      const tarTargets = ['Vela.app']
      if (opts.extraRoot) {
        await writeFile(join(stage, opts.extraRoot), 'escape')
        tarTargets.push(opts.extraRoot)
      }
      const tar = Bun.spawnSync(
        [
          'tar',
          ...(process.platform === 'darwin' ? ['--no-xattrs'] : []),
          '-czf',
          join(assetsDir, `Vela-${version}-macos-arm64.tar.gz`),
          '-C',
          stage,
          ...tarTargets,
        ],
        {
          env: { ...process.env, COPYFILE_DISABLE: '1' },
          stderr: 'pipe',
        },
      )
      expect(tar.exitCode).toBe(0)
    }

    await packArchive({})
    const ok = await verifyMacosArchive({ assetsDir, tag, publicKey: pin })
    expect(ok.version).toBe(version)
    expect(ok.coreVersion).toBe(core.version)
    expect(ok.bundleId).toBe('dev.vela.desktop')

    await packArchive({ plistVersion: '0.16.1' })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('CFBundleShortVersionString')

    await packArchive({ bundleId: 'dev.vela.desktop.dev' })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('CFBundleIdentifier')

    await packArchive({ plistComment: true })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('XML comments')

    await packArchive({ plistKey: 'wrong-key' })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('VelaUpdatePublicKey')

    await packArchive({ plistSigning: 'developer-id' })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('VelaUpdateSigning')

    await packArchive({ asarSymlink: true })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('Unsafe macOS archive link')

    await packArchive({ extraRoot: 'outside.txt' })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('Unsafe macOS archive entry')

    await packArchive({ asarBody: 'missing-key' })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('app.asar')

    await packArchive({ updaterBody: 'missing-key' })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('desktop-update.mjs')

    await packArchive({
      desktopJson: JSON.stringify({ version, coreVersion: '0.0.0' }),
    })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('desktop.json')

    await packArchive({ execBytes: Buffer.from('#!/bin/sh\n') })
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('Mach-O')

    await packArchive({})
    await writeFile(
      join(assetsDir, `Vela-${version}-macos-arm64.dmg`),
      Buffer.alloc(1024),
    )
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('koly')

    // Optional DMG mode: corrupt DMG still fails loudly when present, while absent DMG succeeds cleanly.
    await expect(
      verifyMacosArchive({
        assetsDir,
        tag,
        publicKey: pin,
        includeDmg: false,
      }),
    ).rejects.toThrow('koly')
    await rm(join(assetsDir, `Vela-${version}-macos-arm64.dmg`))
    await expect(
      verifyMacosArchive({ assetsDir, tag, publicKey: pin }),
    ).rejects.toThrow('Missing macOS DMG')
    const tarOnly = await verifyMacosArchive({
      assetsDir,
      tag,
      publicKey: pin,
      includeDmg: false,
    })
    expect(tarOnly.dmgSize).toBeNull()
    expect(tarOnly.tarballSize).toBeGreaterThan(0)
    await writeValidDmg()
    const optionalWithValidDmg = await verifyMacosArchive({
      assetsDir,
      tag,
      publicKey: pin,
      includeDmg: false,
    })
    expect(optionalWithValidDmg.dmgSize).toBe(validDmg.byteLength)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

test('verifyPublishedRelease checks 2-asset and 3-asset manifests, API digests, immutability, installed key, and local files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verify-published-'))
  try {
    const version = desktop.version
    const tag = `desktop-v${version}`
    const prerelease = version.includes('-rc.')

    const buildFixture = async (includeDmg: boolean, label: string) => {
      const fixtureDir = join(dir, label)
      await mkdir(fixtureDir, { recursive: true })
      const assets = desktopAssets(version, { includeDmg })
      const apiAssets = []
      for (const { name } of assets) {
        const filePath = join(fixtureDir, name)
        await writeFile(filePath, `payload:${name}:${includeDmg}`)
        const digest = await digestArtifact(filePath)
        apiAssets.push({
          name,
          state: 'uploaded',
          size: digest.size,
          digest: `sha256:${digest.sha256}`,
        })
      }
      await updateFeed('sign', fixtureDir, {
        ...env,
        VELA_DESKTOP_INCLUDE_DMG: includeDmg ? '1' : '0',
      })
      const manifestPath = join(fixtureDir, 'desktop-update.json')
      const manifestDigest = await digestArtifact(manifestPath)
      apiAssets.push({
        name: 'desktop-update.json',
        state: 'uploaded',
        size: manifestDigest.size,
        digest: `sha256:${manifestDigest.sha256}`,
      })
      return {
        fixtureDir,
        manifestPath,
        releaseRecord: {
          tag_name: tag,
          draft: false,
          prerelease,
          immutable: true,
          assets: apiAssets,
        },
      }
    }

    for (const includeDmg of [true, false]) {
      const fx = await buildFixture(includeDmg, includeDmg ? 'three' : 'two')
      const res = await verifyPublishedRelease({
        tag,
        publicKey: pin,
        localDir: fx.fixtureDir,
        expectedCoreVersion: core.version,
        expectedProtocolVersion: DAEMON_PROTOCOL_VERSION,
        platform: 'darwin',
        fetchRelease: async () => fx.releaseRecord,
        downloadManifest: async (_repo, _tag, dst) => {
          const out = join(dst, 'desktop-update.json')
          await writeFile(out, await readFile(fx.manifestPath))
          return out
        },
        readInstalledPublicKey: async () => pin,
      })
      expect(res.version).toBe(version)
      expect(res.immutable).toBe(true)
      expect(res.installedKeyChecked).toBe(true)
      expect(res.assets).toHaveLength(includeDmg ? 3 : 2)
      expect(res.assets.every((a) => a.localVerified)).toBe(true)
    }

    // Fail-loud cases: draft, non-immutable, extra/unsigned asset, mismatched installed key, digest mismatch, and local dir errors.
    const fx = await buildFixture(false, 'two-errors')
    const baseOpts = {
      tag,
      publicKey: pin,
      platform: 'darwin' as const,
      fetchRelease: async () => fx.releaseRecord,
      downloadManifest: async (_repo: string, _tag: string, dst: string) => {
        const out = join(dst, 'desktop-update.json')
        await writeFile(out, await readFile(fx.manifestPath))
        return out
      },
      readInstalledPublicKey: async () => pin,
    }

    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        fetchRelease: async () => ({ ...fx.releaseRecord, draft: true }),
      }),
    ).rejects.toThrow('still a draft')

    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        fetchRelease: async () => ({ ...fx.releaseRecord, immutable: false }),
      }),
    ).rejects.toThrow('not immutable')

    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        fetchRelease: async () => ({
          ...fx.releaseRecord,
          assets: [
            ...fx.releaseRecord.assets,
            {
              name: `Vela-${version}-macos-arm64.dmg`,
              state: 'uploaded',
              size: 1024,
              digest: `sha256:${'f'.repeat(64)}`,
            },
          ],
        }),
      }),
    ).rejects.toThrow('unexpected or unsigned asset')

    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        readInstalledPublicKey: async () => 'different-public-key',
      }),
    ).rejects.toThrow('VelaUpdatePublicKey')

    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        localDir: join(dir, 'nonexistent-dir'),
      }),
    ).rejects.toThrow('does not exist or is not a directory')

    const emptyLocalDir = join(dir, 'empty-local')
    await mkdir(emptyLocalDir, { recursive: true })
    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        localDir: emptyLocalDir,
      }),
    ).rejects.toThrow('matched 0 signed assets')

    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        fetchRelease: async () => ({
          ...fx.releaseRecord,
          assets: fx.releaseRecord.assets.map((a) =>
            a.name.endsWith('.tar.gz')
              ? { ...a, digest: `sha256:${'0'.repeat(64)}` }
              : a,
          ),
        }),
      }),
    ).rejects.toThrow('disagrees with signed manifest')

    await writeFile(
      join(fx.fixtureDir, `Vela-${version}-macos-arm64.tar.gz`),
      'tampered-local-bytes',
    )
    await expect(
      verifyPublishedRelease({
        ...baseOpts,
        localDir: fx.fixtureDir,
      }),
    ).rejects.toThrow('Local artifact')

    expect(
      parseVerifyPublishedArgs([
        'desktop-v0.17.2',
        '--local-dir',
        '/tmp/assets',
        '--skip-installed-key',
        '--dispatch-website',
      ]),
    ).toEqual({
      tag: 'desktop-v0.17.2',
      localDir: '/tmp/assets',
      skipInstalledKey: true,
      dispatchWebsite: true,
    })
    expect(() => parseVerifyPublishedArgs(['v0.17.2'])).toThrow(
      'Invalid Desktop release tag',
    )
    expect(() =>
      parseVerifyPublishedArgs(['desktop-v0.17.2', '--unknown']),
    ).toThrow('Unknown option')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

test('release-desktop.yml skips redundant desktop:check, gates only github-release on desktop-release env, polls uploaded assets, and verifies macOS archives before signing', async () => {
  const workflow = parse(
    await Bun.file(
      new URL(
        '../../../.github/workflows/release-desktop.yml',
        import.meta.url,
      ),
    ).text(),
  )
  const linux = workflow.jobs['package-linux']
  const macFallback = workflow.jobs['package-macos-hosted']
  const publish = workflow.jobs['github-release']

  expect(linux['runs-on']).toBe('ubuntu-24.04')
  expect(linux.environment).toBeUndefined()
  const linuxRuns = linux.steps
    .map((s: { run?: string }) => s.run)
    .filter(Boolean)
    .join('\n')
  expect(linuxRuns).not.toContain('desktop:check')

  expect(macFallback['runs-on']).toBe('macos-15')
  expect(macFallback.if).toContain('inputs.build_macos == true')
  const macRuns = macFallback.steps
    .map((s: { run?: string }) => s.run)
    .filter(Boolean)
    .join('\n')
  expect(macRuns).not.toContain('desktop:check')

  expect(publish.environment).toBe('desktop-release')
  const publishSteps: Array<{ run?: string }> = publish.steps
  const pollStep = publishSteps.find((s) =>
    s.run?.includes('Waiting for uploaded macOS assets'),
  )
  expect(pollStep?.run).toContain('.state == "uploaded"')
  expect(pollStep?.run).toContain('.size > 0')
  expect(pollStep?.run).toContain('<!-- vela-macos-ready: dmg,tar.gz -->')
  expect(pollStep?.run).toContain('<!-- vela-macos-ready: tar.gz -->')

  // Exercise the actual workflow polling script across bridge fast-fail, dmg+tar.gz, tar.gz-only, and orphan DMG cases.
  const pollDir = await mkdtemp(join(tmpdir(), 'poll-macos-draft-'))
  try {
    const runPoll = async (opts: {
      requireDmg: '0' | '1'
      draftPayload: Record<string, unknown>
    }) => {
      const ghOutput = join(
        pollDir,
        `out-${Math.random().toString(36).slice(2)}`,
      )
      const downloaded = join(
        pollDir,
        `dl-${Math.random().toString(36).slice(2)}`,
      )
      await writeFile(ghOutput, '')
      const proc = Bun.spawnSync(
        [
          '/bin/bash',
          '-c',
          `
          sleep() { return 0; }
          gh() {
            case "$2" in
              view) printf '%s\n' "$DRAFT_JSON" ;;
              download) printf '%s\n' "$*" > "$DL_LOG" ;;
              *) return 1 ;;
            esac
          }
          ${pollStep!.run}
        `,
        ],
        {
          cwd: pollDir,
          env: {
            ...process.env,
            TAG: 'desktop-v0.17.3',
            VELA_DESKTOP_INCLUDE_DMG: opts.requireDmg,
            GITHUB_OUTPUT: ghOutput,
            DRAFT_JSON: JSON.stringify(opts.draftPayload),
            DL_LOG: downloaded,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      return {
        exitCode: proc.exitCode,
        stderr: proc.stderr.toString(),
        output: (await readFile(ghOutput, 'utf8')).trim(),
        downloadArgs: (await Bun.file(downloaded).exists())
          ? (await readFile(downloaded, 'utf8')).trim()
          : '',
      }
    }

    // Bridge protection (VELA_DESKTOP_INCLUDE_DMG=1) fails immediately on tar.gz-only marker.
    const bridgeFail = await runPoll({
      requireDmg: '1',
      draftPayload: {
        isDraft: true,
        isPrerelease: false,
        body: 'Notes\n\n<!-- vela-macos-ready: tar.gz -->\n',
        assets: [
          {
            name: 'Vela-0.17.3-macos-arm64.tar.gz',
            state: 'uploaded',
            size: 123,
          },
        ],
      },
    })
    expect(bridgeFail.exitCode).not.toBe(0)
    expect(bridgeFail.stderr).toContain('bridge-release compatibility')

    // With VELA_DESKTOP_INCLUDE_DMG=0, a dmg,tar.gz marker still downloads both and outputs include_dmg=1.
    const withDmgOptIn = await runPoll({
      requireDmg: '0',
      draftPayload: {
        isDraft: true,
        isPrerelease: false,
        body: 'Notes\n\n<!-- vela-macos-ready: dmg,tar.gz -->\n',
        assets: [
          {
            name: 'Vela-0.17.3-macos-arm64.tar.gz',
            state: 'uploaded',
            size: 123,
          },
          {
            name: 'Vela-0.17.3-macos-arm64.dmg',
            state: 'uploaded',
            size: 456,
          },
        ],
      },
    })
    expect(withDmgOptIn.exitCode).toBe(0)
    expect(withDmgOptIn.output).toBe('include_dmg=1')
    expect(withDmgOptIn.downloadArgs).toContain('Vela-0.17.3-macos-arm64.dmg')
    expect(withDmgOptIn.downloadArgs).toContain(
      'Vela-0.17.3-macos-arm64.tar.gz',
    )

    // With VELA_DESKTOP_INCLUDE_DMG=0, a tar.gz marker downloads only tar.gz and outputs include_dmg=0.
    const tarOnly = await runPoll({
      requireDmg: '0',
      draftPayload: {
        isDraft: true,
        isPrerelease: false,
        body: 'Notes\n\n<!-- vela-macos-ready: tar.gz -->\n',
        assets: [
          {
            name: 'Vela-0.17.3-macos-arm64.tar.gz',
            state: 'uploaded',
            size: 123,
          },
        ],
      },
    })
    expect(tarOnly.exitCode).toBe(0)
    expect(tarOnly.output).toBe('include_dmg=0')
    expect(tarOnly.downloadArgs).not.toContain('.dmg')

    // With VELA_DESKTOP_INCLUDE_DMG=0 and tar.gz marker, an extra attached DMG fails immediately.
    const extraDmg = await runPoll({
      requireDmg: '0',
      draftPayload: {
        isDraft: true,
        isPrerelease: false,
        body: 'Notes\n\n<!-- vela-macos-ready: tar.gz -->\n',
        assets: [
          {
            name: 'Vela-0.17.3-macos-arm64.tar.gz',
            state: 'uploaded',
            size: 123,
          },
          {
            name: 'Vela-0.17.3-macos-arm64.dmg',
            state: 'uploaded',
            size: 456,
          },
        ],
      },
    })
    expect(extraDmg.exitCode).not.toBe(0)
    expect(extraDmg.stderr).toContain('extra Vela-0.17.3-macos-arm64.dmg')
  } finally {
    await rm(pollDir, { recursive: true, force: true })
  }

  const verifyIdx = publishSteps.findIndex((s) =>
    s.run?.includes('verify-macos-archive.ts'),
  )
  const signIdx = publishSteps.findIndex((s) =>
    s.run?.includes('update-feed.ts sign'),
  )
  expect(verifyIdx).toBeGreaterThan(0)
  expect(signIdx).toBeGreaterThan(verifyIdx)
  expect(workflow.env.VELA_DESKTOP_INCLUDE_DMG).toBe(
    `\${{ github.event_name == 'workflow_dispatch' && (inputs.include_dmg && '1' || '0') || '0' }}`,
  )
  expect(workflow.on.workflow_dispatch.inputs.include_dmg.default).toBe(true)
  const websiteStep = publishSteps.find((s) =>
    s.run?.includes('vela-website/dispatches'),
  )
  expect(websiteStep?.run).toContain('event_type=vela-released')
  expect(websiteStep?.run).toContain('client_payload[component]=desktop')
  expect(
    (websiteStep as { 'continue-on-error'?: boolean })?.['continue-on-error'],
  ).toBe(true)
})

test('missing macOS production inputs stop packaging before any keychain command', () => {
  const inputs = [
    'VELA_MAC_CERTIFICATE',
    'VELA_MAC_CERTIFICATE_PASSWORD',
    'VELA_APPLE_TEAM_ID',
    'VELA_APPLE_API_KEY',
    'VELA_APPLE_API_KEY_ID',
    'VELA_APPLE_API_ISSUER',
    'VELA_DESKTOP_UPDATE_PUBLIC_KEY',
  ]
  const placeholders = Object.fromEntries(
    inputs.map((name) => [name, 'fixture']),
  )
  for (const name of inputs) {
    const result = Bun.spawnSync(
      ['/bin/bash', join(import.meta.dir, '../scripts/package-macos.sh')],
      {
        env: { ...placeholders, [name]: '', PATH: '/nonexistent' },
      },
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain(name)
  }
}, 15_000)
