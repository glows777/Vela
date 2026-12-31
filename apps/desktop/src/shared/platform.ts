/**
 * Shared browser/renderer platform detection helper.
 */

/** Returns true when running in a macOS browser/Electron renderer environment. */
export function isMacPlatform(): boolean {
  return (
    typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
  )
}
