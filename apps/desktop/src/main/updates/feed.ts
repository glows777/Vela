import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'

declare const __VELA_DESKTOP_UPDATE_PUBLIC_KEY__: string

/**
 * Signed Desktop update feed protocol version pinned for backward compatibility
 * with already-installed Desktop releases after retiring legacy daemon IPC.
 */
export const DESKTOP_UPDATE_PROTOCOL_VERSION = 14

const releases = 'https://github.com/glows777/Vela/releases'
const index = 'https://api.github.com/repos/glows777/Vela/releases'
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/

export type FeedFetcher = (url: string, init?: RequestInit) => Promise<Response>

export type FeedRequest = {
  currentVersion: string
  highestVersion?: string
  platform: string
  arch: string
  signal?: AbortSignal
  onEnvelope?: (envelope: unknown) => void
}

export type DesktopRelease = {
  version: string
  coreVersion: string
  protocolVersion: number
  channel: 'stable' | 'prerelease'
}

const requiredLayouts = [
  { platform: 'darwin', arch: 'arm64', format: 'tar.gz' },
  { platform: 'linux', arch: 'x64', format: 'tar.gz' },
] as const

const optionalLayouts = [
  { platform: 'darwin', arch: 'arm64', format: 'dmg' },
] as const

const layouts = [...requiredLayouts, ...optionalLayouts] as const

type Asset = (typeof layouts)[number] & {
  url: string
  size: number
  sha256: string
}

export type DesktopTarget = DesktopRelease &
  Omit<Asset, 'format'> & {
    notesUrl: string
  }

function validVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = versionPattern.exec(value)
  return (
    !!match &&
    match
      .slice(1)
      .every((n) => n === undefined || Number.isSafeInteger(Number(n)))
  )
}

export function desktopChannel(version: string) {
  if (!validVersion(version)) throw new Error('Invalid Desktop version')
  return version.includes('-rc.') ? 'prerelease' : 'stable'
}

// Only compare versions on the same channel, including numeric RC counters.
function newer(a: string, b: string) {
  const right = b.split(/\.|-rc\./).map(Number)
  for (const [i, part] of a.split(/\.|-rc\./).entries()) {
    if (Number(part) !== right[i]) return Number(part) > right[i]!
  }
  return false
}

function download(version: string, name: string) {
  return `${releases}/download/desktop-v${version}/${name}`
}

export function desktopAssets(
  version: string,
  options?: { includeDmg?: boolean },
) {
  desktopChannel(version)
  const includeDmg = options?.includeDmg ?? true
  const selected = includeDmg ? layouts : requiredLayouts
  return selected.map((layout) => {
    const os = layout.platform === 'darwin' ? 'macos' : layout.platform
    const name = `Vela-${version}-${os}-${layout.arch}.${layout.format}`
    return { ...layout, name, url: download(version, name) }
  })
}

export async function digestArtifact(path: string) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(path)) {
    size += chunk.length
    hash.update(chunk)
  }
  return { size, sha256: hash.digest('hex') }
}

export async function verifyDesktopArtifact(
  target: Pick<Asset, 'size' | 'sha256'>,
  path: string,
) {
  const { size, sha256 } = await digestArtifact(path)
  if (size !== target.size || sha256 !== target.sha256)
    throw new Error(
      'Desktop download size or SHA-256 mismatch. Download it again.',
    )
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function readDesktopRelease(
  envelope: unknown,
  publicKey: string,
): DesktopRelease & { assets: Asset[] } {
  if (!publicKey)
    throw new Error(
      'This build has no Desktop update key. Install an official Desktop release.',
    )
  const key = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  })
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !record(envelope) ||
    typeof envelope.payload !== 'string' ||
    typeof envelope.signature !== 'string' ||
    !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature) ||
    !verify(
      null,
      Buffer.from(envelope.payload),
      key,
      Buffer.from(envelope.signature, 'base64'),
    )
  )
    throw new Error(
      'Invalid Desktop update signature. Check the release source.',
    )
  const data: unknown = JSON.parse(envelope.payload)
  if (
    !record(data) ||
    data.schema !== 1 ||
    !validVersion(data.version) ||
    !validVersion(data.coreVersion) ||
    typeof data.protocolVersion !== 'number' ||
    !Number.isSafeInteger(data.protocolVersion) ||
    data.protocolVersion < 1 ||
    data.channel !== desktopChannel(data.version) ||
    !Array.isArray(data.assets) ||
    data.assets.length < requiredLayouts.length ||
    data.assets.length > layouts.length
  )
    throw new Error('Invalid Desktop update metadata or incomplete release')
  const { version, coreVersion, protocolVersion } = data
  const entries: unknown[] = data.assets
  const expectedAll = desktopAssets(version, { includeDmg: true })
  const expectedByUrl = new Map(expectedAll.map((a) => [a.url, a]))
  const matchedByUrl = new Map<string, Asset>()
  for (const entry of entries) {
    if (!record(entry) || typeof entry.url !== 'string')
      throw new Error('Invalid or missing Desktop asset')
    const expected = expectedByUrl.get(entry.url)
    if (!expected)
      throw new Error(`Invalid or unknown Desktop asset: ${entry.url}`)
    if (matchedByUrl.has(entry.url))
      throw new Error(`Duplicate Desktop asset: ${expected.name}`)
    if (
      entry.platform !== expected.platform ||
      entry.arch !== expected.arch ||
      entry.format !== expected.format ||
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 1 ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    )
      throw new Error(`Invalid or missing Desktop asset: ${expected.name}`)
    const { name: _name, ...layout } = expected
    matchedByUrl.set(entry.url, {
      ...layout,
      size: entry.size,
      sha256: entry.sha256,
    })
  }
  const assets: Asset[] = []
  for (const expected of expectedAll) {
    const matched = matchedByUrl.get(expected.url)
    if (matched) {
      assets.push(matched)
    } else if (expected.format === 'tar.gz') {
      throw new Error(`Invalid or missing Desktop asset: ${expected.name}`)
    }
  }
  return {
    version,
    coreVersion,
    protocolVersion,
    channel: desktopChannel(version),
    assets,
  }
}

