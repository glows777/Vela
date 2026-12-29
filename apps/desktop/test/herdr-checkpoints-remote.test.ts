import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrCheckpointStore } from '../src/main/herdr/checkpoints.ts'
import type { RemoteCheckpointExecFn } from '../src/main/herdr/checkpoints-remote.ts'
import { WorkspaceContainmentError } from '../src/main/herdr/workspace-path-guard.ts'
import type { HerdrExecOptions, HerdrExecResult } from '../src/shared/herdr.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()
}

function createGitRepo(prefix = 'vela-remote-cp-repo-'): string {
  const repo = makeTempDir(prefix)
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'app.ts'), 'const a = 1\nconst b = 2\n', 'utf8')
  writeFileSync(join(repo, 'keep.txt'), 'original keep\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])
  return repo
}

function createRealPythonMachineExec(remoteHome: string): {
  machineExec: RemoteCheckpointExecFn
  calls: HerdrExecOptions[]
} {
  const calls: HerdrExecOptions[] = []
  const machineExec: RemoteCheckpointExecFn = (opts) => {
    calls.push(opts)
    return new Promise<HerdrExecResult>((resolvePromise, reject) => {
      const argv = opts.argv ?? []
      if (argv.length === 0) {
        reject(new Error('machineExec requires argv (no shell interpolation)'))
        return
      }
      const started = Date.now()
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd: opts.cwd,
        env: {
          ...process.env,
          ...(opts.env ?? {}),
          HOME: remoteHome,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let timedOut = false
      const timer =
        opts.timeout && opts.timeout > 0
          ? setTimeout(() => {
              timedOut = true
              child.kill('SIGKILL')
            }, opts.timeout * 1000)
          : null

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
      child.on('error', (err) => {
        if (timer) clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code, signal) => {
        if (timer) clearTimeout(timer)
        const stdoutBytes = Buffer.concat(stdoutChunks)
        const stderrBytes = Buffer.concat(stderrChunks)
        resolvePromise({
          stdout: stdoutBytes.toString('utf8'),
          stderr: stderrBytes.toString('utf8'),
          stdoutBytes,
          stderrBytes,
          stdoutBase64: stdoutBytes.toString('base64'),
          stderrBase64: stderrBytes.toString('base64'),
          code,
          signal: signal ? 9 : null,
          truncated: false,
          timed_out: timedOut,
          ms: Date.now() - started,
        })
      })
      if (opts.input !== undefined) {
        child.stdin.write(opts.input)
      }
      child.stdin.end()
    })
  }
  return { machineExec, calls }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Remote shadow-git checkpoints (real python3 + git)', () => {
  test('probe_list is read-only with zero side effects and caches non-git negative probes for 60s', async () => {
    const remoteHome = makeTempDir('vela-remote-cp-home-')
    const localBase = makeTempDir('vela-remote-cp-local-')
    const nonGit = makeTempDir('vela-remote-cp-nongit-')
    const repo = createGitRepo()

    let clock = 1_700_000_000_000
    const { machineExec, calls } = createRealPythonMachineExec(remoteHome)
    const store = new HerdrCheckpointStore({
      baseDir: localBase,
      machineExec,
      now: () => clock,
    })

    // Non-git dir returns isGitRepo: false and creates zero shadow directories.
    const nonGitRes = await store.listWithGitProbe(nonGit, {
      machine: 'devbox',
    })
    expect(nonGitRes).toEqual({ isGitRepo: false, checkpoints: [] })
    expect(existsSync(join(remoteHome, '.vela'))).toBe(false)
    expect(calls.length).toBe(1)
    expect(calls[0]!.argv?.[0]).toBe('python3')
    expect(calls[0]!.line).toBeUndefined()

    // Second probe within 60s hits negative cache (0 extra SSH execs).
    clock += 10_000
    const nonGitCached = await store.listWithGitProbe(nonGit, {
      machine: 'devbox',
    })
    expect(nonGitCached).toEqual({ isGitRepo: false, checkpoints: [] })
    expect(calls.length).toBe(1)

    // After 60s TTL expires, re-probes cleanly.
    clock += 55_000
    const nonGitRetry = await store.listWithGitProbe(nonGit, {
      machine: 'devbox',
    })
    expect(nonGitRetry).toEqual({ isGitRepo: false, checkpoints: [] })
    expect(calls.length).toBe(2)

    // Git repo before any snapshot returns isGitRepo: true, checkpoints: [] with ZERO shadow dir created.
    const gitBefore = await store.listWithGitProbe(repo, { machine: 'devbox' })
    expect(gitBefore).toEqual({ isGitRepo: true, checkpoints: [] })
    expect(existsSync(join(remoteHome, '.vela'))).toBe(false)
  })

  test('snapshot, coalescing, big-file exclude dedup, previewRestore, and restore preserve user git index', async () => {
    const remoteHome = makeTempDir('vela-remote-cp-home-')
    const localBase = makeTempDir('vela-remote-cp-local-')
    const repo = createGitRepo()

    let clock = 1_700_000_000_000
    const { machineExec, calls } = createRealPythonMachineExec(remoteHome)
    const store = new HerdrCheckpointStore({
      baseDir: localBase,
      machineExec,
      now: () => clock,
    })

    // Stage an unrelated file in the user's own git index and place an untracked >8 MiB file.
    writeFileSync(join(repo, 'staged.txt'), 'user staged content\n', 'utf8')
    git(repo, ['add', 'staged.txt'])
    const headBefore = git(repo, ['rev-parse', 'HEAD'])
    writeFileSync(join(repo, 'huge.bin'), Buffer.alloc(8 * 1024 * 1024 + 64, 1))

    const cp1 = await store.snapshot(repo, { machine: 'devbox' })
    expect(cp1).not.toBeNull()
    expect(cp1!.tree).toMatch(/^[0-9a-f]{40,64}$/)
    const execsAfterCp1 = calls.length

    // Coalescing within 1500ms reuses in-flight/recent snapshot without an extra SSH RTT.
    clock += 500
    const cpCoalesced = await store.snapshot(repo, { machine: 'devbox' })
    expect(cpCoalesced).toEqual(cp1)
    expect(calls.length).toBe(execsAfterCp1)

    // `force: true` bypasses coalescing; repeated snapshots do NOT duplicate `info/exclude` entries.
    clock += 100
    const cpForced = await store.snapshot(repo, {
      force: true,
      machine: 'devbox',
    })
    expect(cpForced).not.toBeNull()
    expect(calls.length).toBe(execsAfterCp1 + 1)

    const digest = createHash('sha256').update(repo).digest('hex').slice(0, 20)
    const excludePath = join(
      remoteHome,
      '.vela',
      'rewind-shadows',
      digest,
      'info',
      'exclude',
    )
    const excludeLines = readFileSync(excludePath, 'utf8')
      .split('\n')
      .filter((line) => line === '/huge.bin')
    expect(excludeLines.length).toBe(1)

    // Mutate workspace: modified, added (deleted on disk -> added by restore), deleted (created on disk -> deleted by restore), binary, and >256 KiB text file.
    clock += 5_000
    writeFileSync(
      join(repo, 'app.ts'),
      'const a = 1\nconst b = 99\nconst c = 3\n',
      'utf8',
    )
    writeFileSync(join(repo, 'created.ts'), 'export const created = true\n')
    rmSync(join(repo, 'keep.txt'))
    writeFileSync(join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
    writeFileSync(
      join(repo, 'large.txt'),
      `${'x'.repeat(270 * 1024)}\n`,
      'utf8',
    )

    const probed = await store.listWithGitProbe(repo, { machine: 'devbox' })
    expect(probed.isGitRepo).toBe(true)
    expect(probed.checkpoints.length).toBe(2)

    const preview = await store.previewRestore(repo, cp1!.tree, {
      machine: 'devbox',
    })
    expect(preview.available).toBe(true)
    expect(preview.source).toBe('git-shadow')
    expect(preview.filesChanged).toBe(5)

    const byPath = new Map(preview.files.map((f) => [f.path, f]))
    expect(byPath.get('app.ts')?.status).toBe('modified')
    expect(byPath.get('app.ts')?.rows.some((r) => r.op === 'remove')).toBe(true)
    expect(byPath.get('app.ts')?.rows.some((r) => r.op === 'add')).toBe(true)
    expect(byPath.get('created.ts')?.status).toBe('deleted')
    expect(byPath.get('keep.txt')?.status).toBe('added')
    expect(byPath.get('bin.dat')?.binary).toBe(true)
    expect(byPath.get('bin.dat')?.rows).toEqual([])
    expect(byPath.get('large.txt')?.truncated).toBe(true)

    // Restore back to cp1: records logged pre-restore safety backup snapshot and restores files cleanly.
    clock += 5_000
    const restored = await store.restore(repo, cp1!.tree, {
      machine: 'devbox',
    })
    expect(restored.filesChanged).toBe(5)
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'const a = 1\nconst b = 2\n',
    )
    expect(readFileSync(join(repo, 'keep.txt'), 'utf8')).toBe('original keep\n')
    expect(existsSync(join(repo, 'created.ts'))).toBe(false)
    expect(existsSync(join(repo, 'bin.dat'))).toBe(false)
    expect(existsSync(join(repo, 'large.txt'))).toBe(false)
    // Excluded >8 MiB untracked file remains untouched on disk.
    expect(existsSync(join(repo, 'huge.bin'))).toBe(true)

    // Pre-restore safety snapshot is logged and restores mutated state when restored back.
    const logged = await store.list(repo, { machine: 'devbox' })
    expect(logged.at(-1)?.tree).toBe(restored.before.tree)

    // Previewing against identical tree reports 0 files changed.
    const samePreview = await store.previewRestore(repo, cp1!.tree, {
      machine: 'devbox',
    })
    expect(samePreview).toEqual({
      available: true,
      source: 'git-shadow',
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      files: [],
    })

    // Restore clears `recent` coalescing cache so an immediate snapshot executes fresh.
    const execsBeforeSnap = calls.length
    const postRestoreSnap = await store.snapshot(repo, { machine: 'devbox' })
    expect(postRestoreSnap).not.toBeNull()
    expect(calls.length).toBe(execsBeforeSnap + 1)

    // User's own git HEAD and staged index were never touched.
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('staged.txt')
  })

  test('rejects 120000 symlink in tree, planted workspace symlinks, invalid hash, and symlinked shadow store', async () => {
    const outer = makeTempDir('vela-remote-cp-sec-')
    const remoteHome = join(outer, 'home')
    const localBase = join(outer, 'local')
    const repo = join(outer, 'repo')
    const secret = join(outer, 'secret.txt')
    mkdirSync(remoteHome, { recursive: true })
    mkdirSync(localBase, { recursive: true })
    mkdirSync(join(repo, 'sub'), { recursive: true })
    writeFileSync(secret, 'TOP_SECRET', 'utf8')
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
    writeFileSync(join(repo, 'sub', 'item.ts'), 'export const i = 1\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'init'])

    let clock = 1_700_000_000_000
    const { machineExec, calls } = createRealPythonMachineExec(remoteHome)
    const store = new HerdrCheckpointStore({
      baseDir: localBase,
      machineExec,
      now: () => clock,
    })

    // Invalid tree hash is rejected immediately on host without SSH exec.
    const beforeCalls = calls.length
    const badPreview = await store.previewRestore(repo, 'not-a-hash;rm -rf /', {
      machine: 'devbox',
    })
    expect(badPreview.available).toBe(false)
    expect(badPreview.error).toContain('Invalid checkpoint tree hash')
    await expect(
      store.restore(repo, 'not-a-hash', { machine: 'devbox' }),
    ).rejects.toThrow('Invalid checkpoint tree hash')
    expect(calls.length).toBe(beforeCalls)

    // 1. Clean snapshot first, then plant a symlink in workspace before preview/restore.
    const cleanCp = await store.snapshot(repo, {
      force: true,
      machine: 'devbox',
    })
    expect(cleanCp).not.toBeNull()

    clock += 5_000
    rmSync(join(repo, 'app.ts'))
    symlinkSync(secret, join(repo, 'app.ts'))
    await expect(
      store.previewRestore(repo, cleanCp!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    await expect(
      store.restore(repo, cleanCp!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    expect(readFileSync(secret, 'utf8')).toBe('TOP_SECRET')

    // Restore app.ts cleanly, then plant a symlinked parent directory `sub`.
    rmSync(join(repo, 'app.ts'))
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
    rmSync(join(repo, 'sub'), { recursive: true, force: true })
    symlinkSync(outer, join(repo, 'sub'))
    await expect(
      store.restore(repo, cleanCp!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    expect(readFileSync(secret, 'utf8')).toBe('TOP_SECRET')
    rmSync(join(repo, 'sub'))
    mkdirSync(join(repo, 'sub'), { recursive: true })
    writeFileSync(join(repo, 'sub', 'item.ts'), 'export const i = 1\n', 'utf8')

    // 2. Snapshot containing >20 normal files plus a mode 120000 symlink sorted past slice 20.
    for (let i = 0; i < 24; i++) {
      writeFileSync(
        join(repo, `file-${String(i).padStart(2, '0')}.txt`),
        `v1-${i}\n`,
        'utf8',
      )
    }
    const linkPath = join(repo, 'z-escape-link')
    symlinkSync(secret, linkPath)
    clock += 5_000
    const symlinkCp = await store.snapshot(repo, {
      force: true,
      machine: 'devbox',
    })
    expect(symlinkCp).not.toBeNull()

    rmSync(linkPath)
    for (let i = 0; i < 24; i++) {
      writeFileSync(
        join(repo, `file-${String(i).padStart(2, '0')}.txt`),
        `v2-${i}\n`,
        'utf8',
      )
    }
    clock += 5_000
    await expect(
      store.previewRestore(repo, symlinkCp!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    await expect(
      store.restore(repo, symlinkCp!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    expect(existsSync(linkPath)).toBe(false)

    // 3. Symlinked ~/.vela/rewind-shadows is rejected with WorkspaceContainmentError.
    const symlinkedHome = join(outer, 'evil-home')
    const decoyDir = join(outer, 'decoy')
    mkdirSync(join(symlinkedHome, '.vela'), { recursive: true })
    mkdirSync(decoyDir, { recursive: true })
    symlinkSync(decoyDir, join(symlinkedHome, '.vela', 'rewind-shadows'))
    const { machineExec: evilExec } = createRealPythonMachineExec(symlinkedHome)
    const evilStore = new HerdrCheckpointStore({
      baseDir: localBase,
      machineExec: evilExec,
    })
    await expect(
      evilStore.listWithGitProbe(repo, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    await expect(
      evilStore.snapshot(repo, { force: true, machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
  })

  test('enforces shadow info/hardlink guards, rejects newline exclude injection, 160000 gitlink, control-char paths, and bad machine names', async () => {
    const outer = makeTempDir('vela-remote-cp-hardening-')
    const remoteHome = join(outer, 'home')
    const localBase = join(outer, 'local')
    const repo = join(outer, 'repo')
    const outsideTarget = join(outer, 'outside-target.txt')
    mkdirSync(remoteHome, { recursive: true })
    mkdirSync(localBase, { recursive: true })
    mkdirSync(repo, { recursive: true })
    writeFileSync(outsideTarget, 'ORIGINAL_OUTSIDE\n', 'utf8')
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'init'])

    let clock = 1_700_000_000_000
    const { machineExec, calls } = createRealPythonMachineExec(remoteHome)
    const store = new HerdrCheckpointStore({
      baseDir: localBase,
      machineExec,
      now: () => clock,
    })

    // 1. Invalid machine names fail loudly BEFORE invoking machineExec.
    for (const badMachine of ['devbox;id', '-bad', '../evil', 'box\nname']) {
      const before = calls.length
      await expect(
        store.listWithGitProbe(repo, { machine: badMachine }),
      ).rejects.toThrow(TypeError)
      await expect(
        store.snapshot(repo, { force: true, machine: badMachine }),
      ).rejects.toThrow(TypeError)
      await expect(
        store.previewRestore(repo, 'a'.repeat(40), { machine: badMachine }),
      ).rejects.toThrow(TypeError)
      await expect(
        store.restore(repo, 'a'.repeat(40), { machine: badMachine }),
      ).rejects.toThrow(TypeError)
      expect(calls.length).toBe(before)
    }

    // 2. Shadow directory is created with 0o700 permissions.
    const cp1 = await store.snapshot(repo, { force: true, machine: 'devbox' })
    expect(cp1).not.toBeNull()
    const digest = createHash('sha256').update(repo).digest('hex').slice(0, 20)
    const shadowDir = join(remoteHome, '.vela', 'rewind-shadows', digest)
    expect(statSync(shadowDir).mode & 0o777).toBe(0o700)

    // 3. Newline in >8 MiB untracked filename does NOT inject rules into info/exclude.
    const nlFile = join(repo, 'big\n!*.ts\n.bin')
    writeFileSync(nlFile, Buffer.alloc(8 * 1024 * 1024 + 32, 2))
    clock += 5_000
    const cpNl = await store.snapshot(repo, { force: true, machine: 'devbox' })
    expect(cpNl).not.toBeNull()
    const excludeContent = readFileSync(
      join(shadowDir, 'info', 'exclude'),
      'utf8',
    )
    expect(excludeContent).not.toContain('!*.ts')
    // Diffing against cp1 sees the newline filename in the tree and rejects it strictly!
    await expect(
      store.previewRestore(repo, cp1!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    rmSync(nlFile)

    // 4. Mode 160000 gitlink (submodule) in checkpoint tree is strictly rejected on preview & restore.
    const subRepo = join(repo, 'nested-sub')
    mkdirSync(subRepo, { recursive: true })
    git(subRepo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(subRepo, 'a.txt'), 'sub\n', 'utf8')
    git(subRepo, ['add', '.'])
    git(subRepo, ['commit', '-q', '-m', 'sub init'])
    const subHead = git(subRepo, ['rev-parse', 'HEAD'])
    // Add gitlink entry directly into shadow index to produce a tree containing mode 160000.
    execFileSync(
      'git',
      ['update-index', '--add', '--cacheinfo', `160000,${subHead},nested-sub`],
      {
        cwd: repo,
        env: {
          ...process.env,
          GIT_DIR: shadowDir,
          GIT_WORK_TREE: repo,
          GIT_INDEX_FILE: join(shadowDir, 'index'),
        },
      },
    )
    const gitlinkTree = execFileSync('git', ['write-tree'], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_DIR: shadowDir,
        GIT_WORK_TREE: repo,
        GIT_INDEX_FILE: join(shadowDir, 'index'),
      },
      encoding: 'utf8',
    }).trim()
    rmSync(subRepo, { recursive: true, force: true })
    clock += 5_000
    await expect(
      store.previewRestore(repo, gitlinkTree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    await expect(
      store.restore(repo, gitlinkTree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)

    // 5. Hardlinked vela-checkpoints.jsonl is rejected on read & append without modifying target.
    const cpLogPath = join(shadowDir, 'vela-checkpoints.jsonl')
    rmSync(cpLogPath)
    linkSync(outsideTarget, cpLogPath)
    await expect(
      store.listWithGitProbe(repo, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    await expect(
      store.snapshot(repo, { force: true, machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_OUTSIDE\n')
    rmSync(cpLogPath)

    // 6. Hardlinked <shadow>/info/exclude and symlinked <shadow>/info dir are rejected.
    writeFileSync(
      join(repo, 'huge2.bin'),
      Buffer.alloc(8 * 1024 * 1024 + 32, 3),
    )
    const excludeFile = join(shadowDir, 'info', 'exclude')
    rmSync(excludeFile)
    linkSync(outsideTarget, excludeFile)
    await expect(
      store.snapshot(repo, { force: true, machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_OUTSIDE\n')

    const decoyInfoDir = join(outer, 'decoy-info')
    mkdirSync(decoyInfoDir, { recursive: true })
    rmSync(join(shadowDir, 'info'), { recursive: true, force: true })
    symlinkSync(decoyInfoDir, join(shadowDir, 'info'))
    await expect(
      store.snapshot(repo, { force: true, machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
  })

  test('allows validated file <-> directory transitions on preview & restore, preserves workspace umask, and rejects symlink/unremoved files inside replaced dirs', async () => {
    const outer = makeTempDir('vela-remote-cp-filedir-')
    const remoteHome = join(outer, 'home')
    const localBase = join(outer, 'local')
    const repo = join(outer, 'repo')
    const outside = join(outer, 'outside.txt')
    mkdirSync(remoteHome, { recursive: true })
    mkdirSync(localBase, { recursive: true })
    mkdirSync(repo, { recursive: true })
    writeFileSync(outside, 'OUTSIDE\n', 'utf8')

    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n', 'utf8')
    writeFileSync(join(repo, 'foo'), 'original file foo\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'init'])

    let clock = 1_700_000_000_000
    const { machineExec } = createRealPythonMachineExec(remoteHome)
    const store = new HerdrCheckpointStore({
      baseDir: localBase,
      machineExec,
      now: () => clock,
    })

    const cpFile = await store.snapshot(repo, {
      force: true,
      machine: 'devbox',
    })
    expect(cpFile).not.toBeNull()

    // 1. Agent replaces file `foo` with directory `foo/bar.ts`.
    rmSync(join(repo, 'foo'))
    mkdirSync(join(repo, 'foo'), { recursive: true })
    writeFileSync(join(repo, 'foo', 'bar.ts'), 'export const bar = 1\n', 'utf8')
    clock += 5_000
    const cpDir = await store.snapshot(repo, { force: true, machine: 'devbox' })
    expect(cpDir).not.toBeNull()

    // Preview and restore back to file `foo` succeed cleanly.
    const prevToFile = await store.previewRestore(repo, cpFile!.tree, {
      machine: 'devbox',
    })
    expect(prevToFile.available).toBe(true)
    expect(prevToFile.filesChanged).toBe(2)

    clock += 5_000
    const restoredFile = await store.restore(repo, cpFile!.tree, {
      machine: 'devbox',
    })
    expect(restoredFile.filesChanged).toBe(2)
    expect(statSync(join(repo, 'foo')).isFile()).toBe(true)
    expect(readFileSync(join(repo, 'foo'), 'utf8')).toBe('original file foo\n')
    // Scoped umask around ensure_shadow preserves normal workspace permissions (not 0o600).
    expect(statSync(join(repo, 'foo')).mode & 0o044).not.toBe(0)

    // 2. Preview and restore in the reverse direction (`foo` file -> `foo/bar.ts` directory) succeed cleanly.
    const prevToDir = await store.previewRestore(repo, cpDir!.tree, {
      machine: 'devbox',
    })
    expect(prevToDir.available).toBe(true)
    expect(prevToDir.filesChanged).toBe(2)

    clock += 5_000
    const restoredDir = await store.restore(repo, cpDir!.tree, {
      machine: 'devbox',
    })
    expect(restoredDir.filesChanged).toBe(2)
    expect(readFileSync(join(repo, 'foo', 'bar.ts'), 'utf8')).toBe(
      'export const bar = 1\n',
    )

    // 3. Guardrails still reject an unremoved gitignored file or symlink inside `foo/` when restoring `foo` as a file!
    writeFileSync(join(repo, 'foo', 'ignored.txt'), 'keep me\n', 'utf8')
    clock += 5_000
    await expect(
      store.restore(repo, cpFile!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    rmSync(join(repo, 'foo', 'ignored.txt'))

    symlinkSync(outside, join(repo, 'foo', 'evil-link'))
    clock += 5_000
    await expect(
      store.restore(repo, cpFile!.tree, { machine: 'devbox' }),
    ).rejects.toThrow(WorkspaceContainmentError)
    expect(readFileSync(outside, 'utf8')).toBe('OUTSIDE\n')
  })
})
