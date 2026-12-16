import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connectRuntime, startDaemonServer, stopDaemon } from '@glows777/vela'
import { createFauxModel } from '@glows777/vela/testing'
import {
  _electron,
  chromium,
  type ElectronApplication,
  type Locator,
  type Page,
} from 'playwright'
import { managedScript } from '../../../scripts/managed-script.ts'
import tokens from '../design/tokens.json'
import type { DesktopBridge, Session } from '../src/shared/bridge.ts'
import { runQuitJourney } from './quit-journey.ts'
import { verificationEnv } from './verification-env.ts'
import { verifyControls } from './verify-controls.ts'
import { verifyLarkDiscovery } from './verify-lark-discovery.ts'
import { seedLarkChat, verifyLarkSettings } from './verify-lark-settings.ts'
import { GOOD_KEY, startVerifyProvider } from './verify-provider.ts'
import { quickChatFauxTraceFile } from './verify-quick-chat-faux.ts'
import { verifyBundledFonts } from './verify-typography.ts'

declare global {
  interface Window {
    vela: DesktopBridge
    observedDesktopEvents?: string[]
    quickChatSessionUpdates?: Session[]
    /** Samples how many assistant turns hold an answer, so a duplicate draw cannot pass unseen. */
    answerTurnSampler?: { max: number; stop: () => void }
  }
}

managedScript('verify')
// The verification driver also makes SDK calls during cleanup.
delete process.env.VELA_DAEMON_SOCKET
const root = resolve(import.meta.dir, '..')
const packagedOption = process.argv.indexOf('--packaged')
const evidence = process.env.VELA_DESKTOP_EVIDENCE!
const scratch = await realpath(
  await mkdtemp(resolve(tmpdir(), 'vela-desktop-')),
)
const home = resolve(scratch, 'home')
const dataParent = scratch
const data = await mkdtemp(resolve(dataParent, 'vela-data-'))
const profile = resolve(scratch, 'user-data')
const project = resolve(scratch, 'project')
const alpha = resolve(scratch, 'alpha')
const beta = resolve(scratch, 'beta')
const gamma = resolve(home, 'gamma')
const larkWorkspace = resolve(scratch, 'lark-local')
const scenario = resolve(scratch, 'faux.json')
const larkScenario = resolve(scratch, 'lark-faux.json')
const larkOffScenario = resolve(scratch, 'lark-off-faux.json')
const quickChatPrompt = 'Check database choice'
const quickChatQuestion = 'Which database should we use?'
/** The fake Lark's seed history and the person's scripted messages. */
const larkDir = resolve(scratch, 'lark')
async function pick(
  page: Page,
  trigger: ReturnType<Page['getByRole']>,
  label: string,
) {
  await trigger.click()
  await page
    .getByRole('listbox')
    .getByRole('option', { name: label, exact: true })
    .click()
  assert.equal(await page.locator('select').count(), 0)
}

const larkProject = 'oc_alpha'
const reasoningModel = 'gpt-5.4'
/** Journey 7: the reasoning a reader opens while it streams, and the answer that follows it. */
const openReasoningLine = 'Keeping the reasoning open while the answer commits.'
const openReasoningAnswer =
  'The answer committed after the reasoning was opened.'
const secondReasoningLine = 'A second turn reasons before it answers.'
const secondReasoningAnswer = 'The second answer follows its own reasoning.'
const movedAwayReasoningLine = 'Reasoning the reader opens and then leaves.'
const movedAwayReasoningAnswer =
  'The third answer commits after the reader moved on.'
const leftForTextReasoningLine =
  'Reasoning the reader leaves for the message text.'
const leftForTextReasoningAnswer =
  'The fourth answer commits after a click on plain text.'

/** A second enabled group, for the history gap a long disconnect leaves. */
const gapProject = 'oc_gap'
/** A third, busy group: routine live messages must not reset paging. */
const liveProject = 'oc_live'
/** A fourth group: a filtered page sits inside the gap a long absence leaves. */
const jumpProject = 'oc_jump'
/** A group nobody has written in yet. */
const emptyProject = 'oc_empty'
/** A group whose first read the fake refuses, as a dropped connection would. */
const denyProject = 'oc_deny'
/** A busy group: paging and a refresh can overlap. */
const raceProject = 'oc_race'
const shell = resolve(scratch, 'shell')
const shellMarker = resolve(scratch, 'shell-used')
const badConfig = process.env.VELA_DESKTOP_VERIFY_BAD_CONFIG === '1'
const disabledConfig = process.env.VELA_DESKTOP_VERIFY_DISABLED === '1'
/** A saved model whose provider is gone: setup must open, not Home. */
const staleModel = process.env.VELA_DESKTOP_VERIFY_STALE_MODEL === '1'
/** An auth.json Vela cannot read: the window must say so instead of staying blank. */
const brokenAuth = process.env.VELA_DESKTOP_VERIFY_BROKEN_AUTH === '1'
await Promise.all(
  [
    home,
    data,
    profile,
    project,
    alpha,
    beta,
    gamma,
    larkWorkspace,
    larkDir,
  ].map((path) => mkdir(path, { recursive: true })),
)
await Bun.write(
  shell,
  '#!/bin/sh\nprintf used > "$VELA_DESKTOP_SHELL_MARKER"\nexec /bin/bash "$@"\n',
)
await chmod(shell, 0o755)
const settingsPath = resolve(data, 'config.json')
if (await Bun.file(settingsPath).exists())
  throw new Error(`Refusing to overwrite existing settings: ${settingsPath}`)
await Bun.write(
  settingsPath,
  badConfig
    ? '{ invalid'
    : JSON.stringify({
        shellPath: shell,
        // A backoff long enough for the panel to show `Retrying` and then its own end
        limits: { retryBaseMs: 3_000 },
        extensions: disabledConfig
          ? ['-builtin:web', '-builtin:lark']
          : [
              'builtin:collaboration',
              ...(packagedOption < 0 && !staleModel && !brokenAuth
                ? [resolve(import.meta.dir, 'verify-quick-chat-faux.ts')]
                : []),
            ],
        ...(staleModel ? { model: 'removed-provider/some-model' } : {}),
      }),
)
if (brokenAuth) await Bun.write(resolve(data, 'auth.json'), '{ not json')
await Bun.write(
  scenario,
  JSON.stringify({
    // Steps play in order, so every journey waits for a session to be idle before its
    // next input. A hand-off costs three: the hub's tool call, the hub's suppressed
    // reply and the new session's first answer.
    chunkSize: 16,
    chunkDelayMs: 10,
    responses: [
      // Bridge journey and journey 1.
      {
        toolCalls: [{ name: 'bash', input: { command: 'printf shell-check' } }],
      },
      { text: 'Desktop faux reply' },
      { text: 'Image processed' },
      {
        text: [
          'Alpha answer',
          '',
          '## Summary',
          '',
          '- **Found** the `index.ts` file',
          '- *Ready* to go',
          '',
          '> A note',
          '',
          '| File | Status |',
          '| --- | --- |',
          '| index.ts | Ready |',
          '',
          '```ts',
          'const answer = 42',
          '```',
          '',
          '[Reference](https://example.com/docs) · [Email](mailto:demo@example.com)',
          '',
          '<b>Plain HTML example</b>',
          '',
          '![Remote illustration](https://example.com/image.png)',
        ].join('\n'),
      },
      { text: 'Second answer' },
      // Journey 2: a second Local session created, renamed, stopped, continued, failed,
      // then asked a question that journey 3 answers in the same session.
      {
        reasoning: 'Let me inspect the retry interval and sleep command.',
        text: 'I will read the retry module first.',
      },
      // Slow enough for the panel to show the live bash output, adaptive stop, and steering
      {
        toolCalls: [
          {
            name: 'bash',
            input: {
              command: 'printf "tick-1\\n"; sleep 4; printf "tick-2\\n"',
            },
          },
        ],
      },
      {
        reasoning: 'Checking streamed live reasoning.',
        text: 'Streaming live reply before stop.',
        hang: true,
      },
      // A refused request, retried into one that stays in flight unanswered (#571)
      { error: '429 Too Many Requests - Rate limit exceeded' },
      { hang: true },
      { text: 'Continued after the stop.' },
      { error: 'invalid api key' },
      {
        toolCalls: [
          {
            name: 'wait_for_input',
            input: { reason: 'Which colour should I use?' },
          },
        ],
      },
      { text: 'Which colour should I use?' },
      { text: 'Blue it is.' },
      // Journey 4: a second project with its own session, then a long answer that
      // fills Alpha's chat.
      { text: 'Beta answer' },
      { text: 'Reading the folder now.' },
      {
        text: Array.from(
          { length: 40 },
          (_, index) => `Paragraph ${index + 1} of a long answer from Vela.`,
        ).join('\n\n'),
      },
      {
        toolCalls: [
          {
            name: 'wait_for_input',
            input: {
              question: quickChatQuestion,
              reason: 'Needed before generating the schema.',
              options: [
                {
                  id: 'pg',
                  label: 'Use Postgres',
                  description: 'Recommended for production',
                  recommended: true,
                },
                {
                  id: 'sqlite',
                  label: 'Use SQLite',
                  description: 'Simpler local file',
                },
              ],
            },
          },
        ],
      },
      { text: 'Pick a database option below.' },
      { text: 'Confirmed Postgres for the schema.' },
      { text: 'Received attachment ok.' },
    ],
    // Background requests (memory consolidation) use generateText; without their
    // own queue they would consume the scripted stream answers above.
    generate: Array.from({ length: 20 }, () => ({
      text: 'Compacted history',
    })),
  }),
)
const verifyFixturesFile = resolve(scratch, 'verify-fixtures.json')
const env = {
  ...verificationEnv(scratch),
  HOME: home,
  VELA_DIR: data,
  VELA_MODEL: `faux:${scenario}`,
  VELA_DESKTOP_SHELL_MARKER: shellMarker,
  VELA_DESKTOP_TRACE: '1',
  VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1',
  VELA_DESKTOP_VERIFY_FIXTURES_FILE: verifyFixturesFile,
  LARK_APP_ID: '',
  LARK_APP_SECRET: '',
  LARK_OWNERS: '',
}
await mkdir(evidence, { recursive: true })
const errors: string[] = []
const checks: string[] = []
const watch = (page: Page) => {
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('requestfailed', (request) =>
    errors.push(`${request.url()}: ${request.failure()?.errorText}`),
  )
}
const noOverflow = async (page: Page) =>
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
    'No horizontal overflow',
  )
const snapshot = async (page: Page, name: string) => {
  await page.screenshot({
    path: resolve(evidence, `${name}.png`),
    fullPage: true,
    animations: 'disabled',
  })
}
const rendererSafety = async (page: Page) => {
  assert.equal(
    await page.evaluate(() => 'require' in window || 'process' in window),
    false,
    'Renderer has no Node globals',
  )
  await verifyBundledFonts(page)
  assert.equal(
    await page
      .locator('img')
      .evaluateAll((images) =>
        images.every(
          (image) =>
            image instanceof HTMLImageElement &&
            image.complete &&
            image.naturalWidth > 0,
        ),
      ),
    true,
    'Local images load',
  )
}
/** The model answers in the background; poll the recorded history until the text lands. */
const waitForText = async (
  page: Page,
  sessionId: string,
  text: string,
  timeout = 30_000,
) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const listing = await page.evaluate(
      ({ sessionId }) => window.vela.messages({ sessionId }),
      { sessionId },
    )
    if (listing.messages.some((message) => message.text === text))
      return listing.messages
    await Bun.sleep(50)
  }
  throw new Error(`No "${text}" in ${sessionId} within ${timeout}ms`)
}

/**
 * The #415 contract through the real preload bridge, without touching the product UI:
 * channels, project and session reads, submit, Stop with a stale run, images, paging.
 */
const bridgeJourney = async (page: Page) => {
  const initial = await page.evaluate(async () => ({
    channels: await window.vela.channels(),
    local: await window.vela.connection('local'),
    lark: await window.vela.connection('lark'),
    projects: await window.vela.projects(),
  }))
  assert.deepEqual(initial.channels.map((channel) => channel.name).sort(), [
    'lark',
    'local',
  ])
  assert.equal(initial.local.connected, true)
  assert.equal(initial.lark.connected, false)
  assert.deepEqual(initial.projects, [])

  await page.evaluate(() => {
    const observed: string[] = []
    Object.assign(window, { observedDesktopEvents: observed })
    window.vela.onEvent((event) => observed.push(event.type))
  })
  await snapshot(page, 'home-empty')

  const created = await page.evaluate(
    (cwd) => window.vela.openProject({ cwd }),
    project,
  )
  assert.equal(created.cwd, project)
  const receipt = await page.evaluate(
    ({ projectId }) =>
      window.vela.submit('local', {
        projectId,
        text: 'Hello from desktop',
      }),
    { projectId: created.id },
  )
  assert.equal(typeof receipt.messageId, 'string')
  const bridgeSessionId = receipt.sessionId!
  assert.equal(typeof bridgeSessionId, 'string')
  const messages = await waitForText(
    page,
    bridgeSessionId,
    'Desktop faux reply',
  )
  assert.equal(messages.at(-1)?.role, 'assistant')
  const state = await page.evaluate(
    async ({ projectId, sessionId }) => ({
      sessions: await window.vela.sessions('local', projectId),
      stopped: await window.vela.stop(
        'local',
        { sessionId, chatId: projectId },
        'missing-run',
      ),
      observed: window.observedDesktopEvents ?? [],
    }),
    { projectId: created.id, sessionId: bridgeSessionId },
  )
  assert(
    state.sessions.some((session) => session.sessionId === bridgeSessionId),
  )
  assert.equal(state.stopped, false)
  assert(state.observed.includes('local') && state.observed.includes('session'))
  assert.equal(
    await readFile(shellMarker, 'utf8'),
    'used',
    'Configured shellPath is used by the SDK host',
  )
  checks.push(
    'The real window hosts the SDK: channels, project, session, submit, Stop and events answer through preload.',
  )

  const image = (
    await readFile(resolve(root, '../../test/fixtures/images/blue.png'))
  ).toString('base64')
  await page.evaluate(
    async ({ projectId, sessionId, image }) => {
      await window.vela.submit('local', {
        projectId,
        sessionId,
        text: 'Image probe',
        images: [{ type: 'image', data: image, mimeType: 'image/png' }],
      })
    },
    {
      projectId: created.id,
      sessionId: bridgeSessionId,
      image,
    },
  )
  await waitForText(page, bridgeSessionId, 'Image processed')
  const deadline = Date.now() + 5000
  let savedImage = false
  while (!savedImage && Date.now() < deadline) {
    const candidateDb = resolve(data, 'vela.db')
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(candidateDb, { readOnly: true })
      const hit = db
        .prepare(
          `SELECT 1 AS ok FROM vela_messages
           WHERE session_id = ? AND content_json LIKE '%"type":"image"%'
           LIMIT 1`,
        )
        .get(bridgeSessionId)
      if (hit) {
        savedImage = true
      }
    } catch {
      // vela.db may not be initialized yet while polling
    } finally {
      db?.close()
    }
    if (!savedImage) await Bun.sleep(50)
  }
  assert(savedImage, 'Image survived normalization into the session')
  checks.push(
    'An image input survives normalization into the session transcript.',
  )

  const paged = await page.evaluate(
    async ({ sessionId }) => {
      const texts: string[] = []
      let after: string | undefined
      let pages = 0
      do {
        const listing = await window.vela.messages({
          sessionId,
          after,
          limit: 1,
        })
        texts.push(...listing.messages.map((message) => message.text))
        after = listing.nextCursor
        pages += 1
      } while (after)
      return { texts, pages }
    },
    { sessionId: bridgeSessionId },
  )
  assert(paged.pages > 1, 'Reading with limit 1 walks several pages')
  assert.equal(paged.texts.at(-1), 'Image processed')
  assert(paged.texts.includes('Desktop faux reply'))
  checks.push(
    'History reads page by page with the after cursor and keeps its order.',
  )
  // Verify removeProject deletes owned sessions cleanly without touching disk files,
  // leaving Home clean for Journey 1.
  assert.equal(
    await page.evaluate(
      ({ projectId }) => window.vela.removeProject({ projectId }),
      { projectId: created.id },
    ),
    true,
  )
  assert.equal((await stat(project)).isDirectory(), true)
  const missingAfterUnlink = await page.evaluate(
    async ({ sessionId }) => {
      try {
        await window.vela.messages({ sessionId })
        return false
      } catch (error) {
        return error instanceof Error ? /not found/i.test(error.message) : false
      }
    },
    { sessionId: bridgeSessionId },
  )
  assert.equal(
    missingAfterUnlink,
    true,
    'removeProject deletes owned session history while keeping disk files',
  )
}

