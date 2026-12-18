import { Check, ChevronsUpDown } from 'lucide-react'
import { LayoutGroup, motion, useReducedMotion } from 'motion/react'
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useId,
  useRef,
  useState,
} from 'react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'
import { NavPill } from './nav-pill.tsx'

const TRIGGER_BASE =
  'inline-flex min-w-0 items-center justify-between gap-[7px] rounded-[var(--vela-radius-pill)] border-0 py-0 text-left whitespace-nowrap shadow-none cursor-default [transition:border-color_var(--vela-duration-micro)_var(--vela-ease-out),background-color_var(--vela-duration-micro)_var(--vela-ease-out)] [&>svg]:flex-none [&>svg]:text-subtle disabled:cursor-default disabled:text-muted disabled:opacity-60'
const TRIGGER_DEFAULT =
  'w-full min-h-[var(--vela-control-xs)] bg-fill-quiet pr-[9px] pl-3 text-[length:var(--vela-text-sm)] font-normal text-ink hover:not-disabled:bg-sidebar-selected active:not-disabled:bg-surface-active'
const TRIGGER_COMPACT =
  'w-auto max-w-full min-h-[25px] overflow-hidden border-transparent bg-transparent pr-1.5 pl-[9px] text-[length:var(--vela-text-xs)] font-medium text-muted hover:not-disabled:border-transparent hover:not-disabled:bg-menu-hover hover:not-disabled:text-ink active:not-disabled:transform-none active:not-disabled:bg-surface-active'
const MENU_CLASS =
  'vela-select-menu vela-popover fixed mx-0 my-[5px] max-h-[min(16rem,45dvh)] max-w-[calc(100dvw-24px)] overflow-auto rounded-[12px] border-0 bg-popover p-[5px] text-ink shadow-popover overscroll-contain backdrop-blur-[28px] backdrop-saturate-[1.8] [justify-self:start] [scrollbar-width:thin] [scrollbar-color:var(--vela-sidebar-selected)_transparent]'
/* The hovered item takes the sliding mint selection pill, as rows do in the sidebar. */
const OPTION_CLASS =
  'relative flex min-h-[24px] w-full items-center justify-between gap-[7px] rounded-[7px] border-0 bg-transparent px-[9px] py-[3px] text-left text-[length:var(--vela-text-sm)] whitespace-nowrap text-inherit cursor-default transition-[color] duration-[90ms] ease-vela-out data-[active]:text-on-nav-selected active:text-on-nav-selected [&>svg]:relative [&>svg]:z-[1] [&>svg]:flex-none [&>svg]:text-teal data-[active]:[&>svg]:text-inherit'
const GROUP_HEAD_CLASS =
  'flex items-center gap-[6px] px-[9px] pt-[5px] pb-[3px] text-[11px] font-medium text-subtle select-none'
const DIVIDER_CLASS = 'my-[4px] mx-[6px] h-px border-0 bg-line'

export type SelectOption<T extends string> = {
  value: T
  label: string
  detail?: string
  badge?: string
  group?: string
  groupIcon?: ReactNode
  dividerBefore?: boolean
  icon?: ReactNode
}

