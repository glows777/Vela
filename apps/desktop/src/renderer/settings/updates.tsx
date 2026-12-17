import { ArrowDownCircle } from 'lucide-react'
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from 'react'
import type { DesktopUpdate, UpdateAction } from '../../shared/update.ts'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { Switch } from '../ui/switch.tsx'
import { updateBlocked } from '../update-drafts.ts'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

const Updates = createContext<DesktopUpdate | undefined>(undefined)

export function UpdateProvider({ children }: { children: ReactNode }) {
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
          title="Desktop updates"
          description={
            state &&
            `Desktop ${state.version} · Bundled Core ${state.core} · Service ${state.service ?? 'Checking…'}`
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
        ? `Update to ${state.target}`
        : 'Update progress'}
    </button>
  )
}

export function useServiceBuild() {
  return useContext(Updates)?.service
}

export function UpdateControls({ dialog = false }: { dialog?: boolean }) {
  const state = useContext(Updates)
  const [blocked, setBlocked] = useState<string>()
  if (!state) return null
  const act = (action: UpdateAction) => void vela.update(action)
  const busy = state.phase === 'waiting' || state.phase === 'preparing'
  const available = state.phase === 'available' && state.digest
  return (
    <>
      {!dialog && <p className={styles.groupLabel}>Updates</p>}
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <span className={styles.cardTitle}>
              {state.targetCore
                ? `Desktop ${state.target} · Core ${state.targetCore}`
                : 'Desktop updates'}
            </span>
            <span
              role="status"
              className={
                state.phase === 'failed' ? styles.error : styles.cardSub
              }
            >
              {state.message}
            </span>
            {!dialog && (
              <span className={styles.cardSub}>
                Running service · {state.service ?? 'Checking…'}
              </span>
            )}
          </div>
        </div>
        {!state.disabled && (
          <>
            <div className={styles.cardRow}>
              <div className={styles.rowActions}>
                {state.digest && dialog && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => act('notes')}
                  >
                    Release notes
                  </Button>
                )}
                {busy && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => act('cancel')}
                  >
                    Cancel update
                  </Button>
                )}
                {available && dialog && (
                  <Button
                    size="sm"
                    onClick={() => {
                      const editing = updateBlocked()
                      setBlocked(editing)
                      if (!editing) act({ install: available })
                    }}
                  >
                    Update and restart when idle
                  </Button>
                )}
                {!busy &&
                  (!available || !dialog) &&
                  state.phase !== 'switching' && (
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={state.phase === 'checking'}
                      onClick={() => act('check')}
                    >
                      {state.phase === 'failed' ? 'Retry' : 'Check for Updates'}
                    </Button>
                  )}
              </div>
            </div>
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
                  label="Automatically check for updates"
                  checked={state.automatic}
                  onCheckedChange={(automatic) => act({ automatic })}
                />
                <span className={styles.cardSub}>
                  Vela always asks before installing.
                </span>
              </div>
            </div>
          </>
        )}
      </div>
    </>
  )
}
