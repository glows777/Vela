import type { VelaDatabase } from '../../db/index.ts'
import type { DriverTurnRequest } from '../../runtime/driver.ts'
import type { VelaRuntimeEngine } from '../../runtime/runtime.ts'
import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import type { ThinkingLevel } from '../../shared/provider-types.ts'
import { createLocalExecutionEnv } from '../execution/local.ts'
import { formatInboxItemText } from '../runtime-turn.ts'
import type { ExternalPrompt } from './transport.ts'

const THINKING_LEVELS = new Set<ThinkingLevel>([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

function externalModeKey(sessionId: string): string {
  return `external-mode:${sessionId}`
}

export function readExternalMode(
  db: VelaDatabase,
  sessionId: string,
): string | undefined {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    externalModeKey(sessionId),
  )
  if (!row) return undefined
  try {
    const parsed = JSON.parse(row.value_json)
    return typeof parsed === 'string' && parsed.trim() ? parsed : undefined
  } catch {
    return undefined
  }
}

export function writeExternalMode(
  db: VelaDatabase,
  sessionId: string,
  mode: string,
): void {
  db.run(
    'INSERT INTO kv_meta(key, value_json, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    externalModeKey(sessionId),
    JSON.stringify(mode),
    new Date().toISOString(),
  )
}

export function clearExternalMode(db: VelaDatabase, sessionId: string): void {
  db.run('DELETE FROM kv_meta WHERE key = ?', externalModeKey(sessionId))
}

export function parseBlankModel(driver: ExternalDriverId, ref: string): string {
  const next = ref.trim()
  if (!next) throw Error('Model must be a non-empty string')
  if (driver === 'pi') {
    const slash = next.indexOf('/')
    if (slash < 1 || slash === next.length - 1)
      throw Error('Pi models require provider/modelId')
  }
  return next
}

export function parseBlankThinkingLevel(level: string): ThinkingLevel {
  const next = level.trim() as ThinkingLevel
  if (!THINKING_LEVELS.has(next))
    throw Error(`Unavailable thinking level: ${level}`)
  return next
}

export function parseBlankMode(mode: string): string {
  const next = mode.trim()
  if (!next) throw Error('Mode must be a non-empty string')
  return next
}

/** ACP authRequired or a direct refusal from the native CLI. An empty model list is inconclusive. */
export function authenticationError(id: ExternalDriverId, cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause)
  if (
    (cause instanceof Error && 'code' in cause && cause.code === -32000) ||
    /\b(authentication required|not authenticated|not logged in|login required|invalid api key|unauthenticated|401 unauthorized)\b/i.test(
      message,
    )
  ) {
    const cli = id === 'claude-code' ? 'Claude Code' : id
    return Error(
      `Authentication required. Check ${cli} credentials on the daemon host and retry.`,
    )
  }
}

export function isAcpInvalidParams(error: unknown): boolean {
  let current: unknown = error
  while (typeof current === 'object' && current !== null) {
    if ('code' in current && current.code === -32602) return true
    current = 'cause' in current ? current.cause : null
  }
  return false
}

export function idleExternalSession<
  C extends {
    session: { externalSessionId: string | null; leafMessageId: string | null }
  },
>(
  engine: VelaRuntimeEngine,
  entries: Map<string, { run?: unknown; decisions: { runId?: unknown } }>,
  branches: Map<string, Promise<void>>,
  id: string,
  context: (id: string) => C,
): C {
  const active = entries.get(id)
  if (
    active?.run ||
    active?.decisions.runId ||
    branches.has(id) ||
    engine.isSessionBusy(id) ||
    engine.admission.isPreparingFirstPrompt(id)
  )
    throw Error('Session is busy')
  return context(id)
}

export function isBlankExternal(
  session: { externalSessionId: string | null; leafMessageId: string | null },
  active: unknown,
): boolean {
  return !session.externalSessionId && !session.leafMessageId && !active
}

export async function promptInput(
  engine: VelaRuntimeEngine,
  run: DriverTurnRequest,
  cwd: string,
): Promise<ExternalPrompt> {
  const env = createLocalExecutionEnv({ cwd })
  const text: string[] = []
  const images: ExternalPrompt['images'] = []
  for (const item of run.inputs) {
    const { text: body } = await formatInboxItemText(item, {
      resolveEnv: async () => env,
      signal: run.abortSignal,
    })
    if (body) text.push(body)
    const attachments = item.payload.attachments as
      | Array<{
          blobId: string
          name: string
          mimeType?: string
          inlineOnly?: boolean
        }>
      | undefined
    for (const att of attachments ?? []) {
      if (att.mimeType?.startsWith('image/')) {
        const bytes = await engine.blobs.readOwnedBytes(
          att.blobId,
          run.sessionId,
          run.abortSignal,
        )
        images.push({
          type: 'image',
          mimeType: att.mimeType,
          data: Buffer.from(bytes).toString('base64'),
        })
      }
      if (!att.inlineOnly)
        text.push(
          `[file: ${att.name}, saved at ${await engine.blobs.materializeIntoEnv(att.blobId, env, run.sessionId, run.abortSignal)}]`,
        )
    }
  }
  return {
    id: crypto.randomUUID(),
    inputIds: run.inputs.map((item) => item.id),
    text: text.join('\n\n'),
    images,
  }
}
