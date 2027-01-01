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

export type PackagedScreenHostInfo = {
  path: string
  version: string
  platform: string
  arch: string
  codecs: string[]
}

/**
 * Verifies the bundled macOS `Contents/Resources/bin/vela-screen-host` binary:
 * - exists as a regular file with executable permission bits
 * - begins with a valid 64-bit Mach-O / universal binary header
 * - runs `--version` cleanly (exit 0) and outputs valid metadata JSON
 */
export async function verifyPackagedScreenHost(
  resourcesDir: string,
): Promise<PackagedScreenHostInfo> {
  const binPath = join(resourcesDir, 'bin', 'vela-screen-host')
  const st = await stat(binPath).catch((cause) => {
    throw new Error(`Missing bundled macOS screen host binary at ${binPath}`, {
      cause,
    })
  })
  if (!st.isFile()) {
    throw new Error(
      `Bundled screen host path is not a regular file: ${binPath}`,
    )
  }
  if ((st.mode & 0o111) === 0) {
    throw new Error(
      `Bundled screen host binary is missing executable permissions: ${binPath}`,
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
        `Bundled screen host is not a valid 64-bit Mach-O binary: ${binPath}`,
      )
    }
  } finally {
    await fh.close()
  }

  const { stdout } = await execute(binPath, ['--version'], {
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  })
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch (cause) {
    throw new Error(
      `vela-screen-host --version did not return valid JSON: ${stdout}`,
      { cause },
    )
  }
  const rec =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  if (
    !rec ||
    typeof rec.version !== 'string' ||
    rec.version.length === 0 ||
    rec.platform !== 'darwin' ||
    typeof rec.arch !== 'string' ||
    rec.arch.length === 0 ||
    !Array.isArray(rec.codecs) ||
    rec.codecs.length === 0
  ) {
    throw new Error(
      `vela-screen-host --version returned invalid metadata: ${stdout.trim()}`,
    )
  }

  return {
    path: binPath,
    version: rec.version,
    platform: rec.platform,
    arch: rec.arch,
    codecs: rec.codecs as string[],
  }
}
