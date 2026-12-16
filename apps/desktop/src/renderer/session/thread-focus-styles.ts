/* The page behind steps back (dim + blur) so the enlarged thread reads as a sheet, not a page. */
export const styles = {
  overlay:
    'fixed inset-0 z-40 bg-scrim backdrop-blur-[10px] backdrop-saturate-[0.85]',
  sheet:
    'fixed top-1/2 left-1/2 z-[41] flex flex-col w-[min(880px,calc(100vw-112px))] h-[min(880px,calc(100dvh-96px))] min-w-0 overflow-hidden rounded-dialog bg-canvas text-ink shadow-dialog [translate:-50%_-50%] focus:outline-none',
  srOnly:
    'absolute size-px overflow-hidden [clip-path:inset(50%)] whitespace-nowrap',
} as const
