#!/usr/bin/env bun
/**
 * Upload Desktop release assets to a GitHub Release over HTTP/1.1 using `curl`.
 *
 * `gh release upload` uses Go's HTTP/2 client, which can stall indefinitely on
 * ~120 MB uploads through local macOS HTTP/SOCKS proxies. Streaming via
 * `curl -q -g --http1.1 -K -` passes the bearer token purely over stdin (never
 * in argv or on disk), enforces stall timeouts, clobbers existing/starter
 * assets before every attempt, and verifies `state=uploaded` + exact byte size.
 */

import { lstatSync } from 'node:fs'
import { basename, resolve } from 'node:path'

export type ReleaseAssetInfo = {
  id: number
  name: string
  state?: string
  size?: number
}

export type UploadReleaseAssetsOptions = {
  repo: string
  tag: string
  files: readonly string[]
  token: string
  uploadBaseUrl?: string
  maxAttempts?: number
  retryDelayMs?: number
  connectTimeoutSec?: number
  stallTimeoutSec?: number
  resolveReleaseId: (repo: string, tag: string) => Promise<number>
  listAssets: (repo: string, releaseId: number) => Promise<ReleaseAssetInfo[]>
  deleteAsset: (repo: string, assetId: number) => Promise<void>
}

export type UploadedAssetReceipt = {
  name: string
  size: number
  state: 'uploaded'
  attempts: number
}

const DEFAULT_UPLOAD_BASE_URL = 'https://uploads.github.com'
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function validateRepoSlug(rawRepo: string): string {
  const repo = rawRepo.trim()
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(
      `Invalid GitHub repository "${rawRepo}": expected "owner/name".`,
    )
  }
  const [owner, name] = repo.split('/')
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error(
      `Invalid GitHub repository "${rawRepo}": path segments must not be "." or "..".`,
    )
  }
  return repo
}

function validateUploadBaseUrl(rawUrl: string): {
  baseUrl: string
  isLoopback: boolean
} {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid GH_UPLOAD_BASE URL: "${rawUrl}".`)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `Invalid GH_UPLOAD_BASE URL "${rawUrl}": credentials, query strings, and fragments are not allowed.`,
    )
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]'
  const isGitHubUploadHost =
    parsed.protocol === 'https:' && parsed.hostname === 'uploads.github.com'
  const isLoopbackHttp =
    isLoopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
  if (!isGitHubUploadHost && !isLoopbackHttp) {
    throw new Error(
      `Refusing untrusted upload endpoint "${rawUrl}": expected https://uploads.github.com (or loopback for local tests).`,
    )
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return { baseUrl: `${parsed.origin}${pathname}`, isLoopback }
}

function escapeCurlQuotedString(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      throw new Error('GitHub auth token contains invalid control characters.')
    }
  }
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function validateLocalAssetFile(rawPath: string): {
  filePath: string
  name: string
  size: number
} {
  const filePath = resolve(rawPath)
  const info = lstatSync(filePath)
  if (!info.isFile()) {
    throw new Error(`Release asset "${rawPath}" must be a regular file.`)
  }
  if (!(info.size > 0)) {
    throw new Error(`Release asset "${rawPath}" is empty (0 bytes).`)
  }
  return { filePath, name: basename(filePath), size: info.size }
}

async function runCommandCapture(
  argv: string[],
  label: string,
): Promise<string> {
  const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(
      `${label} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim() || 'no output'}`,
    )
  }
  return stdout
}

async function defaultResolveReleaseId(
  repo: string,
  tag: string,
): Promise<number> {
  const raw = await runCommandCapture(
    [
      'gh',
      'release',
      'view',
      '--repo',
      repo,
      '--json',
      'databaseId',
      '--jq',
      '.databaseId',
      '--',
      tag,
    ],
    `gh release view ${tag}`,
  )
  const id = Number(raw.trim())
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(
      `Failed to resolve numeric release databaseId for ${tag} on ${repo} (got "${raw.trim()}").`,
    )
  }
  return id
}

