import { useCallback, useEffect, useState } from 'react'
import { Plus, Puzzle, Trash2, Upload } from 'lucide-react'
import type { SkillRecord, SkillUpsertInput } from '../../../preload'
import { useI18n } from '../i18n/i18n'
import { useDialog } from '../components/DialogProvider'
import { useToast } from '../components/ToastProvider'
import { Switch } from '../features/settings/Switch'
import './role-skills.css'

const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)

/**
 * 拉取并订阅某个角色的专属技能列表（独立于全局技能，仅该角色可读）。
 * 同时供角色资料页「专属技能」标签与聊天输入框 `/` 联想复用。
 */
export function usePersonaSkills(personaId: string | undefined): {
  skills: SkillRecord[]
  refresh: () => void
  setSkills: React.Dispatch<React.SetStateAction<SkillRecord[]>>
} {
  const [skills, setSkills] = useState<SkillRecord[]>([])

  const refresh = useCallback((): void => {
    if (!personaId) {
      setSkills([])
      return
    }
    void window.deva?.personaSkills
      ?.list(personaId)
      .then((list) => setSkills(list ?? []))
      .catch(() => {})
  }, [personaId])

  useEffect(() => {
    if (!personaId) {
      setSkills([])
      return
    }
    let alive = true
    void window.deva?.personaSkills
      ?.list(personaId)
      .then((list) => {
        if (alive) setSkills(list ?? [])
      })
      .catch(() => {
        if (alive) setSkills([])
      })
    const off = window.deva?.personaSkills?.onChanged?.((payload) => {
      if (!alive) return
      if (payload.personaId === personaId) {
        setSkills(payload.skills)
      } else if (payload.personaId === null) {
        void window.deva?.personaSkills
          ?.list(personaId)
          .then((list) => {
            if (alive) setSkills(list ?? [])
          })
          .catch(() => {})
      }
    })
    return () => {
      alive = false
      off?.()
    }
  }, [personaId])

  return { skills, refresh, setSkills }
}

function importErrKey(code: string): string {
  switch (code) {
    case 'missing-name':
      return 'extensions.importErrMissingName'
    case 'no-skill-md':
      return 'extensions.importErrNoSkillMd'
    case 'unsafe-path':
      return 'extensions.importErrUnsafe'
    case 'too-large':
    case 'too-many-files':
      return 'extensions.importErrTooLarge'
    default:
      return 'extensions.importErrGeneric'
  }
}

type ModalMode = { mode: 'create' } | { mode: 'edit'; skill: SkillRecord }

/**
 * 角色资料页的「专属技能」标签页：新建、导入、启停、编辑与删除仅属于该角色的技能。
 */
export function RoleSkillsTab({
  personaId,
  skills,
  setSkills,
  refresh
}: {
  personaId: string
  skills: SkillRecord[]
  setSkills: React.Dispatch<React.SetStateAction<SkillRecord[]>>
  refresh: () => void
}): React.JSX.Element {
  const { t, locale } = useI18n()
  const dialog = useDialog()
  const toast = useToast()
  const [modal, setModal] = useState<ModalMode | null>(null)

  const onToggle = (skill: SkillRecord): void => {
    const next = !skill.enabled
    setSkills((list) => list.map((s) => (s.id === skill.id ? { ...s, enabled: next } : s)))
    void window.deva?.personaSkills?.setEnabled(personaId, skill.id, next).catch(() => refresh())
  }

  const onImport = (): void => {
    void (async () => {
      const res = await window.deva?.personaSkills?.import(personaId)
      if (!res) return
      if (res.ok) {
        refresh()
        toast.show({
          variant: 'success',
          message:
            locale === 'en'
              ? `Imported exclusive skill "${res.name ?? ''}"`
              : `已导入专属技能「${res.name ?? ''}」`
        })
        return
      }
      if (res.error === 'cancelled') return
      await dialog.confirm({
        title: t('extensions.importFailed'),
        message: t(importErrKey(res.error ?? 'import-failed')),
        confirmText: t('common.confirm'),
        cancelText: t('common.close')
      })
    })()
  }

  return (
    <>
      <div className="cf-rskills__bar">
        <button
          type="button"
          className="cf-rskills__btn is-primary"
          onClick={() => setModal({ mode: 'create' })}
        >
          <Plus size={13} />
          {t('cf.roleSkillNew')}
        </button>
        <button type="button" className="cf-rskills__btn" onClick={onImport}>
          <Upload size={13} />
          {t('cf.roleSkillImport')}
        </button>
      </div>

      {skills.length === 0 ? (
        <div className="cf-ptabs__note">{t('cf.roleSkillEmpty')}</div>
      ) : (
        skills.map((s) => (
          <div
            key={s.id}
            role="button"
            tabIndex={0}
            className={`cf-rskills__row${s.enabled ? '' : ' is-off'}`}
            onClick={() => setModal({ mode: 'edit', skill: s })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                setModal({ mode: 'edit', skill: s })
              }
            }}
          >
            <span className="cf-cap__ico">
              <Puzzle size={15} />
            </span>
            <span className="cf-cap__main">
              <span className="cf-cap__name">{s.name}</span>
              {s.description && <span className="cf-cap__desc">{s.description}</span>}
            </span>
            <span
              className="cf-rskills__switch"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Switch checked={s.enabled} onChange={() => onToggle(s)} />
            </span>
          </div>
        ))
      )}

      {modal && (
        <RoleSkillEditorModal
          personaId={personaId}
          initial={modal}
          onClose={() => setModal(null)}
          onSaved={refresh}
        />
      )}
    </>
  )
}

