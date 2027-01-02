import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'fs'
import { dirname, isAbsolute, join, resolve, sep } from 'path'
import { unzipSync } from 'fflate'
import { getConfig, getDevaHome, setConfig } from './config'
import { fmArray, fmMap, fmScalar, fmString, parseFrontmatter } from './frontmatter'
import type { SkillImportResult, SkillRecord, SkillUpsertInput } from './skills'

/**
 * 角色专属技能（Persona Skills）服务：独立于全局 `~/.deva/skills/`，存放在
 * `~/.deva/personas/skills/<personaId>/<skillId>/SKILL.md`。
 *
 * 设计：
 * - 完全隔离：不出现在全局「设置 › 扩展」列表，也不被其他角色读取。
 * - 身份 = 文件夹名（id），显示名 = frontmatter `name`；启用态存 `config.json` 的
 *   `personas.skillEnabled[personaId][skillId]`（映射里没有即启用 `!== false`）。
 * - 支持在角色资料页「专属技能」中手动新建/编辑 SKILL.md，或上传导入 `.zip` / `.md` 技能包。
 * - 单个删除移入系统回收站；删除角色时一并清理该角色的专属技能目录与启用态。
 */

const IMPORT_MAX_TOTAL_BYTES = 20 * 1024 * 1024
const IMPORT_MAX_FILES = 200
const IMPORT_MAX_SINGLE_BYTES = 10 * 1024 * 1024
const WATCH_DEBOUNCE_MS = 300

function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id) && id !== '.' && id !== '..'
}

export function personaSkillsRoot(): string {
  return join(getDevaHome(), 'personas', 'skills')
}

export function personaSkillsDir(personaId: string): string {
  return join(personaSkillsRoot(), personaId)
}

function skillFile(personaId: string, id: string): string {
  return join(personaSkillsDir(personaId), id, 'SKILL.md')
}

function allEnabledMap(): Record<string, Record<string, boolean>> {
  const personas = getConfig().personas
  const map = (personas as { skillEnabled?: unknown })?.skillEnabled
  if (!map || typeof map !== 'object') return {}
  const out: Record<string, Record<string, boolean>> = {}
  for (const [pid, val] of Object.entries(map as Record<string, unknown>)) {
    if (val && typeof val === 'object') out[pid] = { ...(val as Record<string, boolean>) }
  }
  return out
}

function writeAllEnabledMap(map: Record<string, Record<string, boolean>>): void {
  const personas = getConfig().personas
  const base = personas && typeof personas === 'object' ? (personas as Record<string, unknown>) : {}
  setConfig({ personas: { ...base, skillEnabled: map } })
}

function enabledMapFor(personaId: string): Record<string, boolean> {
  return allEnabledMap()[personaId] ?? {}
}

function makeId(personaId: string, name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  const base = slug || 'skill'
  let id = base
  let n = 2
  while (existsSync(join(personaSkillsDir(personaId), id))) {
    id = `${base}-${n++}`
  }
  return id
}

function parseSkill(personaId: string, id: string, raw: string, enabled: boolean): SkillRecord {
  const { data, body } = parseFrontmatter(raw)
  const name = fmString(data, 'name') || id
  return {
    id,
    name,
    description: fmString(data, 'description'),
    trigger: fmString(data, 'trigger'),
    allowedTools: fmArray(data, 'allowed-tools'),
    license: fmString(data, 'license'),
    compatibility: fmString(data, 'compatibility'),
    metadata: fmMap(data, 'metadata'),
    instructions: body.trim(),
    enabled,
    roles: [personaId],
    source: 'custom'
  }
}

function composeSkillMd(input: {
  name: string
  description: string
  trigger: string
  allowedTools: string[]
  instructions: string
}): string {
  const lines = ['---', `name: ${fmScalar(input.name)}`]
  if (input.description) lines.push(`description: ${fmScalar(input.description)}`)
  if (input.trigger) lines.push(`trigger: ${fmScalar(input.trigger)}`)
  if (input.allowedTools.length)
    lines.push(`allowed-tools: [${input.allowedTools.map(fmScalar).join(', ')}]`)
  lines.push('---', '', input.instructions.trim(), '')
  return lines.join('\n')
}

