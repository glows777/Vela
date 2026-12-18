export const styles = {
  app: 'grid grid-cols-[var(--vela-sidebar-width)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] h-dvh overflow-hidden bg-canvas text-ink transition-[grid-template-columns] duration-[280ms] ease-standard data-[sidebar-collapsed=true]:grid-cols-[0_minmax(0,1fr)] data-[sidebar-resizing=true]:transition-none [@media(width<=900px)]:[--vela-sidebar-width:220px] motion-reduce:transition-none [:root.theme-switching_&]:transition-none',
  main: 'flex flex-col min-w-0 min-h-0 bg-canvas',
  content: 'flex flex-1 min-h-0 min-w-0',
  hint: 'max-w-[45ch] mx-auto text-muted text-[length:var(--vela-text-sm)]',
  hostError:
    'grid gap-[var(--vela-space-4)] place-content-center min-h-dvh p-[var(--vela-space-8)] bg-canvas text-ink text-center',
} as const
