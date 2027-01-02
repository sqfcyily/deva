import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  Plus,
  Eye,
  EyeOff,
  ExternalLink,
  Trash2,
  Check,
  X,
  ShieldCheck,
  Loader2,
  RotateCcw,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Pencil,
  Wrench,
  Star
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useModels } from '../../store/models'
import { useDialog } from '../../components/DialogProvider'
import { Select } from '../../components/Select'
import {
  seedProviders,
  providerPresets,
  type ProviderAdapter,
  type ProviderPurpose
} from '../../mock/models'
import { Switch } from './Switch'
import { ModelDetail } from './ModelDetail'
import { ProviderAdvanced } from './ProviderAdvanced'

/**
 * 模型设置页（设置 › 模型）。钻取式（主从抽屉）导航：列表态只列服务商，点进去为配置详情 + 返回；
 * 详情里每个模型再可点「编辑」进模型详情页（显示名 / 上下文窗口 / 最大输出长度，见 ModelDetail）。
 * 同一时刻单列，避免把设置弹框撑宽。
 * 支持官方与自定义（OpenAI / Anthropic 兼容）服务：配置密钥 / 协议 / 地址 / 模型清单，设默认模型，
 * 并可从服务端拉取模型清单辅助添加（支持手动输入与匹配选择）。
 */

type FetchStatus = 'idle' | 'loading' | 'done' | 'error'

/** 把服务商主题色透传给 CSS（--provider-accent）；未配置时不设，CSS 回落默认强调色。 */
function accentStyle(accent?: string): CSSProperties | undefined {
  return accent ? ({ '--provider-accent': accent } as CSSProperties) : undefined
}

