import {
  type Component,
  ScrollView,
  type Terminal,
  TuiAltScreen,
  VStack,
} from '@earendil-works/pi-tui'
import { theme } from './theme.ts'

/**
 * The alt-screen layout: the transcript scrolls in the space the dock leaves, and everything below it
 * (editor, footer) stays put. The startup banner is the transcript's first block, so it scrolls away
 * with the conversation instead of holding a row of its own above it.
 */
export function createInteractiveTui(
  terminal: Terminal,
  transcript: Component,
  editorArea: Component,
  footer: Component,
): TuiAltScreen {
  const tui = new TuiAltScreen(terminal, undefined, undefined, {
    scrollToEndIndicator: () =>
      theme.fg('dim', '↓ New output · scroll to bottom'),
  })
  const transcriptView = new ScrollView(transcript, {
    follow: 'end',
    primary: true,
    overscroll: 'chain',
  })
  tui.setLayoutRoot(
    new VStack([
      { component: transcriptView, basis: 0, grow: 1, minSize: 1 },
      { component: editorArea, basis: 'auto', shrink: 1, minSize: 1 },
      { component: footer, basis: 'auto', shrink: 1, minSize: 1 },
    ]),
  )
  return tui
}
