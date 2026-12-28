/**
 * 「清空上下文」按钮：放在上下文卡片（ContextRing）里。
 *
 * 清空 = 在记录末尾插一条边界标记（不删消息）：之后模型看不到这之前的任何内容，就像新开的对话；
 * 旧消息仍留在对话里可往回翻，分隔线上还能「撤销清空」或「从此处分支」（见 ClearNotice）。
 * 回合进行中不可清空（此刻的模型视图正被 Agent 循环使用）。
 */
import { useDialog } from '../components/DialogProvider'
import { useChatActions, useChatState, useChatStream } from '../store/chat'
import { useI18n } from '../i18n/i18n'
import { canStartNewContext } from './ClearNotice'

export function ClearContextButton(): React.JSX.Element {
  const { t } = useI18n()
  const dialog = useDialog()
  const { clearContext } = useChatActions()
  const { sessionStates, currentSessionId } = useChatState()
  const { messages } = useChatStream()
  const busy = sessionStates[currentSessionId]?.streaming === true
  const canStart = canStartNewContext(messages)
  const disabled = busy || !canStart
  const onClick = async (): Promise<void> => {
    const ok = await dialog.confirm({
      title: t('chat.panel.clearContext'),
      message: t('chat.panel.clearConfirm'),
      confirmText: t('chat.panel.clearOk'),
      variant: 'danger'
    })
    if (ok) void clearContext()
  }
  return (
    <div className="cf-mp__clear">
      <button
        className="cf-mp__clear-btn"
        type="button"
        disabled={disabled}
        title={busy ? t('chat.panel.clearBusy') : !canStart ? t('chat.panel.clearNoContent') : undefined}
        onClick={() => void onClick()}
      >
        {t('chat.panel.clearContext')}
      </button>
    </div>
  )
}
