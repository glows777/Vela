import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ApprovalRecord,
  createRuntime,
  type RuntimeEvent,
} from '@glows777/vela'
import { createFauxModel, fauxToolCall } from '@glows777/vela/testing'
import {
  listDesktopApprovals,
  resolveDesktopApproval,
  toPendingApproval,
} from '../src/main/runtime-approvals.ts'
import { DesktopClientIdTracker } from '../src/main/runtime-bridge.ts'
import { publishDesktopRuntimeEvent } from '../src/main/runtime-events.ts'
import type { Event, Session } from '../src/shared/bridge.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('toPendingApproval normalizes wait_for_input questions and extension tool approvals', () => {
  const questionRecord: ApprovalRecord = {
    id: 'apr-q',
    sessionId: 'sess-1',
    runId: 'run-1',
    toolName: 'wait_for_input',
    summary: 'Which database?',
    input: {
      question: 'Which database should we use?',
      reason: 'Pick storage before generating migrations.',
      options: [
        {
          id: 'pg',
          label: 'Postgres',
          description: 'Recommended for production',
          recommended: true,
        },
        { id: 'sqlite', label: 'SQLite' },
      ],
    },
    status: 'pending',
    createdAt: '2026-12-07T10:00:00.000Z',
  }

  expect(toPendingApproval(questionRecord)).toEqual({
    id: 'apr-q',
    sessionId: 'sess-1',
    runId: 'run-1',
    toolName: 'wait_for_input',
    kind: 'question',
    summary: 'Which database?',
    question: 'Which database should we use?',
    reason: 'Pick storage before generating migrations.',
    options: [
      {
        id: 'pg',
        label: 'Postgres',
        description: 'Recommended for production',
        recommended: true,
      },
      { id: 'sqlite', label: 'SQLite' },
    ],
    input: questionRecord.input,
    createdAt: '2026-12-07T10:00:00.000Z',
  })

  const toolRecord: ApprovalRecord = {
    id: 'apr-t',
    sessionId: 'sess-1',
    runId: 'run-1',
    toolCallRowId: 12,
    toolCallId: 'tc-12',
    toolName: 'deploy_preview',
    summary: 'Deploy preview environment',
    input: { target: 'staging', dryRun: false },
    status: 'pending',
    createdAt: '2026-12-07T10:01:00.000Z',
  }

  expect(toPendingApproval(toolRecord)).toEqual({
    id: 'apr-t',
    sessionId: 'sess-1',
    runId: 'run-1',
    toolCallId: 'tc-12',
    toolName: 'deploy_preview',
    kind: 'tool_approval',
    summary: 'Deploy preview environment',
    input: { target: 'staging', dryRun: false },
    createdAt: '2026-12-07T10:01:00.000Z',
  })

  const gatedWaitRecord: ApprovalRecord = {
    id: 'apr-w-exec',
    sessionId: 'sess-1',
    runId: 'run-1',
    toolCallRowId: 15,
    toolCallId: 'tc-15',
    toolName: 'wait_for_input',
    summary: 'Approve calling wait_for_input',
    input: {
      question: 'Which database?',
      options: [{ id: 'pg', label: 'Postgres' }],
    },
    status: 'pending',
    createdAt: '2026-12-07T10:02:00.000Z',
  }

  expect(toPendingApproval(gatedWaitRecord).kind).toBe('tool_approval')

  const nativePermissionRecord: ApprovalRecord = {
    id: 'apr-native-perm',
    sessionId: 'sess-1',
    runId: 'run-1',
    toolName: 'wait_for_input',
    summary:
      'Allow Codex to run rm -rf build-cache?\nReason: needs write access',
    input: {
      native: {
        kind: 'permission',
        request: {
          method: 'item/commandExecution/requestApproval',
          itemId: 'cmd-1',
        },
      },
      question:
        'Allow Codex to run rm -rf build-cache?\nReason: needs write access',
      reason:
        'Allow Codex to run rm -rf build-cache?\nReason: needs write access',
      options: [
        { id: 'accept', label: 'Allow once' },
        { id: 'decline', label: 'Deny' },
      ],
    },
    status: 'pending',
    createdAt: '2026-12-07T10:03:00.000Z',
  }
  const mappedPermission = toPendingApproval(nativePermissionRecord)
  expect(mappedPermission).toMatchObject({
    id: 'apr-native-perm',
    kind: 'tool_approval',
    replyMode: 'choice',
    question:
      'Allow Codex to run rm -rf build-cache?\nReason: needs write access',
    options: [
      { id: 'accept', label: 'Allow once' },
      { id: 'decline', label: 'Deny' },
    ],
  })
  expect(mappedPermission.input).not.toHaveProperty('native')

  const nativeFormRecord: ApprovalRecord = {
    ...nativePermissionRecord,
    id: 'apr-native-form',
    input: {
      native: { kind: 'form' },
      question: 'Enter workspace folder',
      reason: 'Required to continue',
    },
  }
  expect(toPendingApproval(nativeFormRecord)).toMatchObject({
    id: 'apr-native-form',
    kind: 'question',
    replyMode: 'answer',
  })
})

