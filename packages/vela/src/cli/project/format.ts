/**
 * Concise, human-readable text formatters for `vela project` CLI output.
 */

type AnyRecord = Record<string, unknown>

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as AnyRecord)
    : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function formatEngineTarget(target: unknown): string {
  const rec = asRecord(target)
  const engine = str(rec.engine) || 'unknown'
  const details = [str(rec.model), str(rec.effort)].filter(Boolean)
  return details.length > 0 ? `${engine} (${details.join(', ')})` : engine
}

function formatThreadMeta(thread: AnyRecord): string {
  const parts: string[] = []
  const engine = str(thread.engine)
  if (engine) parts.push(engine)
  const machine = str(thread.machine)
  if (machine) parts.push(`on ${machine}`)
  const branch = str(thread.branch)
  if (branch) parts.push(`branch:${branch}`)
  const worktreePath = str(thread.worktreePath) || str(thread.cwd)
  if (worktreePath) parts.push(`wt:${worktreePath}`)
  const pr = asRecord(thread.pr)
  const prNum = num(pr.number)
  if (prNum !== undefined) {
    const prState = str(pr.state)
    parts.push(`PR #${prNum}${prState ? ` (${prState})` : ''}`)
  }
  const todo = asRecord(thread.todo)
  const todoTotal = num(todo.total)
  const todoCompleted = num(todo.completed)
  if (todoTotal !== undefined && todoTotal > 0 && todoCompleted !== undefined) {
    parts.push(`todo:${todoCompleted}/${todoTotal}`)
  }
  if (thread.pinned === true) parts.push('pinned')
  return parts.join(' | ')
}

const INFO_MEMORY_OVERVIEW_LIMIT = 20
const INFO_LIBRARY_OVERVIEW_LIMIT = 20

function formatLibraryNodeLine(node: AnyRecord, depth: number): string {
  const indent = '  '.repeat(depth)
  const kind = str(node.kind)
  const name = str(node.name) || str(node.path)
  if (kind === 'directory') return `${indent}${name}/`
  if (kind === 'linked_folder') {
    const broken =
      node.broken === true
        ? ` [BROKEN: ${str(node.brokenReason) || 'unavailable'}]`
        : ` [linked -> ${str(node.linkedHostPath)}]`
    return `${indent}${name}/ (${str(node.path)})${broken}`
  }
  const size = formatBytes(num(node.sizeBytes) ?? 0)
  const prov: string[] = []
  if (str(node.sourceThreadId)) prov.push(`thread:${str(node.sourceThreadId)}`)
  if (str(node.description)) prov.push(str(node.description))
  const suffix = prov.length > 0 ? ` — ${prov.join(' | ')}` : ''
  return `${indent}${name} (${size}, ${str(node.path)})${suffix}`
}

function appendInfoMemorySummary(
  lines: string[],
  rawMemoryFiles: unknown,
  rawError: unknown,
): void {
  const err = str(rawError).trim()
  if (err) {
    lines.push('')
    lines.push(
      `Memory: unavailable (${err}; run \`vela project memory list\` for details)`,
    )
    return
  }
  if (!Array.isArray(rawMemoryFiles)) return
  const files = rawMemoryFiles.map(asRecord)
  const indexLayers = new Set<string>()
  const topics: AnyRecord[] = []
  for (const file of files) {
    const filename = str(file.filename)
    const kind = str(file.kind)
    const isIndex = kind === 'index' || filename.toUpperCase() === 'MEMORY.MD'
    if (isIndex) {
      indexLayers.add(str(file.layer) || 'project')
    } else if (filename) {
      topics.push(file)
    }
  }
  lines.push('')
  if (topics.length === 0 && indexLayers.size === 0) {
    lines.push('Memory: (none)')
    return
  }
  const indexNote =
    indexLayers.size > 0 ? `, MEMORY.md in ${[...indexLayers].join('+')}` : ''
  lines.push(`Memory (${topics.length} topic(s)${indexNote}):`)
  if (topics.length === 0) {
    lines.push(
      '  (no topic files; run `vela project memory read MEMORY.md` to inspect index)',
    )
    return
  }
  for (const file of topics.slice(0, INFO_MEMORY_OVERVIEW_LIMIT)) {
    const layer = str(file.layer) || 'project'
    const type = str(file.type) ? ` [${str(file.type)}]` : ''
    const name = str(file.name)
    const desc = str(file.description) ? ` — ${str(file.description)}` : ''
    lines.push(
      `  - ${layer}/${str(file.filename)}${type}${name ? `: ${name}` : ''}${desc}`,
    )
  }
  if (topics.length > INFO_MEMORY_OVERVIEW_LIMIT) {
    lines.push(
      `  ... (+${topics.length - INFO_MEMORY_OVERVIEW_LIMIT} more; run \`vela project memory list\`)`,
    )
  }
}

