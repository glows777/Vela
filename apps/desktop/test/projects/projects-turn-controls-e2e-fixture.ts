import { expect } from 'bun:test'
import type { Locator, Page } from 'playwright'
import type { HerdrRewindMode } from '../../src/shared/herdr.ts'
import type {
  ProjectMessage,
  ProjectMessageDeliveryMode,
  ProjectQueuedMessageSummary,
  ProjectTargetQueueState,
} from '../../src/shared/projects.ts'

export type TurnControlsE2EProbe = {
  stopTurnCalls: Array<{ projectSlug: string; target: string }>
  rewindCalls: Array<{
    projectSlug: string
    target: string
    messageId: string
    mode: HerdrRewindMode
  }>
}

declare global {
  interface Window {
    __turnControlsE2E?: TurnControlsE2EProbe
  }
}

/**
 * Init-script overlay layered atop `installProjectsE2EBridge` wiring Projects v3
 * `stopTurn`, `sendMessage(deliveryMode)`, `promoteQueuedMessage`,
 * `cancelQueuedMessage`, `listRewindPoints`, `previewRewind`, and `rewindMessage`.
 */
export function installProjectsTurnControlsE2EOverlay(): void {
  const probe: TurnControlsE2EProbe = {
    stopTurnCalls: [],
    rewindCalls: [],
  }
  window.__turnControlsE2E = probe

  const bridge = window.vela?.projects as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >
  const harness = window.__projectsE2E
  if (!bridge || !harness) return

  const baseSend = bridge.sendMessage
  const baseList = bridge.listMessages
  const baseInfo = bridge.info
  const queueByKey = new Map<string, ProjectQueuedMessageSummary[]>()
  const truncatedBeforeKey = new Map<string, ProjectMessage[]>()
  let seq = 0

  const getCurrentMessages = async (
    projectSlug: string,
    target: string,
  ): Promise<ProjectMessage[]> => {
    const key = `${projectSlug}:${target}`
    const override = truncatedBeforeKey.get(key)
    if (override) return override
    const page = (await baseList({ projectSlug, target })) as {
      messages: ProjectMessage[]
    }
    return page.messages
  }

  bridge.listMessages = async (rawInput: unknown) => {
    const input = rawInput as { projectSlug: string; target?: string }
    const target = input.target ?? 'channel'
    const key = `${input.projectSlug}:${target}`
    const override = truncatedBeforeKey.get(key)
    if (override) {
      return {
        projectSlug: input.projectSlug,
        target,
        messages: structuredClone(override),
        hasMore: false,
      }
    }
    return await baseList(rawInput)
  }

  bridge.sendMessage = async (rawInput: unknown) => {
    const input = rawInput as {
      projectSlug: string
      target?: string
      content: string
      deliveryMode?: ProjectMessageDeliveryMode
    }
    const target = input.target ?? 'channel'
    const key = `${input.projectSlug}:${target}`
    if (input.deliveryMode === 'queue') {
      const queuedItem: ProjectQueuedMessageSummary = {
        id: `pq_e2e_${++seq}`,
        content: input.content,
        createdAt: Date.now(),
        attachments: [],
      }
      const items = [...(queueByKey.get(key) ?? []), queuedItem]
      queueByKey.set(key, items)
      const queueState: ProjectTargetQueueState = {
        items: structuredClone(items),
        paused: false,
      }
      harness.emitProjectEvent({
        type: 'project_queue_changed',
        projectSlug: input.projectSlug,
        target,
        queue: queueState,
      })
      return {
        projectSlug: input.projectSlug,
        target,
        delivery: 'queued',
        queuedItem: structuredClone(queuedItem),
      }
    }
    truncatedBeforeKey.delete(key)
    const res = (await baseSend(rawInput)) as {
      projectSlug: string
      target: string
      message?: ProjectMessage
    }
    return {
      ...res,
      delivery: input.deliveryMode === 'steer' ? 'steered' : 'delivered',
    }
  }

  bridge.stopTurn = async (rawInput: unknown) => {
    const input = rawInput as { projectSlug: string; target?: string }
    const target = input.target ?? 'channel'
    probe.stopTurnCalls.push({ projectSlug: input.projectSlug, target })
    const info = (await baseInfo({ projectSlug: input.projectSlug })) as {
      project: { mainTerminalAddress: string | null }
      threads: Array<{ id: string; terminalAddress: string }>
    }
    const addr =
      target === 'channel'
        ? (info.project.mainTerminalAddress ?? undefined)
        : info.threads.find((th) => th.id === target)?.terminalAddress
    if (addr) harness.interruptedAddresses.push(addr)
    const status = {
      projectSlug: input.projectSlug,
      target,
      phase: 'stopped' as const,
      updatedAt: Date.now(),
    }
    harness.emitProjectEvent({
      type: 'project_turn_state_changed',
      projectSlug: input.projectSlug,
      target,
      status,
    })
    return {
      projectSlug: input.projectSlug,
      target,
      stopped: true,
      hadInFlightTurn: true,
      interruptedTerminal: Boolean(addr),
      ...(addr ? { terminalAddress: addr } : {}),
      turnStatus: status,
    }
  }

  const publishQueue = (
    projectSlug: string,
    target: string,
    items: ProjectQueuedMessageSummary[],
  ): ProjectTargetQueueState => {
    const queueState: ProjectTargetQueueState = {
      items: structuredClone(items),
      paused: false,
    }
    harness.emitProjectEvent({
      type: 'project_queue_changed',
      projectSlug,
      target,
      queue: queueState,
    })
    return queueState
  }

  const readQueueArgs = (rawInput: unknown) => {
    const parsed = rawInput as {
      projectSlug: string
      target?: string
      itemId?: string
    }
    const target = parsed.target ?? 'channel'
    const key = `${parsed.projectSlug}:${target}`
    return {
      projectSlug: parsed.projectSlug,
      target,
      itemId: parsed.itemId,
      key,
      cur: queueByKey.get(key) ?? [],
    }
  }

  bridge.promoteQueuedMessage = async (rawInput: unknown) => {
    const { projectSlug, target, itemId, key, cur } = readQueueArgs(rawInput)
    const idx = itemId ? cur.findIndex((it) => it.id === itemId) : 0
    const popped = idx >= 0 ? cur.splice(idx, 1)[0] : undefined
    queueByKey.set(key, cur)
    const queueState = publishQueue(projectSlug, target, cur)
    if (!popped) {
      return { projectSlug, target, promoted: false, queue: queueState }
    }
    const sent = (await baseSend({
      projectSlug,
      target,
      content: popped.content,
    })) as { message: ProjectMessage }
    return {
      projectSlug,
      target,
      promoted: true,
      delivery: 'steered',
      message: sent.message,
      queue: queueState,
    }
  }

  bridge.cancelQueuedMessage = async (rawInput: unknown) => {
    const { projectSlug, target, itemId, key, cur } = readQueueArgs(rawInput)
    let removedCount = 0
    let cancelledItem: ProjectQueuedMessageSummary | undefined
    if (itemId) {
      const idx = cur.findIndex((it) => it.id === itemId)
      if (idx >= 0) {
        cancelledItem = cur.splice(idx, 1)[0]
        removedCount = 1
      }
    } else {
      removedCount = cur.length
      cur.length = 0
    }
    queueByKey.set(key, cur)
    const queueState = publishQueue(projectSlug, target, cur)
    return {
      projectSlug,
      target,
      removedCount,
      ...(cancelledItem
        ? { cancelledItem: structuredClone(cancelledItem) }
        : {}),
      queue: queueState,
    }
  }

  bridge.listRewindPoints = async (rawInput: unknown) => {
    const input = rawInput as { projectSlug: string; target?: string }
    const target = input.target ?? 'channel'
    const list = await getCurrentMessages(input.projectSlug, target)
    const info = (await baseInfo({ projectSlug: input.projectSlug })) as {
      project: { mainTerminalAddress: string | null }
      threads: Array<{ id: string }>
    }
    const humans = list.filter((m) => m.author.kind === 'human')
    return {
      projectSlug: input.projectSlug,
      target,
      supported: true,
      agent: 'claude',
      terminalAddress:
        info.project.mainTerminalAddress ?? 'local/main-vela-core',
      canRestoreConversation: true,
      canRestoreCode: false,
      hasThreads: target === 'channel' && info.threads.length > 0,
      points: humans.map((m) => ({
        projectMessageId: m.id,
        sessionMessageId: `sess_${m.id}`,
        content: m.content,
        timestamp: m.timestamp,
        canRestoreCode: false,
        modes: ['conversation' as const],
      })),
    }
  }

  bridge.previewRewind = async () => ({
    available: false,
    filesChanged: 0,
    insertions: 0,
    deletions: 0,
    files: [],
  })

  bridge.rewindMessage = async (rawInput: unknown) => {
    const input = rawInput as {
      projectSlug: string
      target?: string
      messageId: string
      mode?: HerdrRewindMode
    }
    const target = input.target ?? 'channel'
    const mode = input.mode ?? 'conversation'
    probe.rewindCalls.push({
      projectSlug: input.projectSlug,
      target,
      messageId: input.messageId,
      mode,
    })
    const key = `${input.projectSlug}:${target}`
    const list = await getCurrentMessages(input.projectSlug, target)
    const idx = list.findIndex((m) => m.id === input.messageId)
    if (idx < 0) {
      return { ok: false, code: 'message_not_found', message: 'Not found' }
    }
    const restoredContent = list[idx]!.content
    const remaining = list.slice(0, idx)
    truncatedBeforeKey.set(key, remaining)
    harness.emitProjectEvent({
      type: 'project_messages_replaced',
      projectSlug: input.projectSlug,
      target,
      messages: structuredClone(remaining),
      hasMore: false,
    })
    return {
      ok: true,
      projectSlug: input.projectSlug,
      target,
      mode,
      rewoundMessageId: input.messageId,
      restoredContent,
      removedCount: list.length - remaining.length,
      filesChanged: 0,
      terminalAddress: 'local/main-vela-core',
    }
  }
}

