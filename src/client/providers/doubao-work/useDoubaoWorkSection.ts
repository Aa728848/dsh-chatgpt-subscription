/** Doubao Work card state: shared model/context CRUD plus Cookie-only account actions. */
import { useMemo, useState } from 'react'
import type { AccountPoolLabels } from '../../common/account-pool-labels.ts'
import { pickAccountPoolLabels } from '../../common/useOAuthPoolSection.ts'
import {
  useSubscriptionPoolSection,
  type SubscriptionPoolSectionProps,
} from '../../common/useSubscriptionPoolSection.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type {
  DoubaoWorkModelOptionDto,
  DoubaoWorkReasoningEffort,
  DoubaoWorkSettingsUpdateDto,
  DoubaoWorkStatusDto,
} from '../../../shared/doubao-work-contracts.ts'
import {
  DOUBAO_WORK_REASONING_EFFORTS,
  DOUBAO_WORK_ROUTES,
  isDoubaoWorkReasoningEffort,
} from '../../../shared/doubao-work-contracts.ts'
import { useLineDict } from '../../common/line-locale.ts'
import {
  doubaoWorkApi,
} from './api.ts'
import { NS_DOUBAO_WORK, zh } from './locales.ts'

export interface DoubaoWorkSectionProps extends SubscriptionPoolSectionProps {}

const SETTINGS_PATH = `/${DOUBAO_WORK_ROUTES.settings}` as const
const route = (name: keyof typeof DOUBAO_WORK_ROUTES): string => `/${DOUBAO_WORK_ROUTES[name]}`
type DoubaoWorkAccountAction = 'set-primary' | 'delete' | 'clear-cooldown' | 'strategy'

/** Defend against a partial status without inventing quota or model facts. */
export function normalizeDoubaoWorkStatus(data: DoubaoWorkStatusDto): DoubaoWorkStatusDto {
  return {
    ...data,
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
    models: Array.isArray(data.models) ? data.models : [],
    contextWindowOverrides: data.contextWindowOverrides ?? {},
    rotationStrategy: data.rotationStrategy ?? 'sequential',
    enabledModelIds: Array.isArray(data.enabledModelIds) ? data.enabledModelIds : null,
  }
}

/** Levels the picker can write, plus a still-stored unsupported value so it is never silently dropped. */
export function availableDoubaoWorkReasoningEfforts(
  models: readonly DoubaoWorkModelOptionDto[],
  selected: DoubaoWorkReasoningEffort | null,
): DoubaoWorkReasoningEffort[] {
  const offered = new Set<DoubaoWorkReasoningEffort>()
  for (const model of models) {
    for (const effort of model.reasoningEfforts ?? []) offered.add(effort)
  }
  if (selected !== null) offered.add(selected)
  return DOUBAO_WORK_REASONING_EFFORTS.filter((effort) => offered.has(effort))
}