/** A custom warm macOS pop-up menu backed by the native top-layer popover API. */
export function Select<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
  disabled,
  compact,
  dropUp,
  hideDot,
  displayPrefix,
  displayLabel,
  displaySuffix,
  className,
  menuClassName,
  triggerRef,
}: {
  id?: string
  label: string
  value: T
  options: readonly SelectOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  compact?: boolean
  dropUp?: boolean
  hideDot?: boolean
  displayPrefix?: string
  displayLabel?: string
  displaySuffix?: ReactNode
  className?: string
  menuClassName?: string
  triggerRef?: Ref<HTMLButtonElement>
}) {
  const reduced = useReducedMotion() ?? false
  const listId = useId()
  const menu = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [active, setActive] = useState(0)
  const selected = options.findIndex((item) => item.value === value)
  const itemId = (index: number) => `${listId}-${index}`

  const highlight = (index: number) => {
    setActive(index)
    document.getElementById(itemId(index))?.scrollIntoView({ block: 'nearest' })
  }

  const choose = (index: number) => {
    const option = options[index]
    if (!option) return
    menu.current?.hidePopover()
    onChange(option.value)
  }

  const keyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event
    if (key === 'Tab') {
      menu.current?.hidePopover()
      return
    }
    const open = menu.current?.matches(':popover-open')
    if (key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      menu.current?.hidePopover()
      return
    }
    if (open && (key === 'Enter' || key === ' ')) {
      event.preventDefault()
      choose(active)
      return
    }
    if (
      key === 'ArrowDown' ||
      key === 'ArrowUp' ||
      key === 'Home' ||
      key === 'End'
    ) {
      event.preventDefault()
      if (!open) event.currentTarget.click()
      if (key === 'Home') highlight(0)
      else if (key === 'End') highlight(options.length - 1)
      else if (open)
        highlight(
          Math.max(
            0,
            Math.min(
              options.length - 1,
              active + (key === 'ArrowDown' ? 1 : -1),
            ),
          ),
        )
      return
    }
    if (
      key.length !== 1 ||
      key === ' ' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return
    if (!open) event.currentTarget.click()
    const from = open ? active : selected
    const prefix = key.toLocaleLowerCase()
    const offset = Array.from(
      { length: options.length },
      (_, i) => (i + from + 1) % options.length,
    ).find((i) => options[i]?.label.toLocaleLowerCase().startsWith(prefix))
    if (offset !== undefined) highlight(offset)
    event.preventDefault()
  }

  return (
    <>
      <button
        id={id}
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={listId}
        aria-activedescendant={
          expanded && options[active] ? itemId(active) : undefined
        }
        popoverTarget={listId}
        disabled={disabled || options.length === 0}
        className={cn(
          TRIGGER_BASE,
          compact ? TRIGGER_COMPACT : TRIGGER_DEFAULT,
          hideDot && 'before:hidden',
          className,
        )}
        onClick={(event) => {
          event.currentTarget.focus()
          if (!menu.current?.matches(':popover-open'))
            setActive(Math.max(0, selected))
        }}
        onKeyDown={keyDown}
        onBlur={() => menu.current?.hidePopover()}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {options[selected]?.icon ? (
            <span
              className="inline-flex flex-none items-center"
              aria-hidden="true"
            >
              {options[selected]?.icon}
            </span>
          ) : null}
          <span className="truncate">
            {displayPrefix ? (
              <span className="font-normal text-muted">{displayPrefix} </span>
            ) : null}
            {displayLabel ?? options[selected]?.label ?? 'Choose…'}
          </span>
          {displaySuffix ? (
            <span className="inline-flex flex-none items-center">
              {displaySuffix}
            </span>
          ) : null}
        </span>
        <ChevronsUpDown size={12} aria-hidden="true" />
      </button>
      <div
        id={listId}
        role="listbox"
        aria-label={label}
        className={cn(
          MENU_CLASS,
          dropUp && 'vela-select-menu-up vela-popover-up',
          menuClassName,
        )}
        ref={menu}
        popover="auto"
        onToggle={(event) => {
          const shown = event.newState === 'open'
          setExpanded(shown)
          if (shown)
            document
              .getElementById(itemId(active))
              ?.scrollIntoView({ block: 'nearest' })
        }}
      >
        <LayoutGroup id={`${listId}-group`}>
          {options.map((item, index) => {
            const showGroup =
              Boolean(item.group) && item.group !== options[index - 1]?.group
            const showDivider = Boolean(item.dividerBefore) && index > 0
            return (
              <Fragment key={item.value}>
                {showDivider ? (
                  <div
                    role="presentation"
                    aria-hidden="true"
                    className={DIVIDER_CLASS}
                  />
                ) : null}
                {showGroup ? (
                  <div
                    role="presentation"
                    className={cn(
                      GROUP_HEAD_CLASS,
                      index > 0 && !showDivider && 'mt-[4px]',
                    )}
                  >
                    {item.groupIcon ? (
                      <span
                        className="inline-flex flex-none items-center"
                        aria-hidden="true"
                      >
                        {item.groupIcon}
                      </span>
                    ) : null}
                    <span className="truncate">{item.group}</span>
                  </div>
                ) : null}
                <button
                  type="button"
                  tabIndex={-1}
                  id={itemId(index)}
                  role="option"
                  aria-selected={index === selected}
                  data-active={index === active || undefined}
                  className={OPTION_CLASS}
                  onPointerDown={(event) => event.preventDefault()}
                  onPointerMove={() => setActive(index)}
                  onClick={() => choose(index)}
                >
                  {expanded && index === active ? (
                    <NavPill
                      layoutId="select-active-pill"
                      dependency={active}
                      className="bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]"
                    />
                  ) : null}
                  <span className="relative z-[1] flex min-w-0 flex-1 items-center gap-1.5">
                    {item.icon ? (
                      <span
                        className="inline-flex flex-none items-center"
                        aria-hidden="true"
                      >
                        {item.icon}
                      </span>
                    ) : null}
                    <span
                      className={
                        item.detail
                          ? 'shrink-0 max-w-[55%] truncate'
                          : 'min-w-0 truncate'
                      }
                    >
                      {item.label}
                    </span>
                    {item.detail ? (
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-[11px] text-subtle [[data-active]_&]:text-on-nav-selected-hint"
                        title={item.detail}
                      >
                        {item.detail}
                      </span>
                    ) : null}
                    {item.badge ? (
                      <span className="flex-none rounded-[5px] bg-fill-quiet px-1.5 py-px text-[10px] text-subtle [[data-active]_&]:bg-sidebar-selected [[data-active]_&]:text-inherit">
                        {item.badge}
                      </span>
                    ) : null}
                  </span>
                  {index === selected ? (
                    <motion.span
                      aria-hidden="true"
                      className="relative z-[1] inline-flex flex-none text-teal [[data-active]_&]:text-inherit"
                      initial={reduced ? false : { opacity: 0, scale: 0.6 }}
                      animate={{ opacity: 1, scale: 1 }}
                      transition={
                        reduced ? velaMotion.instant : velaMotion.spring.snappy
                      }
                    >
                      <Check size={13} aria-hidden="true" />
                    </motion.span>
                  ) : null}
                </button>
              </Fragment>
            )
          })}
        </LayoutGroup>
      </div>
    </>
  )
}
