import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

const roots: string[] = []
const fixture = new URL('../fixtures/recovery/hook-note.ts', import.meta.url)
  .pathname
afterEach(() => {
  for (const cwd of roots.splice(0))
    rmSync(cwd, { recursive: true, force: true })
})

async function runFixture(
  cwd: string,
  mode:
    | 'start'
    | 'start-empty'
    | 'start-transformed'
    | 'start-transformed-empty'
    | 'resume',
) {
  const child = Bun.spawn([process.execPath, fixture, cwd, mode], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    if (mode === 'resume') {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code, stderr).toBe(0)
      expect(stdout).toContain('RECOVERED')
      return
    }
    let output = ''
    for await (const chunk of child.stdout) {
      output += new TextDecoder().decode(chunk)
      if (output.includes('CRASH_READY')) break
    }
    expect(output).toContain('CRASH_READY')
  } finally {
    clearTimeout(timer)
    child.kill('SIGKILL')
    await child.exited
  }
}

test('SIGKILL after the user message but before the before_agent_start note commits: restart commits the note once and the model sees it', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-hook-note-')))
  roots.push(cwd)
  await runFixture(cwd, 'start')
  await runFixture(cwd, 'resume')

  expect(existsSync(join(cwd, 'request.json'))).toBe(true)
  expect(readFileSync(join(cwd, 'request.json'), 'utf8')).toContain('HOOK_NOTE')
  const db = openDatabase({
    path: join(cwd, 'agent', 'vela.db'),
    readonly: true,
  })
  try {
    const rows = db.all<{ run_id: string; content_json: string }>(
      "SELECT run_id, content_json FROM vela_messages WHERE session_id = 'hook-note' AND kind IN ('message', 'custom_message') ORDER BY seq",
    )
    const text = (i: number) => rows[i]!.content_json
    // Interrupted run: user, its note once, then the answer; the follow-up run gets its own note.
    expect(text(0)).toContain('Answer once')
    expect(text(1)).toContain('HOOK_NOTE')
    expect(rows[1]!.run_id).toBe(rows[0]!.run_id)
    expect(text(2)).toContain('Interrupted run settled')
    expect(text(3)).toContain('Anything else?')
    expect(text(4)).toContain('HOOK_NOTE')
    expect(text(5)).toContain('Follow-up answered')
    expect(rows).toHaveLength(6)
  } finally {
    db.close()
  }
}, 40000)

test('SIGKILL after an input-transformed user message commits: resume reconstructs before_agent_start from the transformed input', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-hook-xfm-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-transformed')
  await runFixture(cwd, 'resume')

  expect(existsSync(join(cwd, 'request.json'))).toBe(true)
  const req = readFileSync(join(cwd, 'request.json'), 'utf8')
  expect(req).toContain('TRANSFORMED_TEXT')
  expect(req).toContain('NOTE:TRANSFORMED_TEXT')
  expect(req).not.toContain('NOTE:ORIGINAL_TEXT')
}, 40000)

test('SIGKILL after an input hook transforms text to empty string: resume restores empty effective input without re-running input hook', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-hook-xfm-empty-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-transformed-empty')
  await runFixture(cwd, 'resume')

  expect(existsSync(join(cwd, 'request.json'))).toBe(true)
  const req = readFileSync(join(cwd, 'request.json'), 'utf8')
  expect(req).toContain('"NOTE:"')
  expect(req).not.toContain('NOTE:ORIGINAL_TEXT')
}, 40000)

test('SIGKILL during the first model request of an empty prompt: restart does not commit the before_agent_start note again', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-hook-note-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-empty')
  await runFixture(cwd, 'resume')

  const db = openDatabase({
    path: join(cwd, 'agent', 'vela.db'),
    readonly: true,
  })
  try {
    const notes = db.all<{ run_id: string }>(
      "SELECT run_id FROM vela_messages WHERE session_id = 'hook-note' AND kind = 'custom_message' ORDER BY seq",
    )
    // One note for the interrupted empty-prompt run, one for the follow-up run.
    expect(notes).toHaveLength(2)
    expect(notes[0]!.run_id).not.toBe(notes[1]!.run_id)
  } finally {
    db.close()
  }
}, 40000)
