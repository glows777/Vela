/**
 * Shared outer `<ConversationChrome>` layout shell, `<ConversationComposerDock>`,
 * `<HerdrViewModeSwitch>`, and `<ConversationArtifactsTrigger>` primitives
 * consumed by both Herdr Chat and Projects v3 views while preserving the
 * Projects v3 `1A` domain boundary.
 */

import {
  AppWindow,
  MessageSquare,
  Terminal as TerminalIcon,
} from 'lucide-react'
import type { ReactNode, Ref } from 'react'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { conversationChromeStyles as styles } from './chrome-styles.ts'
import type { HerdrViewMode } from './helpers.ts'

export type ConversationChromeProps = {
  as?: 'main' | 'div'
  containerRef?: Ref<HTMLElement> | Ref<HTMLDivElement>
  className?: string
  ariaLabel?: string
  dataAttrs?: Record<string, string | undefined>
  topbar?: ReactNode
  findBar?: ReactNode
  banners?: ReactNode
  bannerClassName?: string
  stageOverlay?: ReactNode
  hideStream?: boolean
  wrapStage?: boolean
  centered?: boolean
  stream?: ReactNode
  approval?: ReactNode
  approvalClassName?: string
  composerDock?: ReactNode
  afterComposer?: ReactNode
}

/**
 * Unified outer conversation layout shell with explicit slots for topbar, find
 * bar, top banners, main stream, approval card, composer dock, and optional
 * terminal stage overlay.
 */
export function ConversationChrome({
  as = 'main',
  containerRef,
  className,
  ariaLabel,
  dataAttrs,
  topbar,
  findBar,
  banners,
  bannerClassName,
  stageOverlay,
  hideStream = false,
  wrapStage = false,
  centered = false,
  stream,
  approval,
  approvalClassName,
  composerDock,
  afterComposer,
}: ConversationChromeProps) {
  const approvalNode = approval ? (
    approvalClassName ? (
      <div className={approvalClassName}>{approval}</div>
    ) : (
      approval
    )
  ) : null

  const bodyContent = wrapStage ? (
    <div className={styles.stageContainer}>
      {stageOverlay}
      {!hideStream ? (
        <>
          {banners ? (
            <div className={bannerClassName ?? styles.bannerSlot}>
              {banners}
            </div>
          ) : null}
          <div
            className={cn(styles.stageWrap, centered && styles.stageCentered)}
          >
            <div
              className={cn(
                styles.stageInner,
                centered && styles.stageInnerCentered,
              )}
            >
              {stream}
              {approvalNode}
              {composerDock}
              {afterComposer}
            </div>
          </div>
        </>
      ) : null}
    </div>
  ) : (
    <>
      {banners ? (
        bannerClassName ? (
          <div className={bannerClassName}>{banners}</div>
        ) : (
          banners
        )
      ) : null}
      {stream}
      {approvalNode}
      {composerDock}
      {afterComposer}
    </>
  )

  if (as === 'div') {
    return (
      <div
        ref={containerRef as Ref<HTMLDivElement>}
        className={className}
        {...dataAttrs}
      >
        {topbar}
        {findBar}
        {bodyContent}
      </div>
    )
  }

  return (
    <main
      ref={containerRef as Ref<HTMLElement>}
      className={className}
      aria-label={ariaLabel}
      {...dataAttrs}
    >
      {topbar}
      {findBar}
      {bodyContent}
    </main>
  )
}

/** Shared bottom composer dock container used across Herdr Chat and Projects v3. */
export function ConversationComposerDock({
  variant = 'herdr',
  children,
}: {
  variant?: 'herdr' | 'project' | 'compact'
  children: ReactNode
}) {
  if (variant === 'herdr') {
    return (
      <div className={styles.composerDock}>
        <div className={styles.composerInner}>{children}</div>
      </div>
    )
  }
  const compact = variant === 'compact'
  return (
    <div
      className={compact ? styles.composerDockCompact : styles.composerDockWide}
    >
      <div
        className={cn(
          'flex flex-col gap-1.5',
          !compact && 'max-w-[720px] mx-auto w-full',
        )}
      >
        {children}
      </div>
    </div>
  )
}

/** Shared `[ Chat | Terminal ]` segmented switch used by Herdr and Projects Session topbars. */
export function HerdrViewModeSwitch({
  viewMode,
  onChangeViewMode,
  shortcutHint,
  className,
}: {
  viewMode: HerdrViewMode
  onChangeViewMode: (mode: HerdrViewMode) => void
  shortcutHint: string
  className?: string
}) {
  const { t } = useI18n()
  return (
    <MacSegmented<HerdrViewMode>
      label={t('herdr.topbar.viewModeAria')}
      value={viewMode}
      onChange={onChangeViewMode}
      className={className}
      options={[
        {
          value: 'chat',
          label: t('herdr.topbar.modeChat'),
          icon: <MessageSquare size={12.5} aria-hidden="true" />,
          title: t('herdr.topbar.modeChatTitle', {
            shortcut: shortcutHint,
          }),
        },
        {
          value: 'terminal',
          label: t('herdr.topbar.modeTerminal'),
          icon: <TerminalIcon size={12.5} aria-hidden="true" />,
          title: t('herdr.topbar.modeTerminalTitle', {
            shortcut: shortcutHint,
          }),
        },
      ]}
    />
  )
}

/** Shared quiet `Artifacts · N` topbar trigger button for Herdr & Projects views. */
export function ConversationArtifactsTrigger({
  count,
  active = false,
  label,
  title,
  textLabel,
  textLabelClassName,
  className,
  badgeClassName,
  ariaPressed,
  dataAttrs,
  badgeDataAttrs,
  onClick,
}: {
  count: number
  active?: boolean
  label: string
  title?: string
  textLabel?: string
  textLabelClassName?: string
  className?: string
  badgeClassName?: string
  ariaPressed?: boolean
  dataAttrs?: Record<string, string | number | undefined>
  badgeDataAttrs?: Record<string, string | number | undefined>
  onClick: () => void
}) {
  if (count <= 0) return null
  return (
    <button
      type="button"
      className={className}
      data-active={active ? 'true' : undefined}
      aria-pressed={ariaPressed}
      aria-label={label}
      title={title ?? label}
      {...dataAttrs}
      onClick={onClick}
    >
      <AppWindow size={14} aria-hidden="true" />
      {textLabel ? (
        <span className={textLabelClassName}>{textLabel}</span>
      ) : null}
      <span className={badgeClassName} {...badgeDataAttrs} aria-hidden="true">
        {count}
      </span>
    </button>
  )
}
