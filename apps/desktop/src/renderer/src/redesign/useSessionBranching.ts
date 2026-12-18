import { createElement, useEffect, useRef, useState } from 'react'
import { GitBranch } from 'lucide-react'
import type { ChatPrepareForkResult } from '../../../shared/chat-protocol'
import { useDialog } from '../components/DialogProvider'
import { useToast } from '../components/ToastProvider'
import { useI18n } from '../i18n/i18n'
import type { CtxEntry } from './ContextMenu'

const HINT_KEY = 'deva.fork.workspaceHint'
type Target = { menu: object; source: string; result: ChatPrepareForkResult }

/** 菜单对象标识一次右键。流式回复、列表刷新都不应让已打开的菜单指向更新的历史。 */
export function useSessionBranching(
  menu: object | null,
  source: string | undefined,
  onOpen: (id: string) => void,
  turn?: number
): CtxEntry[] {
  const { t } = useI18n()
  const dialog = useDialog()
  const toast = useToast()
  const [target, setTarget] = useState<Target>()
  const [pending, setPending] = useState(false)
  const creating = useRef(false)
  useEffect(() => {
    if (!menu || !source || source.startsWith('task-')) return
    let active = true
    void window.deva.chat.prepareFork({ sourceSessionId: source, targetTurnIndex: turn })
      .catch((): ChatPrepareForkResult => ({ ok: false, reason: 'unavailable' }))
      .then((result) => {
        if (active) setTarget({ menu, source, result })
      })
    return () => { active = false }
  }, [menu, source, turn])

  if (!source || !menu || source.startsWith('task-')) return []
  const result = target?.menu === menu && target.source === source ? target.result : undefined
  const error = result && !result.ok ? t(`cf.branch.errors.${result.reason}`) : undefined
  const label = turn !== undefined ? t('cf.branch.here')
    : result?.ok && result.previous ? t('cf.branch.previous') : t('cf.branch.all')

  const create = async (): Promise<void> => {
    if (!result?.ok || creating.current) return
    creating.current = true
    setPending(true)
    try {
      if (!localStorage.getItem(HINT_KEY)) {
        const confirmed = await dialog.confirm({
          title: label,
          message: t('cf.branch.shared'),
          confirmText: t('cf.branch.confirm')
        })
        if (!confirmed) return
        localStorage.setItem(HINT_KEY, '1')
      }
      const fork = await window.deva.chat.forkSession(result.request)
      if (fork.ok) onOpen(fork.sessionId)
      else toast.show({ title: t('cf.branch.failed'), message: t(`cf.branch.errors.${fork.reason}`), variant: 'error' })
    } catch {
      toast.show({ title: t('cf.branch.failed'), message: t('cf.branch.errors.save-failed'), variant: 'error' })
    } finally {
      creating.current = false
      setPending(false)
    }
  }
  return [{
    label: result && !result.ok && result.reason === 'empty' ? t('cf.branch.empty') : label,
    icon: createElement(GitBranch, { size: 14 }),
    disabled: !result?.ok || pending,
    title: error || t('cf.branch.shared'),
    onClick: () => void create()
  }]
}
