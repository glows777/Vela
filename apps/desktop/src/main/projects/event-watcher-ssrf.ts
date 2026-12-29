/**
 * Strict SSRF protection and bounded HTTP fetching for `watch_url`:
 * - Restricts protocol strictly to `http:` / `https:`
 * - Blocks localhost, `.local`, `.internal`, cloud metadata hostnames, and all
 *   loopback / link-local / RFC1918 / CGNAT / ULA / multicast / IPv4-mapped IPv6 ranges
 * - Resolves DNS before fetching and re-validates every manual redirect hop (max 5)
 * - Enforces 64 KiB bounded body reads and 10s timeouts
 */

import { createHash } from 'node:crypto'
import { lookup as dnsLookupDefault } from 'node:dns/promises'
import { isIP } from 'node:net'

export const MAX_URL_BODY_BYTES = 64 * 1024
export const URL_FETCH_TIMEOUT_MS = 10_000
const MAX_REDIRECT_HOPS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
])

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  return a === 198 && (b === 18 || b === 19)
}

function expandIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase()
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx)
  const lastColon = addr.lastIndexOf(':')
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (
    (halves.length === 1 && missing !== 0) ||
    (halves.length === 2 && missing < 1)
  ) {
    return null
  }
  const parts = [
    ...left,
    ...Array<string>(Math.max(0, missing)).fill('0'),
    ...right,
  ]
  if (parts.length !== 8) return null
  const groups: number[] = []
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    groups.push(Number.parseInt(part, 16))
  }
  return groups
}

/** Returns true if `ip` is loopback, link-local, RFC1918/ULA private, CGNAT, multicast, or invalid. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '')
  const v4 = parseIpv4Octets(cleaned)
  if (v4) return isPrivateIpv4(v4)
  const groups = expandIpv6Groups(cleaned)
  if (!groups) return true
  const zero5 =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0
  if (
    zero5 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    (groups[7] === 0 || groups[7] === 1)
  ) {
    return true
  }
  const isV4Mapped = zero5 && groups[5] === 0xffff
  const isV4Compatible = zero5 && groups[5] === 0
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  if (isV4Mapped || isV4Compatible || isNat64) {
    return isPrivateIpv4([
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff,
    ])
  }
  // 6to4 (2002::/16) embeds an IPv4 address in groups[1] and groups[2].
  if (groups[0] === 0x2002) {
    return isPrivateIpv4([
      (groups[1]! >> 8) & 0xff,
      groups[1]! & 0xff,
      (groups[2]! >> 8) & 0xff,
      groups[2]! & 0xff,
    ])
  }
  const first = groups[0]!
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00
  )
}

/**
 * Validates that a watched URL is `http:` or `https:`, has no private/loopback/link-local
 * literal host or IP, and resolves via DNS strictly to public unicast IP addresses.
 */
export async function assertSafeWatchUrl(
  rawUrl: string,
  dnsLookup?: DnsLookupFn,
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid watch URL "${rawUrl}".`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported watch URL protocol "${parsed.protocol}": only http: and https: are allowed.`,
    )
  }
  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '')
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Blocked watch URL host "${parsed.hostname}" (SSRF guard).`)
  }
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(
        `Blocked private or reserved IP address "${host}" (SSRF guard).`,
      )
    }
    return parsed
  }
  const lookup =
    dnsLookup ??
    ((hostname: string) =>
      dnsLookupDefault(hostname, { all: true, verbatim: true }))
  let records: Array<{ address: string; family: number }>
  try {
    records = await lookup(host)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to resolve host "${host}": ${detail}`)
  }
  if (!records.length) {
    throw new Error(`DNS lookup for "${host}" returned no addresses.`)
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error(
        `Blocked watch URL "${parsed.hostname}": resolved to private/reserved IP ${record.address} (SSRF guard).`,
      )
    }
  }
  return parsed
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done || !value) break
      const remaining = maxBytes - total
      if (value.byteLength <= remaining) {
        chunks.push(value)
        total += value.byteLength
      } else {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        await reader.cancel().catch(() => {})
        break
      }
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
  )
}

export async function fetchSafeWatchUrl(params: {
  rawUrl: string
  etag?: string
  fetchFn: typeof fetch
  dnsLookup?: DnsLookupFn
  timeoutMs: number
  abortSignal: AbortSignal
}): Promise<{ status: number; etag?: string; hash?: string }> {
  let current = await assertSafeWatchUrl(params.rawUrl, params.dnsLookup)
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const signal = AbortSignal.any([
      params.abortSignal,
      AbortSignal.timeout(params.timeoutMs),
    ])
    const headers: Record<string, string> = {}
    if (params.etag && hop === 0) headers['If-None-Match'] = params.etag
    const res = await params.fetchFn(current.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal,
    })
    const nextEtag = res.headers.get('etag') ?? undefined
    if (res.status === 304) {
      await res.body?.cancel().catch(() => {})
      return { status: 304, etag: nextEtag ?? params.etag }
    }
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location')
      if (!location) {
        throw new Error(
          `Watch URL redirected (${res.status}) without Location header.`,
        )
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(
          `Watch URL exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
        )
      }
      await res.body?.cancel().catch(() => {})
      current = await assertSafeWatchUrl(
        new URL(location, current).toString(),
        params.dnsLookup,
      )
      continue
    }
    const body = await readBoundedBody(res, MAX_URL_BODY_BYTES)
    const hash = createHash('sha256').update(body).digest('hex')
    return { status: res.status, etag: nextEtag, hash }
  }
  throw new Error(
    `Watch URL exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
  )
}
