/**
 * Compatibility facade re-exporting unified terminal text delivery from
 * `herdr/terminal-lifecycle`.
 */

export {
  deliverManagedTerminalText as deliverProjectTerminalText,
  isTerminalNotFoundError,
} from '../herdr/terminal-lifecycle/index.ts'
