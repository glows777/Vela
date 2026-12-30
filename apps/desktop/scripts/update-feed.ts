import { createPrivateKey, sign } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import core from '../../../packages/vela/package.json'
import { DAEMON_PROTOCOL_VERSION } from '../../../packages/vela/src/daemon/protocol.ts'
import desktop from '../package.json'
import {
  desktopAssets,
  desktopChannel,
  digestArtifact,
  readDesktopRelease,
  verifyDesktopArtifact,
} from '../src/main/updates/feed.ts'

const manifest = 'desktop-update.json'

export async function updateFeed(
  action: 'sign' | 'verify',
  directory: string,
  env: NodeJS.ProcessEnv,
) {
  const { version } = desktop
  if (env.TAG !== `desktop-v${version}`)
    throw new Error(`Expected tag desktop-v${version}`)
  const publicKey = env.VELA_DESKTOP_UPDATE_PUBLIC_KEY
  if (!publicKey) throw new Error('Missing VELA_DESKTOP_UPDATE_PUBLIC_KEY')
  const path = join(directory, manifest)
  if (action === 'sign') {
    const includeDmg = env.VELA_DESKTOP_INCLUDE_DMG !== '0'
    const layouts = desktopAssets(version, { includeDmg })
    if (!env.VELA_DESKTOP_UPDATE_PRIVATE_KEY)
      throw new Error('Missing VELA_DESKTOP_UPDATE_PRIVATE_KEY')
    const key = createPrivateKey({
      key: Buffer.from(env.VELA_DESKTOP_UPDATE_PRIVATE_KEY, 'base64'),
      format: 'der',
      type: 'pkcs8',
    })
    if (key.asymmetricKeyType !== 'ed25519')
      throw new Error('Expected an Ed25519 signing key')
    const assets = await Promise.all(
      layouts.map(async ({ name, ...asset }) => ({
        ...asset,
        ...(await digestArtifact(join(directory, name))),
      })),
    )
    const payload = JSON.stringify({
      schema: 1,
      version,
      coreVersion: core.version,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      channel: desktopChannel(version),
      assets,
    })
    const envelope = {
      payload,
      signature: sign(null, Buffer.from(payload), key).toString('base64'),
    }
    readDesktopRelease(envelope, publicKey)
    await writeFile(path, JSON.stringify(envelope), { flag: 'wx' })
    return
  }

  const release = readDesktopRelease(
    JSON.parse(await readFile(path, 'utf8')),
    publicKey,
  )
  if (
    release.version !== version ||
    release.coreVersion !== core.version ||
    release.protocolVersion !== DAEMON_PROTOCOL_VERSION
  )
    throw new Error(
      'Signed Desktop metadata does not match the tagged checkout',
    )
  const assetNamesByUrl = new Map(
    desktopAssets(version, { includeDmg: true }).map((asset) => [
      asset.url,
      asset.name,
    ]),
  )
  await Promise.all(
    release.assets.map((asset) => {
      const name = assetNamesByUrl.get(asset.url)
      if (!name) throw new Error(`Unknown Desktop asset URL: ${asset.url}`)
      return verifyDesktopArtifact(asset, join(directory, name))
    }),
  )
}

if (import.meta.main) {
  const [, , action, directory] = process.argv
  if ((action !== 'sign' && action !== 'verify') || !directory)
    throw new Error(
      'Usage: bun apps/desktop/scripts/update-feed.ts <sign|verify> <asset-directory>',
    )
  await updateFeed(action, directory, process.env)
}
