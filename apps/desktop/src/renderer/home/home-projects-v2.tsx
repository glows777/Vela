/**
 * Single-core Projects v2 aggregation & UI pieces for Global `Home`:
 * - Aggregates all Projects v2 `Waiting on you` threads across all projects
 * - Renders pending 3-button `<P2PApprovalCard />` items inline in `Needs you`
 * - Exposes active Projects v2 threads for `Active & recent`
 * - Provides Project v2 composer targets & send/launch wiring alongside Herdr Worktree quick-launch
 */

import { Folder } from 'lucide-react'
import { useMemo } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectRecord,
  ProjectThreadRef,
  ProjectThreadStatus,
} from '../../shared/projects.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import {
  formatApprovalAge,
  formatFullTime,
  formatShortTime,
} from '../format.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import { useI18n } from '../i18n.tsx'
import { P2PApprovalCard } from '../projects/p2p-approval-card.tsx'
import {
  launchProjectMain,
  resolveP2PApprovalV2,
} from '../projects/projects-actions.ts'
import {
  resolveEffectiveThreadStatus,
  shallowEqual,
  useProjectsSelector,
} from '../projects/projects-store.ts'
import { HomeRecentRowItem } from './home-feed-rows.tsx'
import { styles } from './home-styles.ts'

export const PROJECT_V2_PICK_PREFIX = 'project-v2:'