/** 列出指定角色的专属技能（按名称排序）。 */
export function listPersonaSkills(personaId: string): SkillRecord[] {
  if (!isSafeId(personaId)) return []
  const dir = personaSkillsDir(personaId)
  if (!existsSync(dir)) return []
  const map = enabledMapFor(personaId)
  const out: SkillRecord[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  for (const id of entries) {
    if (!isSafeId(id)) continue
    try {
      if (!statSync(join(dir, id)).isDirectory()) continue
      const raw = readFileSync(skillFile(personaId, id), 'utf8')
      out.push(parseSkill(personaId, id, raw, map[id] !== false))
    } catch {
      /* 无 SKILL.md / 读失败 → 跳过 */
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

export function getPersonaSkill(personaId: string, id: string): SkillRecord | null {
  if (!isSafeId(personaId) || !isSafeId(id)) return null
  try {
    const raw = readFileSync(skillFile(personaId, id), 'utf8')
    return parseSkill(personaId, id, raw, enabledMapFor(personaId)[id] !== false)
  } catch {
    return null
  }
}

export function setPersonaSkillEnabled(personaId: string, id: string, enabled: boolean): void {
  if (!isSafeId(personaId) || !isSafeId(id)) return
  const all = allEnabledMap()
  const map = all[personaId] ?? {}
  map[id] = enabled === true
  all[personaId] = map
  writeAllEnabledMap(all)
}

/** 新建或更新指定角色的专属技能。 */
export function upsertPersonaSkill(personaId: string, input: SkillUpsertInput): SkillRecord | null {
  if (!isSafeId(personaId)) return null
  const name = (input.name || '').trim() || '未命名技能'
  let id = input.id && isSafeId(input.id) ? input.id : ''
  const isNew = !id
  if (!id) id = makeId(personaId, name)

  const md = composeSkillMd({
    name,
    description: (input.description ?? '').trim(),
    trigger: (input.trigger ?? '').trim(),
    allowedTools: (input.allowedTools ?? []).filter((t) => typeof t === 'string' && t.trim()),
    instructions: input.instructions ?? ''
  })

  const folder = join(personaSkillsDir(personaId), id)
  try {
    mkdirSync(folder, { recursive: true })
    writeFileSync(skillFile(personaId, id), md, 'utf8')
  } catch {
    /* 写失败：回落内存态 */
  }

  if (typeof input.enabled === 'boolean') setPersonaSkillEnabled(personaId, id, input.enabled)
  else if (isNew) setPersonaSkillEnabled(personaId, id, true)

  return (
    getPersonaSkill(personaId, id) ?? {
      id,
      name,
      description: (input.description ?? '').trim(),
      trigger: (input.trigger ?? '').trim(),
      allowedTools: input.allowedTools ?? [],
      license: '',
      compatibility: '',
      metadata: {},
      instructions: input.instructions ?? '',
      enabled: input.enabled !== false,
      roles: [personaId],
      source: 'custom'
    }
  )
}

/** 删除单个角色专属技能（移入系统回收站）。 */
export async function deletePersonaSkill(personaId: string, id: string): Promise<{ ok: boolean }> {
  if (!isSafeId(personaId) || !isSafeId(id)) return { ok: false }
  const folder = join(personaSkillsDir(personaId), id)
  if (existsSync(folder)) {
    try {
      await shell.trashItem(folder)
    } catch {
      return { ok: false }
    }
  }
  const all = allEnabledMap()
  if (all[personaId] && id in all[personaId]) {
    delete all[personaId][id]
    if (!Object.keys(all[personaId]).length) delete all[personaId]
    writeAllEnabledMap(all)
  }
  return { ok: true }
}

/** 删除角色时一并清理该角色的全部专属技能目录与启用映射。 */
export function removeAllPersonaSkills(personaId: string): void {
  if (!isSafeId(personaId)) return
  const dir = personaSkillsDir(personaId)
  try {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 忽略清理失败 */
  }
  const all = allEnabledMap()
  if (personaId in all) {
    delete all[personaId]
    writeAllEnabledMap(all)
  }
}

// ── 运行期查询（供 skills.ts 合并到该角色的对话技能清单与加载器）───────────────

export function enabledPersonaSkillSummaries(personaId: string): { name: string; description: string }[] {
  return listPersonaSkills(personaId)
    .filter((s) => s.enabled)
    .map((s) => ({ name: s.name, description: s.description }))
}

export function loadPersonaSkillByName(
  personaId: string,
  wantedLower: string
): { name: string; instructions: string; allowedTools: string[]; dir: string } | null {
  for (const s of listPersonaSkills(personaId)) {
    if (!s.enabled) continue
    if (s.name.toLowerCase() === wantedLower || s.id.toLowerCase() === wantedLower) {
      return {
        name: s.name,
        instructions: s.instructions,
        allowedTools: s.allowedTools,
        dir: join(personaSkillsDir(personaId), s.id)
      }
    }
  }
  return null
}

// ── 导入（.md / .zip 技能包到指定角色专属目录）────────────────────────────────

function writeImportedPersonaSkill(
  personaId: string,
  rawMd: string,
  extra: { path: string; data: Uint8Array }[]
): SkillImportResult {
  const { data } = parseFrontmatter(rawMd)
  const name = fmString(data, 'name').trim()
  if (!name) return { ok: false, error: 'missing-name' }

  const id = makeId(personaId, name)
  const folder = resolve(join(personaSkillsDir(personaId), id))
  try {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), rawMd, 'utf8')
    for (const f of extra) {
      const target = resolve(folder, f.path)
      if (target !== folder && !target.startsWith(folder + sep)) continue
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, f.data)
    }
  } catch {
    return { ok: false, error: 'write-failed' }
  }

  setPersonaSkillEnabled(personaId, id, true)
  return { ok: true, id, name }
}

function importZipPersonaSkill(personaId: string, filePath: string): SkillImportResult {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(readFileSync(filePath))
  } catch {
    return { ok: false, error: 'bad-zip' }
  }

  const entryPaths = Object.keys(files).filter(
    (p) => !p.endsWith('/') && !p.startsWith('__MACOSX/')
  )

  let base = ''
  if (!entryPaths.includes('SKILL.md')) {
    const depth1 = entryPaths.filter((p) => /^[^/]+\/SKILL\.md$/.test(p))
    if (depth1.length === 1) base = depth1[0].slice(0, depth1[0].length - 'SKILL.md'.length)
    else return { ok: false, error: 'no-skill-md' }
  }

  const skillMdPath = `${base}SKILL.md`
  const skillMdBytes = files[skillMdPath]
  if (!skillMdBytes) return { ok: false, error: 'no-skill-md' }
  const rawMd = Buffer.from(skillMdBytes).toString('utf8')

  const underBase = entryPaths.filter((p) => (base ? p.startsWith(base) : true))
  const extra: { path: string; data: Uint8Array }[] = []
  let count = 1
  let totalBytes = skillMdBytes.length
  if (skillMdBytes.length > IMPORT_MAX_SINGLE_BYTES) return { ok: false, error: 'too-large' }

  for (const p of underBase) {
    if (p === skillMdPath) continue
    const rel = base ? p.slice(base.length) : p
    const segs = rel.split('/')
    if (
      isAbsolute(rel) ||
      segs.some((s) => s === '' || s === '.' || s === '..' || /[\\:\0]/.test(s))
    ) {
      return { ok: false, error: 'unsafe-path' }
    }
    const bytes = files[p]
    count += 1
    if (count > IMPORT_MAX_FILES) return { ok: false, error: 'too-many-files' }
    if (bytes.length > IMPORT_MAX_SINGLE_BYTES) return { ok: false, error: 'too-large' }
    totalBytes += bytes.length
    if (totalBytes > IMPORT_MAX_TOTAL_BYTES) return { ok: false, error: 'too-large' }
    extra.push({ path: rel, data: bytes })
  }

  return writeImportedPersonaSkill(personaId, rawMd, extra)
}

