import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../../src/main/herdr/labels.ts'
import { resolveHerdrSocket } from '../../src/main/herdr/socket.ts'
import { parseGhPrViewOutput } from '../../src/main/herdr/worktree-checkout.ts'
import type { WorktreeCommandExec } from '../../src/main/herdr/worktree-pr.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  composerDraft,
  discardComposerDraft,
} from '../../src/renderer/components/composer-drafts.ts'
import { buildAppPaletteItems } from '../../src/renderer/frame/app-palette.ts'
import { filterPaletteItems } from '../../src/renderer/frame/command-palette-model.ts'
import { appendHerdrDiffQuote } from '../../src/renderer/herdr/herdr-inspector-state.ts'
import {
  findPreviousWorktreeAgent,
  isLikelyWorktreePath,
  isTerminalWorktree,
  recordVisitedWorktreeTerminal,
  recordWorktreeKnowledge,
  resetWorktreeHistoryForTest,
} from '../../src/renderer/herdr/worktree-history.ts'
import {
  formatDiffQuote,
  parseUnifiedDiff,
  selectQuotableRange,
} from '../../src/renderer/inspector/diff-quote.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  parsePrInput,
  prRefMatchesResolvedUrl,
} from '../../src/shared/pr-ref.ts'

const tempDirs: string[] = []
const disposables: Array<{ dispose(): void }> = []

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Vela Test',
  GIT_AUTHOR_EMAIL: 'test@vela.local',
  GIT_COMMITTER_NAME: 'Vela Test',
  GIT_COMMITTER_EMAIL: 'test@vela.local',
  GIT_TERMINAL_PROMPT: '0',
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  }).trim()
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
    engine: 'claude',
    name: null,
    title: address,
    labels: {},
    argv: ['claude'],
    cwd: '/work/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: null,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/test.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
}

