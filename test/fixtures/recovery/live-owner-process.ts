import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../../packages/vela/src/db/sqlite.ts'
import { createRuntime } from '../../../packages/vela/src/runtime-sdk.ts'
import { silentLogger } from '../../../packages/vela/src/shared/logger.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../packages/vela/src/testing/core/faux.ts'

const [mode, agentDir, cwd] = process.argv.slice(2) as [
  'owner' | 'peer' | 'recover',
  string,
  string,
]

async function waitUntil<T>(
  read: () => T | undefined,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const val = read()
    if (val !== undefined) return val
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

if (mode === 'owner') {
  const bgPidPath = join(cwd, 'bg.pid')
  const runtime = createRuntime({
    agentDir,
    hostEnv: { PATH: process.env.PATH },
    mcp: false,
    extensions: ['builtin:background'],
    logger: silentLogger,
    defaultModel: createFauxModel({
      responses: [
        // Session 1: launch background job and complete its turn so the job lives independently.
        fauxToolCall('bash', {
          command: `echo $$ > ${JSON.stringify(bgPidPath)}; sleep 30`,
          run_in_background: true,
        }),
        fauxText('background job started'),
        // Session 2: commit tool progress and hold an active running turn.
        fauxToolCall('bash', { command: 'echo progress' }),
        fauxHang('holding-live-run'),
      ],
    }),
  })
  await runtime.ready()
  const jobSession = await runtime.sessions.create({
    id: 'proc1-live-job',
    location: { environment: 'local', cwd },
  })
  await runtime.prompt(jobSession.id, { text: 'launch background job' })
  await runtime.waitForIdle(jobSession.id)

  const runSession = await runtime.sessions.create({
    id: 'proc1-live-run',
    location: { environment: 'local', cwd },
  })
  void runtime.prompt(runSession.id, { text: 'hold active run' })

  const db = openDatabase({ path: join(agentDir, 'vela.db'), readonly: true })
  try {
    const readyState = await waitUntil(() => {
      if (!existsSync(bgPidPath)) return undefined
      const bgPid = Number(readFileSync(bgPidPath, 'utf8').trim())
      if (!Number.isInteger(bgPid) || bgPid <= 0) return undefined
      const run = db.get<{ id: string; owner_token: string | null }>(
        `SELECT id, owner_token FROM runs WHERE session_id = ? AND status = 'running' LIMIT 1`,
        runSession.id,
      )
      const job = db.get<{ id: string }>(
        `SELECT id FROM background_jobs WHERE session_id = ? AND status = 'running' LIMIT 1`,
        jobSession.id,
      )
      if (!run?.owner_token || !job) return undefined
      const jobOwner = db.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key = ?',
        `bg_owner:${job.id}`,
      )
      const toolDone = db.get<{ id: string }>(
        `SELECT id FROM vela_tool_calls WHERE run_id = ? AND status = 'completed' LIMIT 1`,
        run.id,
      )
      if (!jobOwner || !toolDone) return undefined
      return {
        pid: process.pid,
        runSessionId: runSession.id,
        jobSessionId: jobSession.id,
        runId: run.id,
        runOwnerToken: run.owner_token,
        jobId: job.id,
        jobOwnerToken: JSON.parse(jobOwner.value_json) as string,
        bgPid,
      }
    }, 'active run and background job')
    process.stdout.write(`READY:${JSON.stringify(readyState)}\n`)
  } finally {
    db.close()
  }
  await new Promise(() => {})
}

if (mode === 'peer' || mode === 'recover') {
  const runtime = createRuntime({
    agentDir,
    hostEnv: { PATH: process.env.PATH },
    mcp: false,
    logger: silentLogger,
    defaultModel: createFauxModel({
      responses:
        mode === 'peer'
          ? [fauxText('peer reply ok')]
          : [
              fauxText('recovered run settled'),
              fauxText('recovered job noted'),
            ],
    }),
  })
  try {
    await runtime.ready()
    const recovery = await runtime.recover()
    let reply: string | undefined
    if (mode === 'peer') {
      const session = await runtime.sessions.create({
        id: 'proc2-peer',
        location: { environment: 'local', cwd },
      })
      await runtime.prompt(session.id, { text: 'hello from peer' })
      await runtime.waitForIdle(session.id)
      const page = await runtime.sessions.messages({ sessionId: session.id })
      reply = page.messages.find((m) => m.role === 'assistant')?.text
    } else {
      await Promise.all([
        runtime.waitForIdle('proc1-live-run'),
        runtime.waitForIdle('proc1-live-job'),
      ])
    }
    process.stdout.write(
      `RESULT:${JSON.stringify({ pid: process.pid, recovery, reply })}\n`,
    )
  } finally {
    await runtime.dispose()
  }
  process.exit(0)
}
