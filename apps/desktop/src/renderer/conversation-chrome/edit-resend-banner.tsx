/**
 * Quiet inline banner rendered above the composer input when editing a prior
 * human message to rewind and resend (`HerdrChatView` & Projects v3).
 */

import { Pencil, X } from 'lucide-react'
import { useI18n } from '../i18n.tsx'

export function HerdrEditResendBanner({ onCancel }: { onCancel: () => void }) {
  const { t } = useI18n()
  return (
    <div
      className="mx-3 mt-2.5 flex items-center justify-between gap-2 rounded-[9px] bg-nav-selected px-2.5 py-1.5 text-[12px] font-medium text-on-nav-selected select-none"
      data-herdr-edit-banner="true"
      role="status"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Pencil size={12} className="flex-none" aria-hidden="true" />
        <span className="truncate">{t('herdr.message.editingBanner')}</span>
      </span>
      <button
        type="button"
        className="inline-flex flex-none items-center gap-1 rounded-[var(--vela-radius-sm)] border-0 bg-transparent px-1.5 py-0.5 text-[11.5px] font-medium text-on-nav-selected cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet"
        aria-label={t('herdr.message.cancelEditingAria')}
        onClick={onCancel}
      >
        <span>{t('common.action.cancel')}</span>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  )
}
