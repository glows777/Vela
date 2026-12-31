/**
 * Subdomain wiring for Herdr session lifecycle & relaunch guards: idle
 * Auto-Sleep, rate-limit Snoozed auto-resume, `/goal`/`/loop` ongoing work
 * awareness, permission switching, rewind/branch, and PTY headroom reclamation.
 * Keeps `runtime-services.ts` concise and Electron-free.
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  HerdrParsedApproval,
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { DEFAULT_AUTO_SLEEP_MINUTES } from '../../shared/herdr-ops.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type { MdxPreviewRenderer } from '../../shared/intelligent-ui/mdx-preview.ts'
import { extractLatestAssistantPreviewAsync } from '../notification-hud-model.ts'
import { isGenericApprovalTitle } from './approval-parser.ts'
import { getHerdrApproval } from './approval-service.ts'
import { readPendingApprovalToolCalls } from './approval-subagent-calls.ts'
import type { HerdrAttachRegistry } from './attach-registry.ts'
import {
  createHerdrBranchService,
  type LocalVelaSessionForker,
} from './branch.ts'
import { HerdrAgyStatusArbitrator } from './chat-busy.ts'
import type { HerdrCheckpointStore } from './checkpoints.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrClientPresence } from './client-presence.ts'
import { deliverTerminalPrompt } from './commands.ts'
import { HerdrDisconnectedService } from './disconnected-service.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import {
  HerdrNotificationController,
  type HerdrNotificationControllerOptions,
} from './notifications.ts'
import { HerdrOngoingService } from './ongoing-service.ts'
import type { SessionBinding } from './parsers/types.ts'
import { HerdrPermissionService } from './permission-service.ts'
import { runWithPtyReclamation } from './pty-headroom.ts'
import type { HerdrQueueService } from './queue-service.ts'
import { resumeHerdrTerminal } from './resume-terminal.ts'
import { HerdrRewindService } from './rewind.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import {
  HerdrSleepService,
  type HerdrSleepServiceOptions,
} from './sleep-service.ts'
import { HerdrSnoozeService } from './snooze-service.ts'
import { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import {
  createManagedTerminalLifecycle,
  type ManagedTerminalLifecycle,
} from './terminal-lifecycle/index.ts'
import type {
  HerdrTranscriptService,
  VelaMessagesFetcher,
} from './transcript-service.ts'
import {
  HerdrTransportRetryService,
  type TransportRetryDeps,
} from './transport-retry.ts'
import {
  applyManagedDirectoryTrustToArgv,
  type ManagedTrustPolicy,
} from './worktree-trust.ts'

export function createHerdrLifecycleServices(params: {
  client: HerdrClient
  registry: HerdrAttachRegistry
  presence: HerdrClientPresence
  transcriptService: HerdrTranscriptService
  queueService: HerdrQueueService
  checkpointStore: HerdrCheckpointStore
  getCachedTranscriptMeta: (
    address: string,
  ) => { permissionMode?: string; messageCount: number } | null
  fetchVelaMessages?: VelaMessagesFetcher
  forkLocalVelaSession?: LocalVelaSessionForker
  resolveActiveBinding: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  notifySent: (address: string) => void
  readLatestAssistantText: (address: string) => Promise<string | null>
  getSettings: () => HerdrSettings
  launchOptions: HerdrLaunchOptions
  onSnoozed: (address: string) => void
  onSyncNotificationActiveTerminals: () => void
  onNavigateTerminal?: (address: string) => void
  getNotificationLocale?: () => SupportedLocale | undefined
  sleepOptions?: Partial<
    Pick<
      HerdrSleepServiceOptions,
      | 'sweepIntervalMs'
      | 'restIdleMs'
      | 'restRecheckMs'
      | 'restStaticWaitMs'
      | 'quitGraceMs'
      | 'wakeReadyTimeoutMs'
      | 'pollMs'
      | 'psRunner'
      | 'readPtyUsage'
      | 'killProcessGroup'
    >
  >
  retryOptions?: Partial<Pick<TransportRetryDeps, 'delaysMs' | 'retryPrompt'>>
  userDataDir?: string
  homeDir?: string
  transcriptHomeDir?: string
  agyDataDir?: string
  env?: NodeJS.ProcessEnv
  velaAgentDir?: string
}): {
  terminalLifecycle: ManagedTerminalLifecycle
  sleepService: HerdrSleepService
  ongoingService: HerdrOngoingService
  activeSubagentsService: HerdrActiveSubagentsService
  agyStatusArbitrator: HerdrAgyStatusArbitrator
  snoozeService: HerdrSnoozeService
  disconnectedService: HerdrDisconnectedService
  permissionService: HerdrPermissionService
  rewindService: HerdrRewindService
  branchService: ReturnType<typeof createHerdrBranchService>
  transportRetryService: HerdrTransportRetryService
  withPtyReclamation: <T>(action: () => Promise<T>) => Promise<T>
  launchTerminalWithReclamation: (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ) => Promise<HerdrTerminal>
  handleRelaunched: (oldAddress: string, newAddress: string) => void
} {
  const {
    client,
    registry,
    presence,
    transcriptService,
    queueService,
    checkpointStore,
    getCachedTranscriptMeta,
    fetchVelaMessages,
    forkLocalVelaSession,
    resolveActiveBinding,
    notifySent,
    readLatestAssistantText,
    getSettings,
    launchOptions,
    onSnoozed,
    onSyncNotificationActiveTerminals,
    onNavigateTerminal,
    getNotificationLocale,
    sleepOptions,
    retryOptions,
    userDataDir,
    homeDir,
    transcriptHomeDir,
    agyDataDir,
    env,
    velaAgentDir,
  } = params

  const ongoingService = new HerdrOngoingService({
    client,
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    homeDir: transcriptHomeDir ?? homeDir,
    env,
    velaAgentDir,
  })

  const activeSubagentsService = new HerdrActiveSubagentsService({
    client,
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    homeDir: transcriptHomeDir ?? homeDir,
    agyDataDir,
    env,
  })

  const agyStatusArbitrator = new HerdrAgyStatusArbitrator({
    client,
    transcriptService,
  })

  let sleepService!: HerdrSleepService
  let snoozeService!: HerdrSnoozeService
  let disconnectedService!: HerdrDisconnectedService
  const withPtyReclamation = <T>(action: () => Promise<T>): Promise<T> =>
    runWithPtyReclamation(action, {
      reclaimForLaunch: (need, reason) =>
        sleepService.reclaimIdleSleepingPtys(need, reason),
      readUsage: sleepOptions?.readPtyUsage,
      locale: getNotificationLocale,
    })
  const launchTerminalWithReclamation = (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ): Promise<HerdrTerminal> =>
    withPtyReclamation(() =>
      launchHerdrTerminal(client, input, {
        ...launchOptions,
        ...(extra?.managedTrustPolicy
          ? { managedTrustPolicy: extra.managedTrustPolicy }
          : {}),
      }),
    )

  const handleRelaunched = (oldAddress: string, newAddress: string) => {
    const res = presence.handleRelaunched(oldAddress, newAddress)
    if (res.activeChanged) onSyncNotificationActiveTerminals()
    if (res.wasViewed) onNavigateTerminal?.(newAddress)
  }

  sleepService = new HerdrSleepService({
    client,
    launchTerminal: launchTerminalWithReclamation,
    prepareShellWakeArgv: launchOptions.worktreeService
      ?.prepareManagedDirectoryTrust
      ? (rec, resumeArgv, managedTrustPolicy) =>
          applyManagedDirectoryTrustToArgv({
            engine: rec.agent,
            machine: null,
            cwd: rec.cwd ?? undefined,
            argv: resumeArgv,
            home: launchOptions.home ?? homeDir,
            env: launchOptions.env,
            explicitPolicy: managedTrustPolicy,
            prepareTrust: (req) =>
              launchOptions.worktreeService!.prepareManagedDirectoryTrust!(req),
            resolveRepoRoot: launchOptions.worktreeService!
              .resolveManagedWorktreeRepoRoot
              ? (m, p) =>
                  launchOptions.worktreeService!
                    .resolveManagedWorktreeRepoRoot!(m, p)
              : undefined,
          })
      : undefined,
    resolveActiveBinding,
    markTerminalClosed: (address) =>
      transcriptService.markTerminalClosed(address),
    isViewed: (address) =>
      presence.isViewed(address, (a) => registry.hasActiveAttach(a)),
    hasDraftOrTyping: (address) =>
      registry.hasActiveAttach(address, true) || presence.hasGuiDraft(address),
    hasQueuedMessages: (address) =>
      Boolean(queueService.getQueuesSnapshot()[address]?.items.length),
    isOngoing: (address) => ongoingService.isOngoing(address),
    checkOngoingBeforeSleep: (address) =>
      ongoingService.checkIsOngoingFresh(address),
    hasActiveSubagents: (address) =>
      activeSubagentsService.hasActiveSubagents(address),
    checkActiveSubagentsBeforeSleep: (address) =>
      activeSubagentsService.checkHasActiveSubagentsFresh(address),
    isSnoozeWakeImminent: (address) => snoozeService.isWakeImminent(address),
    getAutoSleepMinutes: () =>
      getSettings().autoSleepMinutes ?? DEFAULT_AUTO_SLEEP_MINUTES,
    getInjectHostContext: () => getSettings().injectHostContext,
    onRelaunched: handleRelaunched,
    stateDir: userDataDir,
    homeDir,
    ...sleepOptions,
  })

  const terminalLifecycle = createManagedTerminalLifecycle({
    client,
    sleepBackend: sleepService,
    launchTerminal: launchTerminalWithReclamation,
    onRelaunched: handleRelaunched,
  })

  const rewindBackupDir = userDataDir
    ? join(userDataDir, 'herdr-rewind-backups')
    : join(tmpdir(), 'vela-herdr-rewind-backups')
  const permissionService = new HerdrPermissionService({
    client,
    resolveActiveBinding,
    getCachedTranscriptMeta,
    getSettings,
    launchOptions,
    lifecycle: terminalLifecycle,
  })
  const rewindService = new HerdrRewindService({
    client,
    checkpoints: checkpointStore,
    transcriptService,
    fetchVelaMessages,
    forkLocalVelaSession,
    getSettings,
    launchOptions,
    replaceProjectTerminal: terminalLifecycle.asProjectTerminalReplacer(),
    onRelaunched: handleRelaunched,
    homeDir,
    backupDir: rewindBackupDir,
    env,
  })
  const branchService = createHerdrBranchService({
    client,
    transcriptService,
    fetchVelaMessages,
    forkLocalVelaSession,
    getSettings,
    launchOptions,
    homeDir,
  })

  snoozeService = new HerdrSnoozeService({
    client,
    userDataDir,
    readLatestAssistantText,
    ensureAwakeForSend: (address) =>
      terminalLifecycle.ensureAwakeForSend(address),
    reconnectDisconnectedTerminal: async (address) => {
      const res = await withPtyReclamation(() =>
        disconnectedService.reconnectDisconnected(address),
      )
      return res.reconnected ? res.terminal.address : null
    },
    resumeFinishedTerminal: async (address) => {
      const res = await resumeHerdrTerminal(client, address, {
        transcriptService,
        getSettings,
        launchOptions,
        lifecycle: terminalLifecycle,
      })
      return res.resumed ? res.terminal.address : null
    },
    deliverPrompt: async (address, text) => {
      const wireText = shouldCloseMentionForAddress(client, address)
        ? closeMention(text)
        : text
      await queueService.withPromptSend(address, wireText, () =>
        deliverTerminalPrompt(client, address, wireText),
      )
    },
    notifySent,
    onSnoozed,
  })

  disconnectedService = new HerdrDisconnectedService({
    client,
    lifecycle: terminalLifecycle,
    resumeFinishedTerminal: (address) =>
      resumeHerdrTerminal(client, address, {
        transcriptService,
        getSettings,
        launchOptions,
        lifecycle: terminalLifecycle,
      }),
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    getSettings,
    homeDir,
    psRunner: sleepOptions?.psRunner,
    pollMs: sleepOptions?.pollMs,
  })

  const transportRetryService = new HerdrTransportRetryService({
    getSnapshot: () => client.getSnapshot(),
    setTransportRetries: (next) => client.setTransportRetries(next),
    isEnabled: () => getSettings().autoRetryTransport !== false,
    readLatestAssistantText,
    deliverRetryPrompt: async (address, prompt) => {
      const target = await terminalLifecycle.ensureAwakeForSend(address)
      await queueService.withPromptSend(target, prompt, () =>
        deliverTerminalPrompt(client, target, prompt),
      )
      notifySent(target)
    },
    ...retryOptions,
  })

  return {
    terminalLifecycle,
    sleepService,
    ongoingService,
    activeSubagentsService,
    agyStatusArbitrator,
    snoozeService,
    disconnectedService,
    permissionService,
    rewindService,
    branchService,
    transportRetryService,
    withPtyReclamation,
    launchTerminalWithReclamation,
    handleRelaunched,
  }
}

const SECRET_URL_CREDS_RE = /(https?:\/\/)([^:@\s/]+:[^@\s/]+@)/gi
const SECRET_AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const SECRET_PREFIX_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|vpt_[A-Za-z0-9_-]{8,})\b/g
const SECRET_ENV_ASSIGN_RE =
  /(\b[A-Za-z0-9_.-]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Za-z0-9_.-]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"';&|]+)/gi
const SECRET_CLI_FLAG_RE =
  /(--?(?:api-key|token|secret|password|passwd|auth-token|bearer)(?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s"';&|]+)/gi
const EDIT_ACTION_RE =
  /\b(?:edit|write|update|create|modify|delete|remove|patch|apply_patch|multiedit|file)\b/i
const BOILERPLATE_APPROVAL_TITLE_RE =
  /^(?:do you want to (?:proceed|continue|run this|make this edit|allow this)|allow this (?:command|action|tool)|proceed|confirm)\??$/i
const MAX_APPROVAL_PREVIEW_CHARS = 180

function sanitizeApprovalSnippet(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const redacted = collapsed
    .replace(SECRET_URL_CREDS_RE, '$1[REDACTED]@')
    .replace(SECRET_AUTH_HEADER_RE, '$1 [REDACTED]')
    .replace(SECRET_ENV_ASSIGN_RE, '$1[REDACTED]')
    .replace(SECRET_CLI_FLAG_RE, '$1[REDACTED]')
    .replace(SECRET_PREFIX_TOKEN_RE, '[REDACTED]')
  return redacted.length > MAX_APPROVAL_PREVIEW_CHARS
    ? `${redacted.slice(0, MAX_APPROVAL_PREVIEW_CHARS - 1).trimEnd()}…`
    : redacted
}

function extractEditTargetList(
  parsed: HerdrParsedApproval,
): string | undefined {
  const ctx = parsed.context
  if (!ctx) return undefined
  const ctxTitle = ctx.title.trim()
  const rawLines = (ctx.raw ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const isEdit =
    EDIT_ACTION_RE.test(ctxTitle) ||
    EDIT_ACTION_RE.test(parsed.title) ||
    (rawLines.length > 0 && EDIT_ACTION_RE.test(rawLines[0]!))
  if (!isEdit) return undefined

  const parenMatch = /\(([^()]{1,160})\)/.exec(ctxTitle)
  if (parenMatch?.[1]?.trim()) {
    return sanitizeApprovalSnippet(parenMatch[1])
  }
  const detailItems = ctx.detail
    .map((line) => line.trim())
    .filter(
      (line) => line.length > 0 && !BOILERPLATE_APPROVAL_TITLE_RE.test(line),
    )
  if (detailItems.length > 0) {
    return sanitizeApprovalSnippet(detailItems.slice(0, 3).join(', '))
  }
  if (rawLines.length > 1) {
    const firstIsHeader = EDIT_ACTION_RE.test(rawLines[0]!)
    const targets = (firstIsHeader ? rawLines.slice(1) : rawLines).slice(0, 3)
    if (targets.length > 0) {
      return sanitizeApprovalSnippet(targets.join(', '))
    }
  }
  return undefined
}

/**
 * Formats a concise, secret-redacted notification preview (`Run: <cmd>` or
 * `Edit: <files>`) from a parsed approval screen for desktop HUD & webhook pushes.
 */
