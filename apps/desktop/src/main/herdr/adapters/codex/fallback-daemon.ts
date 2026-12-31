/** Corroborate a shared Codex app-server's writable locks with terminal-specific metadata. */
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join, posix } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  asRecord,
  isValidPid,
  readLocalFileNoFollow,
} from '../../parsers/normalize.ts'
import type { TranscriptIO } from '../../parsers/types.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from '../../safe-fs.ts'
import { isZstdTranscriptPath } from '../../transcript-store/addressing.ts'
import {
  type CodexOpenFd,
  type CodexOpenSession,
  type CodexTerminalHint,
  type DaemonThread,
  matchCodexLockEntry,
  matchRolloutPath,
  type SelectCodexSessionOptions,
  selectDaemonThread,
} from './fallback-select.ts'

export type RemoteProbe = Extract<
  SelectCodexSessionOptions,
  { local: false }
> & {
  on: string
  io: Pick<TranscriptIO, 'exec'>
}
export type ProbeLocation =
  | Extract<SelectCodexSessionOptions, { local: true }>
  | RemoteProbe
const PID_FILES = ['app-server.pid', 'daemon.pid']
const PID_LIMIT = 4096
const MAX_LOCKS = 128
const INDEX_BYTES = 512 * 1024
const HEAD_BYTES = 64 * 1024
// Thread titles can be whole prompts; matching needs a prefix, not megabytes over io.exec.
const TITLE_CHARS = 1024

// A symlinked .codex or sessions directory must not redirect reads outside canonical $HOME/.codex.
const REMOTE_FILES = `
import json, os, stat, sys
home = os.path.realpath(sys.argv[1])
root = os.path.join(home, '.codex')
canonical_root = os.path.realpath(root)
sessions = os.path.join(root, 'sessions')
if not canonical_root.startswith(home + '/') or (
        os.path.lexists(sessions) and not os.path.realpath(sessions).startswith(canonical_root + '/')):
    sys.exit(43)
def regular(p):
    s = os.lstat(p)
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or os.path.realpath(p) != p:
        sys.exit(43)
    return s
def read(p, limit, tail=False):
    s = regular(p)
    with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        if tail:
            f.seek(max(0, s.st_size - limit))
        return f.read(limit).decode("utf-8", "replace")
`

const REMOTE_PID =
  REMOTE_FILES +
  `
for name in sys.argv[2:]:
    path = os.path.join(root, 'app-server-daemon', name)
    if os.path.lexists(path):
        if not 0 < regular(path).st_size <= ${PID_LIMIT}:
            sys.exit(43)
        sys.stdout.write(read(path, ${PID_LIMIT + 1}))
        break
`

async function python(remote: RemoteProbe, script: string, ...args: string[]) {
  const res = await remote.io
    .exec({
      on: remote.on,
      argv: ['python3', '-I', '-c', script, remote.remoteHome, ...args],
      timeout: 3,
    })
    .catch(() => null)
  if (res?.code === 43 || res?.timedOut || res?.truncated)
    throw new Error('Unsafe or incomplete Codex daemon probe')
  return res?.code === 0 ? res.stdout : null
}

/** Canonical `$HOME/.codex`, rejecting a root or sessions directory that resolves elsewhere. */
function localCodexRoot(home: string): string {
  const canonicalHome = realpathSync(home)
  const root = realpathSync(join(home, '.codex'))
  if (!isStrictlyInside(canonicalHome, root))
    throw new Error(`Codex root resolves outside ${canonicalHome}: ${root}`)
  const sessions = join(home, '.codex', 'sessions')
  if (
    lstatSync(sessions, { throwIfNoEntry: false }) &&
    !isStrictlyInside(root, realpathSync(sessions))
  )
    throw new Error(`Codex sessions resolve outside ${root}: ${sessions}`)
  return root
}

function localPidFile(home: string): string | null {
  const dir = join(realpathSync(home), '.codex', 'app-server-daemon')
  for (const name of PID_FILES) {
    const path = join(dir, name)
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (!file) continue
    if (!file.isFile() || file.nlink !== 1 || realpathSync(path) !== path) {
      throw new Error(`Unsafe Codex daemon PID file: ${path}`)
    }
    const raw = readLocalFileNoFollow(path, PID_LIMIT)
    if (!raw)
      throw new Error(`Unreadable or oversized Codex daemon PID file: ${path}`)
    return raw
  }
  return null
}

export type AppServerPid =
  | { kind: 'none' }
  | { kind: 'pid'; pid: number }
  /** The probe could not run (e.g. remote python3 missing), so no PID can be excluded. */
  | { kind: 'unknown' }

