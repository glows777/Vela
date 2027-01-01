/**
 * Remote machine management card for `Settings › Herdr`:
 * list local + remote hosts, inspect `needs_login` & Linux systemd linger status,
 * reconnect, add SSH or `--via` machines, rename, and remove via native `herdr-core` RPCs.
 */

import { Pencil, Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useId, useMemo, useState } from 'react'
import type { HerdrMachine, HerdrSnapshot } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { Field, Input } from '../components/field.tsx'
import { RenameFieldDialog } from '../conversation-chrome/rename-field-dialog.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'

type TransportKind = 'ssh' | 'via'

const SAFE_MACHINE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SAFE_POSIX_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/

/** Builds copyable CLI hints with strict allowlist sanitization against remote command injection. */
export function buildSafeMachineCommands(
  machine: Pick<HerdrMachine, 'name' | 'logout_linger_user'>,
): { loginCmd: string; lingerCmd: string } {
  const safeName = SAFE_MACHINE_TOKEN_RE.test(machine.name)
    ? machine.name
    : '<machine>'
  const rawUser = machine.logout_linger_user?.trim() ?? ''
  const safeUser = SAFE_POSIX_USER_RE.test(rawUser) ? rawUser : '<user>'
  return {
    loginCmd: `hc machine login ${safeName}`,
    lingerCmd: `sudo loginctl enable-linger -- ${safeUser}`,
  }
}