function requestChannel(request: FeedRequest) {
  if (
    !layouts.some(
      (a) => a.platform === request.platform && a.arch === request.arch,
    )
  )
    throw new Error(
      `Unsupported Desktop platform: ${request.platform}-${request.arch}`,
    )
  const channel = desktopChannel(request.currentVersion)
  if (
    request.highestVersion !== undefined &&
    desktopChannel(request.highestVersion) !== channel
  )
    throw new Error('Cached Desktop version is for a different channel')
  return channel
}

export function createDesktopFeed(publicKey: string, fetcher: FeedFetcher) {
  function verifyDesktopFeed(
    envelope: unknown,
    request: FeedRequest,
  ): DesktopTarget {
    const { assets, ...release } = readDesktopRelease(envelope, publicKey)
    if (
      release.channel !== requestChannel(request) ||
      !newer(release.version, request.currentVersion) ||
      (request.highestVersion && newer(request.highestVersion, release.version))
    )
      throw new Error('Stale Desktop update or wrong release channel')
    const { platform, arch, url, size, sha256 } = assets.find(
      (a) =>
        a.platform === request.platform &&
        a.arch === request.arch &&
        a.format === 'tar.gz',
    )!
    return {
      ...release,
      platform,
      arch,
      url,
      size,
      sha256,
      notesUrl: `${releases}/tag/desktop-v${release.version}`,
    }
  }

  async function checkDesktopFeed(
    request: FeedRequest,
  ): Promise<DesktopTarget | null> {
    const channel = requestChannel(request)
    if (!publicKey)
      throw new Error(
        'This build has no Desktop update key. Install an official Desktop release.',
      )
    const timeout = AbortSignal.timeout(30_000)
    const signal = request.signal
      ? AbortSignal.any([timeout, request.signal])
      : timeout
    async function get(url: string) {
      const response = await fetcher(url, { signal, cache: 'no-store' })
      if (!response.ok)
        throw new Error(
          `Desktop update check failed (HTTP ${response.status}). Retry later.`,
        )
      return response
    }

    // Discovery only. Neither API order nor the repository's latest release is authoritative.
    let version = request.currentVersion
    for (let page = 1; ; page++) {
      const response = await get(`${index}?per_page=100&page=${page}`)
      const rows: unknown = await response.json()
      if (!Array.isArray(rows)) throw new Error('Invalid Desktop release index')
      for (const row of rows) {
        if (
          !record(row) ||
          row.draft !== false ||
          typeof row.tag_name !== 'string' ||
          !row.tag_name.startsWith('desktop-v')
        )
          continue
        const candidate = row.tag_name.slice('desktop-v'.length)
        if (
          !validVersion(candidate) ||
          desktopChannel(candidate) !== channel ||
          !newer(candidate, version)
        )
          continue
        if (row.prerelease !== (channel === 'prerelease'))
          throw new Error('Desktop release channel disagrees with its tag')
        version = candidate
      }
      if (!response.headers.get('link')?.includes('rel="next"')) break
    }
    if (request.highestVersion && newer(request.highestVersion, version))
      throw new Error('Stale Desktop release index. Retry later.')
    if (version === request.currentVersion) return null
    const response = await get(download(version, 'desktop-update.json'))
    const envelope: unknown = await response.json()
    const target = verifyDesktopFeed(envelope, request)
    if (target.version !== version)
      throw new Error('Desktop update does not match the selected tag')
    request.onEnvelope?.(envelope)
    return target
  }
  return { checkDesktopFeed, verifyDesktopFeed }
}

export const pinnedKey =
  typeof __VELA_DESKTOP_UPDATE_PUBLIC_KEY__ === 'string'
    ? __VELA_DESKTOP_UPDATE_PUBLIC_KEY__
    : ''

export const { checkDesktopFeed, verifyDesktopFeed } = createDesktopFeed(
  pinnedKey,
  fetch,
)
