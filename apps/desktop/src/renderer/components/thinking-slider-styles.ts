/** Tailwind class map for `thinking-slider.tsx`. */
export const styles = {
  heading:
    'flex items-center justify-between mt-2 mb-0.5 px-0.5 text-[11px] font-medium tracking-[0.01em] text-subtle',
  valueWrap:
    'relative inline-flex min-w-[44px] justify-end overflow-hidden text-[length:var(--vela-text-xs)] font-semibold text-ink tabular-nums',
  fixed:
    'flex justify-between m-1 text-[length:var(--vela-text-xs)] text-muted',
  slider: 'vela-thinking-slider',
  trackWrap: 'vela-thinking-track-wrap',
  rail: 'vela-thinking-rail',
  fill: 'vela-thinking-fill',
  dots: 'vela-thinking-dots',
  dot: 'vela-thinking-dot',
  thumb: 'vela-thinking-thumb',
  stops: 'vela-thinking-stops',
} as const
