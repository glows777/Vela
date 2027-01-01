import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import core from '../../../packages/vela/package.json'
import { resolveDesktopInstallation } from '../../../packages/vela/src/shared/desktop-installation.ts'
import desktop from '../package.json'
import { verifyMacBundle } from '../src/main/updates/macos.ts'
import { verifyPackagedScreenHost } from './verify-screen-host.ts'

if (!process.argv[2]) throw Error('Pass the path to the packaged Vela.app.')
const root = await realpath(process.argv[2])
const app = resolveDesktopInstallation(join(root, 'Contents/MacOS/Vela'))
if (
  !app ||
  app.root !== root ||
  app.version !== desktop.version ||
  app.coreVersion !== core.version ||
  process.env.TAG !== `desktop-v${desktop.version}`
)
  throw Error('Expected the tagged Vela.app with the matching bundled Core.')

const signing = process.env.VELA_DESKTOP_MAC_SIGNING ?? 'developer-id'
const team = process.env.VELA_APPLE_TEAM_ID
if (signing === 'developer-id' && !team)
  throw Error('Set VELA_APPLE_TEAM_ID to verify Developer ID releases.')
await verifyMacBundle(
  app,
  signing,
  process.env.VELA_DESKTOP_UPDATE_PUBLIC_KEY ?? '',
  team,
)
await verifyPackagedScreenHost(join(root, 'Contents/Resources'))
