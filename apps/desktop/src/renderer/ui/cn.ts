import { type ClassValue, clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      radius: ['control', 'inner', 'paper', 'sidebar', 'dialog', 'bubble'],
      shadow: ['sidebar', 'popover', 'dialog', 'paper', 'bash', 'tab'],
      ease: ['vela-out', 'standard', 'calm', 'vela-in-out', 'spring'],
    },
  },
})

/** Joins conditional class names and resolves conflicting Tailwind utilities. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
