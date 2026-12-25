import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { clientEnv } from '../../../test/support/loopback.ts'
import * as fd from '../src/main/herdr/adapters/codex/fallback-fd.ts'
import { selectDaemonThread } from '../src/main/herdr/adapters/codex/fallback-select.ts'
import { codexAdapter } from '../src/main/herdr/adapters/codex/index.ts'
import type {
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'

const { findCodexOpenSession } = fd

function scratch() {
  const home = realpathSync(mkdtempSync('/tmp/vela-1178-'))
  const cwd = join(home, 'work')
  const root = join(home, '.codex')
  mkdirSync(join(home, 'tmp'))
  mkdirSync(cwd)
  mkdirSync(root)
  return {
    home,
    cwd,
    root,
    get pidFile() {
      const file = join(root, 'app-server-daemon/app-server.pid')
      return existsSync(file)
        ? file
        : join(root, 'app-server-daemon/daemon.pid')
    },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true })
      expect(existsSync(home)).toBe(false)
    },
  }
}

function localIO(homeDir: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    async readLocalFile() {
      throw new Error('Unexpected file read')
    },
    async readLines() {
      throw new Error('Unexpected readLines')
    },
    async exec() {
      throw new Error('Unexpected remote exec')
    },
  }
}

function bind(
  io: TranscriptIO,
  cwd: string,
  pid: number,
  title: string,
  created: number,
) {
  const argv = ['codex', '--no-alt-screen']
  return codexAdapter.resolveBinding({
    terminal: {
      address: String(pid),
      machine: null,
      cwd,
      argv,
      labels: {},
      title,
      created_ms: created,
      turn: 1,
      pid,
    },
    cwd,
    io,
    on: null,
    probePid: pid,
    argv,
    isLive: true,
    isGuiLaunch: false,
  })
}

function mockResponses() {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (!req.url.endsWith('/responses')) return Response.json({ data: [] })
      const marker = (await req.text()).match(/MARKER_[A-Z0-9_]+/)?.[0]
      const delta = `REPLY_${marker}`
      const id = crypto.randomUUID()
      const response = {
        id,
        object: 'response',
        status: 'in_progress',
        output: [],
      }
      const item = {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        status: 'in_progress',
        content: [],
      }
      const done = {
        ...item,
        status: 'completed',
        content: [{ type: 'output_text', text: delta, annotations: [] }],
      }
      const events = [
        { type: 'response.created', response },
        { type: 'response.output_item.added', item, output_index: 0 },
        {
          type: 'response.output_text.delta',
          delta,
          item_id: item.id,
          output_index: 0,
          content_index: 0,
        },
        { type: 'response.output_item.done', item: done, output_index: 0 },
        {
          type: 'response.completed',
          response: { ...response, status: 'completed', output: [done] },
        },
      ]
      const stream = events
        .map(
          (e, sequence_number) =>
            'event: ' +
            e.type +
            '\ndata: ' +
            JSON.stringify({ ...e, sequence_number }) +
            '\n\n',
        )
        .join('')
      return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })
}

async function until(
  check: () => boolean,
  describe: () => string,
  ms = 12_000,
) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(describe())
    await Bun.sleep(50)
  }
}