export function importPersonaSkillFromFile(personaId: string, filePath: string): SkillImportResult {
  if (!isSafeId(personaId)) return { ok: false, error: 'import-failed' }
  try {
    const lower = filePath.toLowerCase()
    if (lower.endsWith('.md')) {
      const raw = readFileSync(filePath, 'utf8')
      return writeImportedPersonaSkill(personaId, raw, [])
    }
    if (lower.endsWith('.zip')) return importZipPersonaSkill(personaId, filePath)
    return { ok: false, error: 'unsupported-type' }
  } catch {
    return { ok: false, error: 'import-failed' }
  }
}

// ── 目录监听与 IPC ────────────────────────────────────────────────────────────

function notifyChanged(getWindow: () => BrowserWindow | null, personaId?: string): void {
  const win = getWindow()
  if (!win || win.isDestroyed()) return
  if (personaId && isSafeId(personaId)) {
    win.webContents.send('persona-skills:changed', {
      personaId,
      skills: listPersonaSkills(personaId)
    })
  } else {
    win.webContents.send('persona-skills:changed', { personaId: null, skills: [] })
  }
}

export function startPersonaSkillsWatcher(getWindow: () => BrowserWindow | null): void {
  const root = personaSkillsRoot()
  try {
    mkdirSync(root, { recursive: true })
  } catch {
    return
  }

  const timers = new Map<string, NodeJS.Timeout>()
  const schedule = (pid?: string): void => {
    const key = pid ?? '*'
    const prev = timers.get(key)
    if (prev) clearTimeout(prev)
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key)
        notifyChanged(getWindow, pid)
      }, WATCH_DEBOUNCE_MS)
    )
  }

  let watcher: FSWatcher | null = null
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      watcher = watch(root, { recursive: true, persistent: false }, (_e, f) => {
        if (!f) {
          schedule()
          return
        }
        const parts = f.split(/[\\/]/)
        const pid = parts[0]
        if (!pid || !isSafeId(pid)) return
        // <pid> 目录变化、<pid>/<skillId> 变化、或 <pid>/<skillId>/SKILL.md 变化
        if (parts.length <= 2 || (parts.length === 3 && parts[2].toLowerCase() === 'skill.md')) {
          schedule(pid)
        }
      })
      watcher.on('error', () => {
        watcher?.close()
        watcher = null
      })
    }
  } catch {
    watcher?.close()
  }
}

