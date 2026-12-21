/** Warm 420px modal dialog for renaming a Herdr agent or terminal (`vela.title` + `herdr-app do pane.rename`). */

import type { HerdrTerminal } from '../../shared/herdr.ts'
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
  return (
    <RenameFieldDialog
      open={open && terminal !== null}
      targetKey={terminal?.address ?? null}
      initialValue={initialTitle}
      autoSelect
      title="Rename agent"
      description={
        terminal ? `Update display title for ${terminal.address}.` : undefined
      }
      fieldLabel="Title"
      fieldNote="Leave blank to restore automatic title."
      placeholder="Automatic title"
      onOpenChange={onOpenChange}
      onSave={async (value) => {
        if (!terminal) return false
        const bridge = getHerdrBridge()
        if (!bridge) throw new Error('Herdr integration is unavailable.')
        await bridge.rename(terminal.address, value)
        return undefined
      }}
    />
  )
}