function RoleSkillEditorModal({
  personaId,
  initial,
  onClose,
  onSaved
}: {
  personaId: string
  initial: ModalMode
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  const { t, locale } = useI18n()
  const dialog = useDialog()
  const toast = useToast()
  const editing = initial.mode === 'edit' ? initial.skill : null

  const [name, setName] = useState(editing?.name ?? '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [trigger, setTrigger] = useState(editing?.trigger ?? '')
  const [instructions, setInstructions] = useState(editing?.instructions ?? '')
  const [busy, setBusy] = useState(false)

  const save = (): void => {
    if (!name.trim() || busy) return
    setBusy(true)
    void (async () => {
      const input: SkillUpsertInput = {
        ...(editing ? { id: editing.id, allowedTools: editing.allowedTools, enabled: editing.enabled } : { enabled: true }),
        name: name.trim(),
        description: description.trim(),
        trigger: trigger.trim(),
        instructions
      }
      const saved = await window.deva?.personaSkills?.upsert(personaId, input).catch(() => null)
      setBusy(false)
      if (saved) {
        onSaved()
        onClose()
      } else {
        toast.show({ variant: 'error', message: t('cf.roleSkillSaveFailed') })
      }
    })()
  }

  const remove = (): void => {
    if (!editing || busy) return
    void (async () => {
      const ok = await dialog.confirm({
        title:
          locale === 'en'
            ? `Delete exclusive skill "${editing.name}"?`
            : `删除专属技能「${editing.name}」？`,
        message: t(IS_MAC ? 'cf.skillDeleteConfirmMac' : 'cf.skillDeleteConfirm'),
        confirmText: t('cf.delete'),
        variant: 'danger'
      })
      if (!ok) return
      setBusy(true)
      const res = await window.deva?.personaSkills?.remove(personaId, editing.id).catch(() => null)
      setBusy(false)
      if (res?.ok) {
        onSaved()
        onClose()
      } else {
        toast.show({ variant: 'error', message: t('cf.skillDeleteFailed') })
      }
    })()
  }

  return (
    <div className="cf-modal__backdrop" onClick={onClose}>
      <div
        className="cf-modal is-editor cf-rskillmodal"
        role="dialog"
        aria-label={editing ? t('cf.roleSkillEditTitle') : t('cf.roleSkillNewTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cf-modal__head">
          <span className="cf-modal__title">
            {editing ? t('cf.roleSkillEditTitle') : t('cf.roleSkillNewTitle')}
          </span>
          <button className="cf-modal__close" title={t('cf.cancel')} onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="cf-editor cf-rskilleditor">
          <div className="cf-field">
            <label className="cf-field__label">{t('cf.roleSkillName')}</label>
            <input
              className="cf-input"
              value={name}
              placeholder={t('cf.roleSkillNamePlaceholder')}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="cf-field">
            <label className="cf-field__label">{t('cf.roleSkillDesc')}</label>
            <input
              className="cf-input"
              value={description}
              placeholder={t('cf.roleSkillDescPlaceholder')}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="cf-field">
            <label className="cf-field__label">{t('cf.roleSkillTrigger')}</label>
            <input
              className="cf-input"
              value={trigger}
              placeholder={t('cf.roleSkillTriggerPlaceholder')}
              onChange={(e) => setTrigger(e.target.value)}
            />
          </div>

          <div className="cf-field cf-field--grow">
            <label className="cf-field__label">{t('cf.roleSkillInstructions')}</label>
            <textarea
              className="cf-rskilleditor__body"
              value={instructions}
              placeholder={t('cf.roleSkillInstructionsPlaceholder')}
              onChange={(e) => setInstructions(e.target.value)}
            />
          </div>

          <div className="cf-editor__actions">
            {editing && (
              <button
                type="button"
                className="cf-memdetail__del"
                disabled={busy}
                onClick={remove}
              >
                <Trash2 size={14} />
                {t('cf.delete')}
              </button>
            )}
            <button type="button" className="cf-btn" onClick={onClose}>
              {t('cf.cancel')}
            </button>
            <button
              type="button"
              className="cf-btn is-primary"
              disabled={!name.trim() || busy}
              onClick={save}
            >
              {t('cf.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
