import { afterEach, expect, test } from 'bun:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { CliSessionClient } from '../../../src/cli/runtime-client.ts'
import { Footer } from '../../../src/cli/tui/footer.ts'
import { memoryCredentialStore } from '../../../src/providers/auth/store.ts'
import type {
  Credential,
  OAuthLogin,
} from '../../../src/providers/auth/types.ts'
import {
  createRuntime,
  type LocalVelaRuntime,
} from '../../../src/runtime-sdk.ts'
import { createFauxModel } from '../../../src/testing/core/faux.ts'

const REF = 'plan/gpt-6.2-sol'

const planLogin: OAuthLogin = {
  name: 'Sign in with a plan',
  isSubscription: true,
  planLabel: 'ChatGPT plan',
  login: async () => ({ type: 'api_key', key: 'k' }),
}

const open: Array<{ runtime: LocalVelaRuntime; client: CliSessionClient }> = []
afterEach(async () => {
  for (const item of open.splice(0)) {
    item.client.dispose()
    await item.runtime.dispose()
  }
})

/** The rendered footer of a session at `medium`, funded by `credential` (undefined for no credential) */
async function render(credential: Credential | undefined): Promise<string> {
  const runtime = createRuntime({
    ephemeral: true,
    defaultModel: REF,
    credentials: memoryCredentialStore(credential ? { plan: credential } : {}),
    providers: {
      plan: {
        models: [{ id: 'gpt-6.2-sol' }],
        oauth: planLogin,
        createModel: () => createFauxModel(),
      },
    },
  })
  await runtime.ready()
  await runtime.sessions.create({ id: 'footer', kind: 'work' })
  const client = new CliSessionClient(runtime, 'footer')
  open.push({ runtime, client })
  await client.refresh()
  const lines = new Footer(runtime.agentDir, () => client).render(120)
  return stripTerminalSequences(lines.join('\n'))
}

test('the footer names the plan paying for a subscription session', async () => {
  const screen = await render({
    type: 'oauth',
    access: 'a',
    refresh: 'r',
    expires: 0,
  })
  expect(screen).toContain(`${REF} · medium · ChatGPT plan`)
})

test('an API key session shows no plan', async () => {
  const screen = await render({ type: 'api_key', key: 'k' })
  expect(screen).toContain(`${REF} · medium`)
  expect(screen).not.toContain('ChatGPT plan')
})
