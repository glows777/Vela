/**
 * Shared terminal status banner stack unifying disconnected, usage-limit,
 * error, and snooze banners across Herdr Chat (`herdr-chat-stage.tsx`) and
 * Projects v3 (`project-turn-status-bar.tsx`).
 */

import type { ReactNode } from 'react'
import type {
  HerdrDisconnectedInfo,
  HerdrSnoozeState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { HerdrDisconnectedBanner } from './disconnected-banner.tsx'
import { HerdrSnoozeBanner } from './snooze-banner.tsx'
import {
  HerdrErrorBanner,
  type HerdrStatusErrorStop,
  HerdrUsageLimitBanner,
  type HerdrUsageLimitStop,
} from './usage-limit-banner.tsx'

/**
 * Renders disconnected, usage-limit, optional caller error banner, terminal
 * status-error, and snooze banners in canonical priority order.
 */
export function ConversationStatusBannerStack({
  terminal,
  disconnected,
  disconnectedCompact = false,
  usageLimit,
  usageLimitDisabled = false,
  onSwitchAndContinue,
  onDismissUsageLimit,
  extraErrorBanner,
  statusError,
  onOpenTerminal,
  onDismissStatusError,
  snooze,
  onSnoozeError,
  disabled = false,
}: {
  terminal?: HerdrTerminal
  disconnected?: HerdrDisconnectedInfo
  disconnectedCompact?: boolean
  usageLimit?: HerdrUsageLimitStop | null
  usageLimitDisabled?: boolean
  onSwitchAndContinue?: () => void
  onDismissUsageLimit?: () => void
  extraErrorBanner?: ReactNode
  statusError?: HerdrStatusErrorStop | null
  onOpenTerminal?: () => void
  onDismissStatusError?: () => void
  snooze?: HerdrSnoozeState
  onSnoozeError?: (message: string) => void
  disabled?: boolean
}) {
  return (
    <>
      {!disabled && disconnected && terminal ? (
        <HerdrDisconnectedBanner
          terminal={terminal}
          disconnected={disconnected}
          compact={disconnectedCompact}
          onOpenTerminal={onOpenTerminal}
        />
      ) : null}

      {usageLimit && onSwitchAndContinue && onDismissUsageLimit ? (
        <HerdrUsageLimitBanner
          detail={usageLimit.detail}
          disabled={disabled || usageLimitDisabled}
          onSwitchAndContinue={onSwitchAndContinue}
          onDismiss={onDismissUsageLimit}
        />
      ) : extraErrorBanner ? (
        extraErrorBanner
      ) : statusError && onDismissStatusError ? (
        <HerdrErrorBanner
          detail={statusError.detail}
          onOpenTerminal={onOpenTerminal}
          onDismiss={onDismissStatusError}
        />
      ) : null}

      {!disabled ? (
        <HerdrSnoozeBanner snooze={snooze} onError={onSnoozeError} />
      ) : null}
    </>
  )
}
