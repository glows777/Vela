/**
 * Focused Vela-only `Settings › Integrations` 6-group hub:
 * 1. Vela Managed Skill (`intelligent-ui` single source + 5-engine chip/Switch matrix)
 * 2. Vela Managed MCP & Plugins (Shared Artifacts Service, Open Artifacts adapters, `vela-project-mcp`)
 * 3. Vela Injected Prompt (`Inject Vela Desktop host context` + co-located Antigravity plugin + preview)
 * 4. Safety Guards (5-engine pre-execution command guards + custom `.vela/guards/` trusted repos)
 * 5. External Terminal Hooks, CLI & Scripts (Claude/Codex hooks w/ Diff + Switch, `vela` CLI, internal scripts)
 * 6. Cross-Engine Diagnostics (Read-Only pure-FS harness doctor)
 *
 * Strictly manages only Vela Desktop's own 5-engine integrations and never touches
 * users' personal skills, personal AGENTS.md, or third-party MCP servers.
 */

import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
  HarnessDiagnosticsSnapshot,
  IntegrationsBatchResult,
  IntegrationsSnapshot,
  IntelligentUiSkillAction,
  IntelligentUiSkillTarget,
  ManagedSkillId,
  SafetyGuardAction,
  SafetyGuardEngineId,
  SafetyGuardTarget,
} from '../../shared/integrations.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import type { TerminalAction } from '../../shared/terminal.ts'
import {
  reconnectOpenArtifacts,
  useOpenArtifactsStatus,
} from '../artifacts/open-artifacts-store.ts'
import { errorMessage } from '../errors.ts'
import {
  refreshHerdrSettings,
  updateHerdrSettings,
  useHerdrSettings,
} from '../herdr/herdr-settings-store.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { vela } from '../vela.ts'
import {
  getIntegrationsAttentionCount,
  syncIntegrationsBadge,
} from './integrations-badge-store.ts'
import { HarnessDiagnosticsSection } from './settings-integrations-diagnostics.tsx'
import {
  CliLauncherSection,
  HostHooksSection,
  ManagedScriptsSection,
} from './settings-integrations-hooks.tsx'
import { ManagedMcpSection } from './settings-integrations-mcp.tsx'
import { HostContextPromptSection } from './settings-integrations-prompt.tsx'
import {
  type RepoTrustOutcome,
  SafetyGuardsSection,
} from './settings-integrations-safety-guards.tsx'
import {
  ActionFeedbackIcon,
  FloatingStatusToast,
  formatUpdateItemLabel,
  type IntegrationsToast,
} from './settings-integrations-shared.tsx'
import { ManagedSkillSection } from './settings-integrations-skill.tsx'
import { styles } from './settings-page-styles.ts'

type MutationOutcome = {
  snapshot: IntegrationsSnapshot
  error?: string | null
  notice?: string | null
  doneBadge?: 'update-all' | 'refresh'
}

