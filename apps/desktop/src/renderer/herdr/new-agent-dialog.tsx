/**
 * Warm 520px dialog for launching a new local or remote agent through `herdr-core`.
 * Passes built-in engines or configured templates to `window.vela.herdr.run` (`keep: true`);
 * Codex automatically receives `--no-daemon` in `main/herdr/model.ts`.
 */

import { useEffect, useMemo, useState } from 'react'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/new-project-styles.ts'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import { getHerdrBridge } from './herdr-store.ts'

export type NewAgentPrefill = {
  machine?: string | null
  cwd?: string
  agent?: string
  firstMessage?: string
}

const LOCAL_MACHINE_VALUE = '__local__'
const TEMPLATE_PREFIX = 'template:'

const BUILTIN_AGENTS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'claude', label: 'Claude Code (claude)' },
  { value: 'agy', label: 'Antigravity (agy)' },
  { value: 'codex', label: 'Codex (codex)' },
  { value: 'pi', label: 'pi' },
  { value: 'vela', label: 'Vela CLI (vela)' },
  { value: 'zsh', label: 'Terminal shell (zsh)' },
]

const textareaClass =
  'box-border w-full min-h-[78px] resize-y py-[8px] px-[10px] border border-line rounded-control bg-paper text-ink text-[length:var(--vela-text-sm)] leading-[1.45] placeholder:text-subtle focus:outline-none focus:border-teal'

const DOUBLE_DASH_PROMPT_AGENTS = new Set(['claude', 'codex', 'pi'])

export function buildHerdrRunInput({
  machine,
  agent,
  folder,
  name,
  firstMessage,
}: {
  machine: string
  agent: string
  folder: string
  name: string
  firstMessage: string
}): HerdrRunInput {
  const isTemplate = agent.startsWith(TEMPLATE_PREFIX)
  const command = isTemplate ? agent.slice(TEMPLATE_PREFIX.length) : agent
  const trimmedMsg = firstMessage.trim()
  let argv: string[]
  if (command === 'zsh' || !trimmedMsg) {
    argv = [command]
  } else if (isTemplate) {
    argv = [command, trimmedMsg]
  } else if (command === 'agy') {
    argv = ['agy', `--prompt-interactive=${trimmedMsg}`]
  } else if (DOUBLE_DASH_PROMPT_AGENTS.has(command)) {
    argv = [command, '--', trimmedMsg]
  } else {
    argv = [command, trimmedMsg]
  }
  const trimmedFolder = folder.trim()
  const trimmedName = name.trim()
  return {
    argv,
    keep: true,
    ...(machine && machine !== LOCAL_MACHINE_VALUE ? { on: machine } : {}),
    ...(trimmedFolder ? { cwd: trimmedFolder } : {}),
    ...(trimmedName ? { name: trimmedName } : {}),
  }
}

