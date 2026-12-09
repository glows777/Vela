/** Vela v0.10.0 motion constants: crisp 120–200ms macOS ease-out curves. */
export const velaMotion = {
  duration: {
    micro: 0.12,
    fast: 0.16,
    dialog: 0.19,
    quick: 0.2,
    base: 0.3,
  },
  ease: {
    out: [0.16, 1, 0.3, 1] as const,
    snap: [0.2, 1.5, 0.35, 1] as const,
    /** AppKit-like ease for disclosure, list insertion, and panel slides. */
    standard: [0.32, 0.72, 0, 1] as const,
  },
} as const
