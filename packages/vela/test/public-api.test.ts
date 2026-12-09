import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { apiReports } from '../../../scripts/api-report.ts'

test('vela public entries match the API snapshot', async () => {
  const directory = join(import.meta.dir, '../api')
  const reports = apiReports('vela')
  expect(
    readdirSync(directory)
      .filter((name) => name.startsWith('public-api') && name.endsWith('.txt'))
      .sort(),
  ).toEqual([...reports.keys()].sort())
  for (const [name, report] of reports)
    expect(report).toBe(await Bun.file(join(directory, name)).text())
}, 60000)
