import { CombinedAutocompleteProvider } from '@earendil-works/pi-tui'
import type { RuntimeSessionInspection } from '../../driver/runtime-types.ts'
import type { CliSessionClient } from '../runtime-client.ts'
import { keyLabel } from './editor.ts'

/** Commands the TUI handles itself (besides extension and CLI slash commands), for autocomplete */
const TUI_COMMANDS = [
  { name: 'update', description: 'Review an update for this installation' },
  { name: 'new', description: 'Start a new session' },
  {
    name: 'reconnect',
    description: 'Reconnect to the daemon, starting it if needed',
  },
  { name: 'resume', description: 'Resume a saved session' },
  { name: 'name', description: 'Set the session name' },
  {
    name: 'model',
    description: 'Select model (/model provider/id switches directly)',
  },
  {
    name: 'thinking',
    description: 'Select thinking level and optionally save the default',
  },
  { name: 'login', description: 'Sign in to a provider or store its API key' },
  {
    name: 'logout',
    description:
      "Remove a provider's stored credential (--forget clears saved OAuth registration)",
  },
  { name: 'tree', description: 'Move to another point in the session tree' },
  {
    name: 'fork',
    description: 'Start a new session from before an earlier message',
  },
  { name: 'clone', description: 'Copy the current branch into a new session' },
  {
    name: 'export',
    description: 'Write the current branch as HTML (or .jsonl) [path]',
  },
  {
    name: 'compact',
    description: 'Manually compact the session context (optional focus)',
  },
  {
    name: 'approve',
    description:
      'Review or resolve pending tool approvals (/approve [yes|no|cancel])',
  },
  { name: 'copy', description: 'Copy the last answer to the clipboard' },
  { name: 'hotkeys', description: 'Show keyboard shortcuts' },
  { name: 'quit', description: 'Quit Vela' },
]
const CLI_COMMANDS = [
  { name: 'status', description: 'Session overview' },
  { name: 'context', description: 'Context usage' },
  { name: 'usage', description: 'Token usage and cost' },
  { name: 'skill', description: 'List skills (run one with /skill:<name>)' },
  { name: 'extensions', description: 'Loaded extensions' },
  { name: 'channel', description: 'Channels' },
  { name: 'hooks', description: 'Registered hooks' },
]

export const HOTKEYS = [
  'Enter send; while running, Enter = steer (inserted after the current step)',
  `${keyLabel('dequeue')} move queued messages back to the editor`,
  `${keyLabel('interrupt')} interrupt (queued messages go back to the editor), or cancel a ! command`,
  `${keyLabel('interrupt')} twice less than 500 ms apart opens /tree when idle with an empty editor`,
  '!cmd run a shell command and send its output with the next message · !!cmd run it without sending',
  `${keyLabel('background')} move the running command to the background (under tmux press it twice; it replaces the editor's ${keyLabel('background')} cursor-left, so use Left)`,
  '/tasks list background tasks, /tasks stop <id> ends one (alias /bashes)',
  `${keyLabel('cycleThinking')} cycle thinking level · ${keyLabel('selectModel')} select model · ${keyLabel('cycleModelForward')} / ${keyLabel('cycleModelBackward')} cycle models`,
  `${keyLabel('expandTools')} expand / collapse every turn's process (click one line for a single turn) · ${keyLabel('toggleThinking')} show / hide thinking inside open turns and remember the preference`,
  `${keyLabel('pasteImage')} paste clipboard files as their paths, an image as a temporary path, or text`,
  `${keyLabel('clear')} clear editor, twice to exit · ${keyLabel('exit')} exit when editor is empty`,
]

export function commandCompletions(
  session: CliSessionClient,
  inspection: RuntimeSessionInspection,
  fdPath?: string,
): CombinedAutocompleteProvider {
  return new CombinedAutocompleteProvider(
    [
      ...TUI_COMMANDS,
      ...CLI_COMMANDS,
      ...inspection.resources.promptTemplates.map((t) => ({
        name: t.name,
        description: t.argumentHint
          ? `${t.argumentHint} — ${t.description}`
          : t.description,
      })),
      ...inspection.resources.skills.map((s) => ({
        name: `skill:${s.name}`,
        description: s.description,
      })),
      ...inspection.commands.map((c) => ({
        name: c.name,
        description:
          c.description ??
          (c.extension ? `Extension ${c.extension}` : 'Built-in command'),
      })),
    ],
    session.cwd || inspection.cwd,
    fdPath,
  )
}
