#!/usr/bin/env bun
/**
 * Fast post-publication verification for signed Desktop GitHub Releases.
 *
 * Downloads only the ~1 KB `desktop-update.json` manifest, verifies its Ed25519
 * signature against `VELA_DESKTOP_UPDATE_PUBLIC_KEY` (and the installed macOS
 * `/Applications/Vela.app` Info.plist key when present), checks release
 * immutability, and matches every signed asset's byte length and SHA-256 against
 * GitHub's immutable Release API `digest` field (plus optional local artifacts).
 */

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import core from '../../../packages/vela/package.json'
import { DAEMON_PROTOCOL_VERSION } from '../../../packages/vela/src/daemon/protocol.ts'
import desktop from '../package.json'
import {
  desktopAssets,
  desktopChannel,
  digestArtifact,
  readDesktopRelease,
} from '../src/main/updates/feed.ts'

const TAG_PATTERN = /^desktop-v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$/
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
const INSTALLED_PLIST = '/Applications/Vela.app/Contents/Info.plist'
const MANIFEST_NAME = 'desktop-update.json'

export type PublishedReleaseAsset = {
  name: string
  state?: string
  size: number
  digest?: string | null
}

export type PublishedReleaseRecord = {
  tag_name?: string
  draft: boolean
  prerelease: boolean
  assets: PublishedReleaseAsset[]
}

export type VerifyPublishedReleaseOptions = {
  tag: string
  repo?: string
  publicKey: string | Promise<string>
  localDir?: string
  skipInstalledKey?: boolean
  expectedCoreVersion?: string
  expectedProtocolVersion?: number
  platform?: NodeJS.Platform
  fetchRelease?: (repo: string, tag: string) => Promise<PublishedReleaseRecord>
  checkImmutable?: (repo: string, tag: string) => Promise<boolean | null>
  downloadManifest?: (
    repo: string,
    tag: string,
    directory: string,
  ) => Promise<string>
  readInstalledPublicKey?: () => Promise<string | null>
}

export type VerifiedPublishedAsset = {
  name: string
  platform: 'darwin' | 'linux'
  arch: 'arm64' | 'x64'
  format: 'tar.gz' | 'dmg'
  size: number
  sha256: string
  localVerified: boolean
}

export type VerifyPublishedReleaseResult = {
  tag: string
  repo: string
  version: string
  coreVersion: string
  protocolVersion: number
  channel: 'stable' | 'prerelease'
  immutable: boolean | null
  installedKeyChecked: boolean
  assets: VerifiedPublishedAsset[]
}

export function validateReleaseTag(rawTag: string): string {
  const tag = rawTag.trim()
  if (!TAG_PATTERN.test(tag)) {
    throw new Error(`Invalid Desktop release tag: "${rawTag}".`)
  }
  return tag
}

export function validateRepoSlug(rawRepo: string): string {
  const repo = rawRepo.trim()
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(
      `Invalid GitHub repository "${rawRepo}": expected "owner/name".`,
    )
  }
  const [owner, name] = repo.split('/')
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error(
      `Invalid GitHub repository "${rawRepo}": path segments must not be "." or "..".`,
    )
  }
  return repo
}

