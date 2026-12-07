import { Check } from 'lucide-react'
import styles from './mac-checkbox-tile.module.css'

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
      className={[
        styles.tile,
        disabled ? styles.disabled : undefined,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <input
        type="checkbox"
        className={styles.input}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span
        className={checked ? `${styles.box} ${styles.checked}` : styles.box}
        aria-hidden="true"
      >
        {checked ? <Check size={11} strokeWidth={2.5} /> : null}
      </span>
      <span className={styles.body}>
        <span className={styles.header}>
          <span className={styles.title}>{title}</span>
          {meta ? <span className={styles.meta}>{meta}</span> : null}
        </span>
        {description ? (
          <span className={styles.description}>{description}</span>
        ) : null}
      </span>
    </label>
  )
}
