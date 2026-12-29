/** Vela Paper & Ink motion tokens: brisk start, critically damped settle, zero overshoot. */
export const velaMotion = {
  duration: {
    instant: 0.1,
    micro: 0.12,
    exit: 0.13,
    fast: 0.16,
    dialog: 0.19,
    quick: 0.2,
    base: 0.28,
  },
  ease: {
    out: [0.16, 1, 0.3, 1] as const,
    /** AppKit-like ease for disclosure, list insertion, and panel slides. */
    standard: [0.32, 0.72, 0, 1] as const,
    calm: [0.22, 1, 0.36, 1] as const,
    inOut: [0.65, 0, 0.35, 1] as const,
  },
  spring: {
    /** Presses, thumbs, chevrons, small icon pops, command highlight. */
    snappy: { type: 'spring', visualDuration: 0.18, bounce: 0 } as const,
    /** Shared-element pill slides (`layoutId`). */
    morph: { type: 'spring', visualDuration: 0.22, bounce: 0 } as const,
    /** Dialogs, sheets, drawers, palette entrance. */
    smooth: { type: 'spring', visualDuration: 0.24, bounce: 0 } as const,
  },
  instant: { duration: 0 } as const,
  exitFallbackMs: (seconds: number) => Math.round(seconds * 1000) + 80,
} as const

/** Restrained GPU enter/exit props (`opacity` + `x`/`y`, resetting `pointerEvents` on re-enter). */
export function velaFadeSlide(
  reduced: boolean,
  options?: {
    x?: number
    y?: number
    exitX?: number
    exitY?: number
    duration?: number
    exitDuration?: number
    ease?: readonly [number, number, number, number]
    animateEnter?: boolean
    /** Set `true` only on direct `<AnimatePresence>` children that animate out. */
    withExit?: boolean
    /** Defaults to `withExit`. Set `false` for non-interactive overlays (`pointer-events-none`). */
    pointerEvents?: boolean
  },
) {
  const animateEnter = options?.animateEnter ?? true
  const withExit = options?.withExit ?? false
  const managePointerEvents = options?.pointerEvents ?? withExit
  const x = options?.x ?? 0
  const y = options?.y ?? 0
  const exitX = options?.exitX ?? x
  const exitY = options?.exitY ?? y
  const duration = options?.duration ?? velaMotion.duration.fast
  const exitDuration = options?.exitDuration ?? velaMotion.duration.micro
  const ease = options?.ease ?? velaMotion.ease.out
  return {
    initial:
      reduced || !animateEnter
        ? (false as const)
        : { opacity: 0, ...(x ? { x } : {}), ...(y ? { y } : {}) },
    animate: {
      opacity: 1,
      ...(x ? { x: 0 } : {}),
      ...(y ? { y: 0 } : {}),
      ...(managePointerEvents ? { pointerEvents: 'auto' as const } : {}),
    },
    ...(withExit
      ? {
          exit: reduced
            ? {
                opacity: 0,
                ...(managePointerEvents
                  ? { pointerEvents: 'none' as const }
                  : {}),
                transition: velaMotion.instant,
              }
            : {
                opacity: 0,
                ...(exitX ? { x: exitX } : {}),
                ...(exitY ? { y: exitY } : {}),
                ...(managePointerEvents
                  ? { pointerEvents: 'none' as const }
                  : {}),
                transition: {
                  duration: exitDuration,
                  ease: velaMotion.ease.standard,
                },
              },
        }
      : {}),
    transition: reduced ? velaMotion.instant : { duration, ease },
  }
}
