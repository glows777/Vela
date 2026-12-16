import type { ComponentPropsWithRef, ReactNode } from 'react'
import { cn } from '../ui/cn.ts'

const styles = {
  field: 'flex flex-col gap-1.5',
  label: 'text-ink text-[length:var(--vela-text-sm)] font-medium',
  input:
    'w-full min-h-[30px] px-2.5 border-0 rounded-[var(--vela-radius-md)] bg-canvas shadow-[inset_0_0_0_0.5px_var(--vela-border-strong),inset_0_1px_1px_rgba(0,0,0,0.03)] text-ink text-[length:var(--vela-text-sm)] transition-shadow duration-micro ease-standard focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_0.5px_var(--vela-teal),0_0_0_3px_var(--vela-focus-ring)] placeholder:text-subtle',
  note: 'm-0 text-muted text-[length:var(--vela-text-xs)] leading-[1.45]',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
} as const

/** A label, one control, and at most one line of help: the app's only field shape. */
export function Field({
  label,
  htmlFor,
  note,
  error,
  children,
}: {
  label: string
  htmlFor: string
  note?: string
  error?: string
  children: ReactNode
}) {
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {note ? <p className={styles.note}>{note}</p> : null}
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function Input({ className, ...props }: ComponentPropsWithRef<'input'>) {
  return <input className={cn(styles.input, className)} {...props} />
}
