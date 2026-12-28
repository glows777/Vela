/**
 * Pure GitHub Pull Request reference parser and repository-match helper.
 * Accepts `#42`, `42`, GitHub/GHE PR URLs (`/owner/repo/pull/42...`), and
 * `gh pr checkout <42|#42|url>` commands; rejects ambiguous prose or invalid IDs.
 */

export type ParsedPrRef = {
  number: number
  owner?: string
  repo?: string
  host?: string
}

const MAX_PR_NUMBER = 999_999_999

const PLAIN_NUMBER_RE = /^#?([1-9]\d{0,8})$/
const PR_URL_RE =
  /^https?:\/\/([^/\s?#]+)\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/([1-9]\d{0,8})(?:[/?#].*)?$/i
const GH_CHECKOUT_PREFIX_RE = /^(?:gh\s+)?pr\s+checkout\s+(.+)$/i
const GH_REPO_FLAG_RE = /(?:^|\s)(?:-R|--repo)(?:\s+|=)([^\s'"]+)/i

function parseValidNumber(raw: string): number | null {
  const num = Number.parseInt(raw, 10)
  if (!Number.isInteger(num) || num < 1 || num > MAX_PR_NUMBER) return null
  return num
}

function parseRepoSlug(
  raw: string,
): { host?: string; owner: string; repo: string } | null {
  const cleaned = raw
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\.git$/i, '')
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 2) {
    return { owner: parts[0]!, repo: parts[1]! }
  }
  if (parts.length === 3) {
    return { host: parts[0]!.toLowerCase(), owner: parts[1]!, repo: parts[2]! }
  }
  return null
}

function parsePrUrl(raw: string): ParsedPrRef | null {
  const match = PR_URL_RE.exec(raw)
  if (!match) return null
  const num = parseValidNumber(match[4]!)
  if (num === null) return null
  return {
    number: num,
    host: match[1]!.toLowerCase(),
    owner: match[2]!,
    repo: match[3]!,
  }
}

/**
 * Parses a PR reference from user input:
 * - `42` or `#42`
 * - `https://github.com/owner/repo/pull/42` (or `/files`, `/commits`, `#fragment`, GHE)
 * - `gh pr checkout 42` / `gh pr checkout #42` / `gh pr checkout <url>` (optional `-R owner/repo`)
 */
export function parsePrInput(raw: string): ParsedPrRef | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024) return null

  const plain = PLAIN_NUMBER_RE.exec(trimmed)
  if (plain) {
    const num = parseValidNumber(plain[1]!)
    return num !== null ? { number: num } : null
  }

  const fromUrl = parsePrUrl(trimmed)
  if (fromUrl) return fromUrl

  const checkout = GH_CHECKOUT_PREFIX_RE.exec(trimmed)
  if (!checkout) return null

  const rest = checkout[1]!.trim()
  const tokens = rest.split(/\s+/).filter(Boolean)
  const repoFlag = GH_REPO_FLAG_RE.exec(rest)
  const repoFromFlag = repoFlag?.[1] ? parseRepoSlug(repoFlag[1]) : null

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (
      token === '-R' ||
      token === '--repo' ||
      token === '-b' ||
      token === '--branch'
    ) {
      i += 1
      continue
    }
    if (token.startsWith('-')) continue
    const cleanToken = token.replace(/^['"]|['"]$/g, '')
    const tokenUrl = parsePrUrl(cleanToken)
    if (tokenUrl) return tokenUrl
    const tokenNum = PLAIN_NUMBER_RE.exec(cleanToken)
    if (tokenNum) {
      const num = parseValidNumber(tokenNum[1]!)
      if (num === null) return null
      return {
        number: num,
        ...(repoFromFlag ?? {}),
      }
    }
    return null
  }

  return null
}

/**
 * Returns `false` when the parsed input explicitly named a repository (`owner/repo`)
 * that differs from the resolved GitHub PR URL returned by `gh pr view`.
 */
export function prRefMatchesResolvedUrl(
  parsed: ParsedPrRef,
  resolvedPrUrl: string,
): boolean {
  if (!parsed.owner || !parsed.repo) return true
  const resolved = parsePrUrl(resolvedPrUrl.trim())
  if (!resolved?.owner || !resolved.repo) return true
  if (
    parsed.host &&
    resolved.host &&
    parsed.host.toLowerCase() !== resolved.host.toLowerCase()
  ) {
    return false
  }
  return (
    parsed.owner.toLowerCase() === resolved.owner.toLowerCase() &&
    parsed.repo.toLowerCase() === resolved.repo.toLowerCase()
  )
}