/** Journey 1: a Local project, a short question in its chat, the answer. */
const journeyOne = async (page: Page, app?: ElectronApplication) => {
  await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
  const sidebar = page.getByLabel('Sidebar')
  await sidebar
    .getByRole('heading', { name: 'Projects', exact: true })
    .waitFor()
  await sidebar.getByRole('button', { name: 'New project' }).waitFor()
  await sidebar.getByRole('button', { name: 'New session' }).waitFor()
  checks.push(
    'Home shows the frame: wordmark, New session, the projects list and New project.',
  )

  await sidebar.getByRole('button', { name: 'New project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('New project', { exact: true }).waitFor()
  const create = dialog.getByRole('button', { name: 'Create project' })
  assert.equal(
    await create.isDisabled(),
    true,
    'Create project stays disabled without a folder',
  )
  checks.push(
    'New project asks for a folder and a name, and cannot be submitted while the folder is empty.',
  )
  await dialog
    .getByLabel('Folder path')
    .fill(resolve(scratch, 'no-such-folder'))
  await create.click()
  const folderAlert = dialog.getByRole('alert')
  await folderAlert.waitFor()
  const folderReason = (await folderAlert.textContent()) ?? ''
  assert.equal(folderReason, 'Project must be an existing directory')
  await themes(page, 'journey-1-rejected-folder')
  checks.push(
    "A folder that does not exist is refused with the host's own reason.",
  )
  await dialog.getByLabel('Folder path').fill(alpha)
  await dialog.getByLabel('Name').fill('Alpha')
  await create.click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
  const header = page.getByRole('banner')
  assert(
    (await header.textContent())?.includes(alpha),
    'The header names the folder',
  )
  assert.equal(await header.getByText('Local', { exact: true }).count(), 1)
  checks.push(
    'Creating a project opens it, with its Local tag and folder in the header.',
  )

  await sidebar.getByRole('button', { name: 'Alpha Local' }).waitFor()
  await page.getByText(/Start in/).waitFor()
  checks.push('The project appears in the sidebar and opens into a session.')

  const shortcut = process.platform === 'darwin' ? 'Meta+n' : 'Control+n'
  await sidebar.getByRole('button', { name: 'New project' }).click()
  await dialog.getByLabel('Folder path').waitFor()
  await page.keyboard.press(shortcut)
  await dialog.getByLabel('Folder path').waitFor()
  await dialog.getByRole('button', { name: 'Close dialog' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
  const shortcutComposer = page.getByRole('textbox', {
    name: 'Message Vela',
    exact: true,
  })
  const focus = () => shortcutComposer.and(page.locator(':focus')).waitFor()
  await page.keyboard.press(shortcut)
  await focus()
  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await sidebar.getByRole('button', { name: 'New session' }).click()
  await focus()
  checks.push(
    'The shortcut and sidebar focus the Home composer, without leaving an open modal.',
  )
  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()

  const composer = page.getByLabel('Message Vela in this project')
  const height = () => composer.evaluate((node) => node.clientHeight)
  const initialHeight = await height()
  await composer.fill('One\nTwo\nThree\nFour')
  assert(
    (await height()) > initialHeight,
    'The composer grows with multiple lines',
  )
  await composer.fill(Array.from({ length: 40 }, () => 'Line').join('\n'))
  assert(
    await composer.evaluate((node) => node.scrollHeight > node.clientHeight),
  )
  const question = 'What does this project contain?\n**Keep this literal**'
  await composer.fill(question)
  await composer.press('Enter')
  const messagesRegion = page.getByRole('region', { name: 'Session messages' })
  await messagesRegion.getByText(question, { exact: true }).waitFor()
  const bubble = page.locator('[data-role="user"]')
  assert.equal(await bubble.locator('p').textContent(), question)
  assert.equal(await bubble.locator('strong').count(), 0)
  checks.push("The person's message remains a plain-text bubble with newlines.")

  await page
    .getByText('Alpha answer', { exact: true })
    .waitFor({ timeout: 30_000 })
  assert.equal(
    await page
      .locator('[data-role="user"]')
      .getByText(question, { exact: true })
      .count(),
    1,
  )
  assert.equal(
    await page
      .locator('[data-role="assistant"]')
      .getByText('Alpha answer', { exact: true })
      .count(),
    1,
  )
  assert.equal(
    await page.locator('main').getByLabel('Message Vela').inputValue(),
    '',
  )
  assert.equal(
    await page
      .locator('main')
      .getByLabel('Message Vela')
      .evaluate((node) => node.clientHeight),
    initialHeight,
    'The composer resets after sending',
  )
  assert.equal(
    await page.evaluate(() =>
      document
        .querySelector('[aria-label="Session messages"]')
        ?.lastElementChild?.getAttribute('data-role'),
    ),
    'assistant',
  )
  // The committed answer, not the live turn that shares `data-role`: the live one carries
  // `data-streaming` and unmounts when the run ends, so anchoring here keeps every assertion and
  // the copy click on one stable element (#626).
  const answer = page
    .locator('[data-role="assistant"]:not([data-streaming])')
    .last()
  await answer.getByRole('heading', { name: 'Summary' }).waitFor()
  await answer.getByRole('list').getByText('Found', { exact: true }).waitFor()
  await answer.locator('li code').filter({ hasText: 'index.ts' }).waitFor()
  await answer.locator('blockquote').getByText('A note').waitFor()
  await answer.getByRole('table').getByRole('cell', { name: 'Ready' }).waitFor()
  assert.equal(
    await answer.getByRole('link', { name: 'Reference' }).getAttribute('href'),
    'https://example.com/docs',
  )
  assert.equal(await answer.getByRole('link', { name: 'Email' }).count(), 0)
  assert.equal(await answer.locator('img, b').count(), 0)
  await assert.rejects(
    page.evaluate(() => window.vela.openMessageLink('mailto:demo@example.com')),
    /Only HTTP and HTTPS/,
  )
  await copyCode(page, app, 'const answer = 42')
  checks.push(
    'Vela renders Markdown, copies code, excludes non-web links, raw HTML and images, and keeps the answer as the last turn.',
  )

  await page.reload()
  await page.getByRole('navigation', { name: 'Pages' }).waitFor()
  await page
    .getByLabel('Sidebar')
    .getByRole('button', { name: 'Alpha Local' })
    .click()
  await messagesRegion.getByText(question, { exact: true }).waitFor()
  await page.getByText('Alpha answer', { exact: true }).waitFor()
  checks.push(
    'After a reload the project and both messages come back from recorded history.',
  )

  const alphaProject = await projectNamed(page, 'Alpha')
  await waitForIdle(page, await latestSessionId(page, alphaProject.id))
  await page.getByRole('button', { name: 'Home', exact: true }).click()
  assert.equal(
    await page
      .getByRole('combobox', { name: 'Project', exact: true })
      .textContent(),
    'Alpha · Local',
    'Home starts on the project used last',
  )
  const homeComposer = page.getByLabel('Message Vela', { exact: true })
  await homeComposer.fill('A second question')
  // Watch the answer land: while a Local step commits, its message and the live turn that held the
  // same words are both mounted for a moment unless the page hands the step over atomically (#645).
  await startAnswerTurnSampler(page, 'Second answer')
  await homeComposer.press('Enter')
  await page
    .getByRole('complementary', { name: 'Threads' })
    .getByRole('region', { name: 'Session messages' })
    .getByText('A second question', { exact: true })
    .waitFor({ timeout: 30_000 })
  await page
    .getByRole('complementary', { name: 'Threads' })
    .getByText('Second answer', { exact: true })
    .waitFor({ timeout: 30_000 })
  await page
    .locator('main')
    .getByRole('region', { name: 'Project threads' })
    .getByRole('button', { name: /A second question/ })
    .waitFor({ timeout: 30_000 })
  const shownAtOnce = await stopAnswerTurnSampler(
    page,
    await latestSessionId(page, alphaProject.id),
  )
  assert.equal(
    shownAtOnce,
    1,
    'A Local answer is never drawn as two assistant turns, not even for one frame',
  )
  checks.push(
    'Sending from Home opens that project with an inline Thread card and shows the answer in Threads without duplicate assistant turns.',
  )

  // A real rejected submission: Local refuses text over 100000 characters, so the
  // host rejects it before anything is recorded.
  const projectComposerLabel = 'Message Vela in this project'
  const projectComposer = page
    .locator('main')
    .getByLabel(projectComposerLabel, {
      exact: true,
    })
  const bubbles = await page.locator('main [data-role="user"]').count()
  const tooLong = 'x'.repeat(100_001)
  await projectComposer.fill(tooLong)
  await projectComposer.press('Enter')
  const tooLongAlert = page.getByRole('alert')
  await tooLongAlert.waitFor()
  // The alert may render before the composer restores the rejected draft.
  await page.waitForFunction(
    ({ label, draft }) =>
      document.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${label}"]`,
      )?.value === draft,
    { label: projectComposerLabel, draft: tooLong },
    { timeout: 10_000 },
  )
  assert.equal(
    await tooLongAlert.textContent(),
    'Message is too long (max 100000 characters)',
  )
  assert.equal(
    await page.locator('main [data-role="user"]').count(),
    bubbles,
    'A rejected draft leaves no message behind',
  )
  checks.push(
    'A submission the host rejects shows the reason in words a person can act on, restores the draft and records no message.',
  )
  await page.getByRole('button', { name: 'Dismiss error' }).click()
  await tooLongAlert.waitFor({ state: 'hidden' })
  await projectComposer.press('Enter')
  await tooLongAlert.waitFor()
  await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
  await tooLongAlert.waitFor({ state: 'hidden' })
  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await projectComposer.waitFor()
  await tooLongAlert.waitFor({ state: 'hidden' })
  checks.push('A transient error can be dismissed and is gone on navigation.')
  await projectComposer.fill('')

  const hint = page
    .locator('main')
    .getByText(/on this computer/)
    .first()
  await hint.waitFor()
  assert(
    (await hint.textContent())?.includes(alpha),
    'The composer names the folder where Vela runs',
  )
  await noOverflow(page)
  await themes(page, 'journey-1')
  checks.push(
    'The composer names the folder where Vela runs, in light and dark, with no horizontal overflow.',
  )
  await longPathHeader(page)
  await longNameHeader(page)
}

/** The 44px header's name, tag and folder, as the layout resolved them. */
const headerLayout = (page: Page, cwd: string) =>
  page.getByRole('banner').evaluate((bar, cwd) => {
    const title = bar.querySelector('h2')!
    const path = [...bar.querySelectorAll('span')].find(
      (span) => span.textContent === cwd,
    )!
    const lines = document.createRange()
    lines.selectNodeContents(title)
    return {
      name: title.textContent,
      lines: new Set([...lines.getClientRects()].map(({ top }) => top)).size,
      titleClipped: title.scrollWidth > title.clientWidth,
      textOverflow: getComputedStyle(path).textOverflow,
      clipped: path.scrollWidth > path.clientWidth,
      hover: path.title,
    }
  }, cwd)

/**
 * A folder nested deep enough that its path cannot fit the 44px header. The scratch
 * prefix differs by platform (`/var/folders/…` on macOS, `/tmp` on Linux), so the
 * nesting grows until the whole path reaches the ~200 characters the issue reproduced
 * with rather than relying on a fixed suffix that a short prefix would undercut.
 */
const deepFolder = () => {
  const segments = [
    'clients',
    'northwind-retail',
    'platform-migration',
    'services',
    'billing',
    'legacy-importer',
    'fixtures',
    '2026-08-nightly',
    'snapshots',
    '2026-08-19',
    'tenant-northwind-eu-west-1',
    'original',
    'transcripts',
  ]
  let path = resolve(scratch, ...segments)
  for (let n = 1; path.length < 200; n += 1) {
    segments.push(`archive-${n}`)
    path = resolve(scratch, ...segments)
  }
  return path
}

/**
 * Journey 1's last step: a folder nested ~200 characters deep. The path shares the
 * 44px header with the project name, so it must ellipsize rather than squeeze the
 * name onto two lines (#470). The document-level overflow check alone missed that.
 */
const longPathHeader = async (page: Page) => {
  const sidebar = page.getByLabel('Sidebar')
  const longPath = deepFolder()
  await mkdir(longPath, { recursive: true })
  await sidebar.getByRole('button', { name: 'New project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Folder path').fill(longPath)
  await dialog.getByLabel('Name').fill('Long path')
  await clickThatCloses(
    dialog.getByRole('button', { name: 'Create project' }),
    'Create project',
  )
  await dialog.waitFor({ state: 'hidden' })
  await page
    .getByRole('banner')
    .getByRole('heading', { name: 'Long path' })
    .waitFor()
  const readyChecklist = page
    .locator('main')
    .getByRole('list', { name: 'Folder checklist' })
  await readyChecklist.waitFor()
  await readyChecklist
    .getByText('Folder is ready on disk', { exact: true })
    .waitFor()
  await readyChecklist
    .getByText('No git repository detected yet', { exact: true })
    .waitFor()
  await readyChecklist
    .getByText('No AGENTS.md yet (add one to guide Vela)', { exact: true })
    .waitFor()
  assert.equal(
    await page.locator('main').getByText('Done', { exact: true }).count(),
    0,
    'Unused empty Local Project Main session ready card does not show Done chip (#702)',
  )
  assert.equal(
    await page
      .getByRole('banner')
      .getByRole('button', { name: /Remove project/i })
      .count(),
    0,
    'Project delete stays out of the compact top header',
  )

  for (const { name, width, height } of [
    { name: 'wide', width: 1280, height: 800 },
    { name: 'minimum', width: 800, height: 600 },
  ]) {
    await page.setViewportSize({ width, height })
    const header = await headerLayout(page, longPath)
    assert.equal(header.name, 'Long path')
    assert.equal(
      header.lines,
      1,
      `The project name stays on one line at ${width}×${height}`,
    )
    assert(!header.titleClipped, 'The short title remains fully visible')
    assert.equal(
      header.textOverflow,
      'ellipsis',
      `The folder path ellipsizes at ${width}×${height}`,
    )
    assert(
      header.clipped,
      `The long folder path is clipped at ${width}×${height}`,
    )
    assert.equal(
      header.hover,
      longPath,
      'The path names the whole folder when hovered',
    )
    await noOverflow(page)
    await themes(page, `journey-1-long-path-${name}`)
  }

  await page.setViewportSize({ width: 1280, height: 800 })
  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
  checks.push(
    'A long folder path ellipsizes in the header while the project name stays on one line, at 800×600 and wider.',
  )
}
/** A long name must not push the project tag or folder out of the header. */
const longNameHeader = async (page: Page) => {
  const name =
    'Northwind Retail Platform Migration Planning Workspace for European Tenants'
  const folder = resolve(scratch, 'short')
  await mkdir(folder, { recursive: true })
  const sidebar = page.getByLabel('Sidebar')
  await sidebar.getByRole('button', { name: 'New project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Folder path').fill(folder)
  await dialog.getByLabel('Name').fill(name)
  await clickThatCloses(
    dialog.getByRole('button', { name: 'Create project' }),
    'Create project',
  )
  await dialog.waitFor({ state: 'hidden' })

  await page.setViewportSize({ width: 800, height: 600 })
  const bar = page.getByRole('banner')
  await bar.getByRole('heading', { name, exact: true }).waitFor()
  const layout = await bar.evaluate((bar, folder) => {
    const title = bar.querySelector('h2')!
    const spans = [...bar.querySelectorAll('span')]
    const tag = spans.find((span) => span.textContent === 'Local')!
    const path = spans.find((span) => span.textContent === folder)!
    const range = document.createRange()
    range.selectNodeContents(title)
    const barBox = bar.getBoundingClientRect()
    return {
      lines: new Set([...range.getClientRects()].map(({ top }) => top)).size,
      ellipsis: getComputedStyle(title).textOverflow,
      titleOverflow: getComputedStyle(title).overflowX,
      clipped: title.scrollWidth > title.clientWidth,
      overflow: bar.scrollWidth > bar.clientWidth,
      inside: [title, tag, path].every((element) => {
        const box = element.getBoundingClientRect()
        return (
          box.width > 0 &&
          box.left >= barBox.left &&
          box.right <= Math.min(barBox.right, innerWidth)
        )
      }),
    }
  }, folder)
  assert.deepEqual(layout, {
    lines: 1,
    ellipsis: 'ellipsis',
    titleOverflow: 'hidden',
    clipped: true,
    overflow: false,
    inside: true,
  })
  await noOverflow(page)
  await themes(page, 'journey-1-long-name-minimum')

  const threads = page.getByRole('complementary', { name: 'Threads' })
  await threads.waitFor({ state: 'hidden' })
  await bar.getByRole('button', { name: 'Show threads' }).click()
  await threads.waitFor()
  const input = page.locator('main').getByLabel('Message Vela in this project')
  await input.click({ position: { x: 20, y: 12 } })
  await threads.waitFor({ state: 'hidden' })
  await input.fill('Narrow draft')
  await page
    .locator('main')
    .getByRole('button', { name: 'Send', exact: true })
    .click({ trial: true })
  await input.fill('')
  await page.setViewportSize({ width: 1280, height: 800 })
  await bar.getByRole('button', { name: 'Show threads' }).click()
  await threads.waitFor()
  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
  checks.push(
    'A long name ellipsizes on one line at 800×600 without pushing the tag or folder out of the header.',
  )
}

/** The same screen in light and dark, each once the tokens have switched. */
const themes = async (page: Page, name: string) => {
  await page.emulateMedia({
    colorScheme: 'light',
    contrast: 'no-preference',
    forcedColors: 'none',
  })
  await page.waitForFunction(
    (expected) =>
      getComputedStyle(document.documentElement)
        .getPropertyValue('--vela-ink')
        .trim() === expected,
    tokens.tokens['vela-ink'].light,
  )
  await snapshot(page, `${name}-light`)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForFunction(
    (expected) =>
      getComputedStyle(document.documentElement)
        .getPropertyValue('--vela-ink')
        .trim() === expected,
    tokens.tokens['vela-ink'].dark,
  )
  await snapshot(page, `${name}-dark`)
  await page.emulateMedia({ colorScheme: null })
}

/**
 * Renames the open session and waits for the heading that proves it.
 *
 * The rename form lives in a view keyed by session id, so a sidebar refresh that changes which
 * session is active used to unmount it mid-edit and take the draft with it (#631; the draft now
 * belongs to the session, not the view). The retry stays because this helper should not depend on
 * that fix, and the heading — not the button's own label — is the signal it worked.
 */
const renameSession = async (main: Locator, name: string) => {
  const heading = main.getByRole('heading', { name, exact: true })
  for (let attempt = 0; attempt < 4; attempt++) {
    const open = main.getByRole('button', { name: 'Rename session' })
    const menu = main.getByRole('button', { name: 'Thread actions' })
    if ((await open.count()) > 0) await open.click().catch(() => {})
    else if ((await menu.count()) > 0) {
      await setNextContextMenuChoice('Rename session')
      await menu.click().catch(() => {})
    }
    const field = main.getByLabel('Session name', { exact: true })
    await field.waitFor({ timeout: 10_000 }).catch(() => {})
    if ((await field.count()) === 0) continue
    await field.fill(name).catch(() => {})
    await field.press('Enter').catch(() => {})
    try {
      await heading.waitFor({ timeout: 10_000 })
      return
    } catch {}
  }
  assert.fail(`the session was not renamed to ${name}`)
}

/**
 * Reloads the sidebar's session list the way a delete does, and returns once it has landed.
 *
 * A session made through the bridge does not reach the window on its own: main publishes the Local
 * `channel_status` reset when a session is deleted, and the window answers it by re-reading every
 * session. So one session is made outside the window and a second one is deleted; the first shows
 * up in the list only after that reload, which is the product signal it happened.
 */
const reloadSessionList = async (page: Page, projectId: string) => {
  const before = await page.evaluate(
    (id) => window.vela.sessions('local', id),
    projectId,
  )
  assert.equal(
    before.some((session) => session.task === 'Reload probe'),
    false,
    'The reload probe is not listed before the window re-reads the sessions',
  )
  const create = (name: string) =>
    page.evaluate(
      ({ projectId, name }) => window.vela.createSession({ projectId, name }),
      { projectId, name },
    )
  const listed = await create('Reload probe')
  const removed = await create('Reset probe')
  await page.evaluate(
    (sessionId) => window.vela.deleteSession({ sessionId }),
    removed.sessionId,
  )
  await page.waitForFunction(
    async (id) => {
      const list = await window.vela.sessions('local', id)
      return (
        list.some((session) => session.task === 'Reload probe') &&
        !list.some((session) => session.task === 'Reset probe')
      )
    },
    projectId,
    { timeout: 30_000 },
  )
  return listed.sessionId
}

/** A session's card in the project chat; the panel may show the same title. */
const cardIn = (page: Page, title: string) =>
  page
    .getByLabel('Project chat')
    .getByRole('button', { name: new RegExp(`Session, ${title}`) })

/**
 * Types into the composer with this label, then submits with Enter. Clicking the Send button
 * races the composer: the moment the text clears, the button is disabled or swapped for Stop, so
 * Playwright reports `element was detached from the DOM` and then waits out 30 s on a control that
 * is gone (the CI failure in #626). Enter keeps the field mounted. Callers still wait for their own
 * product signal — the answer, the alert, the restored draft.
 */
const sendIn = async (page: Page, label: string, text: string) => {
  // An expanded Thread sits over the project's own composer; type into the one in front.
  const sheet = page.getByRole('dialog').filter({ has: page.getByLabel(label) })
  const scope = (await sheet.count()) > 0 ? sheet : page
  const form = scope.locator('form').filter({ has: page.getByLabel(label) })
  const field = form.getByLabel(label)
  await field.fill(text)
  await field.press('Enter')
}

/**
 * Copies a rendered code block and proves the click wrote it.
 *
 * The committed answer is the assistant row without `data-streaming`: the live turn carries that
 * marker while a run is in progress, so waiting for the committed row keeps the click on a stable
 * element instead of following `.last()` as the live turn comes and goes (#626).
 *
 * The clipboard is not empty to begin with — the dev pass in the same CI job copies the same fixed
 * text through the same host writer, and a new app does not reset the system clipboard — so the
 * check first writes a distinct sentinel and only then accepts the expected value. A refusal
 * (`Could not copy`) fails here rather than being masked by what was already on the clipboard.
 */
const copyCode = async (
  page: Page,
  app: ElectronApplication | undefined,
  expected: string,
) => {
  const committed = page
    .locator('[data-role="assistant"]:not([data-streaming])')
    .last()
  await committed.waitFor({ timeout: 30_000 })
  const copy = committed.getByRole('button', { name: 'Copy', exact: true })
  const refused = committed.getByRole('button', {
    name: 'Could not copy',
    exact: true,
  })
  const sentinel = `vela-verify-${Date.now()}-${Math.random().toString(36).slice(2)}`
  if (app)
    await app.evaluate(
      ({ clipboard }, text) => clipboard.writeText(text),
      sentinel,
    )

  await copy.click({ timeout: 10_000 })
  const done = committed.getByRole('button', { name: 'Copied', exact: true })
  const deadline = Date.now() + 20_000
  for (;;) {
    if (app) {
      const text = await app.evaluate(({ clipboard }) => clipboard.readText())
      if (text === expected) return
      if (text !== sentinel)
        assert.fail(`Copying the code block wrote ${JSON.stringify(text)}`)
    } else if (await done.count()) {
      return
    }
    // The label replaces the button, so this is a count rather than reading a locator that may be
    // gone; the same is true of the success label above.
    if (await refused.count()) assert.fail('Copying the code block was refused')
    if (Date.now() > deadline) break
    await Bun.sleep(100)
  }
  assert.fail('Copying the code block did not report success')
}

/**
 * Clicks a control that closes or replaces itself when the click lands. Playwright treats that as
 * `element was detached from the DOM` and retries until it times out, even though the click did
 * happen. Only tolerated when the control is really gone; the caller still waits for the product
 * result, so a click that did nothing fails there.
 */
const clickThatCloses = async (locator: Locator, what: string) => {
  try {
    await locator.click({ timeout: 10_000 })
  } catch (error) {
    if ((await locator.count()) === 0) return
    throw new Error(
      `${what}: ${error instanceof Error ? error.message : error}`,
    )
  }
}

/**
 * Waits until a session has no live run. Input sent during a run steers it instead
 * of starting a new one, which is right for a person and wrong for a scripted queue.
 */
const waitForIdle = async (
  page: Page,
  sessionId: string,
  timeout = 30_000,
  channel = 'local',
) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const sessions = await page.evaluate(
      (channel) => window.vela.sessions(channel),
      channel,
    )
    const session = sessions.find((item) => item.sessionId === sessionId)
    if (
      session &&
      !session.runId &&
      session.state !== 'running' &&
      session.state !== 'queued'
    )
      return session
    await Bun.sleep(50)
  }
  throw new Error(`Session ${sessionId} never settled`)
}

/**
 * Samples every 10ms how many assistant turns hold `answer`, so a frame that draws it both as the
 * committed turn and under the live turn cannot pass unseen (#645). Start it before the send.
 */
const startAnswerTurnSampler = (page: Page, answer: string) =>
  page.evaluate((text) => {
    const holding = () =>
      [...document.querySelectorAll('[data-role="assistant"]')].filter((turn) =>
        (turn.textContent ?? '').includes(text),
      ).length
    let max = holding()
    const timer = window.setInterval(() => {
      const shown = holding()
      if (shown > max) max = shown
    }, 10)
    window.answerTurnSampler = {
      get max() {
        return max
      },
      stop: () => window.clearInterval(timer),
    }
  }, answer)

/** Stops the sampler once the run settled, and returns the most turns that ever held the answer. */
const stopAnswerTurnSampler = async (page: Page, sessionId: string) => {
  await waitForIdle(page, sessionId)
  return page.evaluate(() => {
    const sampler = window.answerTurnSampler
    sampler?.stop()
    window.answerTurnSampler = undefined
    return sampler?.max ?? 0
  })
}

/** The Local project the sidebar lists under this name. */
const projectNamed = async (page: Page, name: string) => {
  const projects = await page.evaluate(() => window.vela.projects())
  const project = projects.find((item) => item.name === name)
  assert(project, `No project named ${name}`)
  return project
}

const latestSessionId = async (
  page: Page,
  projectId: string,
  channel = 'local',
) => {
  const sessions = await page.evaluate(
    ({ channel, projectId }) => window.vela.sessions(channel, projectId),
    { channel, projectId },
  )
  const sorted = [...sessions].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  )
  const first = sorted[0]
  assert(first, `No session found for ${projectId}`)
  return first.sessionId
}

/** Waits for the recorded session to reach a state, which the window learns by event. */
const waitForSessionState = async (
  page: Page,
  projectId: string,
  task: string,
  state: string,
  timeout = 30_000,
  channel = 'local',
) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const sessions = await page.evaluate(
      ({ projectId, channel }) => window.vela.sessions(channel, projectId),
      { projectId, channel },
    )
    const session = sessions.find((item) => item.task === task)
    if (session?.state === state) return session
    await Bun.sleep(50)
  }
  throw new Error(`Session "${task}" never reached ${state}`)
}

/** Journey 2: thread created in Threads drawer, inspected in the expanded thread; running, Stop, continue, then fail. */
const journeyTwo = async (page: Page) => {
  const alpha = await projectNamed(page, 'Alpha')
  const main = page.locator('main')
  const focus = page.getByRole('dialog')
  const panel = page.getByRole('complementary', { name: 'Threads' })
  await waitForIdle(page, await latestSessionId(page, alpha.id))
  const backToList = panel.getByRole('button', { name: 'Back to threads' })
  if ((await backToList.count()) > 0) await backToList.click()
  await panel.getByRole('heading', { name: 'Threads', exact: true }).waitFor()

  await panel.getByRole('button', { name: 'New thread' }).click()
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await focus
    .getByRole('heading', { name: 'New thread', exact: true })
    .waitFor({ timeout: 10_000 })
  await focus.getByText('Not started', { exact: true }).waitFor()
  assert.equal(
    await focus.getByRole('button', { name: 'Resolve thread' }).count(),
    0,
  )
  await renameSession(focus, 'Fix the retry backoff')
  await sendIn(
    page,
    'Message Vela',
    'Fix the retry backoff in the agent and add a test',
  )

  const topic = (await waitForSessionState(
    page,
    alpha.id,
    'Fix the retry backoff',
    'done',
  ))!
  // Close the expanded thread to verify the inline Thread card renders with active highlight on click.
  await focus.getByRole('button', { name: 'Close expanded thread' }).click()
  await focus.waitFor({ state: 'detached' })
  const inlineCard = main
    .getByRole('region', { name: 'Project threads' })
    .getByRole('button', { name: /Fix the retry backoff/ })
  await inlineCard.waitFor({ timeout: 30_000 })
  await inlineCard.click()
  assert.equal(await inlineCard.getAttribute('aria-current'), 'true')
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await focus
    .getByRole('heading', { name: 'Fix the retry backoff', exact: true })
    .waitFor()
  checks.push(
    'Creating and renaming a Thread updates the inline Main session card, drawer list, and the expanded thread.',
  )
  await focus
    .getByText('I will read the retry module first.', { exact: true })
    .waitFor({ timeout: 30_000 })
  const thoughtBtn = focus.getByRole('button', { name: 'Thought', exact: true })
  await thoughtBtn.waitFor()
  assert.equal(
    await thoughtBtn.getAttribute('aria-expanded'),
    'false',
    'Completed thinking block starts collapsed',
  )
  await thoughtBtn.click()
  assert.equal(await thoughtBtn.getAttribute('aria-expanded'), 'true')
  await focus
    .getByText('Let me inspect the retry interval and sleep command.', {
      exact: true,
    })
    .waitFor()
  await thoughtBtn.click()
  checks.push(
    'Selecting the session opens it full-width with its title, reply, and collapsible thinking.',
  )

  await waitForIdle(page, topic.sessionId)
  await sendIn(page, 'Message Vela', 'Keep going')
  await waitForSessionState(page, alpha.id, 'Fix the retry backoff', 'running')
  const stateLine = focus.locator('[data-state]')
  await stateLine
    .getByText('bash', { exact: true })
    .waitFor({ timeout: 30_000 })
  const runningBash = focus.locator(
    '[data-tool-name="bash"][data-tool-status="running"]',
  )
  await runningBash.waitFor({ timeout: 30_000 })
  await runningBash
    .locator('pre')
    .getByText('tick-1')
    .waitFor({ timeout: 30_000 })
  const liveBashText = await runningBash.locator('pre').textContent()
  assert.ok(
    liveBashText && !liveBashText.includes('"content"'),
    'Live bash card decodes cumulative stdout snapshots instead of raw JSON',
  )
  const composerStop = focus.locator('form button[aria-label="Stop"]')
  await composerStop.waitFor()
  await focus.locator('span').getByText('Working', { exact: true }).waitFor()
  const composerInput = focus.getByLabel('Message Vela')
  await composerInput.fill('Steer while bash runs')
  const composerSend = focus.locator('form button[aria-label="Send"]')
  await composerSend.waitFor()
  assert.equal(await composerStop.count(), 1)
  await composerSend.click()
  await composerStop.waitFor()
  await focus
    .getByText('Steer while bash runs', { exact: true })
    .waitFor({ timeout: 30_000 })
  checks.push(
    'A running session shows one state word, decoded live bash output, and Stop alongside Send while steering.',
  )

  // The tool ended and the next streaming step hangs mid-turn before commit (#571 / S5a-2)
  await stateLine
    .getByText('bash', { exact: true })
    .waitFor({ state: 'detached', timeout: 30_000 })
  const doneBashToggle = focus.locator(
    '[data-tool-name="bash"][data-tool-status="done"] button',
  )
  await doneBashToggle.waitFor({ timeout: 30_000 })
  assert.equal(await doneBashToggle.getAttribute('aria-expanded'), 'false')
  await doneBashToggle.click()
  assert.equal(await doneBashToggle.getAttribute('aria-expanded'), 'true')
  const doneBashOutput = focus
    .locator('[data-tool-name="bash"][data-tool-status="done"] pre')
    .last()
  await doneBashOutput.getByText('tick-2').waitFor({ timeout: 30_000 })
  await doneBashToggle.click()
  const liveTurn = focus.locator('[data-streaming="true"]')
  await liveTurn.waitFor({ timeout: 30_000 })
  await liveTurn
    .getByText('Streaming live reply before stop.', { exact: true })
    .waitFor({ timeout: 30_000 })
  const liveThinkingBtn = liveTurn.getByRole('button', {
    name: /^(Thinking…|Thought)$/,
  })
  await liveThinkingBtn.waitFor()
  await liveThinkingBtn.click()
  await liveTurn
    .getByText('Checking streamed live reasoning.', { exact: true })
    .waitFor()
  await focus.locator('span').getByText('Working', { exact: true }).waitFor()
  checks.push(
    'Finished bash collapses with decoded output, and the next turn streams thinking and text live.',
  )

  await page.keyboard.press('Escape')
  await focus.waitFor({ state: 'detached' })
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await composerStop.waitFor()
  await composerInput.and(page.locator(':focus')).waitFor()
  await page.keyboard.type('keep going')
  assert.equal(
    await composerInput.inputValue(),
    'keep going',
    'Space types into the expanded Thread without stopping it',
  )
  await composerInput.fill('')
  await composerStop.click()
  await liveTurn.waitFor({ state: 'detached', timeout: 30_000 })
  await waitForSessionState(page, alpha.id, 'Fix the retry backoff', 'stopped')
  await waitForIdle(page, topic.sessionId)
  const steeredPersisted = await page.evaluate(
    async ({ sessionId }) => {
      const pageData = await window.vela.messages({ sessionId, limit: 50 })
      return pageData.messages.some(
        (m) => m.role === 'user' && m.text.includes('Steer while bash runs'),
      )
    },
    { sessionId: topic.sessionId },
  )
  assert.equal(
    steeredPersisted,
    true,
    'Submitted steering message persisted in daemon message history',
  )
  await focus.locator('span').getByText('Stopped', { exact: true }).waitFor()
  assert.equal(await focus.getByRole('button', { name: 'Stop' }).count(), 0)
  checks.push(
    'Stop ends the run: the state word says Stopped and Stop is gone.',
  )

  await sendIn(page, 'Message Vela', 'Try that again')
  await waitForSessionState(page, alpha.id, 'Fix the retry backoff', 'running')
  await focus
    .getByText('Retrying', { exact: true })
    .waitFor({ timeout: 30_000 })
  checks.push('A retried request shows Retrying while it waits.')

  // The backoff ended and the retried request is in flight, unanswered: the label must be gone (#571)
  await focus
    .getByText('Retrying', { exact: true })
    .waitFor({ state: 'detached', timeout: 30_000 })
  assert.equal(
    await page.evaluate(
      async ({ projectId }) => {
        const sessions = await window.vela.sessions('local', projectId)
        return sessions.find((item) => item.task === 'Fix the retry backoff')
          ?.state
      },
      { projectId: alpha.id },
    ),
    'running',
    'the retried request is still pending when Retrying is gone',
  )
  checks.push(
    'Retrying ends with its backoff, while the retried request is still pending.',
  )

  await focus.getByRole('button', { name: 'Stop' }).first().click()
  await waitForSessionState(page, alpha.id, 'Fix the retry backoff', 'stopped')
  await waitForIdle(page, topic.sessionId)

  await sendIn(page, 'Message Vela', 'Continue')
  await focus
    .getByText('Continued after the stop.', { exact: true })
    .waitFor({ timeout: 30_000 })
  await waitForSessionState(page, alpha.id, 'Fix the retry backoff', 'done')
  checks.push('A new message continues the stopped session and it finishes.')

  await waitForIdle(page, topic.sessionId)
  await sendIn(page, 'Message Vela', 'Now fail')
  const failure = focus.getByRole('alert')
  await failure.waitFor({ timeout: 30_000 })
  await failure
    .getByText('Vela stopped on an error.', { exact: true })
    .waitFor()
  await focus.locator('span').getByText('Stopped', { exact: true }).waitFor()
  await failure.getByRole('button', { name: 'Retry', exact: true }).waitFor()
  const errorOrder = await focus
    .getByRole('region', { name: 'Session messages' })
    .evaluate((region) => {
      const children = [...region.children]
      const alertIndex = children.findIndex(
        (el) => el.getAttribute('role') === 'alert',
      )
      return alertIndex === children.length - 1
    })
  assert(errorOrder, 'Error card renders at the failure point after messages')
  assert(
    (await failure.textContent())?.includes('invalid api key'),
    'The card carries what the provider said',
  )
  assert.equal(
    await focus
      .locator('[data-role="assistant"]')
      .getByText(/Check the error above/)
      .count(),
    0,
    'The reply the card repeats is hidden',
  )
  checks.push(
    'A failed run shows Stopped, places one error card at the failure point, and hides the reply that repeats it.',
  )

  await themes(page, 'journey-2')
  await page.setViewportSize({ width: 800, height: 600 })
  await noOverflow(page)
  await snapshot(page, 'journey-2-minimum')
  await page.setViewportSize({ width: 1280, height: 800 })
  checks.push(
    'The expanded Thread fits at 800px without overflowing the window.',
  )
}

