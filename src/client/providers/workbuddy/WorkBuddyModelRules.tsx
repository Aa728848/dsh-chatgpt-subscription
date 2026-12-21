import { useState } from 'react'
import type { WorkBuddyAccountSummaryDto, WorkBuddyModelOption, WorkBuddyModelRule } from '../../../shared/workbuddy-contracts.ts'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import type { zh } from './locales.ts'

interface WorkBuddyModelRulesProps {
  rules: WorkBuddyModelRule[]
  accounts: WorkBuddyAccountSummaryDto[]
  models: WorkBuddyModelOption[]
  busy: boolean
  labels: typeof zh
  onSave: (rule: WorkBuddyModelRule) => Promise<boolean>
  onDelete: (ruleId: string) => Promise<void>
}

function newRule(): WorkBuddyModelRule {
  const id = globalThis.crypto?.randomUUID?.() ?? `rule-${Date.now().toString(36)}`
  return { id, name: '', mode: 'deny', modelIds: [], accountIds: [] }
}

export function WorkBuddyModelRules({ rules, accounts, models, busy, labels: t, onSave, onDelete }: WorkBuddyModelRulesProps) {
  const [draft, setDraft] = useState<WorkBuddyModelRule | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const accountNames = new Map(accounts.map((account) => [account.id, account.alias || account.nickname || account.id]))
  const patchDraft = (patch: Partial<WorkBuddyModelRule>) => setDraft((current) => current === null ? null : { ...current, ...patch })
  return (
    <details className="dsh-wb-details" data-testid="workbuddy-model-rules">
      <summary>{t.modelRules}</summary>
      <p className="dsha-muted">{t.modelRulesHint}</p>
      {rules.length === 0 && draft === null ? <div className="dsha-empty">{t.modelRulesEmpty}</div> : null}
      {rules.map((rule) => (
        <div className="dsh-wb-rule" key={rule.id}>
          <div>
            <strong>{rule.name}</strong>
            <div className="dsha-muted">
              {rule.mode === 'deny' ? t.modelRuleDeny : t.modelRuleAllow} · {t.modelRuleModels.replace('{count}', String(rule.modelIds.length))} · {t.modelRuleAccounts.replace('{count}', String(rule.accountIds.length))}
              {rule.accountIds.length === 0 ? ` · ${t.modelRuleUnassigned}` : ''}
            </div>
            <div className="dsha-muted">{rule.accountIds.map((id) => accountNames.get(id) ?? id).join(', ')}</div>
          </div>
          <div className="dsha-actions">
            <button className="dsha-btn" aria-label={`${t.modelRuleEdit}: ${rule.name}`} disabled={busy || draft !== null} onClick={() => setDraft({ ...rule, modelIds: [...rule.modelIds], accountIds: [...rule.accountIds] })}>{t.modelRuleEdit}</button>
            <button className="dsha-btn" aria-label={`${t.modelRuleDelete}: ${rule.name}`} disabled={busy || draft !== null} onClick={() => {
              if (window.confirm(t.modelRuleDeleteConfirm.replace('{name}', rule.name))) void onDelete(rule.id)
            }}>{t.modelRuleDelete}</button>
          </div>
        </div>
      ))}
      {draft === null ? (
        <div className="dsha-actions">
          <button className="dsha-btn" disabled={busy} onClick={() => setDraft(newRule())}>{t.modelRuleAdd}</button>
        </div>
      ) : (
        <div className="dsh-wb-rule-editor">
          <label className="dsha-pref-row">
            <span>{t.modelRuleName}</span>
            <input className="dsha-input" value={draft.name} disabled={busy} maxLength={40} onChange={(event) => patchDraft({ name: event.currentTarget.value })} />
          </label>
          <label className="dsha-pref-row">
            <span>{t.modelRuleMode}</span>
            <select className="dsha-select" value={draft.mode} disabled={busy} onChange={(event) => patchDraft({ mode: event.currentTarget.value === 'allow' ? 'allow' : 'deny' })}>
              <option value="deny">{t.modelRuleDeny}</option>
              <option value="allow">{t.modelRuleAllow}</option>
            </select>
          </label>
          <p className="dsha-label">{t.modelRuleModelsLabel}</p>
          <ModelChecklist
            items={models.map((model) => ({ id: model.id, name: model.name, enabled: draft.modelIds.includes(model.id) }))}
            busy={busy}
            groupByVendor
            onToggle={(id, enabled) => patchDraft({ modelIds: enabled ? [...new Set([...draft.modelIds, id])] : draft.modelIds.filter((modelId) => modelId !== id) })}
            onToggleAll={(enabled) => patchDraft({ modelIds: enabled ? models.map((model) => model.id) : [] })}
            onToggleGroup={(ids, enabled) => patchDraft({ modelIds: nextGroupSelection(draft.modelIds, ids, enabled) })}
            labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, list: t.modelRuleModelsLabel }}
          />
          <p className="dsha-label">{t.modelRuleAccountsLabel}</p>
          {accounts.map((account) => {
            const label = accountNames.get(account.id) ?? account.id
            return (
              <div className="dsha-pref-row" key={account.id}>
                <div><strong>{label}</strong></div>
                <input
                  type="checkbox"
                  aria-label={`${t.modelRuleAccountsLabel}: ${label}`}
                  checked={draft.accountIds.includes(account.id)}
                  disabled={busy}
                  onChange={(event) => patchDraft({ accountIds: event.currentTarget.checked ? [...draft.accountIds, account.id] : draft.accountIds.filter((id) => id !== account.id) })}
                />
              </div>
            )
          })}
          {draft.accountIds.length === 0 ? <p className="dsha-muted">{t.modelRuleUnassigned}</p> : null}
          <div className="dsha-actions">
            <button className="dsha-btn dsha-btn-primary" disabled={busy || draft.name.trim() === '' || draft.modelIds.length === 0} onClick={() => {
              setSaveError(null)
              void onSave({ ...draft, name: draft.name.trim() }).then((saved) => {
                if (saved) setDraft(null)
                else setSaveError(t.modelRuleSaveFailed)
              }).catch(() => setSaveError(t.modelRuleSaveFailed))
            }}>{t.save}</button>
            <button className="dsha-btn" disabled={busy} onClick={() => setDraft(null)}>{t.modelRuleCancel}</button>
          </div>
          {saveError !== null ? <p className="dsha-notice" role="alert">{saveError}</p> : null}
        </div>
      )}
    </details>
  )
}
