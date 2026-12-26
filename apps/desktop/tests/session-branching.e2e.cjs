// 在 pnpm build 后运行。Playwright 为外部测试工具，不增加应用依赖。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const { _electron: electron } = require('playwright')
const { fixture } = require('./session-branching.fixture.cjs')

test('Electron 会话分叉', { timeout: 100_000 }, async (t) => {
  const ui = await openDesktop(t)
  await checkScope(t, ui)
  await checkHistory(t, ui)
  await checkStream(t, ui)
  await checkNavigation(t, ui)
  await checkClearContext(t, ui)
  await checkPersistence(t, ui)
})

async function checkClearContext(t, ui) {
  const { chat, prepare, read } = ui
  await t.test('清空分支与来源相互隔离，且清空后不能撤销回滚复活历史', async () => {
    const sourceBefore = read('design')
    const createBranch = async () => {
      const prepared = await prepare('design')
      assert(prepared.ok)
      const result = await chat('forkSession', prepared.request)
      assert(result.ok)
      return result.sessionId
    }

    const clearedBranch = await createBranch()
    assert(await chat('clearContext', clearedBranch, null))
    assert.deepEqual(read('design'), sourceBefore)
    assert.equal(read(clearedBranch).branchParentId, 'design')
    assert.deepEqual(read(clearedBranch).messages, [])

    const undoBranch = await createBranch()
    const rewound = await chat('rewindApply', { sessionId: undoBranch, turn: 1, mode: 'conversation' })
    assert(rewound.ok)
    assert(await chat('clearContext', undoBranch, null))
    assert.deepEqual(read(undoBranch).messages, [])
    assert.deepEqual(await chat('rewindUndo', undoBranch), { ok: false, error: 'no-undo' })
    assert.deepEqual(read('design'), sourceBefore)

    const survivingBranch = await createBranch()
    const branchBeforeClear = read(survivingBranch)
    assert(await chat('clearContext', 'design', null))
    assert.deepEqual(read(survivingBranch), branchBeforeClear)
    assert.deepEqual(read('design').messages, [])
  })
}

async function openDesktop(t) {
  const env = await fixture(process.env.DEVA_TEST_EXE)
  const errors = []
  let app, page
  async function launch() {
    app = await electron.launch(env.options)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    page.setDefaultTimeout(6500)
    await page.locator('.cf-thread.is-active').waitFor()
  }
  async function shutdown() {
    if (app) {
      await app.evaluate(({ app }) => { setTimeout(() => app.exit(0), 50) }).catch(() => {})
      await app.close().catch(() => {})
    }
  }
  t.after(async () => {
    try {
      await shutdown()
    } finally {
      env.close()
    }
  })
  await launch()
  const menu = name => page.getByRole('menuitem', { name, exact: true })
  const row = name => page.locator('.cf-thread').getByText(name, { exact: true })
  const text = value => page.getByText(value, { exact: true }).first()
  const turn = n => page.locator('.cf-msg.is-user[data-turn="' + n + '"]')
  const parent = () => page.locator('.cf-branches__parent')
  const children = () => page.getByTitle('查看子分支')
  const right = locator => locator.click({ button: 'right' })
  const chat = (name, ...args) => page.evaluate(([name, ...args]) => window.deva.chat[name](...args), [name, ...args])
  const prepare = (sourceSessionId, targetTurnIndex) => chat('prepareFork', { sourceSessionId, targetTurnIndex })
  const file = id => join(env.chats, id + '.json')
  const read = id => JSON.parse(fs.readFileSync(file(id), 'utf8'))
  const send = async (message) => {
    const editor = page.locator('.cf-composer [contenteditable=true]').first()
    await editor.click()
    await page.keyboard.insertText(message)
    await editor.press('Enter')
  }
  const capture = async (name) => {
    if (!process.env.DEVA_SCREENSHOTS) return
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.animationName === 'cf-addmenu-pop')
      .map(a => a.finished.catch(() => {}))))
    await page.screenshot({ path: join(process.env.DEVA_SCREENSHOTS, name + '.png'), scale: 'css' })
  }
  return {
    env, errors, get page() { return page }, launch, shutdown, menu, row, text, turn,
    parent, children, right, chat, prepare, read, send, capture
  }
}