export function useDoubaoWorkSection({ onModelChange, loadModelDirectory }: DoubaoWorkSectionProps) {
  const t = useLineDict(NS_DOUBAO_WORK, zh)
  const base = useSubscriptionPoolSection<DoubaoWorkStatusDto, never, DoubaoWorkModelOptionDto>({
    api: doubaoWorkApi,
    onModelChange,
    loadModelDirectory,
    normalizeStatus: normalizeDoubaoWorkStatus,
    modelsPath: SETTINGS_PATH,
    modelBusy: (modelId) => `model:${modelId}`,
    allModelsBusy: 'models-all',
    invalidContextMessage: (raw) => t.invalidCapacity.replace('{value}', raw),
    resetAllContextConfirm: t.contextResetAllConfirm,
  })
  const { status, mutateStatus } = base
  const [importOpen, setImportOpen] = useState(false)
  const [importTargetId, setImportTargetId] = useState<string | null>(null)
  const [catalogRefreshError, setCatalogRefreshError] = useState<string | null>(null)

  const models = useMemo(() => status?.models ?? [], [status?.models])
  const poolLabels = useMemo<AccountPoolLabels>(() => pickAccountPoolLabels((key) => t[key]), [t])
  const reasoningEfforts = useMemo(
    () => availableDoubaoWorkReasoningEfforts(models, status?.defaultReasoningEffort ?? null),
    [models, status?.defaultReasoningEffort],
  )

  const updateSettings = async (
    patch: DoubaoWorkSettingsUpdateDto,
    busy: string,
    notify = false,
  ): Promise<DoubaoWorkStatusDto | null> => mutateStatus(route('settings'), { busy, body: patch, notify })

  const refreshCatalog = async (): Promise<void> => {
    setCatalogRefreshError(null)
    const updated = await mutateStatus(route('catalogRefresh'), {
      busy: 'catalog',
      syncDrafts: true,
      notify: true,
    })
    if (updated === null) {
      base.setError(null)
      setCatalogRefreshError(t.catalogRefreshFailed)
    }
  }

  const importCookies = async (raw: string, accountId: string | null): Promise<boolean> => {
    const input = raw.trim()
    if (input === '') return false
    const updated = await mutateStatus(accountId === null ? route('accountsImport') : route('accountsAction'), {
      busy: 'import',
      body: accountId === null
        ? { input }
        : { action: 'replace-cookie', accountId, input },
      notify: true,
    })
    if (updated === null) return false
    setImportOpen(false)
    setImportTargetId(null)
    return true
  }

  const accountAction = async (action: DoubaoWorkAccountAction, accountId: string): Promise<void> => {
    await mutateStatus(route('accountsAction'), {
      busy: `account:${action}:${accountId}`,
      body: { action, accountId },
      notify: true,
    })
  }

  const deleteAccount = async (accountId: string): Promise<void> => {
    if (!window.confirm(t.deleteConfirm)) return
    await accountAction('delete', accountId)
  }

  const setStrategy = async (strategy: AccountRotationStrategy): Promise<void> => {
    await mutateStatus(route('accountsAction'), {
      busy: 'strategy',
      body: { action: 'strategy', strategy },
      notify: true,
    })
  }

  const refreshQuota = async (): Promise<void> => {
    await mutateStatus(route('quotaRefresh'), { busy: 'quota' })
  }

  const runCheckin = async (): Promise<void> => {
    await mutateStatus(route('checkinRun'), { busy: 'checkin' })
  }

  const updateCheckin = async (enabled: boolean): Promise<void> => {
    await updateSettings({ checkin: { enabled } }, 'checkin-setting')
  }

  const updateDefaultReasoningEffort = async (effort: DoubaoWorkReasoningEffort | null): Promise<void> => {
    if (effort !== null && !isDoubaoWorkReasoningEffort(effort)) return
    await updateSettings({ defaultReasoningEffort: effort }, 'effort', true)
  }

  return {
    state: {
      status,
      loading: base.loading,
      busy: base.busy,
      error: base.error,
      unreachable: base.unreachable,
      contextDrafts: base.contextDrafts,
      savingModel: base.savingModel,
      contextModels: base.contextModels,
      overrideCount: base.overrideCount,
      importOpen,
      importTargetId,
      catalogRefreshError,
    },
    derived: { allModels: models, reasoningEfforts, poolLabels },
    actions: {
      openImport: () => {
        setImportTargetId(null)
        setImportOpen(true)
      },
      openReplaceCookies: (accountId: string) => {
        setImportTargetId(accountId)
        setImportOpen(true)
      },
      closeImport: () => {
        setImportOpen(false)
        setImportTargetId(null)
      },
      importCookies,
      accountAction,
      deleteAccount,
      setStrategy,
      refreshQuota,
      runCheckin,
      updateCheckin,
      updateDefaultReasoningEffort,
      refreshCatalog,
      toggleModel: base.toggleModel,
      setAllModels: base.setAllModels,
      setModelGroup: base.setModelGroup,
      saveContextWindow: base.saveContextWindow,
      resetContextWindow: base.resetContextWindow,
      resetAllContextWindows: base.resetAllContextWindows,
      updateContextDraft: base.updateContextDraft,
    },
  }
}
