export const UPDATE = 'vela:desktop-update'
export const SNAPSHOT = 'vela:update-snapshot'

export type UpdateAction =
  | 'status'
  | 'check'
  | 'show'
  | 'cancel'
  | 'notes'
  | 'ready'
  | { automatic: boolean }
  | { install: string }
export type DesktopUpdate = {
  version: string
  core: string
  service?: string
  disabled?: boolean
  automatic: boolean
  phase:
    | 'idle'
    | 'checking'
    | 'available'
    | 'current'
    | 'preparing'
    | 'waiting'
    | 'switching'
    | 'failed'
    | 'cancelled'
    | 'completed'
  message: string
  target?: string
  targetCore?: string
  digest?: string
}

export type WorkerProgress =
  | Pick<DesktopUpdate, 'phase' | 'message'>
  | { snapshot: true }
  | { quit: true }

export interface UpdateBridge {
  update(action: UpdateAction): Promise<DesktopUpdate>
  onUpdate(listener: (state: DesktopUpdate, open: boolean) => void): () => void
  restoreUpdate(): Promise<string | undefined>
  onUpdateSnapshot(save: () => string): () => void
}