export function NewAgentDialog({
  open,
  snapshot,
  prefill,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  snapshot: HerdrSnapshot
  prefill?: NewAgentPrefill
  onOpenChange: (open: boolean) => void
  onCreated: (terminal: HerdrTerminal, firstMessage?: string) => void
}) {
  const [machine, setMachine] = useState(LOCAL_MACHINE_VALUE)
  const [agent, setAgent] = useState('claude')
  const [folder, setFolder] = useState('')
  const [name, setName] = useState('')
  const [firstMessage, setFirstMessage] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setMachine(prefill?.machine ?? LOCAL_MACHINE_VALUE)
    setAgent(prefill?.agent ?? 'claude')
    setFolder(prefill?.cwd ?? '')
    setName('')
    setFirstMessage(prefill?.firstMessage ?? '')
    setPending(false)
    setError('')
  }, [open, prefill])

  const machineOptions = useMemo(() => {
    const connectedRemotes = snapshot.machines
      .filter((m) => m.state === 'connected')
      .map((m) => ({
        value: m.name,
        label: m.host && m.host !== m.name ? `${m.name} (${m.host})` : m.name,
      }))
    const extras =
      machine !== LOCAL_MACHINE_VALUE &&
      !connectedRemotes.some((m) => m.value === machine)
        ? [{ value: machine, label: machine }]
        : []
    return [
      { value: LOCAL_MACHINE_VALUE, label: 'This computer' },
      ...connectedRemotes,
      ...extras,
    ]
  }, [snapshot.machines, machine])

  const agentOptions = useMemo(() => {
    const validTemplates = snapshot.templates
      .filter((tpl) => !tpl.error && tpl.name.trim().length > 0)
      .map((tpl) => ({
        value: `${TEMPLATE_PREFIX}${tpl.name}`,
        label: tpl.description
          ? `${tpl.name} · ${tpl.description}`
          : `${tpl.name} (template)`,
      }))
    return [
      ...BUILTIN_AGENTS.map((item) => ({
        ...item,
        icon: <AgentIcon engine={item.value} size={14} />,
      })),
      ...validTemplates,
    ]
  }, [snapshot.templates])

  const isLocal = machine === LOCAL_MACHINE_VALUE
  const isShell = agent === 'zsh'
  const connected = snapshot.connection === 'connected'

  const handleChooseFolder = async () => {
    try {
      const picked = await vela.chooseFolder()
      if (picked) setFolder(picked)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const handleSubmit = async () => {
    if (pending || !connected) return
    const bridge = getHerdrBridge()
    if (!bridge) {
      setError('Herdr bridge is unavailable in this environment.')
      return
    }
    setPending(true)
    setError('')
    try {
      const trimmedFirstMessage = isShell ? '' : firstMessage.trim()
      const input = buildHerdrRunInput({
        machine,
        agent,
        folder,
        name,
        firstMessage: trimmedFirstMessage,
      })
      const created = await bridge.run(input)
      onOpenChange(false)
      onCreated(created, trimmedFirstMessage || undefined)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New agent"
        description="Start a local or remote agent chat via herdr-core."
        className="w-[min(520px,calc(100vw-32px))]"
      >
        <form
          className={formStyles.form}
          onSubmit={(event) => {
            event.preventDefault()
            void handleSubmit()
          }}
        >
          <Field label="Machine" htmlFor="new-agent-machine">
            <Select
              id="new-agent-machine"
              label="Machine"
              value={machine}
              options={machineOptions}
              onChange={setMachine}
            />
          </Field>

          <Field label="Agent / Template" htmlFor="new-agent-engine">
            <Select
              id="new-agent-engine"
              label="Agent / Template"
              value={agent}
              options={agentOptions}
              onChange={setAgent}
            />
          </Field>

          <Field
            label="Folder"
            htmlFor="new-agent-folder"
            note={
              isLocal
                ? 'Optional. Leave blank to start in the default folder.'
                : 'Optional remote path. Defaults to that machine’s home directory.'
            }
          >
            <div className={formStyles.row}>
              <Input
                id="new-agent-folder"
                className={formStyles.grow}
                value={folder}
                onChange={(event) => setFolder(event.target.value)}
                placeholder={isLocal ? '/path/to/repo' : '/srv/app'}
                autoComplete="off"
                spellCheck={false}
              />
              {isLocal ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => void handleChooseFolder()}
                >
                  Choose folder
                </Button>
              ) : null}
            </div>
          </Field>

          <Field
            label="Name"
            htmlFor="new-agent-name"
            note="Optional unique label (a-z, 0-9, -, _)."
          >
            <Input
              id="new-agent-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. review-pr"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>

          {!isShell ? (
            <Field
              label="First message"
              htmlFor="new-agent-message"
              note="Optional initial task delivered as soon as the agent is ready."
            >
              <textarea
                id="new-agent-message"
                className={textareaClass}
                value={firstMessage}
                onChange={(event) => setFirstMessage(event.target.value)}
                placeholder="Ask the agent what to work on…"
              />
            </Field>
          ) : null}

          {error ? (
            <p className={formStyles.error} role="alert">
              {error}
            </p>
          ) : null}

          <footer className={formStyles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              loading={pending}
              disabled={pending || !connected}
            >
              Launch agent
            </Button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  )
}
