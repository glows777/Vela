import { selectEnvironment } from '../shared/environment.ts'
import { errorMessage } from './error.ts'
import { updateBindings } from './update-bindings.ts'
import { installUpdate } from './update-install.ts'

// No inherited terminal descriptors. Losing the IPC observer must not cancel the transaction.
const [id, from, target, digest] = process.argv.slice(2)
if (!process.send || !id || !from || !target || !digest)
  throw new Error('Start this worker with vela update.')
try {
  if (selectEnvironment(process.env).name !== 'Vela')
    throw Error('Release updates require an installed CLI.')
  const bindings = await updateBindings()
  if (process.connected) process.send({ ready: true }, () => {})
  const status = await installUpdate(bindings, id, from, target, digest)
  if (process.connected) process.send({ status })
} catch (error) {
  if (process.connected) process.send({ error: errorMessage(error) })
  process.exitCode = 1
}
