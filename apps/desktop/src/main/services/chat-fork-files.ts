import { constants } from 'node:fs'
import { copyFile, lstat, mkdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { StoredSession } from './chat-store'
import { toolResultsDir } from './tool-results'

/** 仅认工具回灌里的本会话结果路径。用户正文、工作区交付文件和后续轮次均不碰。 */
export async function copyForkResults(sourceId: string, fork: StoredSession): Promise<void> {
  const from = toolResultsDir(sourceId)
  const to = toolResultsDir(fork.id)
  const names = new Set<string>()
  const prefixes = new Set([from + sep, (from + sep).replaceAll('\\', '/')])
  for (const message of fork.messages) {
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type !== 'tool_result') continue
      for (const prefix of prefixes) {
        if (!part.content.includes(prefix)) continue
        const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const pattern = new RegExp(escaped + '([a-zA-Z0-9_-]+\\.txt)(?![a-zA-Z0-9_/\\\\-])', 'g')
        part.content = part.content.replace(pattern, (_, name: string) => {
          names.add(name)
          return join(to, name)
        })
      }
    }
  }
  if (!names.size) return
  if (!(await lstat(from)).isDirectory()) throw new Error('工具结果目录不可用')
  await mkdir(to)
  for (const name of names) {
    const path = join(from, name)
    if (!(await lstat(path)).isFile()) throw new Error('工具结果不可用')
    await copyFile(path, join(to, name), constants.COPYFILE_EXCL)
  }
}
