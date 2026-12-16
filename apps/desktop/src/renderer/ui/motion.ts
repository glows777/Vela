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