function appendInfoLibrarySummary(
  lines: string[],
  rawLibraryTree: unknown,
  rawError: unknown,
): void {
  const err = str(rawError).trim()
  if (err) {
    lines.push('')
    lines.push(
      `Library overview: unavailable (${err}; run \`vela project library list\` for details)`,
    )
    return
  }
  if (
    !rawLibraryTree ||
    typeof rawLibraryTree !== 'object' ||
    Array.isArray(rawLibraryTree)
  ) {
    return
  }
  const tree = asRecord(rawLibraryTree)
  const totalFiles = num(tree.totalFiles) ?? 0
  const totalFolders = num(tree.totalFolders) ?? 0
  const linkedFolderCount = num(tree.linkedFolderCount) ?? 0
  const brokenLinkedFolders = num(tree.brokenLinkedFolders) ?? 0
  const brokenNote =
    brokenLinkedFolders > 0 ? `, ${brokenLinkedFolders} broken` : ''
  lines.push('')
  lines.push(
    `Library overview (shallow, max depth 1; ${totalFiles} shown file(s), ${totalFolders} folder(s), ${linkedFolderCount} linked folder(s)${brokenNote}):`,
  )
  const roots = asArray(tree.nodes).map(asRecord)
  if (roots.length === 0) {
    lines.push('  (empty)')
    return
  }

  // Reserve slots for top-level roots first so large `Artifacts/` listings never
  // push sibling files or linked/broken folders past the overview line limit.
  const shownRoots = roots.slice(0, INFO_LIBRARY_OVERVIEW_LIMIT)
  let remainingChildBudget = Math.max(
    0,
    INFO_LIBRARY_OVERVIEW_LIMIT - shownRoots.length,
  )
  const omittedTopLevel = Math.max(0, roots.length - shownRoots.length)
  let omittedChildren = 0
  let hasUnexpandedSubtree = false

  for (const root of shownRoots) {
    lines.push(formatLibraryNodeLine(root, 1))
    const kind = str(root.kind)
    if (kind === 'linked_folder' && root.broken !== true) {
      hasUnexpandedSubtree = true
      continue
    }
    if (kind !== 'directory') continue
    const children = asArray(root.children).map(asRecord)
    if (children.length === 0) continue
    for (const child of children) {
      if (str(child.kind) === 'directory') hasUnexpandedSubtree = true
    }
    const take = Math.min(children.length, remainingChildBudget)
    for (const child of children.slice(0, take)) {
      lines.push(formatLibraryNodeLine(child, 2))
    }
    remainingChildBudget -= take
    if (children.length > take) {
      const hidden = children.length - take
      omittedChildren += hidden
      lines.push(`    ... (+${hidden} more in ${str(root.name)}/)`)
    }
  }

  const totalOmitted = omittedTopLevel + omittedChildren
  if (totalOmitted > 0) {
    lines.push(
      `  ... (+${totalOmitted} more entries omitted; run \`vela project library list\` for full tree)`,
    )
  } else if (hasUnexpandedSubtree) {
    lines.push(
      '  Note: nested subfolders and linked folders are not expanded here; run `vela project library list` for full contents.',
    )
  }
}

