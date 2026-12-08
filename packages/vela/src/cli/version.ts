import { readFileSync } from 'node:fs'

/** Source runs use the CLI workspace. Installed commands use the distribution manifest. */
export function cliVersion(): string {
  const file = new URL(
    import.meta.url.endsWith('.ts')
      ? '../../../../apps/cli/package.json'
      : '../../package.json',
    import.meta.url,
  )
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version
}