function createVtScreen(
  cols: number,
  rows: number,
  writeReply: (reply: string) => void,
) {
  const blankRow = () => Array<string>(cols).fill(' ')
  const grid: string[][] = Array.from({ length: rows }, blankRow)
  let row = 0
  let col = 0
  let savedRow = 0
  let savedCol = 0
  let title = ''
  let pending = ''

  const clampRow = (r: number) => Math.max(0, Math.min(rows - 1, r))
  const clampCol = (c: number) => Math.max(0, Math.min(cols - 1, c))
  const scrollUp = (count = 1) => {
    for (let i = 0; i < count; i++) {
      grid.shift()
      grid.push(blankRow())
    }
  }
  const clearAll = () => {
    for (let r = 0; r < rows; r++) grid[r] = blankRow()
  }

  const handleCsi = (paramsStr: string, final: string) => {
    const priv =
      paramsStr.startsWith('?') || paramsStr.startsWith('>')
        ? paramsStr[0]!
        : ''
    const nums = (priv ? paramsStr.slice(1) : paramsStr)
      .split(';')
      .map((s) => (s ? Number.parseInt(s, 10) : 0))
    const p1 = nums[0] || 0
    const p2 = nums[1] || 0
    if (priv === '?') {
      if (final === '6' || (final === 'n' && p1 === 6)) {
        writeReply(`\x1b[?${row + 1};${col + 1}R`)
      } else if (final === 'u') {
        writeReply('\x1b[?0u')
      } else if ((final === 'h' || final === 'l') && p1 === 1049) {
        clearAll()
        row = 0
        col = 0
      }
      return
    }
    if (priv === '>') return
    switch (final) {
      case 'A':
        row = clampRow(row - (p1 || 1))
        break
      case 'B':
        row = clampRow(row + (p1 || 1))
        break
      case 'C':
        col = clampCol(col + (p1 || 1))
        break
      case 'D':
        col = clampCol(col - (p1 || 1))
        break
      case 'E':
        row = clampRow(row + (p1 || 1))
        col = 0
        break
      case 'F':
        row = clampRow(row - (p1 || 1))
        col = 0
        break
      case 'G':
        col = clampCol((p1 || 1) - 1)
        break
      case 'd':
        row = clampRow((p1 || 1) - 1)
        break
      case 'H':
      case 'f':
        row = clampRow((p1 || 1) - 1)
        col = clampCol((p2 || 1) - 1)
        break
      case 'J':
        if (p1 === 2 || p1 === 3) {
          clearAll()
        } else if (p1 === 0) {
          for (let c = col; c < cols; c++) grid[row]![c] = ' '
          for (let r = row + 1; r < rows; r++) grid[r] = blankRow()
        } else if (p1 === 1) {
          for (let r = 0; r < row; r++) grid[r] = blankRow()
          for (let c = 0; c <= col; c++) grid[row]![c] = ' '
        }
        break
      case 'K':
        if (p1 === 0) {
          for (let c = col; c < cols; c++) grid[row]![c] = ' '
        } else if (p1 === 1) {
          for (let c = 0; c <= col; c++) grid[row]![c] = ' '
        } else if (p1 === 2) {
          grid[row] = blankRow()
        }
        break
      case 'X': {
        const n = Math.min(cols - col, p1 || 1)
        for (let c = col; c < col + n; c++) grid[row]![c] = ' '
        break
      }
      case 'P': {
        const n = Math.min(cols - col, p1 || 1)
        grid[row]!.splice(col, n)
        while (grid[row]!.length < cols) grid[row]!.push(' ')
        break
      }
      case '@': {
        const n = Math.min(cols - col, p1 || 1)
        grid[row]!.splice(col, 0, ...Array<string>(n).fill(' '))
        grid[row]!.length = cols
        break
      }
      case 'S':
        scrollUp(p1 || 1)
        break
      case 's':
        savedRow = row
        savedCol = col
        break
      case 'u':
        row = savedRow
        col = savedCol
        break
      case 'n':
        if (p1 === 6) writeReply(`\x1b[${row + 1};${col + 1}R`)
        break
      case 'c':
        if (p1 === 0) writeReply('\x1b[?62;22c')
        break
      default:
        break
    }
  }

  return {
    feed(chunk: Uint8Array | string) {
      const s =
        pending +
        (typeof chunk === 'string'
          ? chunk
          : Buffer.from(chunk).toString('utf8'))
      pending = ''
      let i = 0
      while (i < s.length) {
        const ch = s[i]!
        if (ch === '\x1b') {
          if (i + 1 >= s.length) {
            pending = s.slice(i)
            break
          }
          const next = s[i + 1]!
          if (next === '[') {
            let j = i + 2
            while (
              j < s.length &&
              (s.charCodeAt(j) < 0x40 || s.charCodeAt(j) > 0x7e)
            ) {
              j++
            }
            if (j >= s.length) {
              pending = s.slice(i)
              break
            }
            handleCsi(s.slice(i + 2, j), s[j]!)
            i = j + 1
            continue
          }
          if (next === ']') {
            let j = i + 2
            let end = -1
            let step = 1
            while (j < s.length) {
              if (s[j] === '\x07') {
                end = j
                step = 1
                break
              }
              if (s[j] === '\x1b' && j + 1 < s.length && s[j + 1] === '\\') {
                end = j
                step = 2
                break
              }
              j++
            }
            if (end < 0) {
              pending = s.slice(i)
              break
            }
            const body = s.slice(i + 2, end)
            if (body.startsWith('0;') || body.startsWith('2;')) {
              title = body.slice(2)
            } else if (body === '10;?') {
              writeReply('\x1b]10;rgb:ffff/ffff/ffff\x07')
            } else if (body === '11;?') {
              writeReply('\x1b]11;rgb:0000/0000/0000\x07')
            }
            i = end + step
            continue
          }
          if (next === '7') {
            savedRow = row
            savedCol = col
            i += 2
            continue
          }
          if (next === '8') {
            row = savedRow
            col = savedCol
            i += 2
            continue
          }
          if (next === '(' || next === ')') {
            if (i + 2 >= s.length) {
              pending = s.slice(i)
              break
            }
            i += 3
            continue
          }
          i += 2
          continue
        }
        if (ch === '\r') {
          col = 0
          i++
          continue
        }
        if (ch === '\n') {
          if (row >= rows - 1) scrollUp(1)
          else row++
          i++
          continue
        }
        if (ch === '\b') {
          col = Math.max(0, col - 1)
          i++
          continue
        }
        const cp = s.codePointAt(i)!
        const step = cp > 0xffff ? 2 : 1
        if (cp >= 0x20) {
          if (col >= cols) {
            col = 0
            if (row >= rows - 1) scrollUp(1)
            else row++
          }
          grid[row]![col] = s.slice(i, i + step)
          col++
        }
        i += step
      }
    },
    getTitle: () => title,
    getText: () => grid.map((line) => line.join('').trimEnd()).join('\n'),
  }
}

function launch(
  binary: string,
  dir: ReturnType<typeof scratch>,
  marker: string,
) {
  const size = { cols: 110, rows: 36 }
  let ptyRef: ReturnType<typeof Bun.spawn>['terminal'] | undefined
  const screen = createVtScreen(size.cols, size.rows, (reply) => {
    ptyRef?.write(reply)
  })
  const created = Date.now()
  const child = Bun.spawn([binary, '--no-alt-screen', `Say ${marker}`], {
    cwd: dir.cwd,
    env: {
      ...clientEnv(join(dir.home, 'tmp')),
      HOME: dir.home,
      CODEX_HOME: dir.root,
      TERM: 'xterm-256color',
      LANG: 'en_US.UTF-8',
    },
    terminal: {
      ...size,
      data(_pty, data) {
        screen.feed(data)
      },
    },
  })
  const pty = child.terminal!
  ptyRef = pty
  const text = () => screen.getText()
  const wait = (check: (title: string, screen: string) => boolean) =>
    until(
      () => check(screen.getTitle(), text()),
      () =>
        JSON.stringify({
          marker,
          title: screen.getTitle(),
          exit: child.exitCode,
          text: text(),
        }),
      45_000,
    )
  return {
    async send(value: string) {
      pty.write(value)
      await until(
        () => text().includes(value),
        () => text(),
        3000,
      )
      pty.write('\r')
    },
    wait,
    ready: (name = marker) =>
      wait(
        (title, screen) =>
          title.includes(name.slice(0, 24)) &&
          screen.includes(`REPLY_${name}`) &&
          screen.includes('Worked for'),
      ),
    async resolve(name = marker) {
      expect(child.exitCode).toBeNull()
      const result = await bind(
        localIO(dir.home),
        dir.cwd,
        child.pid,
        screen.getTitle(),
        created,
      )
      if (result?.kind !== 'file')
        throw new Error(
          `Missing live binding for ${name}: ${JSON.stringify(result)}`,
        )
      expect(result.path).toContain(result.sessionId)
      const transcript = readFileSync(result.path, 'utf8')
      expect(transcript.includes(`Say ${name}`)).toBe(true)
      expect(transcript.includes(`REPLY_${name}`)).toBe(true)
      return result
    },
    async close() {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
      pty.close()
    },
  }
}

