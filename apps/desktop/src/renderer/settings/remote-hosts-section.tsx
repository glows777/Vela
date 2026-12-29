/**
 * `Settings › Devices & Mobile › Remote Hosts`: manage cross-machine Vela Host
 * Bridge clients via one-click connected `hc` SSH machine import or manual
 * `vela://pair?...` URI paste, live status/latency updates, re-authentication,
 * reconnect, and removal.
 */

import { Plus } from 'lucide-react'
import {
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HerdrMachine, HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  RemoteHostId,
  RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { Field, Input } from '../components/field.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { vela } from '../vela.ts'
import {
  formatRemoteHostEndpoint,
  HcImportCandidateRow,
  type HcProbeFailure,
  HEADLESS_BRIDGE_COMMAND,
  listImportableHcMachines,
  RemoteHostFormActions,
  RemoteHostRow,
  sanitizeRemoteHostError,
} from './remote-hosts-rows.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'

const PAIR_CLI_COMMAND = 'bun run --cwd apps/desktop bridge:pair'
const PAIR_URI_SCHEME = 'vela://pair'

const ALERT_ERROR =
  'm-0 py-[9px] px-[12px] rounded-[8px] bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.45]'

function upsertHostSummary(
  prev: RemoteHostSummary[],
  next: RemoteHostSummary,
): RemoteHostSummary[] {
  const idx = prev.findIndex((entry) => entry.id === next.id)
  if (idx === -1) return [...prev, next]
  const copy = prev.slice()
  copy[idx] = next
  return copy
}

export function RemoteHostsSection({
  herdrSnapshot,
  copiedId,
  highlighted = false,
  onCopy,
}: {
  herdrSnapshot: HerdrSnapshot | null
  copiedId: string | null
  highlighted?: boolean
  onCopy: (id: string, value: string, message?: string) => void
}) {
  const { t } = useI18n()
  const remoteHostsApi = vela?.remoteHosts
  const [hosts, setHosts] = useState<RemoteHostSummary[]>([])
  const [loaded, setLoaded] = useState(!remoteHostsApi)
  const [loadFailed, setLoadFailed] = useState(false)
  const [adding, setAdding] = useState(false)
  const [pairUri, setPairUri] = useState('')
  const [hostName, setHostName] = useState('')
  const [submittingAdd, setSubmittingAdd] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [importingMachine, setImportingMachine] = useState<string | null>(null)
  const [hcProbeFailures, setHcProbeFailures] = useState<
    Record<string, HcProbeFailure>
  >({})
  const [reconnectingId, setReconnectingId] = useState<RemoteHostId | null>(
    null,
  )
  const [reimportingId, setReimportingId] = useState<RemoteHostId | null>(null)
  const [reauthHostId, setReauthHostId] = useState<RemoteHostId | null>(null)
  const [reauthInput, setReauthInput] = useState('')
  const [reauthSubmitting, setReauthSubmitting] = useState(false)
  const [reauthError, setReauthError] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<RemoteHostId | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<{
    host: RemoteHostSummary
    trigger: HTMLButtonElement
  } | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  const pairUriId = useId()
  const hostNameId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const api = vela?.remoteHosts
    if (!api) {
      setLoaded(true)
      return
    }
    let active = true
    const applyHostsList = (next: RemoteHostSummary[]) => {
      setHosts(next)
      setLoadFailed(false)
      setLoaded(true)
      setReauthHostId((current) => {
        if (!current) return null
        const target = next.find((entry) => entry.id === current)
        if (target?.status.state !== 'auth_required') {
          setReauthInput('')
          setReauthError(null)
          return null
        }
        return current
      })
    }
    const off = api.onEvent((event) => {
      if (!active || event.type !== 'hosts_updated') return
      applyHostsList(event.hosts)
    })
    void api.list().then(
      (next) => {
        if (!active) return
        applyHostsList(next)
      },
      (cause) => {
        if (!active) return
        setActionError(sanitizeRemoteHostError(cause))
        setLoadFailed(true)
        setLoaded(true)
      },
    )
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void api.list().then(
        (next) => {
          if (active) applyHostsList(next)
        },
        () => {},
      )
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVisibilityChange)
      off()
    }
  }, [])

  const connectedHcSet = useMemo(() => {
    const names = new Set<string>()
    for (const machine of herdrSnapshot?.machines ?? []) {
      if (machine.state === 'connected') names.add(machine.name)
    }
    return names
  }, [herdrSnapshot])

  const importableHcMachines = useMemo(
    () => listImportableHcMachines(herdrSnapshot, hosts),
    [herdrSnapshot, hosts],
  )

  const showFeedback = (message: string) => {
    setActionError(null)
    setFeedback(message)
  }

  const resetAddForm = () => {
    setPairUri('')
    setHostName('')
    setAddError(null)
    setAdding(false)
  }

  const handleAddSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!remoteHostsApi || submittingAdd) return
    const trimmedUri = pairUri.trim()
    const trimmedName = hostName.trim()
    if (!trimmedUri) {
      setAddError(t('settings.remoteHosts.errorEnterUri'))
      return
    }
    setSubmittingAdd(true)
    setAddError(null)
    setActionError(null)
    try {
      const saved = await remoteHostsApi.addPairingUri(
        trimmedUri,
        trimmedName || undefined,
      )
      if (!mountedRef.current) return
      setHosts((prev) => upsertHostSummary(prev, saved))
      resetAddForm()
      showFeedback(
        t('settings.remoteHosts.addedFeedback', { name: saved.name }),
      )
    } catch (cause) {
      if (mountedRef.current) {
        setAddError(sanitizeRemoteHostError(cause, [trimmedUri]))
      }
    } finally {
      if (mountedRef.current) setSubmittingAdd(false)
    }
  }

  const handleImportHc = async (machine: HerdrMachine) => {
    if (!remoteHostsApi || importingMachine) return
    setImportingMachine(machine.name)
    setActionError(null)
    setFeedback(null)
    try {
      const probe = await remoteHostsApi.discoverFromHc(machine.name)
      if (!mountedRef.current) return
      if (!probe.ok) {
        setHcProbeFailures((prev) => ({ ...prev, [machine.name]: probe }))
        return
      }
      const saved = await remoteHostsApi.importFromHc(machine.name, {
        name: probe.serverName,
      })
      if (!mountedRef.current) return
      setHcProbeFailures((prev) => {
        if (!(machine.name in prev)) return prev
        const next = { ...prev }
        delete next[machine.name]
        return next
      })
      setHosts((prev) => upsertHostSummary(prev, saved))
      showFeedback(
        t('settings.remoteHosts.hcImportedFeedback', { name: saved.name }),
      )
    } catch (cause) {
      if (mountedRef.current) {
        setActionError(sanitizeRemoteHostError(cause))
      }
    } finally {
      if (mountedRef.current) setImportingMachine(null)
    }
  }

  const handleReconnect = async (host: RemoteHostSummary) => {
    if (!remoteHostsApi || reconnectingId) return
    setReconnectingId(host.id)
    setActionError(null)
    setFeedback(null)
    try {
      const updated = await remoteHostsApi.reconnect(host.id)
      if (!mountedRef.current) return
      setHosts((prev) => upsertHostSummary(prev, updated))
      showFeedback(
        t('settings.remoteHosts.reconnectedFeedback', { name: updated.name }),
      )
    } catch (cause) {
      if (mountedRef.current) {
        setActionError(sanitizeRemoteHostError(cause))
      }
    } finally {
      if (mountedRef.current) setReconnectingId(null)
    }
  }

  const handleReimportFromHc = async (host: RemoteHostSummary) => {
    if (!remoteHostsApi || !host.hcMachine || reimportingId) return
    setReimportingId(host.id)
    setActionError(null)
    setFeedback(null)
    try {
      const updated = await remoteHostsApi.importFromHc(host.hcMachine, {
        name: host.name,
      })
      if (!mountedRef.current) return
      setHosts((prev) => upsertHostSummary(prev, updated))
      if (reauthHostId === host.id) {
        setReauthHostId(null)
        setReauthInput('')
        setReauthError(null)
      }
      showFeedback(
        t('settings.remoteHosts.reauthenticatedFeedback', {
          name: updated.name,
        }),
      )
    } catch (cause) {
      if (mountedRef.current) {
        setActionError(sanitizeRemoteHostError(cause))
      }
    } finally {
      if (mountedRef.current) setReimportingId(null)
    }
  }

  const handleToggleReauth = (hostId: RemoteHostId) => {
    setReauthError(null)
    setReauthInput('')
    setReauthHostId((current) => (current === hostId ? null : hostId))
  }

  const handleSubmitReauth = async (
    host: RemoteHostSummary,
    event: FormEvent,
  ) => {
    event.preventDefault()
    if (!remoteHostsApi || reauthSubmitting) return
    const trimmed = reauthInput.trim()
    if (!trimmed) {
      setReauthError(t('settings.remoteHosts.errorEnterTokenOrUri'))
      return
    }
    setReauthSubmitting(true)
    setReauthError(null)
    setActionError(null)
    try {
      const input = trimmed.toLowerCase().startsWith('vela://')
        ? { uri: trimmed }
        : { token: trimmed }
      const updated = await remoteHostsApi.updateToken(host.id, input)
      if (!mountedRef.current) return
      setHosts((prev) => upsertHostSummary(prev, updated))
      setReauthHostId(null)
      setReauthInput('')
      showFeedback(
        t('settings.remoteHosts.reauthenticatedFeedback', {
          name: updated.name,
        }),
      )
    } catch (cause) {
      if (mountedRef.current) {
        setReauthError(sanitizeRemoteHostError(cause, [trimmed]))
      }
    } finally {
      if (mountedRef.current) setReauthSubmitting(false)
    }
  }

  const handleConfirmRemove = async () => {
    if (!remoteHostsApi || !confirmRemove) return
    const target = confirmRemove.host
    setConfirmRemove(null)
    setRemovingId(target.id)
    setActionError(null)
    setFeedback(null)
    try {
      await remoteHostsApi.remove(target.id)
      if (!mountedRef.current) return
      setHosts((prev) => prev.filter((entry) => entry.id !== target.id))
      if (reauthHostId === target.id) {
        setReauthHostId(null)
        setReauthInput('')
        setReauthError(null)
      }
      showFeedback(
        t('settings.remoteHosts.removedFeedback', { name: target.name }),
      )
    } catch (cause) {
      if (mountedRef.current) {
        setActionError(sanitizeRemoteHostError(cause))
      }
    } finally {
      if (mountedRef.current) setRemovingId(null)
    }
  }

  const canMutate = Boolean(remoteHostsApi) && loaded && !loadFailed

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          <TurningText text={t('settings.remoteHosts.group')} delayMs={80} />
        </p>
        <div className="flex items-center gap-2">
          {feedback ? (
            <output className={styles.microFeedback}>{feedback}</output>
          ) : null}
          {!adding ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!canMutate}
              onClick={() => {
                setAddError(null)
                setAdding(true)
              }}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('settings.remoteHosts.addButton')}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {actionError ? (
        <div className={ALERT_ERROR} role="alert">
          {actionError}
        </div>
      ) : null}

      <div
        id="row-remote-hosts"
        data-remote-hosts-section="true"
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        {hosts.map((host) => {
          const hostBusy =
            !canMutate ||
            reconnectingId === host.id ||
            reimportingId === host.id ||
            removingId === host.id ||
            (reauthHostId === host.id && reauthSubmitting)
          return (
            <RemoteHostRow
              key={host.id}
              host={host}
              hcConnected={
                host.hcMachine ? connectedHcSet.has(host.hcMachine) : false
              }
              busy={hostBusy}
              reconnecting={reconnectingId === host.id}
              reimporting={reimportingId === host.id}
              reauthOpen={
                reauthHostId === host.id &&
                host.status.state === 'auth_required'
              }
              reauthInput={reauthHostId === host.id ? reauthInput : ''}
              reauthSubmitting={reauthHostId === host.id && reauthSubmitting}
              reauthError={reauthHostId === host.id ? reauthError : null}
              onReconnect={() => void handleReconnect(host)}
              onReimportFromHc={() => void handleReimportFromHc(host)}
              onToggleReauth={() => handleToggleReauth(host.id)}
              onReauthInputChange={(value) => {
                setReauthInput(value)
                if (reauthError) setReauthError(null)
              }}
              onSubmitReauth={(event) => void handleSubmitReauth(host, event)}
              onRequestRemove={(trigger) => setConfirmRemove({ host, trigger })}
            />
          )
        })}

        {importableHcMachines.map((machine) => (
          <HcImportCandidateRow
            key={machine.name}
            machine={machine}
            importing={importingMachine === machine.name}
            disabled={!canMutate || importingMachine !== null}
            probeFailure={hcProbeFailures[machine.name]}
            copiedId={copiedId}
            onImport={() => void handleImportHc(machine)}
            onCopySetup={() =>
              onCopy(
                `remote-host-setup:${machine.name}`,
                HEADLESS_BRIDGE_COMMAND,
                t('settings.remoteHosts.copiedSetupFeedback'),
              )
            }
          />
        ))}

        {hosts.length === 0 && importableHcMachines.length === 0 && !adding ? (
          <div className={styles.cardRow} data-remote-hosts-empty="true">
            <div className={styles.cardMain}>
              <span className={styles.cardTitle}>
                {t('settings.remoteHosts.emptyTitle')}
              </span>
              <span className={styles.cardSub}>
                {t('settings.remoteHosts.emptySub')}
              </span>
            </div>
          </div>
        ) : null}

        {hosts.length === 0 && importableHcMachines.length > 0 && !adding ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {renderRichText(
                t('settings.remoteHosts.hcManualFallbackHint', {
                  addButton: richToken('add'),
                  uri: richToken('uri'),
                }),
                {
                  add: (
                    <code className={styles.monoPath}>
                      {t('settings.remoteHosts.addButton')}
                    </code>
                  ),
                  uri: (
                    <code className={styles.monoPath}>{PAIR_URI_SCHEME}</code>
                  ),
                },
              )}
            </span>
          </div>
        ) : null}

        <Collapsible open={adding}>
          <form
            className={cn(
              styles.cardForm,
              (hosts.length > 0 || importableHcMachines.length > 0) &&
                'border-t-[0.5px] border-t-hairline',
              'bg-surface-subtle flex flex-col gap-3',
            )}
            data-remote-host-add-form="true"
            onSubmit={(event) => void handleAddSubmit(event)}
          >
            <Field
              label={t('settings.remoteHosts.pairUriLabel')}
              htmlFor={pairUriId}
            >
              <Input
                id={pairUriId}
                type="password"
                value={pairUri}
                disabled={submittingAdd}
                placeholder={t('settings.remoteHosts.pairUriPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setPairUri(event.target.value)
                  if (addError) setAddError(null)
                }}
              />
              <p className="m-0 text-muted text-[length:var(--vela-text-xs)] leading-[1.45]">
                {renderRichText(
                  t('settings.remoteHosts.pairUriNote', {
                    uri: richToken('uri'),
                    cmd: richToken('cmd'),
                  }),
                  {
                    uri: (
                      <code className={styles.monoPath}>{PAIR_URI_SCHEME}</code>
                    ),
                    cmd: (
                      <code className={styles.monoPath}>
                        {PAIR_CLI_COMMAND}
                      </code>
                    ),
                  },
                )}
              </p>
            </Field>

            <Field
              label={t('settings.remoteHosts.nameLabel')}
              htmlFor={hostNameId}
              note={t('settings.remoteHosts.nameNote')}
            >
              <Input
                id={hostNameId}
                value={hostName}
                disabled={submittingAdd}
                maxLength={128}
                placeholder={t('settings.remoteHosts.namePlaceholder')}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setHostName(event.target.value)}
              />
            </Field>

            <RemoteHostFormActions
              error={addError}
              submitting={submittingAdd}
              submitLabel={t('settings.remoteHosts.connectButton')}
              onCancel={resetAddForm}
            />
          </form>
        </Collapsible>
      </div>

      {confirmRemove ? (
        <ConfirmDialog
          title={t('settings.remoteHosts.removeConfirmTitle')}
          description={t('settings.remoteHosts.removeConfirmDesc', {
            name: confirmRemove.host.name,
            endpoint: formatRemoteHostEndpoint(confirmRemove.host.baseUrl),
          })}
          trigger={confirmRemove.trigger}
          onCancel={() => setConfirmRemove(null)}
          onConfirm={() => void handleConfirmRemove()}
        />
      ) : null}
    </>
  )
}
