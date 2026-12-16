import { Check } from 'lucide-react'
import { cn } from './cn.ts'

export interface MacCheckboxTileProps {
  title: string
  description?: string
  meta?: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  className?: string
}

/** Custom warm macOS checkbox tile backed by a semantic checkbox input. */
export function MacCheckboxTile({
  title,
  description,
  meta,
  checked,
  onChange,
  disabled,
  className,
}: MacCheckboxTileProps) {
  return (
    <label
      className={cn(
        'relative flex items-start gap-2 rounded-[var(--vela-radius-md)] border border-line bg-canvas px-[10px] py-[9px] text-left text-[length:var(--vela-text-xs)] text-ink cursor-default transition-[border-color,background-color] duration-[110ms] ease-vela-out has-[>input:focus-visible]:outline-[2.5px] has-[>input:focus-visible]:outline-solid has-[>input:focus-visible]:outline-focus-ring has-[>input:focus-visible]:outline-offset-0',
        disabled
          ? 'opacity-55'
          : 'hover:border-border-strong active:bg-surface-active',
        className,
      )}
    >
      <input
        type="checkbox"
        className="pointer-events-none absolute m-0 size-px opacity-0"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span
        className={cn(
          'mt-[2px] inline-flex size-[15px] flex-none items-center justify-center rounded-[4px] border text-on-button transition-[background-color,border-color] duration-[110ms] ease-vela-out',
          checked
            ? 'border-button bg-button'
            : 'border-border-strong bg-canvas',
        )}
        aria-hidden="true"
      >
        {checked ? <Check size={11} strokeWidth={2.5} /> : null}
      </span>
      <span className="flex min-w-0 flex-auto flex-col gap-[2px]">
        <span className="flex items-baseline justify-between gap-2">
          <span className="text-[12.5px] leading-[1.35] font-semibold text-ink">
            {title}
          </span>
          {meta ? (
            <span className="flex-none font-mono text-[11px] text-subtle">
              {meta}
            </span>
          ) : null}
        </span>
        {description ? (
          <span className="text-[length:var(--vela-text-xs)] leading-[1.4] text-muted">
            {description}
          </span>
        ) : null}
      </span>
    </label>
  )
}