function scratchProcesses(root: string) {
  const ps = Bun.spawnSync(['ps', '-axww', '-o', 'pid=,command='])
  if (ps.exitCode !== 0) throw new Error(ps.stderr.toString())
  const rows = ps.stdout
    .toString()
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
  return rows
    .filter((row) => row[1]?.startsWith(`${root}/`))
    .map((row) => ({
      pid: Number(row[0]),
      managed: row.includes('--managed-daemon'),
    }))
}

function daemonPid(file: string): number {
  const { pid } = JSON.parse(readFileSync(file, 'utf8'))
  if (!Number.isSafeInteger(pid) || pid <= 1)
    throw new Error('Invalid scratch daemon pid')
  return pid
}

function signalDaemon(pid: number, signal: 0 | 'SIGKILL') {
  try {
    process.kill(pid, signal)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw err
  }
}

const binary = Bun.which('codex')

test.skipIf(!binary)(
  'installed Codex PTYs bind independent rollouts on one managed daemon',
  async () => {
    using dir = scratch()
    const server = mockResponses()
    const panes: ReturnType<typeof launch>[] = []
    try {
      writeFileSync(
        join(dir.root, 'config.toml'),
        `model_provider="mock"
model="gpt-5.4"
check_for_update_on_startup=false
disable_paste_burst=true
[analytics]
enabled=false
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${server.port}/v1"
wire_api="responses"
[projects."${dir.cwd}"]
trust_level="trusted"
`,
      )
      const longAlpha =
        'MARKER_ALPHA_WITH_LONG_SHARED_DAEMON_THREAD_TITLE_OVER_48_CHARS'
      const alpha = launch(binary!, dir, longAlpha)
      panes.push(alpha)
      await alpha.ready()
      const pid = daemonPid(dir.pidFile)
      const hotel = launch(binary!, dir, 'MARKER_HOTEL')
      panes.push(hotel)
      await hotel.ready()
      expect(daemonPid(dir.pidFile)).toBe(pid)
      expect(
        scratchProcesses(dir.root)
          .filter((p) => p.managed)
          .map((p) => p.pid),
      ).toEqual([pid])
      const original = await Promise.all(panes.map((p) => p.resolve()))
      expect(original[0]!.sessionId).not.toBe(original[1]!.sessionId)

      await hotel.send('/new')
      await hotel.wait((title) => !title.includes('MARKER_HOTEL'))
      await hotel.send('Say MARKER_INDIA')
      await hotel.ready('MARKER_INDIA')
      const india = await hotel.resolve('MARKER_INDIA')
      expect(india.sessionId).not.toBe(original[1]!.sessionId)
      await hotel.send('/resume')
      await hotel.wait(
        (_, screen) =>
          screen.includes('MARKER_HOTEL') &&
          screen.toLowerCase().includes('resume'),
      )
      await hotel.send('MARKER_HOTEL')
      await hotel.wait(
        (title, screen) =>
          title.includes('MARKER_HOTEL') &&
          screen.includes('REPLY_MARKER_HOTEL'),
      )
      expect(await Promise.all(panes.map((p) => p.resolve()))).toEqual(original)
    } finally {
      await server.stop(true)
      try {
        await Promise.all(panes.map((p) => p.close()))
      } finally {
        const pids = scratchProcesses(dir.root).map((p) => p.pid)
        for (const pid of pids) signalDaemon(pid, 'SIGKILL')
        await until(
          () => pids.every((pid) => !signalDaemon(pid, 0)),
          () => 'Leaked daemon or updater',
          3000,
        )
        expect(scratchProcesses(dir.root)).toEqual([])
        // Codex places the sockets and their locks outside HOME, keyed by the original absolute path.
        for (const name of [
          'app-server-daemon/daemon-updater.sock',
          'app-server-control/app-server-control.sock',
        ]) {
          const key = createHash('sha256')
            .update(join(dir.root, name))
            .digest('hex')
          const socket = join('/tmp', `codex-daemon-${process.getuid!()}`, key)
          for (const file of [socket, `${socket}.lock`])
            if (existsSync(file)) rmSync(file)
        }
      }
    }
  },
  150_000,
)

