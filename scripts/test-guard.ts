import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const repo = resolve(import.meta.dir, '..')
const {
  VELA_TEST_ROOT: root,
  VELA_TEST_RUN_ID: id,
  VELA_TEST_PARENT: parent,
} = process.env
if (
  !root ||
  !id ||
  !parent ||
  !existsSync(join(root, 'run.id')) ||
  readFileSync(join(root, 'run.id'), 'utf8') !== id
) {
  // Bun exposes the resolved test file, including when an IDE passes an absolute path.
  const file = relative(repo, Bun.main)
  const command = Bun.$.escape(`./${file}`)
  const prefix = process.cwd() === repo ? '' : `cd ${Bun.$.escape(repo)} && `
  process.stderr.write(
    `Unmanaged bun test. Run ${prefix}bun run test ${command}\n`,
  )
  process.exit(1)
}
