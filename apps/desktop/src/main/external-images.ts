import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { externalImageUrl } from '../shared/images.ts'
import { rasterDataUrl } from './image-data.ts'
import { MAX_ATTACHMENT_BYTES } from './runtime-attachments.ts'

function publicAddress(address: string) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number)
    return (
      a !== undefined &&
      b !== undefined &&
      c !== undefined &&
      a > 0 &&
      a < 224 &&
      a !== 10 &&
      a !== 127 &&
      !(a === 100 && b >= 64 && b < 128) &&
      !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b < 32) &&
      !(a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168)) &&
      !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
      !(a === 203 && b === 0 && c === 113)
    )
  }
  // Use global unicast addresses. Exclude translation/tunneling and documentation space.
  return (
    isIP(address) === 6 &&
    /^[23][0-9a-f]{3}:/i.test(address) &&
    !/^(?:2001:(?:[0-9a-f]{0,2}:|db8:)|2002:|3fff:)/i.test(address)
  )
}

async function resolvePublicAddress(host: string): Promise<string> {
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true })
  const resolved = addresses.find(({ address }) =>
    publicAddress(address),
  )?.address
  if (!resolved) throw Error('This image has no public network address.')
  return resolved
}

export async function loadExternalImage(
  source: string,
  resolveAddress: (host: string) => Promise<string> = resolvePublicAddress,
): Promise<string> {
  if (typeof source !== 'string' || source.length > 8192)
    throw Error('Choose a valid external image URL.')
  const url = externalImageUrl(source)
  if (!url)
    throw Error('Choose an HTTP or HTTPS image URL without credentials.')
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const signal = AbortSignal.timeout(10_000)
  const address = await resolveAddress(hostname)
  signal.throwIfAborted()
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const pending = request(
      {
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        // Pin the checked address while preserving the URL's Host and TLS identity.
        ...(isIP(hostname) ? {} : { servername: hostname }),
        agent: false,
        signal,
        headers: { Host: url.host, Accept: 'image/*' },
      },
      (response) => {
        response.on('error', reject)
        if (response.statusCode !== 200) {
          reject(Error(`Image host returned HTTP ${response.statusCode}.`))
          response.destroy()
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_ATTACHMENT_BYTES) {
            response.destroy(Error('Image is larger than 20 MiB.'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => resolve(Buffer.concat(chunks, size)))
      },
    )
    pending.on('error', reject)
    pending.end()
  })
  const data = rasterDataUrl(bytes)
  if (!data) throw Error('The host did not return a supported raster image.')
  return data
}
