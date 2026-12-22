import { useRef } from 'react'
import { useI18n } from '../i18n.tsx'
import { Button } from './button.tsx'
import { Dialog, DialogContent } from './dialog.tsx'

export function ConfirmDialog({
  title,
  description,
  trigger,
  onCancel,
  onConfirm,
}: {
  title: string
  description: string
  trigger?: HTMLButtonElement | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useI18n()
  const cancel = useRef<HTMLButtonElement>(null)
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        title={title}
        description={description}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          cancel.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (trigger?.isConnected) trigger.focus()
        }}
      >
        <footer className="flex justify-end gap-2">
          <Button ref={cancel} variant="secondary" onClick={onCancel}>
            {t('common.action.cancel')}
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            {title}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
