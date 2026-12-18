/**
 * Remote machine management card for `Settings › Herdr`:
 * list local + remote hosts, inspect `needs_login` & Linux systemd linger status,
 * reconnect, add SSH or `--via` machines, rename, and remove via native `herdr-core` RPCs.
 */

import { Pencil, Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import type { HerdrMachine, HerdrSnapshot } from '../../shared/herdr.ts'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/new-project-styles.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

type TransportKind = 'ssh' | 'via'

const TRANSPORT_OPTIONS: ReadonlyArray<{
  value: TransportKind
  label: string
}> = [
  { value: 'ssh', label: 'SSH host' },
  { value: 'via', label: 'Custom command (--via)' },
]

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
  const inputId = useId()
  const targetName = machine?.name ?? ''
  const [value, setValue] = useState(targetName)
  const [tracked, setTracked] = useState(targetName)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  if (tracked !== targetName) {
    setTracked(targetName)
    setValue(targetName)
    setError('')
    setPending(false)
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!machine || pending) return
    const trimmed = value.trim()
    if (!trimmed) {
      setError('Enter a machine name.')
      return
    }
    if (trimmed === machine.name) {
      onOpenChange(false)
      return
    }
    setPending(true)
    setError('')
    try {
      await vela.herdr.machineRename({
        machine: machine.name,
        newName: trimmed,
      })
      onOpenChange(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={machine !== null} onOpenChange={onOpenChange}>
      <DialogContent
        title="Rename machine"
        description={
          machine
            ? `Rename “${machine.name}” locally in herdr-core. Terminal addresses update to <new-name>/<id>.`
            : undefined
        }
        className="w-[min(420px,calc(100vw-32px))]"
      >
        <form
          className={formStyles.form}
          onSubmit={(event) => void handleSubmit(event)}
        >
          <Field
            label="Machine name"
            htmlFor={inputId}
            note="Letters, digits, '.', '-', or '_'."
            error={error || undefined}
          >
            <Input
              id={inputId}
              value={value}
              disabled={pending}
              maxLength={64}
              placeholder="e.g. buildbox"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setValue(event.target.value)
                if (error) setError('')
              }}
            />
          </Field>
          <div className={formStyles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="primary" loading={pending}>
              Save
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function HerdrMachinesSection({
  snapshot,
  connected,
  localLive,
  liveCounts,
  copiedId,
  onCopy,
  onError,
}: {
  snapshot: HerdrSnapshot | null
  connected: boolean
  localLive: number
  liveCounts: ReadonlyMap<string, number>
  copiedId: string | null
  onCopy: (id: string, text: string) => void
  onError: (message: string | null) => void
}) {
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
          ? 'Enter an SSH host (e.g. user@host or ~/.ssh/config alias).'
          : 'Enter a transport command (e.g. fly ssh console -a app --pty=false -C).',
      )
      return
    }
    if (transport === 'via' && !trimmedName) {
      setAddError('A machine name is required for --via commands.')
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
        <p className={cn(styles.groupLabel, 'mt-0 mb-0')}>Machines</p>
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
            <span>Add machine</span>
          </Button>
        ) : null}
      </div>

      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>This computer</span>
              <span
                className={cn(styles.badge, connected && styles.badgeDefault)}
              >
                {connected ? 'connected' : (snapshot?.connection ?? 'offline')}
              </span>
            </div>
            <span className={styles.cardSub}>
              {localLive} live {localLive === 1 ? 'terminal' : 'terminals'}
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
                    {machine.state}
                  </span>
                  {machine.via ? (
                    <span className={styles.badge}>via</span>
                  ) : null}
                  {machine.temporary ? (
                    <span className={styles.badge}>temp</span>
                  ) : null}
                </div>
                <span className={styles.cardSub}>
                  {machine.host || machine.target} · {count} live{' '}
                  {count === 1 ? 'terminal' : 'terminals'}
                  {machine.version ? ` · hc ${machine.version}` : ''}
                  {machine.why ? ` · ${machine.why}` : ''}
                </span>
                {needsLogin ? (
                  <div className="flex flex-wrap items-center gap-2 mt-1 text-[11.5px] text-accent-ink">
                    <span>
                      Run <code className={styles.monoPath}>{loginCmd}</code> in
                      a terminal, then click Reconnect.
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
                          ? 'Copied'
                          : 'Copy'}
                      </span>
                    </button>
                  </div>
                ) : null}
                {stopsAtLogout ? (
                  <div className="flex flex-wrap items-center gap-2 mt-1 text-[11.5px] text-muted">
                    <span>
                      Terminals stop at logout. Enable systemd linger:{' '}
                      <code className={styles.monoPath}>{lingerCmd}</code>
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
                          ? 'Copied'
                          : 'Copy'}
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
                  Reconnect
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label={`Rename ${machine.name}`}
                  title={`Rename ${machine.name}`}
                  disabled={busy || !connected}
                  onClick={() => setRenameTarget(machine)}
                >
                  <Pencil size={12} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label={`Remove ${machine.name}`}
                  title={`Remove ${machine.name}`}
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

        {adding ? (
          <form
            className={cn(
              styles.cardForm,
              'border-t-[0.5px] border-t-hairline flex flex-col gap-3',
            )}
            data-herdr-machine-add-form="true"
            onSubmit={(event) => void handleAddSubmit(event)}
          >
            <MacSegmented
              label="Connection method"
              value={transport}
              options={TRANSPORT_OPTIONS}
              disabled={submittingAdd}
              onChange={(next) => {
                setTransport(next)
                setAddError(null)
              }}
            />
            <Field
              label={transport === 'ssh' ? 'SSH target' : 'Transport command'}
              htmlFor={targetId}
              note={
                transport === 'ssh'
                  ? 'Host alias from ~/.ssh/config or user@host[:port].'
                  : 'Command given a remote shell line as its final argument (e.g. wsl.exe or fly ssh console).'
              }
            >
              <Input
                id={targetId}
                value={target}
                disabled={submittingAdd}
                placeholder={
                  transport === 'ssh'
                    ? 'user@10.0.0.7 or vps'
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
                label={transport === 'via' ? 'Name (required)' : 'Name'}
                htmlFor={nameId}
                note="Optional short alias shown in the sidebar."
              >
                <Input
                  id={nameId}
                  value={name}
                  disabled={submittingAdd}
                  maxLength={64}
                  placeholder={transport === 'via' ? 'e.g. fly-prod' : 'auto'}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setName(event.target.value)
                    if (addError) setAddError(null)
                  }}
                />
              </Field>
              <Field
                label="Remote session"
                htmlFor={sessionId}
                note="Optional herdr-core session name."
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
              label="Mark as temporary sandbox"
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
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={submittingAdd}
                disabled={submittingAdd}
              >
                Add machine
              </Button>
            </div>
          </form>
        ) : (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              Connect remote Linux/macOS/WSL hosts over SSH or Tailscale using{' '}
              <code className={styles.monoPath}>Add machine</code> above or{' '}
              <code className={styles.monoPath}>
                hc machine add &lt;user@host&gt;
              </code>
              .
            </span>
          </div>
        )}
      </div>

      <RenameMachineDialog
        machine={renameTarget}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
      />

      {confirmRemove ? (
        <ConfirmDialog
          title="Remove machine"
          description={`Forget “${confirmRemove.machine.name}” (${confirmRemove.machine.host || confirmRemove.machine.target})? Terminals running on that machine stay alive and can be reconnected later.`}
          trigger={confirmRemove.trigger}
          onCancel={() => setConfirmRemove(null)}
          onConfirm={() => void handleConfirmRemove()}
        />
      ) : null}
    </>
  )
}
