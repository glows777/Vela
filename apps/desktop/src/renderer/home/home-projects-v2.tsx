/**
 * Single-core multi-host Projects v2/v3 aggregation & UI pieces for Global `Home`:
 * - Aggregates `Waiting on you` threads, pending `Proposals`, and pending
 *   `P2P` approvals across local + all connected remote hosts (keyed by
 *   composite `ProjectKey`)
 * - Displays quiet monospace host badges on remote host cards
 * - Clicking any remote card jumps straight to `@<hostId>/<slug>` (+ `threadId`)
 * - Exposes active Projects threads for `Active & recent` and composer targets
 */

import { Folder, MessageSquare } from 'lucide-react'
import { useMemo } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectRecord,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadStatus,
} from '../../shared/projects.ts'
import {
  formatProjectKey,
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { formatShortTime } from '../format.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import { useI18n } from '../i18n.tsx'
import { P2PApprovalCard } from '../projects/p2p-approval-card.tsx'
import {
  launchProjectMain,
  resolveP2PApprovalV2,
} from '../projects/projects-actions.ts'
import {
  projectRecordKey,
  resolveEffectiveThreadStatus,
  shallowEqual,
  useProjectsSelector,
} from '../projects/projects-store.ts'
import {
  remoteHostDisplayLabel,
  useRemoteHostsSelector,
} from '../projects/remote-hosts-store.ts'
import { HomeAttentionRow, HomeRecentRowItem } from './home-feed-rows.tsx'
import { styles } from './home-styles.ts'

export const PROJECT_V2_PICK_PREFIX = 'project-v2:'

const HOME_HOST_BADGE_CLASS =
  'inline-flex flex-none items-center h-[17px] px-[5px] rounded-[5px] bg-fill-quiet border border-hairline font-mono text-[10.5px] font-medium text-muted'

function renderHostBadge(hostId: string | undefined, hostLabel: string | null) {
  if (!hostLabel) return undefined
  return (
    <span className={HOME_HOST_BADGE_CLASS} data-home-host-badge={hostId}>
      {hostLabel}
    </span>
  )
}

export type HomeProjectV2ThreadEntry = {
  project: ProjectRecord
  projectKey: ProjectKey
  hostLabel: string | null
  thread: ProjectThreadRef
  effectiveStatus: ProjectThreadStatus
  terminal?: HerdrTerminal
  timestampMs: number
  isMain?: boolean
}

export type HomeProjectV2ProposalEntry = {
  project: ProjectRecord
  projectKey: ProjectKey
  hostLabel: string | null
  proposal: ProjectThreadProposal
  pendingCount: number
}

export type HomeProjectV2P2PEntry = {
  project: ProjectRecord
  projectKey: ProjectKey
  hostLabel: string | null
  request: P2PApprovalRequest
}

function isProjectHostActive(
  project: ProjectRecord,
  hostsById: ReadonlyMap<string, RemoteHostSummary>,
): boolean {
  if (isLocalProjectHostId(project.hostId)) return true
  const summary = hostsById.get(project.hostId!)
  // If remoteHosts store has no entry (e.g. direct unit-test seed), allow it;
  // otherwise aggregate only connected remote hosts in live Home feeds.
  return !summary || summary.status.state === 'connected'
}

export function useHomeProjectsV2(
  enabled: boolean,
  herdrSnapshot?: HerdrSnapshot,
) {
  const storeSlice = useProjectsSelector(
    (snap) =>
      enabled
        ? {
            projects: snap.projects,
            detailsByKey: snap.detailsByKey,
          }
        : { projects: [], detailsByKey: {} },
    shallowEqual,
  )
  const remoteHosts = useRemoteHostsSelector(
    (snap) => (enabled ? snap.hosts : []),
    shallowEqual,
  )

  return useMemo(() => {
    if (!enabled) {
      return {
        projects: [] as ProjectRecord[],
        waitingThreads: [] as HomeProjectV2ThreadEntry[],
        activeThreads: [] as HomeProjectV2ThreadEntry[],
        pendingProposals: [] as HomeProjectV2ProposalEntry[],
        pendingP2P: [] as HomeProjectV2P2PEntry[],
        projectNameByKey: new Map<ProjectKey, string>(),
        remoteHosts: [] as RemoteHostSummary[],
      }
    }

    const hostsById = new Map<string, RemoteHostSummary>(
      remoteHosts.map((h) => [h.id, h]),
    )
    const byAddr = new Map<string, HerdrTerminal>()
    for (const term of herdrSnapshot?.terminals ?? []) {
      byAddr.set(term.address, term)
    }

    const activeProjects = storeSlice.projects.filter((project) =>
      isProjectHostActive(project, hostsById),
    )
    const projectNameByKey = new Map<ProjectKey, string>()
    const waitingThreads: HomeProjectV2ThreadEntry[] = []
    const activeThreads: HomeProjectV2ThreadEntry[] = []
    const pendingProposals: HomeProjectV2ProposalEntry[] = []
    const pendingP2PByKey = new Map<string, HomeProjectV2P2PEntry>()

    for (const project of activeProjects) {
      const projectKey = projectRecordKey(project)
      const hostLabel = remoteHostDisplayLabel(
        project.hostId,
        project.hostName,
        remoteHosts,
      )
      projectNameByKey.set(projectKey, project.name)
      const detail = storeSlice.detailsByKey[projectKey]
      if (!detail) continue

      for (const proposal of detail.pendingProposals) {
        if (proposal.status !== 'pending') continue
        const pendingCount = proposal.items.filter(
          (item) => item.status === 'pending',
        ).length
        if (pendingCount > 0) {
          pendingProposals.push({
            project,
            projectKey,
            hostLabel,
            proposal,
            pendingCount,
          })
        }
      }

      for (const req of detail.pendingP2PApprovals) {
        if (req.status !== 'pending') continue
        const dedupeKey = `${project.hostId ?? 'local'}:${req.id}`
        if (!pendingP2PByKey.has(dedupeKey)) {
          pendingP2PByKey.set(dedupeKey, {
            project,
            projectKey,
            hostLabel,
            request: req,
          })
        }
      }

      const seenAddresses = new Set<string>()
      for (const thread of detail.threads) {
        seenAddresses.add(thread.terminalAddress)
        const terminal = byAddr.get(thread.terminalAddress)
        const effectiveStatus = resolveEffectiveThreadStatus(thread, terminal)
        const timestampMs =
          terminal?.status_ms ?? thread.updatedAt ?? thread.createdAt
        const entry: HomeProjectV2ThreadEntry = {
          project,
          projectKey,
          hostLabel,
          thread,
          effectiveStatus,
          terminal,
          timestampMs,
        }
        if (effectiveStatus === 'waiting_human') {
          waitingThreads.push(entry)
        } else if (
          effectiveStatus === 'working' ||
          effectiveStatus === 'ready_for_review'
        ) {
          activeThreads.push(entry)
        }
      }

      const mainAddr =
        detail.project.mainTerminalAddress ?? project.mainTerminalAddress
      if (mainAddr && !seenAddresses.has(mainAddr)) {
        const mainTerm = byAddr.get(mainAddr)
        if (mainTerm && mainTerm.state === 'live') {
          const st = mainTerm.status?.state
          const isWaiting = st === 'blocked' || st === 'error'
          const isWorking = st === 'working' || st === 'thinking'
          if (isWaiting || isWorking) {
            const mainRef: ProjectThreadRef = {
              id: '__main__',
              title: project.name,
              terminalAddress: mainAddr,
              machine: mainTerm.machine,
              engine: project.engineDefaults.coordinator.engine,
              status: isWaiting ? 'waiting_human' : 'working',
              pinned: false,
              createdAt: mainTerm.created_ms,
              updatedAt: mainTerm.status_ms ?? mainTerm.created_ms,
            }
            const mainEntry: HomeProjectV2ThreadEntry = {
              project,
              projectKey,
              hostLabel,
              thread: mainRef,
              effectiveStatus: mainRef.status,
              terminal: mainTerm,
              timestampMs: mainTerm.status_ms ?? mainTerm.created_ms,
              isMain: true,
            }
            if (isWaiting) waitingThreads.push(mainEntry)
            else activeThreads.push(mainEntry)
          }
        }
      }
    }

    waitingThreads.sort((a, b) => b.timestampMs - a.timestampMs)
    activeThreads.sort((a, b) => b.timestampMs - a.timestampMs)
    pendingProposals.sort((a, b) => b.proposal.createdAt - a.proposal.createdAt)
    const pendingP2P = [...pendingP2PByKey.values()].sort(
      (a, b) => b.request.createdAt - a.request.createdAt,
    )

    return {
      projects: activeProjects,
      waitingThreads,
      activeThreads,
      pendingProposals,
      pendingP2P,
      projectNameByKey,
      remoteHosts,
    }
  }, [
    enabled,
    storeSlice.projects,
    storeSlice.detailsByKey,
    remoteHosts,
    herdrSnapshot?.terminals,
  ])
}

export async function sendHomeProjectV2Message(
  project: ProjectRecord,
  text: string,
  herdrSnapshot?: HerdrSnapshot,
): Promise<boolean> {
  const trimmed = text.trim()
  if (!trimmed) return false
  const projectKey = projectRecordKey(project)
  const mainAddr = project.mainTerminalAddress
  const liveMain = mainAddr
    ? herdrSnapshot?.terminals.find(
        (term) => term.address === mainAddr && term.state === 'live',
      )
    : undefined
  const herdr = getHerdrBridge()
  if (liveMain && herdr?.send) {
    await herdr.send(liveMain.address, trimmed)
    return true
  }
  await launchProjectMain(projectKey, { initialPrompt: trimmed })
  return true
}

export function HomeProjectsV2NeedsItems({
  waitingThreads,
  pendingProposals = [],
  pendingP2P,
  projectNameByKey,
  onOpenProjectV2,
}: {
  waitingThreads: readonly HomeProjectV2ThreadEntry[]
  pendingProposals?: readonly HomeProjectV2ProposalEntry[]
  pendingP2P: readonly HomeProjectV2P2PEntry[]
  projectNameByKey: ReadonlyMap<ProjectKey, string>
  onOpenProjectV2?: (projectKey: ProjectKey, threadId?: string) => void
}) {
  const { t } = useI18n()
  const reviewLabel = t('nav.home.approvalActionReview')

  const handleResolveP2P = async (
    approvalId: string,
    decision: P2PApprovalDecision,
    projectKey: ProjectKey,
  ) => {
    await resolveP2PApprovalV2(approvalId, decision, projectKey)
  }

  return (
    <>
      {pendingP2P.map(({ project, projectKey, hostLabel, request: req }) => {
        const fromKey = formatProjectKey(project.hostId, req.fromProjectSlug)
        const toKey = formatProjectKey(project.hostId, req.toProjectSlug)
        return (
          <li
            key={`p2p:${projectKey}:${req.id}`}
            className={styles.groupItem}
            data-home-p2p-approval={req.id}
          >
            <P2PApprovalCard
              request={req}
              fromName={projectNameByKey.get(fromKey) ?? req.fromProjectSlug}
              toName={projectNameByKey.get(toKey) ?? req.toProjectSlug}
              hostBadge={hostLabel ?? undefined}
              onResolve={(id, decision) =>
                handleResolveP2P(id, decision, fromKey)
              }
            />
          </li>
        )
      })}

      {pendingProposals.map(
        ({ project, projectKey, hostLabel, proposal, pendingCount }) => (
          <HomeAttentionRow
            key={`prop:${projectKey}:${proposal.id}`}
            icon={<MessageSquare size={14} />}
            title={proposal.summary || t('projects.v2.proposal.heading')}
            badge={renderHostBadge(project.hostId, hostLabel)}
            meta={[
              project.name,
              t('projects.v2.proposal.pendingCount', { count: pendingCount }),
            ]
              .filter(Boolean)
              .join(' · ')}
            timestampMs={proposal.createdAt}
            actionLabel={reviewLabel}
            dataAttr={{
              'data-home-project-v2-proposal': `${projectKey}:${proposal.id}`,
            }}
            onClick={() => onOpenProjectV2?.(projectKey)}
          />
        ),
      )}

      {waitingThreads.map(
        ({
          project,
          projectKey,
          hostLabel,
          thread,
          terminal,
          timestampMs,
          isMain,
        }) => {
          const step =
            terminal?.status?.msg?.trim() ||
            t('projects.v2.threads.stepWaiting')
          return (
            <HomeAttentionRow
              key={`pv2:${projectKey}:${thread.id}`}
              icon={<AgentIcon engine={thread.engine} size={15} />}
              title={
                isMain
                  ? `${project.name} · ${t('projects.v2.settings.coordinatorTitle')}`
                  : thread.title
              }
              badge={renderHostBadge(project.hostId, hostLabel)}
              meta={[
                project.name,
                agentDisplayName(thread.engine),
                hostLabel ?? thread.machine ?? t('common.channel.local'),
                t('projects.v2.threads.groupWaiting'),
                step,
              ]
                .filter(Boolean)
                .join(' · ')}
              timestampMs={timestampMs}
              actionLabel={reviewLabel}
              dataAttr={{
                'data-home-project-v2-waiting': isMain
                  ? `${projectKey}:main`
                  : `${projectKey}:${thread.id}`,
              }}
              onClick={() =>
                onOpenProjectV2?.(projectKey, isMain ? undefined : thread.id)
              }
            />
          )
        },
      )}
    </>
  )
}

export function HomeProjectV2RecentRow({
  entry,
  onOpenProjectV2,
}: {
  entry: HomeProjectV2ThreadEntry
  onOpenProjectV2?: (projectKey: ProjectKey, threadId?: string) => void
}) {
  const { locale, t } = useI18n()
  const {
    project,
    projectKey,
    hostLabel,
    thread,
    effectiveStatus,
    terminal,
    timestampMs,
    isMain,
  } = entry
  const stampIso = timestampMs ? new Date(timestampMs).toISOString() : ''
  const when = stampIso ? formatShortTime(stampIso, undefined, locale) : ''
  const statusWord =
    effectiveStatus === 'working'
      ? terminal?.status?.msg?.trim() || t('projects.v2.threads.groupWorking')
      : t('projects.v2.threads.groupReady')
  const meta = [
    project.name,
    hostLabel,
    agentDisplayName(thread.engine),
    statusWord,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <HomeRecentRowItem
      tone={effectiveStatus === 'working' ? 'running' : 'unread'}
      icon={<AgentIcon engine={thread.engine} size={14} />}
      title={
        isMain
          ? `${project.name} · ${t('projects.v2.settings.coordinatorTitle')}`
          : thread.title
      }
      meta={meta}
      when={when}
      dataRecentKey={
        isMain ? `${projectKey}:main` : `${projectKey}:${thread.id}`
      }
      onClick={() =>
        onOpenProjectV2?.(projectKey, isMain ? undefined : thread.id)
      }
    />
  )
}

export function buildProjectV2HomeTargetOptions(
  projects: readonly ProjectRecord[],
  newProjectValue: string,
  newProjectLabel: string,
  onNewProject?: () => void,
  remoteHosts?: readonly RemoteHostSummary[],
) {
  return [
    ...projects.map((p) => {
      const hostLabel = remoteHostDisplayLabel(
        p.hostId,
        p.hostName,
        remoteHosts,
      )
      return {
        value: `${PROJECT_V2_PICK_PREFIX}${projectRecordKey(p)}`,
        label: hostLabel ? `${p.name} · ${hostLabel}` : p.name,
        icon: <Folder size={13} aria-hidden="true" />,
      }
    }),
    ...(onNewProject
      ? [{ value: newProjectValue, label: newProjectLabel }]
      : []),
  ]
}
