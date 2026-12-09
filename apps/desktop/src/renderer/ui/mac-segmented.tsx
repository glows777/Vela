import { type ReactNode, useId } from 'react'
import styles from './mac-segmented.module.css'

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
    <div
      role="radiogroup"
      aria-label={label}
      className={[styles.track, className].filter(Boolean).join(' ')}
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <label
            key={option.value}
            title={option.title}
            className={[
              styles.option,
              active ? styles.active : undefined,
              disabled || option.disabled ? styles.disabled : undefined,
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <input
              type="radio"
              name={groupName}
              value={option.value}
              checked={active}
              disabled={disabled || option.disabled}
              className={styles.input}
              onChange={() => onChange(option.value)}
            />
            {option.icon}
            <span>{option.label}</span>
          </label>
        )
      })}
    </div>
  )
}
