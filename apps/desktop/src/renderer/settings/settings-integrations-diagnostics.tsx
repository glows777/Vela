/**
 * Calm, collapsible read-only Cross-Engine Harness Diagnostics card
 * (`#row-harness-diagnostics`) at the bottom of `Settings › Integrations`.
 *
 * Strictly read-only: collapsed by default, scans on first expand and on
 * `Re-scan`, surfaces localized findings and read-only guidance with ZERO
 * `~/.agents/` mutation buttons, and copies a formatted plain-text report.
 */

import { Copy, Folder, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  HarnessDiagnosticsCategory,
  HarnessDiagnosticsEngineSkillCount,
  HarnessDiagnosticsFinding,
  HarnessDiagnosticsSnapshot,
} from '../../shared/integrations.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { vela } from '../vela.ts'
import {
  ActionFeedbackIcon,
  DisclosureChevron,
  StatusDotText,
} from './settings-integrations-shared.tsx'
import { hubStyles } from './settings-integrations-styles.ts'
import { styles } from './settings-page-styles.ts'

function paramString(
  finding: HarnessDiagnosticsFinding,
  key: string,
  fallback = '',
): string {
  const val = finding.params?.[key]
  return val === undefined ? fallback : String(val)
}

function paramNumber(finding: HarnessDiagnosticsFinding, key: string): number {
  const val = finding.params?.[key]
  if (typeof val === 'number' && Number.isFinite(val)) return val
  const parsed = Number(val)
  return Number.isFinite(parsed) ? parsed : 0
}

function describeFinding(
  finding: HarnessDiagnosticsFinding,
  t: TranslateFn,
): { title: string; guide: string } {
  switch (finding.code) {
    case 'skill_broken_symlink': {
      const target = paramString(finding, 'target')
      return {
        title: t(
          'settings.integrations.diagnostics.finding.skillBrokenSymlink',
          { skill: paramString(finding, 'skill') },
        ),
        guide: target
          ? t(
              'settings.integrations.diagnostics.finding.skillBrokenSymlinkGuide',
              { target },
            )
          : t(
              'settings.integrations.diagnostics.finding.skillBrokenSymlinkNoTargetGuide',
            ),
      }
    }
    case 'skill_dir_unreadable':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.skillDirUnreadable',
          { target: paramString(finding, 'target') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.skillDirUnreadableGuide',
        ),
      }
    case 'skill_cross_engine_drift':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.skillCrossEngineDrift',
          {
            engine: paramString(finding, 'engine'),
            missingCount: paramNumber(finding, 'missingCount'),
            sharedCount: paramNumber(finding, 'sharedCount'),
            sample: paramString(finding, 'sample'),
          },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.skillCrossEngineDriftGuide',
        ),
      }
    case 'safety_guard_invalid_json':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.safetyGuardInvalidJson',
          { engine: paramString(finding, 'engine') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.safetyGuardInvalidJsonGuide',
        ),
      }
    case 'safety_guard_outdated':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.safetyGuardOutdated',
          {
            engine: paramString(finding, 'engine'),
            version: paramString(finding, 'version'),
          },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.safetyGuardOutdatedGuide',
          { engine: paramString(finding, 'engine') },
        ),
      }
    case 'safety_guard_unmanaged':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.safetyGuardUnmanaged',
          { engine: paramString(finding, 'engine') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.safetyGuardUnmanagedGuide',
        ),
      }
    case 'safety_guard_absent':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.safetyGuardAbsent',
          { engine: paramString(finding, 'engine') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.safetyGuardAbsentGuide',
          { engine: paramString(finding, 'engine') },
        ),
      }
    case 'safety_guard_untrusted_repo_skipped':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.safetyGuardUntrustedRepoSkipped',
          { count: paramNumber(finding, 'count') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.safetyGuardUntrustedRepoSkippedGuide',
        ),
      }
    case 'integration_skill_outdated': {
      const rawTarget = paramString(finding, 'target')
      const targetLabel =
        rawTarget === 'shared'
          ? t('settings.integrations.skill.sharedTitle')
          : rawTarget
      return {
        title: t(
          'settings.integrations.diagnostics.finding.integrationSkillOutdated',
          { target: targetLabel },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.integrationSkillOutdatedGuide',
        ),
      }
    }
    case 'integration_hook_outdated':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.integrationHookOutdated',
          { engine: paramString(finding, 'engine') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.integrationHookOutdatedGuide',
        ),
      }
    case 'integration_hook_invalid_json':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.integrationHookInvalidJson',
          { engine: paramString(finding, 'engine') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.integrationHookInvalidJsonGuide',
        ),
      }
    case 'integration_open_artifacts_outdated':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.integrationOpenArtifactsOutdated',
          { engine: paramString(finding, 'engine') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.integrationOpenArtifactsOutdatedGuide',
        ),
      }
    case 'integration_open_artifacts_broken':
      return {
        title: t(
          'settings.integrations.diagnostics.finding.integrationOpenArtifactsBroken',
          { engine: paramString(finding, 'engine') },
        ),
        guide: t(
          'settings.integrations.diagnostics.finding.integrationOpenArtifactsBrokenGuide',
        ),
      }
  }
}

