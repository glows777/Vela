/**
 * Strict SSRF protection and pinned bounded HTTP fetching for `watch_url`:
 * - Restricts protocol strictly to `http:` / `https:` and rejects embedded credentials
 * - Blocks localhost, `.local`, `.internal`, cloud metadata hostnames, and all
 *   loopback / link-local / RFC1918 / CGNAT / ULA / multicast / documentation /
 *   Teredo / 6to4 / SIIT / NAT64 / IPv4-mapped IPv6 ranges
 * - Resolves DNS once per hop and pins the validated IP on the default `node:http(s)`
 *   transport (preserving `Host` + TLS SNI) to prevent TTL=0 DNS rebinding TOCTOU
 * - Re-validates every manual redirect hop (max 5), cancels response bodies on errors,
 *   and enforces 64 KiB bounded body reads and 10s timeouts
 */

import { createHash } from 'node:crypto'
import { lookup as dnsLookupDefault } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'

export const MAX_URL_BODY_BYTES = 64 * 1024
export const URL_FETCH_TIMEOUT_MS = 10_000
const MAX_REDIRECT_HOPS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const UNSAFE_HEADER_VALUE_RE = /[\r\n\0]/

export type DnsRecord = { address: string; family: number }
export type DnsLookupFn = (hostname: string) => Promise<DnsRecord[]>

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
])

export function assertSafeHeaderValue(value: string, label: string): string {
  if (UNSAFE_HEADER_VALUE_RE.test(value)) {
    throw new Error(`Invalid ${label}: CR/LF/NUL characters are not allowed.`)
  }
  return value
}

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
  if (a === 192 && b === 88 && c === 99) return true // 6to4 relay
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  return a === 203 && b === 0 && c === 113 // TEST-NET-3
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

/** Returns true if `ip` is loopback, link-local, RFC1918/ULA private, CGNAT, special-use, multicast, or invalid. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '')
  const v4 = parseIpv4Octets(cleaned)
  if (v4) return isPrivateIpv4(v4)
  const groups = expandIpv6Groups(cleaned)
  if (!groups) return true
  const zero4 =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
  const zero5 = zero4 && groups[4] === 0
  if (
    zero5 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    (groups[7] === 0 || groups[7] === 1)
  ) {
    return true // :: and ::1
  }
  // Deprecated IPv4-compatible (::/96) and SIIT (::ffff:0:0:0/96) ranges
  if (zero5 && groups[5] === 0) return true
  if (zero4 && groups[4] === 0xffff && groups[5] === 0) return true
  // IPv4-mapped (::ffff:0:0/96) and well-known NAT64 (64:ff9b::/96)
  const isV4Mapped = zero5 && groups[5] === 0xffff
  const isWellKnownNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  if (isV4Mapped || isWellKnownNat64) {
    return isPrivateIpv4([
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff,
    ])
  }
  // Local-use NAT64 (64:ff9b:1::/48), discard (100::/64), Teredo (2001::/32), documentation (2001:db8::/32)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
    return true
  }
  if (
    groups[0] === 0x0100 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0
  ) {
    return true
  }
  if (groups[0] === 0x2001 && (groups[1] === 0 || groups[1] === 0x0db8)) {
    return true
  }
  // 6to4 (2002::/16) embeds IPv4 in groups[1] and groups[2]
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

/** Validates watch URL syntax, protocol, credential absence, and literal host/IP without DNS. */
export function parseSafeWatchUrlSyntax(rawUrl: string): {
  url: URL
  host: string
  ipFamily: 0 | 4 | 6
} {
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
  if (parsed.username || parsed.password) {
    throw new Error('Watch URL must not include embedded credentials.')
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
  const ipFamily = isIP(host) as 0 | 4 | 6
  if (ipFamily !== 0 && isPrivateOrReservedIp(host)) {
    throw new Error(
      `Blocked private or reserved IP address "${host}" (SSRF guard).`,
    )
  }
  return { url: parsed, host, ipFamily }
}

/** Validates watch URL and resolves DNS once, returning the URL and pinned public IP record. */
async function resolveSafeWatchTarget(
  rawUrl: string,
  dnsLookup?: DnsLookupFn,
): Promise<{ url: URL; pinned: DnsRecord }> {
  const { url, host, ipFamily } = parseSafeWatchUrlSyntax(rawUrl)
  if (ipFamily !== 0) {
    return { url, pinned: { address: host, family: ipFamily } }
  }
  const lookup =
    dnsLookup ??
    ((hostname: string) =>
      dnsLookupDefault(hostname, { all: true, verbatim: true }))
  let records: DnsRecord[]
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
    if (isIP(record.address) === 0 || isPrivateOrReservedIp(record.address)) {
      throw new Error(
        `Blocked watch URL "${url.hostname}": resolved to private/reserved IP ${record.address} (SSRF guard).`,
      )
    }
  }
  const first = records[0]!
  const family = isIP(first.address) as 4 | 6
  return { url, pinned: { address: first.address, family } }
}

/**
 * Validates that a watched URL is `http:` or `https:`, has no embedded credentials or
 * private/loopback/link-local literal host or IP, and resolves strictly to public IPs.
 */
