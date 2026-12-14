import { execFile } from 'node:child_process'
import { open, readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { pinnedKey } from './feed.ts'

declare const __VELA_DESKTOP_MAC_SIGNING__: string

const execute = promisify(execFile)

type MacBundle = {
  root: string
  executable: string
  version: string
  cli: string
}

// Only the installed worker chooses the policy. A missing build definition
// retains the Developer ID requirement, even for an ad-hoc installation.
export async function verifyMacUpdate(
  current: MacBundle,
  candidate: MacBundle,
) {
  const signing =
    typeof __VELA_DESKTOP_MAC_SIGNING__ === 'undefined'
      ? 'developer-id'
      : __VELA_DESKTOP_MAC_SIGNING__
  async function verify(app: MacBundle, team?: string) {
    try {
      return await verifyMacBundle(app, signing, pinnedKey, team)
    } catch (cause) {
      throw Error(
        app === current
          ? 'Could not verify the installed Vela app on macOS. Reinstall it from a trusted source.'
          : 'Could not verify the downloaded Vela app on macOS. Keep your current version and check for updates again.',
        { cause },
      )
    }
  }
  const team = await verify(current)
  await verify(candidate, team)
}

export async function verifyMacBundle(
  { root, version, cli, executable }: MacBundle,
  signing: string,
  pin: string,
  expectedTeam?: string,
) {
  // codesign ignores --architecture for non-Mach-O executables. Require
  // a 64-bit Mach-O or universal binary before selecting its arm64 slice.
  const file = await open(executable, 'r')
  try {
    const header = Buffer.alloc(4)
    await file.read(header)
    if (![0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(header.readUInt32BE()))
      throw Error('The macOS release does not contain a Mach-O executable.')
  } finally {
    await file.close()
  }
  const { stderr } = await execute('/usr/bin/codesign', [
    '--display',
    '--architecture',
    'arm64',
    '--verbose=4',
    root,
  ])
  const requirement = [
    'identifier "dev.vela.desktop"',
    'info[CFBundlePackageType] = "APPL"',
    'info[CFBundleIdentifier] = "dev.vela.desktop"',
    'info[CFBundleExecutable] = "Vela"',
    `info[CFBundleShortVersionString] = "${version}"`,
    `info[VelaUpdateSigning] = "${signing}"`,
    `info[VelaUpdatePublicKey] = "${pin}"`,
  ]
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1]
  if (signing === 'personal') {
    if (team || !/^Signature=adhoc$/m.test(stderr))
      throw Error('Expected an ad-hoc personal Vela release.')
  } else if (signing === 'developer-id') {
    if (!team || (expectedTeam !== undefined && team !== expectedTeam))
      throw Error('Expected a Vela release from the same Developer ID team.')
    requirement.push(
      'anchor apple generic',
      `certificate leaf[subject.OU] = "${team}"`,
      'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
      'notarized',
    )
  } else throw Error('Unsupported macOS signing policy. Reinstall Vela.')

  // A leading "=" tells codesign to interpret literal requirements, not a path.
  await execute('/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    '-R',
    `=${requirement.join(' and ')}`,
    root,
  ])
  if (signing === 'developer-id')
    await execute('/usr/sbin/spctl', ['--assess', '--type', 'execute', root])

  const worker = join(dirname(cli), 'desktop-update.mjs')
  if (
    !pin ||
    (await realpath(worker)) !== worker ||
    !(await readFile(worker)).includes(pin)
  )
    throw Error(
      'Missing or mismatched Desktop update key in the bundled updater.',
    )
  return team
}