export function registerPersonaSkillsIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle('persona-skills:list', (_e, personaId: string): SkillRecord[] =>
    listPersonaSkills(String(personaId ?? ''))
  )
  ipcMain.handle('persona-skills:get', (_e, personaId: string, id: string): SkillRecord | null =>
    getPersonaSkill(String(personaId ?? ''), String(id ?? ''))
  )
  ipcMain.handle(
    'persona-skills:upsert',
    (_e, personaId: string, input: SkillUpsertInput): SkillRecord | null => {
      const pid = String(personaId ?? '')
      const rec = upsertPersonaSkill(pid, input)
      if (rec) notifyChanged(getWindow, pid)
      return rec
    }
  )
  ipcMain.handle(
    'persona-skills:remove',
    async (_e, personaId: string, id: string): Promise<{ ok: boolean }> => {
      const pid = String(personaId ?? '')
      const res = await deletePersonaSkill(pid, String(id ?? ''))
      if (res.ok) notifyChanged(getWindow, pid)
      return res
    }
  )
  ipcMain.handle(
    'persona-skills:set-enabled',
    (_e, personaId: string, id: string, enabled: boolean): { ok: true } => {
      const pid = String(personaId ?? '')
      setPersonaSkillEnabled(pid, String(id ?? ''), Boolean(enabled))
      notifyChanged(getWindow, pid)
      return { ok: true }
    }
  )
  ipcMain.handle(
    'persona-skills:import',
    async (_e, personaId: string): Promise<SkillImportResult> => {
      const pid = String(personaId ?? '')
      if (!isSafeId(pid)) return { ok: false, error: 'import-failed' }
      const win = getWindow()
      const opts = {
        properties: ['openFile' as const],
        filters: [
          { name: '技能包', extensions: ['zip', 'md'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      }
      const res = win
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts)
      if (res.canceled || !res.filePaths.length) return { ok: false, error: 'cancelled' }
      const imported = importPersonaSkillFromFile(pid, res.filePaths[0])
      if (imported.ok) notifyChanged(getWindow, pid)
      return imported
    }
  )
}
