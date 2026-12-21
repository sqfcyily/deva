import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { createServer } from 'vite'

const root = resolve(import.meta.dirname, '..')
const vite = await createServer({
  root, configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true }
})
after(() => vite.close())

const shared = await vite.ssrLoadModule('/src/shared/chat-search.ts')
const reader = await vite.ssrLoadModule('/src/main/services/chat-search-reader.ts')
const display = await vite.ssrLoadModule('/src/renderer/src/redesign/history-search-display.ts')
const scratch = mkdtempSync(join(tmpdir(), 'deva-history-search-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

test('按字面搜索特殊字符、忽略英文大小写并保留 Unicode 下标', () => {
  const pattern = shared.searchPattern('A+B')
  assert.ok(pattern)
  const session = { id: 's', title: '标题', updatedAt: 0 }
  const item = { role: 'assistant', turn: 0, block: 0, prompt: '问题', text: 'xx a+b 和 中文隐词' }
  const hits = [...shared.matchesOf(session, item, pattern, true)]
  assert.equal(hits.length, 1)
  assert.equal(hits[0].offset, 3)
  assert.equal(hits[0].snippet.slice(hits[0].matchStart, hits[0].matchStart + 3), 'a+b')

  const chinese = [...shared.matchesOf(session, item, shared.searchPattern('隐词'), true)]
  assert.equal(chinese[0].offset, 11)
  assert.equal(shared.searchPattern('   '), null)
})

test('压缩 JSONL 只读准确前缀，插话可搜而工具输出与过程文字不可搜', () => {
  const dir = join(scratch, 'compact')
  mkdirSync(dir)
  const past = [
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', content: [
      { type: 'text', text: '隐藏过程needle' },
      { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'needle-secret' } }
    ] },
    { role: 'user', content: [
      { type: 'tool_result', toolUseId: 'tool-1', content: 'needle-raw-output' },
      { type: 'text', text: '⟦deva:insert⟧说明\n插话needle' }
    ] },
    { role: 'assistant', content: '最终needle回复' }
  ]
  const compactFile = 's.compacted-fixture.jsonl'
  writeFileSync(join(dir, compactFile), past.concat([{ role: 'assistant', content: '追加但未提交needle' }]).map(JSON.stringify).join('\n'))
  const current = [{ role: 'user', content: '⟦deva:compaction⟧\n摘要 needle' }, { role: 'user', content: '第二轮' }]
  writeFileSync(join(dir, 's.json'), JSON.stringify({
    id: 's', title: '归档搜索', updatedAt: 10, archived: true,
    compacted: { count: past.length, file: compactFile }, messages: current
  }))

  const before = readFileSync(join(dir, compactFile), 'utf8')
  const { messages } = reader.readHistory(dir, 's', true)
  const texts = reader.historyTexts(messages)
  const needle = texts.filter((item) => item.text.toLowerCase().includes('needle'))
  assert.deepEqual(needle.map((item) => [item.role, item.text]), [
    ['insert', '插话needle'],
    ['assistant', '最终needle回复']
  ])
  assert.equal(needle[0].turn, 0)
  assert.equal(needle[1].turn, 0)
  assert.equal(texts.some((item) => item.text.includes('摘要')), false)
  assert.equal(readFileSync(join(dir, compactFile), 'utf8'), before)
})

test('普通对话筛选不返回归档、成员、任务会话或筛选白名单外的记录', () => {
  const dir = join(scratch, 'filters')
  mkdirSync(dir)
  const sessions = [
    { id: 'normal' }, { id: 'archived', archived: true }, { id: 'unlisted' },
    { id: 'member', parentId: 'normal' }, { id: 'task-demo' }
  ]
  for (const session of sessions)
    writeFileSync(join(dir, session.id + '.json'), JSON.stringify({ ...session, title: '测试', messages: [] }))
  const sessionIds = ['normal', 'archived', 'member', 'task-demo']
  const find = (includeArchived) => [
    ...reader.searchBatches({ dir, requestId: 'r', query: '测试', sessionIds, includeArchived })
  ].flatMap((batch) => batch.hits.map((hit) => hit.sessionId))
  assert.deepEqual(find(false), ['normal'])
  assert.deepEqual(find(true), ['normal', 'archived'])
})

