import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

export interface DevSession {
  electronPath: string
  devServerUrl: string
  close: () => Promise<void>
}

/**
 * Starts one Node-hosted Vite renderer dev server and builds all Forge development targets
 * (`main`, `cli`, `update`, `daemon`, `preload`) once into `.vite/build/`.
 * Running the Vite plugin under Node matches `electron-forge` (`builtinModules` excludes Bun
 * extras like `ws`), while reusing one build + server eliminates 13 redundant rebuilds across
 * `verify.ts` and `quit-journey.ts`.
 */
export async function startDevSession(root: string): Promise<DevSession> {
  const worker = resolve(import.meta.dir, 'dev-session-worker.mjs')
  const child = spawn('node', [worker, root], {
    cwd: root,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const closed = new Promise<void>((done) => {
    child.once('close', () => done())
  })

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
      }, 5_000)
      await closed
      clearTimeout(timer)
    }
  }

  let stdout = ''
  let stderr = ''
  const ready = await new Promise<{
    electronPath: string
    devServerUrl: string
  }>((accept, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out starting shared Desktop Vite dev session\n${stdout}\n${stderr}`,
        ),
      )
    }, 60_000)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      const line = stdout
        .split('\n')
        .find((entry) => entry.startsWith('READY '))
      if (line) {
        clearTimeout(timer)
        try {
          accept(
            JSON.parse(line.slice('READY '.length)) as {
              electronPath: string
              devServerUrl: string
            },
          )
        } catch (error) {
          reject(error)
        }
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(
        new Error(
          `Desktop Vite dev session worker exited (${signal ?? code})\n${stdout}\n${stderr}`,
        ),
      )
    })
  }).catch(async (error) => {
    await close()
    throw error
  })

  return {
    electronPath: ready.electronPath,
    devServerUrl: ready.devServerUrl,
    close,
  }
}