const projectEdges = async (row: Locator) => {
  const item = row.locator('..')
  const dot = row.locator('span[aria-hidden="true"]:last-child')
  assert.equal(await item.locator('button').count(), 1, 'No inline action')
  const right = await row.evaluate((el) => el.getBoundingClientRect().right)
  assert.equal(
    right,
    await item.evaluate((el) => el.getBoundingClientRect().right),
    'The project fills its list item',
  )
  return {
    right,
    dotRight: await dot.evaluate((el) => el.getBoundingClientRect().right),
  }
}

async function verifySelectedProject(
  page: Page,
  row: Locator,
  unselected: Awaited<ReturnType<typeof projectEdges>>,
) {
  const checkRow = async () => {
    assert.equal(await row.getAttribute('aria-current'), 'page')
    assert.deepEqual(
      await projectEdges(row),
      unselected,
      'Selection keeps the row and status dot aligned',
    )
  }
  await checkRow()
  await row.hover()
  await checkRow()
  await page.mouse.move(0, 0)
  await checkRow()
  await row.press('Shift+Tab')
  await page.keyboard.press('Tab')
  assert(await row.evaluate((button) => button.matches(':focus-visible')))
  await checkRow()
}

/** Journey 3: a thread that asks a question, from Home to the answer and Resolve/Reopen. */
const journeyThree = async (page: Page) => {
  const alpha = await projectNamed(page, 'Alpha')
  const focus = page.getByRole('dialog')
  const panel = page.getByRole('complementary', { name: 'Threads' })
  const topic = await waitForSessionState(
    page,
    alpha.id,
    'Fix the retry backoff',
    'stopped',
  )

  await focus
    .getByRole('heading', { name: 'Fix the retry backoff', exact: true })
    .waitFor()
  await waitForIdle(page, topic.sessionId)
  await sendIn(page, 'Message Vela', 'Ask me which colour to use')

  // The failed run's card is gone once the next run starts, so its recorded reply
  // is back: the failure keeps exactly one visible record at a time.
  await focus
    .locator('[data-role="assistant"]')
    .getByText(/Task failed: invalid api key/)
    .waitFor({ timeout: 30_000 })
  checks.push(
    'Starting the next run drops the error card and shows the failed reply again.',
  )

  await waitForSessionState(page, alpha.id, 'Fix the retry backoff', 'waiting')
  await focus.locator('span').getByText('Needs you', { exact: true }).waitFor()
  await focus
    .getByText('Which colour should I use?', { exact: true })
    .waitFor({ timeout: 30_000 })
  await themes(page, 'journey-3')
  await focus.getByLabel('Custom reply').fill('Blue or green')
  await focus.getByRole('button', { name: 'Close expanded thread' }).click()
  await focus.waitFor({ state: 'detached' })
  assert.equal(
    await panel.getByLabel('Custom reply').inputValue(),
    'Blue or green',
  )
  await page
    .getByRole('banner')
    .getByText('Waiting for you', { exact: true })
    .waitFor()
  checks.push(
    'A thread that needs an answer shows Needs you, its question and the header label.',
  )

  await panel.getByRole('button', { name: 'Back to threads' }).click()
  await panel
    .getByRole('region', { name: 'Waiting on you' })
    .getByRole('button', { name: /Fix the retry backoff/ })
    .waitFor()
  checks.push('The Threads drawer groups it under Waiting on you.')

  // A question from Home opens Main session in center and drills the Threads drawer to the thread.
  await panel.getByRole('button', { name: 'Close threads' }).click()
  await panel.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Home', exact: true }).click()
  const need = page.getByRole('button', {
    name: /Which colour should I use\?/,
  })
  await need.waitFor({ timeout: 30_000 })
  assert(
    (await need.textContent())?.includes('Alpha · Local'),
    'The row names its project and tag',
  )
  checks.push('Home leads with it under Needs you, naming its project and tag.')

  const projectRow = page.getByLabel('Sidebar').getByRole('button', {
    name: 'Alpha Local',
  })
  const unselected = await projectEdges(projectRow)
  await need.click()
  await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
  await verifySelectedProject(page, projectRow, unselected)
  await panel.getByText('Fix the retry backoff', { exact: true }).waitFor()
  checks.push(
    'A question opened from Home opens Alpha and drills Threads to the thread.',
  )
  await waitForIdle(page, topic.sessionId)
  const drawerInput = panel.getByLabel('Message Vela')
  assert.equal(await drawerInput.inputValue(), '')
  assert.equal(
    await panel.getByLabel('Custom reply').inputValue(),
    'Blue or green',
  )
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  assert.equal(
    await focus.getByLabel('Custom reply').inputValue(),
    'Blue or green',
  )
  await page.keyboard.press('Escape')
  await focus.waitFor({ state: 'detached' })
  await drawerInput.fill('Blue')
  await drawerInput.press('Enter')
  await panel
    .getByText('Blue it is.', { exact: true })
    .waitFor({ timeout: 30_000 })
  await waitForSessionState(page, alpha.id, 'Fix the retry backoff', 'done')
  checks.push(
    'Answering in the Threads drawer clears the state and finishes the run.',
  )

  // Resolve -> collapsed Resolved group -> expand -> Reopen round-trip.
  await panel.getByRole('button', { name: 'Resolve thread' }).click()
  await panel.getByRole('button', { name: 'Back to threads' }).click()
  const resolvedToggle = panel.getByRole('button', { name: /Resolved/ })
  await resolvedToggle.waitFor({ timeout: 10_000 })
  assert.equal(await resolvedToggle.getAttribute('aria-expanded'), 'false')
  await resolvedToggle.click()
  const resolvedItem = panel.getByRole('button', {
    name: /Fix the retry backoff/,
  })
  await resolvedItem.waitFor({ timeout: 10_000 })
  await resolvedItem.click()
  await setNextContextMenuChoice('Reopen thread')
  await panel.getByRole('button', { name: 'Thread actions' }).click()
  await panel.getByRole('button', { name: 'Resolve thread' }).waitFor()
  checks.push(
    'Resolve moves a thread into collapsed Resolved, and Reopen restores it.',
  )

  await page.getByRole('button', { name: 'Home', exact: true }).click()
  await page.getByText('Nothing needs you right now.').waitFor()
  assert.equal(
    await page
      .getByRole('button', { name: /Which colour should I use\?/ })
      .count(),
    0,
  )
  checks.push('Home no longer lists the answered session as needing you.')
}

/** Journey 4: two projects, their own histories and places, then a restart. */
const journeyFour = async (page: Page) => {
  const sidebar = page.getByLabel('Sidebar')
  const main = page.locator('main')
  const focus = page.getByRole('dialog')
  const closeFocus = async () => {
    await focus.getByRole('button', { name: 'Close expanded thread' }).click()
    await focus.waitFor({ state: 'detached' })
  }
  const panel = page.getByRole('complementary', { name: 'Threads' })
  await sidebar.getByRole('button', { name: 'New project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Folder path').fill(beta)
  await dialog.getByLabel('Name').fill('Beta')
  await clickThatCloses(
    dialog.getByRole('button', { name: 'Create project' }),
    'Create project',
  )
  await page.getByRole('heading', { name: 'Beta', exact: true }).waitFor()
  await sendIn(page, 'Message Vela in this project', 'What is in Beta?')
  await page
    .getByText('Beta answer', { exact: true })
    .waitFor({ timeout: 30_000 })
  checks.push('A second project opens on its own empty Main session.')

  const betaProject = await projectNamed(page, 'Beta')
  await waitForIdle(page, await latestSessionId(page, betaProject.id))
  await panel.getByRole('button', { name: 'New thread' }).click()
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await focus
    .getByRole('heading', { name: 'New thread', exact: true })
    .waitFor()
  const betaName = focus.getByLabel('Session name', { exact: true })
  await setNextContextMenuChoice('Rename session')
  await focus.getByRole('button', { name: 'Thread actions' }).click()
  await betaName.fill('Write the Beta notes')

  // The issue's own scenario: a sidebar refresh that reloads the whole session list must leave an
  // open rename alone (#631).
  const probeId = await reloadSessionList(page, betaProject.id)
  assert.equal(
    await betaName.inputValue(),
    'Write the Beta notes',
    'The draft survives a session-list reload',
  )
  assert(
    await betaName.evaluate((field) => field === document.activeElement),
    'The name field keeps focus across a session-list reload',
  )
  await snapshot(page, 'journey-4-rename-after-reload')

  // Leave the thread for Reload probe (remounting SessionView), then come back and verify the draft survives.
  await closeFocus()
  await panel.getByRole('button', { name: 'Back to threads' }).click()
  await panel.getByRole('button', { name: /Reload probe/ }).click()
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await focus
    .getByRole('heading', { name: 'Reload probe', exact: true })
    .waitFor()
  await closeFocus()
  await panel.getByRole('button', { name: 'Back to threads' }).click()
  await panel
    .getByRole('listitem')
    .getByRole('button', { name: /New thread/ })
    .click()
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await betaName.waitFor({ timeout: 10_000 })
  assert.equal(
    await betaName.inputValue(),
    'Write the Beta notes',
    'The draft comes back with the session it belongs to',
  )
  assert(
    await betaName.evaluate((field) => field === document.activeElement),
    'The restored name field takes focus',
  )
  await betaName.press('Enter')
  await focus
    .getByRole('heading', { name: 'Write the Beta notes', exact: true })
    .waitFor({ timeout: 30_000 })
  await closeFocus()
  await panel.getByRole('button', { name: 'Back to threads' }).click()
  const betaRow = panel.getByRole('button', { name: /Write the Beta notes/ })
  await betaRow.waitFor({ timeout: 30_000 })
  await betaRow.click()
  await snapshot(page, 'journey-4-rename-submitted')
  checks.push(
    'A session-list reload leaves an open rename in place, and a remount keeps its draft, focus, and rename target.',
  )
  await page.evaluate(
    (sessionId) => window.vela.deleteSession({ sessionId }),
    probeId,
  )

  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await sendIn(page, 'Message Vela', 'Write the Beta notes')
  const betaTopic = await waitForSessionState(
    page,
    betaProject.id,
    'Write the Beta notes',
    'done',
  )
  await waitForIdle(page, betaTopic.sessionId)
  checks.push("Asking Beta for a thread completes inside Beta's thread.")
  await closeFocus()

  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await page
    .getByText('Alpha answer', { exact: true })
    .waitFor({ timeout: 30_000 })
  assert.equal(await page.getByText('Beta answer', { exact: true }).count(), 0)
  checks.push(
    'Switching back to a project shows its Main session history, not the other one.',
  )

  const alpha = await projectNamed(page, 'Alpha')
  await waitForIdle(page, await latestSessionId(page, alpha.id))
  await sendIn(page, 'Message Vela in this project', 'Summarise this folder')
  const last = page.getByText('Paragraph 40 of a long answer from Vela.')
  await last.waitFor({ timeout: 30_000 })
  const chat = main.getByLabel('Session messages')
  const place = await chat.evaluate((node) => {
    node.scrollTop = 120
    return node.scrollTop
  })
  assert(place > 0, 'The answer left the chat scrollable')
  await sidebar.getByRole('button', { name: 'Beta Local' }).click()
  await page.getByText('Beta answer', { exact: true }).waitFor()
  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await last.waitFor({ timeout: 30_000 })
  await page.waitForFunction(
    (expected) =>
      Math.abs(
        (document.querySelector<HTMLElement>(
          'main [aria-label="Session messages"]',
        )?.scrollTop ?? 0) - expected,
      ) < 8,
    place,
  )
  checks.push('A conversation comes back where it was left.')

  if (
    (await panel.getByRole('button', { name: 'Back to threads' }).count()) > 0
  ) {
    await panel.getByRole('button', { name: 'Back to threads' }).click()
  }
  await panel
    .getByRole('button', { name: /Fix the retry backoff/ })
    .waitFor({ timeout: 30_000 })
  checks.push("Alpha's Threads drawer lists the thread started in it.")

  await panel.getByRole('button', { name: /Fix the retry backoff/ }).click()
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  await focus.getByLabel('Message Vela').fill('an unsent reply')
  await closeFocus()
  await page.getByRole('button', { name: 'Home', exact: true }).click()
  await page
    .getByRole('region', { name: 'Recent sessions' })
    .getByRole('button', { name: /Write the Beta notes/ })
    .click()
  await page.getByRole('heading', { name: 'Beta', exact: true }).waitFor()
  await panel.getByTitle('Write the Beta notes').waitFor()
  assert.equal(
    await panel.getByLabel('Message Vela').inputValue(),
    '',
    "The other session's draft does not follow",
  )
  assert.equal(
    await panel.getByText('Fix the retry backoff', { exact: true }).count(),
    0,
    "Beta's drawer never shows Alpha's thread",
  )
  checks.push(
    'Leaving a session through Home and opening another project resets the drawer to that project.',
  )

  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await panel.getByRole('button', { name: /Fix the retry backoff/ }).click()
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  assert.equal(
    await focus.getByLabel('Message Vela').inputValue(),
    'an unsent reply',
    "The session's own draft comes back",
  )
  await focus.getByLabel('Message Vela').fill('')
  await closeFocus()
  checks.push('An unsent reply stays with the session it was typed in.')

  await sidebar.getByRole('button', { name: 'Beta Local' }).click()
  // Switching projects resets the drawer to the list on its own, so the back button can go
  // away under the click.
  await panel
    .getByRole('button', { name: 'Back to threads' })
    .click({ timeout: 2_000 })
    .catch(() => {})
  await panel.getByRole('button', { name: /Write the Beta notes/ }).waitFor()
  assert.equal(
    await panel.getByRole('button', { name: /Fix the retry backoff/ }).count(),
    0,
  )
  checks.push("Beta's Threads drawer has no thread from Alpha.")

  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await page.getByText('Alpha answer', { exact: true }).waitFor()
  await noOverflow(page)
  await themes(page, 'journey-4')
}

/** Local wall clock, which is the timezone the host resolves a one-off `at` in. */
const localTime = (offsetMs: number) => {
  const at = new Date(Date.now() + offsetMs)
  const pad = (value: number) => String(value).padStart(2, '0')
  return {
    date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
    time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
  }
}

/** The host's own view of one chat's routines, which every row must match. */
const routinesIn = (page: Page, chatId: string) =>
  page.evaluate((id) => window.vela.listRoutines('local', id), chatId)

/** Journey 5: a routine created, edited and cancelled on its own page. */
const journeyFive = async (page: Page) => {
  const sidebar = page.getByLabel('Sidebar')
  const main = page.locator('main')
  const alpha = await projectNamed(page, 'Alpha')

  await sidebar.getByRole('button', { name: 'Routines' }).click()
  await page.getByRole('heading', { name: 'Routines', exact: true }).waitFor()
  const alphaGroup = main.getByRole('region', { name: 'Alpha' })
  await alphaGroup.getByText('No routines yet.').waitFor()
  const selected = sidebar.getByRole('button', { name: 'Routines' })
  const background = () =>
    selected.evaluate(async (node) => {
      await Promise.all(
        node.getAnimations().map((animation) => animation.finished),
      )
      return getComputedStyle(node).backgroundColor
    })
  await page.emulateMedia({ colorScheme: 'dark' })
  await main.hover()
  const activeColor = await background()
  await selected.hover()
  assert.equal(
    await background(),
    activeColor,
    'Hover keeps the current row selected in dark mode',
  )
  await page.emulateMedia({ colorScheme: null })
  checks.push('Routines opens from the sidebar, grouped by project.')

  // A fresh project with 0 messages is available immediately as a routine target without any first-message gate.
  await sidebar.getByRole('button', { name: 'New project' }).click()
  const newProject = page.getByRole('dialog')
  await newProject.getByLabel('Folder path').fill(gamma)
  await newProject.getByLabel('Name').fill('Gamma')
  await clickThatCloses(
    newProject.getByRole('button', { name: 'Create project' }),
    'Create project',
  )
  await newProject.waitFor({ state: 'hidden' })
  await sidebar.getByRole('button', { name: 'Routines' }).click()
  const gammaGroup = main.getByRole('region', { name: 'Gamma' })
  await gammaGroup.getByText('No routines yet.', { exact: true }).waitFor()
  assert.equal(
    await gammaGroup.getByRole('alert').count(),
    0,
    'A fresh project with no messages shows no host error',
  )
  checks.push(
    'A fresh project with no messages is ready for routines right away.',
  )

  const twoDays = localTime(2 * 86_400_000)
  const dialog = page.getByRole('dialog')
  const fillNewRoutine = async () => {
    await page.getByRole('button', { name: 'New routine' }).click()
    await dialog.getByRole('heading', { name: 'New routine' }).waitFor()
    await dialog.getByLabel('What Vela should do').fill('Review the report')
    await dialog.getByLabel('Date').fill(twoDays.date)
    await dialog.getByLabel('Time').fill('09:00')
  }
  await fillNewRoutine()
  const where = dialog.getByRole('combobox', { name: 'Where', exact: true })
  await where.press('ArrowDown')
  const listbox = page.getByRole('listbox')
  await listbox.waitFor()
  const places = await listbox.getByRole('option').allTextContents()
  for (const label of [
    'Alpha · Project default',
    'Alpha · session “Fix the retry backoff”',
    'Beta · Project default',
    'Beta · session “Write the Beta notes”',
    'Gamma · Project default',
  ])
    assert(
      places.includes(label),
      `Where offers ${label}, and offers ${places.join(', ')}`,
    )
  await where.press('Escape')
  await listbox.waitFor({ state: 'hidden' })
  assert(await dialog.isVisible(), 'Escape closes only the listbox')
  assert(await where.evaluate((node) => node === document.activeElement))
  assert.equal(
    await dialog.getByLabel('What Vela should do').inputValue(),
    'Review the report',
    'The first Escape preserves the draft',
  )
  await where.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await fillNewRoutine()
  await pick(page, where, 'Alpha · Project default')
  await clickThatCloses(
    dialog.getByRole('button', { name: 'Create routine' }),
    'Create routine',
  )
  await dialog.waitFor({ state: 'hidden' })

  const created = (await routinesIn(page, alpha.id)).routines
  assert.equal(created.length, 1)
  const routine = created[0]!
  assert.equal(routine.message, 'Review the report')
  assert.equal(routine.target, 'Project default')
  assert.notEqual(routine.nextRun, null)
  await alphaGroup.getByText('Review the report', { exact: true }).waitFor()
  await alphaGroup.getByText(routine.scheduleText, { exact: true }).waitFor()
  await alphaGroup
    .getByText(`Next: ${routine.nextRun}`, { exact: true })
    .waitFor()
  await alphaGroup
    .getByText('Project default · set by You', { exact: true })
    .waitFor()
  checks.push(
    'A new routine lists with what it does, where, who set it and the host’s next run.',
  )

  await alphaGroup
    .getByRole('button', { name: 'Edit routine: Review the report' })
    .click()
  await dialog.getByRole('heading', { name: 'Edit routine' }).waitFor()
  assert.equal(await dialog.getByLabel('Date').inputValue(), twoDays.date)
  assert.equal(await dialog.getByLabel('Time').inputValue(), '09:00')
  await dialog.getByText('Project default', { exact: true }).waitFor()
  await snapshot(page, 'journey-5-edit')
  await dialog.getByLabel('Time').fill('10:30')
  await clickThatCloses(
    dialog.getByRole('button', { name: 'Save' }),
    'Save routine',
  )
  await dialog.waitFor({ state: 'hidden' })

  const edited = (await routinesIn(page, alpha.id)).routines[0]!
  assert.equal(edited.id, routine.id)
  assert.equal(edited.message, 'Review the report')
  assert.notEqual(edited.nextRun, routine.nextRun, 'The new time has a new run')
  await alphaGroup
    .getByText(`Next: ${edited.nextRun}`, { exact: true })
    .waitFor()
  checks.push(
    'Edit changes the time in place, the message and id stay, and the row shows the new next run.',
  )

  // A repeated routine in one session, three hours out so it cannot fire during the run.
  await page.getByRole('button', { name: 'New routine' }).click()
  await dialog.getByRole('heading', { name: 'New routine' }).waitFor()
  await dialog.getByLabel('What Vela should do').fill('Check the CI log')
  await dialog.getByRole('button', { name: 'Repeat' }).click()
  await dialog.getByLabel('Time').fill(localTime(3 * 3_600_000).time)
  await snapshot(page, 'journey-5-repeat')
  await where.press('Home')
  const target = 'Alpha · session “Fix the retry backoff”'
  const options = listbox.getByRole('option')
  await listbox.waitFor()
  const index = (await options.allTextContents()).indexOf(target)
  assert(index >= 0)
  for (let step = 0; step < index; step += 1) await where.press('ArrowDown')
  const targetId = await options.nth(index).getAttribute('id')
  assert(targetId)
  await where
    .and(page.locator(`[aria-activedescendant="${targetId}"]`))
    .waitFor()
  await where.press('Enter')
  await listbox.waitFor({ state: 'hidden' })
  assert(
    await dialog.isVisible(),
    'Choosing with Enter does not create the routine',
  )
  await clickThatCloses(
    dialog.getByRole('button', { name: 'Create routine' }),
    'Create routine',
  )
  await dialog.waitFor({ state: 'hidden' })

  const topic = (await routinesIn(page, alpha.id)).routines.find(
    (item) => item.message === 'Check the CI log',
  )!
  assert.equal(topic.target, 'Session: Fix the retry backoff')
  await alphaGroup.getByText('Check the CI log', { exact: true }).waitFor()
  await alphaGroup
    .getByText('Session: Fix the retry backoff · set by You', { exact: true })
    .waitFor()
  await alphaGroup
    .getByText(`Next: ${topic.nextRun}`, { exact: true })
    .waitFor()
  checks.push(
    'A routine can answer in a topic, named the way the host names it.',
  )

  const deleteRoutine = alphaGroup.getByRole('button', {
    name: 'Delete routine: Review the report',
  })
  await deleteRoutine.click()
  await alphaGroup
    .getByText('Review the report', { exact: true })
    .waitFor({ state: 'detached' })
  const undoRoutineBtn = page.getByRole('button', {
    name: 'Undo',
    exact: true,
  })
  await undoRoutineBtn.waitFor()
  await undoRoutineBtn.click()
  await alphaGroup.getByText('Review the report', { exact: true }).waitFor()
  assert.equal((await routinesIn(page, alpha.id)).routines.length, 2)
  await deleteRoutine.click()
  await alphaGroup
    .getByText('Review the report', { exact: true })
    .waitFor({ state: 'detached' })
  await alphaGroup.getByText('Check the CI log', { exact: true }).waitFor()
  assert.equal((await routinesIn(page, alpha.id)).routines.length, 1)
  checks.push(
    'Undo restores a deleted routine; deleting again removes it and leaves the other one.',
  )

  const yesterday = localTime(-86_400_000)
  await page.getByRole('button', { name: 'New routine' }).click()
  await dialog.getByRole('heading', { name: 'New routine' }).waitFor()
  await dialog.getByLabel('What Vela should do').fill('Write the weekly note')
  const create = dialog.getByRole('button', { name: 'Create routine' })
  await create.click({ trial: true })
  await dialog.getByLabel('Date').fill(yesterday.date)
  await dialog.getByLabel('Time').fill('09:00')
  await dialog
    .getByRole('alert')
    .filter({ hasText: 'Choose a future date and time.' })
    .waitFor()
  assert(await create.isDisabled())
  await assert.rejects(
    page.evaluate(
      ({ chatId, at }) =>
        window.vela.createRoutine(
          'local',
          { chatId },
          { message: 'Write the weekly note', schedule: { at } },
        ),
      { chatId: alpha.id, at: `${yesterday.date}T09:00` },
    ),
    /A one-off routine must be in the future/,
  )
  assert.equal((await routinesIn(page, alpha.id)).routines.length, 1)
  await snapshot(page, 'journey-5-rejected')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await dialog.waitFor({ state: 'hidden' })
  checks.push(
    'A past schedule is blocked in the dialog and rejected by the host.',
  )

  await noOverflow(page)
  await themes(page, 'journey-5')
}

/** What the page saw when the reader turned to a streaming turn's reasoning. */
type LiveReasoningTurn =
  | { found: false }
  | {
      found: true
      /** The toggle the reader turned to belonged to a turn that was still streaming. */
      liveAtTurn: boolean
      /** The keyboard was on the live toggle when the reader turned to it. */
      focusedAtTurn: boolean
      /** That turn's reasoning is open — in the live turn, or in the message that replaced it. */
      opened: boolean
    }

/**
 * Turns to the reasoning of the turn that is still streaming: focuses its toggle, opens it, and
 * reads what happened, all inside the page in one task.
 *
 * The activation cannot be a pointer click: the conversation follows the streaming answer and
 * re-scrolls on every frame, so the toggle moves out from under the pointer between Playwright's
 * hit test and the click (#647). Neither can "who has the keyboard" be asked from here afterwards:
 * on a stalled CI runner the rest of the stream finished between the click and the question, the
 * committed message replaced the live turn, and the assertion read a toggle that had left the page
 * — `false !== true` in journey 7 at the third turn. The same failure is reproduced on baseline
 * `b5873dc3` by holding that window open for 2.5 s, so it is the round trip, not the commit
 * hand-off (#645 review). Reading inside the same task as the activation leaves no window at all.
 */
const turnToLiveReasoning = (page: Page) =>
  page.evaluate(async (): Promise<LiveReasoningTurn> => {
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-streaming="true"] [data-thinking-session] button[aria-expanded]',
    )
    if (!toggle) return { found: false }
    toggle.focus()
    const liveAtTurn = toggle.closest('[data-streaming="true"]') !== null
    const focusedAtTurn = document.activeElement === toggle
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click()
    // Let React flush the open state before it is read, still inside this task.
    await new Promise((done) => setTimeout(done, 0))
    const live = toggle.isConnected
    // A commit that landed in that moment hands the block over: read the message that took it.
    const committed = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-role="assistant"]:not([data-streaming]) [data-thinking-session] button[aria-expanded]',
      ),
    ].at(-1)
    return {
      found: true,
      liveAtTurn,
      focusedAtTurn,
      opened:
        (live ? toggle : committed)?.getAttribute('aria-expanded') === 'true',
    }
  })

/**
 * Journey 7: reasoning opened during a stream stays open, and keeps the keyboard focus, once that
 * answer commits into the conversation (#637).
 */
