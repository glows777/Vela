import { X } from 'lucide-react'
import { dismissPageError } from '../desktop-store.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'

const styles = {
  banner: 'flex items-start justify-between gap-2',
  dismiss:
    'grid flex-none place-items-center min-w-6 min-h-6 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-inherit hover:bg-bubble',
} as const

export function PageError({
  message,
  className,
  onDismiss = dismissPageError,
}: {
  message: string
  className?: string
  onDismiss?: () => void
}) {
  const { t } = useI18n()
  return (
    <div className={cn(className, styles.banner)}>
      <span role="alert">{message}</span>
      <button
        type="button"
        className={styles.dismiss}
        aria-label={t('chat.error.dismissAria')}
        onClick={onDismiss}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}