function fixture(dir: ReturnType<typeof scratch>) {
  const { root, home, cwd } = dir
  // utimes changes ctime to wall time. Keep synthetic lock ordering and launch times above it.
  const now = Date.now() + 120_000
  const procRoot = join(home, 'proc')
  const locks = join(root, 'thread-writer-locks')
  const sessions = join(root, 'sessions/2026/12/24')
  const daemon = join(root, 'app-server-daemon')
  const pidFile = join(daemon, 'app-server.pid')
  for (const folder of [daemon, locks, sessions, join(procRoot, 'self/fd')])
    mkdirSync(folder, { recursive: true })
  writeFileSync(pidFile, JSON.stringify({ pid: 900 }))
  function children(parent: number, tid: number, value: string) {
    const task = join(procRoot, String(parent), 'task', String(tid))
    mkdirSync(task, { recursive: true })
    mkdirSync(join(procRoot, String(parent), 'fd'), { recursive: true })
    writeFileSync(join(task, 'children'), value)
  }
  children(700, 700, '')
  children(700, 709, '900 ')
  children(800, 800, '')
  let fd = 10
  function descriptor(path: string, pid = 900) {
    const folder = join(procRoot, String(pid))
    for (const sub of ['fd', 'fdinfo'])
      mkdirSync(join(folder, sub), { recursive: true })
    const n = String(fd++)
    symlinkSync(path, join(folder, 'fd', n))
    writeFileSync(join(folder, 'fdinfo', n), 'flags:\t0100002\n')
  }

  function thread(name: string, age: number, folder = cwd, pid = 900) {
    const sessionId = crypto.randomUUID()
    const path = join(
      sessions,
      `rollout-2026-12-24T10-00-00-${sessionId}.jsonl`,
    )
    const lock = join(locks, `${sessionId}.lock`)
    const meta = {
      type: 'session_meta',
      payload: { id: sessionId, cwd: folder },
    }
    const message = {
      type: 'event_msg',
      payload: { type: 'user_message', message: name },
    }
    writeFileSync(path, `${JSON.stringify(meta)}\n${JSON.stringify(message)}\n`)
    writeFileSync(lock, '')
    const touched = new Date(now - age)
    utimesSync(lock, touched, touched)
    descriptor(lock, pid)
    descriptor(path, pid)
    return { kind: 'rollout', sessionId, path, lockVerified: true } as const
  }
  function find(
    pid: number,
    title: string,
    hint: { cwd?: string; persistedSessionId?: string } = {},
  ) {
    return findCodexOpenSession({
      pid,
      title,
      cwd,
      ...hint,
      platform: 'linux',
      procRoot,
      on: null,
      io: localIO(home),
    })
  }
  function indexedThread() {
    const current = thread('Original', 30_000, cwd, 901)
    descriptor(lockPath(current))
    const closed = thread('Closed', 0, cwd, 901)
    descriptor(closed.path)
    const db = new DatabaseSync(join(root, 'state_5.sqlite'))
    try {
      db.exec(
        'CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, rollout_path TEXT)',
      )
      const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)')
      insert.run(current.sessionId, 'Original', cwd, current.path)
      insert.run(closed.sessionId, 'Closed', cwd, closed.path)
    } finally {
      db.close()
    }
    writeFileSync(
      join(root, 'session_index.jsonl'),
      JSON.stringify({ id: current.sessionId, thread_name: 'Renamed' }),
    )
    return current
  }
  function lockPath(thread: { sessionId: string }) {
    return join(locks, `${thread.sessionId}.lock`)
  }
  return {
    now,
    pidFile,
    procRoot,
    children,
    indexedThread,
    thread,
    find,
    lockPath,
  }
}

test('Linux finds a direct child spawned by a non-main Tokio thread', async () => {
  using dir = scratch()
  const f = fixture(dir)
  f.children(700, 709, '701 701 ')
  f.children(700, 710, '702 ')
  const direct = f.thread('Direct', 0, dir.cwd, 701)
  expect(await f.find(700, 'codex')).toEqual(direct)
})

test('daemon child and socket-only terminal follow their own title across /resume', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const alpha = f.thread('Say MARKER_ALPHA', 80_000)
  f.thread('Say MARKER_GOLF', 70_000)
  const hotel = f.thread('Say MARKER_HOTEL', 10_000)
  f.thread('Say MARKER_INDIA', 30_000)
  f.thread('Say MARKER_HOTEL', 0, `${dir.home}/elsewhere`)
  const results = await Promise.all([
    f.find(700, '⠋ Say MARKER_ALPHA | work'),
    f.find(800, 'Say MARKER_HOTEL | work'),
    f.find(900, 'Say MARKER_ALPHA | work'),
  ])
  expect(results).toEqual([alpha, hotel, alpha])
  expect(
    await findCodexOpenSession({
      pid: 900,
      platform: 'linux',
      procRoot: f.procRoot,
      on: null,
      io: localIO(dir.home),
    }),
  ).toBeNull()
  expect(await f.find(800, 'Say MARKER_OTHER | work')).toBeNull()
})

test('a renamed lock-only thread resolves through SQLite and the index, ignoring unlocked rollouts', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const current = f.indexedThread()
  expect(await f.find(800, 'Closed | work')).toBeNull()
  expect(await f.find(800, 'Original | work')).toBeNull()
  expect(await f.find(800, 'Renamed | work')).toEqual(current)
})

test('an untitled terminal never claims a sibling thread on the shared daemon', async () => {
  using dir = scratch()
  const f = fixture(dir)
  // A sibling in the same cwd was touched 3s before this terminal launched.
  const sibling = f.thread('Sibling session', 3000)
  for (const title of ['codex', '⠋ codex', 'work', dir.cwd, 'zsh'])
    expect(await f.find(800, title)).toBeNull()
  expect(
    await f.find(800, 'codex', { persistedSessionId: sibling.sessionId }),
  ).toBeNull()
  expect(await f.find(800, 'Sibling session | work')).toEqual(sibling)
  // /new leaves this terminal's untitled lock open while the sibling reactivates.
  const fresh = f.thread('', 0)
  utimesSync(f.lockPath(sibling), new Date(f.now), new Date(f.now))
  expect(await f.find(800, 'codex')).toBeNull()
  expect(fresh.sessionId).not.toBe(sibling.sessionId)
})

test('duplicate titles on the shared daemon bind only to the persisted session', async () => {
  using dir = scratch()
  const f = fixture(dir)
  f.children(801, 801, '')
  const a = f.thread('hello', 60_000)
  const b = f.thread('hello', 0)
  // Without persisted ownership, B's recent activation must not capture terminal A.
  expect(await f.find(800, 'hello | work')).toBeNull()
  expect(await f.find(801, 'hello | work')).toBeNull()
  expect(
    await f.find(800, 'hello | work', { persistedSessionId: a.sessionId }),
  ).toEqual(a)
  expect(
    await f.find(801, '⠋ hello | work', { persistedSessionId: b.sessionId }),
  ).toEqual(b)
  const other = crypto.randomUUID()
  expect(
    await f.find(800, 'hello | work', { persistedSessionId: other }),
  ).toBeNull()
  // A persisted label never overrides a unique title match.
  const unique = f.thread('unique', 0)
  expect(
    await f.find(800, 'unique | work', { persistedSessionId: a.sessionId }),
  ).toEqual(unique)
})