const journeySeven = async (
  page: Page,
  releaseAnswer: { first: () => void; third: () => void; fourth: () => void },
) => {
  const sidebar = page.getByLabel('Sidebar')
  await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
  await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
  const panel = page.getByRole('complementary', { name: 'Threads' })
  const alphaProject = await projectNamed(page, 'Alpha')
  const showThreads = page.getByRole('button', { name: 'Show threads' })
  if ((await showThreads.count()) > 0) await showThreads.click()
  const backToThreads = panel.getByRole('button', { name: 'Back to threads' })
  if ((await backToThreads.count()) > 0) await backToThreads.click()
  await panel.getByRole('button', { name: 'New thread' }).click()
  await panel.getByRole('button', { name: 'Expand thread' }).click()
  const focus = page.getByRole('dialog')
  await renameSession(focus, 'Keep the reasoning open')
  const sessionId = await latestSessionId(page, alphaProject.id)
  await waitForIdle(page, sessionId)

  await sendIn(page, 'Message Vela', 'Reason about this before you answer')
  const liveTurn = focus.locator('[data-streaming="true"]')
  await liveTurn.waitFor({ timeout: 30_000 })
  const liveToggle = liveTurn.getByRole('button', {
    name: /^(Thinking…|Thought)$/,
  })
  await liveToggle.waitFor({ timeout: 30_000 })
  const firstTurned = await turnToLiveReasoning(page)
  assert(firstTurned.found, 'The first answer is still streaming')
  assert.equal(
    firstTurned.liveAtTurn,
    true,
    'The first reasoning the reader turned to belonged to a streaming turn',
  )
  assert.equal(
    firstTurned.focusedAtTurn,
    true,
    'Turning to the live reasoning puts the keyboard on its toggle',
  )
  assert.equal(
    firstTurned.opened,
    true,
    'The live reasoning toggle opens when the reader turns to it',
  )
  await liveTurn.getByText(openReasoningLine).first().waitFor()
  releaseAnswer.first()
  checks.push(
    'Opening the reasoning of a streamed answer shows what the model is thinking.',
  )

  // The answer is committed as a message, which replaces the live turn's reasoning block.
  const committed = focus
    .locator('[data-role="assistant"]:not([data-streaming])')
    .last()
  await committed
    .getByText(openReasoningAnswer, { exact: true })
    .waitFor({ timeout: 30_000 })
  const committedToggle = committed.getByRole('button', {
    name: 'Thought',
    exact: true,
  })
  await committedToggle.waitFor({ timeout: 30_000 })
  assert.equal(
    await committedToggle.getAttribute('aria-expanded'),
    'true',
    'The committed reasoning block stays open once the stream ends',
  )
  await committed
    .getByText(openReasoningLine)
    .first()
    .waitFor({ timeout: 30_000 })
  const focusedNow = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null
    if (!active) return 'nothing'
    const owner = active.closest('[data-role], [data-streaming]')
    const place =
      owner?.getAttribute('data-role') ??
      owner?.getAttribute('data-streaming') ??
      'the window'
    return `${active.tagName.toLowerCase()} "${(active.getAttribute('aria-label') ?? active.textContent ?? '').slice(0, 30)}" in ${place}`
  })
  assert.equal(
    await committedToggle.evaluate((node) => node === document.activeElement),
    true,
    `The committed reasoning toggle keeps the keyboard focus (focus is on ${focusedNow})`,
  )
  await waitForIdle(page, sessionId)
  await sendIn(page, 'Message Vela', 'Reason once more, then answer')
  await focus
    .getByText(secondReasoningAnswer, { exact: true })
    .waitFor({ timeout: 30_000 })
  await waitForSessionState(
    page,
    alphaProject.id,
    'Keep the reasoning open',
    'done',
  )

  // Two turns of reasoning now sit in one conversation: opening one leaves the other alone (#637).
  const turns = focus.locator(
    '[data-role="assistant"]:not([data-streaming]) [data-thinking-session]',
  )
  await turns.nth(1).waitFor({ timeout: 30_000 })
  assert.equal(await turns.count(), 2, 'Both reasoning turns are on screen')
  const firstToggle = turns
    .nth(0)
    .getByRole('button', { name: 'Thought', exact: true })
  const secondToggle = turns
    .nth(1)
    .getByRole('button', { name: 'Thought', exact: true })
  assert.equal(
    await firstToggle.getAttribute('aria-expanded'),
    'true',
    'The turn whose reasoning was opened while it streamed is still the open one',
  )
  assert.equal(
    await secondToggle.getAttribute('aria-expanded'),
    'false',
    'The turn that just answered starts collapsed',
  )
  await secondToggle.click()
  assert.equal(await secondToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(
    await firstToggle.getAttribute('aria-expanded'),
    'true',
    'Opening one turn of reasoning leaves the other exactly as it was',
  )
  await firstToggle.click()
  assert.equal(await firstToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(
    await secondToggle.getAttribute('aria-expanded'),
    'true',
    'Collapsing one turn of reasoning leaves the other exactly as it was',
  )
  await waitForIdle(page, sessionId)

  // The other half of the focus rule: a reader who leaves the toggle for the composer keeps that
  // focus. Opening the reasoning and where the keyboard is are separate claims (#637).
  await sendIn(page, 'Message Vela', 'Reason once more, then answer elsewhere')
  const thirdLive = focus.locator('[data-streaming="true"]')
  await thirdLive.waitFor({ timeout: 30_000 })
  const thirdLiveToggle = thirdLive.getByRole('button', {
    name: /^(Thinking…|Thought)$/,
  })
  await thirdLiveToggle.waitFor({ timeout: 30_000 })
  const thirdTurned = await turnToLiveReasoning(page)
  assert(thirdTurned.found, 'The third answer is still streaming')
  assert.equal(
    thirdTurned.liveAtTurn,
    true,
    'The reader turned to the third turn while it was still streaming',
  )
  assert.equal(
    thirdTurned.opened,
    true,
    'The third turn reasoning opens when the reader turns to it',
  )
  assert.equal(
    thirdTurned.focusedAtTurn,
    true,
    'Turning to it put the keyboard on the live reasoning toggle',
  )
  await thirdLive.getByText(movedAwayReasoningLine).first().waitFor()
  // Scope the checks to the assistant message that stays after the live turn hands it over.
  const committedThird = focus
    .locator('[data-role="assistant"]:not([data-streaming])')
    .filter({ hasText: movedAwayReasoningAnswer })
    .last()
  const committedThirdToggle = committedThird.getByRole('button', {
    name: 'Thought',
    exact: true,
  })
  // The reader moves on to write the next message while this one is still streaming, and the
  // answer has still not committed: the move comes first, the commit after it (review round 2).
  const composer = focus.getByLabel('Message Vela')
  await composer.click()
  const movedAway = await page.evaluate((answer) => {
    const active = document.activeElement as HTMLElement | null
    const committed = [
      ...document.querySelectorAll(
        '[data-role="assistant"]:not([data-streaming])',
      ),
    ].filter((turn) => (turn.textContent ?? '').includes(answer)).length
    return {
      committed,
      isComposer: active?.getAttribute('aria-label') === 'Message Vela',
      tag: active?.tagName ?? 'nothing',
      label: active?.getAttribute('aria-label') ?? '',
    }
  }, movedAwayReasoningAnswer)
  assert.equal(
    movedAway.committed,
    0,
    'The third answer had not committed when the reader moved to the composer',
  )
  assert.equal(
    await committedThird.count(),
    0,
    'The committed third turn did not exist yet when the reader moved away',
  )
  assert.equal(
    movedAway.isComposer,
    true,
    `The keyboard moved to the composer first (it is on ${movedAway.tag} "${movedAway.label}")`,
  )
  releaseAnswer.third()
  await committedThirdToggle.waitFor({ timeout: 30_000 })
  assert.equal(
    await committedThirdToggle.getAttribute('aria-expanded'),
    'true',
    'The reasoning the reader opened stays open after they moved to the composer',
  )
  const stillOnComposer = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null
    return {
      isComposer: active?.getAttribute('aria-label') === 'Message Vela',
      tag: active?.tagName ?? 'nothing',
      label: active?.getAttribute('aria-label') ?? '',
    }
  })
  assert.equal(
    await committedThirdToggle.evaluate(
      (node) => node === document.activeElement,
    ),
    false,
    'Committing the answer does not pull the keyboard back to its reasoning toggle',
  )
  assert.equal(
    stillOnComposer.isComposer,
    true,
    `The reader keeps the focus they moved to (it is on ${stillOnComposer.tag} "${stillOnComposer.label}")`,
  )
  // And a reader who clicks plain text: nothing focusable takes over, so the window keeps the
  // focus on the page body, and the commit must not pull it back to the toggle either.
  await waitForIdle(page, sessionId)
  await sendIn(
    page,
    'Message Vela',
    'Answer once more while I read the old answer',
  )
  const fourthLive = focus.locator('[data-streaming="true"]')
  await fourthLive.waitFor({ timeout: 30_000 })
  const fourthLiveToggle = fourthLive.getByRole('button', {
    name: /^(Thinking…|Thought)$/,
  })
  await fourthLiveToggle.waitFor({ timeout: 30_000 })
  const fourthTurned = await turnToLiveReasoning(page)
  assert(fourthTurned.found, 'The fourth answer is still streaming')
  assert.equal(
    fourthTurned.liveAtTurn,
    true,
    'The reader turned to the fourth turn while it was still streaming',
  )
  assert.equal(
    fourthTurned.opened,
    true,
    'The fourth turn reasoning opens when the reader turns to it',
  )
  assert.equal(
    fourthTurned.focusedAtTurn,
    true,
    'Turning to the fourth turn reasoning puts the keyboard on its live toggle',
  )
  await fourthLive.getByText(leftForTextReasoningLine).first().waitFor()
  const committedFourth = focus
    .locator('[data-role="assistant"]:not([data-streaming])')
    .filter({ hasText: leftForTextReasoningAnswer })
    .last()
  const committedFourthToggle = committedFourth.getByRole('button', {
    name: 'Thought',
    exact: true,
  })
  // A message paragraph cannot hold focus, so the click leaves the keyboard on the page body —
  // before the fourth answer has committed (review round 2).
  await committedThird
    .getByText(movedAwayReasoningAnswer, { exact: true })
    .click()
  assert.equal(
    await page.evaluate(() => {
      // Inside the expanded thread the sheet itself, not a control, takes a click on plain text.
      const active = document.activeElement
      return active?.getAttribute('role') === 'dialog'
        ? 'BODY'
        : (active?.tagName ?? 'nothing')
    }),
    'BODY',
    'Clicking message text leaves the keyboard on the page body',
  )
  assert.equal(
    await committedFourth.count(),
    0,
    'The fourth answer had not committed when the reader clicked plain text',
  )
  releaseAnswer.fourth()
  await committedFourthToggle.waitFor({ timeout: 30_000 })
  assert.equal(
    await committedFourthToggle.getAttribute('aria-expanded'),
    'true',
    'The reasoning opened before a click on plain text stays open',
  )
  assert.equal(
    await committedFourthToggle.evaluate(
      (node) => node === document.activeElement,
    ),
    false,
    'Committing after a click on plain text does not pull the keyboard onto the toggle',
  )
  assert.equal(
    await page.evaluate(() => {
      // Inside the expanded thread the sheet itself, not a control, takes a click on plain text.
      const active = document.activeElement
      return active?.getAttribute('role') === 'dialog'
        ? 'BODY'
        : (active?.tagName ?? 'nothing')
    }),
    'BODY',
    'The reader who clicked plain text still has no control focused',
  )
  await noOverflow(page)
  await themes(page, 'journey-7')
  checks.push(
    'Reasoning opened while an answer streams stays open, with the keyboard focus, when that answer commits, and opening one turn of reasoning leaves the conversation other turns collapsed.',
    'A reader who focuses the reasoning toggle and then moves to the composer keeps that focus when the answer commits, and the reasoning they opened stays open.',
    'A reader who focuses the reasoning toggle and then clicks plain message text keeps the page body focused when the answer commits, and the reasoning they opened stays open.',
  )
}

async function verifyReasoningCommit() {
  const agentDir = resolve(scratch, 'reasoning-data')
  const overrides = { VELA_DIR: agentDir, VELA_MODEL: undefined }
  const first = Promise.withResolvers<void>()
  const third = Promise.withResolvers<void>()
  const fourth = Promise.withResolvers<void>()
  const model = createFauxModel({
    responses: [
      { reasoning: openReasoningLine, text: openReasoningAnswer },
      { reasoning: secondReasoningLine, text: secondReasoningAnswer },
      { reasoning: movedAwayReasoningLine, text: movedAwayReasoningAnswer },
      { reasoning: leftForTextReasoningLine, text: leftForTextReasoningAnswer },
    ],
    generate: [{ text: 'Compacted history' }],
  })
  const gates = [first, undefined, third, fourth]
  const fixtureModel = {
    ...model,
    async doStream(options: unknown) {
      const gate = gates.shift()
      const reply: { stream: ReadableStream<{ type: string }> } =
        await model.doStream(options)
      if (!gate) return reply
      const stream = reply.stream.pipeThrough(
        new TransformStream({
          async transform(part: { type: string }, controller) {
            // Keep the reasoning visible in a live turn until the window has checked focus.
            if (part.type === 'text-start') await gate.promise
            controller.enqueue(part)
          },
        }),
      )
      return { ...reply, stream }
    },
  }
  const daemon = await startDaemonServer({
    agentDir,
    hostEnv: journeyEnv(overrides),
    enableLark: false,
    enableWebhooks: false,
    registerSignalHandlers: false,
    defaultModel: fixtureModel,
  })
  try {
    await daemon.runtime.projects.create({
      name: 'Alpha',
      cwd: alpha,
      hubSessionId: false,
    })
    const app = await launchDev(overrides)
    try {
      await app.page.goto(new URL('index.html', app.page.url()).href)
      await app.page.setViewportSize({ width: 1280, height: 800 })
      await journeySeven(app.page, {
        first: first.resolve,
        third: third.resolve,
        fourth: fourth.resolve,
      })
    } finally {
      first.resolve()
      third.resolve()
      fourth.resolve()
      await app.close()
    }
  } finally {
    await daemon.close('reasoning journey finished')
  }
}

/** Teardown problems, reported only once everything else passed so they never hide a failure. */
const teardownIssues: string[] = []

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
/** The first window Electron opens, waiting out a slow first start instead of a fixed 30 s. */
async function firstWindow(context: import('playwright').BrowserContext) {
  const deadline = Date.now() + 90_000
  for (;;) {
    const [page] = context.pages()
    if (page) return page
    if (Date.now() > deadline)
      throw new Error('Electron opened no window within 90 s')
    await Bun.sleep(100)
  }
}

/**
 * How long a development app may take to end before this run escalates on its own process group.
 * Long enough for the daemon confirmation and the handshake the app runs on quit (#651).
 */
const QUIT_GRACE_MS = 8_000
/**
 * The development apps this run started and has not yet seen exit. A journey that throws, a
 * launch that never reached a window, and the script's own SIGINT/SIGTERM all end what this
 * run started — never anything chosen by process name.
 */
const liveRuns = new Set<(grace?: number) => Promise<boolean>>()
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    const exit = signal === 'SIGINT' ? 130 : 143
    const stopping = Promise.allSettled(
      [...liveRuns].map((stop) => stop(QUIT_GRACE_MS)),
    )
    void Promise.race([stopping, Bun.sleep(QUIT_GRACE_MS + 2_000)]).finally(
      () => process.exit(exit),
    )
  })
}
async function closeElectron(browser: import('playwright').Browser) {
  const page = browser.contexts()[0]?.pages()[0]
  if (!page || page.isClosed()) {
    await browser.close()
    return
  }
  const session = await browser.newBrowserCDPSession()
  const closed = page.waitForEvent('close')
  const request = session.send('Browser.close').catch((error: unknown) => error)
  try {
    await withTimeout(closed, 15_000, 'Electron window close')
  } finally {
    await browser.close()
  }
  const result = await request
  // Electron can close CDP before acknowledging Browser.close.
  if (result instanceof Error && !result.message.includes('has been closed'))
    throw result
}
/** The scratch environment, with the keys a journey overrides (`undefined` removes one). */
function journeyEnv(overrides: Record<string, string | undefined>) {
  const merged: Record<string, string | undefined> = { ...env, ...overrides }
  for (const key of Object.keys(overrides))
    if (overrides[key] === undefined) delete merged[key]
  return merged as Record<string, string>
}

/** One development Electron, from Forge start to a closed process. */
async function launchDev(overrides: Record<string, string | undefined> = {}) {
  console.log('Desktop verification: launching development Electron')
  const child = spawn(
    'bunx',
    [
      '--no-install',
      'electron-forge',
      'start',
      '--',
      ...(badConfig ? [] : ['--vela-specimen']),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
    ],
    {
      cwd: root,
      env: journeyEnv(overrides),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const closed = new Promise<void>((accept) =>
    child.once('close', () => accept()),
  )
  let output = ''
  const endpoint = new Promise<string>((accept, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`Forge launch timeout\n${output}`)),
      45_000,
    )
    const collect = (chunk: Buffer) => {
      output += chunk.toString()
      if (chunk.toString().includes('Desktop shutdown:'))
        process.stdout.write(chunk)
      const match = output.match(
        /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/,
      )
      if (match) {
        clearTimeout(timeout)
        accept(match[1]!)
      }
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.once('exit', (code) => {
      clearTimeout(timeout)
      reject(new Error(`Forge exited ${code}\n${output}`))
    })
  })
  /**
   * Waits for this run's own process group to end, then escalates on that group only. Every
   * exit path below goes through it, so a launch that never reached a window cannot leak an app.
   */
  const stop = async (grace = QUIT_GRACE_MS): Promise<boolean> => {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {}
    }
    try {
      await withTimeout(closed, grace, 'Forge close')
      return true
    } catch {
      if (child.pid && child.exitCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.unref()
      return false
    }
  }
  liveRuns.add(stop)
  void closed.then(() => liveRuns.delete(stop))

  let browser: import('playwright').Browser | undefined
  let page: Page
  try {
    const url = await endpoint
    console.log('Desktop verification: DevTools endpoint ready')
    browser = await chromium.connectOverCDP(url)
    console.log('Desktop verification: connected to Electron')
    const context = browser.contexts()[0]!
    // A cold Forge start can spend a while building before Electron opens its window.
    // Poll instead of a single waitForEvent() so a window that already exists is never missed.
    page = await firstWindow(context)
    watch(page)
    await page.bringToFront()
    await page.waitForLoadState('networkidle')
  } catch (error) {
    // A launch that failed before the window was ready still owns an Electron: end it here,
    // keep the journey's own error as the one that is thrown.
    await browser?.close().catch(() => {})
    await stop()
    await Bun.write(resolve(evidence, 'forge.log'), output).catch(() => {})
    throw error
  }
  console.log('Desktop verification: first window loaded')
  return {
    page,
    close: async () => {
      liveRuns.delete(stop)
      try {
        console.log('Desktop verification: closing Electron')
        await closeElectron(browser!)
        console.log('Desktop verification: Electron closed')
      } catch (error) {
        teardownIssues.push(
          error instanceof Error ? error.message : String(error),
        )
        console.error(
          `Desktop verification: ${error instanceof Error ? error.message : error}`,
        )
      } finally {
        console.log('Desktop verification: waiting for Forge to close')
        if (await stop()) console.log('Desktop verification: Forge closed')
        else {
          // End a Forge that outlived Electron ourselves and report it only in the teardown
          // list, so it never replaces whatever the journey itself threw.
          teardownIssues.push(
            'Forge close timed out; the process group was killed',
          )
          console.error('Desktop verification: Forge close timed out')
        }
        await Bun.write(resolve(evidence, 'forge.log'), output).catch(() => {})
      }
    },
  }
}

async function development() {
  // The stale-model mode has no model handed to the host, or there would be nothing to check.
  const first = await launchDev(staleModel ? { VELA_MODEL: undefined } : {})

  try {
    const { page } = first
    if (badConfig) {
      await page
        .getByRole('alert')
        .getByText('Vela could not start. Check your settings and restart.')
        .waitFor()
      checks.push('Invalid configuration produces a visible startup error.')
      return
    }
    await page
      .getByRole('heading', { name: 'Vela design foundation' })
      .waitFor()
    checks.push(
      'Development preview is ready on first load, before any media-mode reload.',
    )
    await rendererSafety(page)
    checks.push(...(await verifyControls(page, evidence)))
    console.log('Desktop verification: specimen controls passed')
    await page.setViewportSize({ width: 800, height: 600 })
    await noOverflow(page)
    await snapshot(page, 'specimen-minimum')
    checks.push('Minimum preview layout passes.')
    await page.goto(new URL('index.html', page.url()).href)
    if (brokenAuth) {
      const alert = page.getByRole('alert')
      await alert.waitFor({ timeout: 30_000 })
      const reason = (await alert.textContent()) ?? ''
      assert(
        reason.includes('auth.json'),
        `The window names the unreadable file: ${reason}`,
      )
      checks.push(
        'An auth.json Vela cannot read shows its reason in the window instead of a blank frame.',
      )
      await snapshot(page, 'broken-auth')
      return
    }
    if (staleModel) {
      // Setup replaces the frame, so the wordmark is not the page heading here.
      await page.getByRole('heading', { name: 'Give Vela a model.' }).waitFor()
      await rendererSafety(page)
      await page
        .getByText(/removed-provider\/some-model/, { exact: false })
        .waitFor()
      checks.push(
        'A saved model whose provider is gone opens setup and names that model.',
      )
      await noOverflow(page)
      await snapshot(page, 'stale-model')
      return
    }
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    await rendererSafety(page)
    await noOverflow(page)
    await snapshot(page, 'shell-development')
    if (disabledConfig) {
      assert.deepEqual(
        (await page.evaluate(() => window.vela.channels())).map(
          (channel) => channel.name,
        ),
        ['local'],
      )
      checks.push('CLI built-in switches load and disabled Lark stays off.')
      return
    }
    console.log('Desktop verification: starting bridge journey')
    await bridgeJourney(page)
    console.log('Desktop verification: bridge journey passed')
    await page.setViewportSize({ width: 1280, height: 800 })
    console.log('Desktop verification: starting journey 1')
    await journeyOne(page)
    console.log('Desktop verification: journey 1 passed')
    console.log('Desktop verification: starting journey 2')
    await journeyTwo(page)
    console.log('Desktop verification: journey 2 passed')
    console.log('Desktop verification: starting journey 3')
    await journeyThree(page)
    console.log('Desktop verification: journey 3 passed')
    console.log('Desktop verification: starting journey 4')
    await journeyFour(page)
    console.log('Desktop verification: journey 4 passed')
    console.log('Desktop verification: starting journey 5')
    await journeyFive(page)
    console.log('Desktop verification: journey 5 passed')
    console.log('Desktop verification: starting M2 PR1 journey')
    await m2Pr1Journey(page)
    console.log('Desktop verification: M2 PR1 journey passed')
    console.log('Desktop verification: starting M2 PR2 journey')
    await m2Pr2Journey(page)
    console.log('Desktop verification: M2 PR2 journey passed')
    console.log('Desktop verification: starting M3 PR1 journey')
    await m3Pr1Journey(page)
    console.log('Desktop verification: M3 PR1 journey passed')
    console.log('Desktop verification: starting UX polish journey')
    await uxPolishJourney(page)
    console.log('Desktop verification: UX polish journey passed')
  } finally {
    await first.close()
    await stopDaemon({ agentDir: data }).catch(() => {})
  }
  console.log('Desktop verification: starting journey 7')
  await verifyReasoningCommit()
  console.log('Desktop verification: journey 7 passed')
  await restartJourney()
  await firstRunJourney()
  await larkJourneys()
  await larkOffJourney()
  await groupDiscoveryJourney()
}

const m2Pr1Journey = async (page: Page) => {
  const sidebar = page.getByLabel('Sidebar')
  const shortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'

  // #696: ⌘K / Ctrl+K closes an open palette and Escape restores focus + empty copy names sessions.
  await sidebar.getByRole('button', { name: 'Home' }).click()
  const composer = page.getByRole('textbox', {
    name: 'Message Vela',
  })
  await composer.click()
  await page.keyboard.press(shortcut)
  const palette = page.getByRole('dialog')
  await palette.waitFor()
  await page.keyboard.press(shortcut)
  await palette.waitFor({ state: 'hidden' })

  await composer.click()
  await page.keyboard.press(shortcut)
  await palette.waitFor()
  const paletteInput = palette.getByRole('combobox', {
    name: 'Command palette search',
  })
  await paletteInput.fill('zzzzzxq')
  await palette
    .getByText('No matching projects, workspaces, sessions, or commands.', {
      exact: true,
    })
    .waitFor()
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })
  await page.keyboard.type('hi')
  assert.equal(
    await composer.inputValue(),
    'hi',
    'Closing command palette with Escape restores focus to composer (#696)',
  )
  await composer.fill('')

  const searchBtn = sidebar.getByRole('button', { name: 'Search commands' })
  await searchBtn.click()
  await palette.waitFor()
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })
  assert.equal(
    await page.evaluate(
      () => document.activeElement?.getAttribute('aria-label') ?? '',
    ),
    'Search commands',
    'Closing command palette restores focus to Search button when opened from sidebar (#696)',
  )

  // Global Memory page (warm-canvas + real runtime.memory.* CRUD).
  await sidebar.getByRole('button', { name: 'Memory', exact: true }).click()
  await page
    .getByRole('banner')
    .getByRole('heading', { name: 'Memory', exact: true })
    .waitFor()
  await page.getByRole('button', { name: 'New note' }).click()
  await page.getByLabel('Note name').fill('M2 verification note')
  await page.getByLabel('Note description').fill('Created during verify.ts')
  await page
    .getByLabel('Note content')
    .fill('Verify Memory page creates, saves, and deletes notes via daemon.')
  const discard = page.getByRole('dialog', { name: 'Discard unsaved changes' })
  await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
  await discard.getByRole('button', { name: 'Cancel' }).click()
  await discard.waitFor({ state: 'hidden' })
  assert.equal(
    await page.getByLabel('Note name').inputValue(),
    'M2 verification note',
  )
  await page.getByRole('button', { name: /Save/i }).click()
  await page.getByText('✓ Saved', { exact: true }).waitFor()
  await page
    .getByRole('list', { name: 'Memory notes' })
    .getByRole('button', { name: /M2 verification note/ })
    .waitFor()
  await themes(page, 'm2-memory-page')
  await page.getByLabel('Note content').fill('An unsaved edit')
  await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
  await discard.getByRole('button', { name: 'Discard unsaved changes' }).click()
  await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
  await sidebar.getByRole('button', { name: 'Memory', exact: true }).click()
  await page
    .getByRole('list', { name: 'Memory notes' })
    .getByRole('button', { name: /M2 verification note/ })
    .click()
  assert.equal(
    await page.getByLabel('Note content').inputValue(),
    'Verify Memory page creates, saves, and deletes notes via daemon.',
  )
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await page
    .getByRole('list', { name: 'Memory notes' })
    .getByRole('button', { name: /M2 verification note/ })
    .waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await page
    .getByRole('list', { name: 'Memory notes' })
    .getByRole('button', { name: /M2 verification note/ })
    .waitFor()

  // #699 & Workspace Settings (520px warm modal).
  const wsFolder = resolve(scratch, 'm2-workspace')
  await mkdir(wsFolder, { recursive: true })
  await sidebar.getByRole('button', { name: 'Add workspace' }).click()
  const addDlg = page.getByRole('dialog')
  await addDlg.getByLabel('Folder path').fill(wsFolder)
  await addDlg.getByRole('button', { name: 'Add workspace' }).click()
  await addDlg.waitFor({ state: 'hidden' })
  await page
    .getByRole('banner')
    .getByRole('heading', { name: 'm2-workspace', exact: true })
    .waitFor()
  assert.equal(
    await sidebar
      .getByRole('button', { name: 'Quick chat', exact: true })
      .getAttribute('aria-current'),
    null,
    'Quick chat nav item is not current while a Workspace folder is open (#699)',
  )

  const workspaceSessions = () =>
    page.evaluate(
      async (cwd) =>
        (await window.vela.sessions('local', 'quick')).filter(
          (session) => (session.workspaceCwd ?? session.location?.cwd) === cwd,
        ),
      wsFolder,
    )
  const addSession = sidebar.getByRole('button', {
    name: 'New session in m2-workspace',
  })
  await sidebar.getByRole('button', { name: 'Memory', exact: true }).click()
  await page.getByRole('button', { name: 'New note' }).click()
  await page.getByLabel('Note content').fill('Keep this draft')
  await addSession.click()
  await discard.getByRole('button', { name: 'Cancel' }).click()
  await discard.waitFor({ state: 'hidden' })
  assert.equal(
    await page.getByLabel('Note content').inputValue(),
    'Keep this draft',
  )
  assert.equal(
    (await workspaceSessions()).length,
    0,
    'Cancel must not create a workspace session',
  )
  await page.getByText('Unsaved changes', { exact: true }).waitFor()
  await addSession.click()
  await discard.getByRole('button', { name: 'Discard unsaved changes' }).click()
  await page
    .getByRole('textbox', { name: 'Message Vela', exact: true })
    .and(page.locator(':focus'))
    .waitFor()
  assert.equal(
    (await workspaceSessions()).length,
    1,
    'Discard creates exactly one workspace session',
  )
  checks.push(
    'Memory protects workspace creation before the daemon receives a request. Confirming focuses the new session.',
  )

  await page.getByRole('button', { name: 'Workspace Settings' }).click()
  const wsDlg = page.getByRole('dialog')
  await wsDlg.getByLabel('Display name').fill('Marketing Site')
  await themes(page, 'm2-workspace-settings')
  await wsDlg.getByRole('button', { name: 'Save', exact: true }).click()
  await wsDlg.waitFor({ state: 'hidden' })
  await page
    .getByRole('banner')
    .getByRole('heading', { name: 'Marketing Site', exact: true })
    .waitFor()

  // Unpin workspace to leave clean state before subsequent journeys.
  await page.getByRole('button', { name: 'Workspace Settings' }).click()
  const unpinDlg = page.getByRole('dialog')
  await unpinDlg.getByRole('button', { name: 'Unpin', exact: true }).click()
  await unpinDlg.waitFor({ state: 'hidden' })

  checks.push(
    'Command palette toggle/focus restore (#696), Memory page CRUD, Workspace nav state (#699), and Workspace Settings modal work end to end.',
  )
}

