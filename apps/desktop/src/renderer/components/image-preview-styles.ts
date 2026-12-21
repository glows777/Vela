/** Tailwind class map for `image-preview.tsx`. */
export const styles = {
  preview:
    'relative inline-grid place-items-center align-top max-w-full overflow-hidden border border-hairline rounded-[var(--vela-radius-md)] bg-fill-quiet text-muted whitespace-normal text-[length:var(--vela-text-sm)] text-center [&_small]:absolute [&_small]:left-1 [&_small]:bottom-1 [&_small]:pointer-events-none [&_small]:py-[2px] [&_small]:px-[5px] [&_small]:rounded-[var(--vela-radius-sm)] [&_small]:bg-fill-quiet [&_[role=status]_button]:text-teal [&_[role=status]_button]:border-0 [&_[role=status]_button]:rounded-[var(--vela-radius-md)] [&_[role=status]_button]:bg-fill-quiet',
  previewButton:
    'absolute inset-0 p-0 border-0 bg-transparent [&_img]:block [&_img]:size-full [&_img]:object-contain focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-teal focus-visible:outline-offset-[-3px]',
  external:
    'inline-flex flex-wrap items-center gap-1.5 [&_button]:text-teal [&_button]:border-0 [&_button]:rounded-[var(--vela-radius-md)] [&_button]:bg-fill-quiet',
  localLink: 'inline-flex flex-col items-start gap-1 max-w-full my-1 align-top',
  localLinkCaption:
    'max-w-[280px] truncate text-[11.5px] leading-[1.35] text-muted select-text',
  viewer: 'w-[min(1000px,calc(100vw-48px))]',
  full: 'block max-w-full max-h-[75vh] object-contain mx-auto',
} as const
