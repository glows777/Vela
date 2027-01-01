/**
 * Presentational rows and pure formatting/redaction helpers for
 * `Settings › Devices & Mobile › Remote Hosts`.
 */

import { KeyRound, Monitor, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useId, useState } from 'react'
import type { HerdrMachine, HerdrSnapshot } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { isMacPlatform } from '../../shared/platform.ts'
import type {
  RemoteHostHcProbeResult,
  RemoteHostStatus,
  RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { styles } from './settings-page-styles.ts'

export const HEADLESS_BRIDGE_COMMAND =
  'bun run --cwd apps/desktop bridge --host tailscale --print-pair'
const KEYCHAIN_HINT_DELAY_MS = 2_500

function useMacKeychainHint(active: boolean): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active || !isMacPlatform()) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(
      () => setVisible(true),
      KEYCHAIN_HINT_DELAY_MS,
    )
    return () => window.clearTimeout(timer)
  }, [active])
  return active && visible
}

function KeychainPendingHint({
  active,
  target,
  className,
}: {
  active: boolean
  target: string
  className?: string
}) {
  const { t } = useI18n()
  const visible = useMacKeychainHint(active)
  if (!visible) return null
  return (
    <p
      className={cn(
        'm-0 flex items-start gap-1.5 rounded-[var(--vela-radius-sm)] border-[0.5px] border-hairline bg-canvas px-2.5 py-1.5 text-[11.5px] leading-[1.45] text-muted',
        className,
      )}
      role="status"
      data-remote-host-keychain-hint={target}
    >
      <KeyRound
        size={12}
        className="mt-[2px] flex-none text-subtle"
        aria-hidden="true"
      />
      <span>{t('settings.remoteHosts.keychainPendingHint')}</span>
    </p>
  )
}

