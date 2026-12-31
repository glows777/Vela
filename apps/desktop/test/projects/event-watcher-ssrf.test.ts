import { describe, expect, test } from 'bun:test'
import http from 'node:http'
import {
  createPinnedLookup,
  isPrivateOrReservedIp,
} from '../../src/main/projects/event-watcher.ts'
import { resolveSafeWatchTarget } from '../../src/main/projects/event-watcher-ssrf.ts'

const assertSafeWatchUrl = async (
  rawUrl: string,
  dnsLookup?: Parameters<typeof resolveSafeWatchTarget>[1],
) => (await resolveSafeWatchTarget(rawUrl, dnsLookup)).url

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

describe('SSRF protection (isPrivateOrReservedIp, assertSafeWatchUrl, createPinnedLookup)', () => {
  test('blocks loopback, link-local, RFC1918, CGNAT, ULA, SIIT, Teredo, NAT64, 6to4, TEST-NET, and invalid IPs', () => {
    const blocked = [
      '0.0.0.0',
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '10.255.0.5',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '192.168.1.100',
      '169.254.169.254',
      '100.64.0.1',
      '224.0.0.1',
      '::',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:192.168.1.1',
      '::ffff:0:127.0.0.1',
      '::127.0.0.1',
      '2002:7f00:0001::1',
      '2002:0a00:0001::1',
      '64:ff9b::10.0.0.1',
      '64:ff9b:1::127.0.0.1',
      '100::1',
      '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
      '2001:db8::1',
      '192.88.99.1',
      '198.51.100.5',
      '203.0.113.9',
      'not-an-ip',
    ]
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} blocked`).toBe(true)
    }

    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.15.255.255',
      '172.32.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
    ]
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} allowed`).toBe(false)
    }
  })

  test('rejects unsafe protocols, credentials, localhost, metadata hosts, and private DNS resolutions', async () => {
    await expect(
      assertSafeWatchUrl('file:///etc/passwd', publicDns),
    ).rejects.toThrow(/protocol/i)
    await expect(
      assertSafeWatchUrl('ftp://example.com/a', publicDns),
    ).rejects.toThrow(/protocol/i)
    await expect(
      assertSafeWatchUrl('http://localhost:8080/health', publicDns),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl('http://api.localhost/v1', publicDns),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl(
        'http://metadata.google.internal/computeMetadata/v1',
        publicDns,
      ),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl('http://127.0.0.1:9000/', publicDns),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl('http://169.254.169.254/latest', publicDns),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl('http://[::1]:3000/', publicDns),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl('http://10.0.0.2/admin', publicDns),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl('http://192.168.1.5/', publicDns),
    ).rejects.toThrow(/SSRF/i)
    await expect(
      assertSafeWatchUrl(
        'https://admin:supersecret@public.example/status',
        publicDns,
      ),
    ).rejects.toThrow(/credentials/i)

    // DNS resolves a public-looking domain to a private IP (DNS rebinding guard)
    await expect(
      assertSafeWatchUrl('https://rebind.example.com/hook', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]),
    ).rejects.toThrow(/SSRF/i)

    const ok = await assertSafeWatchUrl(
      'https://status.example.com/api',
      publicDns,
    )
    expect(ok.hostname).toBe('status.example.com')
  })

  test('createPinnedLookup returns only the pinned IP and drives real http.request without DNS', async () => {
    const pinnedLookup = createPinnedLookup({
      address: '93.184.216.34',
      family: 4,
    })!
    const singlePinned = await new Promise<{ address: string; family: number }>(
      (resolve) => {
        ;(
          pinnedLookup as unknown as (
            h: string,
            o: unknown,
            cb: (e: unknown, a: string, f: number) => void,
          ) => void
        )('evil.rebind.example', {}, (_e, address, family) =>
          resolve({ address, family }),
        )
      },
    )
    expect(singlePinned).toEqual({ address: '93.184.216.34', family: 4 })

    const allPinned = await new Promise<
      Array<{ address: string; family: number }>
    >((resolve) => {
      ;(
        pinnedLookup as unknown as (
          h: string,
          o: { all: true },
          cb: (
            e: unknown,
            list: Array<{ address: string; family: number }>,
          ) => void,
        ) => void
      )('evil.rebind.example', { all: true }, (_e, list) => resolve(list))
    })
    expect(allPinned).toEqual([{ address: '93.184.216.34', family: 4 }])

    // Verify real node:http transport connects to pinned IP and preserves Host header
    let observedHost: string | undefined
    const server = http.createServer((req, res) => {
      observedHost = req.headers.host
      res.writeHead(200, { etag: '"live-pinned"' })
      res.end('pinned-ok')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address() as { port: number }
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            hostname: 'nonexistent.rebind.invalid',
            port: addr.port,
            path: '/check',
            method: 'GET',
            headers: { Host: `nonexistent.rebind.invalid:${addr.port}` },
            agent: false,
            lookup: createPinnedLookup({ address: '127.0.0.1', family: 4 }),
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
          },
        )
        req.on('error', reject)
        req.end()
      })
      expect(body).toBe('pinned-ok')
      expect(observedHost).toBe(`nonexistent.rebind.invalid:${addr.port}`)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