const m2Pr2Journey = async (page: Page) => {
  const sidebar = page.getByLabel('Sidebar')
  const projFolder = resolve(scratch, 'm2-proj-dir')
  await mkdir(projFolder, { recursive: true })

  // Create a dedicated local project for Project Settings & Inspector verification.
  await sidebar.getByRole('button', { name: 'New project' }).click()
  const createDlg = page.getByRole('dialog')
  await createDlg.getByLabel('Folder path').fill(projFolder)
  await createDlg.getByLabel('Name').fill('M2 Project')
  await createDlg.getByRole('button', { name: 'Create project' }).click()
  await createDlg.waitFor({ state: 'hidden' })
  await page
    .getByRole('banner')
    .getByRole('heading', { name: 'M2 Project', exact: true })
    .waitFor()
  const folderChecklist = page.getByRole('list', { name: 'Folder checklist' })
  await folderChecklist
    .getByText('No AGENTS.md yet (add one to guide Vela)', { exact: true })
    .waitFor()

  // Project Settings (860×600 warm modal): General, Instructions, Environment, Memory, Routines.
  await page.getByRole('button', { name: 'Project Settings' }).click()
  const projDlg = page.getByRole('dialog')
  await projDlg.waitFor()
  await themes(page, 'm2-project-settings')

  await projDlg.getByLabel('Name').fill('M2 Project Updated')
  await projDlg.getByRole('button', { name: 'Save', exact: true }).click()
  await projDlg.getByText('✓ Saved', { exact: true }).waitFor()
  await projDlg.getByText('Runs', { exact: true }).waitFor()
  await projDlg.getByText('Known cost', { exact: true }).waitFor()

  // Instructions tab + AGENTS.md persistence on disk.
  await projDlg
    .getByRole('button', { name: 'Instructions', exact: true })
    .click()
  const instEditor = projDlg.getByLabel('Project AGENTS.md instructions')
  await instEditor.waitFor()
  await instEditor.fill('Always write concise verification tests.')
  await snapshot(page, 'm2-project-settings-instructions-light')
  await projDlg.getByRole('button', { name: /Save/i }).click()
  await projDlg.getByText('✓ Saved', { exact: true }).waitFor()
  const savedAgents = await readFile(resolve(projFolder, 'AGENTS.md'), 'utf8')
  assert.ok(
    savedAgents.includes('Always write concise verification tests.'),
    'Project Settings Instructions saves AGENTS.md to disk',
  )

  // Environment tab (Local projects disclose Docker-only asset controls on demand).
  await projDlg
    .getByRole('button', { name: 'Environment', exact: true })
    .click()
  await projDlg
    .getByText(/Local runs inherit all host skills, MCP servers, and prompts/i)
    .waitFor()

  // Memory tab + Open Memory page scoped jump.
  await projDlg.getByRole('button', { name: 'Memory', exact: true }).click()
  await projDlg.getByRole('button', { name: 'New note' }).click()
  await projDlg.getByLabel('Project note name').fill('Project rule note')
  await projDlg
    .getByLabel('Project note description')
    .fill('Added in Project Settings Memory tab')
  await projDlg
    .getByLabel('Project note content')
    .fill('Shared across Main session and Threads.')
  await projDlg.getByRole('button', { name: 'Save', exact: true }).click()
  await projDlg.getByRole('button', { name: '✓ Saved', exact: true }).waitFor()
  await projDlg
    .getByRole('button', { name: 'Save', exact: true })
    .waitFor({ timeout: 5000 })
  await projDlg
    .getByRole('list', { name: 'Project memory notes' })
    .getByRole('button', { name: /Project rule note/ })
    .waitFor()
  await projDlg.getByRole('button', { name: 'New note' }).click()
  const draftContent = projDlg.getByLabel('Project note content')
  await draftContent.fill('Still editing')
  const savedRow = projDlg.getByRole('button', { name: /Project rule note/ })
  await savedRow.click()
  const discard = page.getByRole('dialog', { name: 'Discard unsaved changes' })
  await discard.getByRole('button', { name: 'Cancel' }).click()
  assert.equal(await draftContent.inputValue(), 'Still editing')
  await savedRow.click()
  await discard.getByRole('button', { name: 'Discard unsaved changes' }).click()
  assert.equal(
    await draftContent.inputValue(),
    'Shared across Main session and Threads.',
  )
  await projDlg.getByRole('button', { name: 'Open Memory page' }).click()
  await projDlg.waitFor({ state: 'hidden' })
  await page
    .getByRole('banner')
    .getByRole('heading', { name: 'Memory', exact: true })
    .waitFor()
  await page
    .getByRole('list', { name: 'Memory notes' })
    .getByRole('button', { name: /Project rule note/ })
    .waitFor()

  // Return to project, check Routines tab, then open on-demand Inspector.
  await sidebar.getByRole('button', { name: 'M2 Project Updated' }).click()
  await page.getByRole('button', { name: 'Project Settings' }).click()
  const routinesDlg = page.getByRole('dialog')
  await routinesDlg
    .getByRole('button', { name: 'Routines', exact: true })
    .click()
  await routinesDlg
    .getByText('No routines scheduled for this project yet.', { exact: true })
    .waitFor()
  await routinesDlg.getByRole('button', { name: 'Close dialog' }).click()
  await routinesDlg.waitFor({ state: 'hidden' })

  const refreshedChecklist = page.getByRole('list', {
    name: 'Folder checklist',
  })
  await refreshedChecklist
    .getByText('AGENTS.md found', { exact: true })
    .waitFor()
  assert.equal(
    await page
      .getByText('No AGENTS.md yet (add one to guide Vela)', { exact: true })
      .count(),
    0,
  )

  await page.getByRole('button', { name: 'Toggle Inspector' }).click()
  const inspector = page.getByRole('complementary', { name: 'Inspector' })
  await inspector.waitFor()
  // The toolbars share one 52px rule; the inset sidebar panel's header centres on the same
  // line, which is where the traffic lights sit.
  const assertFlushTopRule = async (rightHead: Locator, label: string) => {
    const sidebarBox = await sidebar
      .locator('> div > div')
      .first()
      .boundingBox()
    const centerBox = await page.getByRole('banner').boundingBox()
    const rightBox = await rightHead.boundingBox()
    assert.ok(sidebarBox && centerBox && rightBox, `${label} bounds exist`)
    const middle = (box: { y: number; height: number }) =>
      box.y + box.height / 2
    assert.ok(
      Math.abs(middle(sidebarBox) - 26) <= 1,
      `Sidebar header centres on the 52px toolbar line (${label})`,
    )
    assert.ok(
      Math.abs(centerBox.y) <= 1 && Math.abs(centerBox.height - 52) <= 1,
      `Center topbar is 52px at y=0 (${label})`,
    )
    assert.ok(
      Math.abs(rightBox.y) <= 1 && Math.abs(rightBox.height - 52) <= 1,
      `${label} topbar aligns at y=0 (${rightBox.y}..${rightBox.y + rightBox.height})`,
    )
  }
  await assertFlushTopRule(inspector.locator('header'), 'Inspector')
  await inspector.getByText('Context Window', { exact: true }).waitFor()
  await inspector.getByText('Session & Boundary', { exact: true }).waitFor()
  await inspector.getByRole('button', { name: 'Compact now' }).click()
  await inspector
    .getByText(/✓ Compacted|Nothing to compact|no split point/i)
    .waitFor()
  await themes(page, 'm2-inspector')
  await refreshedChecklist
    .getByText('AGENTS.md found', { exact: true })
    .waitFor()
  assert.equal(
    await page
      .getByText('No AGENTS.md yet (add one to guide Vela)', { exact: true })
      .count(),
    0,
  )
  await inspector.getByRole('button', { name: 'Close inspector' }).click()
  await inspector.waitFor({ state: 'detached' })

  const showThreadsBtn = page.getByRole('button', {
    name: 'Show threads',
    exact: true,
  })
  if (await showThreadsBtn.isVisible()) {
    await showThreadsBtn.click()
  }
  const threadsDrawer = page.getByRole('complementary', { name: 'Threads' })
  await threadsDrawer.waitFor()
  await assertFlushTopRule(threadsDrawer.locator('header'), 'Threads drawer')

  // Clean up test project via Project Settings -> Remove project.
  await page.getByRole('button', { name: 'Project Settings' }).click()
  const cleanupDlg = page.getByRole('dialog')
  await cleanupDlg.getByRole('button', { name: 'Remove project' }).click()
  const confirmRemove = page.getByRole('dialog', { name: 'Remove project' })
  await confirmRemove.getByRole('button', { name: 'Remove project' }).click()
  await confirmRemove.waitFor({ state: 'detached' })
  await sidebar
    .getByRole('button', { name: 'M2 Project Updated' })
    .waitFor({ state: 'detached' })

  checks.push(
    'Project Settings modal (5 real-RPC tabs) and on-demand Session Inspector work end to end.',
  )
}

const writeVerifyFixture = async (
  key: 'nextContextMenuLabel' | 'nextOpenDialogPaths',
  value: string | string[] | null,
) => {
  let current: Record<string, unknown> = {}
  try {
    const raw = await readFile(verifyFixturesFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      current = parsed as Record<string, unknown>
    }
  } catch {
    // First write or empty scratch file.
  }
  if (value === null) {
    delete current[key]
  } else {
    current[key] = value
  }
  await Bun.write(verifyFixturesFile, JSON.stringify(current))
}

const setNextContextMenuChoice = async (label: string | null) => {
  await writeVerifyFixture('nextContextMenuLabel', label)
}

const setNextOpenDialogPaths = async (paths: string[] | null) => {
  await writeVerifyFixture('nextOpenDialogPaths', paths)
}

// Read the durable submit receipt even if the renderer or its IPC is unresponsive.
function readQuickChatRuntimeTrace() {
  const db = new DatabaseSync(resolve(data, 'vela.db'), { readOnly: true })
  try {
    const receipts = db
      .prepare(`
      SELECT i.id AS inboxId, i.session_id AS sessionId, i.status AS inboxStatus,
             i.run_id AS runId, i.created_at AS submittedAt, s.project_id AS projectId,
             s.name AS title, s.state, s.driver, s.model,
             json_extract(i.payload_json, '$.clientMessageId') AS clientMessageId
      FROM inbox_events i JOIN sessions s ON s.id = i.session_id
      WHERE i.source = 'user' AND json_extract(i.payload_json, '$.text') = ?
      ORDER BY i.created_at
    `)
      .all(quickChatPrompt)
    const transitions = db.prepare(`
      SELECT seq, payload_json FROM events WHERE session_id = ? AND type IN (
        'run_started', 'tool_started', 'tool_finished',
        'approval_requested', 'approval_resolved', 'run_finished'
      ) ORDER BY seq
    `)
    return receipts.map((receipt) => ({
      receipt,
      events: transitions.all(receipt.sessionId as string).map((row) => ({
        seq: row.seq,
        ...JSON.parse(String(row.payload_json)),
      })),
    }))
  } finally {
    db.close()
  }
}

async function reportQuickChatFailure(page: Page, error: unknown) {
  const sources = {
    runtime: Promise.resolve().then(readQuickChatRuntimeTrace),
    faux: readFile(resolve(data, quickChatFauxTraceFile), 'utf8').then((raw) =>
      raw
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ),
    desktop: withTimeout(
      page.evaluate(async () => {
        const [sessions, pendingApprovals] = await Promise.all([
          window.vela.sessions('local', 'quick'),
          window.vela.listApprovals(),
        ])
        return { sessions, pendingApprovals }
      }),
      3_000,
      'Quick Chat Desktop snapshot',
    ),
    renderer: withTimeout(
      page.evaluate(() => ({
        draft: document.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="Quick chat"]',
        )?.value,
        transcript: document.querySelector('main')?.innerText.slice(-2_000),
        cards: [
          ...document.querySelectorAll<HTMLElement>(
            '[data-approval-kind="question"]',
          ),
        ].map((card) => ({
          id: card.dataset.approvalId,
          visible: card.checkVisibility({ visibilityProperty: true }),
          text: card.textContent,
        })),
        sessionUpdates: window.quickChatSessionUpdates,
      })),
      3_000,
      'Quick Chat renderer snapshot',
    ),
  }
  const trace = Object.fromEntries(
    await Promise.all(
      Object.entries(sources).map(async ([name, source]) => {
        try {
          return [name, await source]
        } catch (cause) {
          return [name, { error: String(cause) }]
        }
      }),
    ),
  )
  const json = JSON.stringify({ failure: String(error), ...trace }, null, 2)
  // Hosted CI keeps the failed step's log even when it skips the artifact upload.
  console.error(`Quick Chat question trace\n${json}`)
  await Bun.write(resolve(evidence, 'quick-chat-question.json'), json)
}

const m3Pr1Journey = async (page: Page) => {
  const sidebar = page.getByLabel('Sidebar')
  const panel = page.getByRole('complementary', { name: 'Sessions' })

  await sidebar.getByRole('button', { name: 'Quick chat', exact: true }).click()
  await page.getByRole('heading', { name: 'Quick chat', exact: true }).waitFor()
  assert.equal(
    await panel.count(),
    0,
    'Standalone Quick chat has no right-side Sessions drawer',
  )
  assert.equal(
    await page
      .getByRole('button', { name: /Show sessions|Hide sessions/i })
      .count(),
    0,
    'Standalone Quick chat header has no Sessions drawer toggle',
  )
  // This listener belongs to the current document and ends on reload or close.
  await page.evaluate(() => {
    const updates: Session[] = []
    window.quickChatSessionUpdates = updates
    window.vela.onEvent((event) => {
      if (
        event.type === 'session' &&
        event.channel === 'local' &&
        event.value.session.chatKind === 'quick'
      ) {
        updates.push(event.value.session)
      }
    })
  })
  const card = page.getByRole('region', { name: 'Question from Vela' })
  try {
    await sendIn(page, 'Quick chat', quickChatPrompt)
    await card.waitFor({ timeout: 30_000 })
  } catch (error) {
    await reportQuickChatFailure(page, error).catch((cause) => {
      console.error(`Could not write the Quick Chat trace: ${cause}`)
    })
    throw error
  }
  await card.getByText(quickChatQuestion, { exact: true }).waitFor()
  await card.getByText('Recommended', { exact: true }).waitFor()
  await card.getByRole('button', { name: /Use Postgres/ }).waitFor()
  await card.getByRole('button', { name: /Use SQLite/ }).waitFor()
  await page.locator('form button[aria-label="Stop"]').waitFor()

  const trayWaiting = await page.evaluate(() => window.vela.trayState())
  assert.equal(trayWaiting.status, 'waiting')
  assert.ok(trayWaiting.waitingCount >= 1)
  assert.ok(
    trayWaiting.waitingItems.some((item) =>
      item.subtitle.includes(quickChatQuestion),
    ),
  )

  const quickSessions = await page.evaluate(() =>
    window.vela.sessions('local', 'quick'),
  )
  const intendedSessions = quickSessions.filter(
    (item) => item.task === quickChatPrompt,
  )
  assert.equal(
    intendedSessions.length,
    1,
    'One Quick Chat session owns the database prompt',
  )
  const quickSession = intendedSessions[0]!
  const quickSessionId = quickSession.sessionId
  assert.equal(quickSession.projectId, null)
  const visibleApprovals = await page.evaluate(
    (id) => window.vela.listApprovals(id),
    quickSessionId,
  )
  assert.equal(
    visibleApprovals.length,
    1,
    'The intended session has one pending question',
  )
  const approval = visibleApprovals[0]!
  assert.equal(approval.sessionId, quickSessionId)
  assert.equal(approval.id, await card.getAttribute('data-approval-id'))
  assert.equal(approval.kind, 'question')
  assert.equal(approval.question, quickChatQuestion)
  assert.deepEqual(
    approval.options?.map((option) => option.id),
    ['pg', 'sqlite'],
  )

  await themes(page, 'm3-approval-card')

  await card.getByRole('button', { name: /Use Postgres/ }).click()
  await page
    .getByText('Confirmed Postgres for the schema.', { exact: true })
    .waitFor({ timeout: 30_000 })
  await card.waitFor({ state: 'detached' })
  await waitForIdle(page, quickSessionId)

  const runtime = await connectRuntime({
    agentDir: data,
    hostEnv: {},
    autoStart: false,
  })
  try {
    const events = await runtime.events.list({ sessionId: quickSessionId })
    assert.deepEqual(
      events
        .filter((event) => event.type === 'approval_requested')
        .filter((event) => event.toolName === 'wait_for_input')
        .map((event) => event.approvalId),
      [approval.id],
      'Runtime created the visible question once',
    )
    assert.deepEqual(
      events
        .filter((event) => event.type === 'approval_resolved')
        .map(({ approvalId, decision, optionId }) => ({
          approvalId,
          decision,
          optionId,
        })),
      [{ approvalId: approval.id, decision: 'approved', optionId: 'pg' }],
      'Selecting Postgres resolves the question exactly once',
    )
  } finally {
    await runtime.dispose()
  }

  const clearedApprovals = await page.evaluate(() =>
    window.vela.listApprovals(),
  )
  assert.equal(clearedApprovals.length, 0)
  const trayAfter = await page.evaluate(() => window.vela.trayState())
  assert.equal(trayAfter.waitingCount, 0)
  assert.equal(trayAfter.status, trayAfter.errorCount > 0 ? 'error' : 'idle')

  // Verify durable clientMessageId survives full renderer reload with zero duplication.
  await page.reload()
  await sidebar.getByRole('button', { name: 'Quick chat', exact: true }).click()
  await page
    .getByText('Confirmed Postgres for the schema.', { exact: true })
    .waitFor({ timeout: 30_000 })
  assert.equal(
    await page
      .getByRole('region', { name: 'Session messages' })
      .getByText(quickChatPrompt, { exact: true })
      .count(),
    1,
    'Reloaded Quick chat renders user message once',
  )
  const persistedCidCount = await page.evaluate(
    async ({ id, prompt }) => {
      const res = await window.vela.messages({ sessionId: id, limit: 20 })
      const userMsg = res.messages.find(
        (msg) => msg.role === 'user' && msg.text === prompt,
      )
      return userMsg?.clientMessageIds?.length ?? 0
    },
    { id: quickSessionId, prompt: quickChatPrompt },
  )
  assert.ok(
    persistedCidCount >= 1,
    'User message preserves durable clientMessageIds after reload',
  )

  assert.equal(
    await page.getByRole('button', { name: 'Rename session' }).count(),
    0,
    'Standalone Quick chat omits inline topbar Rename button',
  )
  assert.equal(
    await page.getByRole('button', { name: 'Delete session' }).count(),
    0,
    'Standalone Quick chat omits inline topbar Delete button',
  )

  await setNextContextMenuChoice('Delete session')
  await sidebar
    .getByRole('button', { name: quickChatPrompt, exact: true })
    .click({ button: 'right' })
  await clickThatCloses(
    page
      .getByRole('dialog')
      .getByRole('button', { name: 'Delete session', exact: true }),
    'Delete session',
  )
  await setNextContextMenuChoice(null)

  checks.push(
    'Quick Chat shows one structured database question and resolves Postgres exactly once, with approval IPC, tray state, and reload verified.',
  )
}

const uxPolishJourney = async (page: Page) => {
  const sidebar = page.getByLabel('Sidebar')
  const banner = page.getByRole('banner')
  const uxWs = resolve(scratch, 'ux-ws')
  const uxNote = resolve(scratch, 'ux-note.txt')
  await mkdir(uxWs, { recursive: true })
  await Bun.write(uxNote, 'UX polish verification attachment.\n')

  await sidebar.getByRole('button', { name: 'Quick chat', exact: true }).click()
  await banner
    .getByRole('heading', { name: 'Quick chat', exact: true })
    .waitFor()

  // Direct Workspace switching from bottom Composer (Choose folder… with no extra dialog).
  await setNextOpenDialogPaths([uxWs])
  await pick(
    page,
    page.getByRole('combobox', { name: 'Workspace', exact: true }),
    'Choose folder…',
  )

  await banner.getByRole('heading', { name: 'ux-ws', exact: true }).waitFor()
  await setNextOpenDialogPaths(null)
  assert.equal(
    await banner.getByRole('combobox', { name: 'Workspace directory' }).count(),
    0,
    'HeaderBar keeps plain workspace heading while left sidebar is expanded',
  )
  await snapshot(page, 'ux-polish-expanded')

  // Collapse left sidebar -> traffic-light clearance + single clickable Workspace switcher in HeaderBar.
  await sidebar
    .getByRole('button', { name: 'Hide sidebar', exact: true })
    .click()
  await page.waitForFunction(() =>
    document.querySelector('[aria-label="Sidebar"]')?.hasAttribute('inert'),
  )
  const collapsedBar = await banner.evaluate((el) => ({
    collapsed: el.getAttribute('data-sidebar-collapsed'),
    paddingLeft: Number.parseFloat(getComputedStyle(el).paddingLeft),
  }))
  assert.equal(collapsedBar.collapsed, 'true')
  if (process.platform === 'darwin') {
    assert(
      collapsedBar.paddingLeft >= 80,
      `Collapsed HeaderBar keeps traffic-light clearance on macOS (${collapsedBar.paddingLeft}px)`,
    )
  }
  const headerSwitcher = banner.getByRole('combobox', {
    name: 'Workspace directory',
    exact: true,
  })
  await headerSwitcher.waitFor()
  await themes(page, 'ux-polish-collapsed')

  // Switch via collapsed header switcher and back.
  await pick(page, headerSwitcher, 'Quick chat (no folder)')
  assert.equal((await headerSwitcher.textContent())?.trim(), 'Quick chat')
  await headerSwitcher.click()
  await page
    .getByRole('listbox')
    .getByRole('option', { name: /^ux-ws · / })
    .click()
  await banner
    .getByRole('button', { name: 'Show sidebar', exact: true })
    .click()
  await banner.getByRole('heading', { name: 'ux-ws', exact: true }).waitFor()

  // Bottom Composer: Thinking selector (drop-up), `/` TUI-parity slash menu, and file attachment.
  const thinkingTrigger = page.getByRole('button', {
    name: 'Thinking level',
    exact: true,
  })
  await thinkingTrigger.click()
  const thinkingMenu = page.getByRole('slider', {
    name: 'Thinking level',
    exact: true,
  })
  await thinkingMenu.waitFor()
  const tBox = (await thinkingMenu.boundingBox())!
  const tTriggerBox = (await thinkingTrigger.boundingBox())!
  assert(
    tBox.y + tBox.height <= tTriggerBox.y + 4,
    'Composer thinking slider opens upward above its trigger',
  )
  const levelDialog = page.getByRole('dialog', { name: 'Thinking level' })
  assert.equal(
    await levelDialog.getByRole('group', { name: 'Model' }).count(),
    0,
  )
  await levelDialog.getByText('High', { exact: true }).click()
  assert.equal(await thinkingTrigger.textContent(), 'High')
  await themes(page, 'd2-thinking-level')
  await thinkingMenu.press('Home')
  await thinkingMenu.press('Escape')
  await levelDialog.waitFor({ state: 'hidden' })
  assert.equal(await thinkingTrigger.textContent(), 'High')

  await setNextOpenDialogPaths([uxNote])
  await page.getByRole('button', { name: 'Attach files', exact: true }).click()
  await page
    .getByRole('list', { name: 'Attachments' })
    .getByText('ux-note.txt')
    .waitFor()
  await setNextOpenDialogPaths(null)

  await page
    .getByRole('button', { name: 'Slash commands', exact: true })
    .click()
  const slashMenu = page.getByRole('listbox', {
    name: 'Slash commands',
    exact: true,
  })
  await slashMenu.waitFor()
  await slashMenu.getByRole('option', { name: /\/model/ }).waitFor()
  await slashMenu.getByRole('option', { name: /\/thinking/ }).waitFor()
  assert.equal(
    await slashMenu.getByRole('option', { name: /\/compact/ }).count(),
    0,
    'Empty workspace composer hides session-only slash commands',
  )
  await snapshot(page, 'ux-polish-slash-and-attach')

  const composer = page.getByRole('textbox', {
    name: 'Message Vela in ux-ws',
    exact: true,
  })
  await composer.fill('/hotkeys')
  await composer.press('Enter')
  const bannerStatus = page
    .getByRole('status')
    .filter({ hasText: /(?:⌘|Ctrl\+)K Command palette/ })
  await bannerStatus.waitFor()
  await page
    .getByRole('button', { name: 'Dismiss command output', exact: true })
    .click()

  await sendIn(page, 'Message Vela in ux-ws', 'Attached file check')
  await page
    .getByText('Received attachment ok.', { exact: true })
    .waitFor({ timeout: 30_000 })

  // Run /status on the created session to verify persisted thinking level & inspection notice.
  const sessionComposer = page.getByRole('textbox', {
    name: 'Message Vela',
    exact: true,
  })
  await sessionComposer.fill('/status')
  await sessionComposer.press('Enter')
  await page
    .getByRole('status')
    .filter({ hasText: 'Thinking: high' })
    .waitFor({ timeout: 10_000 })
  await page
    .getByRole('button', { name: 'Dismiss command output', exact: true })
    .click()

  // Rename the session before deleting it through the command palette.
  await setNextContextMenuChoice('Rename…')
  await sidebar
    .getByRole('button', { name: 'Attached file check', exact: true })
    .click({ button: 'right' })

  const renameDlg = page.getByRole('dialog')
  await renameDlg
    .getByRole('heading', { name: 'Rename session', exact: true })
    .waitFor()
  await setNextContextMenuChoice(null)
  const renameField = renameDlg.getByLabel('Session name', { exact: true })
  await renameField.waitFor()
  await renameField.fill('Renamed UX Session')
  await snapshot(page, 'ux-polish-rename-modal')
  await renameField.press('Enter')
  await renameDlg.waitFor({ state: 'hidden' })
  await sidebar
    .getByRole('button', { name: 'Renamed UX Session', exact: true })
    .waitFor()

  const deleteFromPalette = async (title: string) => {
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+k' : 'Control+k',
    )
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    const search = palette.getByRole('combobox', {
      name: 'Command palette search',
    })
    await search.fill('Delete current session')
    await palette
      .getByRole('option', {
        name: `Delete current session ${title}`,
        exact: true,
      })
      .waitFor()
    await search.press('Enter')
  }
  const confirmDelete = page.getByRole('dialog', { name: 'Delete session' })
  const title = 'Renamed UX Session'
  await deleteFromPalette(title)
  await confirmDelete
    .getByText(`Delete “${title}”? Its messages will be removed.`)
    .waitFor()
  await confirmDelete.getByRole('button', { name: 'Cancel' }).click()
  const transcript = page.getByRole('region', { name: 'Session messages' })
  await transcript
    .getByText('Received attachment ok.', { exact: true })
    .waitFor()
  await sidebar.getByRole('button', { name: title, exact: true }).waitFor()

  await deleteFromPalette(title)
  await clickThatCloses(
    confirmDelete.getByRole('button', { name: 'Delete session', exact: true }),
    'Delete session',
  )
  await sidebar
    .getByRole('button', { name: title, exact: true })
    .waitFor({ state: 'detached' })
  await composer.waitFor()

  // An empty, unnamed session in the same workspace deletes in one step from either entry point.
  const newSession = sidebar.getByRole('button', {
    name: 'New session in ux-ws',
  })
  const emptyRow = sidebar
    .getByTitle('New session', { exact: true })
    .and(sidebar.locator('[aria-current="page"]'))
  for (const entry of ['sidebar', 'palette']) {
    if (entry === 'sidebar') await newSession.click()
    else
      await page.keyboard.press(
        process.platform === 'darwin' ? 'Meta+n' : 'Control+n',
      )
    await emptyRow.waitFor()
    await sessionComposer.and(page.locator(':focus')).waitFor()
    await page.keyboard.type('draft')
    assert.equal(await sessionComposer.inputValue(), 'draft')
    await sessionComposer.fill('')
    if (entry === 'sidebar') {
      await setNextContextMenuChoice('Delete session')
      await emptyRow.click({ button: 'right' })
    } else {
      await deleteFromPalette('New session')
    }
    await emptyRow.waitFor({ state: 'detached' })
    await composer.waitFor()
    await page.waitForFunction(
      async (cwd) =>
        !(await window.vela.sessions('local', 'quick')).some(
          (session) => (session.workspaceCwd ?? session.location?.cwd) === cwd,
        ),
      uxWs,
    )
    await setNextContextMenuChoice(null)
  }
  checks.push(
    'Palette deletion keeps the named session and its reply on Cancel, deletes on confirmation, and matches sidebar deletion for an empty unnamed session.',
  )

  // Clean up pinned ux-ws before restartJourney.
  await page
    .getByRole('button', { name: 'Workspace Settings', exact: true })
    .click()
  const unpinDlg = page.getByRole('dialog')
  await unpinDlg.getByRole('button', { name: 'Unpin', exact: true }).click()
  await unpinDlg.waitFor({ state: 'hidden' })

  checks.push(
    'Standalone 2-col chat, collapsible sidebar + merged header switcher, Composer attachments/slash commands/model-thinking, and sidebar Rename modal work end to end.',
  )
}