test('the Codex adapter parses typed vela.session labels for the shared-daemon probe and ignores foreign engines', async () => {
  const sessionId = crypto.randomUUID()
  const spy = spyOn(fd, 'findCodexOpenSession').mockResolvedValue(null)
  try {
    const argv = ['codex']
    for (const rawLabel of [
      `codex:id:${sessionId}`,
      `codex:file:/h/.codex/sessions/2026/12/24/rollout-2026-12-24T10-00-00-${sessionId}.jsonl`,
      ` ${sessionId} `,
    ]) {
      spy.mockClear()
      await codexAdapter.resolveBinding({
        terminal: {
          address: '1',
          machine: null,
          cwd: '/w',
          argv,
          labels: { 'vela.session': rawLabel },
          title: 'hello | w',
          created_ms: 1,
          turn: 1,
          pid: 4242,
        },
        cwd: '/w',
        io: localIO('/h'),
        on: null,
        probePid: 4242,
        argv,
        isLive: true,
        isGuiLaunch: false,
      })
      expect(spy.mock.calls[0]?.[0]).toMatchObject({
        pid: 4242,
        title: 'hello | w',
        argv,
        persistedSessionId: sessionId,
      })
    }

    spy.mockClear()
    await codexAdapter.resolveBinding({
      terminal: {
        address: '1',
        machine: null,
        cwd: '/w',
        argv,
        labels: { 'vela.session': `claude:id:${sessionId}` },
        title: 'hello | w',
        created_ms: 1,
        turn: 1,
        pid: 4242,
      },
      cwd: '/w',
      io: localIO('/h'),
      on: null,
      probePid: 4242,
      argv,
      isLive: true,
      isGuiLaunch: false,
    })
    expect(spy.mock.calls[0]?.[0]).toMatchObject({
      pid: 4242,
      title: 'hello | w',
      persistedSessionId: undefined,
    })
  } finally {
    spy.mockRestore()
  }
})

test('daemon discovery rejects malformed, oversized and symlinked PID files', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const expected = f.thread('Title', 0)
  for (const raw of [
    '{"pid":"900"}',
    '{"pid":900.1}',
    `{"pid":900}${' '.repeat(8192)}`,
    '900',
  ]) {
    writeFileSync(f.pidFile, raw)
    expect(await f.find(800, 'Title | work')).toBeNull()
    expect(await f.find(700, 'Title | work')).toBeNull()
  }
  const other = join(dir.home, 'other')
  writeFileSync(other, '{"pid":900}')
  rmSync(f.pidFile)
  symlinkSync(other, f.pidFile)
  expect(await f.find(800, 'Title | work')).toBeNull()
  rmSync(f.pidFile)
  writeFileSync(f.pidFile, '{"pid":900}')
  expect(await f.find(800, 'Title | work')).toEqual(expected)
})

function remoteProbe(
  dir: ReturnType<typeof scratch>,
  f: ReturnType<typeof fixture>,
) {
  const commands: string[] = []
  const outputs: { argv: string[]; stdout: string }[] = []
  let override: ((argv: string[]) => TranscriptExecResult | null) | undefined
  const io: TranscriptIO = {
    ...localIO('/local/home'),
    async exec({ argv }) {
      commands.push(argv.join(' '))
      const forced = override?.(argv)
      if (forced) return forced
      if (argv[0] === 'pgrep') return { code: 1, stdout: '', stderr: '' }
      const args = argv.map((arg) =>
        arg
          .replaceAll('/proc/$$/fd', '/proc/self/fd')
          .replaceAll('/proc/', `${f.procRoot}/`),
      )
      const run = Bun.spawnSync(args, {
        env: { PATH: process.env.PATH, HOME: dir.home },
        cwd: dir.home,
      })
      const stdout = run.stdout.toString()
      outputs.push({ argv, stdout })
      return { code: run.exitCode, stdout, stderr: run.stderr.toString() }
    },
  }
  const lookup = (pid: number, title: string, persistedSessionId?: string) =>
    findCodexOpenSession({
      pid,
      title,
      cwd: dir.cwd,
      on: 'remote',
      io,
      persistedSessionId,
    })
  const remote = (thread: { path: string }) => ({
    ...thread,
    path: thread.path.slice(dir.home.length + 1),
  })
  async function expectBoth(
    title: string,
    thread: ReturnType<typeof f.thread> | null,
    pid = 800,
  ) {
    expect(await f.find(pid, title)).toEqual(thread)
    expect(await lookup(pid, title)).toEqual(thread && remote(thread))
  }
  return {
    commands,
    outputs,
    lookup,
    remote,
    expectBoth,
    setOverride(fn: typeof override) {
      override = fn
    },
  }
}

test('remote Linux executes the all-thread probe and disambiguates the shared daemon', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const alpha = f.thread('Alpha', 30_000)
  const hotel = f.thread('Hotel', 0)
  const { lookup, commands } = remoteProbe(dir, f)
  expect(await lookup(700, 'Alpha | work')).toEqual({
    ...alpha,
    path: alpha.path.slice(dir.home.length + 1),
  })
  expect(commands.some((c) => c.includes('/task/*/children'))).toBe(true)
  expect(commands.some((c) => c.startsWith('pgrep'))).toBe(false)
  expect(await lookup(800, 'Hotel | work')).toEqual({
    ...hotel,
    path: hotel.path.slice(dir.home.length + 1),
  })
  expect(commands.some((c) => c.startsWith('pgrep -P 800'))).toBe(true)
  const renamed = f.indexedThread()
  expect(await lookup(800, 'Renamed | work')).toEqual({
    ...renamed,
    path: renamed.path.slice(dir.home.length + 1),
  })
  expect(await lookup(800, 'Closed | work')).toBeNull()
  writeFileSync(f.pidFile, `{"pid":900}${' '.repeat(5000)}`)
  expect(await lookup(800, 'Hotel | work')).toBeNull()
}, 20_000)