export async function assertSafeWatchUrl(
  rawUrl: string,
  dnsLookup?: DnsLookupFn,
): Promise<URL> {
  return (await resolveSafeWatchTarget(rawUrl, dnsLookup)).url
}

async function readBoundedWebBody(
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

/** Builds a Node `net.Socket` custom lookup function pinned strictly to one validated IP. */
export function createPinnedLookup(
  pinned: DnsRecord,
): http.AgentOptions['lookup'] {
  const family = pinned.family === 6 ? 6 : 4
  return ((
    _hostname: string,
    optionsOrCb: unknown,
    maybeCb?: (...args: unknown[]) => void,
  ) => {
    const cb =
      typeof optionsOrCb === 'function'
        ? (optionsOrCb as (...args: unknown[]) => void)
        : maybeCb!
    const all =
      typeof optionsOrCb === 'object' &&
      optionsOrCb !== null &&
      (optionsOrCb as { all?: boolean }).all === true
    if (all) {
      queueMicrotask(() => cb(null, [{ address: pinned.address, family }]))
    } else {
      queueMicrotask(() => cb(null, pinned.address, family))
    }
  }) as unknown as http.AgentOptions['lookup']
}

async function performPinnedNodeRequest(
  url: URL,
  pinned: DnsRecord,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{
  status: number
  etag?: string
  location?: string
  body: Buffer
}> {
  const isHttps = url.protocol === 'https:'
  const requestFn = isHttps ? https.request : http.request
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const lookup = createPinnedLookup(pinned)

  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      rejectPromise(err instanceof Error ? err : new Error(String(err)))
    }
    if (signal.aborted) {
      fail(signal.reason)
      return
    }
    const req = requestFn(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { Host: url.host, ...headers },
        agent: false,
        lookup,
        ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0
        const rawEtag = res.headers.etag
        const etag = Array.isArray(rawEtag) ? rawEtag[0] : rawEtag
        const rawLoc = res.headers.location
        const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc
        if (status === 304 || REDIRECT_STATUSES.has(status)) {
          settled = true
          res.resume()
          res.destroy()
          resolvePromise({ status, etag, location, body: Buffer.alloc(0) })
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        const finish = () => {
          if (settled) return
          settled = true
          resolvePromise({
            status,
            etag,
            location,
            body: Buffer.concat(chunks),
          })
        }
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          const remaining = MAX_URL_BODY_BYTES - total
          if (chunk.byteLength <= remaining) {
            chunks.push(chunk)
            total += chunk.byteLength
          } else {
            chunks.push(chunk.subarray(0, remaining))
            total += remaining
            finish()
            res.destroy()
          }
        })
        res.on('end', finish)
        res.on('close', () => {
          if (settled) return
          if (res.complete) {
            finish()
          } else {
            fail(
              signal.aborted
                ? signal.reason
                : new Error(
                    'Watch URL connection closed before response ended.',
                  ),
            )
          }
        })
        res.on('error', fail)
      },
    )
    req.on('error', fail)
    req.end()
  })
}

export async function fetchSafeWatchUrl(params: {
  rawUrl: string
  etag?: string
  fetchFn?: typeof fetch
  dnsLookup?: DnsLookupFn
  timeoutMs: number
  abortSignal: AbortSignal
}): Promise<{ status: number; etag?: string; hash?: string }> {
  const safeEtag = params.etag
    ? assertSafeHeaderValue(params.etag, 'etag')
    : undefined
  let target = await resolveSafeWatchTarget(params.rawUrl, params.dnsLookup)

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const signal = AbortSignal.any([
      params.abortSignal,
      AbortSignal.timeout(params.timeoutMs),
    ])
    const headers: Record<string, string> = {}
    if (safeEtag && hop === 0) headers['If-None-Match'] = safeEtag

    let status: number
    let nextEtag: string | undefined
    let location: string | undefined
    let body: Buffer

    if (params.fetchFn) {
      const res = await params.fetchFn(target.url.toString(), {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal,
      })
      status = res.status
      nextEtag = res.headers.get('etag') ?? undefined
      location = res.headers.get('location') ?? undefined
      if (status === 304 || REDIRECT_STATUSES.has(status)) {
        await res.body?.cancel().catch(() => {})
        body = Buffer.alloc(0)
      } else {
        body = await readBoundedWebBody(res, MAX_URL_BODY_BYTES)
      }
    } else {
      ;({
        status,
        etag: nextEtag,
        location,
        body,
      } = await performPinnedNodeRequest(
        target.url,
        target.pinned,
        headers,
        signal,
      ))
    }

    if (nextEtag) assertSafeHeaderValue(nextEtag, 'response etag')
    if (status === 304) {
      return { status: 304, etag: nextEtag ?? safeEtag }
    }
    if (REDIRECT_STATUSES.has(status)) {
      if (!location) {
        throw new Error(
          `Watch URL redirected (${status}) without Location header.`,
        )
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(
          `Watch URL exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
        )
      }
      target = await resolveSafeWatchTarget(
        new URL(location, target.url).toString(),
        params.dnsLookup,
      )
      continue
    }
    const hash = createHash('sha256').update(body).digest('hex')
    return { status, etag: nextEtag, hash }
  }
  throw new Error(
    `Watch URL exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
  )
}