test('索引损坏时只读扫描；坏记录、路径穿越和拆分引用不越界', () => {
  const dir = join(scratch, 'damaged')
  mkdirSync(dir)
  writeFileSync(join(dir, '_index.json'), '{broken')
  writeFileSync(join(dir, 'ok.json'), JSON.stringify({ id: 'ok', title: 'valid', messages: [] }))
  writeFileSync(join(dir, 'bad.json'), '{broken')
  const request = { dir, requestId: 'r', query: 'valid', sessionIds: ['bad', 'ok'], includeArchived: false }
  const [batch] = [...reader.searchBatches(request)]
  assert.equal(batch.incomplete, 1)
  assert.equal(batch.status, 'done')
  assert.equal(batch.hits[0].sessionId, 'ok')
  assert.equal(readFileSync(join(dir, '_index.json'), 'utf8'), '{broken')
  assert.equal(reader.readHistory(dir, '../ok', false), null)
  assert.throws(() => reader.readHistory(dir, 'missing'))
  writeFileSync(join(dir, 'escape.json'), JSON.stringify({
    id: 'escape', messages: [], compacted: { count: 1, file: '../outside.jsonl' }
  }))
  assert.throws(() => reader.readHistory(dir, 'escape'))
})

test('当前对话只搜索可见正文与插话，不搜索思考、通知或路径占位文本', () => {
  const items = display.displaySearchTexts([
    { role: 'user', blocks: [{ kind: 'text', text: '可见问题' }] },
    { role: 'assistant', blocks: [
      { kind: 'thinking', text: 'hidden-thought' },
      { kind: 'text', text: '可见最终回复' }
    ] },
    { role: 'assistant', blocks: [{ kind: 'insert', text: '中途插话 insert-visible' }] },
    { role: 'user', notify: true, quiet: true, blocks: [{ kind: 'text', text: 'notification-secret' }] },
    { role: 'user', blocks: [{ kind: 'text', text: '[附件文件路径] private-path' }] }
  ], false)
  assert.deepEqual(items.map(({ role, text, turn }) => [role, text, turn]), [
    ['user', '可见问题', 0],
    ['assistant', '可见最终回复', 0],
    ['insert', '中途插话 insert-visible', 0]
  ])
})

test('分页不丢失、不重复，取消后不重写文件；恰好满页时不提示空页', () => {
  const dir = join(scratch, 'pages')
  mkdirSync(dir)
  const messages = Array.from({ length: 120 }, (_, index) => ({ role: 'user', content: '词' + index }))
  const path = join(dir, 's.json')
  writeFileSync(path, JSON.stringify({ id: 's', messages }))
  writeFileSync(join(dir, 't.json'), JSON.stringify({ id: 't', title: '关键词', messages: [] }))
  const mtime = statSync(path).mtimeMs
  const request = { dir, requestId: 'r', query: '词', sessionIds: ['s'], includeArchived: false }
  const first = [...reader.searchBatches(request)]
  assert.equal(first.some((batch) => batch.status === 'more'), false)
  request.sessionIds.push('t')
  const all = [...reader.searchBatches(request)]
  assert.equal(all.filter((batch) => batch.status === 'more').length, 1)
  const hits = all.flatMap((batch) => batch.hits)
  assert.deepEqual(hits.map((hit) => hit.turn), Array.from({ length: 121 }, (_, i) => 119 - i))
  const partial = reader.searchBatches(request)
  partial.next()
  partial.return()
  assert.equal(statSync(path).mtimeMs, mtime)
})

test('显示用户原话而非技能展开内容，通知占轮，轮中压缩前的说明不参与搜索', () => {
  const items = reader.historyTexts([
    { role: 'user', content: '⟦deva:notify⟧通知' },
    { role: 'user', content: [
      { type: 'text', text: '[附件文件] secret.txt' },
      { type: 'text', text: '隐藏技能指令', display: '/总结 简报' }
    ] },
    { role: 'assistant', content: '隐藏过程' },
    { role: 'user', content: '⟦deva:compaction⟧压缩摘要' },
    { role: 'assistant', content: '最终答复' }
  ])
  assert.deepEqual(items.map((item) => [item.turn, item.text]), [[1, '/总结 简报'], [1, '最终答复']])
})

test('跳转按问题与回复一起复核，允许唯一重定位、拒绝歧义', () => {
  const item = { role: 'assistant', turn: 3, block: 0, text: 'ok 关键词', prompt: '原问题' }
  const [hit] = shared.matchesOf({ id: 's', title: '' }, item, shared.searchPattern('关键词'))
  const locate = (items) => display.locateSearchHit(items, hit, '关键词')
  assert.equal(locate([{ ...item, turn: 1 }]).turn, 1)
  assert.equal(locate([{ ...item, prompt: '另一个问题' }]), undefined)
  assert.equal(locate([{ ...item, turn: 1 }, { ...item, turn: 2 }]), undefined)
  assert.equal(locate([{ ...item, turn: 2 }, item]), item)
})
