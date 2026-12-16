import { LayoutGroup } from 'motion/react'
import { type ReactNode, useId } from 'react'
import { cn } from './cn.ts'
import { NavPill } from './nav-pill.tsx'

interface MacSegmentedOption<T extends string> {
  value: T
  label: string
  icon?: ReactNode
  disabled?: boolean
  title?: string
}

export interface MacSegmentedProps<T extends string> {
  label: string
  value: T
  options: readonly MacSegmentedOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  className?: string
}

/** Custom warm macOS segmented control backed by semantic radio inputs. */
export function MacSegmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
}: MacSegmentedProps<T>) {
  const groupName = useId()
  return (
    <LayoutGroup id={groupName}>
      <div
        role="radiogroup"
        aria-label={label}
        className={cn(
          'inline-flex gap-[2px] rounded-control border border-line bg-surface-subtle p-[2px]',
          className,
        )}
      >
        {options.map((option) => {
          const active = option.value === value
          const isDisabled = Boolean(disabled || option.disabled)
          return (
            <label
              key={option.value}
              title={option.title}
              className={cn(
                'relative inline-flex h-[24px] items-center gap-[6px] rounded-[5px] border-0 bg-transparent px-[11px] py-0 text-[length:var(--vela-text-xs)] whitespace-nowrap cursor-default transition-[color] duration-[110ms] ease-vela-out has-[>input:focus-visible]:outline-[2.5px] has-[>input:focus-visible]:outline-solid has-[>input:focus-visible]:outline-focus-ring has-[>input:focus-visible]:outline-offset-0',
                active ? 'font-semibold text-ink' : 'font-medium text-muted',
                !active && !isDisabled && 'hover:text-ink',
                isDisabled && 'opacity-55',
              )}
            >
              {active ? (
                <NavPill
                  layoutId="segmented-pill"
                  dependency={value}
                  className="bg-paper shadow-tab dark:bg-surface-active"
                />
              ) : null}
              <input
                type="radio"
                name={groupName}
                value={option.value}
                checked={active}
                disabled={disabled || option.disabled}
                className="pointer-events-none absolute m-0 size-px opacity-0"
                onChange={() => onChange(option.value)}
              />
              {option.icon ? (
                <span className="relative z-[1] inline-flex flex-none">
                  {option.icon}
                </span>
              ) : null}
              <span className="relative z-[1]">{option.label}</span>
            </label>
          )
        })}
      </div>
    </LayoutGroup>
  )
}