/** Codex 0.180 also ships builds using daemon.pid alongside a separate daemon-updater.pid. */
export async function readAppServerPid(
  opts: ProbeLocation,
): Promise<AppServerPid> {
  const raw = opts.local
    ? localPidFile(opts.homeDir)
    : await python(opts, REMOTE_PID, ...PID_FILES)
  if (raw === null) return { kind: opts.local ? 'none' : 'unknown' }
  // The remote probe prints nothing only after finding no PID file.
  if (!raw) return { kind: 'none' }
  // Invalid records must not demote the managed child to a private wrapper child.
  if (Buffer.byteLength(raw) > PID_LIMIT)
    throw new Error('Oversized Codex daemon PID file')
  const pid = asRecord(JSON.parse(raw))?.pid
  if (!isValidPid(pid) || pid > 0x7fffffff)
    throw new Error('Invalid Codex daemon PID')
  return { kind: 'pid', pid }
}

type Lock = { id: string; lock: string; rollout?: string }
type Metadata = { title?: string; cwd?: string; rollout?: string }

function collectLocks(
  entries: readonly CodexOpenFd[],
  opts: SelectCodexSessionOptions,
) {
  const locks = new Map<string, Lock>()
  const rollouts = new Map<string, string>()
  for (const fd of entries) {
    if (!fd.writable) continue
    const lock = matchCodexLockEntry(fd, opts)
    if (lock) {
      locks.set(lock.sessionId, { id: lock.sessionId, lock: lock.path })
      continue
    }
    const file = matchRolloutPath(fd.path, opts)
    if (file) {
      const path = opts.local
        ? file.path
        : posix.join(opts.remoteHome, file.path)
      if (rollouts.has(file.sessionId) && rollouts.get(file.sessionId) !== path)
        return []
      rollouts.set(file.sessionId, path)
    }
  }
  if (locks.size > MAX_LOCKS) return []
  for (const lock of locks.values()) lock.rollout = rollouts.get(lock.id)
  return [...locks.values()]
}

function* records(text: string | null) {
  if (!text) return
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const record = asRecord(JSON.parse(line))
      if (record) yield record
    } catch {
      // A bounded head or tail can end in a partial record.
    }
  }
}

function stringField(value: unknown) {
  return typeof value === 'string' && value.length ? value : undefined
}

function titleField(value: unknown) {
  return stringField(value)?.slice(0, TITLE_CHARS)
}

function readThreadState(path: string, rows: Map<string, Metadata>): boolean {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file?.isFile() || file.nlink !== 1) return false
  let db: DatabaseSync | undefined
  try {
    if (realpathSync(path) !== path) return false
    db = new DatabaseSync(path, { readOnly: true })
    const query = db.prepare(
      `SELECT SUBSTR(title, 1, ${TITLE_CHARS}) AS title,cwd,rollout_path FROM threads WHERE id = ?`,
    )
    for (const [id, row] of rows) {
      const data = query.get(id)
      row.title = titleField(data?.title)
      row.cwd = stringField(data?.cwd)
      row.rollout = stringField(data?.rollout_path)
    }
    return true
  } catch {
    // A busy database or inaccessible WAL still leaves the index and open rollouts,
    // but an unreadable lock-only sibling could share this terminal's title.
    return false
  } finally {
    db?.close()
  }
}

function localMetadata(root: string, locks: Lock[]) {
  const rows = new Map<string, Metadata>(locks.map(({ id }) => [id, {}]))
  // Query only live lock IDs. A lock need not have an open JSONL descriptor after /resume.
  const state = readdirSync(root)
    .filter((name) => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0]
  const stateComplete = state ? readThreadState(join(root, state), rows) : true
  const index = readLocalBoundedNoFollow(
    join(root, 'session_index.jsonl'),
    INDEX_BYTES,
    { fromTail: true },
  )
  for (const record of records(index)) {
    const row = rows.get(String(record.id))
    const title = titleField(record.thread_name)
    if (row && title) row.title = title
  }
  return { rows, stateComplete }
}

function localThreads(
  locks: Lock[],
  opts: Extract<SelectCodexSessionOptions, { local: true }>,
): { threads: DaemonThread[]; metadataIncomplete: boolean } {
  const { rows, stateComplete } = localMetadata(
    localCodexRoot(opts.homeDir),
    locks,
  )
  const threads: DaemonThread[] = []
  for (const { id, lock, rollout } of locks) {
    // The lock can close after the descriptor snapshot.
    if (!lstatSync(lock, { throwIfNoEntry: false })) continue
    const row = rows.get(id)!
    const file = matchRolloutPath(rollout ?? row.rollout ?? '', opts)
    if ((rollout || row.rollout) && file?.sessionId !== id)
      return { threads: [], metadataIncomplete: !stateComplete }
    if (
      file &&
      !rollout &&
      !lstatSync(file.path, { throwIfNoEntry: false })?.isFile()
    )
      continue
    if (file && !isZstdTranscriptPath(file.path) && (!row.title || !row.cwd)) {
      for (const rec of records(
        readLocalBoundedNoFollow(file.path, HEAD_BYTES),
      )) {
        const payload = asRecord(rec.payload)
        if (rec.type === 'session_meta') row.cwd ??= stringField(payload?.cwd)
        if (rec.type === 'event_msg' && payload?.type === 'user_message')
          row.title ??= titleField(payload.message)
        if (row.title && row.cwd) break
      }
    }
    threads.push({
      sessionId: id,
      title: row.title,
      cwd: row.cwd,
      path: file?.path,
    })
  }
  return { threads, metadataIncomplete: !stateComplete }
}

