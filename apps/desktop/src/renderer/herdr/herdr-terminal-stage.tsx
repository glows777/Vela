/**
 * Space Terminals tab strip (`Agent PTY | workspace shells | +`) plus full-stage
 * interactive `<TerminalPane>` when `viewMode === 'terminal'`.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import { cn } from '../ui/cn.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import type { HerdrDrawerController } from './herdr-drawer-controller.ts'
import { HerdrDrawerTerminalTabs } from './herdr-drawer-terminal-tabs.tsx'
import { TerminalPane } from './terminal-pane.tsx'

export function HerdrTerminalStage({
  terminal,
  drawerCtrl,
  notice,
  visible = true,
}: {
  terminal: HerdrTerminal
  drawerCtrl: HerdrDrawerController
  notice: string | null
  visible?: boolean
}) {
  return (
    <div
      className={cn(
        styles.terminalStage,
        !visible && styles.terminalStageHidden,
      )}
      data-herdr-terminal-stage="true"
      data-terminal-stage-visible={visible ? 'true' : 'false'}
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
    >
      {visible && notice ? (
        <div className={styles.terminalNoticeSlot}>
          <div className={styles.noticeRow} role="alert">
            {notice}
          </div>
        </div>
      ) : null}
      <HerdrDrawerTerminalTabs
        terminal={terminal}
        spaceContext={drawerCtrl.spaceContext}
        activeAddress={drawerCtrl.activeTerminalAddress}
        pendingSpawn={drawerCtrl.pendingSpawn}
        visible={visible}
        onSelectAddress={drawerCtrl.selectTerminalTab}
        onSpawnedTerminal={drawerCtrl.onSpawnedTerminal}
        onKilledAddress={drawerCtrl.onKilledAddress}
      />
      <div className={styles.terminalStagePane}>
        <TerminalPane
          key={drawerCtrl.activeTerminalAddress}
          address={drawerCtrl.activeTerminalAddress}
          autoFocus={visible && drawerCtrl.terminalAutoFocus}
          visible={visible}
        />
      </div>
    </div>
  )
}
