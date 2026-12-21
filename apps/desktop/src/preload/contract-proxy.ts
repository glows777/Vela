import { ipcRenderer } from 'electron'

/**
 * Creates a typed IPC invoker bound to a single fixed request channel for static
 * `contextBridge` method tables. Never expose the returned invoker directly to
 * the renderer; wrap each static method explicitly.
 */
export function createContractInvoker<TRequest>(channel: string) {
  return <TResult>(request: TRequest): Promise<TResult> =>
    ipcRenderer.invoke(channel, request) as Promise<TResult>
}
