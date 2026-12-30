/** Cut a component tag or publish the npm artifact from a verified tagged checkout. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { $ } from 'bun'
import {
  nextVersion,
  releaseChangelog,
  releaseNotes,
  unreleasedEntries,
} from './changelog.ts'
import {
  bumpManifestVersion,
  packWorkspaces,
  publishMissing,
  readWorkspaces,
  registryVersion,
} from './workspaces.ts'

const ROOT = resolve(import.meta.dir, '..')
const OFFICIAL_REMOTE_PATTERN = /github\.com[:/]glows777\/Vela(?:\.git)?$/
const INTERNAL_COMMANDS = new Set([
  '--notes',
  '--status',
  '--publish',
  '--upload-macos',
  '--verify',
])
const OPTION_FLAGS = new Set([
  '--full-check',
  '--with-dmg',
  '--no-dmg',
  '--dispatch-website',
])
const USAGE =
  'Usage: bun run release [core|desktop] <patch|minor|major|x.y.z|x.y.z-rc.N|--upload-macos|--verify> [--full-check] [--with-dmg|--no-dmg] [--dispatch-website]'

const releaseTargets = {
  core: { manifest: 'package.json', changelog: 'CHANGELOG.md', prefix: 'v' },
  desktop: {
    manifest: 'apps/desktop/package.json',
    changelog: 'apps/desktop/CHANGELOG.md',
    prefix: 'desktop-v',
  },
} as const
$.cwd(ROOT)

function fail(message: string): never {
  throw new Error(`release: ${message}`)
}

export type ReleaseComponent = keyof typeof releaseTargets

export type ParsedReleaseArgs = {
  component: ReleaseComponent
  command: string
  internal: boolean
  fullCheck: boolean
  includeDmg: boolean | undefined
  dispatchWebsite: boolean
}

export function parseReleaseArgs(argv: readonly string[]): ParsedReleaseArgs {
  let fullCheck = false
  let withDmg = false
  let noDmg = false
  let dispatchWebsite = false
  const coreArgs: string[] = []

  for (const arg of argv) {
    if (OPTION_FLAGS.has(arg)) {
      if (arg === '--full-check') fullCheck = true
      else if (arg === '--with-dmg') withDmg = true
      else if (arg === '--no-dmg') noDmg = true
      else if (arg === '--dispatch-website') dispatchWebsite = true
      continue
    }
    if (arg.startsWith('--') && !INTERNAL_COMMANDS.has(arg)) {
      fail(`unknown option ${arg}`)
    }
    coreArgs.push(arg)
  }

  if (withDmg && noDmg) {
    fail('cannot combine --with-dmg and --no-dmg')
  }

  // A single bump retains the original Core release command.
  if (coreArgs.length === 1 && !coreArgs[0]?.startsWith('--')) {
    coreArgs.unshift('core')
  }
  const [first, second] = coreArgs
  const firstFlag = first?.startsWith('--') ?? false
  const secondFlag = second?.startsWith('--') ?? false
  if (coreArgs.length !== 2 || (firstFlag && secondFlag) || !first || !second) {
    fail(USAGE)
  }
  const component = firstFlag ? second : first
  const command = firstFlag ? first : second
  if (component !== 'core' && component !== 'desktop') {
    fail(USAGE)
  }
  const includeDmg = withDmg ? true : noDmg ? false : undefined
  if (includeDmg !== undefined && component !== 'desktop') {
    fail('--with-dmg/--no-dmg are only supported for desktop')
  }
  return {
    component,
    command,
    internal: firstFlag || secondFlag,
    fullCheck,
    includeDmg,
    dispatchWebsite,
  }
}

export type CiWorkflowRun = {
  id: number
  head_sha: string
  head_branch: string
  status: string
  conclusion: string | null
  html_url?: string
}

export type ReleaseCheckMode =
  | { mode: 'fast'; sha: string; runId: number; url?: string }
  | {
      mode: 'full'
      reason:
        | 'flag'
        | 'non-official-origin'
        | 'no-ci-run'
        | 'ci-skipped'
        | 'ci-query-failed'
      detail?: string
    }

async function defaultQueryCiOffline(
  headSha: string,
): Promise<CiWorkflowRun[]> {
  const proc = Bun.spawn(
    [
      'gh',
      'api',
      `repos/glows777/Vela/actions/workflows/ci-offline.yml/runs?head_sha=${encodeURIComponent(headSha)}&branch=main&per_page=20`,
    ],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || stdout.trim() || `exit ${exitCode}`)
  }
  const payload = JSON.parse(stdout) as { workflow_runs?: unknown }
  if (!Array.isArray(payload.workflow_runs)) {
    throw new Error('unexpected GitHub workflow_runs payload')
  }
  return payload.workflow_runs.filter(
    (entry): entry is CiWorkflowRun =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof (entry as { id?: unknown }).id === 'number' &&
      typeof (entry as { head_sha?: unknown }).head_sha === 'string' &&
      typeof (entry as { head_branch?: unknown }).head_branch === 'string' &&
      typeof (entry as { status?: unknown }).status === 'string',
  )
}

export async function resolveReleaseCheckMode(options: {
  remoteUrl: string
  headSha: string
  fullCheck: boolean
  queryCiOffline?: (headSha: string) => Promise<CiWorkflowRun[]>
}): Promise<ReleaseCheckMode> {
  if (options.fullCheck) {
    return { mode: 'full', reason: 'flag' }
  }
  if (!OFFICIAL_REMOTE_PATTERN.test(options.remoteUrl.trim())) {
    return { mode: 'full', reason: 'non-official-origin' }
  }
  const query = options.queryCiOffline ?? defaultQueryCiOffline
  let runs: CiWorkflowRun[]
  try {
    runs = await query(options.headSha)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { mode: 'full', reason: 'ci-query-failed', detail }
  }
  const matching = runs.filter(
    (run) => run.head_sha === options.headSha && run.head_branch === 'main',
  )
  const passed = matching.find(
    (run) => run.status === 'completed' && run.conclusion === 'success',
  )
  if (passed) {
    return {
      mode: 'fast',
      sha: options.headSha,
      runId: passed.id,
      ...(passed.html_url ? { url: passed.html_url } : {}),
    }
  }
  const actionable = matching.filter(
    (run) => !(run.status === 'completed' && run.conclusion === 'skipped'),
  )
  if (actionable.length > 0) {
    const latest = actionable[0]!
    const state = `${latest.status}/${latest.conclusion ?? 'pending'}`
    const link = latest.html_url ? ` (${latest.html_url})` : ''
    fail(
      `CI Full Offline on origin/main ${options.headSha.slice(0, 12)} has not passed (${state}${link}). Wait for it to succeed or pass --full-check to force full local checks.`,
    )
  }
  if (matching.length > 0) {
    return { mode: 'full', reason: 'ci-skipped' }
  }
  return { mode: 'full', reason: 'no-ci-run' }
}

async function taggedCommit(expected: string, requireTagEnv = true) {
  if (requireTagEnv || process.env.TAG !== undefined) {
    if (process.env.TAG !== expected) fail(`expected tag ${expected}`)
  }
  const commit = (await $`git rev-parse HEAD`.quiet().text()).trim()
  const tagged = (
    await $`git rev-parse ${`refs/tags/${expected}^{commit}`}`.quiet().text()
  ).trim()
  if (commit !== tagged) fail('checkout is not the tagged release commit')
  return commit
}

async function runMacosLocalUpload(tag: string, includeDmg?: boolean) {
  const envArgs = [`TAG=${tag}`, 'LC_ALL=C']
  if (includeDmg !== undefined) {
    envArgs.push(`VELA_DESKTOP_INCLUDE_DMG=${includeDmg ? '1' : '0'}`)
  }
  await $`env ${envArgs} bash apps/desktop/scripts/release-macos-local.sh`
}

async function main() {
  process.env.LC_ALL = 'C'
  const parsed = parseReleaseArgs(process.argv.slice(2))
  const {
    component,
    command,
    internal,
    fullCheck,
    includeDmg,
    dispatchWebsite,
  } = parsed
  const { manifest, changelog, prefix } = releaseTargets[component]
  const text = await readFile(join(ROOT, manifest), 'utf8')
  const { version } = JSON.parse(text) as { version: string }
  const notes = await readFile(join(ROOT, changelog), 'utf8')
  const sdk = component === 'core' ? (await readWorkspaces(ROOT))[0] : undefined
  if (sdk && sdk.version !== version) fail('root and SDK versions must match')
  if (internal) {
    const tag = `${prefix}${version}`
    if (command === '--upload-macos') {
      if (component !== 'desktop')
        fail('--upload-macos is only supported for desktop')
      if (dispatchWebsite)
        fail('--dispatch-website is only supported with --verify')
      await taggedCommit(tag, false)
      await runMacosLocalUpload(tag, includeDmg)
      return
    }
    if (command === '--verify') {
      if (component !== 'desktop')
        fail('--verify is only supported for desktop')
      if (includeDmg !== undefined)
        fail('--with-dmg/--no-dmg cannot be combined with --verify')
      await taggedCommit(tag, false)
      const verifyScript = join(
        ROOT,
        'apps/desktop/scripts/verify-published-release.ts',
      )
      const verifyArgs = [tag]
      if (dispatchWebsite) verifyArgs.push('--dispatch-website')
      await $`bun ${verifyScript} ${verifyArgs}`
      return
    }
    if (dispatchWebsite)
      fail('--dispatch-website is only supported with --verify')
    const commit = await taggedCommit(tag)
    if (command === '--notes') {
      console.log(releaseNotes(notes, version, tag, changelog))
      return
    }
    if (!sdk) fail('Desktop artifacts are built by Electron Forge')
    if (command === '--status') {
      const record = await registryVersion(sdk.name, version)
      if (record && record.gitHead !== commit)
        fail('registry has a different or unverified published commit')
      console.log(`version=${version}\npublished=${Boolean(record)}`)
      return
    }
    if (command !== '--publish') fail(`unknown release operation ${command}`)
    const work = await mkdtemp(join(tmpdir(), 'vela-release-'))
    try {
      await $`bun run build`
      const packages = await packWorkspaces(ROOT, work)
      await publishMissing(packages, commit, {
        lookup: registryVersion,
        publish: async (pkg) => {
          const distTag = version.includes('-') ? 'next' : 'latest'
          await $`npm publish ${pkg.tarball} --provenance --access public --tag ${distTag}`
        },
      })
    } finally {
      await rm(work, { recursive: true, force: true })
    }
    return
  }
  if (dispatchWebsite)
    fail('--dispatch-website is only supported with --verify')
  const next = nextVersion(version, command)
  const tag = `${prefix}${next}`
  if ((await $`git status --porcelain`.text()).trim())
    fail('the working tree has uncommitted changes')
  if ((await $`git branch --show-current`.text()).trim() !== 'main')
    fail('releases are cut from main')
  await $`git fetch origin main --tags`
  const headSha = (await $`git rev-parse HEAD`.text()).trim()
  const originMainSha = (await $`git rev-parse origin/main`.text()).trim()
  if (headSha !== originMainSha) fail('main is not in sync with origin/main')
  if ((await $`git tag --list ${tag}`.text()).trim())
    fail(`tag ${tag} already exists`)
  if (!unreleasedEntries(notes))
    fail(`${changelog} has nothing under [Unreleased]`)
  const released = releaseChangelog(
    notes,
    next,
    new Date().toISOString().slice(0, 10),
  )
  // Validate release notes extraction before mutating the working tree.
  const extractedNotes = releaseNotes(released, next, tag, changelog)
  if (!extractedNotes.trim()) {
    fail(`${changelog} produced empty release notes for ${next}`)
  }

  const remoteUrl = (
    await $`git remote get-url origin`.quiet().nothrow().text()
  ).trim()
  const checkMode = await resolveReleaseCheckMode({
    remoteUrl,
    headSha,
    fullCheck,
  })

  const files: string[] = [manifest, 'bun.lock']
  if (sdk) {
    const path = join(sdk.dir, 'package.json')
    await writeFile(
      path,
      bumpManifestVersion(await readFile(path, 'utf8'), version, next),
    )
    files.push(path)
  }
  await writeFile(
    join(ROOT, manifest),
    bumpManifestVersion(text, version, next),
  )
  if (released !== notes) {
    await writeFile(join(ROOT, changelog), released)
    files.push(changelog)
  }
  await $`bun install --lockfile-only --ignore-scripts`
  if (checkMode.mode === 'fast') {
    if (component === 'desktop') {
      console.log(
        `Verified CI Full Offline passed on ${headSha}; running fast release preflight (pass --full-check to force full local desktop:check).`,
      )
      await $`bun run --cwd apps/desktop sdk:build`
      await $`bun run --cwd apps/desktop check:static`
    } else {
      console.log(
        `Verified CI Full Offline passed on ${headSha}; running fast release preflight (pass --full-check to force full local core:check and cli:check).`,
      )
      await $`bun run typecheck`
      await $`bun run lint`
      await $`bun run quality`
      await $`bun run build`
    }
  } else {
    if (checkMode.reason === 'ci-query-failed') {
      console.warn(
        `release: Could not verify GitHub CI Full Offline on ${headSha.slice(0, 12)} (${checkMode.detail ?? 'unknown error'}); running full local checks.`,
      )
    } else if (checkMode.reason === 'ci-skipped') {
      console.log(
        `release: CI Full Offline was skipped on ${headSha.slice(0, 12)}; running full local checks.`,
      )
    } else if (checkMode.reason === 'no-ci-run') {
      console.log(
        `release: No CI Full Offline run recorded for ${headSha.slice(0, 12)}; running full local checks.`,
      )
    }
    if (component === 'desktop') {
      await $`bun run desktop:check`
    } else {
      await $`bun run core:check`
      await $`bun run cli:check`
    }
  }
  await $`git add ${files}`
  await $`git commit -m ${`Release ${tag}`}`
  await $`git tag -a ${tag} -m ${tag}`
  await $`git push --atomic origin main ${tag}`
  console.log(`Pushed ${tag}`)
  if (
    component === 'desktop' &&
    process.platform === 'darwin' &&
    process.arch === 'arm64' &&
    process.env.VELA_RELEASE_SKIP_MACOS_UPLOAD !== '1'
  ) {
    if (OFFICIAL_REMOTE_PATTERN.test(remoteUrl)) {
      try {
        await runMacosLocalUpload(tag, includeDmg)
      } catch (error) {
        const dmgHint =
          includeDmg === false
            ? ' --no-dmg'
            : includeDmg === true
              ? ' --with-dmg'
              : ''
        console.error(
          `release: Tag ${tag} is already pushed to origin. Retry macOS upload with \`bun run release desktop --upload-macos${dmgHint}\`, or dispatch Release Desktop with build_macos=true.`,
        )
        throw error
      }
    }
  }
}
if (import.meta.main) await main()
