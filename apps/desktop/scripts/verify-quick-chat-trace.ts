import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Event } from '../src/shared/bridge.ts'
import { withTimeout } from './verification-timeout.ts'
import { quickChatFauxTraceFile } from './verify-quick-chat-faux.ts'

type LocalSessionFrame = Extract<
  Extract<Event, { type: 'local' }>['value'],
  { type: 'session' }
>
type TracePage = {
  evaluate<T>(read: () => T | Promise<T>): Promise<T>
}
type Fixture = { data: string; evidence: string; prompt: string }

declare global {
  interface Window {
    quickChatSessionUpdates?: LocalSessionFrame[]
  }
}

// Keep the local/session frames the store merges. Their IDs carry the runtime sequence.
function observeQuickChatSessions(): undefined {
  const updates: LocalSessionFrame[] = []
  window.vela.onEvent((event) => {
    if (
      event.type === 'local' &&
      event.value.type === 'session' &&
      event.value.data.chatKind === 'quick'
    ) {
      updates.push(event.value)
    }
  })
  window.quickChatSessionUpdates = updates
}

// Read the durable submit receipt even if the renderer or its IPC is unresponsive.
function readQuickChatRuntimeTrace(data: string, prompt: string) {
  const db = new DatabaseSync(resolve(data, 'vela.db'), { readOnly: true })
  try {
    const receipts = db
      .prepare(`
      SELECT i.id AS inboxId, i.session_id AS sessionId, i.status AS inboxStatus,
             i.run_id AS runId, i.created_at AS submittedAt, s.project_id AS projectId,
             s.name AS title, s.state, s.driver, s.model,
             json_extract(i.payload_json, '$.clientMessageId') AS clientMessageId
      FROM inbox_events i JOIN sessions s ON s.id = i.session_id
      WHERE i.source = 'user' AND json_extract(i.payload_json, '$.text') = ?
      ORDER BY i.created_at
    `)
      .all(prompt)
    const transitions = db.prepare(`
      SELECT seq, payload_json FROM events WHERE session_id = ? AND type IN (
        'run_started', 'tool_started', 'tool_finished',
        'approval_requested', 'approval_resolved', 'run_finished'
      ) ORDER BY seq
    `)
    return receipts.map((receipt) => ({
      receipt,
      events: transitions.all(receipt.sessionId as string).map((row) => ({
        seq: row.seq,
        ...JSON.parse(String(row.payload_json)),
      })),
    }))
  } finally {
    db.close()
  }
}

async function readFauxTrace(data: string) {
  const raw = await readFile(resolve(data, quickChatFauxTraceFile), 'utf8')
  const records: unknown[] = []
  const errors: { line: number; error: string }[] = []
  for (const [index, line] of raw.trimEnd().split('\n').entries()) {
    try {
      records.push(JSON.parse(line))
    } catch (cause) {
      errors.push({ line: index + 1, error: String(cause) })
    }
  }
  return errors.length ? { records, errors } : records
}

async function capture<T>(read: () => T | Promise<T>) {
  try {
    return await read()
  } catch (cause) {
    return { error: String(cause) }
  }
}

function captureEvaluation<T>(
  page: TracePage,
  evaluate: () => T | Promise<T>,
  label: string,
) {
  return capture(() => withTimeout(page.evaluate(evaluate), 3_000, label))
}

async function reportQuickChatFailure(
  page: TracePage,
  { data, evidence, prompt }: Fixture,
  error: unknown,
  subscription: { error: string } | undefined,
) {
  const [runtime, faux, sessions, pendingApprovals, renderer] =
    await Promise.all([
      capture(() => readQuickChatRuntimeTrace(data, prompt)),
      capture(() => readFauxTrace(data)),
      captureEvaluation(
        page,
        () => window.vela.sessions('local', 'quick'),
        'Quick Chat session snapshot',
      ),
      captureEvaluation(
        page,
        () => window.vela.listApprovals(),
        'Quick Chat approval snapshot',
      ),
      captureEvaluation(
        page,
        () => ({
          draft: document.querySelector<HTMLTextAreaElement>(
            'textarea[aria-label="Message Vela"]',
          )?.value,
          transcript: document.querySelector('main')?.innerText.slice(-2_000),
          cards: [
            ...document.querySelectorAll<HTMLElement>(
              '[data-approval-kind="question"]',
            ),
          ].map((card) => ({
            id: card.dataset.approvalId,
            visible: card.checkVisibility({ visibilityProperty: true }),
            text: card.textContent,
          })),
          sessionUpdates: window.quickChatSessionUpdates,
        }),
        'Quick Chat renderer snapshot',
      ),
    ])
  const json = JSON.stringify(
    {
      failure: String(error),
      subscription,
      runtime,
      faux,
      desktop: { sessions, pendingApprovals },
      renderer,
    },
    null,
    2,
  )
  // Hosted CI keeps the failed step's log even when it skips the artifact upload.
  console.error(`Quick Chat question trace\n${json}`)
  await Bun.write(resolve(evidence, 'quick-chat-question.json'), json)
}

export async function withQuickChatQuestionTrace(
  page: TracePage,
  fixture: Fixture,
  verifyQuestion: () => Promise<void>,
) {
  // This listener belongs to the current document and ends on reload or close.
  const subscription = await captureEvaluation(
    page,
    observeQuickChatSessions,
    'Quick Chat session subscription',
  )
  if (subscription)
    console.error(
      `Could not observe Quick Chat session updates: ${subscription.error}`,
    )
  try {
    await verifyQuestion()
  } catch (error) {
    await reportQuickChatFailure(page, fixture, error, subscription).catch(
      (cause) => {
        console.error(`Could not write the Quick Chat trace: ${cause}`)
      },
    )
    throw error
  }
}
