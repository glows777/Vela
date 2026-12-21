import { isValidPid } from './parsers/normalize.ts'

export const MAX_FD_ENTRIES = 4096
export const MAX_LSOF_BYTES = 1024 * 1024

type LsofFieldDescriptor = {
  pid: number
  fd: string
  access?: string
  device?: string
  inode?: string
  name?: string
}

/**
 * Walks machine-readable `lsof -F` output (`p`, `f`, and optional `a`/`D`/`i`/`n` tags),
 * failing closed (`false`) on truncation, oversized payloads (>1 MiB), invalid/disallowed
 * PIDs, or descriptor records before the first `p<pid>` header.
 */
export function scanLsofFieldOutput(
  stdout: string,
  options: {
    allowPid?: (pid: number) => boolean
    rejectOrphanTags?: ReadonlySet<string>
    onDescriptor: (record: LsofFieldDescriptor) => boolean
  },
): boolean {
  if (!stdout || stdout.length > MAX_LSOF_BYTES || !stdout.endsWith('\n')) {
    return false
  }
  let currentPid: number | null = null
  let current: LsofFieldDescriptor | null = null

  const flush = (): boolean => {
    if (!current) return true
    const ok = options.onDescriptor(current)
    current = null
    return ok
  }

  for (const line of stdout.slice(0, -1).split('\n')) {
    if (!line) continue
    const tag = line[0]!
    const value = line.slice(1)
    if (tag === 'p') {
      if (!flush() || !/^\d+$/.test(value)) return false
      const pid = Number(value)
      if (!isValidPid(pid) || (options.allowPid && !options.allowPid(pid))) {
        return false
      }
      currentPid = pid
    } else if (tag === 'f') {
      if (currentPid === null || !flush()) return false
      current = { pid: currentPid, fd: value }
    } else if (current) {
      if (tag === 'a') current.access = value
      else if (tag === 'D') current.device = value
      else if (tag === 'i') current.inode = value
      else if (tag === 'n') current.name = value
    } else if (options.rejectOrphanTags?.has(tag)) {
      return false
    }
  }
  return flush()
}
