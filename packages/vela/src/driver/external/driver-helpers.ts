import type { VelaDatabase } from '../../db/index.ts'
import type { DriverTurnRequest } from '../../runtime/driver.ts'
import type { VelaRuntimeEngine } from '../../runtime/runtime.ts'
import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import type { ThinkingLevel } from '../../shared/provider-types.ts'
import { createLocalExecutionEnv } from '../execution/local.ts'
import { formatInboxItemText } from '../runtime-turn.ts'
import type { ExternalPrompt } from './transport.ts'
import { WireError, WireErrorClassifier } from './wire-errors.ts'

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
  let value: unknown
  try {
    value = JSON.parse(row.value_json)
  } catch {
    value = null
  }
  if (typeof value !== 'string' || !value.trim())
    throw Error(
      'Invalid saved permission mode. Choose a mode with sessions.setMode.',
    )
  return value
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

/** A direct refusal from the native CLI. An empty model list is inconclusive. */
export function authenticationError(id: ExternalDriverId, cause: unknown) {
  const classified =
    cause instanceof WireError
      ? cause.classified
      : WireErrorClassifier.classify({ engine: id, raw: cause })
  if (classified.kind === 'AuthError') {
    const cli = id === 'claude-code' ? 'Claude Code' : id
    return new WireError(
      { kind: 'AuthError', engine: id },
      `Authentication required. Check ${cli} credentials on the daemon host and retry.`,
    )
  }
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
    engine.admission.isBranching(id) ||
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
