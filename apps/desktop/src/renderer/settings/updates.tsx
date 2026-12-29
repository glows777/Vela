import { ArrowDownCircle } from 'lucide-react'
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

  return (
    <>
      {!dialog ? (
        <p className={styles.groupLabel}>{t('settings.updates.group')}</p>
      ) : null}
      <div className={styles.card}>
        <div
          id={dialog ? undefined : 'row-updates'}
          data-search-hit={!dialog && highlighted ? 'true' : undefined}
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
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
                <span
                  className={cn(
                    styles.statusInline,
                    'text-live-dot font-medium',
                  )}
                >
                  <span
                    className={cn(styles.statusDot, 'bg-live-dot')}
                    aria-hidden="true"
                  />
                  <span>{t('settings.about.updateLatestBadge')}</span>
                </span>
              ) : null}
            </div>
            <span
              role="status"
              className={
                state.phase === 'failed' ? styles.error : styles.cardSub
              }
            >
              {state.message}
              {!dialog && state.core
                ? ` · ${t('settings.about.updateBundledCore', { core: state.core })}`
                : ''}
            </span>
          </div>

          {!state.disabled ? (
            <div className={styles.rowActions}>
              {state.digest && dialog ? (
                <Button size="sm" variant="ghost" onClick={() => act('notes')}>
                  {t('settings.updates.releaseNotes')}
                </Button>
              ) : null}
              {busy ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => act('cancel')}
                >
                  {t('settings.updates.cancelUpdate')}
                </Button>
              ) : null}
              {available && dialog ? (
                <Button
                  size="sm"
                  onClick={() => {
                    const editing = updateBlocked()
                    setBlocked(editing)
                    if (!editing) act({ install: available })
                  }}
                >
                  {t('settings.updates.installWhenIdle')}
                </Button>
              ) : null}
              {!busy &&
              (!available || !dialog) &&
              state.phase !== 'switching' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={state.phase === 'checking'}
                  onClick={() => act('check')}
                >
                  {state.phase === 'failed'
                    ? t('common.action.retry')
                    : t('settings.updates.checkForUpdates')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        {!state.disabled ? (
          <>
            <Collapsible open={Boolean(blocked && available)} animateOnMount>
              {blocked ? (
                <p role="alert" className={styles.cardRow}>
                  {blocked}
                </p>
              ) : null}
            </Collapsible>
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
          </>
        ) : null}
      </div>
    </>
  )
}
