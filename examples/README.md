# Examples

- [sdk/](sdk/): embedding Vela with `createRuntime()`: a minimal session, events, concurrent sessions, persistent SQLite storage, and image handling.
- [daemon-client.ts](daemon-client.ts): connecting to a resident `vela daemon` over IPC with `connectRuntime()`.
- [extensions/](extensions/): one small extension per extension API (`@glows777/vela/extension-api`): tools, commands, prompt sections, tool call and result hooks, providers and channels.
- [skills/intelligent-ui/SKILL.md](skills/intelligent-ui/SKILL.md): canonical cross-engine skill (`intelligent-ui`) teaching Vela, Claude Code, Codex, Pi, and Antigravity how to author full-message streaming Intelligent UI MDX views directly in Markdown.

The SDK examples run offline, with the scripted faux model or `VELA_MODEL=mock`. The extension examples load offline with `VELA_MODEL=mock`, but the demo model doesn't call their tools; use a real model to see the model use them. `local-provider.ts` also needs an [Ollama](https://ollama.com) server. Run the examples from the repository root, for example `bun examples/sdk/01-minimal.ts`.
