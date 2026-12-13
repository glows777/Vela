import { z } from 'zod'
import { type NativeProbe, withSignal } from '../transport.ts'

const external = new Set([
  'bedrock',
  'vertex',
  'foundry',
  'anthropicAws',
  'anthropicGoogleCloud',
  'mantle',
  'gateway',
])
const keys = new Set([
  'ANTHROPIC_API_KEY',
  'apiKeyHelper',
  '/login managed key',
])
const account = z.object({
  apiProvider: z.string().optional(),
  apiKeySource: z.string().optional(),
  subscriptionType: z.string().nullish(),
  tokenSource: z.string().optional(),
  loggedIn: z.boolean().optional(),
  authMethod: z.string().optional(),
})
function identity(raw: unknown, status = false) {
  const value = account.safeParse(raw).data
  if (!value || (status && value.loggedIn === undefined)) return
  const {
    apiProvider,
    apiKeySource,
    subscriptionType,
    tokenSource,
    authMethod,
  } = value
  if (apiProvider && external.has(apiProvider)) return apiProvider
  if (apiProvider && apiProvider !== 'firstParty') return
  if (
    tokenSource &&
    tokenSource !== 'none' &&
    tokenSource !== 'ANTHROPIC_AUTH_TOKEN'
  )
    return
  if (tokenSource === 'ANTHROPIC_AUTH_TOKEN' || authMethod === 'auth_token')
    return 'bearer'
  if (apiKeySource && keys.has(apiKeySource)) return apiKeySource
  if (
    subscriptionType &&
    /^(claude\s+)?enterprise$/i.test(subscriptionType.trim()) &&
    value.loggedIn !== false
  )
    return 'enterprise'
}

export function credentials(
  options: NativeProbe,
  environment: NodeJS.ProcessEnv,
) {
  const env = { ...environment }
  let expected: string | undefined
  if (options.channel) {
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    delete env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
  }
  function verify(raw: unknown, status = false) {
    if (!options.channel) return
    const current = identity(raw, status)
    if (!current || (expected && expected !== current))
      throw Error(
        'Claude channel credentials are missing, changed or ineligible. Reconnect with an API key, an external provider or Claude Enterprise.',
      )
    expected = current
  }
  async function check() {
    if (!options.channel) return
    const { child } = options.spawn(
      ['auth', 'status', '--json'],
      { ...options.launch, env },
      options.cwd,
      'helper',
    )
    child.stdin.end()
    const status = await withSignal(
      (async () => {
        let text = ''
        for await (const chunk of child.stdout.setEncoding('utf8'))
          text += chunk
        try {
          return JSON.parse(text)
        } catch {
          throw Error(
            'Could not verify Claude channel credentials. Check Claude auth status.',
          )
        }
      })(),
      options.signal,
    )
    verify(status, true)
  }
  function observe(frame: Record<string, unknown>) {
    if (!options.channel) return
    if (frame.account !== undefined) verify(frame.account)
    if (
      frame.type === 'auth_status' ||
      (frame.type === 'system' &&
        frame.subtype === 'init' &&
        expected &&
        keys.has(expected) &&
        frame.apiKeySource !== expected)
    )
      throw Error('Claude channel identity changed. Reconnect the session.')
  }
  return { env, check, observe, verify }
}