async function checkScope(t, ui) {
  const { page, prepare, right, row, menu } = ui
  await t.test('禁用空对话、成员、归档、任务专属和损坏的历史', async () => {
    for (const id of ['child', 'old', 'task-demo', 'damaged', 'empty'])
      assert.equal((await prepare(id)).ok, false)
    await right(row('空白对话'))
    await menu('暂无完整轮次').waitFor()
    assert(await menu('暂无完整轮次').isDisabled())
    await page.keyboard.press('Escape')
    await right(row('定时任务'))
    await menu('新建对话').waitFor()
    assert.equal(await menu('分叉对话').count(), 0)
    await page.keyboard.press('Escape')
  })
}

async function checkHistory(t, ui) {
  const { page, read, right, turn, menu, capture, parent, text } = ui
  await t.test('从中间轮分叉，提示共享目录，原始记录保持不变', async () => {
    const original = read('design')
    await right(turn(1))
    await menu('从这里分叉').waitFor()
    await menu('回到此处').waitFor()
    await menu('删除对话').waitFor()
    await capture('01-history')
    await menu('从这里分叉').click()
    await page.getByText(/共用工作目录/).first().waitFor()
    await page.getByRole('button', { name: '创建分支', exact: true }).click()
    await parent().waitFor()
    assert.deepEqual(read('design'), original)
    assert.equal(await turn(2).count(), 0)
    await text('方案甲可以按里程碑分期交付。').waitFor()
    await parent().click()
    await turn(2).waitFor()
  })
}

async function checkStream(t, ui) {
  const { page, send, text, right, turn, menu, row, prepare, capture, parent, env, chat, read } = ui
  await t.test('来源持续生成时可独立续聊，来源随后正常收尾', async () => {
    await send('等待测试，请继续生成')
    await text('这一轮尚未生成完毕').waitFor()
    await right(turn(3))
    await menu('从这里分叉').waitFor()
    assert.equal((await prepare('design', 3)).reason, 'unfinished')
    assert(await menu('从这里分叉').isDisabled())
    await page.keyboard.press('Escape')
    await right(row('设计方案'))
    await menu('分叉至上一完整轮').waitFor()
    await capture('02-running')
    await menu('分叉至上一完整轮').click()
    await parent().waitFor()
    await turn(2).waitFor()
    assert.equal(await turn(3).count(), 0)
    await send('分支独立继续')
    await text('回复完毕').waitFor()
    const input = JSON.stringify(env.requests.at(-1))
    assert.match(input, /分支独立继续/)
    assert.match(input, /方案乙适合一次性交付/)
    assert.match(input, /我们来比较两种设计方案/)
    assert.doesNotMatch(input, /等待测试|尚未生成完毕/)
    assert((await chat('attachSession', 'design')).turnId)
    await parent().click()
    env.finish()
    await text('这一轮尚未生成完毕回复完毕').waitFor()
    assert.doesNotMatch(JSON.stringify(read('design').messages), /分支独立继续/)
  })

  await t.test('菜单打开后原会话完成，分叉仍停在原目标', async () => {
    await send('等待测试，保持分叉目标')
    await text('这一轮尚未生成完毕').waitFor()
    await right(row('设计方案'))
    await menu('分叉至上一完整轮').waitFor()
    env.finish()
    await page.getByText('这一轮尚未生成完毕回复完毕', { exact: true }).nth(1).waitFor()
    await menu('分叉至上一完整轮').click()
    await parent().waitFor()
    await turn(3).waitFor()
    assert.equal(await turn(4).count(), 0)
  })
}

async function checkNavigation(t, ui) {
  const { right, menu, text, parent, children, turn, capture, shutdown, launch, row, send, chat, env } = ui
  await t.test('整段分叉、多级导航、同名分支与重启恢复', async () => {
    await right(ui.page.locator('.cf-thread.is-active .cf-thread__title'))
    await menu('分叉对话').click()
    await text('设计方案（分支）（分支）').waitFor()
    await parent().click()
    await children().waitFor()
    await parent().click()
    await turn(4).waitFor()
    await children().click()
    await menu('#1 · 设计方案（分支）').waitFor()
    assert.equal(await ui.page.getByRole('menuitem').count(), 3)
    await capture('03-navigation')
    await menu('#1 · 设计方案（分支）').click()
    await parent().waitFor()
    assert.equal(await turn(2).count(), 0)
    await shutdown()
    await launch()
    await row('设计方案').click()
    await children().click()
    await menu('#2 · 设计方案（分支）').click()
    await text('分支独立继续').waitFor()
    await row('来源已移除').click()
    await ui.page.locator('.cf-thread.is-active').filter({ hasText: '来源已移除' }).waitFor()
    assert.equal(await parent().count(), 0)
  })

  await t.test('来源生成时直接从之前的助手回复分叉', async () => {
    await row('设计方案').click()
    await send('等待测试，按轮分叉')
    await text('这一轮尚未生成完毕').waitFor()
    await right(text('可以先确定目标，再比较成本和工期。'))
    await menu('从这里分叉').click()
    await parent().waitFor()
    await turn(0).waitFor()
    assert.equal(await turn(1).count(), 0)
    assert((await chat('attachSession', 'design')).turnId)
    env.finish()
    await parent().click()
    await ui.page.getByText('这一轮尚未生成完毕回复完毕', { exact: true }).nth(2).waitFor()
  })
}