/**
 * Journey 6: an empty data directory opens on setup. A wrong key is refused before anything is
 * written; a good one saves the model, and the CLI then reads the same configuration.
 */
async function firstRunJourney() {
  console.log('Desktop verification: starting journey 6')
  const provider = startVerifyProvider()
  const dir = await mkdtemp(resolve(dataParent, 'vela-first-run-'))
  // A developer or CI with a provider key exported would close the gate this journey needs open.
  const third = await launchDev({
    VELA_DIR: dir,
    VELA_MODEL: undefined,
    ANTHROPIC_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
    OPENAI_API_BASE_URL: undefined,
    OPENAI_API_MODEL_NAME: undefined,
    OPENROUTER_API_KEY: undefined,
    DEEPSEEK_API_KEY: undefined,
  })
  try {
    const { page } = third
    await page.setViewportSize({ width: 1280, height: 800 })
    // The development window opens the specimen first; the product entry is index.html.
    await page.goto(new URL('index.html', page.url()).href)
    const title = page.getByRole('heading', { name: 'Give Vela a model.' })
    await title.waitFor()
    assert.equal(
      await page.getByLabel('Sidebar').count(),
      0,
      'Setup replaces the frame',
    )
    checks.push(
      'An empty data directory opens on setup, with no sidebar to leave it.',
    )

    const providers = page.getByRole('combobox', {
      name: 'Provider',
      exact: true,
    })
    assert.match(await providers.innerText(), /^anthropic/)
    await providers.press('ArrowDown')
    const providerList = page.getByRole('listbox')
    await providerList.waitFor()
    assert.deepEqual(
      (await providerList.getByRole('option').allTextContents())
        .map((name) => name.replace(' (no key)', ''))
        .sort(),
      ['Custom provider', 'anthropic', 'deepseek', 'openai', 'openrouter'],
    )
    await providers.press('Escape')
    await providerList.waitFor({ state: 'hidden' })
    const submit = page.getByRole('button', { name: 'Verify and save' })
    const initialModel = page.getByRole('combobox', {
      name: 'Model',
      exact: true,
    })
    const initialModelName = await initialModel.innerText()
    await initialModel.press('ArrowDown')
    assert.equal(
      initialModelName,
      await providerList.getByRole('option').first().innerText(),
    )
    await initialModel.press('Escape')
    await providerList.waitFor({ state: 'hidden' })
    assert.equal(await submit.isDisabled(), true, 'No key yet')
    await snapshot(page, 'journey-6-first-run')
    await page.getByLabel(/^API key/).fill(GOOD_KEY)
    assert.equal(
      await submit.isDisabled(),
      false,
      'A prefilled model and a key are enough to submit',
    )
    checks.push(
      'A fresh install opens on a built-in provider with its model chosen, and a key is the only thing missing.',
    )

    await pick(page, providers, 'Custom provider')
    await page.getByLabel('Provider name').fill('faux')
    await pick(
      page,
      page.getByRole('combobox', { name: 'Protocol', exact: true }),
      'OpenAI Chat Completions',
    )
    await page.getByLabel('Base URL').fill(provider.baseUrl)
    await page.getByLabel('Model ID').fill(reasoningModel)
    await page.getByLabel('API key').fill('wrong-key')
    assert.equal(
      await page.evaluate(() => scrollY),
      0,
      'Setup has not scrolled',
    )
    const inViewport = (element: typeof submit) =>
      element.evaluate((node) => {
        const { top, bottom, left, right, width, height } =
          node.getBoundingClientRect()
        return (
          width > 0 &&
          height > 0 &&
          top >= 0 &&
          left >= 0 &&
          bottom <= innerHeight &&
          right <= innerWidth
        )
      })
    assert(await inViewport(submit), 'Custom setup action fits at 1280×800')
    await submit.click()
    const alert = page.getByRole('alert')
    await alert.waitFor({ timeout: 60_000 })
    const reason = (await alert.textContent()) ?? ''
    assert.equal(
      reason,
      'invalid api key',
      `The alert carries the provider's reason alone, got: ${reason}`,
    )
    assert(await inViewport(alert), 'The refusal is visible at 1280×800')
    assert(
      await inViewport(submit),
      'The retry action stays visible at 1280×800',
    )
    for (const name of ['config.json', 'auth.json'])
      assert.equal(
        await Bun.file(resolve(dir, name)).exists(),
        false,
        `A rejected key writes no ${name}`,
      )
    checks.push(
      'A wrong key is refused with the provider’s reason and writes none of the config files.',
    )
    await themes(page, 'journey-6-setup-error')

    await page.getByLabel('API key').fill(GOOD_KEY)
    await page.getByRole('button', { name: 'Verify and save' }).click()
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor({
      timeout: 60_000,
    })
    await title.waitFor({ state: 'hidden' })
    const state = await page.evaluate(() => window.vela.settings())
    assert.equal(state.setup.required, false)
    assert.equal(state.model, `faux/${reasoningModel}`)
    assert.equal(state.files.config, resolve(dir, 'config.json'))
    assert(
      !JSON.stringify(state).includes(GOOD_KEY),
      'The settings the page reads carry no key',
    )
    checks.push(
      'A good key saves the model and opens Home, with the state the bridge reports and no key in it.',
    )

    const config = JSON.parse(
      await readFile(resolve(dir, 'config.json'), 'utf8'),
    )
    assert.equal(config.model, `faux/${reasoningModel}`)
    const auth = JSON.parse(await readFile(resolve(dir, 'auth.json'), 'utf8'))
    assert.deepEqual(auth.faux, { type: 'api_key', key: GOOD_KEY })
    assert.equal(config.providers.faux.api, 'openai-completions')
    assert.equal(config.providers.faux.baseUrl, provider.baseUrl)
    assert.deepEqual(config.providers.faux.models, [{ id: reasoningModel }])
    for (const name of ['config.json', 'auth.json'])
      assert.equal(
        (await stat(resolve(dir, name))).mode & 0o777,
        0o600,
        `${name} is private`,
      )
    checks.push(
      'The window writes config.json and auth.json (0600), including the custom provider.',
    )

    await page.reload()
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    assert.equal(await title.count(), 0)
    checks.push('A reload opens Home, because the saved configuration is read.')
    await themes(page, 'journey-6-home')

    const settingsTitle = page.getByRole('heading', {
      level: 1,
      name: 'Settings',
    })
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Settings' })
      .click()
    await settingsTitle.waitFor()
    const sections = page.getByLabel('Settings sections')
    await sections.getByRole('button', { name: 'General' }).waitFor()
    await page.getByText(resolve(dir, 'config.json'), { exact: true }).waitFor()
    await page.getByText(dir, { exact: true }).waitFor()
    checks.push(
      'Settings opens from the sidebar foot on General, naming the Vela folder and config.json.',
    )

    await sections.getByRole('button', { name: 'Models' }).click()
    await page.getByRole('heading', { name: 'Models', exact: true }).waitFor()
    await page.getByText(`faux/${reasoningModel}`, { exact: true }).waitFor()
    assert.equal(
      await page.getByText('config.json', { exact: true }).count(),
      2,
      'The model and custom provider name config.json',
    )
    // No thinking level is recorded on a fresh install, so no row claims one.
    assert.equal(
      await page.getByText('Thinking level', { exact: true }).count(),
      0,
      'A level Vela never saved is not shown',
    )
    await page.getByText('Saved', { exact: true }).waitFor()
    await page.getByText('auth.json', { exact: true }).waitFor()
    checks.push(
      'Settings › Models shows the saved model and key source, without a thinking level nothing recorded, and the file each row writes.',
    )
    await themes(page, 'journey-6-settings')

    await sections.getByRole('button', { name: 'Environments' }).click()
    await page
      .getByRole('heading', { name: 'Environments', exact: true })
      .waitFor()
    await page.getByText('local', { exact: true }).waitFor()
    await page.getByText(/Host skills, MCP servers, and prompts/).waitFor()
    await themes(page, 'journey-6-settings-environments')

    await sections.getByRole('button', { name: 'Logs & Data' }).click()
    await page
      .getByRole('heading', { name: 'Logs & Data', exact: true })
      .waitFor()
    await page.getByText('Daemon log', { exact: true }).waitFor()
    await page.getByText(dir).first().waitFor()
    await themes(page, 'journey-6-settings-logs')

    await sections.getByRole('button', { name: 'About' }).click()
    await page.getByRole('heading', { name: 'About', exact: true }).waitFor()
    const desktopManifest = JSON.parse(
      await readFile(resolve(root, 'package.json'), 'utf8'),
    ) as { version: string }
    assert.notEqual(desktopManifest.version, '0.0.0')
    await page
      .getByText(`v${desktopManifest.version}`, { exact: true })
      .waitFor()
    await page.getByText('https://velab.si', { exact: true }).waitFor()
    await page.getByText(/MIT License/).waitFor()
    await page.getByRole('button', { name: 'Copy diagnostics' }).click()
    await page.getByRole('button', { name: '✓ Copied' }).waitFor()
    await themes(page, 'journey-6-settings-about')

    await sections.getByRole('button', { name: 'Models' }).click()
    await page.getByRole('heading', { name: 'Models', exact: true }).waitFor()

    await page.getByRole('button', { name: 'Change model' }).click()
    const dialog = page.getByRole('dialog')
    await dialog
      .getByRole('combobox', { name: 'Provider', exact: true })
      .waitFor()
    assert.equal(
      await dialog
        .getByRole('combobox', { name: 'Provider', exact: true })
        .innerText(),
      'faux',
    )
    assert.equal(
      await dialog
        .getByRole('combobox', { name: 'Model', exact: true })
        .innerText(),
      reasoningModel,
    )
    assert.equal(
      await dialog.getByLabel('API key').inputValue(),
      '',
      'A saved key never comes back to the page',
    )
    await snapshot(page, 'journey-6-model-dialog')
    checks.push(
      'Change model opens the same form on the saved provider and model, with an empty key field.',
    )
    await Bun.write(
      resolve(dir, 'config.json'),
      JSON.stringify({
        ...config,
        providers: {
          ...config.providers,
          faux: {
            ...config.providers.faux,
            models: [{ id: reasoningModel, reasoning: true }],
          },
        },
      }),
    )
    await pick(
      page,
      dialog.getByRole('combobox', { name: 'Thinking level', exact: true }),
      'High',
    )
    await dialog.getByRole('button', { name: 'Verify and save' }).click()
    await dialog.waitFor({ state: 'hidden' })
    const savedLevel = async () =>
      (await Bun.file(resolve(dir, 'config.json')).json()).thinkingLevel
    assert.equal(await savedLevel(), 'high')
    await page.getByText('high', { exact: true }).waitFor()

    // The host must be using the model it saved: an endpoint that only answers `good-key` and
    // streams a reply, driven through the app's own composer.
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Home' })
      .click()
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    await page.getByRole('button', { name: 'New project' }).click()
    const projectDialog = page.getByRole('dialog')
    await projectDialog.getByLabel('Folder path').fill(project)
    await projectDialog.getByLabel('Name').fill('Setup project')
    await clickThatCloses(
      projectDialog.getByRole('button', { name: 'Create project' }),
      'Create project',
    )
    await projectDialog.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: 'Setup project' }).waitFor()
    const composer = page.getByLabel('Message Vela in this project')
    await composer.fill('Does the saved model answer?')
    await composer.press('Enter')
    await page
      .getByText('Local answer', { exact: true })
      .waitFor({ timeout: 60_000 })
    assert.equal(
      provider.lastStreamEffort(),
      'high',
      'A new session uses the saved effort without restart',
    )
    const firstStreamCount = provider.streamCount()
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Settings' })
      .click()
    await sections.getByRole('button', { name: 'Models' }).click()
    await page.getByRole('button', { name: 'Change model' }).click()
    assert.equal(
      await dialog
        .getByRole('combobox', { name: 'Thinking level', exact: true })
        .innerText(),
      'High',
    )
    await dialog.getByRole('button', { name: 'Verify and save' }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await savedLevel(), 'high')
    // Home sends Local messages to the project's same session, so use a new project
    // here to observe setDefaults on a genuinely different, newly created SDK session.
    const secondProject = resolve(dir, 'second-project')
    await mkdir(secondProject)
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'New project' })
      .click()
    await projectDialog.getByLabel('Folder path').fill(secondProject)
    await projectDialog.getByLabel('Name').fill('Second setup project')
    await clickThatCloses(
      projectDialog.getByRole('button', { name: 'Create project' }),
      'Create project',
    )
    await projectDialog.waitFor({ state: 'hidden' })
    await page
      .getByRole('heading', { name: 'Second setup project', exact: true })
      .waitFor()
    await sendIn(
      page,
      'Message Vela in this project',
      'Does the next session still think high?',
    )
    await page
      .getByText('Local answer', { exact: true })
      .waitFor({ timeout: 60_000 })
    assert.equal(
      provider.lastStreamEffort(),
      'high',
      'Keep current preserves the effort on another fresh session',
    )
    assert.equal(
      provider.streamCount(),
      firstStreamCount + 1,
      'The second probe reaches the provider',
    )
    await page.reload()
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Settings' })
      .click()
    await sections.getByRole('button', { name: 'Models' }).click()
    await page.getByText('high', { exact: true }).waitFor()
    checks.push(
      'Thinking High reaches the local provider on a fresh session in the running host, survives Keep current on a second session, and remains visible after reload.',
    )

    const cli = Bun.spawnSync(
      [
        'bun',
        resolve(root, '../../packages/vela/src/cli/main.ts'),
        '--list-models',
      ],
      {
        cwd: project,
        env: {
          ...verificationEnv(scratch),
          HOME: home,
          VELA_DIR: dir,
          VELA_MODEL: '',
          LARK_APP_ID: '',
          LARK_APP_SECRET: '',
          LARK_OWNERS: '',
        },
      },
    )
    const list = cli.stdout.toString()
    assert.equal(
      cli.exitCode,
      0,
      `vela --list-models failed: ${cli.stderr.toString()}`,
    )
    assert(list.includes(reasoningModel), `--list-models printed: ${list}`)
    checks.push(
      'The CLI reads the same directory: vela --list-models prints the saved model.',
    )
    console.log('Desktop verification: journey 6 passed')
  } catch (cause) {
    provider.stop()
    throw cause
  } finally {
    await third.close()
    await stopDaemon({ agentDir: dir }).catch(() => {})
  }
  try {
    const testSecret = crypto.randomUUID()
    await seedLarkChat(dir, testSecret)
    const fourth = await launchDev({
      VELA_DIR: dir,
      VELA_MODEL: undefined,
      VELA_DESKTOP_LARK: 'fake',
      VELA_DESKTOP_LARK_DIR: undefined,
    })
    try {
      checks.push(
        ...(await verifyLarkSettings(
          fourth.page,
          dir,
          project,
          themes,
          provider.hold,
          testSecret,
        )),
      )
    } finally {
      await fourth.close()
      await stopDaemon({ agentDir: dir }).catch(() => {})
    }
    const output = await readFile(resolve(evidence, 'forge.log'), 'utf8')
    assert(
      !output.includes(testSecret),
      'Desktop process output excludes the saved secret',
    )
  } finally {
    provider.stop()
  }
}

/** One person's line in the fake Lark group, delivered by the transport's poller. */
const larkSays = async (control: { op: string; [key: string]: unknown }) => {
  const path = resolve(larkDir, 'control.jsonl')
  await appendFile(path, `${JSON.stringify(control)}\n`)
  const lines = (await readFile(path, 'utf8'))
    .split('\n')
    .filter((line) => line.trim() !== '').length
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      const handled = JSON.parse(
        await readFile(resolve(larkDir, 'handled.json'), 'utf8'),
      ) as { lines?: number }
      if ((handled.lines ?? 0) >= lines) return
    } catch {
      // The first line is still on its way.
    }
    await Bun.sleep(20)
  }
  throw new Error('The fake Lark did not pick up the control line')
}

/**
 * The Lark journeys, on a scratch data directory whose only enabled group is the fake
 * `oc_alpha`: group chat, a topic started from Home, an uncertain send, a waiting
 * topic, and switching between a Lark project and a Local one without a reload.
 */
