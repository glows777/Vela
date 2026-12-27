# Docker execution environment

This runtime adapter runs Linux containers from a non-root Linux or macOS host and implements Vela's `ExecutionEnv` contract via `EnvironmentRegistry` (`packages/vela/src/runtime/environments.ts`). The workspace build emits `dist/docker/guest.cjs`, bundled inside the installed `@glows777/vela` package. The owner-side factory resolves named entries from the owner's `environments` settings.

First preparation creates or reopens one labeled container per canonical data directory and environment name. It mounts the allocated workspace, a read-only skills directory when the owner names skills, and a read-only proxy directory in restricted mode. It runs as the host's non-root uid:gid, and checks for both `rg` and `fd` before returning an adapter. The owner supplies a local image. The reference Dockerfile (`packages/vela/src/runtime/docker/Dockerfile`) includes the expected tools. Network defaults to `on`. The `off` setting uses Docker's `none` network. Commands run through `DOCKER_HOST` or the default local Linux Docker socket at `unix:///var/run/docker.sock`.

Cleanup closes open readers and stops this adapter's command groups. The named container and result files survive adapter cleanup. A change to the image, network, restricted allowlist, or user requires explicit owner recreation of the labeled container. Recreating it preserves the bind-mounted workspace and discards container-local files.

The Linux guest tags each command with a unique `VELA_EXEC_ID`. Cleanup signals the command group, then finds remaining processes that inherited the tag, including workers in separate sessions. If a guest or Docker client stalls during cancellation or teardown, Vela bounds the wait and force-closes the local `docker exec` connection. In that case the host cannot confirm guest cleanup.

The first resolve records the sandbox instance for the session. When Vela observes a replacement instance for the same environment, it refreshes the session's workspace resource snapshot and reconciles its stale background jobs. If removing the container closes a background command before the next turn, the job is marked interrupted. The reset notice covers those jobs without a separate failure notification. The model receives an `environment_reset` message before its next request, including when a tool discovers the replacement mid-turn. The workspace survives. Packages installed outside `/workspace`, files under `/tmp` (including historical `~/.vela/uploads/<sessionId>` uploads and tool spill logs), and background processes belonged to the previous container. The notice lives in conversation history so the reset itself preserves the system prompt prefix.

On macOS the engine must already serve the configured socket and share the owner-allocated workspace. Files written there must be owned by the host user and writable from both sides. The group reported on the Mac can differ from the group seen in the Linux container.

### Self-managed drivers and managed worktrees

