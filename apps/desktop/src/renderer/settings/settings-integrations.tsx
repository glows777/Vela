/**
 * `Settings › Integrations` hub: unified inspection and explicit management of
 * local skills (`intelligent-ui`, `vela-project`), host context & external
 * engine hooks, shared artifact agent plugins, the packaged CLI launcher, and
 * read-only Vela-managed internal scripts. Nothing is ever installed automatically.
 */

import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
  IntegrationsSnapshot,
  IntelligentUiSkillAction,
  IntelligentUiSkillTarget,
  ManagedSkillId,
} from '../../shared/integrations.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import type { TerminalAction } from '../../shared/terminal.ts'
import { useOpenArtifactsStatus } from '../artifacts/open-artifacts-store.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { revealDesktopPath } from '../owner-api.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { vela } from '../vela.ts'
import {
  getIntegrationsAttentionCount,
  syncIntegrationsBadge,
} from './integrations-badge-store.ts'
import {
  CliLauncherSection,
  HostHooksSection,
  ManagedScriptsSection,
} from './settings-integrations-hooks.tsx'
import {
  formatUpdateItemLabel,
  ManagedSkillSection,
  OpenArtifactsIntegrationsSection,
} from './settings-integrations-skill.tsx'
import { styles } from './settings-page-styles.ts'
import type { SettingsSection } from './settings-section.ts'

type MutationOutcome = {
  snapshot: IntegrationsSnapshot
  error?: string | null
  notice?: string | null
}