export function formatProjectInfo(data: unknown): string {
  const rec = asRecord(data)
  const project = asRecord(rec.project)
  const flags: string[] = []
  if (project.pinned === true) flags.push('pinned')
  if (project.archived === true) flags.push('archived')
  const flagText = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
  const lines: string[] = [
    `Project: ${str(project.name)} (${str(project.slug)}) [id=${str(project.id)}]${flagText}`,
  ]
  const goal = str(project.goal).trim()
  if (goal) lines.push(`Goal: ${goal}`)
  const engineDefaults = asRecord(project.engineDefaults)
  lines.push(
    `Coordinator: ${formatEngineTarget(engineDefaults.coordinator)} | Default thread: ${formatEngineTarget(engineDefaults.defaultThread)}`,
  )
  const mainAddr = str(project.mainTerminalAddress)
  if (mainAddr) lines.push(`Main terminal: ${mainAddr}`)
  lines.push(
    `Settings: accountMemory=${project.useAccountMemory === true ? 'on' : 'off'}, p2p=${project.p2pEnabled === true ? 'on' : 'off'}, autoSleep=${project.autoSleepIdleThreads === true ? 'on' : 'off'}`,
  )

  const repos = asArray(project.repos)
  lines.push('')
  lines.push(`Repositories (${repos.length}):`)
  if (repos.length === 0) {
    lines.push('  (none)')
  } else {
    for (const rawRepo of repos) {
      const repo = asRecord(rawRepo)
      const loc = str(repo.machine)
        ? `${str(repo.machine)}:${str(repo.path)}`
        : str(repo.path)
      const label = str(repo.label) ? ` [${str(repo.label)}]` : ''
      lines.push(
        `  - ${str(repo.id)}: ${loc} (default: ${str(repo.defaultBranch)})${label}`,
      )
    }
  }

  const instructions = str(rec.instructions).trim()
  if (instructions) {
    lines.push('')
    lines.push('Instructions:')
    lines.push(instructions)
  }

  const activeWork = str(rec.activeWork).trim()
  if (activeWork) {
    lines.push('')
    lines.push(activeWork)
  }

  const threads = asArray(rec.threads).map(asRecord)
  const counts = {
    waiting_human: 0,
    working: 0,
    ready_for_review: 0,
    done: 0,
  }
  for (const t of threads) {
    const status = str(t.status)
    if (status in counts) counts[status as keyof typeof counts]++
  }
  lines.push('')
  lines.push(
    `Threads (${threads.length}): ${counts.waiting_human} waiting_human, ${counts.working} working, ${counts.ready_for_review} ready_for_review, ${counts.done} done`,
  )
  for (const t of threads.filter((item) => str(item.status) !== 'done')) {
    const meta = formatThreadMeta(t)
    lines.push(
      `  - ${str(t.id)} [${str(t.status)}] ${str(t.title)}${meta ? ` (${meta})` : ''}`,
    )
  }

  const proposals = asArray(rec.pendingProposals).map(asRecord)
  if (proposals.length > 0) {
    lines.push('')
    lines.push(`Pending proposals (${proposals.length}):`)
    for (const p of proposals) {
      const pendingCount = asArray(p.items).filter(
        (item) => str(asRecord(item).status) === 'pending',
      ).length
      lines.push(
        `  - ${str(p.id)} (${pendingCount} pending)${str(p.summary) ? `: ${str(p.summary)}` : ''}`,
      )
    }
  }

  appendInfoMemorySummary(lines, rec.memoryFiles, rec.memoryOverviewError)
  appendInfoLibrarySummary(lines, rec.libraryTree, rec.libraryOverviewError)

  const grants = asArray(rec.p2pGrants).map(asRecord)
  const pendingP2P = asArray(rec.pendingP2PApprovals).map(asRecord)
  lines.push('')
  lines.push(
    `P2P: ${grants.length} grant(s), ${pendingP2P.length} pending approval(s)`,
  )
  for (const g of grants) {
    const pair = asArray(g.projects).map(str).join(' <-> ')
    lines.push(`  grant: ${pair || str(g.key)}`)
  }
  for (const a of pendingP2P) {
    lines.push(
      `  pending: ${str(a.id)} ${str(a.fromProjectSlug)} -> ${str(a.toProjectSlug)} (${str(a.mode)})`,
    )
  }

  return `${lines.join('\n')}\n`
}

