export type TerminalAction = 'status' | 'install' | 'remove'
export type TerminalStatus = {
  target: string
  command: string
  active?: string
  installed: boolean
  conflict?: string
}
