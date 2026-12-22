/** Warm 420px modal dialog for renaming a Herdr agent or terminal (`vela.title` + `herdr-app do pane.rename`). */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import { useI18n } from '../i18n.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import { RenameFieldDialog } from './rename-field-dialog.tsx'

export function RenameAgentDialog({
  open,
  terminal,
  initialTitle,
  onOpenChange,
}: {
  open: boolean
  terminal: HerdrTerminal | null
  initialTitle: string
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  return (
    <RenameFieldDialog
      open={open && terminal !== null}
      targetKey={terminal?.address ?? null}
      initialValue={initialTitle}
      autoSelect
      title={t('herdr.renameAgent.title')}
      description={
        terminal
          ? t('herdr.renameAgent.description', { address: terminal.address })
          : undefined
      }
      fieldLabel={t('herdr.renameAgent.fieldLabel')}
      fieldNote={t('herdr.renameAgent.fieldNote')}
      placeholder={t('herdr.renameAgent.placeholder')}
      onOpenChange={onOpenChange}
      onSave={async (value) => {
        if (!terminal) return false
        const bridge = getHerdrBridge()
        if (!bridge) throw new Error(t('herdr.rename.integrationUnavailable'))
        await bridge.rename(terminal.address, value)
        return undefined
      }}
    />
  )
}