export function SettingsIntegrations({
  highlightRowId,
  homeDir,
}: {
  highlightRowId?: string | null
  homeDir?: string
}) {
  const { t } = useI18n()
  const { status: openArtifactsStatus, cards: openArtifactsCards } =
    useOpenArtifactsStatus()
  const herdrSettings = useHerdrSettings()
  const [snapshot, setSnapshot] = useState<IntegrationsSnapshot | null>(null)
  const [snapshotVersion, setSnapshotVersion] = useState(0)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [doneKey, setDoneKey] = useState<'refresh' | 'update-all' | null>(null)
  const [serviceBusy, setServiceBusy] = useState<'reconnect' | 'start' | null>(
    null,
  )
  const [toast, setToast] = useState<IntegrationsToast | null>(null)
  const [pendingReplace, setPendingReplace] = useState<{
    skillId: ManagedSkillId
    target: IntelligentUiSkillTarget
    path: string
    trigger: HTMLButtonElement | null
  } | null>(null)

  const mountedRef = useRef(true)
  const requestGenRef = useRef(0)
  const refreshGenRef = useRef(0)
  const mutationGenRef = useRef(0)
  const toastSeqRef = useRef(0)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const doneTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const bridge = vela?.integrations
  const available = typeof bridge?.getSnapshot === 'function'

  const showToast = useCallback((kind: 'notice' | 'error', text: string) => {
    if (!mountedRef.current) return
    const id = ++toastSeqRef.current
    setToast({ id, kind, text })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(
      () => {
        if (mountedRef.current) {
          setToast((cur) => (cur?.id === id ? null : cur))
        }
      },
      kind === 'error' ? 5000 : 2800,
    )
  }, [])

  const flashDone = useCallback((key: 'refresh' | 'update-all') => {
    if (!mountedRef.current) return
    setDoneKey(key)
    if (doneTimerRef.current) clearTimeout(doneTimerRef.current)
    doneTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setDoneKey((cur) => (cur === key ? null : cur))
      }
    }, 1500)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void refreshHerdrSettings()
    return () => {
      mountedRef.current = false
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      if (doneTimerRef.current) clearTimeout(doneTimerRef.current)
    }
  }, [])

  const commitSnapshot = useCallback((next: IntegrationsSnapshot) => {
    setSnapshot(next)
    setSnapshotVersion((v) => v + 1)
  }, [])

  const refresh = useCallback(
    async (manual = false) => {
      const api = vela?.integrations
      if (!api || typeof api.getSnapshot !== 'function') return
      const gen = ++requestGenRef.current
      const refGen = ++refreshGenRef.current
      setLoading(true)
      setPendingReplace(null)
      try {
        const next = await api.getSnapshot()
        if (gen === requestGenRef.current) {
          syncIntegrationsBadge(next.badge)
        }
        if (!mountedRef.current || gen !== requestGenRef.current) return
        commitSnapshot(next)
        if (manual) {
          flashDone('refresh')
          showToast('notice', t('settings.integrations.refreshDone'))
        }
      } catch (cause) {
        if (!mountedRef.current || gen !== requestGenRef.current) return
        showToast('error', errorMessage(cause))
      } finally {
        if (mountedRef.current && refGen === refreshGenRef.current) {
          setLoading(false)
        }
      }
    },
    [commitSnapshot, flashDone, showToast, t],
  )

  useEffect(() => {
    if (!available) return
    void refresh(false)
  }, [available, refresh])

  const runMutation = useCallback(
    async (
      key: string,
      execute: () => Promise<MutationOutcome>,
    ): Promise<void> => {
      const gen = ++requestGenRef.current
      const mutGen = ++mutationGenRef.current
      setLoading(false)
      setBusyKey(key)
      setPendingReplace(null)
      try {
        const outcome = await execute()
        if (gen === requestGenRef.current) {
          syncIntegrationsBadge(outcome.snapshot.badge)
        }
        if (!mountedRef.current || gen !== requestGenRef.current) return
        commitSnapshot(outcome.snapshot)
        if (outcome.error) {
          showToast('error', outcome.error)
        } else {
          if (outcome.doneBadge) flashDone(outcome.doneBadge)
          if (outcome.notice) showToast('notice', outcome.notice)
        }
      } catch (cause) {
        if (!mountedRef.current || gen !== requestGenRef.current) return
        showToast('error', errorMessage(cause))
      } finally {
        if (mountedRef.current && mutGen === mutationGenRef.current) {
          setBusyKey(null)
        }
      }
    },
    [commitSnapshot, flashDone, showToast],
  )

  const runAction = useCallback(
    (
      key: string,
      execute: () => Promise<{
        ok: boolean
        snapshot: IntegrationsSnapshot
        error?: string
      }>,
      successNotice: string,
    ) => {
      void runMutation(key, async () => {
        const result = await execute()
        return {
          snapshot: result.snapshot,
          error: result.ok
            ? null
            : result.error || t('settings.integrations.actionFailed'),
          notice: result.ok ? successNotice : null,
        }
      })
    },
    [runMutation, t],
  )

  const formatBatchOutcome = useCallback(
    (
      result: IntegrationsBatchResult,
      doneNotice: string,
      noopNotice: string,
    ): MutationOutcome => {
      const failures = result.results.filter((entry) => !entry.ok)
      if (!result.ok || failures.length > 0) {
        const details =
          failures.length > 0
            ? failures
                .map((entry) => {
                  const label = formatUpdateItemLabel(entry, result.snapshot, t)
                  return entry.error ? `${label}: ${entry.error}` : label
                })
                .join('; ')
            : result.error || t('settings.integrations.actionFailed')
        return {
          snapshot: result.snapshot,
          error:
            result.appliedCount > 0 && failures.length > 0
              ? t('settings.integrations.updateAllPartialError', {
                  updated: result.appliedCount,
                  failed: failures.length,
                  details,
                })
              : t('settings.integrations.updateAllError', { details }),
        }
      }
      return {
        snapshot: result.snapshot,
        notice: result.appliedCount > 0 ? doneNotice : noopNotice,
      }
    },
    [t],
  )

  const handleSkillAction = useCallback(
    (
      skillId: ManagedSkillId,
      target: IntelligentUiSkillTarget,
      action: IntelligentUiSkillAction,
    ) => {
      const api = vela?.integrations
      if (!api) return
      runAction(
        `skill:${skillId}:${target}:${action}`,
        () => api.manageSkill(target, action, skillId),
        t('settings.integrations.actionDone'),
      )
    },
    [runAction, t],
  )

  const handleInstallMissingSkill = useCallback(
    (skillId: ManagedSkillId) => {
      const api = vela?.integrations
      if (!api) return
      void runMutation(`skill:${skillId}:install-missing`, async () => {
        const result = await api.installMissingSkill(skillId)
        return formatBatchOutcome(
          result,
          t('settings.integrations.skill.linkedFeedback', {
            count: result.appliedCount,
          }),
          t('settings.integrations.skill.linkedNoop'),
        )
      })
    },
    [formatBatchOutcome, runMutation, t],
  )

  const handleHookAction = useCallback(
    (id: DesktopEngineHookId, action: DesktopEngineHookAction) => {
      const api = vela?.integrations
      if (!api) return
      runAction(
        `hook:${id}:${action}`,
        () => api.manageHook(id, action),
        t('settings.integrations.actionDone'),
      )
    },
    [runAction, t],
  )

  const handleSafetyGuardAction = useCallback(
    (target: SafetyGuardTarget, action: SafetyGuardAction) => {
      const api = vela?.integrations
      if (!api || typeof api.manageSafetyGuard !== 'function') return
      runAction(
        `safety-guard:${target}:${action}`,
        () => api.manageSafetyGuard(target, action),
        t('settings.integrations.actionDone'),
      )
    },
    [runAction, t],
  )

  const handleInstallMissingSafetyGuards = useCallback(
    (targets: SafetyGuardEngineId[]) => {
      const api = vela?.integrations
      if (!api?.manageSafetyGuard || targets.length === 0) return
      void runMutation('safety-guard:install-missing', async () => {
        let latest = snapshot
        const failures: string[] = []
        let installedCount = 0
        for (const engineId of targets) {
          const res = await api.manageSafetyGuard(engineId, 'install')
          latest = res.snapshot
          if (res.ok) installedCount++
          else {
            const name =
              res.snapshot.safetyGuards?.engines.find((e) => e.id === engineId)
                ?.title ?? engineId
            failures.push(res.error ? `${name}: ${res.error}` : name)
          }
        }
        const finalSnapshot = latest ?? (await api.getSnapshot())
        if (failures.length === 0) {
          return {
            snapshot: finalSnapshot,
            notice: t('settings.integrations.actionDone'),
          }
        }
        const details = failures.join('; ')
        return {
          snapshot: finalSnapshot,
          error:
            installedCount > 0
              ? t('settings.integrations.updateAllPartialError', {
                  updated: installedCount,
                  failed: failures.length,
                  details,
                })
              : t('settings.integrations.updateAllError', { details }),
        }
      })
    },
    [runMutation, snapshot, t],
  )

  const handleSetSafetyGuardRepoTrust = useCallback(
    async (repoPath: string, trusted: boolean): Promise<RepoTrustOutcome> => {
      const api = vela?.integrations
      if (!api?.setSafetyGuardRepoTrust) {
        return { ok: false, error: t('settings.integrations.unavailable') }
      }
      const key = trusted
        ? 'safety-guard:trust:add'
        : `safety-guard:trust:revoke:${repoPath}`
      const gen = ++requestGenRef.current
      const mutGen = ++mutationGenRef.current
      setLoading(false)
      setBusyKey(key)
      try {
        const res = await api.setSafetyGuardRepoTrust(repoPath, trusted)
        if (gen === requestGenRef.current) {
          syncIntegrationsBadge(res.snapshot.badge)
        }
        if (!mountedRef.current || gen !== requestGenRef.current) {
          return { ok: false, superseded: true }
        }
        commitSnapshot(res.snapshot)
        if (!res.ok) {
          const msg = res.error || t('settings.integrations.actionFailed')
          showToast('error', msg)
          return { ok: false, error: msg }
        }
        showToast(
          'notice',
          trusted
            ? t('settings.integrations.safetyGuards.repoTrustedFeedback')
            : t('settings.integrations.safetyGuards.repoRevokedFeedback'),
        )
        return { ok: true }
      } catch (cause) {
        if (!mountedRef.current || gen !== requestGenRef.current) {
          return { ok: false, superseded: true }
        }
        const msg = errorMessage(cause)
        showToast('error', msg)
        return { ok: false, error: msg }
      } finally {
        if (mountedRef.current && mutGen === mutationGenRef.current) {
          setBusyKey(null)
        }
      }
    },
    [commitSnapshot, showToast, t],
  )

  const handleFetchHarnessDiagnostics =
    useCallback(async (): Promise<HarnessDiagnosticsSnapshot> => {
      const api = vela?.integrations
      if (!api || typeof api.getHarnessDiagnostics !== 'function') {
        throw new Error(t('settings.integrations.unavailable'))
      }
      return api.getHarnessDiagnostics()
    }, [t])

  const handleOpenArtifactsAction = useCallback(
    (id: OpenArtifactsInstallableAgentId, action: OpenArtifactsAgentAction) => {
      const api = vela?.integrations
      if (!api) return
      runAction(
        `oa:${id}:${action}`,
        () => api.manageOpenArtifacts(id, action),
        t('settings.integrations.actionDone'),
      )
    },
    [runAction, t],
  )

  const handleInstallMissingOpenArtifacts = useCallback(() => {
    const api = vela?.integrations
    if (!api) return
    void runMutation('oa:install-missing', async () => {
      const result = await api.installMissingOpenArtifacts()
      return formatBatchOutcome(
        result,
        t('settings.integrations.mcp.oaInstalledFeedback', {
          count: result.appliedCount,
        }),
        t('settings.integrations.mcp.oaInstalledNoop'),
      )
    })
  }, [formatBatchOutcome, runMutation, t])

  const handleCliAction = useCallback(
    (action: TerminalAction) => {
      const api = vela?.integrations
      if (!api) return
      runAction(
        `cli:${action}`,
        () => api.manageCliLauncher(action),
        t('settings.integrations.cliDone'),
      )
    },
    [runAction, t],
  )

  const handleUpdateAll = useCallback(() => {
    const api = vela?.integrations
    if (!api) return
    void runMutation('update-all', async () => {
      const result = await api.updateAll()
      const failures = result.results.filter((entry) => !entry.ok)
      if (failures.length > 0) {
        const details = failures
          .map((entry) => {
            const label = formatUpdateItemLabel(entry, result.snapshot, t)
            return entry.error ? `${label}: ${entry.error}` : label
          })
          .join('; ')
        return {
          snapshot: result.snapshot,
          error:
            result.updatedCount > 0
              ? t('settings.integrations.updateAllPartialError', {
                  updated: result.updatedCount,
                  failed: failures.length,
                  details,
                })
              : t('settings.integrations.updateAllError', { details }),
        }
      }
      return {
        snapshot: result.snapshot,
        doneBadge: 'update-all',
        notice:
          result.updatedCount > 0
            ? t('settings.integrations.updateAllDone', {
                count: result.updatedCount,
              })
            : t('settings.integrations.updateAllNoop'),
      }
    })
  }, [runMutation, t])

  const handleReconnectService = useCallback(
    (start: boolean) => {
      const oaBridge = vela?.openArtifacts
      if (!oaBridge || typeof oaBridge.reconnect !== 'function') return
      setServiceBusy(start ? 'start' : 'reconnect')
      void reconnectOpenArtifacts(start)
        .then(() => {
          showToast('notice', t('settings.integrations.refreshDone'))
          void refresh(false)
        })
        .catch((cause) => {
          showToast('error', errorMessage(cause))
        })
        .finally(() => {
          if (mountedRef.current) setServiceBusy(null)
        })
    },
    [refresh, showToast, t],
  )

  const handleToggleHostContext = useCallback(
    (injectHostContext: boolean) => {
      const api = vela?.integrations
      if (!api || typeof api.getSnapshot !== 'function') return
      void runMutation('host-context', async () => {
        await updateHerdrSettings({ injectHostContext })
        const nextSnapshot = await api.getSnapshot()
        return {
          snapshot: nextSnapshot,
          notice: injectHostContext
            ? t('settings.integrations.prompt.enabledFeedback')
            : t('settings.integrations.prompt.disabledFeedback'),
        }
      })
    },
    [runMutation, t],
  )

  const handleReveal = useCallback(
    (path: string) => {
      void vela.revealPath(path).catch((cause) => {
        showToast('error', errorMessage(cause))
      })
    },
    [showToast],
  )

  const attentionCount = snapshot
    ? getIntegrationsAttentionCount(snapshot.badge)
    : 0
  const anyBusy = loading || busyKey !== null
  const canReconnectService =
    openArtifactsStatus.state !== 'disabled' &&
    typeof vela?.openArtifacts?.reconnect === 'function'
  const agyAttentionBroken = Boolean(
    snapshot?.badge.items.some((item) => item.id === 'hooks:agy'),
  )

  return (
    <div data-settings-integrations="true" className="flex flex-col gap-[10px]">
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>
            <TurningText text={t('settings.integrations.title')} delayMs={30} />
          </h2>
          <p className={styles.note}>{t('settings.integrations.note')}</p>
        </div>
        {available ? (
          <div className="flex flex-none items-center gap-2">
            {attentionCount > 0 ? (
              <Button
                variant="primary"
                size="sm"
                data-integrations-update-all="true"
                disabled={anyBusy}
                onClick={handleUpdateAll}
              >
                <ActionFeedbackIcon
                  busy={busyKey === 'update-all'}
                  done={doneKey === 'update-all'}
                />
                <span>
                  {t('settings.integrations.updateAll', {
                    count: attentionCount,
                  })}
                </span>
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              data-integrations-refresh="true"
              disabled={anyBusy}
              onClick={() => void refresh(true)}
            >
              <ActionFeedbackIcon
                busy={loading}
                done={doneKey === 'refresh'}
                idleIcon={<RefreshCw size={13} />}
              />
              <span>{t('common.action.refresh')}</span>
            </Button>
          </div>
        ) : null}
      </div>

      {!available ? (
        <div className={styles.card}>
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {t('settings.integrations.unavailable')}
            </span>
          </div>
        </div>
      ) : !snapshot ? (
        loading ? (
          <div className={styles.card}>
            <div className={styles.cardRow}>
              <span className={styles.cardSub}>
                {t('settings.integrations.loading')}
              </span>
            </div>
          </div>
        ) : null
      ) : (
        <>
          {/* Group 1 · Vela Managed Skill */}
          <ManagedSkillSection
            skillId="intelligent-ui"
            snapshot={snapshot.intelligentUi}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onAction={(target, action) =>
              handleSkillAction('intelligent-ui', target, action)
            }
            onInstallMissing={() => handleInstallMissingSkill('intelligent-ui')}
            onRequestReplace={(target, path, trigger) =>
              setPendingReplace({
                skillId: 'intelligent-ui',
                target,
                path,
                trigger,
              })
            }
            onReveal={handleReveal}
            highlighted={highlightRowId === 'row-skill-iui'}
            t={t}
          />

          {/* Group 2 · Vela Managed MCP & Plugins */}
          <ManagedMcpSection
            serviceStatus={openArtifactsStatus}
            syncedCardsCount={openArtifactsCards.length}
            serviceBusyAction={serviceBusy}
            canReconnectService={canReconnectService}
            onReconnectService={handleReconnectService}
            openArtifacts={snapshot.openArtifacts}
            projectMcp={snapshot.projectMcp}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onOpenArtifactsAction={handleOpenArtifactsAction}
            onInstallMissingOpenArtifacts={handleInstallMissingOpenArtifacts}
            highlightRowId={highlightRowId}
            t={t}
          />

          {/* Group 3 · Vela Injected Prompt (with co-located Antigravity plugin) */}
          <HostContextPromptSection
            injectHostContext={herdrSettings.injectHostContext}
            onToggleHostContext={handleToggleHostContext}
            agy={snapshot.hooks.agy}
            agyAttentionBroken={agyAttentionBroken}
            hostContextPreview={snapshot.hostContextPreview}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onHookAction={handleHookAction}
            highlighted={highlightRowId === 'row-host-context'}
            t={t}
          />

          {/* Group 4 · Safety Guards (5-engine matrix + custom `.vela/guards/` trusted repos) */}
          {snapshot.safetyGuards ? (
            <SafetyGuardsSection
              snapshot={snapshot.safetyGuards}
              busyKey={busyKey}
              anyBusy={anyBusy}
              onAction={handleSafetyGuardAction}
              onInstallMissing={handleInstallMissingSafetyGuards}
              onSetRepoTrust={handleSetSafetyGuardRepoTrust}
              highlighted={highlightRowId === 'row-safety-guards'}
              t={t}
            />
          ) : null}

          {/* Group 5 · External Terminal Hooks, CLI & Scripts */}
          <p className={styles.groupLabel}>
            {t('settings.integrations.hooks.group')}
          </p>
          <div className={styles.card}>
            <HostHooksSection
              hooks={snapshot.hooks}
              busyKey={busyKey}
              anyBusy={anyBusy}
              onAction={handleHookAction}
              highlighted={highlightRowId === 'row-hooks'}
              embedded
              t={t}
            />
            <CliLauncherSection
              status={snapshot.cliLauncher}
              error={snapshot.cliLauncherError}
              busyKey={busyKey}
              anyBusy={anyBusy}
              onAction={handleCliAction}
              highlighted={highlightRowId === 'row-cli-launcher'}
              embedded
              t={t}
            />
            <ManagedScriptsSection
              scripts={snapshot.managedScripts}
              onReveal={handleReveal}
              embedded
              t={t}
            />
          </div>

          {/* Group 6 · Read-Only Cross-Engine Harness Diagnostics */}
          <HarnessDiagnosticsSection
            onFetchDiagnostics={handleFetchHarnessDiagnostics}
            onNotify={showToast}
            snapshotVersion={snapshotVersion}
            homeDir={homeDir}
            highlighted={highlightRowId === 'row-harness-diagnostics'}
            t={t}
          />
        </>
      )}

      {pendingReplace ? (
        <ConfirmDialog
          title={t('settings.integrations.skill.replaceConfirmTitle')}
          description={t('settings.integrations.skill.replaceConfirmDesc', {
            path: pendingReplace.path,
            skill: pendingReplace.skillId,
          })}
          trigger={pendingReplace.trigger}
          onCancel={() => setPendingReplace(null)}
          onConfirm={() => {
            if (anyBusy) return
            const { skillId, target } = pendingReplace
            setPendingReplace(null)
            handleSkillAction(skillId, target, 'replace')
          }}
        />
      ) : null}

      <FloatingStatusToast toast={toast} />
    </div>
  )
}
