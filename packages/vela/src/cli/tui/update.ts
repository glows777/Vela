import type { SelectItem } from '@earendil-works/pi-tui'
import { errorMessage } from '../error.ts'
import { runUpdateCommand } from '../update.ts'
import type { InteractiveOptions } from './types.ts'

export function interactiveUpdate(
  host: {
    addNotice(text: string): void
    select: (
      title: string,
      items: SelectItem[],
      selected?: string,
      signal?: AbortSignal,
    ) => Promise<string | undefined>
  },
  signal: AbortSignal,
) {
  const notice = (text: string) => {
    if (!signal.aborted) host.addNotice(text)
  }
  const run = (autoDir?: string) =>
    void runUpdateCommand(
      {
        print: notice,
        confirm: async (question) =>
          (await host.select(
            question,
            [
              { value: 'no', label: 'No' },
              { value: 'yes', label: 'Yes' },
            ],
            'no',
            signal,
          )) === 'yes',
      },
      autoDir !== undefined,
      autoDir,
    ).catch((error) => notice(`Vela update failed: ${errorMessage(error)}`))
  return {
    review: () => run(),
    discover({ agentDir, terminal, noSession, offline }: InteractiveOptions) {
      if (agentDir && !terminal && !noSession && !offline) run(agentDir)
    },
  }
}
