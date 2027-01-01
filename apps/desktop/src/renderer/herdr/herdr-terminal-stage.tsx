/**
 * Full-stage interactive Terminal view (`HerdrTerminalStage`) for `HerdrChatView`:
 * Space Terminals tab strip (`Agent PTY | workspace shells | +`), optional compact
 * disconnected-agent reconnect banner, and `<TerminalPane>`.
 */

import type {
  HerdrDisconnectedInfo,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { HerdrDisconnectedBanner } from '../conversation-chrome/disconnected-banner.tsx'
import { cn } from '../ui/cn.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import type { HerdrDrawerController } from './herdr-drawer-controller.ts'
import { HerdrDrawerTerminalTabs } from './herdr-drawer-terminal-tabs.tsx'
import { TerminalPane } from './terminal-pane.tsx'

export function HerdrTerminalStage({
  terminal,
  drawerCtrl,
  notice,
  disconnected,
  onReconnected,
  visible = true,
}: {
  terminal: HerdrTerminal
  drawerCtrl: HerdrDrawerController
  notice: string | null
  disconnected?: HerdrDisconnectedInfo
  onReconnected?: (terminal: HerdrTerminal, reused: boolean) => void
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
      {visible && disconnected ? (
        <div className={styles.terminalNoticeSlot}>
          <HerdrDisconnectedBanner
            terminal={terminal}
            disconnected={disconnected}
            compact
            onReconnected={onReconnected}
          />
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