async function defaultListAssets(
  repo: string,
  releaseId: number,
): Promise<ReleaseAssetInfo[]> {
  const raw = await runCommandCapture(
    [
      'gh',
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/releases/${releaseId}/assets?per_page=100`,
    ],
    `gh api list release ${releaseId} assets`,
  )
  const pages = JSON.parse(raw) as unknown
  if (!Array.isArray(pages)) {
    throw new Error(
      `Unexpected GitHub assets payload for release ${releaseId}.`,
    )
  }
  const assets: ReleaseAssetInfo[] = []
  for (const page of pages) {
    if (!Array.isArray(page)) {
      throw new Error(
        `Unexpected non-array page in GitHub assets payload for release ${releaseId}.`,
      )
    }
    for (const item of page) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof (item as { id?: unknown }).id !== 'number' ||
        typeof (item as { name?: unknown }).name !== 'string'
      ) {
        throw new Error(
          `Malformed asset entry in GitHub assets payload for release ${releaseId}.`,
        )
      }
      const entry = item as {
        id: number
        name: string
        state?: unknown
        size?: unknown
      }
      assets.push({
        id: entry.id,
        name: entry.name,
        ...(typeof entry.state === 'string' ? { state: entry.state } : {}),
        ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
      })
    }
  }
  return assets
}

async function defaultDeleteAsset(
  repo: string,
  assetId: number,
): Promise<void> {
  await runCommandCapture(
    ['gh', 'api', '-X', 'DELETE', `repos/${repo}/releases/assets/${assetId}`],
    `gh api delete release asset ${assetId}`,
  )
}

async function uploadSingleFileOnce(params: {
  curlAuthConfig: Uint8Array
  uploadUrl: string
  isLoopback: boolean
  filePath: string
  expectedName: string
  expectedSize: number
  connectTimeoutSec: number
  stallTimeoutSec: number
}): Promise<void> {
  const argv = [
    'curl',
    // `-q` MUST be first so user `~/.curlrc` cannot inject `-v` (token leak),
    // `-i`/`-w` (corrupted JSON), `-L` (auth redirect), or `--http2`.
    '-q',
    // `-g` disables URL/file globbing on paths containing `[...]` or `{...}`.
    '-g',
    '--http1.1',
    '--silent',
    '--show-error',
    '--fail-with-body',
    '--connect-timeout',
    String(params.connectTimeoutSec),
    '--speed-limit',
    '1024',
    '--speed-time',
    String(params.stallTimeoutSec),
    ...(params.isLoopback ? ['--noproxy', '*'] : []),
    '-K',
    '-',
    '-H',
    'Accept: application/vnd.github+json',
    '-H',
    'X-GitHub-Api-Version: 2022-11-28',
    '-H',
    'Content-Type: application/octet-stream',
    '-H',
    'Expect:',
    '-X',
    'POST',
    '-T',
    params.filePath,
    params.uploadUrl,
  ]
  const proc = Bun.spawn(argv, {
    stdin: params.curlAuthConfig,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    const detail = [stderr.trim(), stdout.trim().slice(0, 400)]
      .filter(Boolean)
      .join(' | ')
    throw new Error(
      `curl HTTP/1.1 upload failed for "${params.expectedName}" (exit ${exitCode}): ${detail || 'no output'}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (cause) {
    throw new Error(
      `Invalid JSON response uploading "${params.expectedName}": ${stdout.slice(0, 200)}`,
      { cause },
    )
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(
      `Unexpected non-object JSON response uploading "${params.expectedName}".`,
    )
  }
  const resp = parsed as { name?: unknown; state?: unknown; size?: unknown }
  if (
    resp.name !== params.expectedName ||
    resp.state !== 'uploaded' ||
    resp.size !== params.expectedSize
  ) {
    throw new Error(
      `Uploaded asset verification failed for "${params.expectedName}": expected name=${params.expectedName} state=uploaded size=${params.expectedSize}, got name=${String(resp.name)} state=${String(resp.state)} size=${String(resp.size)}.`,
    )
  }
}

export async function uploadReleaseAssets(
  options: UploadReleaseAssetsOptions,
): Promise<UploadedAssetReceipt[]> {
  if (!options.files.length) {
    throw new Error('Expected at least one release asset file to upload.')
  }
  const repo = validateRepoSlug(options.repo)
  const { baseUrl: uploadBase, isLoopback } = validateUploadBaseUrl(
    options.uploadBaseUrl ?? DEFAULT_UPLOAD_BASE_URL,
  )
  const token = options.token.trim()
  if (!token) {
    throw new Error('Missing GitHub authentication token for release upload.')
  }
  const curlAuthConfig = new TextEncoder().encode(
    `header = "Authorization: Bearer ${escapeCurlQuotedString(token)}"\n`,
  )
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 2_000)
  const connectTimeoutSec = Math.max(1, options.connectTimeoutSec ?? 30)
  const stallTimeoutSec = Math.max(1, options.stallTimeoutSec ?? 60)

  const validatedFiles = options.files.map((filePath) =>
    validateLocalAssetFile(filePath),
  )
  const seenNames = new Set<string>()
  for (const file of validatedFiles) {
    if (seenNames.has(file.name)) {
      throw new Error(`Duplicate release asset filename "${file.name}".`)
    }
    seenNames.add(file.name)
  }

  const releaseId = await options.resolveReleaseId(repo, options.tag)
  const initialAssets = await options.listAssets(repo, releaseId)

  const results = await Promise.allSettled(
    validatedFiles.map(async (file): Promise<UploadedAssetReceipt> => {
      const uploadUrl = `${uploadBase}/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(file.name)}`
      let lastError: Error | null = null
      let uploadedAttempts = 0

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          // Clobber any existing or partial `starter` asset with the same name
          // before each attempt so retries after a mid-stream proxy drop never
          // fail with GitHub 422 `already_exists`. Each concurrent file only
          // deletes assets matching its own unique basename.
          const existing =
            attempt === 1
              ? initialAssets
              : await options.listAssets(repo, releaseId)
          for (const asset of existing) {
            if (asset.name === file.name) {
              await options.deleteAsset(repo, asset.id)
            }
          }
          await uploadSingleFileOnce({
            curlAuthConfig,
            uploadUrl,
            isLoopback,
            filePath: file.filePath,
            expectedName: file.name,
            expectedSize: file.size,
            connectTimeoutSec,
            stallTimeoutSec,
          })
          uploadedAttempts = attempt
          lastError = null
          break
        } catch (cause) {
          lastError = cause instanceof Error ? cause : new Error(String(cause))
          if (attempt < maxAttempts && retryDelayMs > 0) {
            await Bun.sleep(retryDelayMs)
          }
        }
      }

      if (lastError) {
        throw new Error(
          `Failed to upload "${file.name}" to ${repo} release ${options.tag} after ${maxAttempts} attempt(s): ${lastError.message}`,
          { cause: lastError },
        )
      }
      return {
        name: file.name,
        size: file.size,
        state: 'uploaded',
        attempts: uploadedAttempts,
      }
    }),
  )

  const receipts: UploadedAssetReceipt[] = []
  const errors: Error[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      receipts.push(result.value)
    } else {
      errors.push(
        result.reason instanceof Error
          ? result.reason
          : new Error(String(result.reason)),
      )
    }
  }
  if (errors.length === 1) throw errors[0]!
  if (errors.length > 1) {
    throw new AggregateError(errors, errors.map((e) => e.message).join('; '))
  }
  return receipts
}

if (import.meta.main) {
  const [tag, ...files] = process.argv.slice(2)
  if (!tag || files.length === 0) {
    console.error(
      'Usage: bun apps/desktop/scripts/upload-release-asset.ts <tag> <file> [file...]',
    )
    process.exit(1)
  }
  const repo = process.env.GH_REPO?.trim() || 'glows777/Vela'
  const token = (
    await runCommandCapture(['gh', 'auth', 'token'], 'gh auth token')
  ).trim()
  const receipts = await uploadReleaseAssets({
    repo,
    tag,
    files,
    token,
    uploadBaseUrl:
      process.env.GH_UPLOAD_BASE?.trim() || DEFAULT_UPLOAD_BASE_URL,
    resolveReleaseId: defaultResolveReleaseId,
    listAssets: defaultListAssets,
    deleteAsset: defaultDeleteAsset,
  })
  for (const r of receipts) {
    console.log(
      `Uploaded ${r.name} (${r.size} bytes, state=${r.state}, attempts=${r.attempts}) via HTTP/1.1.`,
    )
  }
}