function describeCategory(
  category: HarnessDiagnosticsCategory,
  t: TranslateFn,
): string {
  switch (category) {
    case 'skills':
      return t('settings.integrations.diagnostics.categorySkills')
    case 'safety_guards':
      return t('settings.integrations.diagnostics.categorySafetyGuards')
    default:
      return t('settings.integrations.diagnostics.categoryIntegrations')
  }
}

function skillDirTitle(
  item: HarnessDiagnosticsEngineSkillCount,
  t: TranslateFn,
): string {
  if (item.id === 'shared') {
    return t('settings.integrations.diagnostics.sharedDirTitle')
  }
  return item.title
}

function formatCheckedTime(checkedAt: number): string {
  try {
    return new Date(checkedAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return new Date(checkedAt).toISOString()
  }
}

function inferHomeDirFromSnapshot(
  snapshot: HarnessDiagnosticsSnapshot,
): string | undefined {
  const sharedPath = snapshot.engineSkillCounts.find(
    (item) => item.id === 'shared',
  )?.path
  if (!sharedPath) return undefined
  const posixSuffix = '/.agents/skills'
  if (sharedPath.endsWith(posixSuffix)) {
    return sharedPath.slice(0, -posixSuffix.length)
  }
  const winSuffix = '\\.agents\\skills'
  if (sharedPath.endsWith(winSuffix)) {
    return sharedPath.slice(0, -winSuffix.length)
  }
  return undefined
}

function redactHomePath(rawPath: string, homeDir?: string): string {
  const normalizedHome = homeDir?.trim().replace(/[\\/]+$/, '')
  if (!normalizedHome) return rawPath
  if (rawPath === normalizedHome) return '~'
  if (
    rawPath.startsWith(`${normalizedHome}/`) ||
    rawPath.startsWith(`${normalizedHome}\\`)
  ) {
    return `~${rawPath.slice(normalizedHome.length)}`
  }
  return rawPath
}

function redactHomeInText(text: string, homeDir?: string): string {
  const normalizedHome = homeDir?.trim().replace(/[\\/]+$/, '')
  if (!normalizedHome) return text
  return text
    .replaceAll(`${normalizedHome}/`, '~/')
    .replaceAll(`${normalizedHome}\\`, '~\\')
    .replaceAll(normalizedHome, '~')
}

function formatHarnessDiagnosticsReport(
  snapshot: HarnessDiagnosticsSnapshot,
  t: TranslateFn,
  homeDir?: string,
): string {
  const effectiveHome = homeDir?.trim() || inferHomeDirFromSnapshot(snapshot)
  const pathLabel = t('settings.integrations.diagnostics.reportPathLabel')
  const lines: string[] = [
    t('settings.integrations.diagnostics.reportHeader'),
    `${t('settings.integrations.diagnostics.checkedAt', { time: new Date(snapshot.checkedAt).toISOString() })}`,
    `${t('settings.integrations.diagnostics.healthyPill', { count: snapshot.counts.healthy })} | ${t('settings.integrations.diagnostics.warningsPill', { count: snapshot.counts.warning })} | ${t('settings.integrations.diagnostics.errorsPill', { count: snapshot.counts.error })}`,
    '',
    `${t('settings.integrations.diagnostics.skillDirsLabel')}:`,
  ]
  for (const dir of snapshot.engineSkillCounts) {
    const status = !dir.exists
      ? t('settings.integrations.diagnostics.notFound')
      : dir.brokenSymlinkCount > 0
        ? `${t('settings.integrations.diagnostics.skillCount', { count: dir.skillCount })} (${t('settings.integrations.diagnostics.skillBrokenCount', { count: dir.brokenSymlinkCount })})`
        : t('settings.integrations.diagnostics.skillCount', {
            count: dir.skillCount,
          })
    lines.push(
      `- ${skillDirTitle(dir, t)}: ${status} [${redactHomePath(dir.path, effectiveHome)}]`,
    )
  }
  lines.push('')
  if (snapshot.findings.length === 0) {
    lines.push(t('settings.integrations.diagnostics.emptyHealthy'))
  } else {
    for (const finding of snapshot.findings) {
      const desc = describeFinding(finding, t)
      const sev =
        finding.severity === 'error'
          ? t('settings.integrations.diagnostics.severityError')
          : t('settings.integrations.diagnostics.severityWarning')
      const cat = describeCategory(finding.category, t)
      lines.push(
        `[${sev}] (${cat}) ${redactHomeInText(desc.title, effectiveHome)}`,
      )
      if (finding.path) {
        lines.push(
          `  ${pathLabel}: ${redactHomePath(finding.path, effectiveHome)}`,
        )
      }
      lines.push(`  -> ${redactHomeInText(desc.guide, effectiveHome)}`)
    }
  }
  return `${lines.join('\n')}\n`
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof vela?.copyMessageCode === 'function') {
    await vela.copyMessageCode(text)
    return
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  throw new Error('Clipboard API is unavailable.')
}

export function HarnessDiagnosticsSection({
  onFetchDiagnostics,
  onNotify,
  onCopyText,
  initialSnapshot = null,
  snapshotVersion = 0,
  homeDir,
  highlighted = false,
  defaultOpen = false,
  t,
}: {
  onFetchDiagnostics: () => Promise<HarnessDiagnosticsSnapshot>
  onNotify?: (kind: 'notice' | 'error', text: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  initialSnapshot?: HarnessDiagnosticsSnapshot | null
  snapshotVersion?: number
  homeDir?: string
  highlighted?: boolean
  defaultOpen?: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [snapshot, setSnapshot] = useState<HarnessDiagnosticsSnapshot | null>(
    initialSnapshot,
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const liveRef = useRef({
    mounted: true,
    scanGen: 0,
    lastVersion: snapshotVersion,
    copyTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  })

  useEffect(() => {
    const state = liveRef.current
    state.mounted = true
    return () => {
      state.mounted = false
      if (state.copyTimer !== undefined) clearTimeout(state.copyTimer)
    }
  }, [])

  const runScan = useCallback(async () => {
    const gen = ++liveRef.current.scanGen
    setLoading(true)
    setError(null)
    try {
      const next = await onFetchDiagnostics()
      if (!liveRef.current.mounted || gen !== liveRef.current.scanGen) return
      setSnapshot(next)
    } catch (cause) {
      if (!liveRef.current.mounted || gen !== liveRef.current.scanGen) return
      setSnapshot(null)
      setError(
        t('settings.integrations.diagnostics.loadError', {
          error: errorMessage(cause),
        }),
      )
    } finally {
      if (liveRef.current.mounted && gen === liveRef.current.scanGen) {
        setLoading(false)
      }
    }
  }, [onFetchDiagnostics, t])

  useEffect(() => {
    if (highlighted) setOpen(true)
  }, [highlighted])

  useEffect(() => {
    if (snapshotVersion === liveRef.current.lastVersion) return
    liveRef.current.lastVersion = snapshotVersion
    liveRef.current.scanGen++
    if (open) {
      void runScan()
    } else {
      setSnapshot(null)
      setError(null)
      setLoading(false)
    }
  }, [snapshotVersion, open, runScan])

  useEffect(() => {
    if (open && snapshot === null && !loading && error === null) {
      void runScan()
    }
  }, [open, snapshot, loading, error, runScan])

  const handleCopy = async () => {
    if (!snapshot) return
    const text = formatHarnessDiagnosticsReport(snapshot, t, homeDir)
    try {
      if (onCopyText) await onCopyText(text)
      else await copyTextToClipboard(text)
      if (!liveRef.current.mounted) return
      setCopied(true)
      if (liveRef.current.copyTimer !== undefined) {
        clearTimeout(liveRef.current.copyTimer)
      }
      liveRef.current.copyTimer = setTimeout(() => {
        if (liveRef.current.mounted) setCopied(false)
      }, 1800)
      onNotify?.(
        'notice',
        t('settings.integrations.diagnostics.copiedFeedback'),
      )
    } catch (cause) {
      if (liveRef.current.mounted) {
        onNotify?.('error', errorMessage(cause))
      }
    }
  }

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          {t('settings.integrations.diagnostics.group')}
        </p>
        <span className={hubStyles.groupHint}>
          {t('settings.integrations.diagnostics.groupHint')}
        </span>
      </div>

      <div
        id="row-harness-diagnostics"
        data-integrations-diagnostics="true"
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        <button
          type="button"
          data-diag-toggle="true"
          className={styles.disclosureTrigger}
          aria-expanded={open}
          onClick={() => setOpen((cur) => !cur)}
        >
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>{t('settings.integrations.diagnostics.title')}</span>
              <span className={styles.badge}>
                {t('settings.integrations.diagnostics.badgeReadOnly')}
              </span>
            </div>
            <span className={styles.cardSub}>
              {t('settings.integrations.diagnostics.desc')}
            </span>
          </div>

          <div className={styles.rowActions}>
            {snapshot ? (
              <div className="hidden sm:flex items-center gap-1.5">
                {snapshot.counts.error > 0 ? (
                  <span
                    className={cn(
                      styles.badge,
                      'bg-accent-soft text-accent-ink',
                    )}
                  >
                    {t('settings.integrations.diagnostics.errorsPill', {
                      count: snapshot.counts.error,
                    })}
                  </span>
                ) : null}
                {snapshot.counts.warning > 0 ? (
                  <span
                    className={cn(
                      styles.badge,
                      'border-[0.5px] border-border-strong text-ink',
                    )}
                  >
                    {t('settings.integrations.diagnostics.warningsPill', {
                      count: snapshot.counts.warning,
                    })}
                  </span>
                ) : null}
                {snapshot.counts.error === 0 &&
                snapshot.counts.warning === 0 ? (
                  <StatusDotText live>
                    {t('settings.integrations.diagnostics.healthyPill', {
                      count: snapshot.counts.healthy,
                    })}
                  </StatusDotText>
                ) : null}
              </div>
            ) : null}
            <DisclosureChevron open={open} />
          </div>
        </button>

        <Collapsible open={open}>
          <div className={styles.disclosureBody}>
            {loading && !snapshot ? (
              <span className={styles.cardSub}>
                {t('settings.integrations.diagnostics.loading')}
              </span>
            ) : error ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span
                  className={cn(styles.error, 'min-w-0 flex-1')}
                  role="alert"
                >
                  {error}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  data-diag-rescan="true"
                  loading={loading}
                  onClick={() => void runScan()}
                >
                  <RefreshCw size={12.5} aria-hidden="true" />
                  <span>{t('settings.integrations.diagnostics.rescan')}</span>
                </Button>
              </div>
            ) : snapshot ? (
              <div className="flex flex-col gap-3">
                {/* Summary severity pills + Re-scan & Copy actions */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      data-diag-count-healthy={snapshot.counts.healthy}
                      className={cn(
                        styles.badge,
                        'bg-paper border-[0.5px] border-hairline text-ink',
                      )}
                    >
                      <span
                        className="size-[6px] rounded-full bg-live-dot mr-1.5"
                        aria-hidden="true"
                      />
                      {t('settings.integrations.diagnostics.healthyPill', {
                        count: snapshot.counts.healthy,
                      })}
                    </span>
                    <span
                      data-diag-count-warning={snapshot.counts.warning}
                      className={cn(
                        styles.badge,
                        snapshot.counts.warning > 0
                          ? 'bg-paper border-[0.5px] border-border-strong text-ink font-semibold'
                          : 'bg-paper border-[0.5px] border-hairline text-subtle',
                      )}
                    >
                      {t('settings.integrations.diagnostics.warningsPill', {
                        count: snapshot.counts.warning,
                      })}
                    </span>
                    <span
                      data-diag-count-error={snapshot.counts.error}
                      className={cn(
                        styles.badge,
                        snapshot.counts.error > 0
                          ? 'bg-accent-soft text-accent-ink font-semibold'
                          : 'bg-paper border-[0.5px] border-hairline text-subtle',
                      )}
                    >
                      {t('settings.integrations.diagnostics.errorsPill', {
                        count: snapshot.counts.error,
                      })}
                    </span>
                    <span className="text-[11px] text-subtle ml-1 tabular-nums">
                      {t('settings.integrations.diagnostics.checkedAt', {
                        time: formatCheckedTime(snapshot.checkedAt),
                      })}
                    </span>
                  </div>

                  <div className={styles.rowActions}>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-diag-rescan="true"
                      disabled={loading}
                      onClick={() => void runScan()}
                    >
                      <ActionFeedbackIcon
                        busy={loading}
                        done={false}
                        idleIcon={<RefreshCw size={12.5} />}
                      />
                      <span>
                        {t('settings.integrations.diagnostics.rescan')}
                      </span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-diag-copy="true"
                      disabled={loading}
                      onClick={() => void handleCopy()}
                    >
                      <ActionFeedbackIcon
                        busy={false}
                        done={copied}
                        idleIcon={<Copy size={12.5} />}
                      />
                      <span>
                        {copied
                          ? t('settings.integrations.diagnostics.copied')
                          : t('settings.integrations.diagnostics.copy')}
                      </span>
                    </Button>
                  </div>
                </div>

                {/* Compact Shared + 5-Engine skill directory strip */}
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-medium text-subtle">
                    {t('settings.integrations.diagnostics.skillDirsLabel')}
                  </span>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-[6px]">
                    {snapshot.engineSkillCounts.map((dir) => (
                      <div
                        key={dir.id}
                        data-diag-skill-dir={dir.id}
                        title={dir.path}
                        className="rounded-[9px] bg-paper border-[0.5px] border-hairline px-[10px] py-[8px] flex flex-col gap-[3px] min-w-0"
                      >
                        <div className="flex items-center gap-[6px] min-w-0">
                          {dir.id === 'shared' ? (
                            <Folder
                              size={13}
                              className="flex-none text-subtle"
                              aria-hidden="true"
                            />
                          ) : (
                            <AgentIcon engine={dir.id} size={13} />
                          )}
                          <span className="text-[11.5px] font-medium text-ink truncate">
                            {skillDirTitle(dir, t)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                          {dir.exists ? (
                            <span className="text-muted">
                              {t(
                                'settings.integrations.diagnostics.skillCount',
                                { count: dir.skillCount },
                              )}
                            </span>
                          ) : (
                            <span className="text-subtle">
                              {t('settings.integrations.diagnostics.notFound')}
                            </span>
                          )}
                          {dir.brokenSymlinkCount > 0 ? (
                            <span className="text-accent-ink font-medium">
                              {t(
                                'settings.integrations.diagnostics.skillBrokenCount',
                                { count: dir.brokenSymlinkCount },
                              )}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Read-only findings list (ZERO ~/.agents/ mutation buttons) */}
                {snapshot.findings.length === 0 ? (
                  <div
                    data-diag-empty-healthy="true"
                    className="rounded-[9px] bg-paper border-[0.5px] border-hairline px-[12px] py-[10px]"
                  >
                    <StatusDotText live>
                      {t('settings.integrations.diagnostics.emptyHealthy')}
                    </StatusDotText>
                  </div>
                ) : (
                  <div
                    data-diag-findings-list="true"
                    className="rounded-[9px] bg-paper border-[0.5px] border-hairline overflow-hidden"
                  >
                    {snapshot.findings.map((finding) => {
                      const desc = describeFinding(finding, t)
                      const isError = finding.severity === 'error'
                      return (
                        <div
                          key={finding.id}
                          data-diag-finding={finding.id}
                          data-diag-severity={finding.severity}
                          className="flex flex-col gap-[4px] py-[9px] px-[12px] [&+&]:border-t-[0.5px] [&+&]:border-t-hairline"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={cn(
                                styles.badge,
                                isError
                                  ? 'bg-accent-soft text-accent-ink font-semibold'
                                  : 'border-[0.5px] border-border-strong text-ink',
                              )}
                            >
                              {isError
                                ? t(
                                    'settings.integrations.diagnostics.severityError',
                                  )
                                : t(
                                    'settings.integrations.diagnostics.severityWarning',
                                  )}
                            </span>
                            <span className={styles.badge}>
                              {describeCategory(finding.category, t)}
                            </span>
                            <span className="text-[12.5px] font-medium text-ink">
                              {desc.title}
                            </span>
                          </div>
                          {finding.path ? (
                            <code className={cn(styles.monoPath, 'selectable')}>
                              {finding.path}
                            </code>
                          ) : null}
                          <span className={styles.cardSub}>{desc.guide}</span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </Collapsible>
      </div>
    </>
  )
}
