import { AlertCircle, ArrowDownCircle } from 'lucide-react'
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from 'react'
import type { DesktopUpdate, UpdateAction } from '../../shared/update.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { Switch } from '../ui/switch.tsx'
import { updateBlocked } from '../update-drafts.ts'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

const Updates = createContext<DesktopUpdate | undefined>(undefined)

export function UpdateProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const [state, setState] = useState<DesktopUpdate>()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const off = vela.onUpdate((next, reveal) => {
      setState(next)
      if (reveal) setOpen(true)
    })
    void vela.update('status').then(setState)
    return off
  }, [])
  return (
    <Updates.Provider value={state}>
      {children}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          title={t('settings.updates.dialogTitle')}
          description={
            state &&
            t('settings.updates.dialogDesc', {
              version: state.version,
              core: state.core,
            })
          }
          data-update-dialog=""
        >
          <UpdateControls dialog />
        </DialogContent>
      </Dialog>
    </Updates.Provider>
  )
}

export function UpdateNotice({ className }: { className: string }) {
  const { t } = useI18n()
  const state = useContext(Updates)
  if (
    !state ||
    !['available', 'waiting', 'preparing', 'switching'].includes(state.phase)
  )
    return null
  return (
    <button
      type="button"
      className={className}
      onClick={() => void vela.update('show')}
    >
      <ArrowDownCircle size={15} aria-hidden />
      {state.phase === 'available'
        ? t('settings.updates.noticeAvailable', { target: state.target ?? '' })
        : t('settings.updates.noticeProgress')}
    </button>
  )
}

export function UpdateControls({
  dialog = false,
  highlighted = false,
}: {
  dialog?: boolean
  highlighted?: boolean
}) {
  const { t } = useI18n()
  const state = useContext(Updates)
  const [blocked, setBlocked] = useState<string>()
  if (!state) return null
  const act = (action: UpdateAction) => void vela.update(action)
  const busy = state.phase === 'waiting' || state.phase === 'preparing'
  const available = state.phase === 'available' && state.digest
  const isCurrent = state.phase === 'current'
  const buttonSize = dialog ? 'md' : 'sm'
  const showReleaseNotes = Boolean(state.digest && dialog)
  const showCancel = busy
  const showInstall = Boolean(available && dialog)
  const showCheck =
    !busy && (!available || !dialog) && state.phase !== 'switching'
  const hasActions =
    !state.disabled &&
    (showReleaseNotes || showCancel || showInstall || showCheck)

  const titleContent = (
    <>
      <span>
        {state.targetCore
          ? t('settings.updates.targetVersion', {
              target: state.target ?? '',
              core: state.targetCore,
            })
          : t('settings.about.updateCurrentTitle', {
              version: state.version,
            })}
      </span>
      {isCurrent ? (
        <span className={cn(styles.statusInline, 'text-live-dot font-medium')}>
          <span
            className={cn(styles.statusDot, 'bg-live-dot')}
            aria-hidden="true"
          />
          <span>{t('settings.about.updateLatestBadge')}</span>
        </span>
      ) : null}
    </>
  )

  const actionButtons = (
    <>
      {showReleaseNotes ? (
        <Button size={buttonSize} variant="ghost" onClick={() => act('notes')}>
          {t('settings.updates.releaseNotes')}
        </Button>
      ) : null}
      {showCancel ? (
        <Button
          size={buttonSize}
          variant="secondary"
          onClick={() => {
            setBlocked(undefined)
            act('cancel')
          }}
        >
          {t('settings.updates.cancelUpdate')}
        </Button>
      ) : null}
      {showInstall && available ? (
        <Button
          size={buttonSize}
          onClick={() => {
            const editing = updateBlocked()
            setBlocked(editing)
            if (!editing) act({ install: available })
          }}
        >
          {t('settings.updates.installWhenIdle')}
        </Button>
      ) : null}
      {showCheck ? (
        <Button
          size={buttonSize}
          variant="secondary"
          loading={state.phase === 'checking'}
          onClick={() => {
            setBlocked(undefined)
            act('check')
          }}
        >
          {state.phase === 'failed'
            ? t('common.action.retry')
            : t('settings.updates.checkForUpdates')}
        </Button>
      ) : null}
    </>
  )

  if (dialog) {
    return (
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-col rounded-paper border-[0.5px] border-hairline bg-canvas p-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2 text-ink text-[13.5px] font-semibold leading-[1.35] tracking-[-0.01em] tabular-nums">
              {titleContent}
            </div>
            <p
              role="status"
              className={cn(
                'm-0 w-full text-[12.5px] leading-[1.5] text-pretty wrap-anywhere',
                state.phase === 'failed' ? 'text-accent-ink' : 'text-muted',
              )}
            >
              {state.message}
            </p>
          </div>

          {hasActions ? (
            <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2">
              {actionButtons}
            </div>
          ) : null}

          <Collapsible open={Boolean(blocked && available)} animateOnMount>
            {blocked ? (
              <div className="pt-3">
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-[var(--vela-radius-md)] border-[0.5px] border-accent/25 bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] leading-[1.45] text-accent-ink"
                >
                  <AlertCircle
                    size={14}
                    className="mt-[1.5px] flex-none"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">{blocked}</span>
                </div>
              </div>
            ) : null}
          </Collapsible>
        </div>

        {!state.disabled ? (
          <div className="flex flex-col gap-0.5">
            <Switch
              className={cn(
                styles.rowSwitch,
                '[&_label]:text-[13.5px] [&_label]:font-medium [&_label]:leading-[1.35]',
              )}
              label={t('settings.updates.autoCheck')}
              checked={state.automatic}
              onCheckedChange={(automatic) => act({ automatic })}
            />
            <span className={cn(styles.cardSub, 'pr-11')}>
              {t('settings.updates.autoCheckSub')}
            </span>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <>
      <p className={styles.groupLabel}>{t('settings.updates.group')}</p>
      <div className={styles.card}>
        <div
          id="row-updates"
          data-search-hit={highlighted ? 'true' : undefined}
          className={cn(styles.cardRow, 'flex-wrap gap-y-2.5')}
        >
          <div className={cn(styles.cardMain, 'min-w-[min(100%,240px)]')}>
            <div className={styles.cardTitle}>{titleContent}</div>
            <span
              role="status"
              className={
                state.phase === 'failed' ? styles.error : styles.cardSub
              }
            >
              {state.message}
              {state.core
                ? ` · ${t('settings.about.updateBundledCore', { core: state.core })}`
                : ''}
            </span>
          </div>

          {hasActions ? (
            <div className={styles.rowActions}>{actionButtons}</div>
          ) : null}
        </div>

        {!state.disabled ? (
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <Switch
                className={styles.rowSwitch}
                label={t('settings.updates.autoCheck')}
                checked={state.automatic}
                onCheckedChange={(automatic) => act({ automatic })}
              />
              <span className={styles.cardSub}>
                {t('settings.updates.autoCheckSub')}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </>
  )
}
