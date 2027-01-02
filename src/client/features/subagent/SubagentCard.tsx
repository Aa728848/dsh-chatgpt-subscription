/** Subagent settings card: run limits and model selection (global, per-main-model, and role routes). The save bar keeps drafts until saved and discards them on unmount. */

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { GLOBAL_TARGET, routeKey, type SubagentSettingsInjected, type SubagentSettingsState } from './subagent-card-controller.ts'
import { NS_SUBAGENT, type SubagentLocaleKey } from './locales.ts'
import { SUBAGENT_ROLE_IDS, type SubagentRole } from '../../../shared/contracts.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'plugins.item': {
      kind: 'list'
      scope: 'root'
      owner: { readonly view: 'summary' | 'page'; readonly form?: unknown }
    }
  }
}

export type SubagentCardProps = PropsRuntime<'plugins.item'>
  & PropsLocale<typeof NS_SUBAGENT>
  & InjectFace<SubagentSettingsInjected>

function withCount(template: string, count: number): string {
  return template.replace('{count}', String(count))
}

const ROLE_LABEL_KEYS: Record<SubagentRole, SubagentLocaleKey> = {
  executor: 'subagentRoleExecutor',
  uiux: 'subagentRoleUiux',
  architect: 'subagentRoleArchitect',
  optimizer: 'subagentRoleOptimizer',
  reviewer: 'subagentRoleReviewer',
}

const ROLE_DESCRIPTION_KEYS: Record<SubagentRole, SubagentLocaleKey> = {
  executor: 'subagentRoleExecutorHint',
  uiux: 'subagentRoleUiuxHint',
  architect: 'subagentRoleArchitectHint',
  optimizer: 'subagentRoleOptimizerHint',
  reviewer: 'subagentRoleReviewerHint',
}

/** One candidate row, matching the host's `SubagentModelSelectionFields` renderCandidate. */
function ModelRow(props: {
  candidate: SubagentSettingsState['candidates'][number]
  disabled: boolean
  isDefault: boolean
  defaultLocked: boolean
  defaultLabel: string
  defaultLockedLabel: string
  unavailableLabel: string
  onToggle: (key: string) => void
}) {
  const { candidate } = props
  const locked = props.isDefault && props.defaultLocked
  return (
    <label className="dsh-subagent-model" data-dsh-part="subagent-model" data-locked={locked ? 'true' : undefined}>
      <input
        type="checkbox"
        checked={locked ? true : candidate.selected}
        disabled={props.disabled || locked}
        aria-label={candidate.providerName + ' ' + candidate.modelName}
        onChange={() => { if (!locked) props.onToggle(candidate.key) }}
      />
      <span>
        <span className="dsh-subagent-model-name">{candidate.modelName}</span>
        <span className="dsh-subagent-model-route" title={candidate.provider + '/' + candidate.model}>{candidate.provider + '/' + candidate.model}</span>
      </span>
      <span className="dsh-subagent-model-tags">
        {props.isDefault ? <span className="dsh-subagent-model-tag">{locked ? props.defaultLockedLabel : props.defaultLabel}</span> : null}
        {candidate.available ? null : <span className="dsh-subagent-model-unavailable">{props.unavailableLabel}</span>}
      </span>
    </label>
  )
}

