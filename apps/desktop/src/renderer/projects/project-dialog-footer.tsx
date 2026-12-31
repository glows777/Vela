/**
 * Shared modal shell, form footer, error banner, resizable-width storage, and
 * async action hook for Projects UI (keeps dialogs consistent with zero boilerplate).
 */

import { type ReactNode, type Ref, useCallback, useState } from 'react'
import type { ProjectEngineId } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { DialogClose, useRetainedDialogPresence } from '../ui/dialog.tsx'
import { projectsE3Styles } from './projects-e3-styles.ts'

export { useRetainedDialogPresence }

export const PROJECT_ENGINE_IDS: readonly ProjectEngineId[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
]

const STRICT_INT_RE = /^\d+$/

/** Shared bounded width clamping + `localStorage` persistence for resizable project panels. */
export function createBoundedWidthStorage(opts: {
  storageKey: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  siblingMinWidth: number
}) {
  const maxForContainer = (cw?: number): number => {
    if (typeof cw !== 'number' || !Number.isFinite(cw) || cw <= 0) {
      return opts.maxWidth
    }
    const bounded = Math.min(
      opts.maxWidth,
      Math.round(cw - opts.siblingMinWidth),
    )
    return bounded > 0 ? bounded : opts.minWidth
  }
  const clamp = (width: number, cw?: number): number => {
    const finite = Number.isFinite(width)
      ? Math.round(width)
      : opts.defaultWidth
    const max = maxForContainer(cw)
    return Math.max(Math.min(opts.minWidth, max), Math.min(finite, max))
  }
  const load = (
    formatError?: (detail: string) => string,
  ): { width: number | null; error: string | null } => {
    if (typeof localStorage === 'undefined') return { width: null, error: null }
    try {
      const raw = localStorage.getItem(opts.storageKey)?.trim()
      if (!raw) return { width: null, error: null }
      const n = STRICT_INT_RE.test(raw) ? Number.parseInt(raw, 10) : NaN
      if (!Number.isFinite(n) || n < opts.minWidth || n > opts.maxWidth) {
        localStorage.removeItem(opts.storageKey)
        return { width: null, error: null }
      }
      return { width: n, error: null }
    } catch (cause) {
      return { width: null, error: formatError?.(errorMessage(cause)) ?? null }
    }
  }
  const save = (
    width: number | null,
    formatError?: (detail: string) => string,
  ): string | null => {
    if (typeof localStorage === 'undefined') return null
    try {
      if (width === null) localStorage.removeItem(opts.storageKey)
      else if (Number.isFinite(width)) {
        const clamped = Math.max(
          opts.minWidth,
          Math.min(opts.maxWidth, Math.round(width)),
        )
        localStorage.setItem(opts.storageKey, String(clamped))
      }
      return null
    } catch (cause) {
      return formatError?.(errorMessage(cause)) ?? null
    }
  }
  return { maxForContainer, clamp, load, save }
}

export function useProjectDialogAsync(onSuccess?: () => void) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const reset = useCallback(() => {
    setPending(false)
    setError('')
  }, [])
  const run = useCallback(
    async <T,>(task: () => Promise<T>): Promise<T | undefined> => {
      if (pending) return undefined
      setPending(true)
      setError('')
      try {
        const result = await task()
        onSuccess?.()
        return result
      } catch (cause) {
        setError(errorMessage(cause))
        return undefined
      } finally {
        setPending(false)
      }
    },
    [pending, onSuccess],
  )
  return { pending, error, setError, reset, run }
}

export function ProjectErrorAlert({
  message,
  className,
  dataAttrs,
}: {
  message: string | null | undefined
  className?: string
  dataAttrs?: Record<string, string | undefined>
}) {
  if (!message) return null
  return (
    <div
      className={cn(
        'px-3 py-2 rounded-[9px] border border-need-ring bg-need-soft text-accent-ink text-[12px]',
        className,
      )}
      role="alert"
      {...dataAttrs}
    >
      {message}
    </div>
  )
}

export function ProjectSettingsRow({
  title,
  desc,
  htmlFor,
  children,
}: {
  title: string
  desc?: string
  htmlFor?: string
  children: ReactNode
}) {
  return (
    <div className={projectsE3Styles.setRow}>
      <div className={projectsE3Styles.setRowInfo}>
        {htmlFor ? (
          <label htmlFor={htmlFor} className={projectsE3Styles.setRowTitle}>
            {title}
          </label>
        ) : (
          <div className={projectsE3Styles.setRowTitle}>{title}</div>
        )}
        {desc ? (
          <div className={projectsE3Styles.setRowDesc}>{desc}</div>
        ) : null}
      </div>
      {children}
    </div>
  )
}

export function ProjectModalShell({
  open,
  contentRef,
  backdropClassName,
  stageClassName,
  dialogClassName,
  backdropDataAttr,
  dialogDataAttrs,
  ariaLabel,
  onClose,
  children,
}: {
  open: boolean
  contentRef: Ref<HTMLDivElement>
  backdropClassName: string
  stageClassName: string
  dialogClassName: string
  backdropDataAttr: string
  dialogDataAttrs?: Record<string, string | undefined>
  ariaLabel: string
  onClose: () => void
  children: ReactNode
}) {
  return (
    <>
      <div
        className={backdropClassName}
        data-state={open ? 'open' : 'closed'}
        {...{ [backdropDataAttr]: 'true' }}
        aria-hidden="true"
        onClick={open ? onClose : undefined}
      />
      <div className={stageClassName}>
        <div
          ref={contentRef}
          className={dialogClassName}
          role="dialog"
          aria-modal="true"
          aria-hidden={!open || undefined}
          inert={!open}
          aria-label={ariaLabel}
          data-overlay-layer="dialog"
          data-state={open ? 'open' : 'closed'}
          {...dialogDataAttrs}
        >
          {children}
        </div>
      </div>
    </>
  )
}

export function ProjectFormDialogFooter({
  error,
  pending,
  submitDisabled,
  submitLabel,
  submitDataAttr,
}: {
  error: string
  pending: boolean
  submitDisabled: boolean
  submitLabel: string
  submitDataAttr?: Record<string, string>
}) {
  const { t } = useI18n()
  return (
    <>
      {error ? (
        <p className="m-0 text-[12px] text-accent-ink" role="alert">
          {error}
        </p>
      ) : null}
      <footer className="flex justify-end gap-2 pt-1">
        <DialogClose asChild>
          <Button type="button" variant="secondary">
            {t('common.action.cancel')}
          </Button>
        </DialogClose>
        <Button
          type="submit"
          loading={pending}
          disabled={submitDisabled || pending}
          {...submitDataAttr}
        >
          {submitLabel}
        </Button>
      </footer>
    </>
  )
}
