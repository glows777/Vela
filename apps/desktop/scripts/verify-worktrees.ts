import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  connectRuntime,
  startDaemonServer,
  type VelaRuntime,
} from '@glows777/vela'
import { createFauxModel } from '@glows777/vela/testing'
import type { Page } from 'playwright'
import { fakeLark } from '../src/main/testing/lark.ts'
import {
  verifyEarlierScroll,
  verifyJumpToBottomDuringStream,
  verifyStreamFollow,
} from './verify-branch-scroll.ts'
import { verifyBranching } from './verify-branching.ts'
import { verifyTypography } from './verify-typography.ts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
async function repository(cwd: string, branch = 'main') {
  await mkdir(cwd, { recursive: true })
  git(cwd, 'init', '-q', '-b', branch)
  await writeFile(join(cwd, '.gitignore'), '.env*\n')
  git(cwd, 'add', '.gitignore')
  git(
    cwd,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'Initial commit',
  )
}
async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const limit = Date.now() + 25000
  while (Date.now() < limit) {
    const value = await read()
    if (value) return value
    await Bun.sleep(100)
  }
  throw Error(`Timed out waiting for ${read}`)
}

async function parallelTopics(
  rt: VelaRuntime,
  agentDir: string,
  chatId: string,
  model: ReturnType<typeof createFauxModel>,
) {
  const root = (await rt.bindings.list({ channel: 'lark' })).find(
    (b) => b.externalId === chatId && !b.threadId,
  )
  assert(root?.projectId)
  const project = await rt.projects.get(root.projectId)
  assert(
    project?.cwd && project.dataDir && project.cwd.startsWith(`${agentDir}/`),
  )
  await repository(project.cwd)
  model.push(
    ...Array.from({ length: 2 }, () => ({
      toolCalls: [
        {
          name: 'bash',
          input: {
            command: 'git branch --show-current > review.txt && sleep 2',
          },
        },
      ],
    })),
    { hang: true },
    { hang: true },
  )
  const opened = await Promise.all(
    ['Review parser', 'Review renderer'].map((title) =>
      rt.channels.submit('lark', {
        chatId,
        author: { id: 'reviewer', name: 'Reviewer' },
        text: `to:vela · status:ready · ${title}`,
        newTopic: { title },
      }),
    ),
  )
  const ids = opened.map((result) => {
    assert(result.topic && result.sessionId)
    return result.sessionId
  })
  assert.equal(new Set(ids).size, 2)
  await until(
    async () =>
      (await Promise.all(ids.map((id) => rt.sessions.status(id)))).every(
        (s) => s.activeRunId,
      ) || undefined,
  )
  const trees = await rt.worktrees.list({ projectId: project.id })
  assert.equal(trees.length, 2)
  assert.equal(new Set(trees.map((t) => t.branch)).size, 2)
  for (const tree of trees) {
    assert(ids.includes(tree.sessionId!))
    assert.equal(dirname(tree.path), join(project.dataDir, 'worktrees'))
    assert.equal(git(tree.path, 'branch', '--show-current'), tree.branch)
    await until(
      async () =>
        (
          await readFile(join(tree.path, 'review.txt'), 'utf8').catch(() => '')
        ).trim() === tree.branch || undefined,
    )
  }
  assert.deepEqual(
    await Promise.all(
      trees.map(async (t) =>
        (await readFile(join(t.path, 'review.txt'), 'utf8')).trim(),
      ),
    ),
    trees.map((t) => t.branch),
  )
  assert.equal(git(project.cwd, 'branch', '--show-current'), 'main')
  assert.equal(git(project.cwd, 'status', '--porcelain'), '')
  await Promise.all(ids.map((id) => rt.stop(id, 'End acceptance fixture')))
  console.log(
    `Parallel Lark acceptance: two active topics, ${trees.map((t) => t.branch).join(' and ')}, clean main`,
  )
  return ids
}