export function ModelSettings(): React.JSX.Element {
  const { t, locale } = useI18n()
  const dialog = useDialog()
  const {
    providers,
    selectedProviderId,
    selectedProvider,
    selectProvider,
    updateProvider,
    toggleModel,
    updateModel,
    addModel,
    addModels,
    removeModel,
    addCustomProvider,
    applyPreset,
    removeProvider,
    checkProviderModels,
    hasKey,
    setApiKey,
    secretsAvailable
  } = useModels()

  // 钻取导航：'list' 浏览服务商列表，'detail' 编辑单个服务商，'model' 编辑该服务商下的单个模型，
  // 'advanced' 该服务商的高级设置（自定义请求头等非常用项）
  const [view, setView] = useState<'list' | 'detail' | 'model' | 'advanced'>('list')
  const [editingModelId, setEditingModelId] = useState<string | null>(null)
  const [showKey, setShowKey] = useState(false)
  const [addingModel, setAddingModel] = useState(false)
  const [newModelId, setNewModelId] = useState('')
  // 从服务端清单多选待添加的模型 id 集合（未落盘的选择态）
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [keyDraft, setKeyDraft] = useState('')
  // 密钥自动保存的状态指示（替代原「保存」按钮的反馈）
  const [keySaveState, setKeySaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  // 输入防抖计时器：边打字边落盘，失焦/回车时立即冲刷
  const keyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const nameInputRef = useRef<HTMLInputElement>(null)
  // 「供应商」下拉的当前选择（仅自定义详情用；套用官方预置的便捷入口，不持久化）
  const [presetSel, setPresetSel] = useState('')
  const [fetchState, setFetchState] = useState<{ status: FetchStatus; list: string[] }>({
    status: 'idle',
    list: []
  })
  // 令牌：切换服务商或重新拉取时作废在途的旧请求，避免结果错配
  const fetchTokenRef = useRef(0)
  // 核对上游模型清单的结果（手动触发，不自动跑：每次都会打一次网络请求，且清单接口不一定可靠）
  const [checkState, setCheckState] = useState<{
    status: 'idle' | 'checking' | 'done' | 'fail'
    text?: string
  }>({ status: 'idle' })

  // 切换服务商：清空各类草稿与瞬态结果（避免跨服务商残留）
  useEffect(() => {
    clearKeyTimer() // 作废上一服务商的在途自动保存
    setKeyDraft('')
    setKeySaveState('idle')
    setShowKey(false)
    setAddingModel(false)
    setNewModelId('')
    setSelectedIds(new Set())
    setNameDraft(selectedProvider?.name ?? '')
    setPresetSel('')
    setFetchState({ status: 'idle', list: [] })
    fetchTokenRef.current++
  }, [selectedProviderId]) // eslint-disable-line react-hooks/exhaustive-deps

  // 卸载时清理防抖计时器，避免泄漏与卸载后 setState
  useEffect(() => () => clearKeyTimer(), [])

  // 正在编辑的模型；被删 / 换了服务商则为 undefined，渲染回落到服务商详情。
  const editingModel = selectedProvider?.models.find((mm) => mm.id === editingModelId)

  const seedHost = useMemo(
    () => seedProviders.find((p) => p.id === selectedProviderId)?.apiHost,
    [selectedProviderId]
  )

  const suggestions = useMemo(() => {
    if (fetchState.status !== 'done') return []
    const existing = new Set(selectedProvider?.models.map((mm) => mm.id))
    const q = newModelId.trim().toLowerCase()
    return fetchState.list
      .filter((id) => !existing.has(id))
      .filter((id) => !q || id.toLowerCase().includes(q))
      .slice(0, 60)
  }, [fetchState, newModelId, selectedProvider])

  // 列表只呈现「在用」的服务商：已启用 / 已配密钥，以及全部自定义（用户自建，恒显以免新建后走丢）。
  // 其余官方对话预置藏进编辑页的「供应商」下拉。
  // 决策模型（purpose==='decision'）当前整体隐藏：不进列表、也无新建入口，详情页因而不可达
  //（view 每次挂载都从 'list' 起，不存在被持久化的选中项直接落进决策详情的情况）。
  // 主进程运行时（services/decision.ts）与本文件的决策分支一并保留，
  // 恢复时改回此处过滤 + 右上角「新增」按钮即可。
  // 赞助商内置中转站不在列表里预先展示，仅在添加服务商时的「供应商」下拉里提供；
  // 套用后成为普通自定义服务商并置顶，可像其他服务商一样删除。
  const visibleProviders = providers
    .filter((p) => (p.purpose ?? 'llm') === 'llm' && (p.enabled || hasKey(p.id) || p.kind === 'custom'))
    .sort((a, b) => Number(!!b.sponsor) - Number(!!a.sponsor))
  // 自定义服务商的「供应商」预设下拉：赞助商内置中转站同样排最前（按配置顺序）。
  // 只取官方赞助商预置：自定义服务商套用赞助商预置后会带上 sponsor 标记，不能把它自己也列进下拉。
  const presetChoices = useMemo(() => {
    const sponsors = providers.filter((p) => p.kind === 'official' && p.sponsor)
    return sponsors.length ? [...sponsors, ...providerPresets] : providerPresets
  }, [providers])

  const renderProviderRow = (p: (typeof providers)[number]): React.JSX.Element => {
    const isDecision = p.purpose === 'decision'
    return (
      <button
        key={p.id}
        className={`provider-row${p.sponsor ? ' is-sponsor' : ''}`}
        style={accentStyle(p.accent)}
        onClick={() => openProvider(p.id)}
      >
        {p.sponsor ? (
          p.sponsor.logo ? (
            <img className="provider-row__logo" src={p.sponsor.logo} alt="" />
          ) : (
            <span className="provider-row__logo" style={{ background: p.accent }}>
              <Cloud size={14} aria-hidden="true" />
            </span>
          )
        ) : (
          <span
            className={`provider-row__dot${p.enabled ? ' is-on' : ''}`}
            title={p.enabled ? t('models.enabled') : t('models.disabled')}
          />
        )}
        <span className="provider-row__main">
          <span className="provider-row__name">
            <span className="provider-row__name-text">{p.name}</span>
            {p.sponsor && (
              <span className="tag-sponsor">
                <Star size={10} fill="currentColor" aria-hidden="true" />
                {p.sponsor.badge}
              </span>
            )}
            {/* 对话模型是常态不加标签；决策模型标出用途 */}
            {isDecision && <span className="tag tag--decision">{t('models.tagDecision')}</span>}
          </span>
          <span className="provider-row__sub">
            {p.sponsor
              ? [
                  t('models.sponsorBuiltin'),
                  ...(hasKey(p.id) ? [t('models.sponsorConfigured')] : []),
                  t('models.modelCount').replace('{count}', String(p.models.length))
                ].join(' · ')
              : isDecision
                ? t('models.rowThreshold').replace('{n}', String(p.threshold ?? 0.6))
                : t('models.modelCount').replace('{count}', String(p.models.length))}
          </span>
        </span>
        <span className="provider-row__aside">
          {p.sponsor && (
            <span
              className={`provider-row__dot${p.enabled ? ' is-on' : ''}`}
              title={p.enabled ? t('models.enabled') : t('models.disabled')}
            />
          )}
          {p.enabled && !hasKey(p.id) && <AlertTriangle className="provider-row__warn" size={14} />}
          <ChevronRight size={16} />
        </span>
      </button>
    )
  }

  // 编辑页「供应商」下拉：选官方预置即一键套用到当前（自定义）服务商。
  // 已有模型时先确认（避免覆盖用户既有清单）；套用后同步名称输入草稿。
  const onPickPreset = async (presetId: string): Promise<void> => {
    if (!selectedProvider) return
    const preset = presetChoices.find((p) => p.id === presetId)
    if (!preset) {
      setPresetSel('')
      return
    }
    if (selectedProvider.models.length > 0) {
      const ok = await dialog.confirm({
        title: preset.name,
        message: t('models.applyPresetConfirm'),
        confirmText: t('common.confirm')
      })
      if (!ok) {
        setPresetSel('')
        return
      }
    }
    applyPreset(selectedProvider.id, preset)
    setNameDraft(preset.name)
    setPresetSel(preset.id)
  }

  const commitName = (): void => {
    if (!selectedProvider) return
    const v = nameDraft.trim()
    const next = v || t('models.newProviderName')
    if (next !== selectedProvider.name) updateProvider(selectedProvider.id, { name: next })
    if (!v) setNameDraft(next)
  }

  const onDeleteProvider = async (): Promise<void> => {
    if (!selectedProvider) return
    const ok = await dialog.confirm({
      title: selectedProvider.name,
      message: t('models.deleteProviderConfirm'),
      confirmText: t('common.delete'),
      variant: 'danger'
    })
    if (ok) {
      removeProvider(selectedProvider.id)
      setView('list') // 删除后退回列表
    }
  }

  // 点击列表项：选中并钻入详情
  const openProvider = (id: string): void => {
    selectProvider(id)
    setView('detail')
  }

  // 模型行「编辑」：钻入模型详情页
  const openModel = (id: string): void => {
    setEditingModelId(id)
    setView('model')
  }

  // 新建自定义服务商后直接进入其详情编辑（addCustomProvider 已把它设为选中项）。
  // purpose 决定新建的是对话模型还是决策模型；决策模型隐藏期间只会以 'llm' 调用。
  const onAddProvider = (purpose: ProviderPurpose): void => {
    addCustomProvider(
      purpose === 'decision' ? t('models.newDecisionName') : t('models.newProviderName'),
      purpose
    )
    setView('detail')
  }

  const resetHost = (): void => {
    if (selectedProvider && seedHost) updateProvider(selectedProvider.id, { apiHost: seedHost })
  }

  const onHostBlur = (): void => {
    if (!selectedProvider) return
    const v = selectedProvider.apiHost.trim().replace(/\/+$/, '')
    if (v !== selectedProvider.apiHost) updateProvider(selectedProvider.id, { apiHost: v })
  }

  /**
   * 核对上游模型清单，给清单里没有的模型打标记。
   *
   * 用 setState 的 status 呈现四种结果——尤其是「核对失败」要说得具体，
   * 否则用户会以为自己的模型全下线了，转头去删。所以每种失败都给不同文案。
   */
  const runCheckModels = async (): Promise<void> => {
    if (!selectedProvider) return
    setCheckState({ status: 'checking' })
    const res = await checkProviderModels(selectedProvider.id)
    if (!res.ok) {
      const key =
        res.reason === 'auth'
          ? 'models.checkFailAuth'
          : res.reason === 'network'
            ? 'models.checkFailNetwork'
            : res.reason === 'empty'
              ? 'models.checkFailEmpty'
              : 'models.checkFailUnsupported'
      setCheckState({ status: 'fail', text: t(key) })
      return
    }
    if (res.missing.length === 0 && res.restored.length === 0) {
      setCheckState({ status: 'done', text: t('models.checkAllPresent') })
      return
    }
    const parts: string[] = []
    if (res.missing.length > 0)
      parts.push(t('models.checkMissing').replace('{n}', String(res.missing.length)))
    if (res.restored.length > 0)
      parts.push(t('models.checkRestored').replace('{n}', String(res.restored.length)))
    setCheckState({ status: 'done', text: parts.join('，') })
  }

  const startAddModel = (): void => {
    setAddingModel(true)
    setNewModelId('')
    setSelectedIds(new Set())
    if (!selectedProvider) return
    const token = ++fetchTokenRef.current
    setFetchState({ status: 'loading', list: [] })
    window.deva.provider
      .listModels({
        // 仅对话模型可拉取清单；决策模型无「模型清单」，不会走到此处。
        adapter: selectedProvider.adapter as 'anthropic' | 'openai' | 'responses',
        providerId: selectedProvider.id,
        baseURL: selectedProvider.apiHost
      })
      .then((r) => {
        if (token !== fetchTokenRef.current) return
        if (r.ok && r.models) setFetchState({ status: 'done', list: r.models })
        else setFetchState({ status: 'error', list: [] })
      })
      .catch(() => {
        if (token === fetchTokenRef.current) setFetchState({ status: 'error', list: [] })
      })
  }

  const closeAddModel = (): void => {
    setAddingModel(false)
    setNewModelId('')
    setSelectedIds(new Set())
  }

  const confirmAddModel = (explicitId?: string): void => {
    const id = (explicitId ?? newModelId).trim()
    if (id && selectedProvider) addModel(selectedProvider.id, id)
    closeAddModel()
  }

  // 切换某个候选模型的选择态（多选，不关闭面板）
  const toggleSel = (id: string): void =>
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  // 当前筛选出的候选是否已全选（空列表视为未全选）
  const allFilteredSelected =
    suggestions.length > 0 && suggestions.every((id) => selectedIds.has(id))

  // 全选 / 清空：仅作用于当前筛选出的候选
  const toggleSelectAll = (): void =>
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allFilteredSelected) suggestions.forEach((id) => next.delete(id))
      else suggestions.forEach((id) => next.add(id))
      return next
    })

  // 确认添加：有勾选则批量添加所选，否则回退到「手动输入的单个 id」
  const confirmAdd = (): void => {
    if (selectedIds.size > 0) {
      if (selectedProvider) addModels(selectedProvider.id, [...selectedIds])
      closeAddModel()
      return
    }
    confirmAddModel()
  }

  function clearKeyTimer(): void {
    if (keyTimerRef.current) {
      clearTimeout(keyTimerRef.current)
      keyTimerRef.current = null
    }
  }

  // 真正落盘：仅保存非空草稿（清空交由「清除」按钮，避免误删已配置密钥）。
  // 不清空 keyDraft（自动保存要边打字边存，清空会打断输入）；切换服务商时才清。
  const doSaveKey = async (providerId: string, value: string): Promise<void> => {
    const key = value.trim()
    if (!key) return
    setKeySaveState('saving')
    const res = await setApiKey(providerId, key)
    setKeySaveState(res.ok ? 'saved' : 'idle')
  }

  // 输入变化：更新草稿并防抖自动保存（~600ms）
  const onKeyChange = (providerId: string, value: string): void => {
    setKeyDraft(value)
    setKeySaveState('idle')
    clearKeyTimer()
    if (!value.trim()) return
    keyTimerRef.current = setTimeout(() => {
      keyTimerRef.current = null
      void doSaveKey(providerId, value)
    }, 600)
  }

  // 立即冲刷在途保存（失焦 / 回车 / 测试前调用）
  const flushKey = async (providerId: string): Promise<void> => {
    clearKeyTimer()
    await doSaveKey(providerId, keyDraft)
  }

  return (
    <div className="models">
      {view === 'model' && selectedProvider && editingModel ? (
        <ModelDetail
          key={`${selectedProvider.id}:${editingModel.id}`}
          provider={selectedProvider}
          model={editingModel}
          onBack={() => setView('detail')}
          onUpdate={(patch) => updateModel(selectedProvider.id, editingModel.id, patch)}
        />
      ) : view === 'advanced' && selectedProvider ? (
        <ProviderAdvanced
          key={selectedProvider.id}
          provider={selectedProvider}
          onBack={() => setView('detail')}
          onUpdate={(patch) => updateProvider(selectedProvider.id, patch)}
        />
      ) : view === 'list' || !selectedProvider ? (
        /* 列表态：扁平行列表，与通用/扩展页同构；右上角图标按钮新增服务商 */
        <>
          <div className="models__head">
            <h2 className="models__title">{t('models.providers')}</h2>
            {/* 决策模型隐藏期间「新增」只剩一种结果，故去掉浮动菜单，点按直接新建对话模型 */}
            <div className="models__addwrap">
              <button
                className="models__add-btn"
                title={t('models.addProvider')}
                aria-label={t('models.addProvider')}
                onClick={() => onAddProvider('llm')}
              >
                <Plus size={16} />
              </button>
            </div>
          </div>
          <div className="models__rows">
            {visibleProviders.length === 0 ? (
              <div className="model-list__empty">{t('models.noProvidersYet')}</div>
            ) : (
              visibleProviders.map(renderProviderRow)
            )}
          </div>
        </>
      ) : (
        /* 详情态：编辑单个服务商，顶部工具条「返回 + 删除/启用」同一行 */
        <section
          className="provider-detail"
          key={selectedProvider.id}
          style={accentStyle(selectedProvider.accent)}
        >
          <div className="provider-detail__topbar">
            <button className="provider-detail__back" onClick={() => setView('list')}>
              <ChevronLeft size={16} />
              {t('common.back')}
            </button>
            <div className="provider-detail__spacer" />
            {/* 高级设置（自定义请求头等非常用项）：只放一个入口图标，点开钻入子页。
                仅对话模型：决策模型不经 providerHeaders */}
            {selectedProvider.purpose !== 'decision' && (
              <button
                className="icon-btn"
                title={t('models.advanced')}
                aria-label={t('models.advanced')}
                onClick={() => setView('advanced')}
              >
                <Wrench size={15} />
              </button>
            )}
            {/* 官方服务商同样可删（恢复为初始状态，见 store/models.tsx removeProvider） */}
            <button
              className="icon-btn provider-detail__del"
              title={t('models.deleteProvider')}
              onClick={() => void onDeleteProvider()}
            >
              <Trash2 size={15} />
            </button>
            <span className="provider-detail__enable">{t('models.enableProvider')}</span>
            <Switch
              checked={selectedProvider.enabled}
              onChange={(v) => updateProvider(selectedProvider.id, { enabled: v })}
            />
          </div>
          <header className="provider-detail__head">
            {selectedProvider.kind === 'custom' ? (
              // 名称就地可改：常驻铅笔图标提示可编辑（点名称或铅笔都进入编辑），悬停显边框。
              <span className="provider-detail__name-edit">
                <input
                  ref={nameInputRef}
                  className="provider-detail__name-input"
                  size={1}
                  value={nameDraft}
                  title={t('models.renameHint')}
                  placeholder={t('models.providerNamePlaceholder')}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onBlur={commitName}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                  }}
                />
                <button
                  type="button"
                  className="icon-btn provider-detail__name-pen"
                  title={t('models.renameHint')}
                  aria-label={t('models.renameHint')}
                  onClick={() => {
                    nameInputRef.current?.focus()
                    nameInputRef.current?.select()
                  }}
                >
                  <Pencil size={14} />
                </button>
              </span>
            ) : (
              <h2 className="provider-detail__name">{selectedProvider.name}</h2>
            )}
            {selectedProvider.sponsor && (
              <span className="tag-sponsor">
                <Star size={10} fill="currentColor" aria-hidden="true" />
                {selectedProvider.sponsor.badge}
              </span>
            )}
            {/* 用途标签：只标决策模型（与列表行一致） */}
            {selectedProvider.purpose === 'decision' && (
              <span className="tag tag--decision">{t('models.tagDecision')}</span>
            )}
          </header>

          {/* 已启用但未配置密钥 → 提醒（本地 Ollama 之类可无钥，此处仅作提示不阻断） */}
          {selectedProvider.enabled && !hasKey(selectedProvider.id) && (
            <div className="provider-warn">
              <AlertTriangle size={13} />
              {t('models.keyMissingWarn')}
            </div>
          )}

          {/* 核对上游模型清单：只做提醒，不删模型。手动触发——每次是一次网络请求，清单接口也不一定靠得住。 */}
          {selectedProvider.purpose !== 'decision' && (
            <div className="provider-check">
              <button
                type="button"
                className="provider-check__btn"
                disabled={checkState.status === 'checking'}
                onClick={() => void runCheckModels()}
              >
                {checkState.status === 'checking'
                  ? t('models.checkModelsRunning')
                  : t('models.checkModels')}
              </button>
              {checkState.text && (
                <span
                  className={`provider-check__text${checkState.status === 'fail' ? ' is-fail' : ''}`}
                >
                  {checkState.text}
                </span>
              )}
            </div>
          )}

          {/* 供应商快速选择（仅自定义对话模型）：选官方预置一键套用地址/协议/模型清单。
              决策模型无 LLM 预置，故不显示。 */}
          {selectedProvider.kind === 'custom' && selectedProvider.purpose !== 'decision' && (
            <div className="field">
              <label className="field__label">{t('models.selectProvider')}</label>
              <div className="field__control">
                <Select
                  aria-label={t('models.selectProvider')}
                  value={presetSel}
                  onChange={(id) => void onPickPreset(id)}
                  items={[
                    {
                      value: '',
                      label: t('models.presetCustomOption'),
                      lead: (
                        <span className="select-icon">
                          <Wrench size={13} />
                        </span>
                      )
                    },
                    { separator: true },
                    ...presetChoices.map((p) => ({
                      value: p.id,
                      label: p.name,
                      ...(p.sponsor
                        ? {
                            badge: (
                              <span className="tag-sponsor" style={accentStyle(p.accent)}>
                                <Star size={10} fill="currentColor" aria-hidden="true" />
                                {p.sponsor.badge}
                              </span>
                            )
                          }
                        : {}),
                      lead: <span className="select-dot" style={{ background: p.accent }} />
                    }))
                  ]}
                />
              </div>
            </div>
          )}

          {/* 协议（仅自定义对话模型可切换；决策模型协议固定为 jev，不暴露选择） */}
          {selectedProvider.kind === 'custom' && selectedProvider.purpose !== 'decision' && (
            <div className="field">
              <label className="field__label">{t('models.adapter')}</label>
              <div className="field__control">
                <Select<ProviderAdapter>
                  aria-label={t('models.adapter')}
                  value={selectedProvider.adapter}
                  onChange={(adapter) => updateProvider(selectedProvider.id, { adapter })}
                  items={[
                    { value: 'openai', label: t('models.adapterOpenAI'), sub: t('models.adapterSub.openai') },
                    { value: 'responses', label: t('models.adapterResponses'), sub: t('models.adapterSub.responses') },
                    { value: 'anthropic', label: t('models.adapterAnthropic'), sub: t('models.adapterSub.anthropic') }
                  ]}
                />
              </div>
            </div>
          )}

          {/* API 密钥（安全存储：只写不回显） */}
          <div className="field">
            <label className="field__label">
              {t('models.apiKey')}
              {keySaveState === 'saving' ? (
                <span className="key-status">{t('models.keySaving')}</span>
              ) : keySaveState === 'saved' ? (
                <span className="key-status">
                  <ShieldCheck size={12} />
                  {t('models.keySaved')}
                </span>
              ) : hasKey(selectedProvider.id) ? (
                <span className="key-status">
                  <ShieldCheck size={12} />
                  {t('models.keyConfigured')}
                </span>
              ) : null}
            </label>
            <div className="field__control">
              {/* 眼睛按钮内嵌输入框右侧 */}
              <div className="input-affix">
                <input
                  className="input input--affix-r"
                  type={showKey ? 'text' : 'password'}
                  placeholder={
                    hasKey(selectedProvider.id)
                      ? t('models.keyReplaceHint')
                      : t('models.apiKeyPlaceholder')
                  }
                  value={keyDraft}
                  disabled={!secretsAvailable}
                  onChange={(e) => onKeyChange(selectedProvider.id, e.target.value)}
                  onBlur={() => void flushKey(selectedProvider.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void flushKey(selectedProvider.id)
                  }}
                />
                <button
                  className="input-affix__btn"
                  title={showKey ? 'hide' : 'show'}
                  onClick={() => setShowKey((v) => !v)}
                >
                  {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>
            {!secretsAvailable && <div className="field__warn">{t('models.secretsUnavailable')}</div>}
            {selectedProvider.docUrl && (
              <a className="field__hint-link" href={selectedProvider.docUrl} target="_blank" rel="noreferrer">
                {t('models.getKey')}
                <ExternalLink size={11} />
              </a>
            )}
          </div>

          {/* API 地址 */}
          <div className="field">
            <label className="field__label">{t('models.apiHost')}</label>
            <div className="field__control">
              <input
                className="input"
                type="text"
                value={selectedProvider.apiHost}
                onChange={(e) => updateProvider(selectedProvider.id, { apiHost: e.target.value })}
                onBlur={onHostBlur}
              />
              {seedHost && selectedProvider.apiHost !== seedHost && (
                <button className="icon-btn" title={t('models.resetHost')} onClick={resetHost}>
                  <RotateCcw size={14} />
                </button>
              )}
            </div>
          </div>

          {/* 触发置信度阈值（仅决策模型）：发起动作的默认置信度门槛 [0,1] */}
          {selectedProvider.purpose === 'decision' && (
            <div className="field">
              <label className="field__label">{t('models.threshold')}</label>
              <div className="field__control">
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  value={selectedProvider.threshold ?? 0.6}
                  onChange={(e) => {
                    const n = Number(e.target.value)
                    updateProvider(selectedProvider.id, {
                      threshold: Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.6
                    })
                  }}
                />
              </div>
              <p className="field__note">{t('models.thresholdHint')}</p>
            </div>
          )}

          {/* 模型清单（仅对话模型：决策模型无「模型清单」概念） */}
          {selectedProvider.purpose !== 'decision' && (
          <div className="field">
            <div className="field__row-between">
              <label className="field__label">{t('models.modelList')}</label>
              {!addingModel && (
                <button className="btn btn--ghost btn--sm" onClick={startAddModel}>
                  <Plus size={14} />
                  {t('models.addModel')}
                </button>
              )}
            </div>

            {addingModel && (
              <div className="model-combo">
                <div className="model-add">
                  <input
                    className="input"
                    autoFocus
                    placeholder={t('models.pickOrType')}
                    value={newModelId}
                    onChange={(e) => setNewModelId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') confirmAdd()
                      if (e.key === 'Escape') closeAddModel()
                    }}
                  />
                  <button
                    className="btn btn--primary btn--sm"
                    disabled={selectedIds.size === 0 && !newModelId.trim()}
                    onClick={confirmAdd}
                  >
                    <Check size={14} />
                    {selectedIds.size > 0
                      ? t('models.addSelected').replace('{count}', String(selectedIds.size))
                      : t('models.add')}
                  </button>
                  <button className="btn btn--ghost btn--sm" onClick={closeAddModel}>
                    <X size={14} />
                  </button>
                </div>

                {fetchState.status === 'loading' && (
                  <div className="model-combo__hint">
                    <Loader2 size={13} className="icon-spin" />
                    {t('models.fetchingModels')}
                  </div>
                )}
                {fetchState.status === 'error' && (
                  <div className="model-combo__hint">{t('models.fetchModelsFail')}</div>
                )}
                {fetchState.status === 'done' && suggestions.length > 0 && (
                  <>
                    <div className="model-combo__bar">
                      <span className="model-combo__count">
                        {t('models.selectedCount').replace('{count}', String(selectedIds.size))}
                      </span>
                      <div className="model-combo__spacer" />
                      <button
                        className="model-combo__link"
                        onMouseDown={(e) => {
                          e.preventDefault()
                          toggleSelectAll()
                        }}
                      >
                        {allFilteredSelected ? t('models.clearSelection') : t('models.selectAll')}
                      </button>
                    </div>
                    <div className="model-combo__panel">
                      {suggestions.map((id) => {
                        const on = selectedIds.has(id)
                        return (
                          <button
                            key={id}
                            className={`model-combo__opt${on ? ' is-selected' : ''}`}
                            onMouseDown={(e) => {
                              // onMouseDown 先于 input blur，避免点击丢失焦点
                              e.preventDefault()
                              toggleSel(id)
                            }}
                          >
                            <span className="model-combo__check">{on && <Check size={13} />}</span>
                            <span className="model-combo__opt-id">{id}</span>
                          </button>
                        )
                      })}
                    </div>
                  </>
                )}
              </div>
            )}

            <div className="model-list">
              {selectedProvider.models.length === 0 && !addingModel && (
                <div className="model-list__empty">{t('models.noModels')}</div>
              )}
              {selectedProvider.models.map((mo) => (
                <div key={mo.id} className="model-row">
                  <span className="model-row__name">{mo.name}</span>
                  {mo.name !== mo.id && <span className="model-row__id">{mo.id}</span>}
                  {mo.tags?.map((tg) => (
                    <span key={tg} className="model-tag">
                      {tg}
                    </span>
                  ))}
                  {/* 失效提醒：上次核对上游清单时没找到它。只是提示，模型照旧可用，也不自动删除。 */}
                  {mo.missingAt !== undefined && (
                    <span
                      className="model-row__missing"
                      title={t('models.modelMissingHint').replace(
                        '{when}',
                        new Date(mo.missingAt).toLocaleDateString(
                          locale === 'zh-CN' ? 'zh-CN' : 'en-US'
                        )
                      )}
                    >
                      <AlertTriangle size={13} />
                      {t('models.modelMissing')}
                    </span>
                  )}
                  <div className="model-row__spacer" />
                  <button
                    className="icon-btn model-row__act"
                    title={t('models.editModel')}
                    aria-label={t('models.editModel')}
                    onClick={() => openModel(mo.id)}
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    className="icon-btn model-row__act"
                    title={t('models.remove')}
                    onClick={() => removeModel(selectedProvider.id, mo.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                  <Switch
                    checked={mo.enabled}
                    onChange={() => toggleModel(selectedProvider.id, mo.id)}
                  />
                </div>
              ))}
            </div>
          </div>
          )}
        </section>
      )}
    </div>
  )
}
