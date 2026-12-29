/**
 * Server-side integrity verification for macOS Desktop release archives before Ed25519 signing.
 * Confirms the tarball and DMG exist, extracts only Info.plist and app.asar, and checks that
 * the release version, bundle ID, and pinned Ed25519 public key match the tagged release.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const RELEASE_BUNDLE_ID = 'dev.vela.desktop'

function plistString(plistText: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`).exec(
    plistText,
  )?.[1]
}

export interface VerifyMacosArchiveOptions {
  assetsDir: string
  tag: string
  publicKey: string
}

export async function verifyMacosArchive(
  options: VerifyMacosArchiveOptions,
): Promise<{
  version: string
  bundleId: string
  tarballSize: number
  dmgSize: number
}> {
  const { assetsDir, tag, publicKey } = options
  if (!/^desktop-v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$/.test(tag)) {
    throw new Error(`Invalid Desktop release tag: ${tag}`)
  }
  if (!publicKey.trim()) {
    throw new Error('Missing VELA_DESKTOP_UPDATE_PUBLIC_KEY')
  }
  const version = tag.slice('desktop-v'.length)
  const dir = resolve(assetsDir)
  const tarball = join(dir, `Vela-${version}-macos-arm64.tar.gz`)
  const dmg = join(dir, `Vela-${version}-macos-arm64.dmg`)

  if (!existsSync(tarball)) {
    throw new Error(`Missing macOS tarball: ${tarball}`)
  }
  if (!existsSync(dmg)) {
    throw new Error(`Missing macOS DMG: ${dmg}`)
  }
  const [tarStat, dmgStat] = await Promise.all([stat(tarball), stat(dmg)])
  if (tarStat.size <= 0) throw new Error(`Empty macOS tarball: ${tarball}`)
  if (dmgStat.size <= 0) throw new Error(`Empty macOS DMG: ${dmg}`)

  const scratch = await mkdtemp(join(tmpdir(), 'vela-verify-macos-archive-'))
  try {
    const plistEntry = 'Vela.app/Contents/Info.plist'
    const asarEntry = 'Vela.app/Contents/Resources/app.asar'
    const extract = Bun.spawnSync(
      ['tar', '-xzf', tarball, '-C', scratch, plistEntry, asarEntry],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    if (extract.exitCode !== 0) {
      throw new Error(
        `Failed to extract ${plistEntry} and ${asarEntry} from ${tarball}: ${extract.stderr.toString().trim()}`,
      )
    }

    const plistPath = join(scratch, plistEntry)
    const asarPath = join(scratch, asarEntry)
    const plistText = await readFile(plistPath, 'utf8')
    const foundVersion = plistString(plistText, 'CFBundleShortVersionString')
    if (foundVersion !== version) {
      throw new Error(
        `macOS archive Info.plist CFBundleShortVersionString mismatch: expected ${version}, got ${foundVersion ?? '<missing>'}`,
      )
    }
    const bundleId = plistString(plistText, 'CFBundleIdentifier')
    if (bundleId !== RELEASE_BUNDLE_ID) {
      throw new Error(
        `macOS archive Info.plist CFBundleIdentifier mismatch: expected ${RELEASE_BUNDLE_ID}, got ${bundleId ?? '<missing>'}`,
      )
    }

    const asarBytes = await readFile(asarPath)
    if (!asarBytes.includes(Buffer.from(publicKey, 'utf8'))) {
      throw new Error(
        'macOS archive app.asar does not contain the expected VELA_DESKTOP_UPDATE_PUBLIC_KEY',
      )
    }

    return {
      version,
      bundleId,
      tarballSize: tarStat.size,
      dmgSize: dmgStat.size,
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [assetsDir] = process.argv.slice(2)
  if (!assetsDir) {
    throw new Error(
      'Usage: bun apps/desktop/scripts/verify-macos-archive.ts <assets-dir>',
    )
  }
  const result = await verifyMacosArchive({
    assetsDir,
    tag: process.env.TAG ?? '',
    publicKey: process.env.VELA_DESKTOP_UPDATE_PUBLIC_KEY ?? '',
  })
  console.log(
    `Verified macOS archive for desktop-v${result.version} (${result.bundleId}, tar.gz=${result.tarballSize}B, dmg=${result.dmgSize}B).`,
  )
}
