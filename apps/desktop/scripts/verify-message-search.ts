import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connectRuntime, stopDaemon } from '@glows777/vela'
import type { Page } from 'playwright'

export async function verifyMessageSearchJourney(
  scratch: string,
  launch: (
    env: Record<string, string>,
  ) => Promise<{ page: Page; close(): Promise<void> }>,
) {
  const dir = await mkdtemp(join(scratch, 'message-search-'))
  const agentDir = join(dir, 'owner'),
    transport = join(dir, 'transport')
  const workspace = join(dir, 'Search workspace'),
    larkChatId = 'oc_search'
  const preferences = join(dir, 'preferences.json')
  await Promise.all([mkdir(agentDir), mkdir(transport), mkdir(workspace)])
  await Promise.all([
    writeFile(
      join(agentDir, 'config.json'),
      JSON.stringify({ lark: { chats: [larkChatId] } }),
    ),
    writeFile(
      join(transport, 'seed.json'),
      JSON.stringify({ chats: { [larkChatId]: { name: 'Search group' } } }),
    ),
    writeFile(preferences, JSON.stringify({ pinnedWorkspaces: [workspace] })),
    writeFile(
      join(dir, 'scenario.json'),
      JSON.stringify({ responses: [{ text: 'Reopened intentionally.' }] }),
    ),
  ])
  const app = await launch({
    VELA_DIR: agentDir,
    VELA_MODEL: 'faux:' + join(dir, 'scenario.json'),
    VELA_DESKTOP_PREFERENCES_PATH: preferences,
    VELA_DESKTOP_LARK: 'fake',
    VELA_DESKTOP_LARK_DIR: transport,
    LARK_APP_ID: 'cli_search_fixture',
    LARK_APP_SECRET: 'fixture-only',
  })
  let rt: Awaited<ReturnType<typeof connectRuntime>> | undefined
  try {
    const { page } = app
    await page.goto(new URL('index.html', page.url()).href)
    await page.setViewportSize({ width: 1200, height: 800 })
    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: 'Search group Lark' }).waitFor()
    rt = await connectRuntime({ agentDir, autoStart: false })
    await sidebar.getByRole('button', { name: 'New project' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Folder path').fill(workspace)
    await dialog.getByLabel('Name').fill('Search project')
    await dialog.getByRole('button', { name: 'Create project' }).click()
    await dialog.waitFor({ state: 'hidden' })
    const project = (await rt.projects.list()).find(
      (p) => p.name === 'Search project',
    )
    assert(project)
    return await verifyMessageSearch(
      page,
      rt,
      agentDir,
      project.id,
      workspace,
      larkChatId,
    )
  } finally {
    await rt?.dispose()
    await app.close()
    await stopDaemon({ agentDir }).catch(() => {})
  }
}

