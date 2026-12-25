/**
 * Paper & Ink synthetic command-echo notice card for non-JSONL Herdr slash
 * commands (`/cost`, `/status`, `/help`, `/usage`, `/context`) captured via
 * the 2.5s `terminal.read({ lines: 0 })` fallback.
 */

import { Terminal, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ParsedSlashEchoMessage } from '../../shared/herdr-slash-echo.ts'
import { useI18n } from '../i18n.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { vela } from '../vela.ts'

export type HerdrSlashEchoCardProps = {
  echo: ParsedSlashEchoMessage
  onOpenTerminal?: () => void
  onDismiss?: (id: string) => void
}

export function HerdrSlashEchoCard({
  echo,
  onOpenTerminal,
  onDismiss,
}: HerdrSlashEchoCardProps) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCopy = () => {
    const payload = echo.output || echo.command
    void vela.copyMessageCode(payload).then(
      () => {
        setCopied(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1600)
      },
      () => {
        // Ignore clipboard failures in restricted environments.
      },
    )
  }

  return (
    <section
      data-herdr-slash-echo="true"
      data-slash-command={echo.command}
      data-reading-id={echo.id}
      aria-label={t('herdr.slashEcho.ariaLabel', { command: echo.command })}
      className="min-w-0 max-w-full overflow-hidden rounded-[12px] border border-hairline bg-paper text-ink shadow-paper"
    >
      <header className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-hairline bg-surface-subtle text-[11.5px] text-muted select-none">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal
            size={12}
            className="flex-none text-subtle"
            aria-hidden="true"
          />
          <code className="truncate rounded-[5px] bg-fill-quiet px-1.5 py-0.5 font-mono text-[11.5px] font-medium text-ink">
            {echo.command}
          </code>
          <span className="truncate text-[11px] text-subtle">
            {t('herdr.slashEcho.terminalOutput')}
          </span>
        </div>
        <div className="flex flex-none items-center gap-1">
          {echo.output ? (
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1 h-[22px] px-1.5 rounded-control border-0 bg-transparent text-[11px] text-muted hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
              aria-label={
                copied ? t('herdr.slashEcho.copied') : t('herdr.slashEcho.copy')
              }
            >
              <CopyIcon copied={copied} size={11} />
              <span>
                {copied
                  ? t('herdr.slashEcho.copied')
                  : t('herdr.slashEcho.copy')}
              </span>
            </button>
          ) : null}
          {onOpenTerminal ? (
            <button
              type="button"
              onClick={onOpenTerminal}
              className="inline-flex items-center h-[22px] px-1.5 rounded-control border-0 bg-transparent text-[11px] font-medium text-muted hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
            >
              {t('herdr.slashEcho.openTerminal')}
            </button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              onClick={() => onDismiss(echo.id)}
              aria-label={t('herdr.slashEcho.dismiss')}
              title={t('herdr.slashEcho.dismiss')}
              className="grid size-[22px] place-items-center rounded-control border-0 bg-transparent text-subtle hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>
      {echo.output ? (
        <pre className="m-0 max-h-[300px] overflow-auto px-3.5 py-2.5 font-mono text-[12px] leading-[1.55] text-ink whitespace-pre-wrap break-words selectable">
          {echo.output}
        </pre>
      ) : (
        <div className="px-3.5 py-2.5 text-[12px] text-muted">
          {t('herdr.slashEcho.emptyOutput')}
        </div>
      )}
    </section>
  )
}
