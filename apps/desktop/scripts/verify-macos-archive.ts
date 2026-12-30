/**
 * Server-side integrity verification for macOS Desktop release archives before Ed25519 signing.
 * Validates the tar archive structure using the same safety rules as the macOS updater,
 * checks every updater trust anchor (Info.plist, desktop-update.mjs, desktop.json, app.asar,
 * Mach-O executable), and checks the UDIF `koly` trailer on the DMG.
 */
import { existsSync } from 'node:fs'
import { lstat, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { list } from 'tar'
import coreManifest from '../../../packages/vela/package.json'

const RELEASE_BUNDLE_ID = 'dev.vela.desktop'
const APP_ROOT = 'Vela.app'
const PLIST_ENTRY = 'Vela.app/Contents/Info.plist'
const EXECUTABLE_ENTRY = 'Vela.app/Contents/MacOS/Vela'
const ASAR_ENTRY = 'Vela.app/Contents/Resources/app.asar'
const UPDATER_ENTRY =
  'Vela.app/Contents/Resources/app.asar.unpacked/.vite/build/desktop-update.mjs'
const VERSION_ENTRY =
  'Vela.app/Contents/Resources/app.asar.unpacked/.vite/build/desktop.json'

const REQUIRED_FILES = [
  PLIST_ENTRY,
  EXECUTABLE_ENTRY,
  ASAR_ENTRY,
  UPDATER_ENTRY,
  VERSION_ENTRY,
] as const

const MACHO_MAGICS = new Set([
  0xcffaedfe, // MH_MAGIC_64 (little-endian)
  0xfeedfacf, // MH_MAGIC_64 (big-endian)
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
])

const UDIF_KOLY_MAGIC = 0x6b6f6c79 // 'koly'

function plistString(plistText: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`).exec(
    plistText,
  )?.[1]
}

async function inspectArchiveEntries(tarball: string): Promise<void> {
  const names = new Set<string>()
  const links = new Set<string>()
  const regularFiles = new Set<string>()
  let bytes = 0

  await list({
    file: tarball,
    strict: true,
    onEntry(entry) {
      const name = entry.path.replace(/\/$/, '')
      const key = name.normalize('NFC').toLowerCase()
      bytes += entry.size
      if (
        (name !== APP_ROOT && !name.startsWith(`${APP_ROOT}/`)) ||
        name
          .split('/')
          .some((part) => !part || part === '.' || part === '..') ||
        names.has(key) ||
        bytes > 2 ** 31 ||
        (entry.mode ?? 0) & 0o6000 ||
        !['Directory', 'File', 'SymbolicLink'].includes(entry.type)
      ) {
        throw new Error(`Unsafe macOS archive entry: ${name}`)
      }
      names.add(key)
      if (entry.type === 'File') {
        regularFiles.add(name)
      } else if (entry.type === 'SymbolicLink') {
        const link = entry.linkpath
        if (!link || isAbsolute(link) || link.split('/').includes('..')) {
          throw new Error(`Unsafe macOS archive link: ${name}`)
        }
        links.add(key)
      }
    },
  })

  for (const name of names) {
    let parent = dirname(name)
    while (parent !== '.') {
      if (links.has(parent)) {
        throw new Error(`macOS archive writes through a link: ${parent}`)
      }
      parent = dirname(parent)
    }
  }

  for (const required of REQUIRED_FILES) {
    if (!regularFiles.has(required)) {
      throw new Error(
        `macOS archive is missing required regular file: ${required}`,
      )
    }
  }
}

async function verifyDmgTrailer(dmgPath: string, size: number): Promise<void> {
  if (size < 512) {
    throw new Error(
      `Invalid macOS DMG (${size} bytes, smaller than 512-byte UDIF trailer): ${dmgPath}`,
    )
  }
  const handle = await open(dmgPath, 'r')
  try {
    const trailer = Buffer.alloc(4)
    const { bytesRead } = await handle.read(trailer, 0, 4, size - 512)
    if (bytesRead !== 4 || trailer.readUInt32BE(0) !== UDIF_KOLY_MAGIC) {
      throw new Error(
        `Invalid macOS DMG trailer (missing UDIF koly signature): ${dmgPath}`,
      )
    }
  } finally {
    await handle.close()
  }
}

export interface VerifyMacosArchiveOptions {
  assetsDir: string
  tag: string
  publicKey: string
  signing?: 'personal' | 'developer-id'
  coreVersion?: string
  includeDmg?: boolean
}

export async function verifyMacosArchive(
  options: VerifyMacosArchiveOptions,
): Promise<{
  version: string
  coreVersion: string
  bundleId: string
  signing: 'personal' | 'developer-id'
  tarballSize: number
  dmgSize: number | null
}> {
  const {
    assetsDir,
    tag,
    publicKey,
    signing = 'personal',
    coreVersion = coreManifest.version,
    includeDmg = true,
  } = options
  if (!/^desktop-v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$/.test(tag)) {
    throw new Error(`Invalid Desktop release tag: ${tag}`)
  }
  if (!publicKey.trim()) {
    throw new Error('Missing VELA_DESKTOP_UPDATE_PUBLIC_KEY')
  }
  if (signing !== 'personal' && signing !== 'developer-id') {
    throw new Error(`Unsupported macOS signing policy: ${signing}`)
  }

  const version = tag.slice('desktop-v'.length)
  const dir = resolve(assetsDir)
  const tarball = join(dir, `Vela-${version}-macos-arm64.tar.gz`)
  const dmg = join(dir, `Vela-${version}-macos-arm64.dmg`)

  if (!existsSync(tarball)) {
    throw new Error(`Missing macOS tarball: ${tarball}`)
  }
  const hasDmg = existsSync(dmg)
  if (includeDmg && !hasDmg) {
    throw new Error(`Missing macOS DMG: ${dmg}`)
  }
  const tarStat = await stat(tarball)
  if (tarStat.size <= 0) throw new Error(`Empty macOS tarball: ${tarball}`)
  let dmgSize: number | null = null
  if (hasDmg) {
    const dmgStat = await stat(dmg)
    await verifyDmgTrailer(dmg, dmgStat.size)
    dmgSize = dmgStat.size
  }

  await inspectArchiveEntries(tarball)

  const scratch = await mkdtemp(join(tmpdir(), 'vela-verify-macos-archive-'))
  try {
    const extract = Bun.spawnSync(
      ['tar', '-xzf', tarball, '-C', scratch, ...REQUIRED_FILES],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    if (extract.exitCode !== 0) {
      throw new Error(
        `Failed to extract verified entries from ${tarball}: ${extract.stderr.toString().trim()}`,
      )
    }

    for (const rel of REQUIRED_FILES) {
      const st = await lstat(join(scratch, rel))
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`Extracted macOS archive entry is not a file: ${rel}`)
      }
    }

    const plistText = await readFile(join(scratch, PLIST_ENTRY), 'utf8')
    if (!plistText.trimStart().startsWith('<?xml')) {
      throw new Error('macOS archive Info.plist is not an XML plist')
    }
    if (plistText.includes('<!--')) {
      throw new Error(
        'macOS archive Info.plist contains unexpected XML comments',
      )
    }

    const expectedPlist: Record<string, string> = {
      CFBundleShortVersionString: version,
      CFBundleIdentifier: RELEASE_BUNDLE_ID,
      CFBundlePackageType: 'APPL',
      CFBundleExecutable: 'Vela',
      VelaUpdatePublicKey: publicKey,
      VelaUpdateSigning: signing,
    }
    for (const [key, expected] of Object.entries(expectedPlist)) {
      const actual = plistString(plistText, key)
      if (actual !== expected) {
        throw new Error(
          `macOS archive Info.plist ${key} mismatch: expected ${expected}, got ${actual ?? '<missing>'}`,
        )
      }
    }

    const pinBytes = Buffer.from(publicKey, 'utf8')
    const [asarBytes, updaterBytes, versionJson, execBytes] = await Promise.all(
      [
        readFile(join(scratch, ASAR_ENTRY)),
        readFile(join(scratch, UPDATER_ENTRY)),
        readFile(join(scratch, VERSION_ENTRY), 'utf8'),
        readFile(join(scratch, EXECUTABLE_ENTRY)),
      ],
    )

    if (!asarBytes.includes(pinBytes)) {
      throw new Error(
        'macOS archive app.asar does not contain the expected VELA_DESKTOP_UPDATE_PUBLIC_KEY',
      )
    }
    if (!updaterBytes.includes(pinBytes)) {
      throw new Error(
        'macOS archive desktop-update.mjs does not contain the expected VELA_DESKTOP_UPDATE_PUBLIC_KEY',
      )
    }

    const meta = JSON.parse(versionJson) as {
      version?: unknown
      coreVersion?: unknown
    }
    if (meta.version !== version || meta.coreVersion !== coreVersion) {
      throw new Error(
        `macOS archive desktop.json mismatch: expected {version:${version}, coreVersion:${coreVersion}}, got ${versionJson.trim()}`,
      )
    }

    if (execBytes.length < 4 || !MACHO_MAGICS.has(execBytes.readUInt32BE(0))) {
      throw new Error(
        'macOS archive Contents/MacOS/Vela is not a valid 64-bit or universal Mach-O binary',
      )
    }

    return {
      version,
      coreVersion,
      bundleId: RELEASE_BUNDLE_ID,
      signing,
      tarballSize: tarStat.size,
      dmgSize,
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
  const signingEnv = process.env.VELA_DESKTOP_MAC_SIGNING ?? 'personal'
  if (signingEnv !== 'personal' && signingEnv !== 'developer-id') {
    throw new Error(`Unsupported VELA_DESKTOP_MAC_SIGNING: ${signingEnv}`)
  }
  const includeDmg = process.env.VELA_DESKTOP_INCLUDE_DMG !== '0'
  const result = await verifyMacosArchive({
    assetsDir,
    tag: process.env.TAG ?? '',
    publicKey: process.env.VELA_DESKTOP_UPDATE_PUBLIC_KEY ?? '',
    signing: signingEnv,
    includeDmg,
  })
  const dmgSummary =
    result.dmgSize === null ? 'dmg=skipped' : `dmg=${result.dmgSize}B`
  console.log(
    `Verified macOS archive for desktop-v${result.version} (${result.bundleId}, core=${result.coreVersion}, signing=${result.signing}, tar.gz=${result.tarballSize}B, ${dmgSummary}).`,
  )
}
