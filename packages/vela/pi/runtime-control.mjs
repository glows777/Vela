// Loaded by pi via --extension for this child generation only.
export default function registerRuntimeControl(pi) {
  const url = process.env.VELA_RUNTIME_CONTROL_URL
  const token = process.env.VELA_RUNTIME_CONTROL_TOKEN
  const guidance = process.env.VELA_RUNTIME_ROLE_GUIDANCE
  delete process.env.VELA_RUNTIME_CONTROL_URL
  delete process.env.VELA_RUNTIME_CONTROL_TOKEN
  delete process.env.VELA_RUNTIME_ROLE_GUIDANCE
  if (!url || !token) throw Error('Missing Vela Runtime Control connection')
  pi.registerMcpServer('vela_runtime', {
    url,
    headers: { Authorization: `Bearer ${token}` },
    toolExposure: { '*': 'direct' },
  })
  if (guidance) {
    pi.on('before_agent_start', (event) => {
      event.systemPromptOptions.sections.vela_runtime = guidance
    })
  }
}