async function runCommandCapture(
  argv: string[],
  label: string,
): Promise<string> {
  const proc = Bun.spawn(argv, {
    env: { ...process.env, LC_ALL: 'C' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(
      `${label} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim() || 'no output'}`,
    )
  }
  return stdout
}

async function defaultFetchRelease(
  repo: string,
  tag: string,
): Promise<PublishedReleaseRecord> {
  const raw = await runCommandCapture(
    ['gh', 'api', `repos/${repo}/releases/tags/${tag}`],
    `gh api release ${tag}`,
  )
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Unexpected GitHub release payload for ${tag}.`)
  }
  const record = parsed as Record<string, unknown>
  if (
    typeof record.draft !== 'boolean' ||
    typeof record.prerelease !== 'boolean' ||
    !Array.isArray(record.assets)
  ) {
    throw new Error(`Malformed GitHub release payload for ${tag}.`)
  }
  const assets: PublishedReleaseAsset[] = record.assets.map((entry) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof (entry as { name?: unknown }).name !== 'string' ||
      typeof (entry as { size?: unknown }).size !== 'number'
    ) {
      throw new Error(`Malformed release asset entry in ${tag}.`)
    }
    const item = entry as {
      name: string
      state?: unknown
      size: number
      digest?: unknown
    }
    return {
      name: item.name,
      ...(typeof item.state === 'string' ? { state: item.state } : {}),
      size: item.size,
      digest: typeof item.digest === 'string' ? item.digest : null,
    }
  })
  return {
    ...(typeof record.tag_name === 'string'
      ? { tag_name: record.tag_name }
      : {}),
    draft: record.draft,
    prerelease: record.prerelease,
    assets,
  }
}

async function defaultCheckImmutable(
  repo: string,
  tag: string,
): Promise<boolean | null> {
  const proc = Bun.spawn(
    [
      'gh',
      'release',
      'view',
      tag,
      '--repo',
      repo,
      '--json',
      'isImmutable',
      '--jq',
      '.isImmutable',
    ],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    const err = stderr.trim()
    if (/unknown JSON field/i.test(err)) return null
    throw new Error(
      `gh release view --json isImmutable failed for ${tag} (exit ${exitCode}): ${err || stdout.trim() || 'no output'}`,
    )
  }
  const value = stdout.trim()
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`Unexpected isImmutable response for ${tag}: "${value}".`)
}

async function defaultDownloadManifest(
  repo: string,
  tag: string,
  directory: string,
): Promise<string> {
  await runCommandCapture(
    [
      'gh',
      'release',
      'download',
      tag,
      '--repo',
      repo,
      '--dir',
      directory,
      '--pattern',
      MANIFEST_NAME,
      '--clobber',
    ],
    `gh release download ${MANIFEST_NAME}`,
  )
  return join(directory, MANIFEST_NAME)
}

async function defaultReadInstalledPublicKey(): Promise<string | null> {
  if (!existsSync(INSTALLED_PLIST)) return null
  const value = await runCommandCapture(
    ['defaults', 'read', INSTALLED_PLIST, 'VelaUpdatePublicKey'],
    `defaults read ${INSTALLED_PLIST}`,
  )
  return value.trim()
}

export async function verifyPublishedRelease(
  options: VerifyPublishedReleaseOptions,
): Promise<VerifyPublishedReleaseResult> {
  const tag = validateReleaseTag(options.tag)
  const repo = validateRepoSlug(options.repo ?? 'glows777/Vela')
  if (typeof options.publicKey === 'string' && !options.publicKey.trim()) {
    throw new Error('Missing VELA_DESKTOP_UPDATE_PUBLIC_KEY.')
  }
  const version = tag.slice('desktop-v'.length)
  const expectedChannel = desktopChannel(version)
  const expectedPrerelease = expectedChannel === 'prerelease'
  const platform = options.platform ?? process.platform
  const fetchRelease = options.fetchRelease ?? defaultFetchRelease
  const checkImmutable = options.checkImmutable ?? defaultCheckImmutable
  const downloadManifest = options.downloadManifest ?? defaultDownloadManifest
  const readInstalledPublicKey =
    options.readInstalledPublicKey ?? defaultReadInstalledPublicKey

  const scratch = await mkdtemp(join(tmpdir(), 'vela-verify-published-'))
  try {
    const [rawPublicKey, releaseRecord, immutable, manifestPath, installedKey] =
      await Promise.all([
        Promise.resolve(options.publicKey),
        fetchRelease(repo, tag),
        checkImmutable(repo, tag),
        downloadManifest(repo, tag, scratch),
        !options.skipInstalledKey && platform === 'darwin'
          ? readInstalledPublicKey()
          : Promise.resolve(null),
      ])
    const publicKey = rawPublicKey.trim()
    if (!publicKey) {
      throw new Error('Missing VELA_DESKTOP_UPDATE_PUBLIC_KEY.')
    }

    if (releaseRecord.tag_name && releaseRecord.tag_name !== tag) {
      throw new Error(
        `GitHub release tag mismatch: expected ${tag}, got ${releaseRecord.tag_name}.`,
      )
    }
    if (releaseRecord.draft) {
      throw new Error(`Release ${tag} on ${repo} is still a draft.`)
    }
    if (releaseRecord.prerelease !== expectedPrerelease) {
      throw new Error(
        `Release ${tag} prerelease flag (${String(releaseRecord.prerelease)}) disagrees with channel ${expectedChannel}.`,
      )
    }
    if (immutable === false) {
      throw new Error(
        `Release ${tag} on ${repo} is not immutable (isImmutable=false).`,
      )
    }

    let installedKeyChecked = false
    if (
      !options.skipInstalledKey &&
      platform === 'darwin' &&
      installedKey !== null
    ) {
      if (installedKey !== publicKey) {
        throw new Error(
          `Installed /Applications/Vela.app VelaUpdatePublicKey does not match VELA_DESKTOP_UPDATE_PUBLIC_KEY.`,
        )
      }
      installedKeyChecked = true
    }

    const apiAssets = new Map<string, PublishedReleaseAsset>()
    for (const asset of releaseRecord.assets) {
      if (apiAssets.has(asset.name)) {
        throw new Error(
          `Duplicate release asset "${asset.name}" in GitHub Release ${tag}.`,
        )
      }
      apiAssets.set(asset.name, asset)
    }

    const manifestApiAsset = apiAssets.get(MANIFEST_NAME)
    if (!manifestApiAsset) {
      throw new Error(`Release ${tag} is missing ${MANIFEST_NAME}.`)
    }
    if (manifestApiAsset.state !== 'uploaded' || manifestApiAsset.size <= 0) {
      throw new Error(
        `Release ${tag} asset ${MANIFEST_NAME} is not cleanly uploaded (state=${String(manifestApiAsset.state)}, size=${manifestApiAsset.size}).`,
      )
    }
    if (
      !manifestApiAsset.digest ||
      !DIGEST_PATTERN.test(manifestApiAsset.digest)
    ) {
      throw new Error(
        `Release ${tag} asset ${MANIFEST_NAME} is missing a valid sha256 digest.`,
      )
    }

    const [manifestText, manifestDigest] = await Promise.all([
      readFile(manifestPath, 'utf8'),
      digestArtifact(manifestPath),
    ])
    if (
      manifestDigest.size !== manifestApiAsset.size ||
      `sha256:${manifestDigest.sha256}` !== manifestApiAsset.digest
    ) {
      throw new Error(
        `Downloaded ${MANIFEST_NAME} does not match GitHub Release API digest or size.`,
      )
    }

    const signedRelease = readDesktopRelease(
      JSON.parse(manifestText) as unknown,
      publicKey,
    )
    if (signedRelease.version !== version) {
      throw new Error(
        `Signed ${MANIFEST_NAME} version (${signedRelease.version}) does not match tag ${tag}.`,
      )
    }
    if (
      options.expectedCoreVersion !== undefined &&
      signedRelease.coreVersion !== options.expectedCoreVersion
    ) {
      throw new Error(
        `Signed ${MANIFEST_NAME} coreVersion (${signedRelease.coreVersion}) does not match expected ${options.expectedCoreVersion}.`,
      )
    }
    if (
      options.expectedProtocolVersion !== undefined &&
      signedRelease.protocolVersion !== options.expectedProtocolVersion
    ) {
      throw new Error(
        `Signed ${MANIFEST_NAME} protocolVersion (${signedRelease.protocolVersion}) does not match expected ${options.expectedProtocolVersion}.`,
      )
    }

    const assetNamesByUrl = new Map(
      desktopAssets(version, { includeDmg: true }).map((asset) => [
        asset.url,
        asset.name,
      ]),
    )
    const localDir = options.localDir ? resolve(options.localDir) : undefined

    const verifiedAssets: VerifiedPublishedAsset[] = await Promise.all(
      signedRelease.assets.map(async (asset) => {
        const name = assetNamesByUrl.get(asset.url)
        if (!name) {
          throw new Error(`Unknown Desktop asset URL in manifest: ${asset.url}`)
        }
        const remote = apiAssets.get(name)
        if (!remote) {
          throw new Error(`Release ${tag} is missing signed asset "${name}".`)
        }
        if (remote.state !== 'uploaded' || remote.size <= 0) {
          throw new Error(
            `Release ${tag} asset "${name}" is not uploaded (state=${String(remote.state)}, size=${remote.size}).`,
          )
        }
        if (!remote.digest || !DIGEST_PATTERN.test(remote.digest)) {
          throw new Error(
            `Release ${tag} asset "${name}" has missing or invalid digest: ${String(remote.digest)}.`,
          )
        }
        if (
          remote.size !== asset.size ||
          remote.digest !== `sha256:${asset.sha256}`
        ) {
          throw new Error(
            `Release ${tag} asset "${name}" disagrees with signed manifest (api size=${remote.size} digest=${remote.digest}, signed size=${asset.size} digest=sha256:${asset.sha256}).`,
          )
        }

        let localVerified = false
        if (localDir) {
          const localPath = join(localDir, name)
          if (existsSync(localPath)) {
            const localDigest = await digestArtifact(localPath)
            if (
              localDigest.size !== asset.size ||
              localDigest.sha256 !== asset.sha256
            ) {
              throw new Error(
                `Local artifact "${localPath}" disagrees with signed manifest (local size=${localDigest.size} sha256=${localDigest.sha256}, signed size=${asset.size} sha256=${asset.sha256}).`,
              )
            }
            localVerified = true
          }
        }

        return {
          name,
          platform: asset.platform,
          arch: asset.arch,
          format: asset.format,
          size: asset.size,
          sha256: asset.sha256,
          localVerified,
        }
      }),
    )

    return {
      tag,
      repo,
      version: signedRelease.version,
      coreVersion: signedRelease.coreVersion,
      protocolVersion: signedRelease.protocolVersion,
      channel: signedRelease.channel,
      immutable,
      installedKeyChecked,
      assets: verifiedAssets,
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export function parseVerifyPublishedArgs(argv: readonly string[]): {
  tag: string
  localDir?: string
  skipInstalledKey: boolean
  dispatchWebsite: boolean
} {
  let tag: string | undefined
  let localDir: string | undefined
  let skipInstalledKey = false
  let dispatchWebsite = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--local-dir') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) {
        throw new Error('--local-dir requires a directory path.')
      }
      localDir = value
      continue
    }
    if (arg === '--skip-installed-key') {
      skipInstalledKey = true
      continue
    }
    if (arg === '--dispatch-website') {
      dispatchWebsite = true
      continue
    }
    if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`)
    }
    if (tag !== undefined) {
      throw new Error(`Unexpected extra positional argument: ${arg}`)
    }
    tag = arg
  }

  if (!tag) {
    throw new Error(
      'Usage: bun apps/desktop/scripts/verify-published-release.ts <tag> [--local-dir <dir>] [--skip-installed-key] [--dispatch-website]',
    )
  }

  return {
    tag: validateReleaseTag(tag),
    ...(localDir !== undefined ? { localDir } : {}),
    skipInstalledKey,
    dispatchWebsite,
  }
}