export async function verifyWorktreeJourney(
  scratch: string,
  launch: (
    env: Record<string, string | undefined>,
  ) => Promise<{ page: Page; close(): Promise<void> }>,
  themes: (page: Page, name: string) => Promise<void>,
  send: (page: Page, label: string, text: string) => Promise<void>,
  journeyEnv: (
    overrides: Record<string, string | undefined>,
  ) => Record<string, string>,
) {
  const dir = await mkdtemp(join(scratch, 'worktree-acceptance-'))
  const agentDir = join(dir, 'owner'),
    transport = join(dir, 'transport'),
    repo = join(dir, 'Atlas'),
    noMain = join(dir, 'No Main'),
    chatId = 'oc_parallel'
  await Promise.all([
    mkdir(agentDir),
    mkdir(transport),
    repository(repo),
    repository(noMain, 'master'),
  ])
  const fixture = resolve(
    import.meta.dir,
    '../../../test/fixtures/driver-turns.mjs',
  )
  await writeFile(
    join(agentDir, 'config.json'),
    JSON.stringify({
      worktreeBasePath: join(dir, 'trees'),
      drivers: {
        codex: {
          command: process.execPath,
          args: [fixture, 'codex', join(dir, 'driver.log')],
        },
      },
      lark: { chats: [chatId] },
    }),
  )
  await writeFile(
    join(transport, 'seed.json'),
    JSON.stringify({
      chats: {
        [chatId]: {
          name: 'Parallel review',
          messages: Array.from({ length: 60 }, (_, i) => ({
            sender: 'Reviewer',
            text: `Scroll fixture ${i + 1}`,
          })),
        },
      },
    }),
  )
  const sourceParagraphs = Array.from(
    { length: 65 },
    (_, i) => `Source paragraph ${i + 1}.`,
  )
  const initialParagraphs = sourceParagraphs.slice(0, 48)
  const pauseAfter = initialParagraphs.join('\n\n').length + 2
  const lastVisibleParagraph = initialParagraphs.at(-1)!
  const growth = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const model = createFauxModel({
    chunkSize: 8,
    chunkDelayMs: 12,
    responses: [
      {
        text: 'Workspace checkout ready.\n\n| Branch | Status |\n| --- | --- |\n| main | Ready |\n\n```ts\nconst count = 42\n```',
      },
      { text: 'Home checkout ready.' },
      { text: [...sourceParagraphs, 'Checkout ready.'].join('\n\n') },
      {
        text: [
          ...Array.from(
            { length: 110 },
            (_, i) => `Alternate paragraph ${i + 1}.`,
          ),
          'Alternate reply.',
        ].join('\n\n'),
      },
      { text: 'Thread review ready.' },
    ],
  })
  const fixtureModel = {
    ...model,
    async doStream(options: unknown) {
      const pending = model.doStream(options)
      const request = model.calls.at(-1)
      const reply: {
        stream: ReadableStream<{ type: string; delta?: string }>
      } = await pending
      if (!request?.lastUserText.includes('Prepare checkout')) return reply
      let streamed = 0
      const stream = reply.stream.pipeThrough(
        new TransformStream({
          async transform(part: { type: string; delta?: string }, controller) {
            // Let the reader act on the live reply before it grows or commits.
            if (part.type === 'text-delta') {
              if (streamed >= pauseAfter) await growth.promise
              streamed += part.delta?.length ?? 0
            }
            if (part.type === 'text-end') await finish.promise
            controller.enqueue(part)
          },
        }),
      )
      return { ...reply, stream }
    },
  }
  const env = {
    VELA_DIR: agentDir,
    VELA_MODEL: undefined,
    VELA_DESKTOP_PREFERENCES_PATH: join(dir, 'preferences.json'),
    LARK_APP_ID: 'cli_desktop_fake',
    LARK_APP_SECRET: 'fixture-only',
  }
  const daemon = await startDaemonServer({
    agentDir,
    hostEnv: journeyEnv(env),
    registerSignalHandlers: false,
    enableWebhooks: false,
    larkTransport: fakeLark(transport),
    defaultModel: fixtureModel,
  })
  let app: Awaited<ReturnType<typeof launch>> | undefined
  let rt: VelaRuntime | undefined
  try {
    app = await launch(env)
    const page = app.page
    await page.setViewportSize({ width: 1360, height: 880 })
    await page.goto(new URL('index.html', page.url()).href)
    const sidebar = page.getByLabel('Sidebar'),
      dialog = page.getByRole('dialog'),
      button = (name: string) => page.getByRole('button', { name, exact: true })
    const lark = sidebar.getByRole('button', { name: 'Parallel review Lark' })
    await lark.waitFor()
    rt = await connectRuntime({ agentDir, autoStart: false })
    const pinWorkspace = async (cwd: string) => {
      await sidebar.getByRole('button', { name: 'Add workspace' }).click()
      await dialog.getByLabel('Folder path').fill(cwd)
      await dialog.getByRole('button', { name: 'Add workspace' }).click()
      await dialog.waitFor({ state: 'hidden' })
    }
    assert.equal(
      git(noMain, 'branch', '--list', '--format=%(refname:short)'),
      'master',
    )
    assert.equal(git(noMain, 'remote'), '')
    await pinWorkspace(noMain)
    await button('New session in No Main').click()
    const worktree = button('⎇ Worktree')
    await worktree.click()
    assert.equal(await worktree.getAttribute('aria-pressed'), 'true')
    await themes(page, 'd2-worktree-master-toggle')
    await send(page, 'Message Vela', 'First worktree message from a workspace')
    const workspaceReply = page.getByText('Workspace checkout ready.', {
      exact: true,
    })
    const alert = page.getByRole('alert')
    await workspaceReply.or(alert).first().waitFor()
    if (await alert.isVisible()) {
      await themes(page, 'd2-worktree-first-send-error')
      throw Error(await alert.innerText())
    }
    const workspaceSession = sidebar.getByRole('button', {
      name: 'First worktree message from a workspace',
      exact: true,
    })
    await workspaceSession.waitFor()
    const worktreeRecord = (await rt.worktrees.list({ projectId: null })).find(
      (record) => record.repoRoot === noMain,
    )
    assert(worktreeRecord?.sessionId)
    assert.equal(worktreeRecord.workspaceCwd, noMain)
    assert.equal(worktreeRecord.baseRef, 'refs/heads/master')
    assert.equal(
      git(worktreeRecord.path, 'rev-parse', 'HEAD'),
      git(noMain, 'rev-parse', 'HEAD'),
    )
    const events = await rt.events.list({ sessionId: worktreeRecord.sessionId })
    const fallback = events.find(
      (event) =>
        event.type === 'notify' && event.message.endsWith('Using master.'),
    )
    assert(fallback?.type === 'notify')
    await themes(page, 'd2-worktree-first-send')
    await verifyTypography(page, workspaceSession)
    console.log(
      `Desktop first worktree send received "Workspace checkout ready." ${fallback.message}`,
    )

    await sidebar.getByRole('button', { name: 'New project' }).click()
    await dialog.getByLabel('Folder path').fill(noMain)
    await dialog.getByLabel('Name').fill('No Main project')
    await dialog.getByRole('button', { name: 'Create project' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await page.getByRole('combobox', { name: 'Project', exact: true }).click()
    await page.getByRole('option', { name: 'No Main project · Local' }).click()
    await send(page, 'Message Vela', 'First worktree message from Home')
    const threadMessages = page
      .getByRole('complementary', { name: 'Threads' })
      .getByRole('region', { name: 'Session messages' })
    await threadMessages
      .getByText('Home checkout ready.', { exact: true })
      .waitFor()
    await threadMessages
      .getByText('First worktree message from Home', { exact: true })
      .waitFor()
    const homeWorktree = (await rt.worktrees.list()).find(
      (record) => record.projectId && record.repoRoot === noMain,
    )
    assert(homeWorktree)
    assert.equal(homeWorktree.baseRef, 'refs/heads/master')
    assert.equal(
      git(homeWorktree.path, 'rev-parse', 'HEAD'),
      git(noMain, 'rev-parse', 'HEAD'),
    )
    await themes(page, 'd2-worktree-home-first-send')
    console.log(
      'Desktop Local project first send from Home received "Home checkout ready." on a worktree based on refs/heads/master.',
    )

    const empty = join(dir, 'Empty')
    await mkdir(empty)
    git(empty, 'init', '-q', '-b', 'master')
    await pinWorkspace(empty)
    await button('New session in Empty').click()
    await worktree.click()
    await send(page, 'Message Vela', 'First message in an empty repo')
    await alert.waitFor()
    const errorText = await alert.innerText()
    assert.match(
      errorText,
      /^Worktree base "origin\/main" could not be resolved to a commit\. Create an initial commit.*Set baseRef.*Project \/ Workspace Settings\.$/,
    )
    assert.equal(
      (await rt.worktrees.list()).some((record) => record.repoRoot === empty),
      false,
    )
    await themes(page, 'd2-worktree-empty-repo')
    console.log(`Desktop empty repository displayed "${errorText}"`)

    await lark.click()
    await verifyEarlierScroll(page)
    await pinWorkspace(repo)
    await button('Workspace Settings').click()
    await button('Workspace engine and model').click()
    await page.getByRole('radiogroup', { name: 'Engine' }).waitFor()
    await themes(page, 'd2-workspace-defaults')
    await page.keyboard.press('Escape')
    await page
      .getByRole('dialog', { name: /Atlas · Workspace Settings/ })
      .waitFor()
    await button('Close dialog').click()
    await button('New session in Atlas').click()
    const inspector = page.getByRole('complementary', { name: 'Inspector' })
    const patch = inspector.getByLabel('File diff').locator('pre')
    await writeFile(join(repo, 'standalone.txt'), 'standalone review\n')
    await button('Toggle Inspector').click()
    await inspector.getByRole('tab', { name: 'Changes', exact: true }).click()
    await inspector
      .getByRole('button', { name: /standalone.txt.*\+1.*−0/ })
      .click()
    await patch.getByText('+standalone review', { exact: false }).waitFor()
    assert.equal(await inspector.getByLabel('Diff scope').count(), 0)
    await button('Close inspector').click()
    const pill = button('⎇ Worktree')
    await pill.click()
    await pill.click()
    assert.equal(
      (await rt.worktrees.list()).some((record) => record.repoRoot === repo),
      false,
    )
    await pill.click()
    assert.equal(await pill.getAttribute('aria-pressed'), 'true')
    await themes(page, 'd2-worktree-toggle')
    await send(page, 'Message Vela', 'Prepare checkout')
    await verifyStreamFollow(page)
    await verifyJumpToBottomDuringStream(
      page,
      lastVisibleParagraph,
      growth.resolve,
    )
    finish.resolve()
    await page.getByText('Checkout ready.', { exact: true }).last().waitFor()
    await page
      .locator('[data-role="user"]')
      .getByText('Prepare checkout', { exact: true })
      .waitFor()
    assert.equal(
      await page
        .locator('[data-role="user"]')
        .filter({ hasText: '[Managed worktree]' })
        .count(),
      0,
    )
    const tree = await until(async () =>
      (await rt!.worktrees.list({ projectId: null })).find(
        (record) => record.repoRoot === repo,
      ),
    )
    assert.equal(tree.workspaceCwd, repo)
    await writeFile(join(tree.path, 'checkout.txt'), 'workspace checkout\n')
    await page.getByRole('button', { name: /^Show changes for/ }).click()
    await patch.getByText('+workspace checkout', { exact: false }).waitFor()
    assert.equal(
      await inspector
        .getByRole('radiogroup', { name: 'Diff scope' })
        .getByRole('radio', { name: 'Branch' })
        .isChecked(),
      true,
    )
    await button('Close inspector').click()
    assert(tree.sessionId)
    await rt.sessions.rename(tree.sessionId, 'Branching source')
    await verifyBranching(page, rt, tree.sessionId)
    await sidebar.getByTitle('Branching source', { exact: true }).click()
    await button('Engine and model').click()
    const picker = page.getByRole('dialog', { name: 'Engine and model' })
    await picker.getByRole('slider', { name: 'Thinking level' }).waitFor()
    assert.equal(
      await picker.getByRole('button', { name: 'Engine default' }).count(),
      0,
    )
    await themes(page, 'd2-engine-picker')
    await picker.getByText('Codex', { exact: true }).click()
    await picker
      .getByRole('button', { name: 'Start new Session with summary' })
      .waitFor()
    await picker.getByRole('group', { name: 'Model' }).waitFor()
    await themes(page, 'd2-engine-handoff')
    await picker
      .getByRole('button', { name: 'Start new Session with summary' })
      .click()
    await page
      .locator('[data-role="assistant"]')
      .filter({ hasText: '🌱' })
      .last()
      .waitFor()
    const target = (await rt.sessions.list({ projectId: null })).find(
      (s) => s.driver === 'codex',
    )
    assert(target?.worktreeId && target.worktreeId !== tree.id)
    const transcript = await rt.sessions.messages({
      sessionId: target.id,
      limit: 32,
    })
    assert(
      transcript.messages.some(
        (m) =>
          m.text.includes(tree.sessionId!) &&
          m.text.includes('Checkout ready.'),
      ),
    )
    await sidebar.getByRole('button', { name: 'New project' }).click()
    await dialog.getByLabel('Folder path').fill(repo)
    await dialog.getByLabel('Name').fill('Atlas project')
    await dialog.getByRole('button', { name: 'Create project' }).click()
    await button('Project Settings').click()
    await button('Worker Threads engine and model').waitFor()
    await themes(page, 'd2-project-slots')
    await button('Close dialog').click()
    await dialog.waitFor({ state: 'hidden' })
    const panel = page.getByRole('complementary', { name: 'Threads' })
    if (await button('Show threads').isVisible())
      await button('Show threads').click()
    await panel.waitFor()
    await panel.getByRole('button', { name: 'New thread' }).click()
    const local = await until(async () =>
      (await rt!.worktrees.list()).find(
        (t) => t.projectId && t.repoRoot === repo,
      ),
    )
    git(
      local.path,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'Pending integration',
    )
    await writeFile(join(local.path, 'review.txt'), 'draft')
    await writeFile(join(local.path, '.env.local'), 'fixture only')
    await rt.subscriptions.create({
      projectId: local.projectId,
      sessionId: local.sessionId!,
      source: 'github',
      eventKey: 'github:fixture/atlas#pr/27',
    })
    // Wait for the detail header so AnimatePresence's exiting thread-list row cannot match and detach mid-evaluate.
    const prBadge = panel
      .locator('header')
      .filter({
        has: page.getByRole('button', { name: 'Back to threads', exact: true }),
      })
      .getByText(/PR #27/)
      .first()
    await prBadge.waitFor({ timeout: 30000 })
    const prVisible = await prBadge.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const parent = el.parentElement?.getBoundingClientRect()
      return (
        el.isConnected &&
        rect.width > 0 &&
        (!parent || rect.right <= parent.right + 1)
      )
    })
    assert.equal(prVisible, true)
    await themes(page, 'd2-thread-detail')
    const threadMessage = `Review checkout ${local.branch}`
    const threadComposer = panel.getByRole('textbox', {
      name: 'Message Vela',
      exact: true,
    })
    await threadComposer.fill(threadMessage)
    await threadComposer.press('Enter')
    await panel
      .getByLabel('Session messages')
      .getByText(threadMessage, { exact: true })
      .waitFor()
    await panel
      .getByRole('heading', { name: threadMessage, exact: true })
      .waitFor()
    await panel
      .getByText('Thread review ready.', { exact: true })
      .last()
      .waitFor()
    await panel.getByRole('button', { name: /^Show changes for/ }).click()
    await panel.waitFor({ state: 'hidden' })
    await page
      .getByLabel('Session messages')
      .getByText(threadMessage, { exact: true })
      .waitFor()
    await inspector.getByRole('button', { name: /review.txt.*\+1.*−0/ }).click()
    await patch.getByText('+draft', { exact: false }).waitFor()
    assert.equal(
      await patch
        .locator('code')
        .evaluate((el) => getComputedStyle(el).userSelect),
      'text',
    )
    await themes(page, 'u1a-thread-changes')
    await button('Close inspector').click()
    await page.getByRole('button', { name: /^Show changes for/ }).click()
    await patch.getByText('+draft', { exact: false }).waitFor()
    await button('Close inspector').click()
    await button('Main session').click()
    await panel.getByRole('button', { name: 'Back to threads' }).click()
    const row = panel
      .getByRole('listitem')
      .filter({ hasText: local.branch })
      .getByRole('button')
      .first()
    await row.waitFor()
    await themes(page, 'd2-thread-list')
    await row.click()
    // Resolve and Delete live in the Thread header's menu; the verify fixture picks the item.
    const threadMenu = async (label: string) => {
      await writeFile(
        join(scratch, 'verify-fixtures.json'),
        JSON.stringify({ nextContextMenuLabel: label }),
      )
      await panel.getByRole('button', { name: 'Thread actions' }).click()
    }
    await threadMenu('Resolve thread')
    await dialog.getByText('.env.local', { exact: true }).waitFor()
    assert(
      await dialog.getByRole('button', { name: 'Resolve thread' }).isDisabled(),
    )
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await threadMenu('Delete session')
    await dialog.getByText('.env.local', { exact: true }).waitFor()
    await dialog.getByText('review.txt', { exact: true }).waitFor()
    await dialog.getByText(/commits outside main/).waitFor()
    await themes(page, 'd2-delete-risk')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    assert.equal(
      await readFile(join(local.path, 'review.txt'), 'utf8'),
      'draft',
    )
    const [topic] = await parallelTopics(rt, agentDir, chatId, model)
    const refused = (id: string) =>
      page.evaluate(async (sessionId) => {
        try {
          await window.vela.branchAction(sessionId, {
            kind: 'label',
            entryId: 'unused',
            label: 'blocked',
          })
          return ''
        } catch (error) {
          return String(error)
        }
      }, id)
    assert.match(await refused(topic!), /does not belong to Local/)
    model.push({ hang: true })
    const busy = await rt.sessions.create({
      location: { environment: 'local', cwd: dir },
    })
    await rt.prompt(busy.id, { text: 'Hold branch test' })
    await until(
      async () => (await rt!.sessions.status(busy.id)).activeRunId || undefined,
    )
    assert.match(await refused(busy.id), /running or has pending work/)
    await rt.stop(busy.id)
    await rt.waitForIdle(busy.id)
    console.log(
      'Desktop branch mutation guards passed for a running Local session and a Lark-owned thread through preload and owner IPC.',
    )
  } finally {
    growth.resolve()
    finish.resolve()
    try {
      await rt?.dispose()
      await app?.close()
    } finally {
      await daemon.close('worktree journey finished')
    }
  }
}