export function formatThreadsOutput(data: unknown): string {
  const isWrapped =
    data !== null && typeof data === 'object' && !Array.isArray(data)
  const threads = (
    isWrapped ? asArray(asRecord(data).threads) : asArray(data)
  ).map(asRecord)
  const proposals = isWrapped
    ? asArray(asRecord(data).proposals).map(asRecord)
    : []

  const lines: string[] = []
  if (threads.length === 0) {
    lines.push('No threads found.')
  } else {
    for (const t of threads) {
      const meta = formatThreadMeta(t)
      lines.push(
        `${str(t.id)}  [${str(t.status)}]  ${str(t.title)}${meta ? `  (${meta})` : ''}`,
      )
    }
  }

  if (proposals.length > 0) {
    lines.push('')
    lines.push(`Proposals (${proposals.length}):`)
    for (const p of proposals) {
      const items = asArray(p.items).map(asRecord)
      lines.push(
        `  ${str(p.id)} [${str(p.status)}] (${items.length} item(s))${str(p.summary) ? ` — ${str(p.summary)}` : ''}`,
      )
      for (const item of items) {
        lines.push(
          `    - ${str(item.id)} [${str(item.status)}] ${str(item.title)}`,
        )
      }
    }
  }
  return `${lines.join('\n')}\n`
}

export function formatProposeOutput(data: unknown): string {
  const rec = asRecord(data)
  const items = asArray(rec.items).map(asRecord)
  const notifyNote = rec.notifyMain === true ? ', notifyMain=on' : ''
  const lines: string[] = [
    `Proposal ${str(rec.id)} created (${str(rec.status)}, ${items.length} item(s)${notifyNote})`,
  ]
  if (str(rec.summary)) lines.push(`Summary: ${str(rec.summary)}`)
  for (const item of items) {
    const meta: string[] = []
    if (item.engine) meta.push(formatEngineTarget(item.engine))
    if (str(item.repoId)) meta.push(`repo:${str(item.repoId)}`)
    if (str(item.branchName)) meta.push(`branch:${str(item.branchName)}`)
    lines.push(
      `  - ${str(item.id)}: ${str(item.title)}${meta.length > 0 ? ` (${meta.join(', ')})` : ''}`,
    )
  }
  return `${lines.join('\n')}\n`
}

export function formatSpawnOutput(data: unknown): string {
  const rec = asRecord(data)
  const thread = asRecord(rec.thread)
  const worktree = asRecord(rec.worktree)
  const notifyNote =
    thread.notifyMainOnComplete === true ? ' | Notify Main: on' : ''
  const lines: string[] = [
    `Spawned thread ${str(thread.id)}: ${str(thread.title)}`,
    `Status: ${str(thread.status)} | Engine: ${str(thread.engine)} | Terminal: ${str(thread.terminalAddress)}${notifyNote}`,
  ]
  const wtPath = str(worktree.worktreePath) || str(thread.worktreePath)
  if (wtPath) {
    const branch = str(worktree.branchName) || str(thread.branch)
    const baseRef = str(worktree.baseRef) || str(thread.baseRef)
    const machine = str(thread.machine)
    lines.push(
      `Worktree: ${machine ? `${machine}:` : ''}${wtPath}${branch ? ` (branch ${branch}${baseRef ? ` from ${baseRef}` : ''})` : ''}`,
    )
  }
  return `${lines.join('\n')}\n`
}

function extractMessageText(message: AnyRecord): string {
  const direct = str(message.text).trim()
  if (direct) return direct
  const content = message.content
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      const b = asRecord(block)
      const text = str(b.text) || str(b.thinking) || str(b.name)
      if (text.trim()) parts.push(text.trim())
    }
    return parts.join(' ').trim()
  }
  return ''
}