/** Seed only persisted rows. Every search and selection below goes through real Electron IPC. */
async function verifyMessageSearch(
  page: Page,
  rt: Awaited<ReturnType<typeof connectRuntime>>,
  agentDir: string,
  projectId: string,
  workspace: string,
  larkChatId: string,
) {
  const root = (await rt.bindings.list({ channel: 'lark' })).find(
    (b) => b.externalId === larkChatId && !b.threadId,
  )
  assert(root?.projectId, 'The Lark fixture needs an enabled root binding')
  const db = new DatabaseSync(join(agentDir, 'vela.db'))
  const cases = [
    {
      id: 'search-active',
      name: 'Search active thread',
      projectId,
      location: null,
    },
    {
      id: 'search-project',
      name: 'Search project thread',
      projectId,
      location: null,
    },
    {
      id: 'search-pinned',
      name: 'Search standalone thread',
      projectId: null,
      location: JSON.stringify({ environment: 'local', cwd: workspace }),
    },
    {
      id: 'search-lark',
      name: 'Search Lark topic',
      projectId: root.projectId,
      location: null,
    },
  ]
  const needle = 'archival nebula'
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    const session = db.prepare(
      "INSERT INTO sessions(id,project_id,name,archived,location_json,created_at,updated_at) VALUES(?,?,?,?,?,'before','before')",
    )
    const row = db.prepare(
      "INSERT INTO vela_messages(session_id,id,parent_id,seq,kind,role,content_json,created_at) VALUES(?,?,?,?,'message','user',?,?)",
    )
    for (const item of cases) {
      session.run(
        item.id,
        item.projectId,
        item.name,
        item.id === 'search-active' ? 0 : 1,
        item.location,
      )
      for (let seq = 1; seq <= 140; seq++) {
        const content =
          seq === 20 ? `${needle} in ${item.name}` : `History row ${seq}`
        row.run(
          item.id,
          `row-${seq}`,
          seq === 1 ? null : `row-${seq - 1}`,
          seq,
          JSON.stringify({ role: 'user', content }),
          new Date(1_700_000_000_000 + seq * 1000).toISOString(),
        )
      }
      db.prepare(
        "UPDATE sessions SET leaf_message_id='row-140' WHERE id=?",
      ).run(item.id)
    }
    session.run(
      'search-hidden',
      null,
      'Unpinned session',
      1,
      JSON.stringify({
        environment: 'local',
        cwd: join(workspace, 'unpinned'),
      }),
    )
    for (let seq = 1; seq <= 35; seq++)
      row.run(
        'search-hidden',
        `hidden-${seq}`,
        seq > 1 ? `hidden-${seq - 1}` : null,
        seq,
        JSON.stringify({ role: 'user', content: needle }),
        '2099-01-01',
      )
    db.prepare(
      "UPDATE sessions SET leaf_message_id='hidden-35' WHERE id='search-hidden'",
    ).run()
    db.prepare(
      "INSERT INTO channel_bindings(id,channel,external_id,thread_id,kind,project_id,session_id,created_at,updated_at) VALUES('search-binding','lark',?,'search-topic','group',?,'search-lark','before','before')",
    ).run(larkChatId, root.projectId)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  const shortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'
  const dialog = page.getByRole('dialog', { name: 'Command palette' })
  const group = dialog.locator('section[aria-label="Messages"]')
  const open = async () => {
    await page.keyboard.press(shortcut)
    const input = dialog.getByRole('combobox')
    await input.waitFor()
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLInputElement>(
          '[role="dialog"] [role="combobox"]',
        )?.value === '',
    )
    await input.fill(needle)
    await group
      .getByRole('option', { name: /Search standalone thread/ })
      .waitFor()
  }
  const hit = (name: string) =>
    group.getByRole('option').filter({ hasText: name })
  async function verifyOpened(id: string, archived = true, highlight = true) {
    const row = page.locator(
      `main[aria-label="Session history"] [data-message-id="row-20"]${highlight ? '[data-highlighted="true"]' : ''}`,
    )
    await row.waitFor()
    assert(
      await row.evaluate((el) => {
        const box = el.getBoundingClientRect()
        const view = el.closest('section')!.getBoundingClientRect()
        return box.top >= view.top && box.bottom <= view.bottom
      }),
      'The older matching row must be in the transcript viewport',
    )
    await page
      .getByText('Resolved · Read only', { exact: true })
      .waitFor({ state: archived ? 'visible' : 'hidden' })
    assert.equal((await rt.sessions.get(id))?.archived, archived)
  }
  await open()
  assert.equal(await group.getByRole('option').count(), 4)
  assert.equal(await hit('Unpinned session').count(), 0)
  await dialog.getByText('Current project', { exact: true }).click()
  await hit('Search standalone thread').waitFor({ state: 'detached' })
  await hit('Search project thread').waitFor()
  assert.equal(await group.getByRole('option').count(), 2)
  await hit('Search active thread').click()
  await verifyOpened('search-active', false)
  // Search uses a bounded window with its own anchor. A live branch update for
  // this session must leave the selected message in that window.
  await rt.sessions.setLabel('search-active', 'row-20', 'search anchor')
  await page.evaluate(async () => {
    const info = await window.vela.branchInfo('search-active')
    if (
      !info.entries.some(
        (row) => row.id === 'row-20' && row.label === 'search anchor',
      )
    )
      throw Error('Missing branch update')
  })
  await verifyOpened('search-active', false, false)
  await open()
  await hit('Search project thread').click()
  await verifyOpened('search-project')
  if (process.env.VELA_DESKTOP_EVIDENCE)
    await page.screenshot({
      path: join(process.env.VELA_DESKTOP_EVIDENCE, 'u1b-archived-hit.png'),
    })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await verifyOpened('search-project', true, false)
  for (const item of cases.slice(2)) {
    await open()
    await hit(item.name).click()
    await verifyOpened(item.id)
    assert.equal(
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: item.name, exact: true })
        .count(),
      0,
    )
  }
  await open()
  await hit('Search project thread').click()
  await verifyOpened('search-project')
  const composer = page.getByRole('textbox', {
    name: 'Send a message to reopen this session',
  })
  await composer.fill('Continue this project conversation')
  await composer.press('Enter')
  try {
    await page
      .getByText('Reopened intentionally.', { exact: true })
      .last()
      .waitFor({ timeout: 15000 })
  } catch (cause) {
    const record = await rt.sessions.get('search-project')
    const transcript = await rt.sessions.messages({
      sessionId: 'search-project',
      recent: true,
      limit: 3,
    })
    throw Error(
      `Explicit send: archived=${record?.archived}, state=${record?.state}, latest=${JSON.stringify(transcript.messages.map((m) => m.text))}, view=${(await page.locator('main').allInnerTexts()).join(' ').slice(-1200)}`,
      { cause },
    )
  }
  assert.equal((await rt.sessions.get('search-project'))?.archived, false)
  return 'U1-B Electron passed: keyboard search, All/Current project, hidden sessions filtered before limiting, older visible highlight, read-only project, standalone and Lark sessions, persisted archive on reload and explicit project send.'
}