export function SettingsIntegrations({
  onNavigate,
}: {
  onNavigate?: (section: SettingsSection) => void
}) {
  const { t } = useI18n()
  const { status: openArtifactsStatus } = useOpenArtifactsStatus()
  const [snapshot, setSnapshot] = useState<IntegrationsSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{
    kind: 'error' | 'notice'
    text: string
  } | null>(null)
  const [pendingReplace, setPendingReplace] = useState<{
    skillId: ManagedSkillId
    target: IntelligentUiSkillTarget
    path: string
    trigger: HTMLButtonElement | null
  } | null>(null)

  const mountedRef = useRef(true)
  const requestGenRef = useRef(0)

  const bridge = vela?.integrations
  const available = typeof bridge?.getSnapshot === 'function'

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    const api = vela?.integrations
    if (!api || typeof api.getSnapshot !== 'function') return
    const gen = ++requestGenRef.current
    setLoading(true)
    setFeedback(null)
    setPendingReplace(null)
    try {
      const next = await api.getSnapshot()
      if (gen === requestGenRef.current) {
        syncIntegrationsBadge(next.badge)
      }
      if (!mountedRef.current || gen !== requestGenRef.current) return
      setSnapshot(next)
    } catch (cause) {
      if (!mountedRef.current || gen !== requestGenRef.current) return
      setFeedback({ kind: 'error', text: errorMessage(cause) })
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!available) return
    void refresh()
  }, [available, refresh])

  const runMutation = useCallback(
    async (
      key: string,
      execute: () => Promise<MutationOutcome>,
    ): Promise<void> => {
      const gen = ++requestGenRef.current
      setLoading(false)
      setBusyKey(key)
      setFeedback(null)
      setPendingReplace(null)
      try {
        const outcome = await execute()
        if (gen === requestGenRef.current) {
          syncIntegrationsBadge(outcome.snapshot.badge)
        }
        if (!mountedRef.current || gen !== requestGenRef.current) return
        setSnapshot(outcome.snapshot)
        if (outcome.error) {
          setFeedback({ kind: 'error', text: outcome.error })
        } else if (outcome.notice) {
          setFeedback({ kind: 'notice', text: outcome.notice })
        }
      } catch (cause) {
        if (!mountedRef.current || gen !== requestGenRef.current) return
        setFeedback({ kind: 'error', text: errorMessage(cause) })
      } finally {
        if (mountedRef.current && gen === requestGenRef.current) {
          setBusyKey(null)
        }
      }
    },
    [],
  )

  const runAction = useCallback(
    (
      key: string,
      execute: () => Promise<{
        ok: boolean
        snapshot: IntegrationsSnapshot
        error?: string
      }>,
    ) => {
      void runMutation(key, async () => {
        const result = await execute()
        return {
          snapshot: result.snapshot,
          error: result.ok
            ? null
            : result.error || t('settings.integrations.actionFailed'),
        }
      })
    },
    [runMutation, t],
  )

  const handleSkillAction = useCallback(
    (
      skillId: ManagedSkillId,
      target: IntelligentUiSkillTarget,
      action: IntelligentUiSkillAction,
    ) => {
      const api = vela?.integrations
      if (!api) return
      runAction(`skill:${skillId}:${target}:${action}`, () =>
        api.manageSkill(target, action, skillId),
      )
    },
    [runAction],
  )

  const handleHookAction = useCallback(
    (id: DesktopEngineHookId, action: DesktopEngineHookAction) => {
      const api = vela?.integrations
      if (!api) return
      runAction(`hook:${id}:${action}`, () => api.manageHook(id, action))
    },
    [runAction],
  )

  const handleOpenArtifactsAction = useCallback(
    (id: OpenArtifactsInstallableAgentId, action: OpenArtifactsAgentAction) => {
      const api = vela?.integrations
      if (!api) return
      runAction(`oa:${id}:${action}`, () => api.manageOpenArtifacts(id, action))
    },
    [runAction],
  )

  const handleCliAction = useCallback(
    (action: TerminalAction) => {
      const api = vela?.integrations
      if (!api) return
      runAction(`cli:${action}`, () => api.manageCliLauncher(action))
    },
    [runAction],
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
        notice:
          result.updatedCount > 0
            ? t('settings.integrations.updateAllDone', {
                count: result.updatedCount,
              })
            : t('settings.integrations.updateAllNoop'),
      }
    })
  }, [runMutation, t])

  const handleReveal = useCallback((path: string) => {
    setFeedback(null)
    void revealDesktopPath(path).catch((cause) => {
      if (mountedRef.current) {
        setFeedback({ kind: 'error', text: errorMessage(cause) })
      }
    })
  }, [])

  const attentionCount = snapshot
    ? getIntegrationsAttentionCount(snapshot.badge)
    : 0
  const anyBusy = loading || busyKey !== null

  return (
    <div data-settings-integrations="true" className="flex flex-col gap-[10px]">
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>{t('settings.integrations.title')}</h2>
          <p className={styles.note}>{t('settings.integrations.note')}</p>
        </div>
        {available ? (
          <div className="flex flex-none items-center gap-2">
            {attentionCount > 0 ? (
              <Button
                variant="primary"
                size="sm"
                data-integrations-update-all="true"
                loading={busyKey === 'update-all'}
                disabled={anyBusy}
                onClick={handleUpdateAll}
              >
                {t('settings.integrations.updateAll', {
                  count: attentionCount,
                })}
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              loading={loading}
              disabled={anyBusy}
              onClick={() => void refresh()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t('common.action.refresh')}</span>
            </Button>
          </div>
        ) : null}
      </div>

      {feedback?.kind === 'error' ? (
        <p className={styles.error} role="alert">
          {feedback.text}
        </p>
      ) : feedback?.kind === 'notice' ? (
        <output className={styles.microFeedback}>{feedback.text}</output>
      ) : null}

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
          <ManagedSkillSection
            skillId="intelligent-ui"
            snapshot={snapshot.intelligentUi}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onAction={(target, action) =>
              handleSkillAction('intelligent-ui', target, action)
            }
            onRequestReplace={(target, path, trigger) =>
              setPendingReplace({
                skillId: 'intelligent-ui',
                target,
                path,
                trigger,
              })
            }
            t={t}
          />
          <ManagedSkillSection
            skillId="vela-project"
            snapshot={snapshot.velaProject}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onAction={(target, action) =>
              handleSkillAction('vela-project', target, action)
            }
            onRequestReplace={(target, path, trigger) =>
              setPendingReplace({
                skillId: 'vela-project',
                target,
                path,
                trigger,
              })
            }
            t={t}
          />
          <HostHooksSection
            hooks={snapshot.hooks}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onAction={handleHookAction}
            onNavigate={onNavigate}
            t={t}
          />
          <OpenArtifactsIntegrationsSection
            snapshot={snapshot.openArtifacts}
            disabled={openArtifactsStatus.state === 'disabled'}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onAction={handleOpenArtifactsAction}
            t={t}
          />
          <CliLauncherSection
            status={snapshot.cliLauncher}
            error={snapshot.cliLauncherError}
            busyKey={busyKey}
            anyBusy={anyBusy}
            onAction={handleCliAction}
            t={t}
          />
          <ManagedScriptsSection
            scripts={snapshot.managedScripts}
            onReveal={handleReveal}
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
    </div>
  )
}
