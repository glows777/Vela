/**
 * Shared git, checkpoint, terminal, and JSONL fixture helpers for
 * `herdr-rewind-*` and `herdr-checkpoints*` tests.
 */

import { expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  HERDR_SPACE_LABEL,
  type HerdrRewindPreviewResult,
  type HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { makeTerminal as makeBaseTerminal } from './fixtures.ts'

const writeJsonl = (abs: string, rows: unknown[], sep = '\n'): void => {
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, `${rows.map((r) => JSON.stringify(r)).join(sep)}${sep}`)
}
const ts = (s: string) => `2026-12-20T10:${s}.000Z`
const txt = (text: string) => [{ type: 'text', text }]

const GIT_TEST_ENV = {
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
}

export function runGit(cwd: string, args: string[]): string {
  const env = { ...process.env, ...GIT_TEST_ENV }
  return execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()
}

export function initRewindGitRepo(
  repo: string,
  files: Record<string, string> = { 'app.ts': 'export const version = 1\n' },
  msg = 'init',
): string {
  mkdirSync(repo, { recursive: true })
  runGit(repo, ['init', '-q', '-b', 'main'])
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true })
    writeFileSync(join(repo, rel), body, 'utf8')
  }
  runGit(repo, ['add', '.'])
  runGit(repo, ['commit', '-q', '-m', msg])
  return repo
}

export function makeRewindTerminal(
  address: string,
  engine: string,
  cwd: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0)
  const base: Partial<HerdrTerminal> = {
    engine,
    cwd,
    argv: [engine],
    title: `${engine} session`,
    labels: { [HERDR_SPACE_LABEL]: 'sp-1' },
    status: { state: 'done', app: engine },
    created_ms: now - 60_000,
    status_ms: now - 1_000,
    pid: 3100,
    turn: 2,
    machine: null,
  }
  return makeBaseTerminal(address, { ...base, ...overrides })
}

export function writeClaudeRewindFixture(
  homeDir: string,
  sid: string,
  opts: {
    projectDir?: string
    firstPrompt?: string
    crlf?: boolean
    withBigBase64?: boolean
    withToolUse?: boolean
    withPrePromptMeta?: boolean
    withParentUuid?: boolean
    withToolUseResult?: boolean
  } = {},
) {
  const rel = `.claude/projects/${opts.projectDir ?? '-tmp-repo'}/${sid}.jsonl`
  const abs = join(homeDir, rel)
  const bigBlob = opts.withBigBase64 ? 'A'.repeat(280 * 1024) : ''
  const p1 = opts.firstPrompt ?? 'First prompt'
  const u1 = opts.withBigBase64
    ? [
        ...txt(p1),
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: bigBlob },
        },
      ]
    : p1
  const a1: unknown[] = [...txt('First answer')]
  if (opts.withToolUse) {
    a1.push({
      type: 'tool_use',
      id: 'tu_1',
      name: 'Edit',
      input: { file_path: 'app.ts', old_string: '1', new_string: '2' },
    })
  }
  const par = (id: string) => (opts.withParentUuid ? { parentUuid: id } : {})
  const tur = opts.withToolUseResult
    ? { toolUseResult: { sessionId: '99999999-9999-4999-8999-999999999999' } }
    : {}
  const mk = (
    type: string,
    uuid: string,
    s: string,
    message: unknown,
    ex = {},
  ) => ({ type, uuid, sessionId: sid, timestamp: ts(s), message, ...ex })
  const pre = opts.withPrePromptMeta
    ? [
        {
          type: 'file-history-snapshot',
          messageId: 'u-2',
          snapshot: { messageId: 'u-2', trackedFileBackups: {} },
        },
        { type: 'queue-operation', operation: 'enqueue' },
      ]
    : []
  writeJsonl(
    abs,
    [
      mk('user', 'u-1', '00:00', { role: 'user', content: u1 }, tur),
      mk(
        'assistant',
        'a-1',
        '00:10',
        { id: 'msg_1', role: 'assistant', content: a1 },
        par('u-1'),
      ),
      ...pre,
      mk(
        'user',
        'u-2',
        '01:00',
        { role: 'user', content: 'Second prompt' },
        par('a-1'),
      ),
      mk(
        'assistant',
        'a-2',
        '01:10',
        { id: 'msg_2', role: 'assistant', content: txt('Second answer') },
        par('u-2'),
      ),
    ],
    opts.crlf ? '\r\n' : '\n',
  )
  return { abs, rel, bigBlob }
}

export function writeCodexRewindFixture(
  homeDir: string,
  sid: string,
  opts: {
    cwd?: string
    withTaskStarted?: boolean
    withSessionIdField?: boolean
  } = {},
) {
  const rel = `.codex/sessions/2026/12/20/rollout-2026-12-20T10-00-00-${sid}.jsonl`
  const abs = join(homeDir, rel)
  const ev = (s: string, payload: unknown) => ({
    type: 'event_msg',
    timestamp: ts(s),
    payload,
  })
  const rep = (s: string, text: string) => ({
    type: 'response_item',
    timestamp: ts(s),
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    },
  })
  const st = (s: string) =>
    opts.withTaskStarted !== false ? [ev(s, { type: 'task_started' })] : []
  const meta = {
    id: sid,
    ...(opts.withSessionIdField ? { session_id: sid } : {}),
    cwd: opts.cwd ?? '/tmp/repo',
  }
  writeJsonl(abs, [
    { type: 'session_meta', timestamp: ts('00:00'), payload: meta },
    ...st('00:01'),
    ev('00:02', { type: 'user_message', message: 'Codex turn 1' }),
    rep('00:05', 'Codex reply 1'),
    ...st('01:00'),
    ev('01:01', { type: 'user_message', message: 'Codex turn 2' }),
    rep('01:05', 'Codex reply 2'),
  ])
  return { abs, rel }
}