// One bounded round trip. Never send rollout contents or whole prompts back to Desktop.
const REMOTE_THREADS =
  REMOTE_FILES +
  `
import re, sqlite3
from contextlib import closing
from pathlib import Path
rows = {r["id"]: r for r in json.loads(sys.argv[2])}
def title(value):
    return value[:${TITLE_CHARS}] if isinstance(value, str) else None
def lines(path, limit, tail=False):
    if os.path.exists(path):
        for line in read(path, limit, tail).splitlines():
            try:
                record = json.loads(line)
                if isinstance(record, dict):
                    yield record
            except ValueError:
                continue
states = [p for p in os.listdir(root) if re.fullmatch(r'state_[0-9]+[.]sqlite', p)]
state_complete = True
if states:
    path = os.path.join(root, max(states, key=lambda p: int(p[6:-7])))
    try:
        regular(path)
        uri = Path(path).as_uri() + '?mode=ro'
        with closing(sqlite3.connect(uri, uri=True, timeout=0.5)) as db:
            for key, row in rows.items():
                data = db.execute("SELECT SUBSTR(title, 1, ${TITLE_CHARS}),cwd,rollout_path FROM threads WHERE id = ?", (key,)).fetchone()
                if data:
                    row["title"], row["cwd"], rollout = data
                    row.setdefault("rollout", rollout)
    except (sqlite3.Error, FileNotFoundError):
        state_complete = False  # The session index and open rollout heads are independent of SQLite.
for entry in lines(os.path.join(root, 'session_index.jsonl'), ${INDEX_BYTES}, True):
    row = rows.get(entry.get("id"))
    if row and title(entry.get("thread_name")):
        row["title"] = title(entry["thread_name"])
for key, row in rows.items():
    try:
        regular(row.pop("lock"))
    except FileNotFoundError:
        rows[key] = None  # Preserve the position of each surviving lock.
        continue
    path = row.get("rollout")
    if not path:
        continue
    if not path.startswith(root + "/sessions/") or not re.fullmatch(
        r"rollout-.*-" + re.escape(key) + r"(_[0-9a-fA-F-]{36})?[.]jsonl([.]zst)?", os.path.basename(path)):
        sys.exit(43)
    regular(path)
    if not path.endswith(".zst") and (not row.get("title") or not row.get("cwd")):
        for rec in lines(path, ${HEAD_BYTES}):
            payload = rec.get("payload") or {}
            if rec.get("type") == "session_meta" and not row.get("cwd"):
                row["cwd"] = payload.get("cwd")
            if rec.get("type") == "event_msg" and payload.get("type") == "user_message" and not row.get("title"):
                row["title"] = title(payload.get("message"))
            if row.get("title") and row.get("cwd"):
                break
print(json.dumps({"complete": state_complete, "rows": list(rows.values())}))
`

async function remoteThreads(
  locks: Lock[],
  opts: RemoteProbe,
): Promise<{ threads: DaemonThread[]; metadataIncomplete: boolean }> {
  const raw = await python(opts, REMOTE_THREADS, JSON.stringify(locks))
  if (!raw) return { threads: [], metadataIncomplete: true }
  const parsed = asRecord(JSON.parse(raw))
  const result = parsed?.rows
  const metadataIncomplete = parsed?.complete !== true
  if (!Array.isArray(result) || result.length !== locks.length)
    return { threads: [], metadataIncomplete }
  const threads: DaemonThread[] = []
  for (const [i, lock] of locks.entries()) {
    if (result[i] === null) continue
    const row = asRecord(result[i])
    if (!row || row.id !== lock.id) return { threads: [], metadataIncomplete }
    const file = matchRolloutPath(stringField(row.rollout) ?? '', opts)
    if (row.rollout && file?.sessionId !== lock.id)
      return { threads: [], metadataIncomplete }
    threads.push({
      sessionId: lock.id,
      path: file?.path,
      title: titleField(row.title),
      cwd: stringField(row.cwd),
    })
  }
  return { threads, metadataIncomplete }
}

export async function findDaemonSession(
  entries: readonly CodexOpenFd[],
  opts: ProbeLocation,
  hint: CodexTerminalHint,
): Promise<CodexOpenSession | null> {
  const locks = collectLocks(entries, opts)
  if (!locks.length) return null
  const { threads, metadataIncomplete } = opts.local
    ? localThreads(locks, opts)
    : await remoteThreads(locks, opts)
  return selectDaemonThread(threads, hint, opts.local, metadataIncomplete)
}