async function checkPersistence(t, ui) {
  const { page, chat, prepare, read, env, errors } = ui
  await t.test('缺失长结果时不创建残缺分支', async () => {
    const count = (await chat('listSessions', null)).length
    const prepared = await prepare('missing-result')
    assert(prepared.ok)
    assert.equal((await chat('forkSession', prepared.request)).reason, 'save-failed')
    assert.equal((await chat('listSessions', null)).length, count)
  })

  await t.test('压缩前缀、媒体、长工具结果、提案只读和过期定位', async () => {
    const prepared = await prepare('complex', 0)
    assert(prepared.ok)
    const stale = { ...prepared.request, targetAnchor: 'changed' }
    assert.equal((await chat('forkSession', stale)).reason, 'changed')
    const branch = await chat('forkSession', prepared.request)
    assert(branch.ok)
    const data = read(branch.sessionId)
    assert.equal(data.messages.length, 4)
    assert.equal(data.branchParentId, 'complex')
    assert.match(data.messages[0].content[0].blob, /^[0-9a-f]{64}$/)
    const dir = join(env.home, 'data', 'tool-results', branch.sessionId)
    assert.deepEqual(fs.readdirSync(dir), ['kept.txt'])
    assert.equal(data.messages[2].content[0].content, join(dir, 'kept.txt'))
    assert.equal(fs.readFileSync(join(dir, 'kept.txt'), 'utf8'), 'Retained output')
    const display = await chat('loadSession', branch.sessionId, null)
    assert.match(JSON.stringify(display), /只读/)
    assert.doesNotMatch(JSON.stringify(display), /"pending"|第二轮/)
    assert.equal((await chat('resolveAutotask', branch.sessionId, 'create_task', 'dismiss')).ok, false)
    const all = await chat('forkSession', (await prepare('complex')).request)
    assert.notEqual(read(all.sessionId).compacted.file, read('complex').compacted.file)
    assert.equal((await chat('loadSession', all.sessionId, null)).filter(m => m.role === 'user').length, 2)
  })

  await t.test('分支的只读提案标记随会话回滚和撤销同步', async () => {
    const source = read('cards')
    const prepared = await prepare('cards')
    assert(prepared.ok)
    const branch = await chat('forkSession', prepared.request)
    assert(branch.ok)
    const sessionId = branch.sessionId
    assert.deepEqual(read(sessionId).forkedCards, ['A', 'B'])
    for (const turn of [1, 0]) {
      const rolled = await chat('rewindApply', { sessionId, turn, mode: 'conversation' })
      assert(rolled.ok)
      assert.deepEqual(read(sessionId).forkedCards ?? [], turn ? ['A'] : [])
      const undone = await chat('rewindUndo', sessionId)
      assert(undone.ok)
      assert.deepEqual(read(sessionId).forkedCards, ['A', 'B'])
      assert.doesNotMatch(JSON.stringify(undone.messages), /"pending"/)
    }
    assert.deepEqual(read('cards'), source)
  })

  await t.test('索引写入受阻，列表和来源不变', async () => {
    const count = (await chat('listSessions', null)).length
    const before = read('cards')
    const beforeIndex = read('_index')
    fs.mkdirSync(join(env.chats, '_index.json.tmp'))
    const target = await prepare('cards')
    const failed = await chat('forkSession', target.request)
    assert.equal(failed.reason, 'save-failed')
    assert.equal((await chat('listSessions', null)).length, count)
    assert.deepEqual(read('cards'), before)
    assert.deepEqual(read('_index'), beforeIndex)
    assert.deepEqual(errors, [])
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  })
}
