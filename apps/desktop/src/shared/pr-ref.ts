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

export type ParsedGitRemoteRepo = {
  host: string
  owner: string
  repo: string
}

export type ExpectedPrRepo = {
  host?: string
  owner: string
  repo: string
}

export type ParsedConfiguredGitRemote = {
  name: string
  url: string
  parsed: ParsedGitRemoteRepo | null
}

const MAX_PR_NUMBER = 999_999_999

const PLAIN_NUMBER_RE = /^#?([1-9]\d{0,8})$/
const PR_URL_RE =
  /^https?:\/\/([^/\s?#]+)\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/([1-9]\d{0,8})(?:[/?#].*)?$/i
const REMOTE_URL_SCHEME_RE =
  /^(?:https?|ssh|git):\/\/(?:[^/\s@]+@)?([^/\s:?#]+)(?::\d+)?\/([^/\s?#]+)\/([^/\s?#]+?)(?:\.git)?\/?$/i
const REMOTE_URL_SCP_RE =
  /^(?:[^/\s@]+@)?([^/\s:@]+):\/?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/
const GIT_CONFIG_REMOTE_LINE_RE = /^remote\.(.+)\.url\s+(.+)$/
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

/**
 * Formats an explicit repository target from a parsed PR reference (`host/owner/repo`
 * or `owner/repo`), or returns `undefined` when the input had no repository qualifier.
 */
export function formatExpectedPrRepo(
  parsed: Pick<ParsedPrRef, 'host' | 'owner' | 'repo'> | null | undefined,
): string | undefined {
  if (!parsed?.owner || !parsed.repo) return undefined
  return parsed.host
    ? `${parsed.host.toLowerCase()}/${parsed.owner}/${parsed.repo}`
    : `${parsed.owner}/${parsed.repo}`
}

/**
 * Parses a Git remote URL (HTTPS, HTTP, `ssh://`, `git://`, or SCP-style `git@host:owner/repo.git`)
 * into normalized `{ host, owner, repo }`, returning `null` for local filesystem paths or non-repo URLs.
 */
export function parseGitRemoteUrl(rawUrl: string): ParsedGitRemoteRepo | null {
  const trimmed = rawUrl.trim()
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('file://') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return null
  }
  const schemeMatch = REMOTE_URL_SCHEME_RE.exec(trimmed)
  if (schemeMatch) {
    const host = schemeMatch[1]!.toLowerCase()
    const owner = schemeMatch[2]!
    const repo = schemeMatch[3]!.replace(/\.git$/i, '')
    if (!host || !owner || !repo || repo.includes('/')) return null
    return { host, owner, repo }
  }
  if (trimmed.includes('://')) return null
  const scpMatch = REMOTE_URL_SCP_RE.exec(trimmed)
  if (!scpMatch) return null
  const host = scpMatch[1]!.toLowerCase()
  const owner = scpMatch[2]!
  const repo = scpMatch[3]!.replace(/\.git$/i, '')
  if (!host || !owner || !repo || owner.includes('/') || repo.includes('/')) {
    return null
  }
  return { host, owner, repo }
}

/**
 * Parses `git config --get-regexp '^remote\..*\.url$'` stdout into typed remotes.
 */
export function parseGitConfigRemotes(
  stdout: string,
): ParsedConfiguredGitRemote[] {
  const byName = new Map<string, ParsedConfiguredGitRemote>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = GIT_CONFIG_REMOTE_LINE_RE.exec(line)
    if (!match) continue
    const name = match[1]!.trim()
    const url = match[2]!.trim()
    if (!name || !url) continue
    byName.set(name, { name, url, parsed: parseGitRemoteUrl(url) })
  }
  return [...byName.values()]
}

/**
 * Parses an expected repository specifier from a PR URL, Git remote URL,
 * `host/owner/repo`, or `owner/repo`.
 */
export function parseExpectedPrRepo(raw: string): ExpectedPrRepo | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024) return null
  const fromPrUrl = parsePrUrl(trimmed)
  if (fromPrUrl?.owner && fromPrUrl.repo) {
    return {
      ...(fromPrUrl.host ? { host: fromPrUrl.host } : {}),
      owner: fromPrUrl.owner,
      repo: fromPrUrl.repo,
    }
  }
  const fromRemote = parseGitRemoteUrl(trimmed)
  if (fromRemote) return fromRemote
  return parseRepoSlug(trimmed)
}

/** Returns true when a configured Git remote matches the expected repository target. */
export function remoteMatchesExpectedPrRepo(
  remote: ParsedGitRemoteRepo,
  expected: ExpectedPrRepo,
): boolean {
  if (
    expected.host &&
    remote.host.toLowerCase() !== expected.host.toLowerCase()
  ) {
    return false
  }
  return (
    remote.owner.toLowerCase() === expected.owner.toLowerCase() &&
    remote.repo.toLowerCase() === expected.repo.toLowerCase()
  )
}

/**
 * Selects the configured Git remote matching `expected`, preferring `origin`
 * when multiple remotes point at the same repository. Returns `null` if none match.
 */
export function selectRemoteForExpectedPrRepo(
  remotes: readonly ParsedConfiguredGitRemote[],
  expected: ExpectedPrRepo,
): ParsedConfiguredGitRemote | null {
  const matches = remotes.filter(
    (remote) =>
      remote.parsed !== null &&
      remoteMatchesExpectedPrRepo(remote.parsed, expected),
  )
  if (matches.length === 0) return null
  return matches.find((remote) => remote.name === 'origin') ?? matches[0]!
}
