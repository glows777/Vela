import { readFileSync, writeFileSync } from 'node:fs'

interface VerifyFixturesPayload {
  nextContextMenuLabel?: unknown
  nextOpenDialogPaths?: unknown
}

function readAndConsumeFixture<T>(
  key: keyof VerifyFixturesPayload,
  parse: (value: unknown) => T | null,
): T | null {
  const filePath = process.env.VELA_DESKTOP_VERIFY_FIXTURES_FILE?.trim()
  if (!filePath) return null
  let parsed: VerifyFixturesPayload
  try {
    const raw = readFileSync(filePath, 'utf8')
    const data: unknown = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    parsed = data as VerifyFixturesPayload
  } catch {
    return null
  }
  const value = parse(parsed[key])
  if (value === null) return null
  delete parsed[key]
  try {
    writeFileSync(filePath, JSON.stringify(parsed))
  } catch {
    // Best-effort cleanup so verification fixture reads remain non-blocking.
  }
  return value
}

/** Reads and consumes a scripted context menu label when desktop verification is active. */
export function consumeVerifyContextMenuLabel(): string | null {
  return readAndConsumeFixture('nextContextMenuLabel', (value) =>
    typeof value === 'string' && value.length > 0 ? value : null,
  )
}

/** Reads and consumes scripted open-dialog file/folder paths when desktop verification is active. */
export function consumeVerifyOpenDialogPaths(): string[] | null {
  return readAndConsumeFixture('nextOpenDialogPaths', (value) =>
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
      ? value
      : null,
  )
}