function formatApprovalNotificationPreview(
  parsed: HerdrParsedApproval,
  statusMsg?: string,
): string | undefined {
  const ctx = parsed.context
  if (ctx?.command?.trim()) {
    const cmd = sanitizeApprovalSnippet(ctx.command)
    if (cmd) return `Run: ${cmd}`
  }
  const editTargets = extractEditTargetList(parsed)
  if (editTargets) return `Edit: ${editTargets}`

  const parsedTitle = parsed.title.trim()
  if (ctx) {
    const ctxTitle = sanitizeApprovalSnippet(ctx.title)
    const firstDetail = ctx.detail
      .map((line) => sanitizeApprovalSnippet(line))
      .find(Boolean)
    const ctxRaw = ctx.raw ? sanitizeApprovalSnippet(ctx.raw) : ''
    if (ctxTitle && firstDetail) return `${ctxTitle}: ${firstDetail}`
    if (firstDetail) return firstDetail
    if (ctxTitle && !isGenericApprovalTitle(ctxTitle)) return ctxTitle
    if (
      ctxRaw &&
      (!parsedTitle ||
        isGenericApprovalTitle(parsedTitle) ||
        BOILERPLATE_APPROVAL_TITLE_RE.test(parsedTitle))
    ) {
      return ctxRaw
    }
  }
  if (parsedTitle && !isGenericApprovalTitle(parsedTitle)) {
    return sanitizeApprovalSnippet(parsedTitle)
  }
  return (
    sanitizeApprovalSnippet(statusMsg ?? '') ||
    sanitizeApprovalSnippet(parsedTitle) ||
    undefined
  )
}