async function dispatchWebsiteSync(repo: string, tag: string): Promise<void> {
  try {
    const sha = (
      await runCommandCapture(
        ['gh', 'api', `repos/${repo}/commits/${tag}`, '--jq', '.sha'],
        `gh api resolve commit for ${tag}`,
      )
    ).trim()
    await runCommandCapture(
      [
        'gh',
        'api',
        '-X',
        'POST',
        'repos/glows777/vela-website/dispatches',
        '-f',
        'event_type=vela-released',
        '-f',
        `client_payload[tag]=${tag}`,
        '-f',
        `client_payload[sha]=${sha}`,
        '-f',
        'client_payload[component]=desktop',
      ],
      'gh api dispatch vela-website',
    )
    console.log(
      `Dispatched vela-website sync (event=vela-released, tag=${tag}, sha=${sha.slice(0, 12)}).`,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(
      `Warning: non-blocking vela-website dispatch failed for ${tag}: ${message}`,
    )
  }
}

if (import.meta.main) {
  const started = performance.now()
  const parsed = parseVerifyPublishedArgs(process.argv.slice(2))
  const repo = validateRepoSlug(process.env.GH_REPO?.trim() || 'glows777/Vela')
  const envPublicKey = process.env.VELA_DESKTOP_UPDATE_PUBLIC_KEY?.trim()
  const publicKey: string | Promise<string> =
    envPublicKey ||
    runCommandCapture(
      [
        'gh',
        'variable',
        'get',
        'VELA_DESKTOP_UPDATE_PUBLIC_KEY',
        '--repo',
        repo,
      ],
      'gh variable get VELA_DESKTOP_UPDATE_PUBLIC_KEY',
    ).then((value) => value.trim())

  const tagVersion = parsed.tag.slice('desktop-v'.length)
  const matchingCheckout = desktop.version === tagVersion
  const result = await verifyPublishedRelease({
    tag: parsed.tag,
    repo,
    publicKey,
    ...(parsed.localDir !== undefined ? { localDir: parsed.localDir } : {}),
    skipInstalledKey: parsed.skipInstalledKey,
    ...(matchingCheckout
      ? {
          expectedCoreVersion: core.version,
          expectedProtocolVersion: DAEMON_PROTOCOL_VERSION,
        }
      : {}),
  })

  const elapsedSec = ((performance.now() - started) / 1000).toFixed(2)
  const assetSummary = result.assets
    .map((a) => `${a.name} (${a.size}B${a.localVerified ? ', local=ok' : ''})`)
    .join(', ')
  console.log(
    `Verified published ${result.tag} on ${result.repo} in ${elapsedSec}s (channel=${result.channel}, core=${result.coreVersion}, protocol=${result.protocolVersion}, immutable=${String(result.immutable)}, installedKey=${result.installedKeyChecked ? 'matched' : 'skipped'}, assets=[${assetSummary}]).`,
  )

  if (parsed.dispatchWebsite) {
    await dispatchWebsiteSync(repo, result.tag)
  }
}