export function SubagentCard(props: SubagentCardProps): ReactNode {
  const { t } = props
  const state: SubagentSettingsState = useSyncExternalStore(
    props.store.subscribe,
    props.store.getSnapshot,
    props.store.getSnapshot,
  )
  const headingId = useId()
  const [collapsedProviders, setCollapsedProviders] = useState<ReadonlySet<string>>(() => new Set())
  const toggleProviderCollapse = (provider: string): void => {
    setCollapsedProviders((prev) => {
      const next = new Set(prev)
      if (next.has(provider)) next.delete(provider)
      else next.add(provider)
      return next
    })
  }
  const [poolOpen, setPoolOpen] = useState(true)
  const poolRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (state.modelPoolInvalid) setPoolOpen(true)
  }, [state.modelPoolInvalid])
  const discardRef = useRef(props.discard)
  discardRef.current = props.discard
  useEffect(() => () => {
    if (props.view === 'page') discardRef.current()
  }, [props.view])

  if (props.view === 'summary') return <>{t('subagentDescription')}</>

  if (!state.available) {
    return <p className="dsh-subagent-unavailable-notice" role="status">{t('unavailable')}</p>
  }

  const disabled = !state.writable || state.saving
  const groups = new Map<string, { providerName: string; rows: SubagentSettingsState['candidates'][number][] }>()
  const unavailable: SubagentSettingsState['candidates'][number][] = []
  for (const candidate of state.candidates) {
    if (!candidate.available) {
      unavailable.push(candidate)
      continue
    }
    const group = groups.get(candidate.provider)
    if (group === undefined) groups.set(candidate.provider, { providerName: candidate.providerName, rows: [candidate] })
    else group.rows.push(candidate)
  }

  /** Display name from the catalog, else the key itself. */
  const mainModelName = (key: string): string => {
    for (const group of state.mainModelGroups) {
      for (const model of group.models) {
        if (model.key === key) return model.modelName
      }
    }
    return key
  }

  const activeModelKey = state.activeTarget
  const targetName = (key: string): string => (key === GLOBAL_TARGET ? t('subagentChipGlobal') : mainModelName(key))
  // List the global default and configured primary models, plus the one being edited while it still follows global.
  const targetKeys = [...new Set([
    GLOBAL_TARGET,
    ...Object.keys(state.overridesByMainModel),
    ...Object.keys(state.forkOverridesByMainModel),
    activeModelKey,
  ])]
  const targets = targetKeys.map(key => ({
    key,
    count: key === GLOBAL_TARGET
      ? state.defaultCount
      : state.overridesByMainModel[key]?.length ?? state.defaultCount,
    fork: key === GLOBAL_TARGET
      ? state.defaultAllowParentFork
      : state.forkOverridesByMainModel[key] ?? state.defaultAllowParentFork,
  }))
  const activeAnyOverridden = state.activeTargetOverridden || state.activeTargetForkOverridden
  const statusText = activeModelKey === GLOBAL_TARGET
    ? t('subagentTargetGlobalHint')
    : state.activeTargetOverridden
      ? withCount(t('subagentTargetOverrideStatus'), state.activeTargetCount)
      : state.activeTargetForkOverridden
        ? t('subagentTargetForkOnlyOverrideStatus')
        : t('subagentTargetFollowGlobalStatus')
  const modelsHeadingId = headingId + '-models'
  const defaultModelId = headingId + '-default-model'
  const roleHeadingId = headingId + '-role-heading'
  const roleHintId = headingId + '-role-hint'
  const mainModelId = headingId + '-main-model'
  const spawnTitleId = headingId + '-spawn-title'
  const blocked = !state.dirty || state.invalid || state.saving || !state.writable

  const defaultGroups = new Map<string, { providerName: string; rows: SubagentSettingsState['defaultModelCandidates'][number][] }>()
  const defaultUnavailable: SubagentSettingsState['defaultModelCandidates'][number][] = []
  for (const candidate of state.defaultModelCandidates) {
    if (!candidate.available) {
      defaultUnavailable.push(candidate)
      continue
    }
    const group = defaultGroups.get(candidate.provider)
    if (group === undefined) defaultGroups.set(candidate.provider, { providerName: candidate.providerName, rows: [candidate] })
    else group.rows.push(candidate)
  }

  const roleGroups = new Map<string, { providerName: string; rows: SubagentSettingsState['roleModelCandidates'][number][] }>()
  const roleUnavailable: SubagentSettingsState['roleModelCandidates'][number][] = []
  for (const candidate of state.roleModelCandidates) {
    if (!candidate.available) {
      roleUnavailable.push(candidate)
      continue
    }
    const group = roleGroups.get(candidate.provider)
    if (group === undefined) roleGroups.set(candidate.provider, { providerName: candidate.providerName, rows: [candidate] })
    else group.rows.push(candidate)
  }

  const catalogFeedback = (
    <>
      {state.catalogStatus === 'loading'
        ? <p className="dsh-subagent-notice" role="status">{t('subagentModelSelectionLoading')}</p>
        : null}
      {state.catalogStatus === 'error'
        ? (
          <div className="dsh-subagent-catalog-error" role="alert">
            <span>{t('subagentModelSelectionLoadFailed')}</span>
            <button
              type="button"
              data-dsh-part="subagent-retry-catalog"
              disabled={state.saving}
              onClick={() => { props.retryCatalog() }}
            >
              {t('subagentModelSelectionRetry')}
            </button>
          </div>
        )
        : null}
      {state.catalogPartial ? <p className="dsh-subagent-notice">{t('subagentModelSelectionPartial')}</p> : null}
    </>
  )

  return (
    <div className="dsh-subagent-form" data-dsh-plugin="subagent" data-dsh-part="subagent-form">
      {!state.writable ? <p className="dsh-subagent-readonly-notice" role="status">{t('readOnly')}</p> : null}

      {state.limitsAvailable && (
        <section className="dsh-subagent-section" data-dsh-part="subagent-limits" aria-labelledby={headingId + '-limits'}>
          <div className="dsh-subagent-section-head">
            <h3 className="dsh-subagent-heading" id={headingId + '-limits'}>{t('limitsTitle')}</h3>
            <p className="dsh-subagent-hint">{t('limitsDescription')}</p>
          </div>
          <div className="dsh-subagent-limits-grid">
            {(['maxActiveSubagents', 'maxDepth'] as const).map(field => {
              const depth = field === 'maxDepth'
              const id = headingId + '-' + field
              const limit = state[field]
              const label = t(depth ? 'subagentMaxDepth' : 'subagentMaxActive')
              return (
                <div key={field} className="dsh-subagent-field">
                  <div className="dsh-subagent-field-head">
                    <label className="dsh-subagent-label dsh-subagent-label-group" htmlFor={id}>{label}</label>
                    {(limit.overridden || limit.invalid) && (
                      <button type="button" className="dsh-subagent-reset-link" disabled={disabled}
                        aria-label={`${t('reset')}: ${label}`} onClick={() => props.resetLimit(field)}>{t('reset')}</button>
                    )}
                  </div>
                  <input id={id} className="dsh-subagent-input" type="number" min={depth ? 0 : 1} step={1}
                    data-dsh-part={depth ? 'plugin-config-subagent-depth' : 'plugin-config-subagent-capacity'}
                    disabled={disabled} value={limit.value} aria-invalid={limit.invalid} aria-describedby={id + '-hint'}
                    onChange={event => props.editLimit(field, event.target.value)} />
                  {limit.invalid
                    ? <p id={id + '-hint'} className="dsh-subagent-invalid" role="alert">{t(depth ? 'subagentDepthInvalid' : 'subagentCapacityInvalid')}</p>
                    : <p id={id + '-hint'} className="dsh-subagent-hint">{t(depth ? 'subagentDepthHelp' : 'subagentCapacityHelp')}</p>}
                </div>
              )
            })}
          </div>
        </section>
      )}

        <section className="dsh-subagent-section" aria-labelledby={modelsHeadingId}>
          <div className="dsh-subagent-section-head">
            <h3 className="dsh-subagent-heading" id={modelsHeadingId}>{t('modelSettingsTitle')}</h3>
            <p className="dsh-subagent-hint">{t('modelSettingsDescription')}</p>
          </div>

        <div className="dsh-subagent-setting-row">
          <div className="dsh-subagent-setting-meta">
            <label className="dsh-subagent-label" htmlFor={defaultModelId}>{t('subagentDefaultModel')}</label>
            <p className="dsh-subagent-hint" id={defaultModelId + '-hint'}>{t('subagentDefaultModelHint')}</p>
          </div>
          <select
            id={defaultModelId}
            className="dsh-subagent-select dsh-subagent-setting-select"
            data-dsh-part="subagent-default-model"
            aria-label={t('subagentDefaultModel')}
            aria-describedby={defaultModelId + '-hint'}
            value={state.defaultModelKey ?? ''}
            disabled={disabled}
            onChange={(event) => {
              const next = event.target.value
              props.selectDefaultModel(next === '' ? undefined : next)
            }}
          >
            <option value="">{t('subagentDefaultModelInherit')}</option>
            {[...defaultGroups].map(([provider, group]) => (
              <optgroup key={provider} label={group.providerName}>
                {group.rows.map(candidate => (
                  <option key={candidate.key} value={candidate.key}>
                    {candidate.modelName + ' · ' + group.providerName}
                  </option>
                ))}
              </optgroup>
            ))}
            {defaultUnavailable.length > 0
              ? (
                <optgroup label={t('subagentModelSelectionUnavailableGroup')}>
                  {defaultUnavailable.map(candidate => (
                    <option key={candidate.key} value={candidate.key}>
                      {candidate.provider + '/' + candidate.model}
                    </option>
                  ))}
                </optgroup>
              )
              : null}
          </select>
        </div>
        <div className="dsh-subagent-block dsh-subagent-role-models" data-dsh-part="subagent-role-models" role="group" aria-labelledby={roleHeadingId}>
          <div className="dsh-subagent-setting-meta">
            <span className="dsh-subagent-block-title" id={roleHeadingId}>{t('subagentRoleModelsTitle')}</span>
            <p className="dsh-subagent-hint" id={roleHintId}>{t('subagentRoleModelsHint')}</p>
          </div>
          {SUBAGENT_ROLE_IDS.map(role => {
            const id = headingId + '-role-' + role
            const label = t(ROLE_LABEL_KEYS[role])
            const selected = state.roleModels[role]
            const value = selected === undefined ? '' : routeKey(selected)
            return (
              <div key={role} className="dsh-subagent-setting-row">
                <div className="dsh-subagent-setting-meta">
                  <label className="dsh-subagent-label" htmlFor={id}>{label}</label>
                  <p className="dsh-subagent-hint">{t(ROLE_DESCRIPTION_KEYS[role])}</p>
                </div>
                <select
                  id={id}
                  className="dsh-subagent-select dsh-subagent-setting-select"
                  data-dsh-part={'subagent-role-' + role + '-model'}
                  aria-label={label}
                  aria-describedby={roleHintId}
                  value={value}
                  disabled={disabled}
                  onChange={(event) => {
                    const next = event.target.value
                    props.selectRoleModel(role, next === '' ? undefined : next)
                  }}
                >
                  <option value="">{t('subagentRoleModelInherit')}</option>
                  {[...roleGroups].map(([provider, group]) => (
                    <optgroup key={provider} label={group.providerName}>
                      {group.rows.map(candidate => (
                        <option key={candidate.key} value={candidate.key}>
                          {candidate.modelName + ' · ' + group.providerName}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                  {roleUnavailable.length > 0
                    ? (
                      <optgroup label={t('subagentModelSelectionUnavailableGroup')}>
                        {roleUnavailable.map(candidate => (
                          <option key={candidate.key} value={candidate.key}>
                            {candidate.provider + '/' + candidate.model}
                          </option>
                        ))}
                      </optgroup>
                    )
                    : null}
                </select>
              </div>
            )
          })}
        </div>
        {state.defaultModelUncovered.length > 0
          ? (
            <p className="dsh-subagent-warning" role="status" data-dsh-part="subagent-default-uncovered">
              {t('subagentDefaultModelUncovered').replace('{targets}', state.defaultModelUncovered.map(targetName).join('、'))}
            </p>
          )
          : null}
        {!state.enabled ? catalogFeedback : null}

        <details ref={poolRef} className="dsh-subagent-fold" data-dsh-part="subagent-pool" open={poolOpen}
          onToggle={event => { setPoolOpen(event.currentTarget.open) }}>
          <summary>{t('poolTitle')}<small>{state.enabled ? withCount(t('subagentChipModels'), state.activeTargetCount) : t('poolDisabledSummary')}</small></summary>
          <div className="dsh-subagent-setting-row">
            <div className="dsh-subagent-setting-meta">
              <span className="dsh-subagent-label">{t('subagentModelSelectionToggle')}</span>
              <p className="dsh-subagent-hint">{t(state.enabled ? 'subagentModelSelectionChoose' : 'subagentModelSelectionOff')}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={state.enabled}
              aria-label={t('subagentModelSelectionToggle')}
              className="dsh-subagent-switch"
              data-dsh-part="subagent-enabled-switch"
              disabled={disabled}
              onClick={() => { props.toggleEnabled() }}
            >
              <span className="dsh-subagent-switch-thumb" />
            </button>
          </div>
          {state.enabled
            ? (
              <div className="dsh-subagent-scope" data-dsh-part="subagent-target">
                <div className="dsh-subagent-scope-head">
                  <label className="dsh-subagent-label" htmlFor={mainModelId}>{t('subagentMainModelLabel')}</label>
                  <select
                    id={mainModelId}
                    className="dsh-subagent-select dsh-subagent-setting-select"
                    data-dsh-part="subagent-main-model"
                    aria-label={t('subagentMainModelLabel')}
                    value={activeModelKey}
                    disabled={disabled}
                    onChange={(event) => { props.setActiveTarget(event.target.value) }}
                  >
                    <option value={GLOBAL_TARGET}>{t('subagentMainModelGlobalOption')}</option>
                    {state.mainModelGroups.map(group => (
                      <optgroup key={group.provider} label={group.providerName}>
                        {group.models.map(model => (
                          <option key={model.key} value={model.key}>
                            {model.modelName + (model.overridden ? t('subagentOverrideBadge') : '')}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    {state.orphanMainModels.length > 0
                      ? (
                        <optgroup label={t('subagentModelSelectionUnavailableGroup')}>
                          {state.orphanMainModels.map(key => (
                            <option key={key} value={key}>
                              {mainModelName(key) + ' · ' + key + t('subagentOverrideBadge')}
                            </option>
                          ))}
                        </optgroup>
                      )
                      : null}
                  </select>
                </div>

                <div className="dsh-subagent-chips" role="group" data-dsh-part="subagent-chips" aria-label={t('subagentMainModelQuickSwitch')}>
                  {targets.map(target => (
                    <button
                      key={target.key}
                      type="button"
                      className="dsh-subagent-chip"
                      data-dsh-part={target.key === GLOBAL_TARGET ? 'subagent-chip-global' : 'subagent-chip-override'}
                      aria-pressed={activeModelKey === target.key}
                      disabled={disabled}
                      onClick={() => { props.setActiveTarget(target.key) }}
                    >
                      <span className="dsh-subagent-chip-name">{targetName(target.key)}</span>
                      <span className="dsh-subagent-chip-meta">
                        {withCount(t('subagentChipModels'), target.count) + ' · ' + t(target.fork ? 'subagentChipForkOn' : 'subagentChipForkOff')}
                      </span>
                    </button>
                  ))}
                </div>

                <div className="dsh-subagent-status" data-dsh-part="subagent-target-status">
                  <p className="dsh-subagent-hint">{statusText}</p>
                  {activeModelKey !== GLOBAL_TARGET && activeAnyOverridden
                    ? (
                      <button
                        type="button"
                        className="dsh-subagent-reset"
                        data-dsh-part="subagent-reset-to-global"
                        disabled={disabled}
                        onClick={() => { props.resetActiveTarget() }}
                      >
                        {t('subagentResetToGlobal')}
                      </button>
                    )
                    : null}
                </div>

                <div className="dsh-subagent-block" data-dsh-part="subagent-spawn-block">
                  <div className="dsh-subagent-block-head">
                    <div className="dsh-subagent-setting-meta">
                      <span className="dsh-subagent-block-title" id={spawnTitleId}>{t('subagentModelSelectionAllowed')}</span>
                      <p className="dsh-subagent-hint">{t('subagentModelSelectionAllowedHint')}</p>
                    </div>
                    <span className="dsh-subagent-count" data-dsh-part="subagent-selected-count">
                      {withCount(t('subagentSelectedCount'), state.activeTargetCount)}
                    </span>
                  </div>

                  {catalogFeedback}

                  {state.hasHostAllowParentModel
                    ? (
                      <div className="dsh-subagent-setting-row" data-dsh-part="subagent-allow-parent-model">
                        <div className="dsh-subagent-setting-meta">
                          <span className="dsh-subagent-label">{t('subagentAllowParentModelToggle')}</span>
                          <p className="dsh-subagent-hint">{t('subagentAllowParentModelHint')}</p>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={state.allowParentModel}
                          aria-label={t('subagentAllowParentModelToggle')}
                          className="dsh-subagent-switch"
                          data-dsh-part="subagent-allow-parent-model-switch"
                          disabled={disabled}
                          onClick={() => { props.toggleAllowParentModel() }}
                        >
                          <span className="dsh-subagent-switch-thumb" />
                        </button>
                      </div>
                    )
                    : null}

                  {state.candidates.length > 0
                    ? (
                      <div className="dsh-subagent-models" role="group" aria-labelledby={spawnTitleId}>
                        {[...groups].map(([provider, group]) => {
                          const collapsed = collapsedProviders.has(provider)
                          const allSelected = group.rows.every(row => row.selected || (row.key === state.defaultModelKey && state.defaultModelLocked))
                          return (
                            <div key={provider} className="dsh-subagent-group" data-collapsed={collapsed ? 'true' : undefined}>
                              <div className="dsh-subagent-group-name" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                <button
                                  type="button"
                                  className="dsh-subagent-group-toggle"
                                  aria-expanded={!collapsed}
                                  onClick={() => { toggleProviderCollapse(provider) }}
                                >
                                  {collapsed ? '▸ ' : '▾ '}{group.providerName} ({group.rows.length})
                                </button>
                                <button
                                  type="button"
                                  className="dsh-subagent-reset-link"
                                  disabled={disabled}
                                  onClick={() => { props.setProviderModelsSelected(provider, !allSelected) }}
                                >
                                  {t(allSelected ? 'subagentGroupClearAll' : 'subagentGroupSelectAll')}
                                </button>
                              </div>
                              {collapsed ? null : (
                                <div className="dsh-subagent-group-rows">
                                  {group.rows.map(candidate => (
                                    <ModelRow
                                      key={candidate.key}
                                      candidate={candidate}
                                      disabled={disabled}
                                      isDefault={candidate.key === state.defaultModelKey}
                                      defaultLocked={state.defaultModelLocked}
                                      defaultLabel={t('subagentDefaultTag')}
                                      defaultLockedLabel={t('subagentDefaultLockedTag')}
                                      unavailableLabel={t('subagentModelSelectionUnavailable')}
                                      onToggle={(key) => { props.toggleModel(key) }}
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          )
                        })}
                        {unavailable.length > 0
                          ? (
                            <div className="dsh-subagent-group">
                              <div className="dsh-subagent-group-name">{t('subagentModelSelectionUnavailableGroup')}</div>
                              <div className="dsh-subagent-group-rows">
                                {unavailable.map(candidate => (
                                  <ModelRow
                                    key={candidate.key}
                                    candidate={candidate}
                                    disabled={disabled}
                                    isDefault={candidate.key === state.defaultModelKey}
                                    defaultLocked={state.defaultModelLocked}
                                    defaultLabel={t('subagentDefaultTag')}
                                    defaultLockedLabel={t('subagentDefaultLockedTag')}
                                    unavailableLabel={t('subagentModelSelectionUnavailable')}
                                    onToggle={(key) => { props.toggleModel(key) }}
                                  />
                                ))}
                              </div>
                            </div>
                          )
                          : null}
                      </div>
                    )
                    : state.catalogStatus === 'ready'
                      ? <p className="dsh-subagent-notice">{t('subagentModelSelectionEmpty')}</p>
                      : null}

                  {state.modelPoolInvalid
                    ? <p className="dsh-subagent-invalid" role="alert">{t('subagentModelPerTargetRequired')}</p>
                    : null}
                </div>

                <div className="dsh-subagent-block dsh-subagent-fork-card" data-dsh-part="subagent-fork-card">
                  <div className="dsh-subagent-block-head">
                    <div className="dsh-subagent-setting-meta">
                      <div className="dsh-subagent-block-title-row">
                        <span className="dsh-subagent-block-title">{t('subagentForkToggle')}</span>
                        {activeModelKey === GLOBAL_TARGET
                          ? null
                          : state.activeTargetForkOverridden
                            ? (
                              <span className="dsh-subagent-badges">
                                <span className="dsh-subagent-override-tag">{t('overridden')}</span>
                                <button
                                  type="button"
                                  className="dsh-subagent-reset-link"
                                  data-dsh-part="subagent-fork-reset"
                                  disabled={disabled}
                                  onClick={() => { props.resetActiveTargetFork() }}
                                >
                                  {t('reset')}
                                </button>
                              </span>
                            )
                            : <span className="dsh-subagent-follow-tag">{t('subagentFollowGlobalTag')}</span>}
                      </div>
                      <p className="dsh-subagent-hint">{t('subagentForkHint')}</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={state.activeTargetAllowParentFork}
                      aria-label={t('subagentForkToggle')}
                      className="dsh-subagent-switch"
                      data-dsh-part="subagent-fork-switch"
                      disabled={disabled}
                      onClick={() => { props.toggleAllowParentFork() }}
                    >
                      <span className="dsh-subagent-switch-thumb" />
                    </button>
                  </div>
                </div>
              </div>
            )
            : null}
        </details>
        </section>
      <div className="dsh-subagent-footer" data-dsh-part="subagent-footer">
        <button
          type="button"
          className="dsh-subagent-save"
          data-dsh-part="subagent-save"
          disabled={blocked}
          onClick={() => { props.save() }}
        >
          {state.saving ? t('saving') : t('save')}
        </button>
        {state.dirty
          ? (
            <button
              type="button"
              className="dsh-subagent-discard"
              data-dsh-part="subagent-discard"
              disabled={state.saving}
              onClick={() => { props.discard() }}
            >
              {t('discard')}
            </button>
          )
          : null}
        {state.failed
          ? <p className="dsh-subagent-failed" role="alert">{t('saveFailed')}</p>
          : state.dirty ? <p className="dsh-subagent-unsaved" role="status">{t('unsavedChanges')}</p> : null}
      </div>
    </div>
  )
}