function RenameMachineDialog({
  machine,
  onOpenChange,
}: {
  machine: HerdrMachine | null
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  return (
    <RenameFieldDialog
      open={machine !== null}
      targetKey={machine?.name ?? null}
      initialValue={machine?.name ?? ''}
      title={t('settings.herdr.machines.renameTitle')}
      description={
        machine
          ? t('settings.herdr.machines.renameDesc', { name: machine.name })
          : undefined
      }
      fieldLabel={t('settings.herdr.machines.renameFieldLabel')}
      fieldNote={t('settings.herdr.machines.renameFieldNote')}
      placeholder={t('settings.herdr.machines.renamePlaceholder')}
      maxLength={64}
      autoComplete="off"
      spellCheck={false}
      useLoadingButton
      onOpenChange={onOpenChange}
      onSave={async (raw) => {
        if (!machine) return false
        const trimmed = raw.trim()
        if (!trimmed)
          throw new Error(t('settings.herdr.machines.errorEnterName'))
        if (trimmed === machine.name) return undefined
        await vela.herdr.machineRename({
          machine: machine.name,
          newName: trimmed,
        })
        return undefined
      }}
    />
  )
}

function formatMachineStateBadge(
  state: string | undefined,
  t: TranslateFn,
): string {
  switch (state) {
    case 'connected':
      return t('settings.herdr.machines.connected')
    case 'disabled':
      return t('settings.herdr.statusDisabled')
    case 'unavailable':
      return t('settings.herdr.statusUnavailable')
    case 'disconnected':
    case 'offline':
    case undefined:
      return t('settings.herdr.machines.offline')
    case 'connecting':
      return t('herdr.terminal.connecting')
    default:
      return state
  }
}

export function HerdrMachinesSection({
  snapshot,
  connected,
  localLive,
  liveCounts,
  copiedId,
  onCopy,
  onError,
  highlighted = false,
}: {
  snapshot: HerdrSnapshot | null
  connected: boolean
  localLive: number
  liveCounts: ReadonlyMap<string, number>
  copiedId: string | null
  onCopy: (id: string, text: string) => void
  onError: (message: string | null) => void
  highlighted?: boolean
}) {
  const { t } = useI18n()
  const [connectingMachine, setConnectingMachine] = useState<string | null>(
    null,
  )
  const [adding, setAdding] = useState(false)
  const [transport, setTransport] = useState<TransportKind>('ssh')
  const [target, setTarget] = useState('')
  const [name, setName] = useState('')
  const [session, setSession] = useState('')
  const [temporary, setTemporary] = useState(false)
  const [submittingAdd, setSubmittingAdd] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<HerdrMachine | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<{
    machine: HerdrMachine
    trigger: HTMLButtonElement
  } | null>(null)
  const [removingMachine, setRemovingMachine] = useState<string | null>(null)

  const targetId = useId()
  const nameId = useId()
  const sessionId = useId()

  const transportOptions = useMemo<
    ReadonlyArray<{ value: TransportKind; label: string }>
  >(
    () => [
      { value: 'ssh', label: t('settings.herdr.machines.methodSsh') },
      { value: 'via', label: t('settings.herdr.machines.methodVia') },
    ],
    [t],
  )

  const resetAddForm = () => {
    setTarget('')
    setName('')
    setSession('')
    setTemporary(false)
    setAddError(null)
    setAdding(false)
  }

  const handleMachineConnect = async (machineName: string) => {
    onError(null)
    setConnectingMachine(machineName)
    try {
      await vela.herdr.machineConnect(machineName)
    } catch (cause) {
      onError(errorMessage(cause))
    } finally {
      setConnectingMachine(null)
    }
  }

  const handleAddSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (submittingAdd || !connected) return
    const trimmedTarget = target.trim()
    const trimmedName = name.trim()
    const trimmedSession = session.trim()
    if (!trimmedTarget) {
      setAddError(
        transport === 'ssh'
          ? t('settings.herdr.machines.errorEnterSsh')
          : t('settings.herdr.machines.errorEnterVia'),
      )
      return
    }
    if (transport === 'via' && !trimmedName) {
      setAddError(t('settings.herdr.machines.errorViaNameRequired'))
      return
    }
    setSubmittingAdd(true)
    setAddError(null)
    onError(null)
    try {
      await vela.herdr.machineAdd({
        ...(transport === 'ssh'
          ? { target: trimmedTarget }
          : { via: trimmedTarget }),
        ...(trimmedName ? { name: trimmedName } : {}),
        ...(trimmedSession ? { session: trimmedSession } : {}),
        ...(temporary ? { temporary: true } : {}),
      })
      resetAddForm()
    } catch (cause) {
      setAddError(errorMessage(cause))
    } finally {
      setSubmittingAdd(false)
    }
  }

  const handleConfirmRemove = async () => {
    if (!confirmRemove) return
    const machineName = confirmRemove.machine.name
    setConfirmRemove(null)
    setRemovingMachine(machineName)
    onError(null)
    try {
      await vela.herdr.machineRm(machineName)
    } catch (cause) {
      onError(errorMessage(cause))
    } finally {
      setRemovingMachine(null)
    }
  }

  return (
    <>
      <div className="flex items-center justify-between gap-2 mt-[14px] mb-[-2px]">
        <p className={cn(styles.groupLabel, 'mt-0 mb-0')}>
          {t('settings.devices.machinesGroup')}
        </p>
        {connected && !adding ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setAddError(null)
              setAdding(true)
            }}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{t('settings.herdr.machines.addButton')}</span>
          </Button>
        ) : null}
      </div>

      <div
        id="row-machines"
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>{t('settings.herdr.machines.thisComputer')}</span>
              <span
                className={cn(styles.badge, connected && styles.badgeDefault)}
              >
                {connected
                  ? t('settings.herdr.machines.connected')
                  : formatMachineStateBadge(snapshot?.connection, t)}
              </span>
            </div>
            <span className={styles.cardSub}>
              {t('settings.herdr.machines.liveTerminals', { count: localLive })}
            </span>
          </div>
        </div>

        {(snapshot?.machines ?? []).map((machine) => {
          const count = liveCounts.get(machine.name) ?? 0
          const isOnline = machine.state === 'connected'
          const needsLogin = machine.state === 'needs_login'
          const stopsAtLogout = machine.keeps_running_after_logout === false
          const busy =
            connectingMachine === machine.name ||
            removingMachine === machine.name
          const { loginCmd, lingerCmd } = buildSafeMachineCommands(machine)
          return (
            <div
              key={machine.name}
              className={styles.cardRow}
              data-herdr-machine-row={machine.name}
            >
              <div className={styles.cardMain}>
                <div className={styles.cardTitle}>
                  <span>{machine.name}</span>
                  <span
                    className={cn(
                      styles.badge,
                      isOnline && styles.badgeDefault,
                      needsLogin && 'bg-accent/15 text-accent-ink font-medium',
                    )}
                  >
                    {formatMachineStateBadge(machine.state, t)}
                  </span>
                  {machine.via ? (
                    <span className={styles.badge}>via</span>
                  ) : null}
                  {machine.temporary ? (
                    <span className={styles.badge}>
                      {t('settings.herdr.machines.badgeTemp')}
                    </span>
                  ) : null}
                </div>
                <span className={styles.cardSub}>
                  {machine.host || machine.target} ·{' '}
                  {t('settings.herdr.machines.liveTerminals', { count })}
                  {machine.version ? ` · hc ${machine.version}` : ''}
                  {machine.why ? ` · ${machine.why}` : ''}
                </span>
                {needsLogin ? (
                  <div className="flex flex-wrap items-center gap-2 mt-1 text-[11.5px] text-accent-ink">
                    <span>
                      {renderRichText(
                        t('settings.herdr.machines.loginHint', {
                          command: richToken('cmd'),
                        }),
                        {
                          cmd: (
                            <code className={styles.monoPath}>{loginCmd}</code>
                          ),
                        },
                      )}
                    </span>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--vela-radius-sm)] border border-hairline bg-canvas text-muted text-[11px] hover:text-ink"
                      onClick={() => onCopy(`login:${machine.name}`, loginCmd)}
                    >
                      <CopyIcon
                        copied={copiedId === `login:${machine.name}`}
                        size={11}
                      />
                      <span>
                        {copiedId === `login:${machine.name}`
                          ? t('common.action.copied')
                          : t('common.action.copy')}
                      </span>
                    </button>
                  </div>
                ) : null}
                {stopsAtLogout ? (
                  <div className="flex flex-wrap items-center gap-2 mt-1 text-[11.5px] text-muted">
                    <span>
                      {renderRichText(
                        t('settings.herdr.machines.lingerHint', {
                          command: richToken('cmd'),
                        }),
                        {
                          cmd: (
                            <code className={styles.monoPath}>{lingerCmd}</code>
                          ),
                        },
                      )}
                    </span>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--vela-radius-sm)] border border-hairline bg-canvas text-muted text-[11px] hover:text-ink"
                      onClick={() =>
                        onCopy(`linger:${machine.name}`, lingerCmd)
                      }
                    >
                      <CopyIcon
                        copied={copiedId === `linger:${machine.name}`}
                        size={11}
                      />
                      <span>
                        {copiedId === `linger:${machine.name}`
                          ? t('common.action.copied')
                          : t('common.action.copy')}
                      </span>
                    </button>
                  </div>
                ) : null}
              </div>
              <div className={styles.rowActions}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={connectingMachine === machine.name}
                  disabled={busy || !connected}
                  onClick={() => void handleMachineConnect(machine.name)}
                >
                  {t('settings.herdr.machines.reconnect')}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label={t('settings.herdr.machines.renameAria', {
                    name: machine.name,
                  })}
                  title={t('settings.herdr.machines.renameAria', {
                    name: machine.name,
                  })}
                  disabled={busy || !connected}
                  onClick={() => setRenameTarget(machine)}
                >
                  <Pencil size={12} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label={t('settings.herdr.machines.removeAria', {
                    name: machine.name,
                  })}
                  title={t('settings.herdr.machines.removeAria', {
                    name: machine.name,
                  })}
                  disabled={busy || !connected}
                  onClick={(event) =>
                    setConfirmRemove({
                      machine,
                      trigger: event.currentTarget,
                    })
                  }
                >
                  <Trash2 size={12} aria-hidden="true" />
                </Button>
              </div>
            </div>
          )
        })}

        <Collapsible open={adding}>
          <form
            className={cn(
              styles.cardForm,
              'border-t-[0.5px] border-t-hairline bg-surface-subtle flex flex-col gap-3',
            )}
            data-herdr-machine-add-form="true"
            onSubmit={(event) => void handleAddSubmit(event)}
          >
            <MacSegmented
              label={t('settings.herdr.machines.methodLabel')}
              value={transport}
              options={transportOptions}
              disabled={submittingAdd}
              onChange={(next) => {
                setTransport(next)
                setAddError(null)
              }}
            />
            <Field
              label={
                transport === 'ssh'
                  ? t('settings.herdr.machines.sshTargetLabel')
                  : t('settings.herdr.machines.viaLabel')
              }
              htmlFor={targetId}
              note={
                transport === 'ssh'
                  ? t('settings.herdr.machines.sshNote')
                  : t('settings.herdr.machines.viaNote')
              }
            >
              <Input
                id={targetId}
                value={target}
                disabled={submittingAdd}
                placeholder={
                  transport === 'ssh'
                    ? t('settings.herdr.machines.sshPlaceholder')
                    : 'fly ssh console -a app --pty=false -C'
                }
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setTarget(event.target.value)
                  if (addError) setAddError(null)
                }}
              />
            </Field>
            <div className="grid grid-cols-2 gap-3 [@media(width<=640px)]:grid-cols-1">
              <Field
                label={
                  transport === 'via'
                    ? t('settings.herdr.machines.nameRequiredLabel')
                    : t('settings.herdr.machines.nameLabel')
                }
                htmlFor={nameId}
                note={t('settings.herdr.machines.nameNote')}
              >
                <Input
                  id={nameId}
                  value={name}
                  disabled={submittingAdd}
                  maxLength={64}
                  placeholder={
                    transport === 'via'
                      ? t('settings.herdr.machines.namePlaceholderVia')
                      : t('settings.herdr.machines.namePlaceholderAuto')
                  }
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setName(event.target.value)
                    if (addError) setAddError(null)
                  }}
                />
              </Field>
              <Field
                label={t('settings.herdr.machines.sessionLabel')}
                htmlFor={sessionId}
                note={t('settings.herdr.machines.sessionNote')}
              >
                <Input
                  id={sessionId}
                  value={session}
                  disabled={submittingAdd}
                  maxLength={128}
                  placeholder="default"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setSession(event.target.value)}
                />
              </Field>
            </div>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.machines.tempSwitch')}
              checked={temporary}
              disabled={submittingAdd}
              onCheckedChange={setTemporary}
            />
            {addError ? (
              <p className={styles.error} role="alert">
                {addError}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={submittingAdd}
                onClick={resetAddForm}
              >
                {t('common.action.cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={submittingAdd}
                disabled={submittingAdd}
              >
                {t('settings.herdr.machines.addButton')}
              </Button>
            </div>
          </form>
        </Collapsible>

        {!adding ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {renderRichText(
                t('settings.herdr.machines.connectHint', {
                  addButton: richToken('add'),
                  cliCommand: richToken('cli'),
                }),
                {
                  add: (
                    <code className={styles.monoPath}>
                      {t('settings.herdr.machines.addButton')}
                    </code>
                  ),
                  cli: (
                    <code className={styles.monoPath}>
                      hc machine add &lt;user@host&gt;
                    </code>
                  ),
                },
              )}
            </span>
          </div>
        ) : null}
      </div>

      <RenameMachineDialog
        machine={renameTarget}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
      />

      {confirmRemove ? (
        <ConfirmDialog
          title={t('settings.herdr.machines.removeConfirmTitle')}
          description={t('settings.herdr.machines.removeConfirmDesc', {
            name: confirmRemove.machine.name,
            target: confirmRemove.machine.host || confirmRemove.machine.target,
          })}
          trigger={confirmRemove.trigger}
          onCancel={() => setConfirmRemove(null)}
          onConfirm={() => void handleConfirmRemove()}
        />
      ) : null}
    </>
  )
}