export function writePiRewindFixture(
  homeDir: string,
  sid: string,
  opts: {
    projectDir?: string
    cwd?: string
    abandonedSibling?: { id: string; content: string } | false
  } = {},
) {
  const rel = `.pi/agent/sessions/${opts.projectDir ?? '--tmp-repo--'}/2026-12-20T10-00-00-000Z_${sid}.jsonl`
  const abs = join(homeDir, rel)
  const m = (
    id: string,
    parentId: string | null,
    s: string,
    role: string,
    content: unknown,
  ) => ({
    type: 'message',
    id,
    parentId,
    timestamp: ts(s),
    message: { role, content },
  })
  const sib = opts.abandonedSibling
  writeJsonl(abs, [
    {
      type: 'session',
      version: 3,
      id: sid,
      timestamp: ts('00:00'),
      cwd: opts.cwd ?? '/tmp/repo',
    },
    m('e1', null, '00:01', 'user', 'Pi turn 1'),
    m('e2', 'e1', '00:05', 'assistant', txt('Pi reply 1')),
    ...(sib ? [m(sib.id, 'e1', '00:06', 'user', sib.content)] : []),
    m('e3', 'e2', '01:00', 'user', 'Pi turn 2'),
    m('e4', 'e3', '01:05', 'assistant', txt('Pi reply 2')),
  ])
  return { abs, rel }
}

export function writeAgyRewindFixture(
  homeDir: string,
  sid: string,
  opts: { remote?: boolean; withAbandonedBranch?: boolean } = {},
) {
  const rel = `.gemini/antigravity-cli/brain/${sid}/.system_generated/logs/transcript.jsonl`
  const abs = join(homeDir, rel)
  const p = opts.remote ? 'Agy remote' : 'Agy'
  const r = (type: string, step_index: number, s: string, content: string) => ({
    type,
    step_index,
    status: 'DONE',
    created_at: ts(s),
    content,
  })
  const t2 = opts.remote
    ? '<USER_REQUEST>Agy remote turn 2</USER_REQUEST>'
    : '<USER_REQUEST>Agy turn 2 edit app.ts</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>'
  writeJsonl(abs, [
    r('USER_INPUT', 1, '00:00', `<USER_REQUEST>${p} turn 1</USER_REQUEST>`),
    r('PLANNER_RESPONSE', 2, '00:10', `${p} reply 1`),
    ...(opts.withAbandonedBranch
      ? [
          r(
            'USER_INPUT',
            3,
            '00:20',
            '<USER_REQUEST>Abandoned branch prompt</USER_REQUEST>',
          ),
          r('PLANNER_RESPONSE', 4, '00:25', 'Abandoned reply'),
        ]
      : []),
    r('USER_INPUT', 3, '01:00', t2),
    r('PLANNER_RESPONSE', 4, '01:10', `${p} reply 2`),
  ])
  return { abs, rel }
}

export function mutateCheckpointWorkspace(repo: string, includeLarge = false) {
  writeFileSync(
    join(repo, 'app.ts'),
    'const a = 1\nconst b = 99\nconst c = 3\n',
  )
  writeFileSync(join(repo, 'created.ts'), 'export const created = true\n')
  rmSync(join(repo, 'keep.txt'))
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
  if (includeLarge) {
    writeFileSync(join(repo, 'large.txt'), `${'x'.repeat(270 * 1024)}\n`)
  }
}

export function assertCheckpointPreviewMutations(
  preview: HerdrRewindPreviewResult,
  includeLarge = false,
) {
  expect(preview.available).toBe(true)
  expect(preview.source).toBe('git-shadow')
  expect(preview.filesChanged).toBe(includeLarge ? 5 : 4)
  const byPath = new Map(preview.files.map((f) => [f.path, f]))
  expect(byPath.get('app.ts')?.status).toBe('modified')
  expect(byPath.get('app.ts')?.rows.some((r) => r.op === 'remove')).toBe(true)
  expect(byPath.get('app.ts')?.rows.some((r) => r.op === 'add')).toBe(true)
  expect(byPath.get('created.ts')?.status).toBe('deleted')
  expect(byPath.get('keep.txt')?.status).toBe('added')
  expect(byPath.get('bin.dat')?.binary).toBe(true)
  expect(byPath.get('bin.dat')?.rows).toEqual([])
  if (includeLarge) expect(byPath.get('large.txt')?.truncated).toBe(true)
}

export function writeIndexedFiles(repo: string, v: string, count = 24) {
  for (let i = 0; i < count; i++) {
    writeFileSync(
      join(repo, `file-${String(i).padStart(2, '0')}.txt`),
      `${v}-${i}\n`,
    )
  }
}
