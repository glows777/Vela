import { AppWindow, Crop, X } from 'lucide-react'
import type { ScreenWindowSummary } from '../../shared/screen-protocol.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { toSafeWindowIconDataUrl } from './window-icon.ts'

export function RemoteScreenWindowList({
  windows,
  croppedWindowId,
  onFocusWindow,
  onToggleCropWindow,
  onCloseWindow,
}: {
  windows: readonly ScreenWindowSummary[]
  croppedWindowId: number | null
  onFocusWindow: (windowId: number) => void
  onToggleCropWindow: (windowId: number, isCropped: boolean) => void
  onCloseWindow: (windowId: number) => void
}) {
  const { t } = useI18n()

  if (windows.length === 0) {
    return (
      <p className="m-0 px-2 py-4 text-center text-[12px] text-subtle">
        {t('projects.remoteScreen.windowsEmpty')}
      </p>
    )
  }

  return (
    <>
      {windows.map((win) => {
        const isCropped = croppedWindowId === win.id
        const label = win.title || win.app
        const iconUrl = toSafeWindowIconDataUrl(win.icon)
        return (
          <div
            key={win.id}
            className={cn(
              'group flex items-center gap-1.5 rounded-[7px] px-2 py-1.5 text-[12px] hover:bg-fill-quiet',
              isCropped && 'bg-nav-selected text-on-nav-selected',
            )}
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 border-0 bg-transparent p-0 text-left text-inherit cursor-default"
              aria-label={t('projects.remoteScreen.windowsFocusAria', {
                title: label,
              })}
              onClick={() => onFocusWindow(win.id)}
            >
              {iconUrl ? (
                <img
                  src={iconUrl}
                  alt=""
                  width={20}
                  height={20}
                  decoding="async"
                  draggable={false}
                  className="size-5 flex-none rounded-[4px] object-contain"
                  data-remote-screen-window-icon={win.id}
                />
              ) : (
                <span
                  className={cn(
                    'grid size-5 flex-none place-items-center rounded-[4px]',
                    isCropped
                      ? 'bg-on-nav-selected/15 text-on-nav-selected'
                      : 'bg-fill-quiet text-subtle',
                  )}
                  data-remote-screen-window-fallback={win.id}
                  aria-hidden="true"
                >
                  <AppWindow size={12} />
                </span>
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="w-full truncate font-medium">{win.app}</span>
                {win.title ? (
                  <span
                    className={cn(
                      'w-full truncate text-[11px]',
                      isCropped ? 'text-on-nav-selected-hint' : 'text-subtle',
                    )}
                  >
                    {win.title}
                  </span>
                ) : null}
              </span>
            </button>
            <button
              type="button"
              className="grid size-6 flex-none place-items-center rounded-[5px] border-0 bg-transparent text-subtle hover:bg-sidebar-selected hover:text-ink cursor-default"
              aria-label={t('projects.remoteScreen.windowsCropAria', {
                title: label,
              })}
              title={t('projects.remoteScreen.windowsCropAria', {
                title: label,
              })}
              onClick={() => onToggleCropWindow(win.id, isCropped)}
            >
              <Crop size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="grid size-6 flex-none place-items-center rounded-[5px] border-0 bg-transparent text-subtle hover:bg-accent-soft hover:text-accent-ink cursor-default"
              aria-label={t('projects.remoteScreen.windowsCloseAria', {
                title: label,
              })}
              title={t('projects.remoteScreen.windowsCloseAria', {
                title: label,
              })}
              onClick={() => onCloseWindow(win.id)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </>
  )
}