async function larkJourneys() {
  const dir = await mkdtemp(resolve(dataParent, 'vela-lark-'))
  await Bun.write(
    resolve(dir, 'config.json'),
    JSON.stringify({
      shellPath: shell,
      lark: {
        chats: [
          larkProject,
          gapProject,
          liveProject,
          jumpProject,
          emptyProject,
          denyProject,
          raceProject,
        ],
      },
    }),
  )
  await Bun.write(
    resolve(larkDir, 'seed.json'),
    JSON.stringify({
      chats: {
        [gapProject]: {
          name: 'Vela gap',
          messages: Array.from({ length: 60 }, (_, index) => ({
            sender: 'Alice',
            text: `Gap message ${index + 1} of the second group.`,
          })),
        },
        [liveProject]: {
          name: 'Vela live',
          messages: Array.from({ length: 120 }, (_, index) => ({
            sender: index % 2 === 0 ? 'Alice' : 'Bob',
            text: `Live message ${index + 1} of the third group.`,
          })),
        },
        [jumpProject]: {
          name: 'Vela jump',
          messages: Array.from({ length: 100 }, (_, index) => ({
            sender: 'Bob',
            text: `Jump message ${index + 1} of the fourth group.`,
          })),
        },
        [emptyProject]: { name: 'Vela empty' },
        [denyProject]: {
          name: 'Vela deny',
          messages: Array.from({ length: 3 }, (_, index) => ({
            sender: 'Bob',
            text: `Deny message ${index + 1} of the sixth group.`,
          })),
        },
        [raceProject]: {
          name: 'Vela race',
          messages: Array.from({ length: 160 }, (_, index) => ({
            sender: 'Bob',
            text: `Race message ${index + 1} of the seventh group.`,
          })),
        },
        [larkProject]: {
          name: 'Vela dev',
          messages: [
            // More than one page, so "Show earlier messages" has something to load.
            ...Array.from({ length: 55 }, (_, index) => ({
              sender: index % 2 === 0 ? 'Alice' : 'Bob',
              text: `Old message ${index + 1} of the group backlog.`,
            })),
            { sender: 'Alice', text: 'Morning, everyone.' },
            { sender: 'Bob', text: 'The nightly build is green.' },
            {
              sender: 'Vela',
              app: true,
              text: 'I will keep an eye on the retry test.',
            },
          ],
        },
      },
    }),
  )
  await Bun.write(resolve(larkDir, 'control.jsonl'), '')
  await Bun.write(
    larkScenario,
    JSON.stringify({
      responses: [
        // The app's short question in the group.
        { text: 'The retry test now covers a 429.' },
        // A person asking in the group.
        { text: 'Only the deploy step changed.' },
        // The busy group's live message.
        { text: 'Noted, the oldest page is still the end.' },
        { text: 'Noted, the busy group is answered.' },
        // Starting a topic from Home: a slow step keeps it visibly running.
        { toolCalls: [{ name: 'bash', input: { command: 'sleep 3' } }] },
        { text: 'I will read the deploy script first.' },
        // A reply in the same topic.
        { text: 'The deploy script still points at staging.' },
        // A topic that asks the person a question.
        {
          toolCalls: [
            {
              name: 'wait_for_input',
              input: { reason: 'Which colour should I use?' },
            },
          ],
        },
        { text: 'Which colour should I use?' },
        { text: 'Blue it is.' },
        { text: 'The unopened group received its answer.' },
        { text: 'The unopened topic received its answer.' },
        // A Local question in the same window.
        { text: 'Local answer in the same window.' },
        // Bidirectional Desktop <-> Lark decision card sync (patchCard).
        {
          toolCalls: [
            {
              name: 'wait_for_input',
              input: {
                question: 'Ready to ship the release build?',
                reason: 'Needs owner sign-off across Lark & Desktop.',
                options: [
                  { id: 'ship', label: 'Ship now', recommended: true },
                  { id: 'hold', label: 'Hold' },
                ],
              },
            },
          ],
        },
        { text: 'Ready to ship the release build?' },
        { text: 'Shipping the release build now.' },
      ],
      generate: Array.from({ length: 20 }, () => ({
        text: 'Compacted history',
      })),
    }),
  )
  console.log('Desktop verification: starting the Lark journeys')
  const lark = await launchDev({
    VELA_DIR: dir,
    VELA_MODEL: `faux:${larkScenario}`,
    VELA_DESKTOP_LARK: 'fake',
    VELA_DESKTOP_LARK_DIR: larkDir,
    LARK_APP_ID: 'cli_desktop_fake',
    LARK_APP_SECRET: 'fake-secret',
  })
  try {
    const { page } = lark
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(new URL('index.html', page.url()).href)
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    const sidebar = page.getByLabel('Sidebar')
    const panel = page.getByRole('complementary', { name: 'Threads' })
    const projectButton = sidebar.getByRole('button', {
      name: 'Vela dev Lark',
    })
    await projectButton.waitFor({ timeout: 30_000 })
    await page.getByText('Lark · on', { exact: true }).waitFor()
    checks.push(
      'A Lark group from the enabled chats is a project with the Lark tag, and the sidebar shows Lark · on.',
    )

    // Group history, a question from the app, and a person's answer in the group.
    await projectButton.click()
    await page.getByRole('heading', { name: 'Vela dev', exact: true }).waitFor()
    const banner = page.getByRole('banner')
    assert.equal(await banner.getByText('Lark', { exact: true }).count(), 1)
    // The raw chat ID stays out of the toolbar text; the title tooltip carries it.
    assert.equal(
      await banner
        .getByRole('heading', { name: 'Vela dev', exact: true })
        .getAttribute('title'),
      larkProject,
      'The header title tooltip names the chat id',
    )
    assert(
      !(await banner.textContent())?.includes(larkProject),
      'The header text does not show the raw chat id',
    )
    await page.getByText('Alice', { exact: true }).first().waitFor()
    await page.getByText('Morning, everyone.', { exact: true }).waitFor()
    await page.getByText('Bob', { exact: true }).first().waitFor()
    await page
      .getByText('The nightly build is green.', { exact: true })
      .waitFor()
    await page
      .getByText('I will keep an eye on the retry test.', { exact: true })
      .waitFor()
    checks.push(
      "The group chat shows people's messages with their names and Vela's reply.",
    )
    await page
      .getByText(/Vela posts it in the group as the bot, signed Vela app/)
      .waitFor()
    checks.push(
      'The project composer says the bot posts in the group, signed Vela app.',
    )

    const chat = page.getByLabel('Project chat')
    await sendIn(
      page,
      'Message Vela in this group',
      'What changed in the retry test?',
    )
    await chat
      .getByText('Vela app: What changed in the retry test?', { exact: true })
      .waitFor({ timeout: 30_000 })
    await chat
      .getByText('The retry test now covers a 429.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await chat
        .locator('[data-role="user"]')
        .filter({ hasText: 'What changed in the retry test?' })
        .count(),
      0,
      "The app's post is the bot's, not the person's bubble",
    )
    checks.push(
      "A short question sent from the app lands in the group as the bot with Vela app's signature, and the answer shows in the app.",
    )

    await larkSays({
      op: 'say',
      chatId: larkProject,
      text: 'Anything else I should know?',
      senderName: 'Alice',
    })
    await chat
      .getByText('Anything else I should know?', { exact: true })
      .waitFor({ timeout: 30_000 })
    await chat
      .getByText('Only the deploy step changed.', { exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push(
      "A person's message in the group shows with their name, and Vela's answer comes back to the app.",
    )

    assert.equal(
      await page
        .getByText('Old message 1 of the group backlog.', { exact: true })
        .count(),
      0,
      'The first page is the newest 50 messages',
    )
    await page.getByRole('button', { name: 'Show earlier messages' }).click()
    await page
      .getByText('Old message 1 of the group backlog.', { exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push(
      'The group reads its newest page first and loads earlier history when the person asks.',
    )

    // A long disconnect: the page holds 11–60, then 60 messages arrive, and the
    // refresh returns only 71–120. The gap is filled by reading back until the new
    // page reaches what is on screen, so 61–70 never go missing.
    await sidebar.getByRole('button', { name: 'Vela gap Lark' }).click()
    await page.getByRole('heading', { name: 'Vela gap', exact: true }).waitFor()
    await page
      .getByText('Gap message 60 of the second group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page
        .getByText('Gap message 10 of the second group.', { exact: true })
        .count(),
      0,
      'The first page is the newest 50 messages',
    )
    await larkSays({
      op: 'backlog',
      chatId: gapProject,
      texts: Array.from(
        { length: 60 },
        (_, index) => `Late message ${index + 61} of the second group.`,
      ),
    })
    // The backlog is stamped after the read that cached 11–60, so the cursor this page
    // holds cannot reach it: the refresh has to read back to close the gap.
    await Bun.sleep(2500)
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await sidebar.getByRole('button', { name: 'Vela gap Lark' }).click()
    await page
      .getByText('Late message 120 of the second group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await page
      .getByText('Late message 65 of the second group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page
        .getByText('Gap message 10 of the second group.', { exact: true })
        .count(),
      0,
      'The page still starts where the person had paged to',
    )
    await page
      .getByText('Gap message 60 of the second group.', { exact: true })
      .waitFor()
    checks.push(
      'After a long disconnect the refresh reads back to the page on screen, so the messages in between are not skipped.',
    )
    // One page further reaches the start of the group, and the button goes away.
    await page.getByRole('button', { name: 'Show earlier messages' }).click()
    await page
      .getByText('Gap message 1 of the second group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page.getByRole('button', { name: 'Show earlier messages' }).count(),
      0,
      'The oldest page is the end of the history',
    )
    await larkSays({
      op: 'say',
      chatId: gapProject,
      text: 'A new message after reaching the oldest page',
    })
    await page
      .getByText('Noted, the oldest page is still the end.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page.getByRole('button', { name: 'Show earlier messages' }).count(),
      0,
      'A live refresh does not restore paging after reaching the oldest message',
    )
    checks.push(
      'Paging reaches the oldest message after reconnect and stays exhausted after a live refresh.',
    )

    // Ordinary activity must not reset paging: a live message overlaps the page on
    // screen, so Show earlier still reaches the oldest history.
    await sidebar.getByRole('button', { name: 'Vela live Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela live', exact: true })
      .waitFor()
    await page
      .getByText('Live message 120 of the third group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page
        .getByText('Live message 70 of the third group.', { exact: true })
        .count(),
      0,
      'The first page is the newest 50 messages',
    )
    await page.getByRole('button', { name: 'Show earlier messages' }).click()
    await page
      .getByText('Live message 21 of the third group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await larkSays({
      op: 'say',
      chatId: liveProject,
      text: 'A live message in the busy group',
    })
    await page
      .getByText('A live message in the busy group', { exact: true })
      .waitFor({ timeout: 30_000 })
    await page
      .getByText('Noted, the busy group is answered.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page
        .getByText('Live message 21 of the third group.', { exact: true })
        .count(),
      1,
      'The refresh kept what the person had already paged to',
    )
    await page.getByRole('button', { name: 'Show earlier messages' }).click()
    await page
      .getByText('Live message 1 of the third group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push(
      'An ordinary live message does not reset paging: Show earlier still reaches the oldest history.',
    )

    // A newest page the host filtered to nothing carries no range, so it cannot mean
    // the older history was recalled: the page keeps what it shows.
    await larkSays({ op: 'filterNewest', chatId: liveProject, count: 51 })
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await sidebar.getByRole('button', { name: 'Vela live Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela live', exact: true })
      .waitFor()
    await page
      .getByText('Live message 1 of the third group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await page
      .getByText('Live message 21 of the third group.', { exact: true })
      .waitFor()
    checks.push(
      'A newest page with no visible rows never erases the history the page already read.',
    )

    // A filtered page inside the gap a long absence leaves: the refresh must read past
    // it, or the messages after it never appear and Show earlier jumps over them.
    await sidebar.getByRole('button', { name: 'Vela jump Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela jump', exact: true })
      .waitFor()
    await page
      .getByText('Jump message 100 of the fourth group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await larkSays({
      op: 'backlog',
      chatId: jumpProject,
      texts: Array.from(
        { length: 120 },
        (_, index) => `New message ${index + 101} of the fourth group.`,
      ),
    })
    await larkSays({
      op: 'filterText',
      chatId: jumpProject,
      texts: Array.from(
        { length: 50 },
        (_, index) => `New message ${index + 121} of the fourth group.`,
      ),
    })
    await Bun.sleep(2500)
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await sidebar.getByRole('button', { name: 'Vela jump Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela jump', exact: true })
      .waitFor()
    await page
      .getByText('New message 220 of the fourth group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await page
      .getByText('New message 120 of the fourth group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page
        .getByText('Jump message 15 of the fourth group.', { exact: true })
        .count(),
      0,
      'The refresh stops where the person had paged to',
    )
    await page.getByRole('button', { name: 'Show earlier messages' }).click()
    await page
      .getByText('Jump message 21 of the fourth group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Show earlier messages' }).click()
    await page
      .getByText('Jump message 1 of the fourth group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page.getByRole('button', { name: 'Show earlier messages' }).count(),
      0,
      'The oldest page is the end of the history',
    )
    checks.push(
      'A filtered page inside a disconnect gap is read past, so the messages after it appear and paging still reaches the oldest.',
    )
    await sidebar.getByRole('button', { name: 'Vela dev Lark' }).click()
    await page
      .getByText('Old message 55 of the group backlog.', { exact: true })
      .waitFor()
    await noOverflow(page)
    await themes(page, 'lark-journey-chat')

    // A session started from Home opens a topic, runs and finishes, then continues.
    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    assert.equal(
      await page
        .getByRole('combobox', { name: 'Project', exact: true })
        .textContent(),
      'Vela live · Lark',
      'Home defaults to the last project used',
    )
    const projectPicker = page.getByRole('combobox', {
      name: 'Project',
      exact: true,
    })
    await projectPicker.press('ArrowDown')
    const projects = page.getByRole('listbox')
    await projects.waitFor()
    const projectMenu = (await projects.boundingBox())!
    const projectTrigger = (await projectPicker.boundingBox())!
    const viewport = page.viewportSize() ?? {
      height: await page.evaluate(() => window.innerHeight),
    }
    assert(
      projectMenu.y >= projectTrigger.y + projectTrigger.height - 1 &&
        projectMenu.y + projectMenu.height <= viewport.height,
      'The Home composer list opens downward and stays on screen',
    )
    await projects
      .getByRole('option', { name: 'Vela dev · Lark', exact: true })
      .click()
    assert.equal(await page.locator('select').count(), 0)
    assert(
      await projectPicker.evaluate(
        (element) => document.activeElement === element,
      ),
      'Changing the Home project leaves focus on the picker',
    )
    await page
      .getByText('Vela opens a topic in Vela dev for it, started by you.')
      .waitFor()
    checks.push(
      'Home starts a session in the Lark project by opening a topic in the group.',
    )
    await sendIn(page, 'Message Vela', 'Check the deploy script')
    await page.getByRole('heading', { name: 'Vela dev', exact: true }).waitFor()
    const card = cardIn(page, 'Check the deploy script')
    await card.waitFor({ timeout: 30_000 })
    const topic = await waitForSessionState(
      page,
      larkProject,
      'Check the deploy script',
      'running',
      30_000,
      'lark',
    )
    await card.click()
    await panel
      .locator('header')
      .getByText('Check the deploy script', { exact: true })
      .waitFor()
    await panel.locator('span').getByText('Working', { exact: true }).waitFor()
    await waitForSessionState(
      page,
      larkProject,
      'Check the deploy script',
      'done',
      30_000,
      'lark',
    )
    await panel.locator('span').getByText('Done', { exact: true }).waitFor()
    await panel
      .getByText('I will read the deploy script first.', { exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push(
      'Starting a session from Home opens a topic in the right Threads drawer: the view shows it working and then done, with its reply.',
    )

    await waitForIdle(page, topic.sessionId, 30_000, 'lark')
    await sendIn(page, 'Message Vela in this topic', 'What does it deploy?')
    await panel
      .getByText('The deploy script still points at staging.', { exact: true })
      .waitFor({ timeout: 30_000 })
    const settled = await waitForSessionState(
      page,
      larkProject,
      'Check the deploy script',
      'done',
      30_000,
      'lark',
    )
    assert.equal(settled.sessionId, topic.sessionId, 'The same topic continued')
    const topics = await page.evaluate(
      (chatId) => window.vela.sessions('lark', chatId),
      larkProject,
    )
    assert.equal(
      topics.filter((session) => session.topic).length,
      1,
      'The reply did not open another topic',
    )
    checks.push(
      'A reply sent in the app continues the same topic and opens no second one.',
    )
    await panel
      .getByRole('button', { name: 'Open the group in Lark' })
      .waitFor()
    await themes(page, 'lark-journey-topic')

    // A topic whose next history read fails says why, and the read after that shows
    // the conversation cleanly when re-opened.
    const threadIdent = (
      await page.evaluate(
        (chatId) => window.vela.sessions('lark', chatId),
        larkProject,
      )
    ).find((session) => session.sessionId === topic.sessionId)!.topic!
    await panel.getByRole('button', { name: 'Back to threads' }).click()
    await larkSays({
      op: 'setTopicHistoryFailure',
      threadId: threadIdent.threadId,
      active: true,
    })
    await panel.getByRole('button', { name: /Check the deploy script/ }).click()
    const topicHistoryError = page.getByRole('alert').filter({
      hasText: 'Fake Lark denied the topic history',
    })
    await panel
      .getByRole('alert')
      .and(topicHistoryError)
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await topicHistoryError.count(),
      1,
      'A topic history error is isolated to that topic view',
    )
    await panel.getByRole('button', { name: 'Back to threads' }).click()
    await topicHistoryError.waitFor({ state: 'hidden' })
    await larkSays({
      op: 'setTopicHistoryFailure',
      threadId: threadIdent.threadId,
      active: false,
    })
    await panel.getByRole('button', { name: /Check the deploy script/ }).click()
    await panel
      .getByText('I will read the deploy script first.', { exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push(
      'A topic whose history read fails shows the reason, and the next read shows the conversation.',
    )

    // A card in the middle of a topic: the host filters it out of its page, and the
    // read must continue to the text behind it.
    await larkSays({
      op: 'cardInTopic',
      chatId: larkProject,
      threadId: threadIdent.threadId,
      after: 'Check the deploy script',
    })
    await panel.getByRole('button', { name: 'Back to threads' }).click()
    await panel.getByRole('button', { name: /Check the deploy script/ }).click()
    await panel
      .getByText('The deploy script still points at staging.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await panel.getByText('progress', { exact: true }).count(),
      0,
      'A card is not shown as text',
    )
    checks.push('A page the host filters to nothing does not end a topic read.')

    // A recalled message leaves the view on the next complete read.
    await larkSays({
      op: 'recall',
      text: 'The deploy script still points at staging.',
    })
    await panel.getByRole('button', { name: 'Back to threads' }).click()
    await panel.getByRole('button', { name: /Check the deploy script/ }).click()
    await panel
      .locator('[data-role="assistant"]')
      .getByText('The deploy script still points at staging.', { exact: true })
      .waitFor({ state: 'detached', timeout: 30_000 })
    checks.push('A message recalled in Lark leaves the topic on the next read.')
    await panel.getByRole('button', { name: 'Back to threads' }).click()

    // A topic that cannot start after the signed message reached Lark: re-read and say
    // so, restore nothing, and never resend on its own.
    const signedCopies = (text: string) =>
      page.evaluate(
        async ({ chatId, text }) => {
          const project = (await window.vela.projects()).find(
            (item) => item.channel === 'lark' && item.id === chatId,
          )!
          if (project.channel !== 'lark') return 0
          const listing = await window.vela.messages({
            sessionId: project.sessionId,
          })
          return listing.messages.filter(
            (message) => message.text === `Vela app: ${text}`,
          ).length
        },
        { chatId: larkProject, text },
      )
    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await larkSays({ op: 'failNextTopicStart' })
    await sendIn(page, 'Message Vela', 'A question that will not start a topic')
    await page.getByRole('heading', { name: 'Vela dev', exact: true }).waitFor()
    const posted = page.getByRole('alert')
    await posted.waitFor({ timeout: 30_000 })
    const postedText = (await posted.textContent()) ?? ''
    assert(
      postedText.includes('Vela posted it in the group'),
      `The page says the message is in the group: ${postedText}`,
    )
    assert(
      postedText.includes('check the group'),
      `The page says where to check: ${postedText}`,
    )
    assert.equal(
      await page.getByLabel('Message Vela in this group').inputValue(),
      '',
      'A posted send does not restore the draft',
    )
    assert.equal(
      await signedCopies('A question that will not start a topic'),
      1,
      'Exactly one signed copy reached the group',
    )
    const afterTopic = await page.evaluate(
      (chatId) => window.vela.sessions('lark', chatId),
      larkProject,
    )
    assert(
      !afterTopic.some(
        (session) =>
          session.topic &&
          session.task === 'A question that will not start a topic',
      ),
      'A topic that did not start has no session',
    )
    assert.equal(
      await panel
        .getByText('A question that will not start a topic', { exact: true })
        .count(),
      0,
      'The panel invented no session for the failed topic',
    )
    checks.push(
      'A topic that fails after the bot posted re-reads the group, says the message is there, keeps no draft and opens no session.',
    )
    await themes(page, 'lark-journey-posted')

    // A send with no receipt: the same re-read, and the draft is not offered again.
    await larkSays({ op: 'failNextSend' })
    await sendIn(
      page,
      'Message Vela in this group',
      'A question with no send receipt',
    )
    const uncertain = page.getByRole('alert').filter({
      hasText: 'may have been posted',
    })
    await uncertain.waitFor({ timeout: 30_000 })
    assert(
      ((await uncertain.textContent()) ?? '').includes('check the group'),
      'The page says where to check',
    )
    assert.equal(
      await page.getByLabel('Message Vela in this group').inputValue(),
      '',
      'An uncertain send does not restore the draft',
    )
    assert.equal(
      await signedCopies('A question with no send receipt'),
      1,
      'The signed message is in the group once',
    )
    const composerForm = page.locator('form').filter({
      has: page.getByLabel('Message Vela in this group'),
    })
    assert.equal(
      await composerForm.getByRole('button', { name: 'Send' }).isDisabled(),
      true,
      'An empty composer cannot resend',
    )
    await Bun.sleep(300)
    assert.equal(
      await signedCopies('A question with no send receipt'),
      1,
      'Nothing resent the message',
    )
    checks.push(
      'A send with no receipt re-reads the group, says it may have been posted, keeps no draft and does not resend.',
    )
    await themes(page, 'lark-journey-uncertain')

    // A waiting topic joins Home's Needs you, and an answer clears it.
    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await sendIn(page, 'Message Vela', 'Ask me which colour to use')
    await page.getByRole('heading', { name: 'Vela dev', exact: true }).waitFor()
    await waitForSessionState(
      page,
      larkProject,
      'Ask me which colour to use',
      'waiting',
      30_000,
      'lark',
    )
    await panel
      .getByRole('region', { name: 'Waiting on you' })
      .getByRole('button', { name: /Ask me which colour to use/ })
      .waitFor()
    checks.push('The panel lists the waiting Lark topic under Waiting on you.')
    await page.getByRole('button', { name: 'Home', exact: true }).click()
    const need = page.getByRole('button', {
      name: /Which colour should I use\?/,
    })
    await need.waitFor({ timeout: 30_000 })
    const needText = (await need.textContent()) ?? ''
    assert(needText.includes('Ask me which colour to use'), needText)
    assert(needText.includes('Vela dev'), needText)
    assert(needText.includes('Lark'), needText)
    checks.push(
      'Home leads with the waiting Lark topic, naming its project and tag.',
    )
    await need.click()
    await page.getByRole('heading', { name: 'Vela dev', exact: true }).waitFor()
    await panel
      .locator('header')
      .getByText('Ask me which colour to use', { exact: true })
      .waitFor()
    await panel
      .locator('span')
      .getByText('Needs you', { exact: true })
      .waitFor()
    await panel
      .getByText('Which colour should I use?', { exact: true })
      .waitFor()
    checks.push(
      'Opening it from Home shows the question in the right Threads drawer.',
    )
    await waitForIdle(
      page,
      (
        await waitForSessionState(
          page,
          larkProject,
          'Ask me which colour to use',
          'waiting',
          30_000,
          'lark',
        )
      ).sessionId,
      30_000,
      'lark',
    )
    await sendIn(page, 'Message Vela in this topic', 'Blue')
    await panel
      .getByText('Blue it is.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await waitForSessionState(
      page,
      larkProject,
      'Ask me which colour to use',
      'done',
      30_000,
      'lark',
    )
    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await page.getByText('Nothing needs you right now.').waitFor()
    assert.equal(
      await page
        .getByRole('button', { name: /Which colour should I use\?/ })
        .count(),
      0,
    )
    checks.push(
      'Answering the waiting topic in the app clears it from Home and finishes it.',
    )

    // A group nobody has written in yet finishes its first read: the page shows its
    // empty state and composer instead of a loading placeholder forever.
    await sidebar.getByRole('button', { name: 'Vela empty Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela empty', exact: true })
      .waitFor()
    await page.getByLabel('Message Vela in this group').waitFor({
      timeout: 30_000,
    })
    await page.getByText(/Ask Vela a short question here/).waitFor()
    assert.equal(
      await page.locator('[aria-busy="true"]').count(),
      0,
      'The empty group left its loading state',
    )
    checks.push(
      'A group with no messages shows its empty state and composer on the first open.',
    )
    await themes(page, 'lark-journey-empty')

    // A first read that fails leaves the loading state too, with its reason on screen.
    await larkSays({ op: 'failNextGroupHistory' })
    await sidebar.getByRole('button', { name: 'Vela deny Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela deny', exact: true })
      .waitFor()
    await page
      .getByRole('alert')
      .filter({ hasText: 'Fake Lark dropped the group history read' })
      .waitFor({ timeout: 30_000 })
    await page.getByLabel('Message Vela in this group').waitFor()
    assert.equal(
      await page.locator('[aria-busy="true"]').count(),
      0,
      'The failed first read left its loading state',
    )
    // The next read is a normal one and shows the group.
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await sidebar.getByRole('button', { name: 'Vela deny Lark' }).click()
    await page
      .getByText('Deny message 1 of the sixth group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push(
      'A group whose first read fails shows the reason and the composer, and reads normally after that.',
    )

    // An older page that lands while a refresh reads is not dropped when the refresh
    // applies: the refresh merges into what the page shows now, not into its snapshot.
    await sidebar.getByRole('button', { name: 'Vela race Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela race', exact: true })
      .waitFor()
    await page
      .getByText('Race message 160 of the seventh group.', { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await page
        .getByText('Race message 60 of the seventh group.', { exact: true })
        .count(),
      0,
      'The first page is the newest 50 messages',
    )
    const refreshedText = 'The delayed refresh has updated the newest message.'
    await larkSays({
      op: 'holdGroupRefresh',
      chatId: raceProject,
      refreshedText,
    })
    await page.getByRole('button', { name: 'Show earlier messages' }).click()
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await sidebar.getByRole('button', { name: 'Vela race Lark' }).click()
    await page
      .getByRole('heading', { name: 'Vela race', exact: true })
      .waitFor()
    const olderRaceMessage = page.getByText(
      'Race message 61 of the seventh group.',
      { exact: true },
    )
    await olderRaceMessage.waitFor({ timeout: 30_000 })
    await larkSays({ op: 'releaseGroupRefresh' })
    await page
      .getByText(refreshedText, { exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal(
      await olderRaceMessage.isVisible(),
      true,
      'The older page is still visible after the refresh marker appears',
    )
    checks.push(
      'An older page that arrives during a refresh stays on the page when the refresh applies.',
    )

    // The group is visible, but its previously opened topic is not.
    await sidebar.getByRole('button', { name: 'Vela dev Lark' }).click()
    await page.getByRole('heading', { name: 'Vela dev', exact: true }).waitFor()
    await page
      .getByText('The retry test now covers a 429.', { exact: true })
      .waitFor()
    await larkSays({ op: 'recordHistoryReads' })
    const historyReads = resolve(larkDir, 'history-reads.log')
    await Bun.write(historyReads, '')
    // Wait for the UI's subscription to observe each real Lark history event.
    const observe = (chatId: string, sessionId?: string) =>
      page.evaluate(
        ({ chatId, sessionId }) => {
          const observed = new Promise<void>((resolve, reject) => {
            let changes = 0
            const timer = window.setTimeout(() => {
              off()
              reject(new Error('Lark did not send both history changes'))
            }, 15_000)
            const off = window.vela.onEvent((event) => {
              if (
                event.type !== 'channel' ||
                event.channel !== 'lark' ||
                event.value.type !== 'channel_history_changed' ||
                event.value.chatId !== chatId ||
                event.value.sessionId !== sessionId
              )
                return
              if (++changes < 2) return
              window.clearTimeout(timer)
              off()
              resolve()
            })
          })
          Object.assign(window, { observedHistoryChange: observed })
        },
        { chatId, sessionId },
      )
    const seen = () =>
      page.evaluate(
        () =>
          (window as Window & { observedHistoryChange?: Promise<void> })
            .observedHistoryChange,
      )
    await observe(gapProject)
    await larkSays({
      op: 'say',
      chatId: gapProject,
      text: 'Message in the unopened group',
    })
    await seen()
    await observe(larkProject, topic.sessionId)
    await larkSays({
      op: 'say',
      chatId: larkProject,
      threadId: threadIdent.threadId,
      text: 'Message in the unopened topic',
    })
    await seen()
    const loggedReads = Bun.file(historyReads)
    const deadline = Date.now() + 10_000
    while (
      !(await loggedReads.text()).includes(`group:${larkProject}\n`) &&
      Date.now() < deadline
    )
      await Bun.sleep(20)
    assert(
      (await loggedReads.text()).includes(`group:${larkProject}\n`),
      'The open group is refreshed',
    )
    const reads = await loggedReads.text()
    assert(
      !reads.includes(`group:${gapProject}\n`),
      'No reads for an unopened group',
    )
    assert(
      !reads.includes(`topic:${threadIdent.threadId}\n`),
      'No reads for an unopened topic',
    )
    checks.push(
      'Live Lark history reads are limited to the open group and topic.',
    )

    // Switching projects and sessions in one running app, with no reload.
    await page.evaluate(() => {
      Object.assign(window, { switchedWithoutReload: true })
    })
    await sidebar.getByRole('button', { name: 'Vela dev Lark' }).click()
    await page
      .getByText('The retry test now covers a 429.', { exact: true })
      .waitFor()
    await panel.getByRole('button', { name: /Check the deploy script/ }).click()
    await panel
      .getByText('I will read the deploy script first.', { exact: true })
      .waitFor()
    await sidebar.getByRole('button', { name: 'New project' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Folder path').fill(larkWorkspace)
    await dialog.getByLabel('Name').fill('Local side')
    await clickThatCloses(
      dialog.getByRole('button', { name: 'Create project' }),
      'Create project',
    )
    await dialog.waitFor({ state: 'hidden' })
    await page
      .getByRole('heading', { name: 'Local side', exact: true })
      .waitFor()
    await sendIn(
      page,
      'Message Vela in this project',
      'A question on the Local side',
    )
    await page
      .getByText('Local answer in the same window.', { exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push('A Local project works in the same window as a Lark one.')
    await sidebar.getByRole('button', { name: 'Vela dev Lark' }).click()
    await page
      .getByText('The retry test now covers a 429.', { exact: true })
      .waitFor()
    await panel.getByRole('button', { name: /Check the deploy script/ }).click()
    await panel
      .getByText('I will read the deploy script first.', { exact: true })
      .waitFor()
    await sidebar.getByRole('button', { name: 'Local side Local' }).click()
    await page
      .getByRole('region', { name: 'Session messages' })
      .getByText('A question on the Local side', { exact: true })
      .waitFor()
    assert.equal(
      await page.evaluate(
        () =>
          (window as Window & { switchedWithoutReload?: boolean })
            .switchedWithoutReload,
      ),
      true,
      'The window never reloaded',
    )
    await page.getByText('Lark · on', { exact: true }).waitFor()
    await noOverflow(page)
    await themes(page, 'lark-journey-switch')
    checks.push(
      'Moving between a Lark project, a Local project and their sessions works in one running app, with Lark still on.',
    )

    // Verify Desktop ApprovalCard resolution triggers real Lark patchCard with decidedBy="Vela app".
    const waitForCardEntry = async (
      predicate: (entry: { op: string; card: unknown }) => boolean,
    ) => {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const raw = await readFile(
          resolve(larkDir, 'cards.jsonl'),
          'utf8',
        ).catch(() => '')
        const lines = raw.split('\n').filter((line) => line.trim() !== '')
        for (const line of lines) {
          const parsed = JSON.parse(line) as { op: string; card: unknown }
          if (predicate(parsed)) return parsed
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      throw new Error('Timed out waiting for matching fake Lark card log entry')
    }

    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await pick(
      page,
      page.getByRole('combobox', { name: 'Project', exact: true }),
      'Vela dev · Lark',
    )
    await sendIn(page, 'Message Vela', 'Release sign-off check')
    await page.getByRole('heading', { name: 'Vela dev', exact: true }).waitFor()
    const showThreads = page.getByRole('button', {
      name: 'Show threads',
      exact: true,
    })
    if (await showThreads.isVisible()) {
      await showThreads.click()
    }
    await panel.waitFor()
    const signoffTopic = panel.getByRole('button', {
      name: /Release sign-off check/,
    })
    await signoffTopic.waitFor({ timeout: 30_000 })
    await signoffTopic.click()
    const larkCard = panel.getByRole('region', { name: 'Question from Vela' })
    await larkCard.waitFor({ timeout: 30_000 })
    await larkCard
      .getByText('Ready to ship the release build?', { exact: true })
      .waitFor()
    await larkCard.getByRole('button', { name: /Ship now/ }).waitFor()
    await waitForCardEntry(
      (entry) =>
        entry.op === 'sendCard' &&
        JSON.stringify(entry.card).includes('Ship now'),
    )
    const larkTrayWaiting = await page.evaluate(() => window.vela.trayState())
    assert.equal(larkTrayWaiting.status, 'waiting')
    assert.equal(larkTrayWaiting.larkEnabled, true)
    assert.ok(larkTrayWaiting.waitingCount >= 1)

    await larkCard.getByRole('button', { name: /Ship now/ }).click()
    await page
      .getByText('Shipping the release build now.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await larkCard.waitFor({ state: 'detached' })
    const larkTrayCleared = await page.evaluate(() => window.vela.trayState())
    assert.equal(larkTrayCleared.waitingCount, 0)
    await waitForCardEntry((entry) => {
      if (entry.op !== 'patchCard') return false
      const serialized = JSON.stringify(entry.card)
      return serialized.includes('Vela app') && serialized.includes('Ship now')
    })
    checks.push(
      'Resolving a structured wait_for_input card in Desktop patches the corresponding Lark interactive card (patchCard) with Vela app.',
    )
  } finally {
    await lark.close()
    await stopDaemon({ agentDir: dir }).catch(() => {})
  }
}

/**
 * A Lark group that is configured but not connected: the project stays listed, its
 * page says Lark is off, and a Local project keeps answering in the same window.
 */
async function larkOffJourney() {
  const dir = await mkdtemp(resolve(dataParent, 'vela-lark-off-'))
  await Bun.write(
    resolve(dir, 'config.json'),
    JSON.stringify({
      shellPath: shell,
      lark: { chats: [larkProject] },
    }),
  )
  await Bun.write(
    larkOffScenario,
    JSON.stringify({
      responses: [{ text: 'Local answer while Lark is off.' }],
      generate: Array.from({ length: 20 }, () => ({
        text: 'Compacted history',
      })),
    }),
  )
  console.log('Desktop verification: starting the Lark-off journey')
  const app = await launchDev({
    VELA_DIR: dir,
    VELA_MODEL: `faux:${larkOffScenario}`,
    VELA_DESKTOP_LARK: undefined,
    VELA_DESKTOP_LARK_DIR: undefined,
    LARK_APP_ID: '',
    LARK_APP_SECRET: '',
  })
  try {
    const { page } = app
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(new URL('index.html', page.url()).href)
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    await page.getByText('Lark · off', { exact: true }).waitFor()
    // With no connection the group has no readable name, so it shows a short label from its chat id.
    const group = page
      .getByLabel('Sidebar')
      .getByRole('button', { name: `Lark group ${larkProject.slice(-6)} Lark` })
    await group.waitFor()
    assert.equal(
      await group.locator('[title]').first().getAttribute('title'),
      larkProject,
    )
    checks.push(
      'A configured group with Lark off stays listed under a short label from its chat id (full id in the tooltip), and the sidebar says Lark · off.',
    )
    await group.click()
    await page.getByText('Lark is off.', { exact: true }).waitFor()
    await page.getByText(/Local projects keep working/).waitFor()
    assert.equal(
      await page.getByLabel('Message Vela in this group').count(),
      0,
      'A Lark project with no connection offers no composer',
    )
    await themes(page, 'lark-off')
    checks.push(
      'A Lark project while Lark is off says so and offers no composer.',
    )

    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'New project' })
      .click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Folder path').fill(larkWorkspace)
    await dialog.getByLabel('Name').fill('Off Local')
    await clickThatCloses(
      dialog.getByRole('button', { name: 'Create project' }),
      'Create project',
    )
    await dialog.waitFor({ state: 'hidden' })
    await page
      .getByRole('heading', { name: 'Off Local', exact: true })
      .waitFor()
    await sendIn(page, 'Message Vela in this project', 'Does Local still work?')
    await page
      .getByText('Local answer while Lark is off.', { exact: true })
      .waitFor({ timeout: 30_000 })
    await page.getByText('Lark · off', { exact: true }).waitFor()
    checks.push(
      'With Lark off, a Local project still answers in the same window.',
    )

    // A send to the group is refused before anything is posted: the reason shows and
    // the draft comes back (the `not-sent` outcome, never a resend).
    await page.getByRole('button', { name: 'Home', exact: true }).click()
    await pick(
      page,
      page.getByRole('combobox', { name: 'Project', exact: true }),
      `Lark group ${larkProject.slice(-6)} · Lark`,
    )
    const homeComposer = page.getByLabel('Message Vela', { exact: true })
    await homeComposer.fill('A question while Lark is off')
    await homeComposer.press('Enter')
    const refused = page.getByRole('alert')
    await refused.waitFor({ timeout: 30_000 })
    assert(
      ((await refused.textContent()) ?? '').includes('Lark is not connected'),
      'The refusal carries the host reason',
    )
    // The composer clears on submit and puts the text back when the send is refused.
    await page.waitForFunction(
      (text) =>
        document.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="Message Vela"]',
        )?.value === text,
      'A question while Lark is off',
      { timeout: 5_000 },
    )
    checks.push('A message that was not sent keeps its draft in the composer.')
    assert.deepEqual(
      await page.evaluate(
        (chatId) => window.vela.sessions('lark', chatId),
        larkProject,
      ),
      [],
      'The refused send created no session',
    )
    checks.push(
      'A send to a Lark project while Lark is off shows the reason and returns its draft.',
    )
    await noOverflow(page)
  } finally {
    await app.close()
    await stopDaemon({ agentDir: dir }).catch(() => {})
  }
}

/** Journeys 4 and 5 end by starting the app again on the same scratch data. */
async function restartJourney() {
  console.log('Desktop verification: restarting Electron')
  const second = await launchDev()
  try {
    const { page } = second
    await page.setViewportSize({ width: 1280, height: 800 })
    // The development window opens the specimen first; the product entry is index.html.
    await page.goto(new URL('index.html', page.url()).href)
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    const sidebar = page.getByLabel('Sidebar')
    const panel = page.getByRole('complementary', { name: 'Threads' })
    for (const name of ['Alpha', 'Beta'])
      await sidebar.getByRole('button', { name: `${name} Local` }).waitFor()
    await sidebar.getByRole('button', { name: 'Beta Local' }).click()
    await page
      .getByRole('region', { name: 'Session messages' })
      .getByText('What is in Beta?', { exact: true })
      .waitFor({ timeout: 30_000 })
    await page.getByText('Beta answer', { exact: true }).waitFor()
    await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
    await page
      .getByRole('heading', { name: 'Alpha', exact: true })
      .waitFor({ timeout: 30_000 })
    checks.push(
      'After a restart the same data directory brings back both projects and their conversations.',
    )
    await snapshot(page, 'journey-4-restart')

    // Quick Chat & sidebar right-click session rename/delete work without a linked folder.
    await sidebar
      .getByRole('button', { name: 'Quick chat', exact: true })
      .click()
    await page
      .getByRole('heading', { name: 'Quick chat', exact: true })
      .waitFor()
    assert.equal(await panel.count(), 0)
    await page.evaluate(() =>
      window.vela.createSession({
        projectId: null,
        name: 'Quick restart draft',
      }),
    )
    await page.reload()
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    await sidebar
      .getByRole('button', { name: 'Quick chat', exact: true })
      .click()
    const quickRow = sidebar.getByRole('button', {
      name: 'Quick restart draft',
      exact: true,
    })
    await quickRow.waitFor({ timeout: 10_000 })
    await setNextContextMenuChoice('Rename…')
    await quickRow.click({ button: 'right' })
    const renameDlg = page.getByRole('dialog')
    await renameDlg.getByLabel('Session name', { exact: true }).waitFor()
    await setNextContextMenuChoice(null)
    await renameDlg
      .getByLabel('Session name', { exact: true })
      .fill('Renamed quick')
    await renameDlg.getByLabel('Session name', { exact: true }).press('Enter')
    await renameDlg.waitFor({ state: 'hidden' })
    const renamedRow = sidebar.getByRole('button', {
      name: 'Renamed quick',
      exact: true,
    })
    await renamedRow.waitFor()
    await setNextContextMenuChoice('Delete session')
    await renamedRow.click({ button: 'right' })
    await clickThatCloses(
      page
        .getByRole('dialog')
        .getByRole('button', { name: 'Delete session', exact: true }),
      'Delete session',
    )
    await setNextContextMenuChoice(null)
    await renamedRow.waitFor({ state: 'detached' })
    checks.push(
      'Quick chat supports creating, sidebar renaming via modal, and deleting projectless sessions.',
    )

    // Remove project from sidebar while keeping the folder intact on disk, and verify ~ header path shortening.
    const gammaRow = sidebar.getByRole('button', { name: 'Gamma Local' })
    await gammaRow.click()
    await page
      .getByRole('banner')
      .getByText('~/gamma', { exact: true })
      .waitFor()
    assert.equal(
      await page
        .getByRole('banner')
        .getByRole('button', { name: /Remove project/i })
        .count(),
      0,
    )
    const file = resolve(gamma, 'keep.txt')
    await Bun.write(file, 'Keep this file')
    const confirm = page.getByRole('dialog', { name: 'Remove project' })
    await setNextContextMenuChoice('Remove project')
    await gammaRow.click({ button: 'right' })
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await confirm.waitFor({ state: 'detached' })
    await setNextContextMenuChoice('Remove project')
    await gammaRow.click({ button: 'right' })
    await confirm.getByRole('button', { name: 'Remove project' }).click()
    await setNextContextMenuChoice(null)
    await gammaRow.waitFor({ state: 'detached' })
    assert.equal((await stat(gamma)).isDirectory(), true)
    assert.equal(await readFile(file, 'utf8'), 'Keep this file')
    checks.push(
      'Removing a project removes it from Vela while leaving files on disk.',
    )

    // Settings › General exposes Theme (default system) and Stop background service when quitting Vela (default off).
    await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
    const themePicker = page.getByRole('combobox', {
      name: 'Theme',
      exact: true,
    })
    assert.equal((await themePicker.textContent())?.trim(), 'System')
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.theme),
      undefined,
    )
    await pick(page, themePicker, 'Dark')
    await page.waitForFunction(
      async () =>
        document.documentElement.dataset.theme === 'dark' &&
        (await window.vela.settings()).theme === 'dark',
    )
    await pick(page, themePicker, 'High contrast')
    await page.waitForFunction(
      async () =>
        document.documentElement.dataset.theme === 'high-contrast' &&
        (await window.vela.settings()).theme === 'high-contrast',
    )
    await pick(page, themePicker, 'System')
    await page.waitForFunction(
      async () =>
        document.documentElement.dataset.theme === undefined &&
        (await window.vela.settings()).theme === 'system',
    )
    checks.push(
      'General settings switches Theme (System, Dark, High contrast) and persists desktop-preferences.json.',
    )

    const quitToggle = page.getByRole('switch', {
      name: 'Stop background service when quitting Vela',
    })
    assert.equal(await quitToggle.isChecked(), false)
    await quitToggle.click()
    await page.waitForFunction(
      async () => (await window.vela.settings()).stopDaemonOnQuit === true,
    )
    await quitToggle.click()
    await page.waitForFunction(
      async () => (await window.vela.settings()).stopDaemonOnQuit === false,
    )
    checks.push('General settings toggles stopDaemonOnQuit with default off.')

    // Journey 5: the cancelled routine stays gone, the other one keeps its next run.
    await sidebar.getByRole('button', { name: 'Routines' }).click()
    await page.getByRole('heading', { name: 'Routines', exact: true }).waitFor()
    const alphaGroup = page
      .locator('main')
      .getByRole('region', { name: 'Alpha' })
    const alpha = await projectNamed(page, 'Alpha')
    const remaining = (await routinesIn(page, alpha.id)).routines
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0]?.message, 'Check the CI log')
    await alphaGroup.getByText('Check the CI log', { exact: true }).waitFor()
    assert.equal(
      await alphaGroup.getByText('Review the report', { exact: true }).count(),
      0,
      'The cancelled routine stayed cancelled',
    )
    await alphaGroup
      .getByText(`Next: ${remaining[0]!.nextRun}`, { exact: true })
      .waitFor()
    await snapshot(page, 'journey-5-restart')
    checks.push(
      'After a restart a cancelled routine is still gone and the kept one has its next run.',
    )
  } finally {
    await second.close()
    await stopDaemon({ agentDir: data }).catch(() => {})
  }
}

// Playwright translates chromiumSandbox=false into --no-sandbox on Linux.
const packagedSandbox = !(
  process.platform === 'linux' &&
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.VELA_DESKTOP_CI_NO_SANDBOX === '1'
)

/** On Linux the packaged process can exit before Playwright closes its browser context. */
async function closePackagedApp(app: ElectronApplication) {
  const child = app.process()
  const exited = new Promise<void>((done, reject) => {
    child.once('exit', (code, signal) => {
      if (code === 0) done()
      else reject(new Error(`Packaged Electron exited with ${signal ?? code}`))
    })
  })
  await Promise.race([app.close(), exited])
}

async function packagedLarkProject(executablePath: string) {
  const agentDir = resolve(scratch, 'packaged-lark-data')
  const chatId = 'oc_packaged'
  await mkdir(agentDir)
  await Bun.write(
    resolve(agentDir, 'config.json'),
    JSON.stringify({ lark: { chats: [chatId] } }),
  )
  const app = await _electron.launch({
    executablePath,
    chromiumSandbox: packagedSandbox,
    args: [`--user-data-dir=${resolve(scratch, 'packaged-lark-profile')}`],
    env: { ...env, VELA_DIR: agentDir },
    timeout: 30_000,
  })
  try {
    const page = await app.firstWindow({ timeout: 30_000 })
    page.setDefaultTimeout(30_000)
    watch(page)
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    const observed = await page.evaluate(async () => ({
      settings: await window.vela.settings(),
      connection: await window.vela.connection('lark'),
      projects: await window.vela.projects(),
    }))
    assert.deepEqual(observed.settings.lark.chats, [chatId])
    assert.equal(observed.connection.connected, false)
    assert.deepEqual(
      observed.projects
        .filter((project) => project.channel === 'lark')
        .map((project) => project.id),
      [chatId],
      'The packaged host lists the configured Lark project with no credentials',
    )
    checks.push(
      'The packaged host lists the configured Lark project with no credentials.',
    )
  } finally {
    await closePackagedApp(app)
    await stopDaemon({ agentDir }).catch(() => {})
  }
}

async function packaged(appPath: string) {
  const appRoot = resolve(appPath)
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--verify', '--deep', '--strict', appRoot])
    checks.push(
      'Packaged Vela.app passed deep, strict code signature verification.',
    )
  }
  const resources = resolve(
    appRoot,
    process.platform === 'darwin' ? 'Contents/Resources' : 'resources',
  )
  const executablePath = resolve(
    appRoot,
    process.platform === 'darwin' ? 'Contents/MacOS/Vela' : 'Vela',
  )
  if (process.platform === 'darwin') {
    // Load the shipped binary by absolute path. A workspace installation of
    // pi-tui must not mask a missing helper. Never read the clipboard here.
    const helper = resolve(
      resources,
      'app.asar.unpacked/.vite/build/native/darwin/prebuilds',
      `darwin-${process.arch}`,
      'darwin-platform.node',
    )
    execFileSync(
      executablePath,
      [
        '-e',
        `
      const helper = require(process.argv[1])
      for (const method of ['getFilePaths', 'getImage', 'getText']) {
        if (typeof helper[method] !== 'function') throw Error('Missing ' + method)
      }
    `,
        helper,
      ],
      {
        cwd: scratch,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: 10000,
      },
    )
    checks.push(
      'The packaged CLI clipboard helper loads in Electron without workspace dependencies.',
    )
  }
  await packagedLarkProject(executablePath)
  const fakeDockerSocket = resolve(scratch, 'verify-docker-unavailable.sock')
  const app = await _electron.launch({
    executablePath,
    chromiumSandbox: packagedSandbox,
    args: [`--user-data-dir=${profile}`],
    env: {
      ...env,
      DOCKER_HOST: `unix://${fakeDockerSocket}`,
    },
    timeout: 30_000,
  })
  try {
    const page = await app.firstWindow({ timeout: 30_000 })
    page.setDefaultTimeout(30_000)
    watch(page)
    await page.waitForLoadState('networkidle')
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    await rendererSafety(page)
    assert.equal(await app.evaluate(({ app }) => app.getName()), 'Vela Test')
    const settings = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      return { minimum: window.getMinimumSize() }
    })
    assert.deepEqual(settings.minimum, [800, 600])
    assert.equal(
      await app.evaluate(({ app }) => app.getPath('userData')),
      profile,
    )
    assert.deepEqual(
      await app.evaluate(() => ({
        home: process.env.HOME,
        nodeHome: process.getBuiltinModule('os').homedir(),
        data: process.env.VELA_DIR,
      })),
      { home, nodeHome: home, data },
      'Packaged Node main uses the scratch home and VELA_DIR',
    )
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(800, 600),
    )
    await noOverflow(page)
    await snapshot(page, 'packaged-minimum')
    await page.emulateMedia({
      colorScheme: null,
      contrast: 'no-preference',
      forcedColors: 'none',
    })
    for (const theme of ['light', 'dark'] as const) {
      await app.evaluate(({ nativeTheme }, value) => {
        nativeTheme.themeSource = value
      }, theme)
      await page.waitForFunction(
        (expected) =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--vela-ink')
            .trim() === expected,
        tokens.tokens['vela-ink'][theme],
      )
      await snapshot(page, `packaged-system-${theme}`)
    }
    await page.emulateMedia({ contrast: 'more' })
    await page.waitForFunction(
      (expected) =>
        getComputedStyle(document.documentElement)
          .getPropertyValue('--vela-ink')
          .trim() === expected,
      tokens.tokens['vela-ink']['high-contrast'],
    )
    await snapshot(page, 'packaged-system-high-contrast')
    await page.setViewportSize({ width: 1280, height: 800 })
    await bridgeJourney(page)
    await journeyOne(page, app)
    const asar = await import('@electron/asar')
    const files = asar.listPackage(resolve(resources, 'app.asar'), {
      isPack: false,
    })
    assert(
      (
        await stat(
          resolve(resources, 'app.asar.unpacked/.vite/build/daemon.mjs'),
        )
      ).isFile(),
      'Packaged app unpacks daemon.mjs for ELECTRON_RUN_AS_NODE=1',
    )
    assert(
      (
        await stat(
          resolve(resources, 'app.asar.unpacked/.vite/build/guest.cjs'),
        )
      ).isFile(),
      'Packaged app unpacks guest.cjs for Docker environments',
    )
    assert(
      files.some((file) => file.endsWith('/photon_rs_bg.wasm')),
      'Packaged SDK contains its image decoder',
    )
    assert.equal(
      files.some((file) => /specimen|preview/i.test(file)),
      false,
      'No specimen files in packaged app',
    )
    const scriptFiles = files.filter((file) =>
      /\.(js|cjs|html|css)$/.test(file),
    )
    for (const file of scriptFiles) {
      const text = asar
        .extractFile(resolve(resources, 'app.asar'), file.slice(1))
        .toString()
      assert.equal(
        /Vela design foundation|Select sample|specimen\.html/.test(text),
        false,
        `No specimen code in ${file}`,
      )
    }
    const agents = resolve(resources, 'app.asar.unpacked/.vite/build/agents')
    assert.deepEqual((await readdir(agents)).sort(), [
      'NOTICE.txt',
      'claude-history.mjs',
      'runtime-control.mjs',
    ])
    const licenses = await readdir(resources)
    assert(
      licenses.includes('Barlow-LICENSE.txt') &&
        licenses.includes('Geist-LICENSE.txt') &&
        licenses.includes('JapaneseFonts-LICENSE.txt') &&
        licenses.includes('LICENSE.md'),
    )
    assert(
      (
        await readFile(resolve(resources, 'Barlow-LICENSE.txt'), 'utf8')
      ).includes('SIL OPEN FONT LICENSE'),
    )
    assert(
      (await readFile(resolve(resources, 'LICENSE.md'), 'utf8')).includes(
        'Apache License',
      ),
    )
    assert(
      (await stat(resolve(resources, 'docs/sdk.md'))).isFile(),
      'Packaged app ships Vela docs directory in Resources',
    )
    const desktopManifest = JSON.parse(
      await readFile(resolve(root, 'package.json'), 'utf8'),
    ) as { version: string }
    assert.notEqual(
      desktopManifest.version,
      '0.0.0',
      'Packaged desktop version must not be 0.0.0',
    )
    assert.equal(
      await app.evaluate(({ app }) => app.getVersion()),
      desktopManifest.version,
      'Packaged Electron app.getVersion() must match apps/desktop/package.json',
    )
    if (process.platform === 'darwin') {
      const plistText = await readFile(
        resolve(appRoot, 'Contents/Info.plist'),
        'utf8',
      )
      const plistString = (key: string): string | undefined => {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const match = new RegExp(
          `<key>${escaped}</key>\\s*<string>([^<]*)</string>`,
        ).exec(plistText)
        return match?.[1]
      }
      assert.equal(
        plistString('CFBundleShortVersionString'),
        desktopManifest.version,
        'Info.plist CFBundleShortVersionString must match desktop package version',
      )
      assert(
        plistString('NSHumanReadableCopyright')?.includes('glows777'),
        'Info.plist NSHumanReadableCopyright must include glows777',
      )
      const bundleIconFile = plistString('CFBundleIconFile')
      assert(
        typeof bundleIconFile === 'string' && bundleIconFile.length > 0,
        'Info.plist must define CFBundleIconFile',
      )
      const iconFileName = bundleIconFile.endsWith('.icns')
        ? bundleIconFile
        : `${bundleIconFile}.icns`
      const icnsStats = await stat(resolve(resources, iconFileName))
      assert(icnsStats.isFile() && icnsStats.size > 0, `${iconFileName} exists`)
      const [packagedIcns, sourceIcns] = await Promise.all([
        readFile(resolve(resources, iconFileName)),
        readFile(resolve(root, 'src/assets/icon.icns')),
      ])
      assert.equal(
        Buffer.compare(packagedIcns, sourceIcns),
        0,
        `${iconFileName} must match src/assets/icon.icns`,
      )
      const pngStats = await stat(resolve(resources, 'icon.png'))
      assert(
        pngStats.isFile() && pngStats.size > 0,
        'Resources/icon.png exists',
      )
    }
    const packagedRuntime = await connectRuntime({
      agentDir: data,
      autoStart: false,
    })
    try {
      const packagedSessions = await packagedRuntime.sessions.list()
      assert(packagedSessions.length > 0, 'Packaged daemon has active session')
      const inspected = await packagedRuntime.sessions.inspect(
        packagedSessions[0]!.id,
        { previewPrompt: true },
      )
      const packagedSystemPrompt = inspected.promptSnapshot?.systemPrompt ?? ''
      assert(
        packagedSystemPrompt.includes('<docs>') &&
          packagedSystemPrompt.includes(resolve(resources, 'docs')),
        `Packaged daemon system prompt must point <docs> at ${resolve(resources, 'docs')}`,
      )
      const currentSettings = JSON.parse(await readFile(settingsPath, 'utf8'))
      await Bun.write(
        settingsPath,
        JSON.stringify({
          ...currentSettings,
          environments: {
            verifyDocker: { image: 'alpine:3.20' },
          },
        }),
      )
      await packagedRuntime.reloadConfig()
      const dockerSession = await packagedRuntime.sessions.create({
        location: { environment: 'verifyDocker', cwd: '/workspace' },
      })
      try {
        await assert.rejects(
          () => packagedRuntime.sessions.inspect(dockerSession.id),
          new RegExp(
            `Docker at unix://${fakeDockerSocket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`,
          ),
          'Packaged daemon must resolve and read unpacked guest.cjs before invoking Docker runner',
        )
      } finally {
        await packagedRuntime.sessions.delete(dockerSession.id)
        await Bun.write(settingsPath, JSON.stringify(currentSettings))
        await packagedRuntime.reloadConfig()
      }
    } finally {
      await packagedRuntime.dispose()
    }
    checks.push(
      'Packaged app launches with scratch home/data/profile, isolated renderer, minimum window, system themes, bundled licenses, and no specimen.',
    )
  } finally {
    await closePackagedApp(app)
    await stopDaemon({ agentDir: data }).catch(() => {})
  }
}
async function groupDiscoveryJourney() {
  await verifyLarkDiscovery(
    scratch,
    launchDev,
    themes,
    sendIn,
    checks,
    journeyEnv,
  )
}
try {
  if (packagedOption >= 0) {
    const path = process.argv[packagedOption + 1]
    assert(path, 'Pass the packaged .app path')
    await packaged(resolve(root, '../..', path))
  } else if (
    process.env.VELA_DESKTOP_VERIFY_BRANCHING === '1' ||
    process.env.VELA_DESKTOP_VERIFY_MESSAGE_SEARCH === '1' ||
    process.env.VELA_DESKTOP_VERIFY_LARK_DISCOVERY === '1'
  ) {
    await groupDiscoveryJourney()
  } else {
    await development()
    // The development build exists by now, so the quit journey can launch it directly. The
    // failure modes above run a different window and their own checks.
    if (!badConfig && !staleModel && !brokenAuth)
      await runQuitJourney({ root, evidence, checks })
  }
  assert.deepEqual(errors, [], 'No renderer console, page, or resource errors')
  assert.deepEqual(teardownIssues, [], 'Desktop teardown failed')
  await Bun.write(
    resolve(evidence, 'result.json'),
    JSON.stringify(
      {
        passed: true,
        checks,
        errors,
        teardownIssues,
        home,
        data,
        profile,
      },
      null,
      2,
    ),
  )
  console.log(checks.join('\n'))
  if (!evidence.startsWith(`${process.env.VELA_TEST_ROOT}/`))
    console.log(`Evidence: ${evidence}`)
} catch (error) {
  const forgeLog = await readFile(resolve(evidence, 'forge.log'), 'utf8').catch(
    () => '',
  )
  if (forgeLog.trim()) console.error(`--- forge.log ---\n${forgeLog.trim()}`)
  // The renderer problems collected by watch() are what a timeout usually hides
  if (errors.length)
    console.error(`--- renderer errors ---\n${errors.join('\n')}`)
  await Bun.write(
    resolve(evidence, 'result.json'),
    JSON.stringify(
      { passed: false, checks, errors, teardownIssues, failure: String(error) },
      null,
      2,
    ),
  )
  throw error
} finally {
  // Leave failed stops and their identities intact for the supervisor's
  // handshake and leak report, including launches that never opened a page.
  const records = new Bun.Glob('**/daemon.{owner,pid,lock}').scanSync({
    cwd: scratch,
    dot: true,
  })
  if (records.next().done) await rm(scratch, { recursive: true })
}
