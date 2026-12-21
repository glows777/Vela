/**
 * Pure same-tab multi-pane lookup helper for the Herdr topbar switcher and tests.
 * Delegates to the host-canonical `sidebarTree.tabPanesByAddress` projection.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { buildHerdrSidebarTree } from '../../shared/herdr-projectors/sidebar-tree.ts'
import type { HerdrTerminalKind } from './view-helpers.ts'

export type HerdrTabPaneInfo = {
  address: string
  /** 1-based pane ordinal (`1..N`) in layout-tree order. */
  index: number
  title: string
  kind: HerdrTerminalKind
}

/**
 * Returns the ordered live sibling panes sharing `terminal`'s `Herdr.app` tab
 * when that tab has more than one live pane (`[]` otherwise).
 * Includes all live panes (AI agents, processes, and shells) in layout-tree order.
 */
export function herdrTabPanesForTerminal(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): HerdrTabPaneInfo[] {
  if (!snapshot || terminal.state !== 'live') return []
  const tree = snapshot.sidebarTree ?? buildHerdrSidebarTree(snapshot)
  return tree.tabPanesByAddress[terminal.address] ?? []
}
