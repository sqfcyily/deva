// 仅供 Electron 端到端测试。独立数据目录 + 无密钥的回环流式模型。
const { once } = require('node:events')
const fs = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')

async function startModel(home) {
  const requests = []
  const waiting = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    let messages
    try {
      let text = ''
      req.setEncoding('utf8')
      for await (const chunk of req) text += chunk
      messages = JSON.parse(text).messages
      if (!Array.isArray(messages) || !messages.length) throw new Error('Missing messages')
    } catch {
      res.writeHead(400).end()
      return
    }
    const question = JSON.stringify(messages.at(-1))
    requests.push(messages)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (content, finish = null) => {
      const choices = [{ index: 0, delta: { content }, finish_reason: finish }]
      res.write('data: ' + JSON.stringify({ choices }) + '\n\n')
    }
    const finish = () => {
      send('回复完毕')
      send('', 'stop')
      res.end('data: [DONE]\n\n')
    }
    if (question.includes('等待测试')) {
      send('这一轮尚未生成完毕')
      waiting.push(finish)
    } else finish()
  })
  const close = () => {
    for (const finish of waiting) finish()
    server.close()
    server.closeAllConnections()
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const provider = {
      id: 'fixture', kind: 'custom', name: '本地测试', enabled: true, adapter: 'openai',
      accent: '#007777', apiHost: 'http://127.0.0.1:' + server.address().port + '/v1',
      models: [{ id: 'chat', name: '本地测试模型', enabled: true }]
    }
    const config = { locale: 'zh-CN', models: { activeModelId: 'fixture:chat', providers: [provider] } }
    fs.writeFileSync(join(home, 'config.json'), JSON.stringify(config))
    return { requests, finish: () => waiting.shift()(), close }
  } catch (error) {
    close()
    throw error
  }
}

function seedChats(home, chats) {
  const model = 'fixture:chat'
  const messages = [
    { role: 'user', content: '我们来比较两种设计方案。' },
    { role: 'assistant', content: '可以先确定目标，再比较成本和工期。' },
    { role: 'user', content: '先分析方案甲。' },
    { role: 'assistant', content: '方案甲可以按里程碑分期交付。' },
    { role: 'user', content: '再分析方案乙。' },
    { role: 'assistant', content: '方案乙适合一次性交付。' }
  ]
  const createdAt = Date.now() - 60_000
  function seed(id, title, overrides = {}) {
    const session = { id, title, createdAt, updatedAt: createdAt, messages, model, effort: 'default', ...overrides }
    fs.writeFileSync(join(chats, id + '.json'), JSON.stringify(session), { flag: 'wx' })
  }
  seed('design', '设计方案', { updatedAt: createdAt + 30_000 })
  seed('empty', '空白对话', { messages: [] })
  seed('child', '成员记录', { parentId: 'design' })
  seed('damaged', '损坏的历史', { archived: false, compacted: { count: 4, file: 'missing.jsonl' } })
  seed('task-demo', '定时任务')
  seed('old', '已归档', { archived: true })
  seed('orphan', '来源已移除', { branchParentId: 'missing' })
  const results = join(home, 'data', 'tool-results', 'complex')
  fs.mkdirSync(results, { recursive: true })
  fs.writeFileSync(join(results, 'kept.txt'), 'Retained output')
  fs.writeFileSync(join(results, 'later.txt'), 'Future output')
  const tools = ['read_file', 'ask_user', 'exit_plan', 'propose_agent', 'create_task']
  const use = (id, name) => ({ type: 'tool_use', id, name, input: { name: '历史提案', title: '旧任务' } })
  const result = (toolUseId, content) => ({ type: 'tool_result', toolUseId, content })
  const past = [
    { role: 'user', content: [
      { type: 'document', name: 'example.pdf', mediaType: 'application/pdf', data: 'JVBERi0xLjQK' },
      { type: 'text', text: '第一轮' }
    ] },
    { role: 'assistant', content: tools.map((name) => use(name, name)) },
    { role: 'user', content: tools.map(name => result(name, name === 'read_file' ? join(results, 'kept.txt') : 'ok')) },
    { role: 'assistant', content: '工具处理完成' }
  ]
  seed('cards', '提案回滚', {
    messages: ['A', 'B'].flatMap(id => [
      { role: 'user', content: '提议任务' + id },
      { role: 'assistant', content: [use(id, 'create_task')] },
      { role: 'user', content: [result(id, 'ok')] },
      { role: 'assistant', content: '任务提案已展示' }
    ])
  })
  seed('missing-result', '缺少工具结果', {
    messages: [
      { role: 'user', content: '查找' },
      { role: 'assistant', content: [use('X', 'read_file')] },
      { role: 'user', content: [result('X', join(home, 'data', 'tool-results', 'missing-result', 'absent.txt'))] },
      { role: 'assistant', content: '完成' }
    ]
  })
  const file = 'complex.compacted-test.jsonl'
  fs.writeFileSync(join(chats, file), past.map(m => JSON.stringify(m)).join('\n') + '\n')
  seed('complex', '工具结果', {
    compacted: { count: past.length, file },
    asks: { ask_user: { answers: null } }, plans: { exit_plan: { decision: null } },
    messages: [
      { role: 'user', content: '⟦deva:compaction⟧\n摘要' },
      { role: 'user', content: '第二轮' },
      { role: 'assistant', content: [use('B', 'read_file')] },
      { role: 'user', content: [result('B', join(results, 'later.txt'))] },
      { role: 'assistant', content: '更多结果' }
    ]
  })
}

async function fixture(executable) {
  const source = executable && dirname(resolve(executable))
  if (source && (
    basename(executable).toLowerCase() !== 'deva.exe' || !fs.statSync(executable).isFile() ||
    !fs.existsSync(join(source, 'resources', 'app.asar')) || fs.existsSync(join(source, 'Uninstall Deva.exe'))
  )) throw new Error('DEVA_TEST_EXE must point to an unpacked build of Deva.exe')
  const home = fs.mkdtempSync(join(tmpdir(), 'deva-fork-test-'))
  const chats = join(home, 'data', 'chats')
  fs.mkdirSync(chats, { recursive: true })
  seedChats(home, chats)
  let executablePath, entry = []
  if (source) {
    // 只操作临时副本。模拟 NSIS 目录标志，避免便携版启动时写 Windows 通知注册表。
    const dir = join(home, 'app')
    fs.cpSync(source, dir, { recursive: true })
    fs.mkdirSync(join(dir, 'Uninstall Deva.exe'))
    executablePath = join(dir, 'Deva.exe')
  } else {
    executablePath = require('electron')
    entry = [resolve(__dirname, '..')]
  }
  // 只传启动桌面所需的系统环境，避免沿用开发服务器地址、代理及 Node 启动参数。
  const system = /^(path|systemroot|windir|comspec|pathext|temp|tmp|appdata|localappdata|userprofile|home|lang|display|wayland_display|xdg_runtime_dir|xauthority|dbus_session_bus_address)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => system.test(key)))
  const options = {
    executablePath,
    args: [...entry, '--user-data-dir=' + join(home, 'profile'), '--disable-background-networking'],
    env: { ...env, DEVA_HOME: home }
  }
  const model = await startModel(home)
  return { home, chats, options, ...model }
}

module.exports = { fixture }
