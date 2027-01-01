import { execFile } from 'node:child_process'
import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const MACHO_64_OR_UNIVERSAL_MAGICS = new Set([
  0xcffaedfe, // MH_MAGIC_64 (little-endian on disk -> BE uint32)
  0xfeedfacf, // MH_MAGIC_64 (big-endian)
  0xcafebabe, // FAT_MAGIC
  0xcafebabf, // FAT_MAGIC_64
])

const REQUIRED_CONTROL_CAPABILITIES = [
  'pointer',
  'windows',
  'clipboard',
  'lock_screen',
  'synthetic_sentinel',
]
const EXPECTED_SYNTHETIC_SENTINEL = '0x56454c415343524e'

export type PackagedScreenControlInfo = {
  path: string
  version: string
  platform: string
  arch: string
  capabilities: string[]
  sentinel: string
}

export type PackagedScreenHostInfo = {
  path: string
  version: string
  platform: string
  arch: string
  codecs: string[]
  control: PackagedScreenControlInfo
}

async function verifyMachOExecutable(
  binPath: string,
  label: string,
): Promise<void> {
  const st = await stat(binPath).catch((cause) => {
    throw new Error(`Missing bundled macOS ${label} binary at ${binPath}`, {
      cause,
    })
  })
  if (!st.isFile()) {
    throw new Error(`Bundled ${label} path is not a regular file: ${binPath}`)
  }
  if ((st.mode & 0o111) === 0) {
    throw new Error(
      `Bundled ${label} binary is missing executable permissions: ${binPath}`,
    )
  }

  const fh = await open(binPath, 'r')
  try {
    const header = Buffer.alloc(4)
    const { bytesRead } = await fh.read(header, 0, 4, 0)
    if (
      bytesRead < 4 ||
      !MACHO_64_OR_UNIVERSAL_MAGICS.has(header.readUInt32BE(0))
    ) {
      throw new Error(
        `Bundled ${label} is not a valid 64-bit Mach-O binary: ${binPath}`,
      )
    }
  } finally {
    await fh.close()
  }
}

async function readVersionJson(
  binPath: string,
  label: string,
): Promise<Record<string, unknown>> {
  const { stdout } = await execute(binPath, ['--version'], {
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  })
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch (cause) {
    throw new Error(`${label} --version did not return valid JSON: ${stdout}`, {
      cause,
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `${label} --version returned invalid JSON object: ${stdout}`,
    )
  }
  return parsed as Record<string, unknown>
}

/**
 * Verifies both bundled macOS remote screen native binaries under
 * `Contents/Resources/bin/{vela-screen-host,vela-screen-control}`:
 * - exist as regular files with executable permission bits
 * - begin with a valid 64-bit Mach-O / universal binary header
 * - run `--version` cleanly (exit 0) and output valid metadata JSON
 */
export async function verifyPackagedScreenHost(
  resourcesDir: string,
): Promise<PackagedScreenHostInfo> {
  const hostPath = join(resourcesDir, 'bin', 'vela-screen-host')
  await verifyMachOExecutable(hostPath, 'screen host')
  const hostRec = await readVersionJson(hostPath, 'vela-screen-host')
  if (
    typeof hostRec.version !== 'string' ||
    hostRec.version.length === 0 ||
    hostRec.platform !== 'darwin' ||
    typeof hostRec.arch !== 'string' ||
    hostRec.arch.length === 0 ||
    !Array.isArray(hostRec.codecs) ||
    hostRec.codecs.length === 0
  ) {
    throw new Error(
      `vela-screen-host --version returned invalid metadata: ${JSON.stringify(hostRec)}`,
    )
  }

  const controlPath = join(resourcesDir, 'bin', 'vela-screen-control')
  await verifyMachOExecutable(controlPath, 'screen control helper')
  const ctrlRec = await readVersionJson(controlPath, 'vela-screen-control')
  const caps = Array.isArray(ctrlRec.capabilities)
    ? ctrlRec.capabilities.filter((c): c is string => typeof c === 'string')
    : []
  const missingCaps = REQUIRED_CONTROL_CAPABILITIES.filter(
    (c) => !caps.includes(c),
  )
  if (
    typeof ctrlRec.version !== 'string' ||
    ctrlRec.version.length === 0 ||
    ctrlRec.platform !== 'darwin' ||
    typeof ctrlRec.arch !== 'string' ||
    ctrlRec.arch.length === 0 ||
    missingCaps.length > 0 ||
    ctrlRec.sentinel !== EXPECTED_SYNTHETIC_SENTINEL
  ) {
    throw new Error(
      `vela-screen-control --version returned invalid metadata: ${JSON.stringify(ctrlRec)}`,
    )
  }
  if (ctrlRec.version !== hostRec.version || ctrlRec.arch !== hostRec.arch) {
    throw new Error(
      `vela-screen-host (${hostRec.version}/${hostRec.arch}) and vela-screen-control (${ctrlRec.version}/${ctrlRec.arch}) metadata mismatch`,
    )
  }

  return {
    path: hostPath,
    version: hostRec.version,
    platform: hostRec.platform,
    arch: hostRec.arch,
    codecs: hostRec.codecs as string[],
    control: {
      path: controlPath,
      version: ctrlRec.version,
      platform: ctrlRec.platform,
      arch: ctrlRec.arch,
      capabilities: caps,
      sentinel: ctrlRec.sentinel,
    },
  }
}