test('a unique title survives missing cwd and cross-directory /resume', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const parent = f.thread('From parent', 0, dir.home)
  expect(await f.find(800, 'From parent | work', { cwd: undefined })).toEqual(
    parent,
  )
  expect(await f.find(800, 'From parent | work')).toEqual(parent)
  expect(await f.find(800, 'codex', { cwd: undefined })).toBeNull()
  expect(await f.find(800, 'codex')).toBeNull()
  const local = f.thread('From parent', 30_000)
  expect(await f.find(800, 'From parent | work')).toEqual(local)
})

test('multiline prompts match the collapsed and spinner-prefixed terminal title', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const current = f.thread('First line\n  second\tline', 0)
  expect(await f.find(800, '⠋ First   line second line | work')).toEqual(
    current,
  )
})

test('local cwd aliases break ties between duplicate titles', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const alias = join(dir.home, 'alias')
  symlinkSync(dir.cwd, alias)
  const local = f.thread('Shared', 1000, alias)
  f.thread('Shared', 0, dir.home)
  expect(await f.find(800, 'work')).toBeNull()
  expect(await f.find(800, 'Shared | work')).toEqual(local)
})

test('a lock vanished after the FD snapshot does not hide surviving local or remote threads', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const gone = f.thread('Gone', 0)
  const active = f.thread('Active', 10_000)
  rmSync(f.lockPath(gone))
  await remoteProbe(dir, f).expectBoth('Active | work', active)
  expect(await f.find(800, 'Gone | work')).toBeNull()
}, 20_000)

test('busy SQLite falls back to index names and rollout metadata locally and remotely', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const renamed = f.thread('Initial', 0)
  const fromHead = f.thread('From head', 1000)
  writeFileSync(
    join(dir.root, 'session_index.jsonl'),
    JSON.stringify({ id: renamed.sessionId, thread_name: 'Custom' }),
  )
  const db = new DatabaseSync(join(dir.root, 'state_5.sqlite'))
  try {
    db.exec(
      'PRAGMA journal_mode=DELETE; CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, rollout_path TEXT); BEGIN EXCLUSIVE',
    )
    const { expectBoth } = remoteProbe(dir, f)
    await expectBoth('Custom', renamed)
    await expectBoth('From head', fromHead)
  } finally {
    db.close()
  }
}, 20_000)

test('a sessions directory symlinked outside canonical .codex is never read locally or remotely', async () => {
  using dir = scratch()
  using outside = scratch()
  const f = fixture(dir)
  // Only the rollout head names this lock-only thread.
  const thread = f.thread('Outside head', 0)
  const sessions = join(dir.root, 'sessions')
  renameSync(sessions, join(outside.home, 'sessions'))
  symlinkSync(join(outside.home, 'sessions'), sessions)
  const { lookup } = remoteProbe(dir, f)
  expect(await f.find(800, 'Outside head | work')).toBeNull()
  expect(await lookup(800, 'Outside head | work')).toBeNull()
  // The same layout inside canonical .codex still binds.
  rmSync(sessions)
  renameSync(join(outside.home, 'sessions'), sessions)
  expect(await f.find(800, 'Outside head | work')).toEqual(thread)
}, 20_000)

test('an unknown remote daemon PID fails closed instead of treating daemon children as private', async () => {
  using dir = scratch()
  const f = fixture(dir)
  // Terminal 700's direct child is the managed daemon 900; Hotel belongs to a sibling terminal.
  const alpha = f.thread('Alpha', 30_000)
  f.thread('Hotel', 0)
  const probe = remoteProbe(dir, f)
  expect(await probe.lookup(700, 'Alpha | work')).toEqual(probe.remote(alpha))
  for (const code of [127, 1]) {
    probe.setOverride((argv) =>
      argv[0] === 'python3' && argv[1] === '-I'
        ? { code, stdout: '', stderr: '' }
        : null,
    )
    // Treated as a private child, the daemon's most recent lock (Hotel) would win.
    expect(await probe.lookup(700, 'Alpha | work')).toBeNull()
  }
  // A confirmed absent PID file keeps a private --no-daemon child working.
  probe.setOverride(undefined)
  rmSync(f.pidFile)
  const direct = f.thread('Direct', 0, dir.cwd, 701)
  f.children(700, 709, '701 ')
  expect(await probe.lookup(700, 'codex')).toEqual(probe.remote(direct))
}, 20_000)

test('an exited or out-of-range terminal PID never falls through to the shared daemon', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const hotel = f.thread('Hotel', 0)
  const { lookup, remote } = remoteProbe(dir, f)
  expect(await f.find(800, 'Hotel | work')).toEqual(hotel)
  expect(await lookup(800, 'Hotel | work')).toEqual(remote(hotel))
  // PID 805 has no /proc entry: it exited.
  expect(await f.find(805, 'Hotel | work')).toBeNull()
  expect(await lookup(805, 'Hotel | work')).toBeNull()
  for (const pid of [0x80000000, 2 ** 40])
    expect(await f.find(pid, 'Hotel | work')).toBeNull()

  const darwin = (pid: number, live: boolean) =>
    findCodexOpenSession({
      pid,
      title: 'Hotel | work',
      cwd: dir.cwd,
      platform: 'darwin',
      on: null,
      io: localIO(dir.home),
      async runLocalExec(file, args) {
        const target = args[args.indexOf('-p') + 1]
        if (file === '/usr/bin/pgrep') return null
        if (target === '900')
          return `p900\nf10\nau\nn${f.lockPath(hotel)}\nf11\nau\nn${hotel.path}\n`
        // lsof exits nonzero with no process record for a missing PID.
        return live && target === String(pid)
          ? `p${pid}\nf0\nau\nn/dev/ttys001\n`
          : null
      },
    })
  expect(await darwin(805, true)).toEqual(hotel)
  expect(await darwin(805, false)).toBeNull()
}, 20_000)

