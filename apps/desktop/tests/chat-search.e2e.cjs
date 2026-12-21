const assert = require('node:assert/strict')
const { test } = require('node:test')
const { _electron: electron } = require('playwright-core')
const { fixture } = require('./chat-search.fixture.cjs')

test('Electron 历史搜索支持全局、当前会话、插话、归档与压缩历史', { timeout: 120_000 }, async (t) => {
  const env = await fixture()
  let app
  t.after(async () => {
    if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
    if (app) await app.close().catch(() => {})
    env.close()
  })
  app = await electron.launch(env.options)
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.setDefaultTimeout(12_000)
  await page.locator('.cf-thread.is-active').waitFor()
  const screenshot = async (file) => {
    const dir = process.env.DEVA_SCREENSHOTS
    if (!dir) return
    require('node:fs').mkdirSync(dir, { recursive: true })
    await page.screenshot({ path: require('node:path').join(dir, file + '.png') })
  }

  const open = async () => {
    await page.evaluate(() => {
      const active = document.activeElement
      if (active instanceof HTMLElement) active.blur()
    })
    await page.keyboard.press('Control+k')
    await page.getByRole('dialog', { name: '搜索历史消息' }).waitFor()
    return page.getByRole('textbox', { name: '搜索消息正文、代码或路径…' })
  }
  const query = async (value) => {
    const input = await open()
    await input.fill(value)
    await page.waitForFunction(() => !document.querySelector('.cf-history-search__spinner'))
    await page.locator('.cf-history-search__hit').first().waitFor()
    return input
  }

  await t.test('全局搜索命中长历史并只跳转目标轮', async () => {
    const editor = page.locator('.cf-composer [contenteditable=true]').first()
    await editor.click()
    await page.keyboard.insertText('搜索不应覆盖输入草稿')
    await page.keyboard.press('Control+k')
    const input = page.getByRole('dialog', { name: '搜索历史消息' }).getByRole('textbox')
    await input.fill('远古定位词')
    await page.locator('.cf-history-search__hit').first().waitFor()
    assert.equal(await page.locator('.cf-history-search__hit').count(), 1)
    await page.locator('.cf-history-search__hit').first().click()
    const hit = page.locator('.cf-msg.is-search-hit[data-turn="2"]')
    await hit.waitFor()
    assert.match(await hit.innerText(), /远古定位词/)
    assert.match(await editor.innerText(), /搜索不应覆盖输入草稿/)
    assert.ok(await page.locator('.cf-msg').count() < 100)
    await page.waitForFunction(() => CSS.highlights.has('deva-history'))
    await screenshot('search-jump')
    await hit.waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => CSS.highlights.has('deva-history')), false)
  })

  await t.test('当前会话搜索命中可见最终回复', async () => {
    await page.keyboard.press('Control+f')
    const dialog = page.getByRole('dialog', { name: '搜索历史消息' })
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('tab', { name: '当前对话' }).getAttribute('aria-selected'), 'true')
    const input = dialog.getByRole('textbox')
    await input.fill('普通回复')
    await input.press('Enter')
    await page.locator('.cf-msg.is-search-hit[data-turn="0"]').waitFor()
    await input.press('Shift+Enter')
    await page.locator('.cf-msg.is-search-hit[data-turn="999"]').waitFor()
    await screenshot('search-current')
    await input.fill('远古定位词')
    await dialog.locator('.cf-history-search__hit').first().waitFor()
    await dialog.locator('.cf-history-search__hit').first().click()
    await page.locator('.cf-msg.is-search-hit[data-turn="2"]').waitFor()
  })

  await t.test('中文单字需回车、清空会取消搜索，快速改词只显示最后一次命中', async () => {
    const input = await open()
    await input.dispatchEvent('compositionstart')
    await input.fill('普通回复')
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    assert.equal(await page.locator('.cf-history-search__spinner').count(), 0)
    await input.dispatchEvent('compositionend')
    await input.fill('轮')
    await page.getByText('短词请按 Enter 开始搜索').waitFor()
    assert.equal(await page.locator('.cf-history-search__hit').count(), 0)
    await input.press('Enter')
    await page.locator('.cf-history-search__load').waitFor()
    await input.fill('')
    await page.getByText('输入关键词，查找对话标题或消息正文').waitFor()
    await input.fill('普通回复')
    await input.fill('远古定位词')
    await page.locator('.cf-history-search__hit mark', { hasText: '远古定位词' }).waitFor()
    assert.equal(await page.locator('.cf-history-search__hit').count(), 1)
    await page.keyboard.press('Escape')
  })

  await t.test('翻页后重开保留关键词和位置，回车跳到键盘选中的命中', async () => {
    const input = await query('普通回复')
    await page.locator('.cf-history-search__load').click()
    await page.getByText('240 条匹配').first().waitFor()
    await input.press('ArrowDown')
    await input.press('ArrowDown')
    const body = page.locator('.cf-history-search__body')
    await page.locator('.cf-history-search__hit').nth(239).waitFor({ state: 'attached' })
    await body.evaluate((node) => { node.scrollTop = 860 })
    await body.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.ok(await body.evaluate((node) => node.scrollTop >= 800))
    await input.press('Enter')
    await page.locator('.cf-msg.is-search-hit[data-turn="998"]').waitFor()
    const reopened = await open()
    assert.equal(await reopened.inputValue(), '普通回复')
    await page.getByText('240 条匹配').first().waitFor()
    await page.waitForFunction(() => document.querySelector('.cf-history-search__body').scrollTop >= 800)
    await page.keyboard.press('Escape')
  })

  await t.test('侧栏角色与文件夹筛选继承并可逐项清除', async () => {
    await page.keyboard.press('Escape')
    await page.locator('.cf-search__filter').click()
    await page.getByRole('menuitemcheckbox', { name: /Analyst/ }).click()
    const folderItem = page.locator('.cf-filter__opt[title]').filter({ hasText: 'work' })
    await folderItem.click()
    await page.locator('.cf-search__filter').click()
    await page.locator('.cf-search__input').fill('filter-needle')
    await page.locator('.cf-search__messages').click()
    const dialog = page.getByRole('dialog', { name: '搜索历史消息' })
    assert.equal(await dialog.locator('.cf-history-search__filterchip').count(), 2)
    assert.equal(await dialog.getByRole('textbox').inputValue(), 'filter-needle')
    await dialog.locator('.cf-history-search__hit').first().waitFor()
    assert.equal(await dialog.locator('.cf-history-search__hit').count(), 1)
    assert.match(await dialog.locator('.cf-history-search__grouphead').innerText(), /角色与文件夹匹配/)
    await screenshot('search-filter')
    await dialog.getByRole('button', { name: '移除筛选：Analyst' }).click()
    assert.equal(await dialog.locator('.cf-history-search__filterchip').count(), 1)
    await dialog.getByRole('button', { name: '移除筛选：work' }).click()
    await page.waitForFunction(() => document.querySelectorAll('.cf-history-search__hit').length === 2)
    assert.equal(await dialog.locator('.cf-history-search__filterchip').count(), 0)
  })

  await t.test('插话可搜索，工具参数、思考和原始结果不暴露', async () => {
    await page.keyboard.press('Escape')
    const hiddenInput = await open()
    await hiddenInput.fill('process-secret')
    await page.getByText('未找到历史消息').waitFor()
    assert.equal(await page.locator('.cf-history-search__hit').count(), 0)
    assert.doesNotMatch(await page.locator('.cf-history-search__body').innerText(), /process-secret|input-secret|result-secret/)
    await page.keyboard.press('Escape')
    await query('insert-keyword')
    const hits = page.locator('.cf-history-search__hit')
    assert.equal(await hits.count(), 1)
    assert.match(await hits.first().innerText(), /中途插话可查/)
    await hits.first().click()
    await page.locator('.cf-msg.is-search-hit[data-turn="4"]').waitFor()
    await page.locator('.cf-msg.is-search-hit .tl__insert').waitFor()
  })

  await t.test('压缩前原话可搜并按原始轮次定位', async () => {
    await page.keyboard.press('Escape')
    await query('compact-needle')
    await page.locator('.cf-history-search__hit').first().click()
    await page.locator('.cf-msg.is-search-hit[data-turn="0"]').waitFor()
  })

  await t.test('重新进入已有活动态的长对话时仍能跳到早期消息', async () => {
    await query('远古定位词')
    await page.locator('.cf-history-search__hit').first().click()
    await page.locator('.cf-msg.is-search-hit[data-turn="2"]').waitFor()
    await page.waitForFunction(() => {
      const row = document.querySelector('.cf-msg.is-search-hit').getBoundingClientRect()
      const pane = document.querySelector('.cf-msgs').getBoundingClientRect()
      return row.top >= pane.top && row.bottom <= pane.bottom
    })
  })

  await t.test('历史改写后不跳到同轮附近的另一条消息', async () => {
    await page.keyboard.press('Escape')
    await query('stale-needle')
    const fs = require('node:fs')
    const path = require('node:path')
    fs.writeFileSync(path.join(env.chats, 'stale.json'), JSON.stringify({
      id: 'stale', title: '历史已改写', createdAt: Date.now(), updatedAt: Date.now(),
      model: 'fixture:chat', effort: 'default',
      messages: [
        { role: 'user', content: '替换后的问题' },
        { role: 'assistant', content: '这里没有旧关键词' }
      ]
    }))
    await page.locator('.cf-history-search__hit').first().click()
    await page.getByText('这条历史已变化或无法唯一定位，请重新搜索').waitFor()
    assert.equal(await page.locator('.cf-msg.is-search-hit').count(), 0)
  })

  await t.test('归档默认排除，勾选后可搜索且保持归档', async () => {
    await page.keyboard.press('Escape')
    const input = await open()
    await input.fill('隐词mark')
    await page.getByText('未找到历史消息').waitFor()
    assert.equal(await page.locator('.cf-history-search__hit').count(), 0)
    await page.getByRole('checkbox', { name: '包含归档' }).check()
    await page.locator('.cf-history-search__hit').first().waitFor()
    assert.match(await page.locator('.cf-history-search__grouphead').innerText(), /已归档/)
    await page.locator('.cf-history-search__hit').first().click()
    await page.locator('.cf-msg.is-user.is-search-hit').waitFor()
    const fs = require('node:fs')
    const storedArchive = JSON.parse(fs.readFileSync(require('node:path').join(env.chats, 'archive.json'), 'utf8'))
    assert.equal(storedArchive.archived, true)
  })

  assert.deepEqual(errors, [])
  assert.equal(env.requests.length, 0)
})