const STATUS_DOT = 'size-[6px] flex-none rounded-full'
const BEARER_SECRET_RE = /\bBearer\s+[^\s"',;)]+/gi
const TOKEN_QUERY_RE = /([?&]token=)[^&\s"'#)]+/gi
const JSON_TOKEN_FIELD_RE = /(["']token["']\s*:\s*["'])[^"'\s,}]*["']?/gi
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export type HcProbeFailure = Extract<RemoteHostHcProbeResult, { ok: false }>

/** Redacts any token, pairing secret, or URL credentials before rendering errors. */
export function sanitizeRemoteHostError(
  cause: unknown,
  rawInputs?: readonly (string | null | undefined)[],
): string {
  let out = errorMessage(cause)
  if (rawInputs) {
    for (const raw of rawInputs) {
      if (!raw) continue
      const trimmed = raw.trim()
      if (!trimmed) continue
      const secrets = [trimmed]
      try {
        const parsed = new URL(trimmed)
        const tokenParam = parsed.searchParams.get('token')?.trim()
        if (tokenParam) secrets.push(tokenParam)
      } catch {
        // Not a URL; redact the raw input directly.
      }
      for (const secret of secrets) {
        if (secret.length < 4) continue
        out = out.replaceAll(secret, '[REDACTED]')
        const encoded = encodeURIComponent(secret)
        if (encoded !== secret) {
          out = out.replaceAll(encoded, '[REDACTED]')
        }
      }
    }
  }
  out = out.replace(BEARER_SECRET_RE, 'Bearer [REDACTED]')
  out = out.replace(TOKEN_QUERY_RE, '$1[REDACTED]')
  out = out.replace(JSON_TOKEN_FIELD_RE, (match, prefix: string) => {
    const quote = prefix.endsWith("'") ? "'" : '"'
    const hadClosing = match.length > prefix.length && match.endsWith(quote)
    return `${prefix}[REDACTED]${hadClosing ? quote : ''}`
  })
  out = out.replace(URL_USERINFO_RE, '$1[REDACTED]@')
  return out
}

/** Formats a normalized Bridge base URL into a calm mono host[:port] label. */
export function formatRemoteHostEndpoint(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl)
    const path = parsed.pathname.replace(/\/+$/, '')
    return path ? `${parsed.host}${path}` : parsed.host
  } catch {
    return baseUrl
  }
}

function extractHostToken(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const withoutUser = trimmed.includes('@')
    ? trimmed.slice(trimmed.lastIndexOf('@') + 1)
    : trimmed
  if (withoutUser.startsWith('[')) {
    const end = withoutUser.indexOf(']')
    return end > 1 ? withoutUser.slice(1, end).toLowerCase() : null
  }
  const colonIdx = withoutUser.indexOf(':')
  const host = colonIdx > 0 ? withoutUser.slice(0, colonIdx) : withoutUser
  return host.toLowerCase() || null
}

/** Lists connected `hc` SSH machines not yet paired in `hosts`. */
export function listImportableHcMachines(
  snapshot: HerdrSnapshot | null,
  hosts: readonly RemoteHostSummary[],
): HerdrMachine[] {
  const machines = snapshot?.machines ?? []
  if (machines.length === 0) return []

  const pairedHcNames = new Set<string>()
  const pairedHostnames = new Set<string>()
  for (const host of hosts) {
    if (host.hcMachine) pairedHcNames.add(host.hcMachine)
    try {
      const hostname = new URL(host.baseUrl).hostname.toLowerCase()
      if (hostname && !LOOPBACK_HOSTS.has(hostname)) {
        pairedHostnames.add(hostname)
      }
    } catch {
      // Ignore unparseable URLs when matching candidates.
    }
  }

  return machines.filter((machine) => {
    if (machine.state !== 'connected') return false
    if (pairedHcNames.has(machine.name)) return false
    const hostCandidate = extractHostToken(machine.host || machine.target)
    if (hostCandidate && pairedHostnames.has(hostCandidate)) return false
    return true
  })
}

function formatRemoteStatus(
  status: RemoteHostStatus,
  t: TranslateFn,
): {
  label: string
  tone: 'live' | 'warn' | 'muted'
  loading?: boolean
} {
  switch (status.state) {
    case 'connected':
      return {
        label:
          typeof status.latencyMs === 'number'
            ? t('settings.remoteHosts.statusConnectedLatency', {
                ms: Math.max(0, Math.round(status.latencyMs)),
              })
            : t('settings.remoteHosts.statusConnected'),
        tone: 'live',
      }
    case 'connecting':
      return {
        label: t('settings.remoteHosts.statusConnecting'),
        tone: 'muted',
        loading: true,
      }
    case 'reconnecting':
      return {
        label: t('settings.remoteHosts.statusReconnecting'),
        tone: 'muted',
        loading: true,
      }
    case 'auth_required':
      return {
        label: t('settings.remoteHosts.statusAuthRequired'),
        tone: 'warn',
      }
    case 'error':
      return {
        label: t('settings.remoteHosts.statusError'),
        tone: 'warn',
      }
    default:
      return {
        label: t('settings.remoteHosts.statusDisconnected'),
        tone: 'muted',
      }
  }
}

export function RemoteHostFormActions({
  error,
  submitting,
  submitLabel,
  hintTarget = 'form',
  onCancel,
}: {
  error: string | null
  submitting: boolean
  submitLabel: string
  hintTarget?: string
  onCancel: () => void
}) {
  const { t } = useI18n()
  return (
    <>
      <KeychainPendingHint active={submitting} target={hintTarget} />
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={submitting}
          onClick={onCancel}
        >
          {t('common.action.cancel')}
        </Button>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          loading={submitting}
          disabled={submitting}
        >
          {submitLabel}
        </Button>
      </div>
    </>
  )
}

export function RemoteHostRow({
  host,
  hcConnected,
  busy,
  reconnecting,
  reimporting,
  reauthOpen,
  reauthInput,
  reauthSubmitting,
  reauthError,
  onReconnect,
  onOpenRemoteScreen,
  onReimportFromHc,
  onToggleReauth,
  onReauthInputChange,
  onSubmitReauth,
  onRequestRemove,
}: {
  host: RemoteHostSummary
  hcConnected: boolean
  busy: boolean
  reconnecting: boolean
  reimporting: boolean
  reauthOpen: boolean
  reauthInput: string
  reauthSubmitting: boolean
  reauthError: string | null
  onReconnect: () => void
  onOpenRemoteScreen?: () => void
  onReimportFromHc: () => void
  onToggleReauth: () => void
  onReauthInputChange: (value: string) => void
  onSubmitReauth: (event: FormEvent) => void
  onRequestRemove: (trigger: HTMLButtonElement) => void
}) {
  const { t } = useI18n()
  const reauthInputId = useId()
  const statusInfo = formatRemoteStatus(host.status, t)
  const needsAuth = host.status.state === 'auth_required'
  const canReimportHc = needsAuth && Boolean(host.hcMachine) && hcConnected
  const endpoint = formatRemoteHostEndpoint(host.baseUrl)
  const statusError =
    !needsAuth && host.status.error
      ? sanitizeRemoteHostError(host.status.error)
      : null
  const projectsError = host.status.projectsError
    ? sanitizeRemoteHostError(host.status.projectsError)
    : null

  return (
    <div
      className={styles.disclosureWrap}
      data-remote-host-row={host.id}
      data-remote-host-status={host.status.state}
    >
      <div className={styles.cardRow}>
        <div className={styles.cardMain}>
          <div className={styles.cardTitle}>
            <span>{host.name}</span>
            <span
              className={cn(
                styles.statusInline,
                'tabular-nums',
                statusInfo.tone === 'live'
                  ? 'text-live-dot font-medium'
                  : statusInfo.tone === 'warn'
                    ? 'text-accent-ink font-medium'
                    : 'text-muted',
              )}
            >
              {statusInfo.loading ? (
                <StatusMark state="loading" size={12} tone="subtle" />
              ) : (
                <span
                  className={cn(
                    STATUS_DOT,
                    statusInfo.tone === 'live'
                      ? 'bg-live-dot'
                      : statusInfo.tone === 'warn'
                        ? 'bg-accent'
                        : 'bg-subtle',
                  )}
                  aria-hidden="true"
                />
              )}
              <span>{statusInfo.label}</span>
            </span>
            {host.hcMachine ? (
              <span className={styles.badge}>
                {t('settings.remoteHosts.hcLinkedBadge', {
                  machine: host.hcMachine,
                })}
              </span>
            ) : null}
          </div>

          <span
            className={cn(
              styles.cardSub,
              'inline-flex flex-wrap items-center gap-1.5',
            )}
          >
            <span className={cn(styles.monoPath, 'selectable')}>
              {endpoint}
            </span>
            {host.status.bridgeVersion ? (
              <>
                <span className="opacity-45" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono text-[11px]">
                  {`v${host.status.bridgeVersion}`}
                </span>
              </>
            ) : null}
          </span>

          {needsAuth ? (
            <span
              className="mt-0.5 text-[11.5px] leading-[1.42] text-accent-ink"
              data-remote-host-auth-hint={host.id}
            >
              {t('settings.remoteHosts.authRequiredHint')}
            </span>
          ) : null}

          {statusError ? (
            <span
              className="mt-0.5 text-[11.5px] leading-[1.42] text-accent-ink wrap-anywhere"
              data-remote-host-error={host.id}
            >
              {statusError}
            </span>
          ) : null}

          {projectsError ? (
            <span
              className="mt-0.5 text-[11.5px] leading-[1.42] text-accent-ink wrap-anywhere"
              data-remote-host-projects-error={host.id}
            >
              {projectsError}
            </span>
          ) : null}

          <KeychainPendingHint
            active={reimporting}
            target={host.id}
            className="mt-1.5"
          />
        </div>

        <div className={styles.rowActions}>
          {host.status.state === 'connected' && onOpenRemoteScreen ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              data-remote-host-screen={host.id}
              onClick={onOpenRemoteScreen}
            >
              <Monitor size={12} aria-hidden="true" />
              <span>{t('settings.remoteHosts.screenButton')}</span>
            </Button>
          ) : null}

          {canReimportHc ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={reimporting}
              disabled={busy}
              onClick={onReimportFromHc}
            >
              {t('settings.remoteHosts.reimportFromHc')}
            </Button>
          ) : null}

          {needsAuth ? (
            <Button
              type="button"
              variant={canReimportHc ? 'secondary' : 'primary'}
              size="sm"
              aria-expanded={reauthOpen}
              disabled={busy}
              onClick={onToggleReauth}
            >
              {t('settings.remoteHosts.reauthButton')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={reconnecting}
              disabled={busy}
              onClick={onReconnect}
            >
              {t('settings.remoteHosts.reconnectButton')}
            </Button>
          )}

          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-label={t('settings.remoteHosts.removeAria', {
              name: host.name,
            })}
            title={t('settings.remoteHosts.removeAria', { name: host.name })}
            disabled={busy}
            onClick={(event) => onRequestRemove(event.currentTarget)}
          >
            <Trash2 size={12} aria-hidden="true" />
          </Button>
        </div>
      </div>

      <Collapsible open={reauthOpen}>
        <form
          className={cn(styles.disclosureBody, 'flex flex-col gap-3')}
          data-remote-host-reauth={host.id}
          onSubmit={onSubmitReauth}
        >
          <Field
            label={t('settings.remoteHosts.reauthInputLabel')}
            htmlFor={reauthInputId}
            note={t('settings.remoteHosts.reauthInputNote', {
              name: host.name,
            })}
          >
            <Input
              id={reauthInputId}
              type="password"
              value={reauthInput}
              disabled={reauthSubmitting}
              placeholder={t('settings.remoteHosts.reauthInputPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => onReauthInputChange(event.target.value)}
            />
          </Field>
          <RemoteHostFormActions
            error={reauthError}
            submitting={reauthSubmitting}
            submitLabel={t('common.action.save')}
            hintTarget={`reauth:${host.id}`}
            onCancel={onToggleReauth}
          />
        </form>
      </Collapsible>
    </div>
  )
}

export function HcImportCandidateRow({
  machine,
  importing,
  savingCredentials = false,
  disabled,
  probeFailure,
  copiedId,
  onImport,
  onCopySetup,
}: {
  machine: HerdrMachine
  importing: boolean
  savingCredentials?: boolean
  disabled: boolean
  probeFailure: HcProbeFailure | undefined
  copiedId: string | null
  onImport: () => void
  onCopySetup: () => void
}) {
  const { t } = useI18n()
  const copyKey = `remote-host-setup:${machine.name}`
  const showSetupCommand =
    probeFailure !== undefined &&
    (probeFailure.code === 'bridge_not_configured' ||
      probeFailure.code === 'no_endpoint' ||
      probeFailure.code === 'bridge_unreachable')

  return (
    <div
      className={styles.cardRow}
      data-remote-host-hc-candidate={machine.name}
    >
      <div className={styles.cardMain}>
        <div className={styles.cardTitle}>
          <span>{machine.name}</span>
          <span className={styles.badge}>
            {t('settings.remoteHosts.hcReadyBadge')}
          </span>
        </div>
        <span className={styles.cardSub}>
          {machine.host || machine.target}
          {' · '}
          {t('settings.remoteHosts.hcImportSub')}
        </span>

        <KeychainPendingHint
          active={savingCredentials}
          target={machine.name}
          className="mt-1.5"
        />

        {probeFailure ? (
          <div
            className="mt-1.5 flex flex-col gap-1.5 text-[11.5px] leading-[1.45]"
            data-remote-host-setup-hint={machine.name}
            data-remote-host-probe-code={probeFailure.code}
          >
            <span className="text-accent-ink wrap-anywhere">
              {probeFailure.code === 'bridge_not_configured'
                ? t('settings.remoteHosts.setupHintBridgeMissing', {
                    machine: machine.name,
                  })
                : showSetupCommand
                  ? t('settings.remoteHosts.setupHintUnreachable', {
                      machine: machine.name,
                      detail: sanitizeRemoteHostError(probeFailure.message),
                    })
                  : sanitizeRemoteHostError(probeFailure.message)}
            </span>
            {showSetupCommand ? (
              <div className="flex flex-wrap items-center gap-2">
                <code
                  className={cn(
                    styles.monoPath,
                    'selectable rounded-[var(--vela-radius-sm)] bg-surface-subtle px-2 py-1 text-[11px]',
                  )}
                >
                  {HEADLESS_BRIDGE_COMMAND}
                </code>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--vela-radius-sm)] border border-hairline bg-canvas text-muted text-[11px] hover:text-ink"
                  onClick={onCopySetup}
                >
                  <CopyIcon copied={copiedId === copyKey} size={11} />
                  <span>
                    {copiedId === copyKey
                      ? t('common.action.copied')
                      : t('common.action.copy')}
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className={styles.rowActions}>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={importing}
          disabled={disabled}
          onClick={onImport}
        >
          {t('settings.remoteHosts.hcImportButton')}
        </Button>
      </div>
    </div>
  )
}