- **Self-managed custom drivers are mutually excluded**: Custom `AgentDriver` implementations declaring `executionEnv: 'self'` manage their own host-side tool execution and cannot run in a Docker environment. Starting or configuring one on a Docker-bound project or session fails loudly; choose the built-in `vela` driver or a `local` workspace instead. (Legacy built-in headless external drivers `claude-code`, `codex`, and `pi` were retired from `@glows777/vela`.)
- **Managed Git worktrees**: For Git projects bound to a Docker environment, Vela verifies that both the main checkout and its canonical Git common dir live under `/workspace`, then allocates managed worktrees at `/workspace/.worktrees/<repo>/<slug>-<6hex>` inside the container so `.git` pointers stay reachable across the bind mount. Hydration (`.worktreeinclude`, `sharedDirectories`, and approved `worktreeSetup`) executes inside the container. See [Managed worktree settings](settings.md#managed-worktree-settings).

### Owner environment reference

Define host capabilities in the owner's `~/.vela/config.json`. Each named environment selects what its sessions can use. This example shares a build mode and region, a proxied GitHub credential, one skill bundle, one host MCP server and two prompt templates. Docker is the default environment type.

```json
{
  "mcpServers": {
    "docs": { "url": "https://docs.example.com/mcp" }
  },
  "environments": {
    "build": {
      "type": "docker",
      "image": "vela-base:local",
      "network": "on",
      "env": { "BUILD_MODE": "test", "REGION": "$BUILD_REGION" },
      "credentials": {
        "GH_TOKEN": { "value": "$GH_TOKEN", "origins": ["https://api.github.com"] }
      },
      "skills": ["review"],
      "mcp": ["docs"],
      "prompts": ["plan", "release-notes"]
    }
  }
}
```

Owner SDK and authenticated daemon clients can call `runtime.environments.save(name, definition)` to replace an open container with the updated settings while the runtime stays online. To recreate it with the current settings, call `runtime.environments.restart(name)`. The next use opens a fresh instance. If the selected environment has active runs or background jobs, both operations refuse replacement. Pass `{ force: true }` as the final argument to stop those runs and interrupt those jobs. Other environments keep running.

Recreating the container preserves `/workspace` and resets container-local state. Existing sessions receive the `environment_reset` notice described above when they next observe the new instance.

### Container environment variables

Use shell variable names and string values. An entire `$HOST_VAR` value requests a single host lookup. A missing variable prevents opening the environment, and an explicitly empty value is passed through. Container processes and Docker inspection can read these values. Use `credentials` for secrets. An `env` key cannot reuse a guest credential name or reference a host variable used by a credential. Vela reserves `HOME`, `TMPDIR`, and the HTTP, HTTPS, FTP, ALL and NO proxy variables (including lowercase forms).

### Sharing owner skills

Set `"skills": ["review", "release-notes"]` in the owner's `environments.<name>` entry. Vela looks up each name in `<agentDir>/skills/<name>/SKILL.md` and copies its bundle into a read-only Docker mount at `/vela/skills/<name>`. Both the model's skill listing and `/skill:<name>` use the guest path. Trusted workspace skills are discovered independently of the owner list. Both the listing and slash expansion use the workspace definition when names match.

Omitting `skills` or setting `"skills": []` disables owner skill sharing and leaves `/vela/skills` unmounted. Trusted workspace skills remain available in both cases. Only the owner environment configuration can select host bundles for sharing. Use lowercase letters, digits and single interior hyphens, up to 64 characters per name.

Vela skips `.git` and `node_modules`, preserves executable helpers and rejects links leaving a bundle. Selected host bundles together may contain up to 1,024 files and 16 MiB. On refresh, Vela compares SHA-256 digests and republishes changed or damaged bundles. It stages the complete replacement outside the mount and uses atomic directory exchange when available. Otherwise, Node moves the previous directory aside, installs the replacement and restores the previous directory if installation fails. During the two renames the skill path can briefly be absent.

### Sharing owner MCP servers

`environments.<name>.mcp` selects exact names from `mcpServers` in the owner's `config.json`. Names accept ASCII letters, digits, `_` and `-`. An omitted or empty list attaches zero servers. With `network` set to `on` or `restricted`, Vela connects to the selected servers on the host. A stdio server starts in the owner directory (`agentDir`) by default and resolves its configured `cwd` relative to that directory. Under `restricted`, guest egress follows `allow`. Each selected host server has the capabilities of its host configuration.

With `network` set to `off`, Vela skips all configured MCP connections, including stdio, and logs an `[mcp]` notice when the owner selected servers. Vela ignores `mcpServers` from the non-local workspace's `.vela/config.json` even when trusted. A workspace therefore cannot start a host process, select a host endpoint or override an owner server through MCP configuration.

### Sharing owner prompt templates

`environments.<name>.prompts` selects command names. For example, `"prompts": ["plan"]` makes `/plan release` expand `<agentDir>/prompts/plan.md` with `release` as its argument. The host reads the template as text and adds the expansion to the user message. The resolved file must stay inside the owner's prompts directory. Use individual names without wildcards, path separators, `..`, whitespace or NUL. An omitted or empty list shares zero owner template files.

Trusted workspace templates are discovered independently, including `.vela/prompts/*.md`. A workspace template takes precedence over a same-named owner template. Explicit SDK `promptTemplates` supply the host template list when provided. The owner's `~/.vela/AGENTS.md` stays outside a non-local session's default context.

### Host credentials with networking on

Add credentials only to the owner's environment settings, not a project's settings:

```json
{
  "environments": {
    "release-test": {
      "image": "vela-base:local",
      "network": "on",
      "credentials": {
        "GH_TOKEN": {
          "value": "$GH_TOKEN",
          "origins": ["https://github.com", "https://api.github.com"]
        }
      }
    }
  }
}
```

Set the referenced variable on the Vela host and use a fine-grained token limited to the repositories and operations you need. The host needs OpenSSL. Vela gives Docker commands a placeholder, not the original credential. Its host-side HTTPS proxy substitutes the value only in a supported Authorization header for an exact configured origin; Git HTTPS gets a helper for the GitHub origin. A missing host value or invalid origin fails before the environment opens. This setting cannot be combined with `network: off`.

`network: on` does not restrict egress. A container-local HTTPS router sends configured origins to the host credential proxy and opens ordinary HTTPS connections from the container itself. The guest keeps its existing trust roots and adds Vela's public CA for the credential proxy. Tools that ignore the proxy may connect directly, but they only receive the placeholder so authentication fails if they send it. The host credential proxy is not a general HTTPS proxy and only accepts configured origins. No project or chat input can enable the credential settings.

### Restricted HTTPS egress on Linux

For a named environment in the owner settings, set `"network": "restricted"` and supply a non-empty `"allow": ["github.com", "api.github.com"]`. Use exact DNS names, not IP addresses, wildcards, paths, or ports. Do not supply `allow` with `on` or `off`. Credentials are optional; every configured credential origin must be on the allowlist.

This mode uses Docker's `none` network and a dedicated read-only Unix socket directory. Only approved HTTPS requests through the proxy can leave the container. Clients must honor the standard HTTPS proxy and CA settings; direct connections, plain HTTP, SSH, and other ports are not supported. An unavailable proxy does not reopen networking. The mode requires a non-root Linux host with the supported local Docker socket, a working Unix socket bind mount, and OpenSSL. macOS does not support this mode. Reopening an unchanged environment keeps its container and workspace; changing the allowlist requires explicit owner recreation.

### Real image tests

The [required integrations job](../CONTRIBUTING.md#required-integrations) runs all real-image cases in `test/e2e/docker-image.test.ts`, `test/e2e/environment-skills.test.ts` and `test/e2e/owner-environment-restart.test.ts` on every `main` push and on PRs affecting Docker, those suites, shared infrastructure or any unclear scope. Only PRs confined to known driver-specific or unrelated paths may omit this gate. CI builds `VELA_TEST_DOCKER_IMAGE` from the reference Dockerfile and `VELA_TEST_DOCKER_VOLUME_IMAGE` from that image with `VOLUME ["/vela-test-volume"]`. The Linux gate requires both images, including rollback of the anonymous volume and both restricted-network cases. Any skipped mandatory case fails the job.

Local development and offline regression may omit the images. After a frozen install, point the two variables at disposable local images with the same tools (including curl) and run `bun run test ./test/e2e/docker-image.test.ts ./test/e2e/environment-skills.test.ts ./test/e2e/owner-environment-restart.test.ts`. The volume case requires the derivative. macOS skips the two Linux-only cases and cannot certify the full gate. The tests use private data directories, remove containers by exact ownership and leave caller-provided images in place. The CI job removes only its own verified tags.
