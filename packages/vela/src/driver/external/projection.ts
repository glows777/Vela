import type { VelaDatabase } from '../../db/index.ts'
import {
  type DriverTurnRequest,
  type DriverTurnResult,
  LostRunOwnershipError,
} from '../../runtime/driver.ts'
import type { VelaMessage } from '../../shared/messages.ts'
import type { ProviderUsage } from '../../shared/provider-types.ts'
import { insertMessageRow, insertUsageRecord } from '../session/db-store.ts'
import type { NativeReport } from './transport.ts'

function append(
  db: VelaDatabase,
  run: DriverTurnRequest,
  id: string,
  message: VelaMessage,
  details?: Record<string, unknown>,
  extra?: Parameters<typeof insertMessageRow>[4],
  usage?: ProviderUsage,
) {
  if (
    db.get(
      'SELECT 1 FROM vela_messages WHERE session_id=? AND id=?',
      run.sessionId,
      id,
    )
  )
    return
  const leaf = db.get<{ leaf_message_id: string | null }>(
    'SELECT leaf_message_id FROM sessions WHERE id=?',
    run.sessionId,
  )!
  const { seq } = db.get<{ seq: number }>(
    'SELECT COALESCE(MAX(seq),0)+1 AS seq FROM vela_messages WHERE session_id=?',
    run.sessionId,
  )!
  const timestamp = new Date().toISOString()
  insertMessageRow(
    db,
    run.sessionId,
    {
      type: 'message',
      id,
      parentId: leaf.leaf_message_id,
      timestamp,
      message,
      details,
    },
    seq,
    { ...extra, runId: run.runId },
  )
  db.run(
    'UPDATE sessions SET leaf_message_id=?,updated_at=? WHERE id=?',
    id,
    timestamp,
    run.sessionId,
  )
  run.onEvent({
    type: 'message_committed',
    runId: run.runId,
    messageId: id,
    message,
    ...(usage && { usage }),
  })
}
export function projectInput(db: VelaDatabase, run: DriverTurnRequest) {
  db.transaction(() => {
    for (const item of run.inputs) {
      const text =
        item.payload.rawText ??
        item.payload.text ??
        (item.source === 'approval' ? item.payload.reason : undefined)
      if (typeof text !== 'string' || !text) continue
      append(
        db,
        run,
        `external-input-${item.id}`,
        { role: 'user', content: text },
        {
          ...(typeof item.payload.clientMessageId === 'string' && {
            clientMessageIds: [item.payload.clientMessageId],
          }),
          ...(Array.isArray(item.payload.attachments) && {
            attachments: item.payload.attachments,
          }),
        },
      )
    }
  })
}
export function projectResult(
  db: VelaDatabase,
  run: DriverTurnRequest,
  result: DriverTurnResult & { report?: NativeReport },
  driver: string,
  nativeId: string,
  thinking: string,
  tools: unknown[],
) {
  if (
    result.status !== 'completed' ||
    result.silent ||
    !run.onTerminalCommitInTx
  )
    return result
  return db.transaction(() => {
    if (
      !db.get(
        "SELECT 1 FROM runs WHERE id=? AND owner_token=? AND status='running'",
        run.runId,
        run.ownerToken,
      )
    )
      throw new LostRunOwnershipError(run.runId)
    const messageId = `external-reply-${run.runId}`
    const report = result.report ?? {}
    const key = `external-usage:${run.sessionId}`
    const saved = db.get<{ value_json: string }>(
      'SELECT value_json FROM kv_meta WHERE key=?',
      key,
    )
    const previous = saved
      ? (JSON.parse(saved.value_json) as {
          nativeId: string
          cost?: NativeReport['cost']
          stats?: NativeReport['stats']
        })
      : undefined
    const prior = previous?.nativeId === nativeId ? previous : undefined
    const stats = report.stats
    const baseline = report.before ?? prior?.stats
    const delta = (n: number | undefined, base: number | undefined) =>
      n !== undefined && base !== undefined && n >= base ? n - base : undefined
    const inputTokens = stats
      ? delta(stats.input, baseline?.input)
      : report.usage?.inputTokens
    const outputTokens = stats
      ? delta(stats.output, baseline?.output)
      : report.usage?.outputTokens
    const cacheReadTokens = stats
      ? delta(stats.cacheRead, baseline?.cacheRead)
      : (report.usage?.cachedReadTokens ?? undefined)
    const cacheWriteTokens = stats
      ? delta(stats.cacheWrite, baseline?.cacheWrite)
      : (report.usage?.cachedWriteTokens ?? undefined)
    const cost = stats
      ? delta(stats.cost, baseline?.cost)
      : report.cost?.currency === 'USD'
        ? delta(
            report.cost.amount,
            report.costBefore?.currency === 'USD'
              ? report.costBefore.amount
              : prior?.cost?.currency === 'USD'
                ? prior.cost.amount
                : 0,
          )
        : undefined
    const session = db.get<{ model: string | null }>(
      'SELECT model FROM sessions WHERE id=?',
      run.sessionId,
    )!
    const model = report.model ?? session.model ?? driver
    const usage: ProviderUsage = {
      ...(inputTokens !== undefined && {
        inputTokens:
          inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
      }),
      outputTokens,
      inputTokenDetails: {
        noCacheTokens: inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      },
      outputTokenDetails: {
        reasoningTokens: report.usage?.thoughtTokens ?? undefined,
      },
      raw: {
        driver,
        source: stats
          ? 'get_session_stats'
          : report.usage
            ? 'PromptResponse.usage'
            : 'unreported',
        report,
      },
    }
    append(
      db,
      run,
      messageId,
      {
        role: 'assistant',
        content: [
          ...(thinking ? [{ type: 'thinking' as const, text: thinking }] : []),
          { type: 'text', text: result.replyText ?? '' },
        ],
      },
      { ...(tools.length && { tools }) },
      {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd: cost,
        choice: { model },
      },
      usage,
    )
    insertUsageRecord(
      db,
      run.sessionId,
      {
        model,
        ts: Date.now(),
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        cacheReadTokens: cacheReadTokens ?? 0,
        cacheWriteTokens: cacheWriteTokens ?? 0,
        cost,
        usage,
      },
      { runId: run.runId, messageId },
    )
    db.run(
      'INSERT INTO kv_meta(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',
      key,
      JSON.stringify({
        nativeId,
        cost: report.cost ?? prior?.cost,
        stats: stats ?? prior?.stats,
      }),
      new Date().toISOString(),
    )
    run.onTerminalCommitInTx!({
      status: 'completed',
      replyText: result.replyText,
      assistantMessageId: messageId,
    })
    return { ...result, assistantMessageId: messageId, committedInTx: true }
  })
}