test('listDesktopApprovals and resolveDesktopApproval support wait_for_input options, tool denial, and stamp decidedBy=Vela app', async () => {
  const agentDir = tempDir('vela-approvals-agent-')
  const workspace = tempDir('vela-approvals-ws-')
  const rt = createRuntime({
    agentDir,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('wait_for_input', {
          question: 'Choose target',
          reason: 'Need a deploy target.',
          options: [
            { id: 'staging', label: 'Staging', recommended: true },
            { id: 'prod', label: 'Production' },
          ],
        }),
        'Proceeding with Staging.',
        fauxToolCall('bash', { command: 'rm -rf tmp-preview' }),
        'Skipped destructive command.',
      ],
    }),
    toolApprovalCheck: async (toolName) =>
      toolName === 'bash'
        ? { requireApproval: true, summary: 'Run cleanup shell command' }
        : { requireApproval: false },
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const resolvedEvents: Extract<RuntimeEvent, { type: 'approval_resolved' }>[] =
    []
  const unsub = rt.events.subscribe((event) => {
    if (event.type === 'approval_resolved') {
      resolvedEvents.push(event)
    }
  })
  cleanups.push(unsub)

  const project = await rt.projects.create({
    name: 'ApprovalsProj',
    cwd: workspace,
    hubSessionId: false,
  })
  const session = await rt.sessions.create({
    projectId: project.id,
    kind: 'work',
    name: 'Deploy check',
    location: { environment: 'local', cwd: workspace },
  })

  await rt.prompt(session.id, { text: 'Start deploy check' })
  await rt.waitForIdle(session.id)

  const pendingQuestion = await listDesktopApprovals(rt, session.id)
  expect(pendingQuestion).toHaveLength(1)
  expect(pendingQuestion[0]?.kind).toBe('question')
  expect(pendingQuestion[0]?.question).toBe('Choose target')
  expect(pendingQuestion[0]?.options?.map((o) => o.id)).toEqual([
    'staging',
    'prod',
  ])

  const allPending = await listDesktopApprovals(rt)
  expect(allPending.map((item) => item.id)).toContain(pendingQuestion[0]!.id)

  expect(
    await resolveDesktopApproval(rt, {
      approvalId: pendingQuestion[0]!.id,
      decision: 'approved',
      optionId: 'staging',
    }),
  ).toBe(true)
  expect(await listDesktopApprovals(rt, session.id)).toEqual([])

  await rt.waitForIdle(session.id)
  expect(resolvedEvents[0]).toMatchObject({
    type: 'approval_resolved',
    approvalId: pendingQuestion[0]!.id,
    decision: 'approved',
    optionId: 'staging',
    decidedBy: 'Vela app',
  })

  await rt.prompt(session.id, { text: 'Run cleanup' })
  await rt.waitForIdle(session.id)

  const pendingTool = await listDesktopApprovals(rt, session.id)
  expect(pendingTool).toHaveLength(1)
  expect(pendingTool[0]?.kind).toBe('tool_approval')
  expect(pendingTool[0]?.toolName).toBe('bash')

  expect(
    await resolveDesktopApproval(rt, {
      approvalId: pendingTool[0]!.id,
      decision: 'denied',
      reason: 'Use dry-run instead',
    }),
  ).toBe(true)

  await rt.waitForIdle(session.id)
  expect(await listDesktopApprovals(rt, session.id)).toEqual([])
  expect(resolvedEvents[1]).toMatchObject({
    type: 'approval_resolved',
    approvalId: pendingTool[0]!.id,
    decision: 'denied',
    reason: 'Use dry-run instead',
    decidedBy: 'Vela app',
  })
})

test('publishDesktopRuntimeEvent forwards Lark approval_requested and approval_resolved as session updates', () => {
  const published: Event[] = []
  const session: Session = {
    channel: 'lark',
    sessionId: 'lark-sess-1',
    chatId: 'oc_chat_1',
    chatKind: 'group',
    projectId: 'proj-lark',
    topic: { rootId: 'om_root_1', threadId: 'omt_1' },
    task: 'Check prod',
    state: 'waiting',
    requester: { id: 'lark', name: 'Lark' },
    updatedAt: '2026-12-07T10:00:00.000Z',
  }

  for (const type of ['approval_requested', 'approval_resolved'] as const) {
    const event =
      type === 'approval_requested'
        ? {
            version: 1 as const,
            seq: 1,
            sessionId: session.sessionId,
            runId: 'run-1',
            timestamp: '2026-12-07T10:00:00.000Z',
            type,
            approvalId: 'apr-1',
            toolCallId: 'tc-1',
            toolName: 'wait_for_input',
            summary: 'Confirm?',
            input: {},
          }
        : {
            version: 1 as const,
            seq: 2,
            sessionId: session.sessionId,
            runId: 'run-1',
            timestamp: '2026-12-07T10:00:01.000Z',
            type,
            approvalId: 'apr-1',
            decision: 'approved' as const,
          }

    publishDesktopRuntimeEvent({
      event,
      info: {
        session,
        chatId: session.chatId,
        channel: 'lark',
        isUnusedLarkHub: false,
      },
      clientIdTracker: new DesktopClientIdTracker(),
      retryTimersBySession: new Map(),
      isDisposed: () => false,
      publish: (ev) => published.push(ev),
    })
  }

  const sessionEvents = published.filter((ev) => ev.type === 'session')
  expect(sessionEvents).toHaveLength(2)
  expect(sessionEvents.every((ev) => ev.channel === 'lark')).toBe(true)
})