test('remote child listing survives a task exiting mid-glob', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const direct = f.thread('Direct', 0, dir.cwd, 701)
  f.children(700, 711, '701 ')
  f.children(700, 712, '')
  // An unreadable list stands in for a thread that exited between glob and read.
  const vanished = join(f.procRoot, '700/task/712/children')
  chmodSync(vanished, 0)
  try {
    const { lookup, remote, commands } = remoteProbe(dir, f)
    expect(await f.find(700, 'codex')).toEqual(direct)
    expect(await lookup(700, 'codex')).toEqual(remote(direct))
    expect(commands.some((c) => c.startsWith('pgrep'))).toBe(false)
  } finally {
    chmodSync(vanished, 0o644)
  }
}, 20_000)

test('child scans fail closed beyond 256 tasks locally and remotely', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const direct = f.thread('Direct', 0, dir.cwd, 701)
  f.children(700, 711, '701 ')
  // The fixture already has tasks 700 and 709.
  for (let tid = 1000; tid < 1253; tid++) f.children(700, tid, '')
  const { expectBoth } = remoteProbe(dir, f)
  await expectBoth('codex', direct, 700)
  f.children(700, 1253, '')
  await expectBoth('codex', null, 700)
}, 20_000)

test('daemon metadata sends at most 1024 title characters over remote exec', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const indexed = f.indexedThread()
  const long = `${'y'.repeat(1024)}${'z'.repeat(200_000)}`
  writeFileSync(
    join(dir.root, 'session_index.jsonl'),
    JSON.stringify({ id: indexed.sessionId, thread_name: long }),
  )
  const db = new DatabaseSync(join(dir.root, 'state_5.sqlite'))
  try {
    db.prepare('UPDATE threads SET title = ? WHERE id = ?').run(
      'q'.repeat(300_000),
      indexed.sessionId,
    )
  } finally {
    db.close()
  }
  // A head-only title also arrives whole within the 64 KiB rollout head.
  const head = f.thread(`h${'x'.repeat(50_000)}`, 0)
  const probe = remoteProbe(dir, f)
  await probe.expectBoth(`${'y'.repeat(1024)} | work`, indexed)
  await probe.expectBoth(`h${'x'.repeat(1023)} | work`, head)
  const metadata = probe.outputs.filter(
    (o) => o.argv[0] === 'python3' && o.argv.length > 5,
  )
  expect(metadata.length).toBeGreaterThan(0)
  for (const { stdout } of metadata)
    expect(stdout.length).toBeLessThan(8 * 1024)
}, 20_000)

