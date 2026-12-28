/**
 * Shared Python/POSIX-sh remote execution, shell quoting, and path validation
 * primitives for SSH `herdr-core` probes. Strictly Electron-free.
 */

const PYTHON_MISSING_RE =
  /\bpython3\b.*(?:not found|no such file or directory)|\benoent\b/i

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in remote transcript paths
const REMOTE_PATH_CTRL_RE = /[\x00-\x1f\x7f]/

/** Returns true when a remote `python3` invocation failed because `python3` is absent. */
export function isPythonUnavailable(
  code: number | null,
  stderr: string,
): boolean {
  return code === 127 || PYTHON_MISSING_RE.test(stderr)
}

/** Returns true when a thrown exec error indicates `python3` is missing on the host. */
export function isPythonUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return PYTHON_MISSING_RE.test(msg)
}

/** Strict POSIX single-quote shell escaping; rejects NUL bytes loudly. */
export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new TypeError('Shell argument cannot contain NUL byte')
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Validates and normalizes a remote transcript path for both `python3` and
 * POSIX `sh` scripts:
 * - Home-relative `${rootRel}/...` passes as-is.
 * - Tilde `~/${rootRel}/...` normalizes to home-relative `${rootRel}/...`.
 * - Absolute `/.../${rootRel}/...` passes as-is (verified against remote `$HOME` on host).
 */
export function normalizeRemoteTranscriptPath(
  rawPath: string,
  rootRel: string,
): string | null {
  if (
    !rawPath ||
    REMOTE_PATH_CTRL_RE.test(rawPath) ||
    rawPath.includes('\\') ||
    rawPath.includes('//')
  ) {
    return null
  }
  const parts = rawPath.split('/')
  if (parts.includes('..') || parts.includes('.')) return null

  const strippedTilde = rawPath.startsWith('~/') ? rawPath.slice(2) : rawPath
  if (!strippedTilde.startsWith('/')) {
    const prefix = `${rootRel}/`
    if (
      !strippedTilde.startsWith(prefix) ||
      strippedTilde.length <= prefix.length
    ) {
      return null
    }
    const rel = strippedTilde.slice(prefix.length)
    if (!rel || rel.startsWith('/') || rel.endsWith('/')) return null
    return strippedTilde
  }

  const marker = `/${rootRel}/`
  const idx = strippedTilde.indexOf(marker)
  if (idx < 0 || idx + marker.length >= strippedTilde.length) return null
  const rel = strippedTilde.slice(idx + marker.length)
  if (!rel || rel.startsWith('/') || rel.endsWith('/')) return null
  return strippedTilde
}
