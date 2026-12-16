import { useEffect, useState } from 'react'
import { Field, Input } from '../components/field.tsx'
import { errorMessage, pinWorkspace } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { styles } from './add-workspace-styles.ts'

/** Compact 520px warm modal for pinning a local Workspace folder under Sessions. */
export function AddWorkspaceDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAdded: (cwd: string) => void
}) {
  const [folder, setFolder] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setFolder('')
    setError('')
    setPending(false)
  }, [open])

  const browse = async () => {
    try {
      const picked = await vela.chooseFolder()
      if (picked) {
        setFolder(picked)
        setError('')
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const add = async () => {
    const trimmed = folder.trim()
    if (!trimmed || pending) return
    setPending(true)
    setError('')
    try {
      const resolved = await pinWorkspace(trimmed)
      onOpenChange(false)
      onAdded(resolved)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Add workspace"
        description="Pin a folder under Sessions so direct chats can start right inside it without creating a full Project."
      >
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault()
            void add()
          }}
        >
          <Field label="Folder path" htmlFor="workspace-folder">
            <div className={styles.folderRow}>
              <Input
                id="workspace-folder"
                value={folder}
                placeholder="/Users/you/path/to/repo"
                disabled={pending}
                onChange={(event) => {
                  setFolder(event.target.value)
                  if (error) setError('')
                }}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                onClick={() => void browse()}
              >
                Browse…
              </Button>
            </div>
          </Field>
          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}
          <div className={styles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              disabled={!folder.trim() || pending}
            >
              {pending ? 'Adding…' : 'Add workspace'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