export function formatReadOutput(data: unknown): string {
  const rec = asRecord(data)
  const thread = asRecord(rec.thread)
  const terminal = rec.terminal ? asRecord(rec.terminal) : null
  const lines: string[] = [
    `Thread: ${str(thread.id)} — ${str(thread.title)}`,
    `Status: ${str(thread.status)} | Engine: ${str(thread.engine)} | Terminal: ${str(thread.terminalAddress)}`,
  ]
  const meta = formatThreadMeta(thread)
  if (meta) lines.push(`Details: ${meta}`)
  if (terminal) {
    const statusObj = asRecord(terminal.status)
    const termState = str(terminal.state)
    const statusState = str(statusObj.state)
    const exitCode = num(terminal.exitCode)
    lines.push(
      `Terminal state: ${termState}${statusState ? ` (${statusState})` : ''}${exitCode !== undefined ? ` exit=${exitCode}` : ''}`,
    )
  }

  const todo = rec.todo ? asRecord(rec.todo) : null
  if (todo) {
    const completed = num(todo.completed) ?? 0
    const total = num(todo.total) ?? 0
    lines.push('')
    lines.push(`Todo (${completed}/${total}):`)
    for (const rawItem of asArray(todo.items)) {
      const item = asRecord(rawItem)
      const mark =
        str(item.status) === 'completed'
          ? '[x]'
          : str(item.status) === 'in_progress'
            ? '[~]'
            : '[ ]'
      lines.push(`  ${mark} ${str(item.text)}`)
    }
  }

  const approval = rec.approval ? asRecord(rec.approval) : null
  if (approval) {
    const snapshot = asRecord(approval.snapshot)
    const parsed = asRecord(snapshot.parsed)
    lines.push('')
    lines.push(
      `Pending Approval (v${num(approval.version) ?? 0}, ${str(approval.promptFingerprint)}):`,
    )
    if (str(parsed.title)) lines.push(`  Title: ${str(parsed.title)}`)
    const context = asRecord(parsed.context)
    if (str(context.command)) lines.push(`  Command: ${str(context.command)}`)
    const options = asArray(parsed.options).map(asRecord)
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!
      lines.push(`  [${i}] ${str(opt.label)}`)
    }
  }

  const messages = asArray(rec.messages).map(asRecord)
  lines.push('')
  if (messages.length === 0) {
    lines.push('Messages: (none)')
  } else {
    lines.push(`Messages (${messages.length}):`)
    for (const msg of messages) {
      const role = str(msg.role) || str(msg.kind) || 'message'
      const text = extractMessageText(msg)
      lines.push(`  [${role}] ${text || '(empty)'}`)
    }
  }

  const screen = str(rec.screen)
  if (screen) {
    lines.push('')
    lines.push('Screen:')
    lines.push(screen)
  }

  return `${lines.join('\n')}\n`
}

export function formatSteerOutput(data: unknown): string {
  const rec = asRecord(data)
  const woke = rec.wokeThread === true ? ' (woke from sleep)' : ''
  return `Steered thread ${str(rec.threadId)} (${str(rec.terminalAddress)})${woke}\n`
}

export function formatResolveOutput(data: unknown): string {
  const rec = asRecord(data)
  const lines = [
    `Resolved thread ${str(rec.id)} (${str(rec.title)}) -> ${str(rec.status)}`,
  ]
  const summaryMemory = rec.summaryMemory ? asRecord(rec.summaryMemory) : null
  if (summaryMemory && str(summaryMemory.filename)) {
    lines.push(`Summary saved to memory: ${str(summaryMemory.filename)}`)
  }
  return `${lines.join('\n')}\n`
}

export function formatReportOutput(data: unknown): string {
  const rec = asRecord(data)
  if (rec.accepted === true) {
    return 'Reported summary to Main (queued for batched wake).\n'
  }
  const reason = str(rec.reason) || 'rejected'
  const retryAfterMs = num(rec.retryAfterMs)
  if (reason === 'rate_limited') {
    const retryText =
      retryAfterMs !== undefined
        ? ` Retry after ${Math.ceil(retryAfterMs / 1000)}s (${retryAfterMs}ms) or on the next turn.`
        : ' Wait for the next turn before reporting again.'
    return `Report not delivered (rate_limited).${retryText}\n`
  }
  return `Report not delivered (${reason}).\n`
}

