import type { HTMLAttributes, ReactNode } from 'react'
import { cn } from './cn.ts'

export interface AdaptiveActionRowProps
  extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Primary title / description content column (protects width floor when narrow). */
  children: ReactNode
  /** Trailing action buttons or controls; auto-stacks right-aligned below content at `<= 520px`. */
  actions?: ReactNode
  /** Optional full-width footer slot (e.g. a `<Collapsible>` inline alert). */
  footer?: ReactNode
  /** Vertical rhythm when stacked or wrapped (`compact` for settings rows, `comfortable` for cards/modals). */
  density?: 'compact' | 'comfortable'
  /** Classes for the inner `.vela-adaptive-row` surface element. */
  rowClassName?: string
  /** Classes for the `.vela-adaptive-row-main` description column. */
  mainClassName?: string
  /** Classes for the `.vela-adaptive-row-actions` control group. */
  actionsClassName?: string
}

/**
 * Container-responsive action row driven purely by CSS `@container vela-action-row (width <= 520px)`.
 *
 * Renders content and trailing actions side-by-side when the host container is wide (`> 520px`),
 * and automatically stacks actions cleanly below a full-width content column when placed inside
 * narrow modals (`<= 520px`) or resized panes so descriptions are never squeezed.
 *
 * Note: `.vela-adaptive-row-scope` establishes `container-type: inline-size` (inline containment
 * only, preserving auto block height). Avoid placing non-portaled `position: fixed` descendants
 * inside the row; Radix Portals and native top-layer `<dialog popover>` elements are unaffected.
 */
export function AdaptiveActionRow({
  children,
  actions,
  footer,
  density = 'compact',
  className,
  rowClassName,
  mainClassName,
  actionsClassName,
  ...rest
}: AdaptiveActionRowProps) {
  const hasActions =
    actions !== null && actions !== undefined && actions !== false

  return (
    <div {...rest} className={cn('vela-adaptive-row-scope', className)}>
      <div
        className={cn('vela-adaptive-row', rowClassName)}
        data-adaptive-row=""
        data-density={density}
      >
        <div
          className={cn('vela-adaptive-row-main', mainClassName)}
          data-adaptive-row-main=""
        >
          {children}
        </div>
        {hasActions ? (
          <div
            className={cn('vela-adaptive-row-actions', actionsClassName)}
            data-adaptive-row-actions=""
          >
            {actions}
          </div>
        ) : null}
        {footer}
      </div>
    </div>
  )
}
