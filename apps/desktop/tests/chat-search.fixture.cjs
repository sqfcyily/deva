const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')

async function fixture() {
  const source = process.env.DEVA_TEST_EXE && path.resolve(process.env.DEVA_TEST_EXE)
  if (source && (path.basename(source).toLowerCase() !== 'deva.exe' ||
      !fs.statSync(source).isFile() || !fs.existsSync(path.join(path.dirname(source), 'resources', 'app.asar')) ||
      fs.existsSync(path.join(path.dirname(source), 'Uninstall Deva.exe'))))
    throw new Error('DEVA_TEST_EXE must point to an unpacked build of Deva.exe')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-search-e2e-'))
  fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })
  const chats = path.join(home, 'data', 'chats')
  const requests = []
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '本地搜索测试回复' } }] }) +
      '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
      '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()

  const createdAt = Date.now() - 120_000
  const seed = (id, title, messages, extra = {}) => ({
    id, title, createdAt, updatedAt: createdAt + (id === 'long' ? 50_000 : 0),
    model: 'fixture:chat', effort: 'default', messages, ...extra
  })
  const longMessages = []
  for (let turn = 0; turn < 1000; turn++) {
    longMessages.push({ role: 'user', content: '问题第' + turn + '轮' })
    longMessages.push({ role: 'assistant', content: turn === 2
      ? '第三轮里的远古定位词与路径 C:\\work\\alpha.ts'
      : '普通回复第' + turn + '轮' })
  }
  longMessages.splice(10, 0,
    { role: 'assistant', content: [
      { type: 'text', text: '隐藏过程不应命中工具密钥process-secret' },
      { type: 'tool_use', id: 'fixture-tool', name: 'read_file', input: { path: '隐藏工具参数input-secret' } }
    ] },
    { role: 'user', content: [
      { type: 'tool_result', toolUseId: 'fixture-tool', content: '隐藏工具输出result-secret' },
      { type: 'text', text: '⟦deva:insert⟧说明\n中途插话可查insert-keyword' }
    ] },
    { role: 'assistant', content: '工具完成后的可见回复' }
  )
  const filterMessages = [
    { role: 'user', content: '过滤测试问题' },
    { role: 'assistant', content: '限定范围命中 filter-needle' }
  ]
  const archiveMessages = [
    { role: 'user', content: '归档中的隐词mark' },
    { role: 'assistant', content: '归档回复' }
  ]
  const compactPrefix = [
    { role: 'user', content: '压缩前的问题' },
    { role: 'assistant', content: '压缩前唯一词compact-needle' }
  ]
  fs.mkdirSync(path.join(home, 'personas'), { recursive: true })
  fs.writeFileSync(path.join(home, 'personas', 'analyst.md'), '---\nname: Analyst\ndescription: Search test\n---\nLocal fixture only\n')
  const file = 'compact.compacted-test.jsonl'
  fs.writeFileSync(path.join(chats, file), compactPrefix.map(JSON.stringify).join('\n') + '\n')
  const sessions = [
    seed('long', '一千轮长对话', longMessages, { personaId: 'general', focusRoot: null }),
    seed('filtered', '角色与文件夹匹配', filterMessages, { personaId: 'analyst', focusRoot: 'C:\\work' }),
    seed('outside-filter', '筛选外对话', filterMessages, { personaId: 'general', focusRoot: null }),
    seed('stale', '历史已改写', [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧答案 stale-needle' }
    ]),
    seed('archive', '归档记录', archiveMessages, { archived: true }),
    seed('compact', '压缩历史', [{ role: 'user', content: '当前问题' }], {
      compacted: { count: compactPrefix.length, file }
    })
  ]
  for (const session of sessions) fs.writeFileSync(path.join(chats, session.id + '.json'), JSON.stringify(session))
  fs.writeFileSync(path.join(chats, '_index.json'), JSON.stringify(sessions.map(({ messages, compacted, ...meta }) => meta)))

  const provider = {
    id: 'fixture', kind: 'custom', name: '本地搜索测试', enabled: true, adapter: 'openai',
    accent: '#007777', apiHost: 'http://127.0.0.1:' + server.address().port + '/v1',
    models: [{ id: 'chat', name: '本地搜索测试模型', enabled: true }]
  }
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    locale: 'zh-CN', theme: process.env.DEVA_TEST_THEME === 'dark' ? 'dark' : 'light',
    models: { activeModelId: 'fixture:chat', providers: [provider] }
  }))

  const profile = path.join(home, 'profile')
  if (source) {
    // 只在临时副本中模拟安装标志，避免便携版的通知注册。
    const appFolder = path.join(home, 'electron')
    fs.cpSync(path.dirname(source), appFolder, { recursive: true })
    fs.mkdirSync(path.join(appFolder, 'Uninstall Deva.exe'))
  }
  const executablePath = source ? path.join(home, 'electron', path.basename(source)) : require('electron')
  const system = /^(path|systemroot|windir|comspec|pathext|temp|tmp|appdata|localappdata|userprofile|home|lang|display|wayland_display|xdg_runtime_dir|xauthority|dbus_session_bus_address)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => system.test(key)))
  return {
    home, chats, requests,
    options: {
      executablePath,
      args: [...(source ? [] : [path.resolve(__dirname, '..')]), '--user-data-dir=' + profile, '--disable-background-networking'],
      env: { ...env, DEVA_HOME: home }
    },
    close() {
      server.close()
      server.closeAllConnections()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
}
module.exports = { fixture }