export function formatMemoryOutput(action: string, data: unknown): string {
  switch (action) {
    case 'list': {
      const files = asArray(data).map(asRecord)
      if (files.length === 0) return 'No memory files found.\n'
      const lines = files.map((f) => {
        const type = str(f.type) ? ` [${str(f.type)}]` : ''
        const desc = str(f.description) ? ` — ${str(f.description)}` : ''
        const size = num(f.sizeBytes)
        return `${str(f.layer)}/${str(f.filename)}${type} (${size !== undefined ? formatBytes(size) : '-'}): ${str(f.name)}${desc}`
      })
      return `${lines.join('\n')}\n`
    }
    case 'read': {
      const rec = asRecord(data)
      const header = `# ${str(rec.layer)}/${str(rec.filename)} (${formatBytes(num(rec.sizeBytes) ?? 0)})`
      const raw = str(rec.rawContent)
      return `${header}\n${raw.endsWith('\n') ? raw : `${raw}\n`}`
    }
    case 'search': {
      const hits = asArray(data).map(asRecord)
      if (hits.length === 0) return 'No matching memories found.\n'
      const lines = hits.map((hit) => {
        const entry = asRecord(hit.entry)
        const score = num(hit.score)
        const desc = str(entry.description)
          ? ` — ${str(entry.description)}`
          : ''
        return `${str(entry.layer)}/${str(entry.filename)} [${str(entry.type)}] (score=${score !== undefined ? score.toFixed(2) : '?'}) ${str(entry.name)}${desc}`
      })
      return `${lines.join('\n')}\n`
    }
    case 'save':
    case 'add': {
      const entry = asRecord(data)
      return `Saved memory ${str(entry.layer)}/${str(entry.filename)} [${str(entry.type)}]: ${str(entry.name)}\n`
    }
    case 'delete': {
      const deleted = asRecord(data).deleted === true
      return deleted ? 'Deleted memory entry.\n' : 'Memory entry not found.\n'
    }
    case 'lint': {
      const reports = asArray(data).map(asRecord)
      if (reports.length === 0) return 'Memory lint: ok (0 issues).\n'
      const lines: string[] = []
      for (const rep of reports) {
        for (const rawIssue of asArray(rep.issues)) {
          const issue = asRecord(rawIssue)
          lines.push(
            `[${str(rep.layer)}/${str(rep.filename)}] (${str(issue.kind)}) ${str(issue.message)}`,
          )
        }
      }
      return lines.length === 0
        ? 'Memory lint: ok (0 issues).\n'
        : `${lines.join('\n')}\n`
    }
    default:
      return `${JSON.stringify(data)}\n`
  }
}

function renderLibraryNodes(
  nodes: readonly unknown[],
  depth: number,
  out: string[],
): void {
  for (const rawNode of nodes) {
    const node = asRecord(rawNode)
    const kind = str(node.kind)
    out.push(formatLibraryNodeLine(node, depth))
    if (kind === 'directory' || kind === 'linked_folder') {
      renderLibraryNodes(asArray(node.children), depth + 1, out)
    }
  }
}