test('unreadable lock-only duplicate sibling under busy SQLite fails closed instead of cross-binding', async () => {
  expect(
    selectDaemonThread(
      [
        { sessionId: 'X' },
        {
          sessionId: 'Y',
          title: 'Fix tests',
          path: '/h/.codex/sessions/y.jsonl',
        },
      ],
      { title: 'Fix tests | work', cwd: '/w', persistedSessionId: 'X' },
      true,
      true,
    ),
  ).toBeNull()
  expect(
    selectDaemonThread(
      [
        { sessionId: 'X' },
        {
          sessionId: 'Y',
          title: 'Fix tests',
          path: '/h/.codex/sessions/y.jsonl',
        },
      ],
      { title: 'Fix tests | work', cwd: '/w', persistedSessionId: 'Y' },
      true,
      true,
    )?.sessionId,
  ).toBe('Y')
  // An untouched empty launch lock (SQLite complete, not persisted) still allows /resume.
  expect(
    selectDaemonThread(
      [
        { sessionId: 'EMPTY_LAUNCH' },
        {
          sessionId: 'Y',
          title: 'Fix tests',
          path: '/h/.codex/sessions/y.jsonl',
        },
      ],
      { title: 'Fix tests | work', cwd: '/w' },
      true,
      false,
    )?.sessionId,
  ).toBe('Y')

  using dir = scratch()
  const f = fixture(dir)
  const lockOnly = f.indexedThread()
  rmSync(join(dir.root, 'session_index.jsonl'))
  const duplicate = f.thread('Original', 0)
  const statePath = join(dir.root, 'state_5.sqlite')
  const { lookup } = remoteProbe(dir, f)

  // Hard-linked state DB (nlink > 1) marks metadata incomplete locally and remotely.
  const backupPath = join(dir.home, 'backup.sqlite')
  linkSync(statePath, backupPath)
  expect(await f.find(800, 'Original | work')).toBeNull()
  expect(
    await f.find(800, 'Original | work', { persistedSessionId: 'stale' }),
  ).toBeNull()
  expect(await lookup(800, 'Original | work')).toBeNull()
  rmSync(backupPath)

  // Exclusive SQLite lock (SQLITE_BUSY) also fails closed end-to-end unless persisted matches.
  const busyDb = new DatabaseSync(statePath)
  try {
    busyDb.exec('BEGIN EXCLUSIVE')
    expect(await f.find(800, 'Original | work')).toBeNull()
    expect(
      await f.find(800, 'Original | work', {
        persistedSessionId: lockOnly.sessionId,
      }),
    ).toBeNull()
    expect(
      await f.find(800, 'Original | work', {
        persistedSessionId: duplicate.sessionId,
      }),
    ).toEqual(duplicate)
    expect(await lookup(800, 'Original | work')).toBeNull()
  } finally {
    busyDb.close()
  }

  // User-authored bullet prefixes (e.g. '• Fix tests') survive spinner removal.
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'BULLET',
          title: '• Fix tests',
          path: '/h/.codex/sessions/b.jsonl',
        },
      ],
      { title: '• Fix tests | work', cwd: '/w' },
      true,
      false,
    )?.sessionId,
  ).toBe('BULLET')
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'BULLET',
          title: '• Fix tests',
          path: '/h/.codex/sessions/b.jsonl',
        },
        {
          sessionId: 'PLAIN',
          title: 'Fix tests',
          path: '/h/.codex/sessions/p.jsonl',
        },
      ],
      { title: '⠋ • Fix tests | work', cwd: '/w' },
      true,
      false,
    )?.sessionId,
  ).toBe('BULLET')
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'BULLET',
          title: '• Fix tests',
          path: '/h/.codex/sessions/b.jsonl',
        },
        {
          sessionId: 'PLAIN',
          title: 'Fix tests',
          path: '/h/.codex/sessions/p.jsonl',
        },
      ],
      { title: '• Fix tests | work', cwd: '/w', persistedSessionId: 'BULLET' },
      true,
      false,
    )?.sessionId,
  ).toBe('BULLET')
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'BULLET',
          title: '• Fix tests',
          path: '/h/.codex/sessions/b.jsonl',
        },
        {
          sessionId: 'PLAIN',
          title: 'Fix tests',
          path: '/h/.codex/sessions/p.jsonl',
        },
      ],
      { title: '• Fix tests | work', cwd: '/w' },
      true,
      false,
    ),
  ).toBeNull()

  // 48-grapheme (<45 graphemes>...) truncated titles and [ ! ] Action Required prefixes match cleanly.
  const longA =
    'Investigate why shared daemon transcript binding fails on Linux variant A'
  const longB =
    'Investigate why shared daemon transcript binding fails on Linux variant B'
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'LONG_A',
          title: longA,
          path: '/h/.codex/sessions/a.jsonl',
        },
      ],
      {
        title:
          '⠋ Investigate why shared daemon transcript bind... | my-very-long-project-...',
        cwd: '/w/my-very-long-project-directory-name',
      },
      true,
      false,
    )?.sessionId,
  ).toBe('LONG_A')
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'LONG_A',
          title: longA,
          path: '/h/.codex/sessions/a.jsonl',
        },
      ],
      {
        title:
          '● [ ! ] Action Required | Investigate why shared daemon transcript bind... | work',
        cwd: '/w',
      },
      true,
      false,
    )?.sessionId,
  ).toBe('LONG_A')
  // Two >48-char threads sharing the same 45-grapheme prefix fail closed unless persistedSessionId tie-breaks.
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'LONG_A',
          title: longA,
          path: '/h/.codex/sessions/a.jsonl',
        },
        {
          sessionId: 'LONG_B',
          title: longB,
          path: '/h/.codex/sessions/b.jsonl',
        },
      ],
      {
        title: 'Investigate why shared daemon transcript bind... | work',
        cwd: '/w',
      },
      true,
      false,
    ),
  ).toBeNull()
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'LONG_A',
          title: longA,
          path: '/h/.codex/sessions/a.jsonl',
        },
        {
          sessionId: 'LONG_B',
          title: longB,
          path: '/h/.codex/sessions/b.jsonl',
        },
      ],
      {
        title: 'Investigate why shared daemon transcript bind... | work',
        cwd: '/w',
        persistedSessionId: 'long_b',
      },
      true,
      false,
    )?.sessionId,
  ).toBe('LONG_B')

  // Untitled idle terminals in git subdirectories or >24-grapheme directories never claim a sibling thread.
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'VELA',
          title: 'Vela',
          path: '/h/.codex/sessions/v.jsonl',
        },
      ],
      { title: 'Vela', cwd: '/Users/alice/Vela/apps/desktop' },
      false,
      false,
    ),
  ).toBeNull()
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'TRUNC',
          title: 'my-very-long-project-...',
          path: '/h/.codex/sessions/t.jsonl',
        },
      ],
      {
        title: '⠋ my-very-long-project-...',
        cwd: '/Users/alice/my-very-long-project-directory-name',
      },
      false,
      false,
    ),
  ).toBeNull()
  expect(
    selectDaemonThread(
      [
        {
          sessionId: 'VELA',
          title: 'Vela',
          path: '/h/.codex/sessions/v.jsonl',
        },
      ],
      { title: 'Vela | Vela', cwd: '/Users/alice/Vela/apps/desktop' },
      false,
      false,
    )?.sessionId,
  ).toBe('VELA')
}, 20_000)

test('fail-closed probe boundaries: unreadable /proc/fd, --no-daemon argv, and Darwin lsof child timeout', async () => {
  using dir = scratch()
  const f = fixture(dir)
  const hotel = f.thread('Hotel', 0)
  f.children(700, 709, '701 ')

  // Explicit --no-daemon never falls through to the shared app-server.pid.
  expect(
    await findCodexOpenSession({
      pid: 800,
      title: 'Hotel | work',
      cwd: dir.cwd,
      argv: ['codex', '--no-daemon'],
      platform: 'linux',
      procRoot: f.procRoot,
      on: null,
      io: localIO(dir.home),
    }),
  ).toBeNull()

  // Unreadable /proc/<pid>/fd (PID recycled to another UID) fails closed locally and remotely.
  const foreignFd = join(f.procRoot, '800', 'fd')
  chmodSync(foreignFd, 0)
  try {
    const { lookup } = remoteProbe(dir, f)
    expect(await f.find(800, 'Hotel | work')).toBeNull()
    expect(await lookup(800, 'Hotel | work')).toBeNull()
  } finally {
    chmodSync(foreignFd, 0o755)
  }

  // Darwin lsof error (null) on private children fails closed instead of falling through to serverPid 900.
  const darwinChildTimeout = await findCodexOpenSession({
    pid: 805,
    title: 'Hotel | work',
    cwd: dir.cwd,
    platform: 'darwin',
    on: null,
    io: localIO(dir.home),
    async runLocalExec(file, args) {
      if (file === '/usr/bin/pgrep') return '701 702\n'
      const target = args[args.indexOf('-p') + 1]
      if (target === '805') return 'p805\nf0\nau\nn/dev/ttys001\n'
      if (target === '701,702') return null
      if (target === '900')
        return `p900\nf10\nau\nn${f.lockPath(hotel)}\nf11\nau\nn${hotel.path}\n`
      return null
    },
  })
  expect(darwinChildTimeout).toBeNull()
})
