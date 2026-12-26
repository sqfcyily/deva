import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 使用项目已有的 Vite 加载 TS 纯函数，不启动 HTTP 服务或模拟 Electron 运行时。
const root = fileURLToPath(new URL('..', import.meta.url))
const vite = await createServer({
  root, configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true }
})
after(() => vite.close())
const { forkTarget } = await vite.ssrLoadModule('/src/main/services/chat-fork-target.ts')
const { createForkSnapshot } = await vite.ssrLoadModule('/src/main/services/chat-fork-snapshot.ts')
const { COMPACT_MARKER, AUTO_MARKER } = await vite.ssrLoadModule('/src/main/services/model-view.ts')
const user = (content) => ({ role: 'user', content })
const reply = (content) => ({ role: 'assistant', content })
const call = (id, name = 'read_file', input = {}) => ({ type: 'tool_use', id, name, input })
const result = (toolUseId) => ({ type: 'tool_result', toolUseId, content: 'ok' })
const session = (...messages) => ({ id: 'source', messages })
const snapshot = (s, index) => {
  const target = forkTarget(s, false, index)
  assert.equal(target.ok, true)
  return createForkSnapshot(s, 'branch', target.end, 'Example')
}

test('空白和首轮生成中不能复制，越界和非整数下标被拒绝', () => {
  assert.equal(forkTarget(session(), false).reason, 'empty')
  assert.equal(forkTarget(session(user('question')), true).reason, 'empty')
  for (const value of [-1, 1, 0.5, null, '0'])
    assert.equal(forkTarget(session(user('question'), reply('answer')), false, value).reason, 'changed')
})

test('首轮、中间轮、最后一轮均包含选中轮，排除后续轮次', () => {
  const s = session(user('one'), reply('A'), user('two'), reply('B'), user('three'), reply('C'))
  for (const i of [0, 1, 2]) assert.deepEqual(snapshot(s, i).messages, s.messages.slice(0, i * 2 + 2))
  assert.deepEqual(snapshot(s).messages, s.messages)
})

test('生成中的工具调用不进入分支，已准备的目标不随回复完成而改变', () => {
  const s = session(user('one'), reply('A'), user('two'), reply([call('a')]))
  const hot = forkTarget(s, true)
  assert.equal(hot.request.targetTurnIndex, 0)
  assert.equal(forkTarget(s, true, 1).reason, 'unfinished')
  assert.equal(forkTarget(s, false).reason, 'incomplete')
  s.messages.push(user([result('a')]), reply('B'))
  assert.deepEqual(forkTarget(s, false, 0).request, hot.request)
  assert.notEqual(forkTarget(s, false).request.targetAnchor, hot.request.targetAnchor)
})

test('前缀改写和来源变化使旧定位失效', () => {
  const s = session(user('one'), reply('A'), user('two'), reply('B'))
  const anchor = forkTarget(s, false, 0).request.targetAnchor
  assert.notEqual(forkTarget({ ...s, id: 'another' }, false, 0).request.targetAnchor, anchor)
  s.messages.splice(2, 0, user(COMPACT_MARKER + 'summary'))
  assert.notEqual(forkTarget(s, false, 0).request.targetAnchor, anchor)
  s.messages.splice(0, 3)
  assert.notEqual(forkTarget(s, false, 0).request.targetAnchor, anchor)
})

test('工具结果必须与上一条调用配对，自动引导不另起一轮', () => {
  const s = session(user('one'), reply([call('a'), call('b')]), user([result('a')]), reply('A'))
  assert.equal(forkTarget(s, false).reason, 'incomplete')
  s.messages[2].content.push(result('b'))
  s.messages.push(user(AUTO_MARKER + 'continue'), reply('B'))
  assert.equal(forkTarget(s, false).request.targetTurnIndex, 0)
  s.messages[2].content.push(result('orphan'))
  assert.equal(forkTarget(s, false).reason, 'incomplete')
})

test('中途分支用原文重建，摘要不泄漏后写入的待办，提示随消息重定位', () => {
  const s = session(user('one'), reply('A'), user(COMPACT_MARKER + 'later'), user('two'), reply('B'),
    user('three'), reply('C'))
  s.notices = [{ after: 5, kind: 'notice' }, { after: 7, kind: 'error' }]
  const fork = snapshot(s, 1)
  assert.deepEqual(fork.messages, [user('one'), reply('A'), user('two'), reply('B')])
  assert.deepEqual(fork.notices, [{ after: 4, kind: 'notice' }])
  assert.deepEqual(snapshot(s).messages, s.messages)
})

test('保留设置和多模态，隔离工作状态及文件回滚数据', () => {
  const s = session(user([{ type: 'image', data: 'YWJj' }, { type: 'document', data: 'ZGVm' }]), reply('A'))
  const settings = { personaId: 'deva', model: 'fixture:chat', focusRoot: '/project', effort: 'high' }
  const transient = ['parentId', 'members', 'checkpoints', 'lastKnown', 'baselines', 'compacted',
    'lastCacheWrite', 'lastInputTokens', 'restoreNote', 'todoCancelNote', 'archived']
  Object.assign(s, settings, Object.fromEntries(transient.map((k) => [k, 'original'])))
  const fork = snapshot(s)
  assert.equal(fork.branchParentId, s.id)
  for (const key of transient) assert.equal(fork[key], undefined)
  for (const [key, value] of Object.entries(settings)) assert.equal(fork[key], value)
  assert.deepEqual(fork.messages, s.messages)
  fork.messages[0].content[0].data = 'other'
  assert.equal(s.messages[0].content[0].data, 'YWJj')
})

test('取消过的问答和计划为历史终态，提案只读，后台运行和后续交付不复制', () => {
  const s = session(user('one'), reply([call('a', 'ask_user'), call('p', 'exit_plan'),
    call('t', 'create_task'), call('r', 'propose_agent'), call('bg', 'run_subagent')]),
    user(['a', 'p', 't', 'r', 'bg'].map(result)), reply('A'),
    user('later'), reply([call('file')]), user([result('file')]), reply('B'))
  s.asks = { a: { answers: null } }
  s.plans = { p: { decision: null } }
  s.autotasks = { t: { status: 'created', taskId: 'external' } }
  s.delivered = { file: ['later'] }
  s.background = { bg: 'running' }
  const fork = snapshot(s, 0)
  assert.deepEqual(fork.asks, s.asks)
  assert.deepEqual(fork.plans, s.plans)
  assert.deepEqual(fork.autotasks, { t: { status: 'created' } })
  assert.deepEqual(fork.forkedCards, ['t', 'r'])
  assert.deepEqual(fork.background, {})
  assert.deepEqual(fork.delivered, {})
  assert.equal(s.autotasks.t.taskId, 'external')
})

test('清单按保留轮次折叠，后续取消不改变较早分支', () => {
  const s = session(user('one'), reply([call('a', 'todo_write')]), user([result('a')]), reply('A'),
    user('two'), reply([call('b', 'todo_write', { cancel: true })]), user([result('b')]), reply('B'),
    user('three'), reply('C'))
  s.todos = [{ id: 'a', listId: 'l_a', at: 1, title: 'work', items: [{ content: 'task', status: 'pending' }] }]
  s.todoCancelled = ['l_a']
  assert.equal(snapshot(s, 0).todoCancelled, undefined)
  assert.deepEqual(snapshot(s, 1).todoCancelled, ['l_a'])
})