afterEach(() => {
  resetWorktreeHistoryForTest()
  discardComposerDraft('herdr:t-quote')
  for (const item of disposables.splice(0)) item.dispose()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('parsePrInput & prRefMatchesResolvedUrl', () => {
  test('parses plain numbers, #N, GitHub/GHE URLs, and gh pr checkout commands', () => {
    expect(parsePrInput('42')).toEqual({ number: 42 })
    expect(parsePrInput(' #1286 ')).toEqual({ number: 1286 })
    expect(parsePrInput('https://github.com/glows777/Vela/pull/42')).toEqual({
      number: 42,
      host: 'github.com',
      owner: 'glows777',
      repo: 'Vela',
    })
    expect(
      parsePrInput('https://github.com/glows777/Vela/pull/42/files#diff-1'),
    ).toEqual({
      number: 42,
      host: 'github.com',
      owner: 'glows777',
      repo: 'Vela',
    })
    expect(
      parsePrInput('https://ghe.corp.internal/team/app/pull/99?w=1'),
    ).toEqual({
      number: 99,
      host: 'ghe.corp.internal',
      owner: 'team',
      repo: 'app',
    })
    expect(parsePrInput('gh pr checkout 42')).toEqual({ number: 42 })
    expect(parsePrInput('gh pr checkout #42 -R glows777/Vela')).toEqual({
      number: 42,
      owner: 'glows777',
      repo: 'Vela',
    })
    expect(
      parsePrInput('gh pr checkout https://github.com/glows777/Vela/pull/77'),
    ).toEqual({
      number: 77,
      host: 'github.com',
      owner: 'glows777',
      repo: 'Vela',
    })
  })

  test('rejects invalid numbers, issue URLs, shell injection, and prose', () => {
    for (const bad of [
      '',
      '0',
      '#0',
      '-42',
      '42; rm -rf /',
      'fix bug 42',
      'https://github.com/glows777/Vela/issues/42',
      'gh pr checkout --evil',
      '9999999999',
    ]) {
      expect(parsePrInput(bad)).toBeNull()
    }
  })

  test('detects cross-repo URL mismatch case-insensitively', () => {
    const same = parsePrInput('https://github.com/GLOWS777/vela/pull/42')!
    expect(
      prRefMatchesResolvedUrl(same, 'https://github.com/glows777/Vela/pull/42'),
    ).toBe(true)

    const wrong = parsePrInput('https://github.com/other/repo/pull/42')!
    expect(
      prRefMatchesResolvedUrl(
        wrong,
        'https://github.com/glows777/Vela/pull/42',
      ),
    ).toBe(false)

    const numberOnly = parsePrInput('#42')!
    expect(
      prRefMatchesResolvedUrl(
        numberOnly,
        'https://github.com/glows777/Vela/pull/42',
      ),
    ).toBe(true)
  })
})

describe('diff-quote formatting and composer insertion', () => {
  const SAMPLE_DIFF = [
    'diff --git a/src/math.ts b/src/math.ts',
    'index 1111111..2222222 100644',
    '--- a/src/math.ts',
    '+++ b/src/math.ts',
    '@@ -10,5 +10,6 @@ export function compute(n: number) {',
    ' const base = 1',
    '-const oldVal = n + 1',
    '+const nextVal = n + 2',
    '+const extra = nextVal * 3',
    ' return extra',
    '@@ -30,2 +31,3 @@ export function tail() {',
    '-return 0',
    '+return 1',
    ' // end',
  ].join('\n')

  test('quotes added/unchanged lines as path:Lstart-Lend with syntax-tagged code fence', () => {
    const rows = parseUnifiedDiff(SAMPLE_DIFF)
    // Rows 7 (+const nextVal), 8 (+const extra), 9 ( return extra) => new lines 11..13
    const quote = formatDiffQuote({
      path: 'src/math.ts',
      rows,
      selectedIndices: [7, 8, 9],
    })
    expect(quote).not.toBeNull()
    expect(quote!.isDiff).toBe(false)
    expect(quote!.reference).toBe('src/math.ts:L11-L13')
    expect(quote!.rangeLabel).toBe('L11–L13')
    expect(quote!.markdown).toBe(
      [
        '`src/math.ts:L11-L13`',
        '```typescript',
        'const nextVal = n + 2',
        'const extra = nextVal * 3',
        'return extra',
        '```',
      ].join('\n'),
    )
  })

  test('quotes single unchanged/added line without range dash and escalates backtick fences safely', () => {
    const mdDiff = ['@@ -1,1 +1,2 @@', ' # Doc', '+```ts'].join('\n')
    const rows = parseUnifiedDiff(mdDiff)
    const quote = formatDiffQuote({
      path: 'README.md',
      rows,
      selectedIndices: [2],
    })
    expect(quote!.reference).toBe('README.md:L2')
    expect(quote!.markdown).toBe('`README.md:L2`\n````markdown\n```ts\n````')
  })

  test('quotes selection including removed lines as a diff block with +/-/space prefixes and hunk headers', () => {
    const rows = parseUnifiedDiff(SAMPLE_DIFF)
    const range = selectQuotableRange(rows, 5, 8)
    const quote = formatDiffQuote({
      path: 'src/math.ts',
      rows,
      selectedIndices: range,
    })
    expect(quote).not.toBeNull()
    expect(quote!.isDiff).toBe(true)
    expect(quote!.reference).toBe('src/math.ts:L10-L12')
    expect(quote!.markdown).toBe(
      [
        '`src/math.ts:L10-L12`',
        '```diff',
        '@@ -10,5 +10,6 @@ export function compute(n: number) {',
        ' const base = 1',
        '-const oldVal = n + 1',
        '+const nextVal = n + 2',
        '+const extra = nextVal * 3',
        '```',
      ].join('\n'),
    )

    // Spanning two hunks includes both hunk headers cleanly.
    const multiHunk = formatDiffQuote({
      path: 'src/math.ts',
      rows,
      selectedIndices: [6, 7, 11, 12],
    })
    expect(multiHunk!.isDiff).toBe(true)
    expect(multiHunk!.markdown).toContain('@@ -10,5 +10,6 @@')
    expect(multiHunk!.markdown).toContain('@@ -30,2 +31,3 @@')
  })

  test('handles fully deleted file without bogus L0 reference and appends into composer draft cleanly', () => {
    const deletedDiff = ['@@ -1,2 +0,0 @@', '-line one', '-line two'].join('\n')
    const rows = parseUnifiedDiff(deletedDiff)
    const quote = formatDiffQuote({
      path: 'obsolete.txt',
      rows,
      selectedIndices: [1, 2],
    })
    expect(quote!.isDiff).toBe(true)
    expect(quote!.reference).toBe('obsolete.txt')
    expect(quote!.rangeLabel).toBe('−L1–L2')

    const draft = composerDraft('herdr:t-quote')
    draft.write('Please review this:')
    appendHerdrDiffQuote('t-quote', quote!.markdown)
    expect(draft.text).toBe(`Please review this:\n\n${quote!.markdown}\n\n`)
  })
})

describe('GitWorktreeService PR lookup & real-git fork PR checkout', () => {
  test('parseGhPrViewOutput and lookupPr classify found, not_found, gh_unavailable, and remote SSH argv-only calls', async () => {
    const seenArgvs: Array<{
      machine: string | null
      argv: readonly string[]
    }> = []
    const cmdOk = (stdout: string) => ({
      stdout,
      stderr: '',
      code: 0,
      timedOut: false,
    })
    const execCommand: WorktreeCommandExec = async (input) => {
      seenArgvs.push({ machine: input.machine, argv: input.argv })
      if (input.argv[0] === 'git') {
        if (input.argv[1] === 'rev-parse') return cmdOk('/srv/repo\n')
        if (input.argv[1] === 'worktree') {
          return cmdOk(
            'worktree /srv/repo\nHEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nbranch refs/heads/main\n',
          )
        }
        if (input.argv[1] === 'config') {
          return cmdOk(
            'remote.origin.url https://github.com/glows777/Vela.git\n',
          )
        }
      }
      if (input.argv[0] === 'gh' && input.argv[3] === '42') {
        return cmdOk(
          JSON.stringify({
            number: 42,
            url: 'https://github.com/glows777/Vela/pull/42',
            title: 'Add diff quoting',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'feat/diff-quote',
            baseRefName: 'main',
            author: { login: 'octocat' },
            isCrossRepository: true,
          }),
        )
      }
      if (input.argv[0] === 'gh' && input.argv[3] === '404') {
        return {
          stdout: '',
          stderr:
            'GraphQL: Could not resolve to a PullRequest with the number of 404.',
          code: 1,
          timedOut: false,
        }
      }
      return {
        stdout: '',
        stderr: 'gh: command not found',
        code: 127,
        timedOut: false,
        spawnErrorCode: 'ENOENT',
      }
    }

    const svc = new GitWorktreeService({ execCommand })
    disposables.push(svc)

    const found = await svc.lookupPr({
      machine: 'devbox',
      repoPath: '/srv/repo',
      prNumber: 42,
    })
    expect(found).toEqual({
      available: true,
      remoteName: 'origin',
      pr: {
        number: 42,
        url: 'https://github.com/glows777/Vela/pull/42',
        title: 'Add diff quoting',
        state: 'OPEN',
        isDraft: false,
        headRefName: 'feat/diff-quote',
        baseRefName: 'main',
        authorLogin: 'octocat',
        isCrossRepository: true,
      },
    })
    expect(seenArgvs.find((c) => c.argv[0] === 'gh')).toEqual({
      machine: 'devbox',
      argv: [
        'gh',
        'pr',
        'view',
        '42',
        '--json',
        'number,url,title,state,isDraft,headRefName,baseRefName,author,isCrossRepository',
      ],
    })

    const missing = await svc.lookupPr({
      machine: 'devbox',
      repoPath: '/srv/repo',
      prNumber: 404,
    })
    expect(missing.available).toBe(false)
    expect(missing.reason).toBe('not_found')

    const noGh = await svc.lookupPr({
      machine: 'devbox',
      repoPath: '/srv/repo',
      prNumber: 99,
    })
    expect(noGh.available).toBe(false)
    expect(noGh.reason).toBe('gh_unavailable')

    expect(() => parseGhPrViewOutput('not-json')).toThrow(
      /Failed to parse gh pr view/,
    )
  })

  test('checks out fork PR refs/pull/42/head into isolated worktree without touching primary checkout, handles branch collision, and runs/rolls back worktree-setup.sh', async () => {
    const scratch = makeTempDir('vela-prwt-real-')
    const homeDir = join(scratch, 'home')
    const originDir = join(scratch, 'origin.git')
    const repoDir = join(scratch, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(originDir, { recursive: true })

    git(originDir, ['init', '--bare', '-q'])
    git(scratch, ['clone', '-q', originDir, repoDir])
    writeFileSync(join(repoDir, 'README.md'), 'main baseline\n', 'utf8')
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    const setupScript = join(repoDir, '.vela', 'worktree-setup.sh')
    writeFileSync(
      setupScript,
      '#!/bin/sh\nprintf "%s|%s|%s" "$VELA_WORKTREE_BRANCH" "$VELA_WORKTREE_BASE_REF" "$VELA_WORKTREE_PATH" > "$VELA_WORKTREE_PATH/.setup-marker"\n',
      'utf8',
    )
    chmodSync(setupScript, 0o755)
    git(repoDir, ['add', 'README.md', '.vela/worktree-setup.sh'])
    git(repoDir, ['commit', '-q', '-m', 'initial'])
    git(repoDir, ['branch', '-M', 'main'])
    git(repoDir, ['push', '-q', '-u', 'origin', 'main'])
    const mainHeadSha = git(repoDir, ['rev-parse', 'HEAD'])

    // Create a simulated fork PR commit whose branch name is even `main` (collision stress test!),
    // publish it ONLY under refs/pull/42/head on bare origin, then return primary checkout to clean main.
    git(repoDir, ['checkout', '-q', '-b', 'tmp-fork-pr'])
    writeFileSync(join(repoDir, 'pr42.txt'), 'from fork PR #42\n', 'utf8')
    git(repoDir, ['add', 'pr42.txt'])
    git(repoDir, ['commit', '-q', '-m', 'PR 42 commit'])
    const pr42Sha = git(repoDir, ['rev-parse', 'HEAD'])
    git(repoDir, ['push', '-q', 'origin', 'HEAD:refs/pull/42/head'])
    git(repoDir, ['checkout', '-q', 'main'])
    git(repoDir, ['branch', '-q', '-D', 'tmp-fork-pr'])

    // Leave an unstaged local edit in the primary checkout to prove PR checkout NEVER touches it.
    writeFileSync(join(repoDir, 'README.md'), 'main dirty edit\n', 'utf8')

    const svc = new GitWorktreeService({ home: homeDir })
    disposables.push(svc)

    const first = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 42,
      headRefName: 'main',
      baseRefName: 'main',
      idSuffix: 'run1',
    })
    expect(first.prNumber).toBe(42)
    expect(first.commitSha).toBe(pr42Sha)
    expect(first.branchName).toBe('pr/42-main')
    expect(first.worktreePath).toStartWith(
      join(homeDir, '.vela', 'herdr-worktrees'),
    )
    expect(first.setupRan).toBe(true)
    expect(readFileSync(join(first.worktreePath, 'pr42.txt'), 'utf8')).toBe(
      'from fork PR #42\n',
    )
    expect(
      readFileSync(join(first.worktreePath, '.setup-marker'), 'utf8'),
    ).toBe(`pr/42-main|origin/main|${first.worktreePath}`)

    // Primary checkout is 100% untouched.
    expect(git(repoDir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(mainHeadSha)
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe(
      'main dirty edit\n',
    )

    // Second checkout of PR #42 avoids colliding with `pr/42-main` cleanly.
    const second = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 42,
      headRefName: 'main',
      baseRefName: 'main',
      idSuffix: 'run2',
    })
    expect(second.branchName).toBe('pr/42-main-run2')
    expect(second.worktreePath).not.toBe(first.worktreePath)
    expect(second.commitSha).toBe(pr42Sha)

    // Failing trusted setup script in primary checkout rolls back BOTH worktree directory AND fetched local branch.
    git(repoDir, ['checkout', '-q', '-b', 'tmp-pr43'])
    writeFileSync(join(repoDir, 'pr43.txt'), 'pr43\n', 'utf8')
    git(repoDir, ['add', 'pr43.txt'])
    git(repoDir, ['commit', '-q', '-m', 'PR 43 commit'])
    git(repoDir, ['push', '-q', 'origin', 'HEAD:refs/pull/43/head'])
    git(repoDir, ['checkout', '-q', 'main'])
    git(repoDir, ['branch', '-q', '-D', 'tmp-pr43'])
    writeFileSync(setupScript, '#!/bin/sh\necho "boom" >&2\nexit 1\n', 'utf8')
    chmodSync(setupScript, 0o755)

    await expect(
      svc.checkoutPrWorktree({
        machine: null,
        repoPath: repoDir,
        prNumber: 43,
        headRefName: 'bad-setup',
        idSuffix: 'fail1',
      }),
    ).rejects.toThrow(/boom|failed with exit code 1/)

    const expectedFailedPath = join(
      homeDir,
      '.vela',
      'herdr-worktrees',
      'repo-pr-43-fail1',
    )
    expect(existsSync(expectedFailedPath)).toBe(false)
    const branchesAfterFail = git(repoDir, ['branch', '--list', 'pr/43*'])
    expect(branchesAfterFail).toBe('')

    for (const wt of [first, second]) {
      await svc.removeWorktree({
        machine: null,
        worktreePath: wt.worktreePath,
        deleteBranch: true,
        force: true,
      })
    }
  }, 20_000)

  test('executes remote SSH checkoutPrWorktree using strict argv arrays via machineExec and validates IPC schemas', async () => {
    const remoteCalls: HerdrExecOptions[] = []
    const ok = (stdout = '', code = 0): HerdrExecResult => ({
      stdout,
      stderr: '',
      code,
      timed_out: false,
    })
    const machineExec = async (
      opts: HerdrExecOptions,
    ): Promise<HerdrExecResult> => {
      remoteCalls.push(opts)
      const [cmd, a1, a2] = opts.argv
      if (cmd === '/bin/sh' && a2?.includes('herdr-worktrees')) {
        return ok('/home/dev/.vela/herdr-worktrees\n')
      }
      if (
        cmd === '/bin/sh' &&
        a2?.includes('__VELA_WORKTREE_SETUP_MISSING_96__')
      ) {
        return ok('__VELA_WORKTREE_SETUP_MISSING_96__\n', 96)
      }
      if (cmd === 'git') {
        if (a1 === 'rev-parse' && a2 === '--show-toplevel')
          return ok('/srv/app\n')
        if (a1 === 'worktree')
          return ok(
            'worktree /srv/app\nHEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nbranch refs/heads/main\n',
          )
        if (a1 === 'config')
          return ok('remote.origin.url git@github.com:glows777/Vela.git\n')
        if (a1 === 'show-ref') return ok('', 1)
        if (a1 === 'rev-parse' && a2 === '--verify')
          return ok(`${'a'.repeat(40)}\n`)
      }
      return ok()
    }

    const svc = new GitWorktreeService({
      machineExec,
      allowHcCliFallback: false,
    })
    disposables.push(svc)

    const res = await svc.checkoutPrWorktree({
      machine: 'gpu1',
      repoPath: '/srv/app',
      prNumber: 88,
      headRefName: 'fix/ssh-pr',
      baseRefName: 'main',
      idSuffix: 'ssh1',
    })
    expect(res).toEqual({
      machine: 'gpu1',
      repoRoot: '/srv/app',
      worktreePath: '/home/dev/.vela/herdr-worktrees/app-pr-88-ssh1',
      branchName: 'pr/88-fix-ssh-pr',
      prNumber: 88,
      commitSha: 'a'.repeat(40),
      setupRan: false,
    })
    expect(
      remoteCalls.some(
        (c) =>
          c.on === 'gpu1' &&
          c.argv[0] === 'git' &&
          c.argv[1] === 'fetch' &&
          c.argv[4] === 'refs/pull/88/head:refs/heads/pr/88-fix-ssh-pr',
      ),
    ).toBe(true)

    // Verify IPC dispatch validation rejects bad PR numbers, bad machine names, and traversal idSuffix.
    const defaultSock = resolveHerdrSocket({
      home: '/tmp/vela-a5a-home',
      env: { XDG_RUNTIME_DIR: '/tmp/vela-a5a-run' },
    })
    const fakeClient = {
      getSnapshot: () => ({
        ...makeSnapshot([]),
        socketPath: defaultSock.kind === 'socket' ? defaultSock.path : '/tmp/s',
      }),
    }
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }
    const dispatch = (request: unknown) =>
      dispatchHerdrRequest(
        fakeClient as never,
        new SeenTracker<HerdrTerminal>(async () => makeTerminal('t1')),
        new HerdrAttachRegistry(),
        sender,
        request,
        undefined,
        { worktreeService: svc },
      )

    await expect(
      dispatch({
        method: 'lookupWorktreePr',
        input: { repoPath: '/srv/app', prNumber: 0 },
      }),
    ).rejects.toThrow(RangeError)
    await expect(
      dispatch({
        method: 'checkoutPrWorktree',
        input: {
          machine: '--evil',
          repoPath: '/srv/app',
          prNumber: 42,
        },
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatch({
        method: 'checkoutPrWorktree',
        input: {
          machine: 'gpu1',
          repoPath: '/srv/app',
          prNumber: 42,
          idSuffix: '../escape',
        },
      }),
    ).rejects.toThrow(TypeError)
  })
})

describe('worktree-history MRU tracking & bilingual command palette entries', () => {
  test('tracks visited worktree sessions, toggles A <-> B, skips closed sessions, and honors inspected external worktrees', () => {
    expect(
      isLikelyWorktreePath('/Users/u/.vela/herdr-worktrees/repo-pr-42'),
    ).toBe(true)
    expect(
      isLikelyWorktreePath('/Users/u/.vela/projects/p1/worktrees/thr-1'),
    ).toBe(true)
    expect(isLikelyWorktreePath('/Users/u/code/vela')).toBe(false)

    const wtA = makeTerminal('wt-a', {
      cwd: '/Users/u/.vela/herdr-worktrees/vela-a',
      status_ms: 100,
    })
    const wtB = makeTerminal('wt-b', {
      cwd: '/Users/u/.vela/herdr-worktrees/vela-b',
      status_ms: 200,
    })
    const externalWt = makeTerminal('wt-ext', {
      cwd: '/tmp/custom-git-worktree',
      status_ms: 300,
    })
    const mainTerm = makeTerminal('main-1', {
      cwd: '/Users/u/code/vela',
      status_ms: 400,
    })

    expect(isTerminalWorktree(wtA)).toBe(true)
    expect(isTerminalWorktree(externalWt)).toBe(false)
    recordWorktreeKnowledge(null, '/tmp/custom-git-worktree', true)
    expect(isTerminalWorktree(externalWt)).toBe(true)
    expect(isTerminalWorktree(mainTerm)).toBe(false)

    const snap = makeSnapshot([wtA, wtB, externalWt, mainTerm])

    // Fresh app start with no recorded visits falls back to most recently active live worktree != current.
    expect(findPreviousWorktreeAgent(snap, 'wt-a')).toBe('wt-ext')

    // Visiting A then B records MRU [B, A]; toggling from B returns A; visiting A puts MRU [A, B].
    recordVisitedWorktreeTerminal(wtA)
    recordVisitedWorktreeTerminal(wtB)
    expect(findPreviousWorktreeAgent(snap, 'wt-b')).toBe('wt-a')
    recordVisitedWorktreeTerminal(wtA)
    expect(findPreviousWorktreeAgent(snap, 'wt-a')).toBe('wt-b')

    // From a non-worktree session, jumps to the most recent worktree (wt-a).
    expect(findPreviousWorktreeAgent(snap, 'main-1')).toBe('wt-a')

    // Closed worktree is skipped cleanly.
    const snapBClosed = makeSnapshot([
      wtA,
      { ...wtB, state: 'finished' },
      mainTerm,
    ])
    expect(findPreviousWorktreeAgent(snapBClosed, 'wt-a')).toBeNull()
  })

  test('buildAppPaletteItems exposes bilingual Check out pull request and Switch to previous worktree actions', () => {
    const noop = () => {}
    const snap = makeSnapshot([])
    for (const locale of ['en', 'zh-Hans'] as const) {
      const items = buildAppPaletteItems({
        locale,
        herdrSnapshot: snap,
        sidebarCollapsed: false,
        mod: '⌘',
        shiftMod: '⇧⌘',
        openCheckoutPr: noop,
        switchPreviousWorktree: noop,
        newSession: noop,
        openNewProject: noop,
        goHome: noop,
        goRoutines: noop,
        goMemory: noop,
        toggleSidebar: noop,
        openGeneralSettings: noop,
        openSettingsSection: noop,
        setTheme: noop,
      })
      const prHits = filterPaletteItems(items, 'pull request')
      expect(prHits.some((i) => i.id === 'cmd:checkout-pr')).toBe(true)
      const prevHits = filterPaletteItems(items, 'previous worktree')
      const prevItem = prevHits.find((i) => i.id === 'cmd:previous-worktree')
      expect(prevItem?.shortcut).toBe('⇧⌘L')
      if (locale === 'zh-Hans') {
        expect(
          filterPaletteItems(items, '检出').some(
            (i) => i.id === 'cmd:checkout-pr',
          ),
        ).toBe(true)
      }
    }
  })
})