export function createHerdrNotificationPreviewResolver(
  client: HerdrClient,
  transcriptService: HerdrTranscriptService,
  renderMdxPreview?: MdxPreviewRenderer,
): NonNullable<HerdrNotificationControllerOptions['resolvePreview']> {
  return async (terminal, alertState) => {
    if (alertState === 'done') {
      const state = await transcriptService.getTranscript(
        terminal.address,
        false,
        true,
      )
      return extractLatestAssistantPreviewAsync(
        state.messages,
        renderMdxPreview,
      )
    }
    if (alertState === 'blocked') {
      const approval = await getHerdrApproval(client, terminal.address, {
        readPendingCalls: (address) =>
          readPendingApprovalToolCalls(transcriptService, address),
      })
      if (!approval) return undefined
      return formatApprovalNotificationPreview(
        approval.parsed,
        terminal.status?.msg,
      )
    }
    return undefined
  }
}

export function createHerdrNotificationController(params: {
  client: HerdrClient
  transcriptService: HerdrTranscriptService
  renderMdxPreview?: MdxPreviewRenderer
  notifications?: Omit<
    HerdrNotificationControllerOptions,
    'getSettings' | 'isDedupEnabled'
  >
  getSettings: () => HerdrSettings
  snoozeService: HerdrSnoozeService
  activeSubagentsService: HerdrActiveSubagentsService
  agyStatusArbitrator: HerdrAgyStatusArbitrator
}): HerdrNotificationController | undefined {
  const {
    client,
    transcriptService,
    renderMdxPreview,
    notifications,
    getSettings,
    snoozeService,
    activeSubagentsService,
    agyStatusArbitrator,
  } = params
  if (!notifications) return undefined
  const resolvePreview = createHerdrNotificationPreviewResolver(
    client,
    transcriptService,
    renderMdxPreview,
  )
  return new HerdrNotificationController({
    resolvePreview,
    ...notifications,
    isDedupEnabled: () => getSettings().suppressWhenHerdrFrontmost,
    isTerminalSnoozed: (address) => snoozeService.isSnoozed(address),
    awaitSnoozeCheck: (address) =>
      snoozeService.awaitPendingEvaluation(address),
    isTerminalActiveSubagents: (address) =>
      activeSubagentsService.hasActiveSubagents(address),
    awaitActiveSubagentsCheck: (address) =>
      activeSubagentsService.checkHasActiveSubagentsFresh(address),
    classifyBlockedAlert: (terminal, snapshot) =>
      agyStatusArbitrator.classifyBlockedTerminal(terminal, snapshot),
    getSettings,
  })
}
