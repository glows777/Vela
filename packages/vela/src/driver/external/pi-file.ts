import { open, realpath, stat } from 'node:fs/promises'
import { z } from 'zod'

async function header(path: string) {
  const file = await open(path, 'r')
  try {
    // Pi's JSONL header contains the session id, cwd and optional parent file.
    const buffer = Buffer.alloc(64 * 1024)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    const data = buffer.subarray(0, bytesRead)
    const newline = data.indexOf(10)
    if (newline < 0 && bytesRead === buffer.length)
      throw Error('Pi session header exceeds 64 KiB')
    return z
      .object({
        type: z.literal('session'),
        id: z.string().min(1),
        cwd: z.string(),
      })
      .parse(
        JSON.parse(
          data.subarray(0, newline < 0 ? bytesRead : newline).toString(),
        ),
      )
  } finally {
    await file.close()
  }
}
export async function verifyPiFile(parent: string, child: string, cwd: string) {
  try {
    const [a, b, original, created] = await Promise.all([
      stat(parent),
      stat(child),
      header(parent),
      header(child),
    ])
    if (
      (a.dev === b.dev && a.ino === b.ino) ||
      original.id === created.id ||
      (await realpath(created.cwd)) !== (await realpath(cwd))
    )
      throw Error(
        'Session identity or working directory differs from the requested fork',
      )
  } catch (cause) {
    throw Error(
      `Pi did not produce a distinct reopenable child in the requested directory (${child}): ${cause}`,
      { cause },
    )
  }
}
