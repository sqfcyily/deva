import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 把仓库根目录 sponsor/ 下的 config.json 与 logos/ 复制到 public/sponsor/，
 * 作为手机中转 Worker 的静态资源一起部署（访问路径 /sponsor/config.json、/sponsor/logos/...）。
 */
const here = dirname(fileURLToPath(import.meta.url))
const src = resolve(here, '../../../sponsor')
const dst = resolve(here, '../public/sponsor')

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

const configPath = resolve(src, 'config.json')
if (!existsSync(configPath)) fail(`没有找到赞助商配置：${configPath}`)

let config
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'))
} catch (e) {
  fail(`sponsor/config.json 不是合法 JSON：${e.message}`)
}

// 校验配置里引用的 Logo 文件确实存在，避免部署后线上缺图（兼容 providers 数组与旧的单个 provider）。
const providers = Array.isArray(config.providers)
  ? config.providers
  : config.provider && typeof config.provider === 'object'
    ? [config.provider]
    : []
for (const p of providers) {
  if (!p || typeof p !== 'object') continue
  if (typeof p.logo === 'string' && p.logo.trim()) {
    const logoPath = resolve(src, p.logo)
    if (!logoPath.startsWith(src) || !existsSync(logoPath)) {
      fail(`赞助商内置中转站的 Logo 不存在：sponsor/${p.logo}`)
    }
  }
}

rmSync(dst, { recursive: true, force: true })
mkdirSync(dst, { recursive: true })
cpSync(configPath, resolve(dst, 'config.json'))
const logos = resolve(src, 'logos')
if (existsSync(logos)) cpSync(logos, resolve(dst, 'logos'), { recursive: true })
console.log(`已复制赞助商配置到 ${dst}`)
