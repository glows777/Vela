/** Tailwind class map for `image-preview.tsx`. */
const PREVIEW_CORE =
  'group/img-preview max-w-full overflow-hidden border border-hairline rounded-[var(--vela-radius-md)] bg-fill-quiet text-muted whitespace-normal text-[length:var(--vela-text-sm)] text-center [&_small]:absolute [&_small]:left-1 [&_small]:bottom-1 [&_small]:pointer-events-none [&_small]:py-[2px] [&_small]:px-[5px] [&_small]:rounded-[var(--vela-radius-sm)] [&_small]:bg-fill-quiet [&_[role=status]_button]:text-teal [&_[role=status]_button]:border-0 [&_[role=status]_button]:rounded-[var(--vela-radius-md)] [&_[role=status]_button]:bg-fill-quiet'

export const styles = {
  preview: `relative inline-grid place-items-center align-top ${PREVIEW_CORE}`,
  previewBlock: `relative grid place-items-center my-2 ${PREVIEW_CORE}`,
  previewButton:
    'absolute inset-0 p-0 border-0 bg-transparent [&_img]:block [&_img]:size-full [&_img]:object-contain focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-teal focus-visible:outline-offset-[-3px]',
  annotatePill:
    'invisible opacity-0 group-hover/img-preview:visible group-hover/img-preview:opacity-100 group-focus-within/img-preview:visible group-focus-within/img-preview:opacity-100 focus-visible:visible focus-visible:opacity-100 absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1 h-[24px] px-2 rounded-[var(--vela-radius-pill)] border border-paper-edge bg-paper/92 text-ink text-[11px] font-medium leading-none shadow-tab backdrop-blur-sm hc:backdrop-blur-none cursor-default select-none transition-[opacity,background-color] duration-micro ease-standard hover:bg-paper focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1 after:content-[attr(data-annotate-label)]',
  external:
    'inline-flex flex-wrap items-center gap-1.5 [&_button]:text-teal [&_button]:border-0 [&_button]:rounded-[var(--vela-radius-md)] [&_button]:bg-fill-quiet',
  inlineLink:
    'inline p-0 border-0 bg-transparent text-teal [font:inherit] leading-[inherit] [text-align:inherit] align-baseline cursor-pointer rounded-[3px] hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-focus-ring focus-visible:outline-offset-2',
  localLink: 'inline-flex flex-col items-start gap-1 max-w-full align-top',
  localLinkCaption:
    'max-w-[280px] truncate text-[11.5px] leading-[1.35] text-muted select-text',
  localLinkStrip: 'flex flex-wrap items-start gap-2.5 mt-1.5 mb-[0.65em]',
  proseWithStrip: '!mb-1.5',
  standaloneMediaRow: 'flex flex-wrap items-start gap-2.5',
  viewer:
    'w-[min(1120px,calc(100vw-48px))] h-[min(82vh,820px)] overflow-hidden',
  viewerStatus:
    'flex flex-1 min-h-0 items-center justify-center text-[length:var(--vela-text-sm)] text-muted',
  full: 'block max-w-none max-h-none select-none',
} as const
