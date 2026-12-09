import { type RefObject, useEffect, useRef } from 'react'

/**
 * Switching pages settles in with a short fade of the content pane (the frame's second
 * child; the sidebar stays put). Native apps cut between views, so this stays at 160ms
 * of opacity only and is skipped under reduced motion.
 */
export function useViewFade(
  frame: RefObject<HTMLElement | null>,
  view: { name: string; projectId?: string; workspaceCwd?: string },
  centerSessionId: string | undefined,
): void {
  const viewKey = [
    view.name,
    view.projectId ?? '',
    view.workspaceCwd ?? '',
    centerSessionId ?? '',
  ].join('|')
  const shown = useRef(viewKey)
  useEffect(() => {
    if (shown.current === viewKey) return
    shown.current = viewKey
    const pane = frame.current?.children[1]
    if (!pane || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    pane.animate([{ opacity: 0.35 }, { opacity: 1 }], {
      duration: 160,
      easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
    })
  }, [frame, viewKey])
}