export type HomeProjectV2ThreadEntry = {
  project: ProjectRecord
  thread: ProjectThreadRef
  effectiveStatus: ProjectThreadStatus
  terminal?: HerdrTerminal
  timestampMs: number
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
            detailsBySlug: snap.detailsBySlug,
          }
        : { projects: [], detailsBySlug: {} },
    shallowEqual,
  )

  return useMemo(() => {
    if (!enabled) {
      return {
        projects: [] as ProjectRecord[],
        waitingThreads: [] as HomeProjectV2ThreadEntry[],
        activeThreads: [] as HomeProjectV2ThreadEntry[],
        pendingP2P: [] as P2PApprovalRequest[],
        projectNameBySlug: new Map<string, string>(),
      }
    }

    const byAddr = new Map<string, HerdrTerminal>()
    for (const term of herdrSnapshot?.terminals ?? []) {
      byAddr.set(term.address, term)
    }

    const projectNameBySlug = new Map<string, string>()
    const waitingThreads: HomeProjectV2ThreadEntry[] = []
    const activeThreads: HomeProjectV2ThreadEntry[] = []
    const pendingP2PById = new Map<string, P2PApprovalRequest>()

    for (const project of storeSlice.projects) {
      projectNameBySlug.set(project.slug, project.name)
      const detail = storeSlice.detailsBySlug[project.slug]
      if (!detail) continue

      for (const req of detail.pendingP2PApprovals) {
        if (req.status === 'pending' && !pendingP2PById.has(req.id)) {
          pendingP2PById.set(req.id, req)
        }
      }

      for (const thread of detail.threads) {
        const terminal = byAddr.get(thread.terminalAddress)
        const effectiveStatus = resolveEffectiveThreadStatus(thread, terminal)
        const timestampMs =
          terminal?.status_ms ?? thread.updatedAt ?? thread.createdAt
        const entry: HomeProjectV2ThreadEntry = {
          project,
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
    }

    waitingThreads.sort((a, b) => b.timestampMs - a.timestampMs)
    activeThreads.sort((a, b) => b.timestampMs - a.timestampMs)
    const pendingP2P = [...pendingP2PById.values()].sort(
      (a, b) => b.createdAt - a.createdAt,
    )

    return {
      projects: storeSlice.projects,
      waitingThreads,
      activeThreads,
      pendingP2P,
      projectNameBySlug,
    }
  }, [
    enabled,
    storeSlice.projects,
    storeSlice.detailsBySlug,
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
  await launchProjectMain(project.slug, { initialPrompt: trimmed })
  return true
}

export function HomeProjectsV2NeedsItems({
  waitingThreads,
  pendingP2P,
  projectNameBySlug,
  onOpenProjectV2,
}: {
  waitingThreads: readonly HomeProjectV2ThreadEntry[]
  pendingP2P: readonly P2PApprovalRequest[]
  projectNameBySlug: ReadonlyMap<string, string>
  onOpenProjectV2?: (slug: string, threadId?: string) => void
}) {
  const { locale, t } = useI18n()

  const handleResolveP2P = async (
    approvalId: string,
    decision: P2PApprovalDecision,
    fromSlug: string,
  ) => {
    await resolveP2PApprovalV2(approvalId, decision, fromSlug)
  }

  return (
    <>
      {pendingP2P.map((req) => (
        <li
          key={`p2p:${req.id}`}
          className={styles.groupItem}
          data-home-p2p-approval={req.id}
        >
          <P2PApprovalCard
            request={req}
            fromName={
              projectNameBySlug.get(req.fromProjectSlug) ?? req.fromProjectSlug
            }
            toName={
              projectNameBySlug.get(req.toProjectSlug) ?? req.toProjectSlug
            }
            onResolve={(id, decision) =>
              handleResolveP2P(id, decision, req.fromProjectSlug)
            }
          />
        </li>
      ))}

      {waitingThreads.map(({ project, thread, terminal, timestampMs }) => {
        const stampIso = timestampMs ? new Date(timestampMs).toISOString() : ''
        const when = stampIso
          ? formatApprovalAge(stampIso, undefined, locale)
          : ''
        const step =
          terminal?.status?.msg?.trim() || t('projects.v2.threads.stepWaiting')
        const meta = [
          project.name,
          agentDisplayName(thread.engine),
          thread.machine ?? t('common.channel.local'),
          t('projects.v2.threads.groupWaiting'),
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <li
            key={`pv2:${project.slug}:${thread.id}`}
            className={styles.groupItem}
          >
            <button
              type="button"
              className={styles.attention}
              data-home-project-v2-waiting={`${project.slug}:${thread.id}`}
              onClick={() => onOpenProjectV2?.(project.slug, thread.id)}
            >
              <span className={styles.agentBadge} aria-hidden="true">
                <AgentIcon engine={thread.engine} size={15} />
              </span>
              <span className={styles.what}>
                <span className={styles.attentionTitle}>{thread.title}</span>
                <span className={styles.attentionMeta}>
                  {meta} · {step}
                </span>
              </span>
              {when ? (
                <time
                  className={styles.time}
                  dateTime={stampIso}
                  title={formatFullTime(stampIso, locale)}
                >
                  {when}
                </time>
              ) : null}
              <span className={styles.go}>
                {t('nav.home.approvalActionReview')}
              </span>
            </button>
          </li>
        )
      })}
    </>
  )
}

export function HomeProjectV2RecentRow({
  entry,
  onOpenProjectV2,
}: {
  entry: HomeProjectV2ThreadEntry
  onOpenProjectV2?: (slug: string, threadId?: string) => void
}) {
  const { locale, t } = useI18n()
  const { project, thread, effectiveStatus, terminal, timestampMs } = entry
  const stampIso = timestampMs ? new Date(timestampMs).toISOString() : ''
  const when = stampIso ? formatShortTime(stampIso, undefined, locale) : ''
  const statusWord =
    effectiveStatus === 'working'
      ? terminal?.status?.msg?.trim() || t('projects.v2.threads.groupWorking')
      : t('projects.v2.threads.groupReady')
  const meta = [project.name, agentDisplayName(thread.engine), statusWord]
    .filter(Boolean)
    .join(' · ')

  return (
    <HomeRecentRowItem
      tone={effectiveStatus === 'working' ? 'running' : 'unread'}
      icon={<AgentIcon engine={thread.engine} size={14} />}
      title={thread.title}
      meta={meta}
      when={when}
      dataRecentKey={`${project.slug}:${thread.id}`}
      onClick={() => onOpenProjectV2?.(project.slug, thread.id)}
    />
  )
}

export function buildProjectV2HomeTargetOptions(
  projects: readonly ProjectRecord[],
  newProjectValue: string,
  newProjectLabel: string,
  onNewProject?: () => void,
) {
  return [
    ...projects.map((p) => ({
      value: `${PROJECT_V2_PICK_PREFIX}${p.slug}`,
      label: p.name,
      icon: <Folder size={13} aria-hidden="true" />,
    })),
    ...(onNewProject
      ? [{ value: newProjectValue, label: newProjectLabel }]
      : []),
  ]
}
