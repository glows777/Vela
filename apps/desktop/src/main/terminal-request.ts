import { homedir } from 'node:os'
import {
  currentDesktopInstallation,
  requireWritableDesktop,
} from '@glows777/vela/internal/desktop-installation'
import { entryEnvironment } from '@glows777/vela/internal/shared/environment'
import { app } from 'electron'
import type { TerminalAction } from '../shared/terminal.ts'
import { terminalLauncher } from './terminal.ts'

export function handleTerminal(action: TerminalAction) {
  if (!app.isPackaged || entryEnvironment?.name === 'Vela Dev') return
  const installation = currentDesktopInstallation()
  if (!installation)
    throw new Error('Bundled CLI files are missing. Reinstall Vela Desktop.')
  if (action !== 'remove') requireWritableDesktop(installation)
  return terminalLauncher(
    action,
    installation,
    homedir(),
    process.env.PATH ?? '',
  )
}