export async function verifyProjectTurnControlsAndRewindE2E(
  page: Page,
  mainPane: Locator,
  mainInput: Locator,
  waitUntil: (
    check: () => Promise<boolean>,
    label: string,
    timeoutMs?: number,
  ) => Promise<void>,
): Promise<void> {
  // 6.0 Mid-turn Queue Dock (Enter queues visibly, Steer promotes) + clean Stop via `projects.stopTurn`
  await mainInput.fill('Queued follow-up in E2E')
  await mainInput.press('Enter')
  const queueDock = mainPane.locator('[data-herdr-queue-dock="true"]')
  await queueDock.waitFor()
  expect(await queueDock.innerText()).toContain('Queued follow-up in E2E')
  await queueDock.locator('[data-queue-action="steer"]').click()
  await waitUntil(
    async () => (await queueDock.count()) === 0,
    'Queue Dock cleared after promoting item',
  )
  await mainPane.getByRole('button', { name: 'Stop', exact: true }).click()
  await waitUntil(
    () =>
      page.evaluate(
        () =>
          window.__turnControlsE2E!.stopTurnCalls.some(
            (c) => c.projectSlug === 'vela-core' && c.target === 'channel',
          ) &&
          window.__projectsE2E!.interruptedAddresses.includes(
            'local/main-vela-core',
          ),
      ),
    'Stop button invoked projects.stopTurn and interrupted live Main terminal',
  )

  // 6.0b Human Message Action Bar Rewind Dialog (with Main Channel Threads-untouched notice)
  const promotedHumanRow = mainPane
    .locator('[data-project-message-author="human"]', {
      hasText: 'Queued follow-up in E2E',
    })
    .first()
  await promotedHumanRow.hover()
  await promotedHumanRow.getByRole('button', { name: 'Rewind to here' }).click()
  const rewindDialog = page.locator('[data-project-rewind-dialog="true"]')
  await rewindDialog.waitFor()
  await rewindDialog
    .locator('[data-project-rewind-threads-note="true"]')
    .waitFor()
  await rewindDialog.locator('[data-project-rewind-confirm="true"]').click()
  await waitUntil(
    async () =>
      (await page
        .locator('[data-project-message-author="human"]', {
          hasText: 'Queued follow-up in E2E',
        })
        .count()) === 0,
    'Rewind removed target message from Main Channel stream',
  )
  expect(await mainInput.inputValue()).toBe('Queued follow-up in E2E')
  await mainInput.fill('')
}
