import { open, realpath, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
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
export async function verifyPiFile(
  parent: string,
  child: string,
  cwd: string,
  options?: { allowUnflushed?: boolean; expectedDir?: string },
) {
  try {
    if (parent === child) {
      throw Error('Session file path matches parent session file')
    }
    const [a, original] = await Promise.all([stat(parent), header(parent)])
    let b: Awaited<ReturnType<typeof stat>>
    try {
      b = await stat(child)
    } catch (error) {
      if (
        options?.allowUnflushed &&
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ENOENT' &&
        options.expectedDir
      ) {
        const [expectedRoot, childDir] = await Promise.all([
          realpath(options.expectedDir),
          realpath(dirname(child)),
        ])
        if (childDir !== expectedRoot) {
          throw Error(
            'Unflushed child session directory differs from expected root',
          )
        }
        return
      }
      throw error
    }
    const created = await header(child)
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
