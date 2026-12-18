import { useState } from 'react'
import { ArrowLeft, GitBranch } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useChatState } from '../store/chat'
import { ContextMenu } from './ContextMenu'
import './session-branching.css'

/** 只展示直接关系。来源已移除时，子分支仍然是独立的普通对话。 */
export function SessionBranchControls({ onOpen }: { onOpen: (id: string) => void }): React.JSX.Element | null {
  const { sessions, currentSessionId } = useChatState()
  const { t } = useI18n()
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const current = sessions.find((s) => s.id === currentSessionId)
  const parent = sessions.find((s) => s.id === current?.branchParentId)
  const branches = sessions
    .filter((s) => s.branchParentId === currentSessionId && !s.archived)
    .sort((a, b) => a.createdAt - b.createdAt)
  const names = new Set(branches.map((s) => s.title))
  const numberBranches = names.size < branches.length
  if (!parent && !branches.length) return null
  return (
    <div className="cf-branches">
      {parent && (
        <button type="button" className="cf-branches__parent"
          title={`${t('cf.branch.back')} · ${parent.title || t('chat.untitled')}`}
          onClick={() => onOpen(parent.id)}>
          <ArrowLeft size={13} />
          <span>{parent.title || t('chat.untitled')}</span>
        </button>
      )}
      {branches.length > 0 && (
        <button type="button" title={t('cf.branch.children')} aria-haspopup="menu" aria-expanded={!!menu}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            setMenu({ x: rect.left, y: rect.bottom + 4 })
          }}>
          <GitBranch size={14} />{branches.length}
        </button>
      )}
      {menu && branches.length > 0 && (
        <ContextMenu {...menu} onClose={() => setMenu(null)}
          items={[
            { kind: 'section', label: t('cf.branch.children') },
            ...branches.map((s, index) => ({
              label: (numberBranches ? `#${index + 1} · ` : '') + (s.title || t('chat.untitled')),
              title: new Date(s.createdAt).toLocaleString(),
              icon: <GitBranch size={13} />,
              onClick: () => onOpen(s.id)
            }))
          ]} />
      )}
    </div>
  )
}