export function formatLibraryOutput(action: string, data: unknown): string {
  if (action === 'list') {
    const rec = asRecord(data)
    const nodes = asArray(rec.nodes)
    const lines: string[] = []
    if (nodes.length === 0) {
      lines.push('Library is empty.')
    } else {
      renderLibraryNodes(nodes, 0, lines)
    }
    lines.push(
      `Total: ${num(rec.totalFiles) ?? 0} file(s), ${num(rec.totalFolders) ?? 0} folder(s), ${num(rec.linkedFolderCount) ?? 0} linked folder(s)`,
    )
    return `${lines.join('\n')}\n`
  }
  if (action === 'read') {
    const rec = asRecord(data)
    const offset = num(rec.offset) ?? 0
    const bytesRead = num(rec.bytesRead) ?? 0
    const totalBytes = num(rec.totalBytes) ?? 0
    const lines: string[] = [
      `File: ${str(rec.path)} (${str(rec.mimeType)}, bytes ${offset}..${offset + bytesRead} of ${totalBytes}, encoding=${str(rec.encoding)})`,
    ]
    if (str(rec.description)) lines.push(`Description: ${str(rec.description)}`)
    if (str(rec.sourceThreadId)) {
      lines.push(`Source thread: ${str(rec.sourceThreadId)}`)
    }
    if (rec.hasMore === true) {
      lines.push(
        `More bytes available: --offset ${num(rec.nextOffset) ?? offset + bytesRead}`,
      )
    }
    lines.push('')
    const content = str(rec.content)
    return `${lines.join('\n')}${content}${content.endsWith('\n') ? '' : '\n'}`
  }
  if (action === 'register-artifact') {
    const rec = asRecord(data)
    const size = formatBytes(num(rec.sizeBytes) ?? 0)
    return `Registered artifact ${str(rec.path)} (${size})${str(rec.description) ? ` — ${str(rec.description)}` : ''}\n`
  }
  return `${JSON.stringify(data)}\n`
}

export function formatMessageOutput(action: string, data: unknown): string {
  if (action === 'notify' || action === 'ask') {
    const rec = asRecord(data)
    const status = str(rec.status)
    const route = `${str(rec.fromProjectSlug)} -> ${str(rec.toProjectSlug)}`
    const corr = str(rec.correlationId)
    const lines: string[] = [
      `Message ${action} [${status}] ${route} (correlationId=${corr})`,
    ]
    if (status === 'pending_approval') {
      const approval = asRecord(rec.approvalRequest)
      lines.push(
        `Awaiting user approval (${str(approval.id)}): Allow once / Always allow / Deny`,
      )
    }
    if (str(rec.reply)) {
      lines.push(`Reply: ${str(rec.reply)}`)
    }
    return `${lines.join('\n')}\n`
  }
  if (action === 'reply') {
    const rec = asRecord(data)
    return `Replied to ${str(rec.toProjectSlug)} (correlationId=${str(rec.correlationId)}, matchedPendingAsk=${rec.matchedPendingAsk === true})\n`
  }
  if (action === 'pending') {
    const items = asArray(data).map(asRecord)
    if (items.length === 0) return 'No pending P2P approvals.\n'
    return `${items
      .map(
        (a) =>
          `${str(a.id)}  [${str(a.mode)}]  ${str(a.fromProjectSlug)} -> ${str(a.toProjectSlug)}  (corr=${str(a.correlationId)}, hop=${num(a.hop) ?? 1})  ${str(a.body)}`,
      )
      .join('\n')}\n`
  }
  if (action === 'grants') {
    const grants = asArray(data).map(asRecord)
    if (grants.length === 0) return 'No active P2P grants.\n'
    return `${grants
      .map((g) => {
        const pair = asArray(g.projects).map(str).join(' <-> ')
        return `${pair || str(g.key)}  (grantedBy=${str(g.grantedBy)})`
      })
      .join('\n')}\n`
  }
  return `${JSON.stringify(data)}\n`
}

export function formatHandoffOutput(data: unknown): string {
  const rec = asRecord(data)
  const project = asRecord(rec.project)
  const launched = asRecord(rec.launched)
  const terminal = asRecord(launched.terminal)
  const prev = rec.previousMain ? asRecord(rec.previousMain) : null
  const lines: string[] = [
    `Handed off Main Coordinator for ${str(project.name)} (${str(project.slug)})`,
    `New Main: ${str(launched.threadId)} (engine=${str(launched.engine)}, terminal=${str(terminal.address)})`,
  ]
  if (prev) {
    lines.push(
      `Previous Main archived (read-only): ${str(prev.id)} (engine=${str(prev.engine)}, terminal=${str(prev.terminalAddress)})`,
    )
    if (str(prev.reason)) lines.push(`Reason: ${str(prev.reason)}`)
  }
  return `${lines.join('\n')}\n`
}
