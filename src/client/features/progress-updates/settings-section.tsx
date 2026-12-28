/** Progress Updates settings section: the main list plus grouped detail views, following the subscription hub card layout. Values are read and written through the shared form; without that service the controls render disabled rather than as switches that cannot save. */

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  DEFAULT_REASONING_SEED_TARGETS,
  parseReasoningSeedTargets,
  reasoningSeedTargetKey,
  type ReasoningSeedModelId,
  type ReasoningSeedProviderInfo,
  type ReasoningSeedProviderState,
  type ReasoningSeedRouteOption,
  type ReasoningSeedTarget,
} from '../../../shared/reasoning-seed-models.ts'
import { readReasoningSeedNames, rememberReasoningSeedNames, type ReasoningSeedNameMemory } from './reasoning-seed-catalog.ts'
import { parsePromptInjectionIdList, togglePromptInjectionPresetExcluded, type PromptInjectionPresetOption } from '../../../shared/prompt-injection.ts'
import { SeedProviderIcon } from './seed-provider-icon.tsx'
import { fallbackTranslate, type CopySeat } from './updates-panel.tsx'
import { formatCapacity, parseCapacityOrZero } from '../../common/format.ts'
import { IDLE_WARMUP_DEFAULTS } from '../../../shared/kimi-code-idle.ts'
import { ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET } from '../../../shared/advisor-contracts.ts'
import { normalizeModelStateAnchorSetting, type RuntimeMeterMode, type ScaffoldingMode } from '../../../shared/runtime-meter.ts'
import type { PoolStorageDto, PoolStorageMode } from '../../../shared/contracts.ts'
import type { CredentialStorageLoader, CredentialStorageUpdater } from './credential-storage.ts'
import {
  ContextInspectorDetail,
  type CompactHandoffUpdater,
  type ContextBreakdownLoader,
} from './context-inspector.tsx'
import type {
  CompactDecisionModeOption,
  ConfigFormSnapshot,
  OpenModelsStateAnchorOption,
  ProgressSettingsForm,
  ProgressUpdatesField,
  ProgressUpdatesLanguage,
  ProgressUpdatesSettingsValues,
} from './settings-binding.ts'

export interface ProgressUpdatesSettingsInjected {
  openPanel: () => void
  settings?: ProgressSettingsForm
  loadReasoningSeedRoutes?: (options?: {
    readonly onRoutes?: (routes: readonly ReasoningSeedRouteOption[]) => void
    readonly onProviders?: (providers: readonly ReasoningSeedProviderInfo[]) => void
  }) => Promise<readonly ReasoningSeedRouteOption[]>
  loadPromptInjectionPresets?: () => Promise<readonly PromptInjectionPresetOption[]>
  loadContextBreakdown?: ContextBreakdownLoader
  updateCompactAfterTurn?: CompactHandoffUpdater
  loadCredentialStorage?: CredentialStorageLoader
  updateCredentialStorage?: CredentialStorageUpdater
}

export interface SettingsShellProps {
  close: () => void
}

export type ProgressUpdatesSettingsProps = ProgressUpdatesSettingsInjected & SettingsShellProps & CopySeat

/** Threshold range, matching the host schema `min(1).max(50)`. */
export const NUDGE_THRESHOLD_MIN = 1
export const NUDGE_THRESHOLD_MAX = 50
export const NUDGE_THRESHOLD_DEFAULT = 24

/** 0 means no limit, matching the host schema default. */
export const COMPACT_THRESHOLD_DEFAULT = 0

/** Advisor numeric ranges and defaults, copied from the host `Config` schema. */
export const ADVISOR_LIMITS = {
  budget: { min: 0, max: 10_000_000, step: 1, fallback: ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET },
  output: { min: 256, max: 32_768, step: 1, fallback: 4_096 },
  context: { min: 8_000, max: 1_000_000, step: 1, fallback: 100_000 },
  timeout: { min: 1_000, max: 540_000, step: 1, fallback: 540_000 },
  retries: { min: 0, max: 3, step: 1, fallback: 1 },
} as const

/** Stable empty snapshot: `useSyncExternalStore` requires a stable reference. */
const NO_SETTINGS_SNAPSHOT: ConfigFormSnapshot<ProgressUpdatesSettingsValues> = Object.freeze({
  status: 'unavailable',
  value: undefined,
  base: undefined,
  user: undefined,
  revision: undefined,
  writable: false,
}) as ConfigFormSnapshot<ProgressUpdatesSettingsValues>

const NO_SETTINGS_SUBSCRIBE = (): (() => void) => () => {}

const NO_SETTINGS_READ = (): ConfigFormSnapshot<ProgressUpdatesSettingsValues> => NO_SETTINGS_SNAPSHOT

function Chevron(): ReactNode {
  return (
    <svg
      viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      <path d="M6 4l4 4-4 4" />
    </svg>
  )
}

function SearchMark(): ReactNode {
  return (
    <svg
      viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"
    >
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  )
}

function ProgressMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 14.5 8.5 10l3 3L16 8" />
      <path d="M12.4 8H16v3.6" />
    </svg>
  )
}

function ThresholdMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h12M4 10h8M4 14h5" />
    </svg>
  )
}

function LanguageMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="7" />
      <path d="M3 10h14" />
      <ellipse cx="10" cy="10" rx="3.2" ry="7" />
    </svg>
  )
}

function CacheWarmupMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <ellipse cx="10" cy="5" rx="6" ry="2.5" />
      <path d="M4 5v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5M4 10v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v-5" />
    </svg>
  )
}

function RetrievalMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8.5" cy="8.5" r="4.5" />
      <path d="m12 12 4 4M4 3h5M3 16h5" />
    </svg>
  )
}

function CacheWaitWarmupMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6" />
      <path d="M16.5 3.8v2.8h-2.8" />
      <path d="M10 6.8V10l2.2 1.4" />
    </svg>
  )
}

function CompactThresholdMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 10h12" />
      <path d="m7.4 6.4 2.6-2.6 2.6 2.6" />
      <path d="m7.4 13.6 2.6 2.6 2.6-2.6" />
    </svg>
  )
}

function CacheAffinityMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.8" width="13" height="5" rx="1.6" />
      <rect x="3.5" y="11.2" width="13" height="5" rx="1.6" />
      <path d="m6.2 6.3 1.2 1.2 2.1-2.3" />
    </svg>
  )
}

function DeepSeekFlashMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 2.8 5 11h4.6L8.8 17.2 15 9h-4.6L11 2.8Z" />
    </svg>
  )
}

function OpenModelsMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m10 3.2 6 3.3-6 3.3-6-3.3 6-3.3Z" />
      <path d="m4 10 6 3.3 6-3.3" />
      <path d="m4 13.5 6 3.3 6-3.3" />
    </svg>
  )
}

function StateAnchorMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="5.2" r="1.8" />
      <path d="M10 7v9.4M7 9.6h6" />
      <path d="M5 12.2a5 5 0 0 0 10 0" />
    </svg>
  )
}

function ReasoningSeedMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 2.8a5 5 0 0 0-3 9v1.4h6V11.8a5 5 0 0 0-3-9Z" />
      <path d="M8 16.4h4" />
    </svg>
  )
}

/** A prompt card plus an inserted-text sparkle; distinct from the reasoning-seed bulb. */
function PromptInjectionMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.8 5.2a1.7 1.7 0 0 1 1.7-1.7h8.6A1.7 1.7 0 0 1 15.8 5.2v5.6a1.7 1.7 0 0 1-1.7 1.7H8.9L5.8 15v-2.5h-.3a1.7 1.7 0 0 1-1.7-1.7V5.2Z" />
      <path d="M6.8 7.2h5.9M6.8 9.8h3.2" />
      <path d="M16 2.2v2.1M15 3.3h2.1" />
    </svg>
  )
}

/** Rose accent keeps prompt injection distinct from the violet reasoning-seed card. */
const PROMPT_INJECTION_BRAND = '#b35c7a'

function PlanModeMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.5" width="13" height="13" rx="2" />
      <path d="m7 10 2 2 4-4.5" />
    </svg>
  )
}

function DispatchGuardMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3 4.5 5.2v4.6c0 3.8 2.3 6.4 5.5 7.2 3.2-.8 5.5-3.4 5.5-7.2V5.2L10 3Z" />
      <path d="m7.5 10 1.8 1.8 3.4-3.6" />
    </svg>
  )
}

function TeamBoardMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="13" height="11" rx="2" />
      <path d="m6.5 8.4 1.4 1.4 2.4-2.6" />
      <path d="M12 8.6h2M6.5 12.8h7.5" />
    </svg>
  )
}

function MediaToolsMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3.5" width="14" height="13" rx="2" />
      <circle cx="7" cy="7.2" r="1.2" />
      <path d="m4.5 14 3.6-3.4 2.2 2 2.1-2.1 3.1 3.5M11.5 5.5l3 2-3 2Z" />
    </svg>
  )
}

function PanelMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4.5" width="14" height="11" rx="2" />
      <path d="M12 4.5v11" />
    </svg>
  )
}

function AdvisorMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8.2a3.7 3.7 0 0 1 3.7-3.7h3.1a3.7 3.7 0 0 1 0 7.4H8.9L6.3 14v-2.3a3.7 3.7 0 0 1-2.8-3.5Z" />
      <path d="M12.2 6.2h.6a3.4 3.4 0 0 1 3.4 3.4c0 1.5-1 2.8-2.4 3.2v1.9l-2.1-1.6" />
    </svg>
  )
}

function AdvisorBudgetMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" />
      <path d="M12.3 7.6c-.6-.6-1.4-.9-2.3-.9-1.4 0-2.4.7-2.4 1.7 0 1.1 1 1.5 2.4 1.8 1.4.3 2.4.7 2.4 1.7 0 1-1 1.7-2.4 1.7-.9 0-1.7-.3-2.3-.9" />
      <path d="M10 5.6v1M10 13.4v1" />
    </svg>
  )
}

function AdvisorOutputMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4" width="13" height="12" rx="2" />
      <path d="M6.8 8h6.4M6.8 11h4M6.8 14h2" />
    </svg>
  )
}

function AdvisorContextMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4" width="13" height="4" rx="1.4" />
      <rect x="3.5" y="9" width="13" height="4" rx="1.4" />
      <path d="M6 15h8" />
    </svg>
  )
}

function AdvisorTimeoutMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.4V10l2.4 1.6" />
    </svg>
  )
}

function AdvisorRetryMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16 10a6 6 0 1 1-1.8-4.3" />
      <path d="M16 3.9v2.9h-2.9" />
    </svg>
  )
}

function ScaffoldingMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 14.5h13" />
      <path d="M5.5 14.5V6.5h9v8" />
      <path d="M8.5 6.5V4h3v2.5M8.5 10.5h3" />
    </svg>
  )
}

function MeterMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 13.5a6.5 6.5 0 1 1 13 0" />
      <path d="M10 13.5l3.2-4.2" />
      <circle cx="10" cy="13.5" r="1.2" />
    </svg>
  )
}

function ContextInspectorMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="14" height="3.5" rx="1.2" />
      <rect x="3" y="9.5" width="9.5" height="3" rx="1.2" />
      <rect x="3" y="14" width="6.5" height="2.5" rx="1" />
      <circle cx="15" cy="13.5" r="2.2" />
    </svg>
  )
}

interface ReasoningSeedRow {
  readonly target: ReasoningSeedTarget
  readonly name: string
  readonly detail?: string
  /** Absent when the saved route is not in the current directory. */
  readonly route?: ReasoningSeedRouteOption
}

interface ReasoningSeedGroup {
  readonly provider: string
  readonly providerName: string
  /** 'unlisted' means neither the directory nor the provider list knows this provider. */
  readonly state: ReasoningSeedProviderState | 'unlisted'
  readonly rows: ReasoningSeedRow[]
}

/**
 * Directory routes first, in directory order; saved routes the directory does not list join their
 * provider's group, so a turned-off provider keeps its real name instead of a generic bucket.
 */
function buildReasoningSeedGroups(
  routes: readonly ReasoningSeedRouteOption[],
  saved: readonly ReasoningSeedTarget[],
  providers: readonly ReasoningSeedProviderInfo[],
  names: ReasoningSeedNameMemory,
  loading: boolean,
): ReasoningSeedGroup[] {
  const providerInfo = new Map(providers.map((info) => [info.id.trim().toLowerCase(), info]))
  const groups: ReasoningSeedGroup[] = []
  const byProvider = new Map<string, ReasoningSeedGroup>()
  const groupFor = (provider: string, fallbackName: string): ReasoningSeedGroup => {
    const id = provider.trim().toLowerCase()
    const existing = byProvider.get(id)
    if (existing !== undefined) return existing
    const info = providerInfo.get(id)
    const group: ReasoningSeedGroup = {
      provider,
      providerName: info?.name ?? fallbackName,
      state: info?.state ?? (loading ? 'pending' : 'unlisted'),
      rows: [],
    }
    byProvider.set(id, group)
    groups.push(group)
    return group
  }
  for (const route of routes) {
    groupFor(route.provider, route.providerName).rows.push({
      target: { provider: route.provider, model: route.model },
      name: route.modelName,
      ...(route.modelName === route.model ? {} : { detail: route.model }),
      route,
    })
  }
  for (const target of saved) {
    const remembered = names.models[reasoningSeedTargetKey(target)]
    groupFor(target.provider, names.providers[target.provider.trim().toLowerCase()] ?? target.provider).rows.push({
      target,
      name: remembered ?? target.model,
      ...(remembered === undefined || remembered === target.model ? {} : { detail: target.model }),
    })
  }
  return groups
}

const SEED_STATE_KEYS: Record<ReasoningSeedGroup['state'], string> = {
  ready: 'settingsReasoningSeedStateUnlisted',
  unlisted: 'settingsReasoningSeedStateUnlisted',
  pending: 'settingsReasoningSeedStatePending',
  failed: 'settingsReasoningSeedStateFailed',
  blocked: 'settingsReasoningSeedStateBlocked',
  disabled: 'settingsReasoningSeedStateDisabled',
}

function CardRow(props: {
  part: string
  brand: string
  mark: ReactNode
  name: string
  note: string
  danger?: boolean
  enabled?: boolean
  /** Status chips beside the name; main-list rows only. */
  chips?: ReactNode
  /** Secondary line under the note, such as search hits. */
  extra?: ReactNode
  /** Main-list entry: the row itself is the single navigation button. */
  nav?: boolean
  /** Stable marker for the trailing chevron in navigation rows. */
  navPart?: string
  /** Accessible label for the row-wide navigation button. */
  navLabel?: string
  onOpen?: () => void
  /** Read-only overview entry pinned above the grouped list. */
  feature?: boolean
  tile?: number
  children: ReactNode
}): ReactNode {
  const { part, brand, mark, name, note, danger, enabled, chips, extra, nav, navPart, navLabel, onOpen, feature, tile = 32, children } = props
  const className = feature === true ? 'dsh-progress-card dsh-progress-card-feature' : 'dsh-progress-card'
  const content = (
    <>
      <span
        className="dsh-progress-brand-tile"
        aria-hidden="true"
        style={{ width: tile, height: tile, ['--dsh-progress-brand' as string]: brand }}
      >
        {mark}
      </span>
      <span className="dsh-progress-card-copy">
        {chips === undefined
          ? <span className="dsh-progress-card-name">{name}</span>
          : (
            <span className="dsh-progress-card-title">
              <span className="dsh-progress-card-name">{name}</span>
              {chips}
            </span>
          )}
        <span className={danger === true ? 'dsh-progress-card-note dsh-progress-note-danger' : 'dsh-progress-card-note'}>
          {note}
        </span>
        {extra}
      </span>
      <span className="dsh-progress-card-side">
        {nav === true
          ? <span className="dsh-progress-nav" data-dsh-part={navPart} aria-hidden="true">{children}</span>
          : children}
      </span>
    </>
  )
  if (nav === true) {
    return (
      <button
        type="button"
        className={className}
        data-dsh-part={part}
        data-enabled={enabled === false ? 'false' : 'true'}
        data-nav="true"
        aria-label={navLabel}
        onClick={onOpen}
      >
        {content}
      </button>
    )
  }
  return (
    <div
      className={className}
      data-dsh-part={part}
      data-enabled={enabled === false ? 'false' : 'true'}
    >
      {content}
    </div>
  )
}

export function ProgressUpdatesSettingsSection(props: ProgressUpdatesSettingsProps): ReactNode {
  const {
    openPanel, close, settings, loadReasoningSeedRoutes, loadPromptInjectionPresets,
    loadContextBreakdown, updateCompactAfterTurn, loadCredentialStorage, updateCredentialStorage, t,
  } = props
  const translate = (key: string): string => (t === undefined ? fallbackTranslate(key) : t(key as never))

  // Render the host-accepted value, not an optimistic guess; a missing form channel still calls the same hooks with a constant empty seat.
  const snapshot = useSyncExternalStore(
    settings?.subscribe ?? NO_SETTINGS_SUBSCRIBE,
    settings?.getSnapshot ?? NO_SETTINGS_READ,
    settings?.getSnapshot ?? NO_SETTINGS_READ,
  )

  type SettingsFailureRow =
    | 'enabled'
    | 'threshold'
    | 'language'
    | 'cacheWarmup'
    | 'cacheWarmupAllProviders'
    | 'retrieval'
  | 'cacheWaitWarmup'
  | 'idleCacheWarmup'
    | 'compactThreshold'
    | 'compactSoftRatio'
    | 'compactDecisionMode'
    | 'compactOnModelRequest'
    | 'compactBeforeCacheExpiry'
    | 'deferredBatchPruning'
    | 'compactionRouteSkipWarmCache'
    | 'rollingCompaction'
    | 'cacheAffinity'
    | 'kimiSpeedAffinity'
    | 'deepseekV41FlashOptimization'
    | 'openModelsOptimization'
    | 'openModelsStateAnchor'
    | 'scaffoldingMode'
    | 'runtimeMeter'
    | 'pollingLoopGuard'
    | 'planModePipeline'
    | 'dispatchExecutionGuard'
    | 'toolRunawayGuard'
    | 'completionObservation'
    | 'completionCheck'
    | 'completionQuestionCheck'
    | 'completionBlockerMarkers'
    | 'reasoningSeed'
    | 'promptInjection'
    | 'mediaTools'
    | 'teamPolicyCacheGuard'
    | 'advisorFeature'
    | 'advisor'
    | 'advisorBudget'
    | 'advisorOutput'
    | 'advisorContext'
    | 'advisorTimeout'
    | 'advisorRetry'
  const [failure, setFailure] = useState<{ row: SettingsFailureRow, text: string } | undefined>(undefined)
  // Only one subpage at a time; each opens from the main list and returns there.
  const [detailView, setDetailView] = useState<'progress' | 'advisor' | 'reasoningSeed' | 'promptInjection' | 'cache' | 'execution' | 'tools' | 'scaffolding' | 'contextInspector' | 'credentialStorage' | null>(null)
  // Main-list filter; it also matches setting names inside each subpage.
  const [settingsQuery, setSettingsQuery] = useState('')
  const [reasoningSeedCatalog, setReasoningSeedCatalog] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error'
    routes: readonly ReasoningSeedRouteOption[]
  }>({ status: 'idle', routes: [] })
  const [reasoningSeedProviders, setReasoningSeedProviders] = useState<readonly ReasoningSeedProviderInfo[]>([])
  const [reasoningSeedNames, setReasoningSeedNames] = useState<ReasoningSeedNameMemory>(() => readReasoningSeedNames())
  // Provider groups start collapsed; the header count still shows how many routes are on.
  const [expandedSeedGroups, setExpandedSeedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [promptInjectionPresets, setPromptInjectionPresets] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error'
    presets: readonly PromptInjectionPresetOption[]
  }>({ status: 'idle', presets: [] })
  const [promptInjectionDraft, setPromptInjectionDraft] = useState<string | undefined>(undefined)
  const [promptInjectionExcludePresetsDraft, setPromptInjectionExcludePresetsDraft] = useState<string | undefined>(undefined)
  const [promptInjectionExcludeSessionsDraft, setPromptInjectionExcludeSessionsDraft] = useState<string | undefined>(undefined)
  const [promptInjectionPresetSaving, setPromptInjectionPresetSaving] = useState(false)
  const [credentialStorage, setCredentialStorage] = useState<{ status: 'idle' | 'loading' | 'ready' | 'error', value?: PoolStorageDto }>({ status: 'idle' })
  const [credentialStorageSaving, setCredentialStorageSaving] = useState(false)
  const [credentialStorageError, setCredentialStorageError] = useState<string | undefined>(undefined)
  const toggleSeedGroup = (provider: string): void => {
    const id = provider.trim().toLowerCase()
    setExpandedSeedGroups((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const loadCredentialStorageStatus = async (): Promise<void> => {
    if (loadCredentialStorage === undefined) {
      setCredentialStorage({ status: 'error' })
      setCredentialStorageError(translate('settingsCredentialStorageUnavailable'))
      return
    }
    setCredentialStorage((current) => ({ status: 'loading', ...(current.value === undefined ? {} : { value: current.value }) }))
    setCredentialStorageError(undefined)
    try {
      setCredentialStorage({ status: 'ready', value: await loadCredentialStorage() })
    } catch (error) {
      setCredentialStorage({ status: 'error' })
      setCredentialStorageError(error instanceof Error && error.message !== '' ? error.message : translate('settingsCredentialStorageUnavailable'))
    }
  }
  const openCredentialStorageDetail = (): void => {
    setDetailView('credentialStorage')
    if (credentialStorage.status !== 'loading') void loadCredentialStorageStatus()
  }
  const changeCredentialStorage = async (mode: PoolStorageMode): Promise<void> => {
    if (credentialStorageSaving || updateCredentialStorage === undefined) {
      if (updateCredentialStorage === undefined) setCredentialStorageError(translate('settingsCredentialStorageSaveFailed'))
      return
    }
    setCredentialStorageSaving(true)
    setCredentialStorageError(undefined)
    try {
      const next = await updateCredentialStorage(mode)
      setCredentialStorage({ status: 'ready', value: next })
    } catch (error) {
      setCredentialStorageError(error instanceof Error && error.message !== '' ? error.message : translate('settingsCredentialStorageSaveFailed'))
    } finally {
      setCredentialStorageSaving(false)
    }
  }
  useEffect(() => {
    if (loadCredentialStorage !== undefined && credentialStorage.status === 'idle') void loadCredentialStorageStatus()
    // Read once on entry; opening the detail refreshes and save returns the authoritative value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const value = snapshot.value ?? {}
  // No form channel, no answer yet, or a non-writable document: read-only.
  const writable = settings !== undefined && snapshot.status === 'ready' && snapshot.writable
  const enabled = value.progressUpdates !== false
  const promptInjectionEnabled = value.promptInjectionEnabled === true
  const promptInjectionTextValue = typeof value.promptInjectionText === 'string' ? value.promptInjectionText : ''
  const promptInjectionExcludePresetsValue = typeof value.promptInjectionExcludePresets === 'string' ? value.promptInjectionExcludePresets : ''
  const promptInjectionExcludeSessionsValue = typeof value.promptInjectionExcludeSessions === 'string' ? value.promptInjectionExcludeSessions : ''
  useEffect(() => {
    if (promptInjectionExcludePresetsDraft !== undefined && promptInjectionExcludePresetsDraft === promptInjectionExcludePresetsValue) {
      setPromptInjectionExcludePresetsDraft(undefined)
    }
  }, [promptInjectionExcludePresetsDraft, promptInjectionExcludePresetsValue])
  const cacheWarmup = value.cacheWarmup !== false
  const cacheWarmupAllProviders = value.cacheWarmupAllProviders !== false
  const retrieval = value.cacheWarmupRetrieval !== false
  const cacheWaitWarmup = value.cacheWaitWarmup !== false
  const idleEnabled = value.idleCacheWarmup === true
  const scaffoldingMode: ScaffoldingMode = value.scaffoldingMode === 'full' || value.scaffoldingMode === 'minimal'
    ? value.scaffoldingMode
    : 'adaptive'
  const runtimeMeter: RuntimeMeterMode = value.runtimeMeter === 'always' || value.runtimeMeter === 'off'
    ? value.runtimeMeter
    : 'auto'
  const pollingLoopGuard = value.pollingLoopGuard !== false
  const compactSoftRatioValue = typeof value.compactSoftRatio === 'number' && Number.isFinite(value.compactSoftRatio)
    ? value.compactSoftRatio
    : 0.6
  const compactSoftRatioOption = compactSoftRatioValue === 0
    ? '0'
    : (['0.5', '0.6', '0.7', '0.8'].includes(String(Math.round(compactSoftRatioValue * 100) / 100))
      ? String(Math.round(compactSoftRatioValue * 100) / 100)
      : '0.6')
  const compactDecisionMode: CompactDecisionModeOption = value.compactDecisionMode === 'conservative'
    || value.compactDecisionMode === 'aggressive'
    ? value.compactDecisionMode
    : 'cooperative'
  const compactOnModelRequest = value.compactOnModelRequest !== false
  const compactBeforeCacheExpiry = value.compactBeforeCacheExpiry !== false
  const deferredBatchPruning = value.deferredBatchPruning === true
  const compactionRouteSkipWarmCache = value.compactionRouteSkipWarmCache !== false
  const rollingCompaction = value.rollingCompaction !== false
  // Missing key = on, matching the host default; otherwise the UI would show off while affinity still runs.
  const cacheAffinity = value.cacheAffinity !== false
  const kimiSpeedAffinity = value.kimiSpeedAffinity !== false
  // Missing keys = host defaults (both optimizations on, state anchor auto).
  const deepseekV41FlashOptimization = value.deepseekV41FlashOptimization !== false
  const openModelsOptimization = value.openModelsOptimization !== false
  const openModelsStateAnchor: OpenModelsStateAnchorOption = normalizeModelStateAnchorSetting(value.openModelsStateAnchor)
  // Missing key = on, matching the host default; otherwise the UI would show off while plan mode still runs.
  const planModePipeline = value.planModePipeline !== false
  // Missing key = on, matching the host default; otherwise the UI would show off while the guard still runs.
  const dispatchExecutionGuard = value.dispatchExecutionGuard !== false
  // Missing key = on: every line warns, but Kimi's existing hard-stop config stays unchanged.
  const toolRunawayGuard = value.toolRunawayGuard !== false
  const completionObservation = value.completionObservation !== false
  const completionCheck = value.completionCheck === true
  const completionQuestionCheck = value.completionQuestionCheck === true
  const completionBlockerMarkers = value.completionBlockerMarkers === true
  // Missing key = on, matching the registration-time switch, so an upgrade cannot silently lose the media tools.
  const mediaTools = value.mediaTools !== false
  // Echo the two legacy booleans only when `reasoningSeedTargets` is absent; once it exists (even empty), they stop affecting display.
  const explicitReasoningSeedTargets = value.reasoningSeedTargets === undefined
    ? undefined
    : parseReasoningSeedTargets(value.reasoningSeedTargets)
  const legacyReasoningSeedModels: ReasoningSeedModelId[] = []
  if (value.deepseekV41FlashReasoningSeed === true) legacyReasoningSeedModels.push('deepseek-v41-flash')
  if (value.minimaxM4ReasoningSeed === true) legacyReasoningSeedModels.push('minimax-m4')
  // Missing key = CodeArts V4.1 Flash default on; an explicit empty array still means off, and the legacy switch only takes over when explicitly on.
  const reasoningSeedActive = explicitReasoningSeedTargets === undefined
    ? true
    : explicitReasoningSeedTargets.length > 0
  // Missing key = on, matching the host default.
  const teamPolicyCacheGuard = value.teamPolicyCacheGuard !== false
  // Advisor fields fall back to the host schema defaults, so the UI matches runtime.
  const advisorFeatureEnabled = value.advisorFeatureEnabled !== false
  const advisorEnabled = value.advisorEnabled === true
  const advisorBudget = typeof value.advisorSessionTokenBudget === 'number'
    ? value.advisorSessionTokenBudget : ADVISOR_LIMITS.budget.fallback
  const advisorOutput = typeof value.advisorMaxTokens === 'number'
    ? value.advisorMaxTokens : ADVISOR_LIMITS.output.fallback
  const advisorContext = typeof value.advisorContextTokenBudget === 'number'
    ? value.advisorContextTokenBudget : ADVISOR_LIMITS.context.fallback
  const advisorTimeout = typeof value.advisorTimeoutMs === 'number'
    ? value.advisorTimeoutMs : ADVISOR_LIMITS.timeout.fallback
  const advisorRetry = typeof value.advisorMaxRetries === 'number'
    ? value.advisorMaxRetries : ADVISOR_LIMITS.retries.fallback
  const threshold = typeof value.progressUpdatesNudgeThreshold === 'number'
    ? value.progressUpdatesNudgeThreshold
    : NUDGE_THRESHOLD_DEFAULT
  // Only three values are legal; an old config without the key means auto, the host default.
  const language: ProgressUpdatesLanguage = value.progressUpdatesLanguage === 'zh'
    || value.progressUpdatesLanguage === 'en'
    || value.progressUpdatesLanguage === 'ru'
    ? value.progressUpdatesLanguage
    : 'auto'

  // Keep the typed draft while the host has not accepted it, then resync when the host value changes.
  const [draft, setDraft] = useState(() => String(threshold))
  useEffect(() => { setDraft(String(threshold)) }, [threshold])

  // Missing key = 0 (no limit); 1000000 / 100K / 1M are accepted.
  const compactThreshold = typeof value.compactAfterTasksThreshold === 'number'
    ? value.compactAfterTasksThreshold
    : COMPACT_THRESHOLD_DEFAULT
  const [compactThresholdDraft, setCompactThresholdDraft] = useState(() => formatCapacity(compactThreshold))
  useEffect(() => { setCompactThresholdDraft(formatCapacity(compactThreshold)) }, [compactThreshold])

  /** One draft per advisor numeric field; only in-range integers commit, half-typed input stays local. */
  const advisorNumbers = {
    advisorBudget: advisorBudget,
    advisorOutput: advisorOutput,
    advisorContext: advisorContext,
    advisorTimeout: advisorTimeout,
    advisorRetry: advisorRetry,
  } as const
  const [advisorDrafts, setAdvisorDrafts] = useState<Record<string, string>>(
    () => Object.fromEntries(Object.entries(advisorNumbers).map(([key, value]) => [key, String(value)])),
  )
  useEffect(() => {
    setAdvisorDrafts(Object.fromEntries(Object.entries(advisorNumbers).map(([key, value]) => [key, String(value)])))
  }, [advisorBudget, advisorOutput, advisorContext, advisorTimeout, advisorRetry])

  const editAdvisorNumber = (
    row: 'advisorBudget' | 'advisorOutput' | 'advisorContext' | 'advisorTimeout' | 'advisorRetry',
    field: ProgressUpdatesField,
    raw: string,
    bounds: { min: number, max: number },
  ): void => {
    setAdvisorDrafts((prev) => ({ ...prev, [row]: raw }))
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < bounds.min || parsed > bounds.max) return
    write(row, field, parsed)
  }

  const write = (row: SettingsFailureRow, field: ProgressUpdatesField, next: boolean | number | string | readonly string[] | readonly ReasoningSeedTarget[]): Promise<boolean> => {
    setFailure(undefined)
    if (settings === undefined) {
      setFailure({ row, text: translate('settingsUnavailable') })
      return Promise.resolve(false)
    }
    let answer: Promise<boolean>
    try {
      answer = settings.set(field, next)
    } catch (error) {
      setFailure({ row, text: error instanceof Error ? error.message : String(error) })
      return Promise.resolve(false)
    }
    // `false` means rejected or skipped; show it, or an unapplied value would read as effective.
    return Promise.resolve(answer).then(
      (accepted) => {
        if (!accepted) setFailure({ row, text: translate('settingsSaveFailed') })
        return accepted
      },
      (error: unknown) => {
        setFailure({ row, text: error instanceof Error ? error.message : String(error) })
        return false
      },
    )
  }

  /** Keep the subpage available with a retry when the directory read fails. */
  const loadReasoningSeedCatalog = async (): Promise<void> => {
    if (loadReasoningSeedRoutes === undefined) {
      setReasoningSeedCatalog({ status: 'error', routes: [] })
      return
    }
    setReasoningSeedCatalog((current) => ({ status: 'loading', routes: current.routes }))
    try {
      const routes = await loadReasoningSeedRoutes({
        onRoutes: (available) => {
          setReasoningSeedNames(rememberReasoningSeedNames(available))
          setReasoningSeedCatalog({ status: 'loading', routes: available })
        },
        onProviders: (providers) => { setReasoningSeedProviders(providers) },
      })
      setReasoningSeedNames(rememberReasoningSeedNames(routes))
      setReasoningSeedCatalog({ status: 'ready', routes })
    } catch {
      setReasoningSeedCatalog((current) => ({ status: 'error', routes: current.routes }))
    }
  }

  /** Open a subpage; the directory loads on first open only. */
  const openReasoningSeedDetail = (): void => {
    setDetailView('reasoningSeed')
    if (reasoningSeedCatalog.status === 'idle') void loadReasoningSeedCatalog()
  }

  const loadPromptInjectionPresetCatalog = async (): Promise<void> => {
    if (loadPromptInjectionPresets === undefined) {
      setPromptInjectionPresets({ status: 'error', presets: [] })
      return
    }
    setPromptInjectionPresets((current) => ({ status: 'loading', presets: current.presets }))
    try {
      const presets = await loadPromptInjectionPresets()
      setPromptInjectionPresets({ status: 'ready', presets })
    } catch {
      setPromptInjectionPresets({ status: 'error', presets: [] })
    }
  }
  const openPromptInjectionDetail = (): void => {
    setDetailView('promptInjection')
    if (promptInjectionPresets.status === 'idle') void loadPromptInjectionPresetCatalog()
  }
  const savePromptInjectionExcludedPresets = async (next: string): Promise<void> => {
    if (promptInjectionPresetSaving) return
    setPromptInjectionExcludePresetsDraft(next)
    setPromptInjectionPresetSaving(true)
    const accepted = await write('promptInjection', 'promptInjectionExcludePresets', next)
    if (!accepted) setPromptInjectionExcludePresetsDraft(undefined)
    setPromptInjectionPresetSaving(false)
  }
  const promptInjectionDisplayedText = promptInjectionDraft ?? promptInjectionTextValue
  const savePromptInjectionText = (): void => {
    write('promptInjection', 'promptInjectionText', promptInjectionDisplayedText)
    setPromptInjectionDraft(undefined)
  }
  const resetPromptInjectionText = (): void => {
    setPromptInjectionDraft('')
    write('promptInjection', 'promptInjectionText', '')
  }

  const openAdvisorDetail = (): void => { setDetailView('advisor') }

  /** `enable` undefined flips each target; the write keeps directory order, then saved routes the directory lacks. */
  const applyReasoningSeedTargets = (targets: readonly ReasoningSeedTarget[], enable?: boolean): void => {
    const routes = reasoningSeedCatalog.routes
    const catalogKeys = new Set(routes.map((route) => reasoningSeedTargetKey(route)))
    const legacyTargets = routes
      .filter((route) => route.legacyDefault && route.family !== undefined && legacyReasoningSeedModels.includes(route.family))
      .map((route) => ({ provider: route.provider, model: route.model }))
    const current = explicitReasoningSeedTargets
      ?? (legacyTargets.length > 0 ? legacyTargets : [...DEFAULT_REASONING_SEED_TARGETS])
    const keys = new Set(current.map((entry) => reasoningSeedTargetKey(entry)))
    for (const target of targets) {
      const key = reasoningSeedTargetKey(target)
      if (enable ?? !keys.has(key)) keys.add(key)
      else keys.delete(key)
    }
    const catalogTargets = routes.map((route) => ({ provider: route.provider, model: route.model }))
    const extras = (current).filter((entry) => !catalogKeys.has(reasoningSeedTargetKey(entry)))
    write('reasoningSeed', 'reasoningSeedTargets', [
      ...catalogTargets.filter((entry) => keys.has(reasoningSeedTargetKey(entry))),
      ...extras.filter((entry) => keys.has(reasoningSeedTargetKey(entry))),
    ])
  }

  const editThreshold = (raw: string): void => {
    setDraft(raw)
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < NUDGE_THRESHOLD_MIN || parsed > NUDGE_THRESHOLD_MAX) return
    write('threshold', 'progressUpdatesNudgeThreshold', parsed)
  }

  /** While typing, only the draft changes, so every keystroke does not write and trigger K/M echoing. */
  const editCompactThreshold = (raw: string): void => {
    setCompactThresholdDraft(raw)
  }

  const commitCompactThreshold = (): void => {
    const raw = compactThresholdDraft
    const parsed = parseCapacityOrZero(raw)
    if (parsed === null) {
      setCompactThresholdDraft(formatCapacity(compactThreshold))
      return
    }
    setCompactThresholdDraft(formatCapacity(parsed))
    if (parsed === compactThreshold) return
    write('compactThreshold', 'compactAfterTasksThreshold', parsed)
  }

  const open = (): void => {
    // Open the panel before closing settings; the reverse order drops panel focus with the closing shell.
    try {
      openPanel()
    } catch {
      // With no right sidebar the open call throws; the settings page must not fail with it.
    }
    try {
      close()
    } catch {
      // The shell's close callback is missing or stale; the button still performed an open.
    }
  }

  const catalogTargetKeys = new Set(reasoningSeedCatalog.routes.map((route) => reasoningSeedTargetKey(route)))
  const legacyReasoningSeedTargets = reasoningSeedCatalog.routes
    .filter((route) => route.legacyDefault && route.family !== undefined && legacyReasoningSeedModels.includes(route.family))
    .map((route) => ({ provider: route.provider, model: route.model }))
  const configuredReasoningSeedTargets = explicitReasoningSeedTargets
    ?? (legacyReasoningSeedTargets.length > 0 ? legacyReasoningSeedTargets : [...DEFAULT_REASONING_SEED_TARGETS])
  const extraReasoningSeedTargets = reasoningSeedCatalog.status !== 'idle'
    ? configuredReasoningSeedTargets.filter((target) => !catalogTargetKeys.has(reasoningSeedTargetKey(target)))
    : []
  const activeReasoningSeedTargets = explicitReasoningSeedTargets ?? configuredReasoningSeedTargets
  const activeReasoningSeedKeys = new Set(activeReasoningSeedTargets.map((target) => reasoningSeedTargetKey(target)))
  const reasoningSeedGroups = reasoningSeedCatalog.status !== 'idle'
    ? buildReasoningSeedGroups(
      reasoningSeedCatalog.routes,
      extraReasoningSeedTargets,
      reasoningSeedProviders,
      reasoningSeedNames,
      reasoningSeedCatalog.status === 'loading',
    )
    : []
  const unavailable = settings === undefined ? translate('settingsUnavailable') : undefined
  const promptInjectionFailure = failure?.row === 'promptInjection' ? failure.text : undefined
  const promptInjectionNote = unavailable ?? promptInjectionFailure ?? translate('settingsPromptInjectionNote')
  const promptInjectionDanger = unavailable !== undefined || promptInjectionFailure !== undefined
  // Keep the main card showing a failed advisor save after the subpage closes.
  const advisorFailure = failure !== undefined && failure.row.startsWith('advisor') ? failure.text : undefined
  const failureIn = (rows: readonly string[]): string | undefined =>
    failure !== undefined && rows.includes(failure.row) ? failure.text : undefined
  const cacheFailure = failureIn([
    'cacheWarmup', 'cacheWarmupAllProviders', 'retrieval', 'cacheWaitWarmup', 'idleCacheWarmup', 'compactThreshold',
    'compactSoftRatio', 'compactDecisionMode', 'compactOnModelRequest', 'compactBeforeCacheExpiry', 'deferredBatchPruning', 'compactionRouteSkipWarmCache', 'rollingCompaction',
    'cacheAffinity', 'kimiSpeedAffinity', 'deepseekV41FlashOptimization', 'openModelsOptimization', 'openModelsStateAnchor',
  ])
  const scaffoldingFailure = failureIn(['scaffoldingMode', 'runtimeMeter', 'pollingLoopGuard'])
  const executionFailure = failureIn([
    'planModePipeline', 'dispatchExecutionGuard', 'toolRunawayGuard', 'completionObservation',
    'completionCheck', 'completionQuestionCheck', 'completionBlockerMarkers',
  ])
  const toolsFailure = failureIn(['teamPolicyCacheGuard', 'mediaTools'])
  const progressFailure = failureIn(['enabled', 'threshold', 'language'])

  const renderScaffoldingRows = (): ReactNode => (
    <>
      <CardRow
        part="settings-row-scaffolding-mode"
        brand="#4d6bfe"
        mark={<ScaffoldingMark />}
        name={translate('settingsScaffoldingModeName')}
        note={failure?.row === 'scaffoldingMode' ? failure.text : translate('settingsScaffoldingModeNote')}
        danger={failure?.row === 'scaffoldingMode'}
      >
        <select
          className="dsh-progress-select"
          data-dsh-part="settings-scaffolding-mode"
          aria-label={translate('settingsScaffoldingModeName')}
          value={scaffoldingMode}
          disabled={!writable}
          onChange={(event) => { write('scaffoldingMode', 'scaffoldingMode', event.target.value) }}
        >
          <option value="adaptive">{translate('settingsScaffoldingModeAdaptive')}</option>
          <option value="full">{translate('settingsScaffoldingModeFull')}</option>
          <option value="minimal">{translate('settingsScaffoldingModeMinimal')}</option>
        </select>
      </CardRow>

      <CardRow
        part="settings-row-runtime-meter"
        brand="#168a9c"
        mark={<MeterMark />}
        name={translate('settingsRuntimeMeterName')}
        note={failure?.row === 'runtimeMeter' ? failure.text : translate('settingsRuntimeMeterNote')}
        danger={failure?.row === 'runtimeMeter'}
        enabled={runtimeMeter !== 'off'}
      >
        <select
          className="dsh-progress-select"
          data-dsh-part="settings-runtime-meter"
          aria-label={translate('settingsRuntimeMeterName')}
          value={runtimeMeter}
          disabled={!writable}
          onChange={(event) => { write('runtimeMeter', 'runtimeMeter', event.target.value) }}
        >
          <option value="auto">{translate('settingsRuntimeMeterAuto')}</option>
          <option value="always">{translate('settingsRuntimeMeterAlways')}</option>
          <option value="off">{translate('settingsRuntimeMeterOff')}</option>
        </select>
      </CardRow>

      <CardRow
        part="settings-row-polling-loop-guard"
        brand="#c26d2f"
        mark={<DispatchGuardMark />}
        name={translate('settingsPollingLoopGuardName')}
        note={failure?.row === 'pollingLoopGuard' ? failure.text : translate('settingsPollingLoopGuardNote')}
        danger={failure?.row === 'pollingLoopGuard'}
        enabled={pollingLoopGuard}
      >
        <button
          type="button"
          role="switch"
          aria-checked={pollingLoopGuard}
          aria-label={translate('settingsPollingLoopGuardName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-polling-loop-guard-switch"
          disabled={!writable}
          onClick={() => { write('pollingLoopGuard', 'pollingLoopGuard', !pollingLoopGuard) }}
        />
      </CardRow>
    </>
  )

  const credentialStorageBackendLabel = (storage: PoolStorageDto): string => {
    switch (storage.backend) {
      case 'credentials': return translate('settingsCredentialStorageBackendCredentials')
      case 'dpapi': return translate('settingsCredentialStorageBackendDpapi')
      case 'keychain': return translate('settingsCredentialStorageBackendKeychain')
      default: return translate('settingsCredentialStorageBackendKeyring')
    }
  }

  const renderCredentialStorageRows = (): ReactNode => {
    const storage = credentialStorage.value
    const busy = credentialStorageSaving || credentialStorage.status === 'loading'
    return (
      <>
        <CardRow
          part="settings-row-credential-storage"
          brand="#87643c"
          mark={<CacheWarmupMark />}
          name={translate('settingsCredentialStorageGroupName')}
          note={credentialStorageError ?? translate('settingsCredentialStorageNote')}
          danger={credentialStorageError !== undefined}
          enabled={storage?.backend === 'credentials'}
        >
          <select
            className="dsh-progress-select"
            data-dsh-part="settings-credential-storage-select"
            aria-label={translate('settingsCredentialStorageGroupName')}
            value={storage?.mode ?? 'keyring'}
            disabled={busy || storage === undefined}
            onChange={(event) => { void changeCredentialStorage(event.currentTarget.value as PoolStorageMode) }}
          >
            <option value="keyring">{translate('settingsCredentialStorageKeyringOption')}</option>
            <option value="credentials">{translate('settingsCredentialStorageCredentialsOption')}</option>
          </select>
        </CardRow>
        {storage === undefined ? null : (
          <>
            <p className="dsh-progress-hint" data-dsh-part="settings-credential-storage-option-hint">
              {translate(storage.mode === 'keyring'
                ? 'settingsCredentialStorageKeyringHint'
                : 'settingsCredentialStorageCredentialsHint')}
            </p>
            <p className="dsh-progress-hint" data-dsh-part="settings-credential-storage-effective">
              {translate('settingsCredentialStorageEffective').replace('{storage}', credentialStorageBackendLabel(storage))}
            </p>
            {storage.unavailable === 'no-credentials-service' ? (
              <p className="dsh-progress-hint dsh-progress-note-danger" role="alert" data-dsh-part="settings-credential-storage-unavailable">
                {translate('settingsCredentialStorageUnavailable')}
              </p>
            ) : null}
            <p className="dsh-progress-hint" data-dsh-part="settings-credential-storage-warning">
              {translate('settingsCredentialStorageSwitchWarning')}
            </p>
          </>
        )}
      </>
    )
  }

  const renderCacheRows = (): ReactNode => (
    <>
      <CardRow
        part="settings-row-cache-warmup"
        brand="#2f9e6e"
        mark={<CacheWarmupMark />}
        name={translate('settingsCacheWarmupName')}
        note={failure?.row === 'cacheWarmup' ? failure.text : translate('settingsCacheWarmupNote')}
        danger={failure?.row === 'cacheWarmup'}
        enabled={cacheWarmup}
      >
        <button
          type="button"
          role="switch"
          aria-checked={cacheWarmup}
          aria-label={translate('settingsCacheWarmupName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-cache-warmup-switch"
          disabled={!writable}
          onClick={() => { write('cacheWarmup', 'cacheWarmup', !cacheWarmup) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-cache-warmup-all-providers"
        brand="#257d5a"
        mark={<CacheWarmupMark />}
        name={translate('settingsCacheWarmupAllProvidersName')}
        note={failure?.row === 'cacheWarmupAllProviders' ? failure.text : translate('settingsCacheWarmupAllProvidersNote')}
        danger={failure?.row === 'cacheWarmupAllProviders'}
        enabled={cacheWarmup && cacheWarmupAllProviders}
      >
        <button
          type="button"
          role="switch"
          aria-checked={cacheWarmupAllProviders}
          aria-label={translate('settingsCacheWarmupAllProvidersName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-cache-warmup-all-providers-switch"
          disabled={!writable}
          onClick={() => { write('cacheWarmupAllProviders', 'cacheWarmupAllProviders', !cacheWarmupAllProviders) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-retrieval"
        brand="#168a9c"
        mark={<RetrievalMark />}
        name={translate('settingsRetrievalName')}
        note={failure?.row === 'retrieval' ? failure.text : translate('settingsRetrievalNote')}
        danger={failure?.row === 'retrieval'}
        enabled={retrieval}
      >
        <button
          type="button"
          role="switch"
          aria-checked={retrieval}
          aria-label={translate('settingsRetrievalName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-retrieval-switch"
          disabled={!writable}
          onClick={() => { write('retrieval', 'cacheWarmupRetrieval', !retrieval) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-cache-wait-warmup"
        brand="#d97724"
        mark={<CacheWaitWarmupMark />}
        name={translate('settingsCacheWaitWarmupName')}
        note={failure?.row === 'cacheWaitWarmup' ? failure.text : translate('settingsCacheWaitWarmupNote')}
        danger={failure?.row === 'cacheWaitWarmup'}
        enabled={cacheWaitWarmup}
      >
        <button
          type="button"
          role="switch"
          aria-checked={cacheWaitWarmup}
          aria-label={translate('settingsCacheWaitWarmupName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-cache-wait-warmup-switch"
          disabled={!writable}
          onClick={() => { write('cacheWaitWarmup', 'cacheWaitWarmup', !cacheWaitWarmup) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-idle-cache-warmup"
        brand="#d97724"
        mark={<CacheWaitWarmupMark />}
        name={translate('settingsIdleWarmupName')}
        note={failure?.row === 'idleCacheWarmup' ? failure.text : translate('settingsIdleWarmupNote')}
        danger={failure?.row === 'idleCacheWarmup'}
        enabled={idleEnabled}
      >
        <button
          type="button" role="switch" aria-checked={idleEnabled}
          aria-label={translate('settingsIdleWarmupName')}
          className="dsh-progress-switch" data-dsh-part="settings-idle-cache-warmup-switch"
          disabled={!writable}
          onClick={() => write('idleCacheWarmup', 'idleCacheWarmup', !idleEnabled)}
        />
      </CardRow>
      {idleEnabled && ([
          ['idleCacheWarmupMaxCount', 'settingsIdleCount', [1, 2, 3, 4, 5, 6]],
          ['idleCacheWarmupMaxMinutes', 'settingsIdleMinutes', [15, 30, 60, 90, 120, 180, 240]],
          ['idleCacheWarmupMinTokens', 'settingsIdleTokens', [1024, 4096, 16_384, 32_768, 65_536, 131_072]],
      ] as const).map(([field, label, choices]) => {
        const current = value[field] ?? IDLE_WARMUP_DEFAULTS[field]
        return (
          <CardRow key={field} part={`settings-row-${field}`} brand="#d97724" mark={<CacheWaitWarmupMark />}
            name={translate(label)} note="">
            <select className="dsh-progress-select" aria-label={translate(label)} disabled={!writable}
              value={current} data-dsh-part={`settings-${field}`}
              onChange={event => write('idleCacheWarmup', field, Number(event.target.value))}>
              {[...new Set([...choices, current])].sort((a, b) => a - b).map(n => (
                <option key={n} value={n}>{n.toLocaleString()}</option>
              ))}
            </select>
          </CardRow>
        )
      })}

      <CardRow
        part="settings-row-compact-threshold"
        brand="#a15c34"
        mark={<CompactThresholdMark />}
        name={translate('settingsCompactThresholdName')}
        note={failure?.row === 'compactThreshold' ? failure.text : translate('settingsCompactThresholdNote')}
        danger={failure?.row === 'compactThreshold'}
      >
        <input
          type="text"
          autoComplete="off"
          spellCheck={false}
          className="dsh-progress-number dsh-progress-number-wide"
          data-dsh-part="settings-compact-threshold"
          aria-label={translate('settingsCompactThresholdName')}
          value={compactThresholdDraft}
          disabled={!writable}
          onChange={(event) => { editCompactThreshold(event.target.value) }}
          onBlur={commitCompactThreshold}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            event.preventDefault()
            commitCompactThreshold()
          }}
        />
      </CardRow>

      <CardRow
        part="settings-row-compact-soft-ratio"
        brand="#8f5430"
        mark={<CompactThresholdMark />}
        name={translate('settingsCompactSoftRatioName')}
        note={failure?.row === 'compactSoftRatio' ? failure.text : translate('settingsCompactSoftRatioNote')}
        danger={failure?.row === 'compactSoftRatio'}
        enabled={compactSoftRatioOption !== '0'}
      >
        <select
          className="dsh-progress-select"
          data-dsh-part="settings-compact-soft-ratio"
          aria-label={translate('settingsCompactSoftRatioName')}
          value={compactSoftRatioOption}
          disabled={!writable}
          onChange={(event) => { write('compactSoftRatio', 'compactSoftRatio', Number(event.target.value)) }}
        >
          <option value="0.5">{translate('settingsCompactSoftRatio50')}</option>
          <option value="0.6">{translate('settingsCompactSoftRatio60')}</option>
          <option value="0.7">{translate('settingsCompactSoftRatio70')}</option>
          <option value="0.8">{translate('settingsCompactSoftRatio80')}</option>
          <option value="0">{translate('settingsCompactSoftRatioOff')}</option>
        </select>
      </CardRow>

      <CardRow
        part="settings-row-compact-decision-mode"
        brand="#7d4a2b"
        mark={<CompactThresholdMark />}
        name={translate('settingsCompactDecisionModeName')}
        note={failure?.row === 'compactDecisionMode' ? failure.text : translate('settingsCompactDecisionModeNote')}
        danger={failure?.row === 'compactDecisionMode'}
      >
        <select
          className="dsh-progress-select"
          data-dsh-part="settings-compact-decision-mode"
          aria-label={translate('settingsCompactDecisionModeName')}
          value={compactDecisionMode}
          disabled={!writable}
          onChange={(event) => { write('compactDecisionMode', 'compactDecisionMode', event.target.value) }}
        >
          <option value="conservative">{translate('settingsCompactDecisionModeConservative')}</option>
          <option value="cooperative">{translate('settingsCompactDecisionModeCooperative')}</option>
          <option value="aggressive">{translate('settingsCompactDecisionModeAggressive')}</option>
        </select>
      </CardRow>

      <CardRow
        part="settings-row-compact-on-model-request"
        brand="#7d4a2b"
        mark={<CompactThresholdMark />}
        name={translate('settingsCompactOnModelRequestName')}
        note={failure?.row === 'compactOnModelRequest' ? failure.text : translate('settingsCompactOnModelRequestNote')}
        danger={failure?.row === 'compactOnModelRequest'}
        enabled={compactOnModelRequest}
      >
        <button
          type="button"
          role="switch"
          aria-checked={compactOnModelRequest}
          aria-label={translate('settingsCompactOnModelRequestName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-compact-on-model-request-switch"
          disabled={!writable}
          onClick={() => { write('compactOnModelRequest', 'compactOnModelRequest', !compactOnModelRequest) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-compact-before-cache-expiry"
        brand="#b86b24"
        mark={<CacheWaitWarmupMark />}
        name={translate('settingsCompactBeforeCacheExpiryName')}
        note={failure?.row === 'compactBeforeCacheExpiry' ? failure.text : translate('settingsCompactBeforeCacheExpiryNote')}
        danger={failure?.row === 'compactBeforeCacheExpiry'}
        enabled={compactBeforeCacheExpiry}
      >
        <button
          type="button"
          role="switch"
          aria-checked={compactBeforeCacheExpiry}
          aria-label={translate('settingsCompactBeforeCacheExpiryName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-compact-before-cache-expiry-switch"
          disabled={!writable}
          onClick={() => { write('compactBeforeCacheExpiry', 'compactBeforeCacheExpiry', !compactBeforeCacheExpiry) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-deferred-batch-pruning"
        brand="#2d7c7a"
        mark={<CacheWarmupMark />}
        name={translate('settingsDeferredBatchPruningName')}
        note={failure?.row === 'deferredBatchPruning' ? failure.text : translate('settingsDeferredBatchPruningNote')}
        danger={failure?.row === 'deferredBatchPruning'}
        enabled={deferredBatchPruning}
      >
        <button
          type="button"
          role="switch"
          aria-checked={deferredBatchPruning}
          aria-label={translate('settingsDeferredBatchPruningName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-deferred-batch-pruning-switch"
          disabled={!writable}
          onClick={() => { write('deferredBatchPruning', 'deferredBatchPruning', !deferredBatchPruning) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-compaction-route-skip-warm-cache"
        brand="#24734d"
        mark={<CacheAffinityMark />}
        name={translate('settingsCompactionRouteSkipWarmCacheName')}
        note={failure?.row === 'compactionRouteSkipWarmCache' ? failure.text : translate('settingsCompactionRouteSkipWarmCacheNote')}
        danger={failure?.row === 'compactionRouteSkipWarmCache'}
        enabled={compactionRouteSkipWarmCache}
      >
        <button
          type="button"
          role="switch"
          aria-checked={compactionRouteSkipWarmCache}
          aria-label={translate('settingsCompactionRouteSkipWarmCacheName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-compaction-route-skip-warm-cache-switch"
          disabled={!writable}
          onClick={() => { write('compactionRouteSkipWarmCache', 'compactionRouteSkipWarmCache', !compactionRouteSkipWarmCache) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-rolling-compaction"
        brand="#2d7c7a"
        mark={<CacheWarmupMark />}
        name={translate('settingsRollingCompactionName')}
        note={failure?.row === 'rollingCompaction' ? failure.text : translate('settingsRollingCompactionNote')}
        danger={failure?.row === 'rollingCompaction'}
        enabled={rollingCompaction}
      >
        <button
          type="button"
          role="switch"
          aria-checked={rollingCompaction}
          aria-label={translate('settingsRollingCompactionName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-rolling-compaction-switch"
          disabled={!writable}
          onClick={() => { write('rollingCompaction', 'rollingCompaction', !rollingCompaction) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-cache-affinity"
        brand="#1f7a52"
        mark={<CacheAffinityMark />}
        name={translate('settingsCacheAffinityName')}
        note={failure?.row === 'cacheAffinity' ? failure.text : translate('settingsCacheAffinityNote')}
        danger={failure?.row === 'cacheAffinity'}
        enabled={cacheAffinity}
      >
        <button
          type="button"
          role="switch"
          aria-checked={cacheAffinity}
          aria-label={translate('settingsCacheAffinityName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-cache-affinity-switch"
          disabled={!writable}
          onClick={() => { write('cacheAffinity', 'cacheAffinity', !cacheAffinity) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-kimi-speed-affinity"
        brand="#1f7a52"
        mark={<CacheAffinityMark />}
        name={translate('settingsKimiSpeedAffinityName')}
        note={failure?.row === 'kimiSpeedAffinity' ? failure.text : translate('settingsKimiSpeedAffinityNote')}
        danger={failure?.row === 'kimiSpeedAffinity'}
        enabled={kimiSpeedAffinity}
      >
        <button
          type="button"
          role="switch"
          aria-checked={kimiSpeedAffinity}
          aria-label={translate('settingsKimiSpeedAffinityName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-kimi-speed-affinity-switch"
          disabled={!writable}
          onClick={() => { write('kimiSpeedAffinity', 'kimiSpeedAffinity', !kimiSpeedAffinity) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-deepseek-v41-flash-optimization"
        brand="#4d6bfe"
        mark={<DeepSeekFlashMark />}
        name={translate('settingsDeepSeekV41FlashOptimizationName')}
        note={failure?.row === 'deepseekV41FlashOptimization'
          ? failure.text
          : translate('settingsDeepSeekV41FlashOptimizationNote')}
        danger={failure?.row === 'deepseekV41FlashOptimization'}
        enabled={deepseekV41FlashOptimization}
      >
        <button
          type="button"
          role="switch"
          aria-checked={deepseekV41FlashOptimization}
          aria-label={translate('settingsDeepSeekV41FlashOptimizationName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-deepseek-v41-flash-optimization-switch"
          disabled={!writable}
          onClick={() => { write('deepseekV41FlashOptimization', 'deepseekV41FlashOptimization', !deepseekV41FlashOptimization) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-open-models-optimization"
        brand="#6c5ce7"
        mark={<OpenModelsMark />}
        name={translate('settingsOpenModelsOptimizationName')}
        note={failure?.row === 'openModelsOptimization'
          ? failure.text
          : translate('settingsOpenModelsOptimizationNote')}
        danger={failure?.row === 'openModelsOptimization'}
        enabled={openModelsOptimization}
      >
        <button
          type="button"
          role="switch"
          aria-checked={openModelsOptimization}
          aria-label={translate('settingsOpenModelsOptimizationName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-open-models-optimization-switch"
          disabled={!writable}
          onClick={() => { write('openModelsOptimization', 'openModelsOptimization', !openModelsOptimization) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-open-models-state-anchor"
        brand="#2b7a9b"
        mark={<StateAnchorMark />}
        name={translate('settingsOpenModelsStateAnchorName')}
        note={failure?.row === 'openModelsStateAnchor'
          ? failure.text
          : translate('settingsOpenModelsStateAnchorNote')}
        danger={failure?.row === 'openModelsStateAnchor'}
        enabled={(deepseekV41FlashOptimization || openModelsOptimization) && openModelsStateAnchor !== 'off'}
      >
        <select
          className="dsh-progress-select"
          data-dsh-part="settings-open-models-state-anchor"
          aria-label={translate('settingsOpenModelsStateAnchorName')}
          value={openModelsStateAnchor}
          disabled={!writable}
          onChange={(event) => { write('openModelsStateAnchor', 'openModelsStateAnchor', event.target.value) }}
        >
          <option value="auto">{translate('settingsOpenModelsStateAnchorAuto')}</option>
          <option value="recovery">{translate('settingsOpenModelsStateAnchorRecovery')}</option>
          <option value="full">{translate('settingsOpenModelsStateAnchorFull')}</option>
          <option value="off">{translate('settingsOpenModelsStateAnchorOff')}</option>
        </select>
      </CardRow>
    </>
  )

  const renderExecutionRows = (): ReactNode => (
    <>
      <CardRow
        part="settings-row-plan-mode-pipeline"
        brand="#566179"
        mark={<PlanModeMark />}
        name={translate('settingsPlanModePipelineName')}
        note={failure?.row === 'planModePipeline' ? failure.text : translate('settingsPlanModePipelineNote')}
        danger={failure?.row === 'planModePipeline'}
        enabled={planModePipeline}
      >
        <button
          type="button"
          role="switch"
          aria-checked={planModePipeline}
          aria-label={translate('settingsPlanModePipelineName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-plan-mode-pipeline-switch"
          disabled={!writable}
          onClick={() => { write('planModePipeline', 'planModePipeline', !planModePipeline) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-dispatch-execution-guard"
        brand="#3b7a9e"
        mark={<DispatchGuardMark />}
        name={translate('settingsDispatchExecutionGuardName')}
        note={failure?.row === 'dispatchExecutionGuard' ? failure.text : translate('settingsDispatchExecutionGuardNote')}
        danger={failure?.row === 'dispatchExecutionGuard'}
        enabled={dispatchExecutionGuard}
      >
        <button
          type="button"
          role="switch"
          aria-checked={dispatchExecutionGuard}
          aria-label={translate('settingsDispatchExecutionGuardName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-dispatch-execution-guard-switch"
          disabled={!writable}
          onClick={() => { write('dispatchExecutionGuard', 'dispatchExecutionGuard', !dispatchExecutionGuard) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-tool-runaway-guard"
        brand="#a15c34"
        mark={<DispatchGuardMark />}
        name={translate('settingsToolRunawayGuardName')}
        note={failure?.row === 'toolRunawayGuard' ? failure.text : translate('settingsToolRunawayGuardNote')}
        danger={failure?.row === 'toolRunawayGuard'}
        enabled={toolRunawayGuard}
      >
        <button
          type="button"
          role="switch"
          aria-checked={toolRunawayGuard}
          aria-label={translate('settingsToolRunawayGuardName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-tool-runaway-guard-switch"
          disabled={!writable}
          onClick={() => { write('toolRunawayGuard', 'toolRunawayGuard', !toolRunawayGuard) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-completion-observation"
        brand="#487f9d"
        mark={<DispatchGuardMark />}
        name={translate('settingsCompletionObservationName')}
        note={failure?.row === 'completionObservation' ? failure.text : translate('settingsCompletionObservationNote')}
        danger={failure?.row === 'completionObservation'}
        enabled={completionObservation}
      >
        <button type="button" role="switch" aria-checked={completionObservation} aria-label={translate('settingsCompletionObservationName')} className="dsh-progress-switch" data-dsh-part="settings-completion-observation-switch" disabled={!writable} onClick={() => { write('completionObservation', 'completionObservation', !completionObservation) }} />
      </CardRow>

      <CardRow
        part="settings-row-completion-check"
        brand="#9a6b38"
        mark={<DispatchGuardMark />}
        name={translate('settingsCompletionCheckName')}
        note={failure?.row === 'completionCheck' ? failure.text : translate('settingsCompletionCheckNote')}
        danger={failure?.row === 'completionCheck'}
        enabled={completionCheck}
      >
        <button type="button" role="switch" aria-checked={completionCheck} aria-label={translate('settingsCompletionCheckName')} className="dsh-progress-switch" data-dsh-part="settings-completion-check-switch" disabled={!writable} onClick={() => { write('completionCheck', 'completionCheck', !completionCheck) }} />
      </CardRow>

      <CardRow
        part="settings-row-completion-question-check"
        brand="#7566a8"
        mark={<DispatchGuardMark />}
        name={translate('settingsCompletionQuestionCheckName')}
        note={failure?.row === 'completionQuestionCheck' ? failure.text : translate('settingsCompletionQuestionCheckNote')}
        danger={failure?.row === 'completionQuestionCheck'}
        enabled={completionQuestionCheck}
      >
        <button type="button" role="switch" aria-checked={completionQuestionCheck} aria-label={translate('settingsCompletionQuestionCheckName')} className="dsh-progress-switch" data-dsh-part="settings-completion-question-check-switch" disabled={!writable} onClick={() => { write('completionQuestionCheck', 'completionQuestionCheck', !completionQuestionCheck) }} />
      </CardRow>

      <CardRow
        part="settings-row-completion-blocker-markers"
        brand="#8b5d78"
        mark={<DispatchGuardMark />}
        name={translate('settingsCompletionBlockerMarkersName')}
        note={failure?.row === 'completionBlockerMarkers' ? failure.text : translate('settingsCompletionBlockerMarkersNote')}
        danger={failure?.row === 'completionBlockerMarkers'}
        enabled={completionBlockerMarkers}
      >
        <button type="button" role="switch" aria-checked={completionBlockerMarkers} aria-label={translate('settingsCompletionBlockerMarkersName')} className="dsh-progress-switch" data-dsh-part="settings-completion-blocker-markers-switch" disabled={!writable} onClick={() => { write('completionBlockerMarkers', 'completionBlockerMarkers', !completionBlockerMarkers) }} />
      </CardRow>

    </>
  )

  const renderToolsRows = (): ReactNode => (
    <>
      <CardRow
        part="settings-row-team-policy-cache-guard"
        brand="#8a5a9e"
        mark={<TeamBoardMark />}
        name={translate('settingsTeamPolicyCacheGuardName')}
        note={failure?.row === 'teamPolicyCacheGuard' ? failure.text : translate('settingsTeamPolicyCacheGuardNote')}
        danger={failure?.row === 'teamPolicyCacheGuard'}
        enabled={teamPolicyCacheGuard}
      >
        <button
          type="button"
          role="switch"
          aria-checked={teamPolicyCacheGuard}
          aria-label={translate('settingsTeamPolicyCacheGuardName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-team-policy-cache-guard-switch"
          disabled={!writable}
          onClick={() => { write('teamPolicyCacheGuard', 'teamPolicyCacheGuard', !teamPolicyCacheGuard) }}
        />
      </CardRow>

      <CardRow
        part="settings-row-media-tools"
        brand="#9b6a43"
        mark={<MediaToolsMark />}
        name={translate('settingsMediaToolsName')}
        note={unavailable
          ?? (failure?.row === 'mediaTools' ? failure.text : translate('settingsMediaToolsNote'))}
        danger={failure?.row === 'mediaTools' || unavailable !== undefined}
        enabled={mediaTools}
      >
        <button
          type="button"
          role="switch"
          aria-checked={mediaTools}
          aria-label={translate('settingsMediaToolsName')}
          className="dsh-progress-switch"
          data-dsh-part="settings-media-tools-switch"
          disabled={!writable}
          onClick={() => { write('mediaTools', 'mediaTools', !mediaTools) }}
        />
      </CardRow>
    </>
  )

  if (detailView === 'progress') {
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-progress-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-progress-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsGroupBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsEnabledName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsProgressDetailHint')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          <CardRow
            part="settings-row-enabled"
            brand="#4d6bfe"
            mark={<ProgressMark />}
            name={translate('settingsEnabledName')}
            note={unavailable
              ?? (failure?.row === 'enabled' ? failure.text : translate('settingsEnabledNote'))}
            danger={failure?.row === 'enabled' || unavailable !== undefined}
            enabled={enabled}
          >
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={translate('settingsEnabledName')}
              className="dsh-progress-switch"
              data-dsh-part="settings-switch"
              disabled={!writable}
              onClick={() => { write('enabled', 'progressUpdates', !enabled) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-threshold"
            brand="#2f9e6e"
            mark={<ThresholdMark />}
            name={translate('settingsThresholdName')}
            note={failure?.row === 'threshold' ? failure.text : translate('settingsThresholdNote')}
            danger={failure?.row === 'threshold'}
          >
            <input
              type="number"
              inputMode="numeric"
              min={NUDGE_THRESHOLD_MIN}
              max={NUDGE_THRESHOLD_MAX}
              step={1}
              className="dsh-progress-number"
              data-dsh-part="settings-threshold"
              aria-label={translate('settingsThresholdName')}
              value={draft}
              disabled={!writable}
              onChange={(event) => { editThreshold(event.target.value) }}
              onBlur={() => { setDraft(String(threshold)) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-language"
            brand="#c26d2f"
            mark={<LanguageMark />}
            name={translate('settingsLanguageName')}
            note={failure?.row === 'language' ? failure.text : translate('settingsLanguageNote')}
            danger={failure?.row === 'language'}
          >
            <select
              className="dsh-progress-select"
              data-dsh-part="settings-language"
              aria-label={translate('settingsLanguageName')}
              value={language}
              disabled={!writable}
              onChange={(event) => { write('language', 'progressUpdatesLanguage', event.target.value) }}
            >
              <option value="auto">{translate('settingsLanguageAuto')}</option>
              <option value="zh">{translate('settingsLanguageZh')}</option>
              <option value="en">{translate('settingsLanguageEn')}</option>
              {/* Forced language, not UI language: 'auto' follows the conversation, while this is for Russian output in another UI language. */}
              <option value="ru">{translate('settingsLanguageRu')}</option>
            </select>
          </CardRow>

          <CardRow
            part="settings-row-panel"
            brand="#7c6aef"
            mark={<PanelMark />}
            name={translate('settingsPanelName')}
            note={translate('settingsPanelNote')}
          >
            <button
              type="button"
              className="dsh-progress-open"
              data-dsh-part="settings-open"
              onClick={open}
            >
              {translate('settingsOpen')}
            </button>
            <span className="dsh-progress-chevron" aria-hidden="true"><Chevron /></span>
          </CardRow>
        </div>
      </div>
    )
  }

  if (detailView === 'scaffolding') {
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-scaffolding-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-scaffolding-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsGroupBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsScaffoldingGroupName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsScaffoldingGroupDetailHint')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          {renderScaffoldingRows()}
        </div>
      </div>
    )
  }

  if (detailView === 'contextInspector') {
    return (
      <ContextInspectorDetail
        translate={translate}
        onBack={() => { setDetailView(null) }}
        backIcon={<Chevron />}
        loadContextBreakdown={loadContextBreakdown}
        updateCompactAfterTurn={updateCompactAfterTurn}
      />
    )
  }

  if (detailView === 'credentialStorage') {
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-credential-storage-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-credential-storage-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsGroupBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsCredentialStorageGroupName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsCredentialStorageGroupNote')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          {renderCredentialStorageRows()}
        </div>
      </div>
    )
  }

  if (detailView === 'cache') {
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-cache-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-cache-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsGroupBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsCacheGroupName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsCacheGroupNote')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          {renderCacheRows()}
        </div>
      </div>
    )
  }

  if (detailView === 'execution') {
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-execution-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-execution-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsGroupBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsExecutionGroupName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsExecutionGroupNote')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          {renderExecutionRows()}
        </div>
      </div>
    )
  }

  if (detailView === 'tools') {
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-tools-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-tools-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsGroupBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsToolsGroupName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsToolsGroupNote')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          {renderToolsRows()}
        </div>
      </div>
    )
  }

if (detailView === 'advisor') {
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-advisor-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-advisor-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsAdvisorBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsAdvisorEnabledName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsAdvisorDetailHint')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          <CardRow
            part="settings-row-advisor-feature"
            brand="#3f7d8c"
            mark={<AdvisorMark />}
            name={translate('settingsAdvisorFeatureName')}
            note={unavailable
              ?? (failure?.row === 'advisorFeature' ? failure.text : translate('settingsAdvisorFeatureNote'))}
            danger={failure?.row === 'advisorFeature' || unavailable !== undefined}
            enabled={advisorFeatureEnabled}
          >
            <button
              type="button"
              role="switch"
              aria-checked={advisorFeatureEnabled}
              aria-label={translate('settingsAdvisorFeatureName')}
              className="dsh-progress-switch"
              data-dsh-part="settings-advisor-feature-switch"
              disabled={!writable}
              onClick={() => { write('advisorFeature', 'advisorFeatureEnabled', !advisorFeatureEnabled) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-advisor-enabled"
            brand="#3f7d8c"
            mark={<AdvisorMark />}
            name={translate('settingsAdvisorDefaultName')}
            note={unavailable
              ?? (failure?.row === 'advisor' ? failure.text : translate('settingsAdvisorEnabledNote'))}
            danger={failure?.row === 'advisor' || unavailable !== undefined}
            enabled={advisorEnabled}
          >
            <button
              type="button"
              role="switch"
              aria-checked={advisorEnabled}
              aria-label={translate('settingsAdvisorDefaultName')}
              className="dsh-progress-switch"
              data-dsh-part="settings-advisor-switch"
              disabled={!writable}
              onClick={() => { write('advisor', 'advisorEnabled', !advisorEnabled) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-advisor-budget"
            brand="#2f7d5c"
            mark={<AdvisorBudgetMark />}
            name={translate('settingsAdvisorSessionBudgetName')}
            note={failure?.row === 'advisorBudget' ? failure.text : translate('settingsAdvisorSessionBudgetNote')}
            danger={failure?.row === 'advisorBudget'}
          >
            <input
              type="number"
              inputMode="numeric"
              min={ADVISOR_LIMITS.budget.min}
              max={ADVISOR_LIMITS.budget.max}
              step={ADVISOR_LIMITS.budget.step}
              className="dsh-progress-number dsh-progress-number-wide"
              data-dsh-part="settings-advisor-budget"
              aria-label={translate('settingsAdvisorSessionBudgetName')}
              value={advisorDrafts['advisorBudget'] ?? String(ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET)}
              disabled={!writable}
              onChange={(event) => { editAdvisorNumber('advisorBudget', 'advisorSessionTokenBudget', event.target.value, ADVISOR_LIMITS.budget) }}
              onBlur={() => { setAdvisorDrafts((prev) => ({ ...prev, advisorBudget: String(advisorBudget) })) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-advisor-output"
            brand="#4d6bfe"
            mark={<AdvisorOutputMark />}
            name={translate('settingsAdvisorMaxTokensName')}
            note={failure?.row === 'advisorOutput' ? failure.text : translate('settingsAdvisorMaxTokensNote')}
            danger={failure?.row === 'advisorOutput'}
          >
            <input
              type="number"
              inputMode="numeric"
              min={ADVISOR_LIMITS.output.min}
              max={ADVISOR_LIMITS.output.max}
              step={ADVISOR_LIMITS.output.step}
              className="dsh-progress-number dsh-progress-number-wide"
              data-dsh-part="settings-advisor-output"
              aria-label={translate('settingsAdvisorMaxTokensName')}
              value={advisorDrafts['advisorOutput'] ?? '4096'}
              disabled={!writable}
              onChange={(event) => { editAdvisorNumber('advisorOutput', 'advisorMaxTokens', event.target.value, ADVISOR_LIMITS.output) }}
              onBlur={() => { setAdvisorDrafts((prev) => ({ ...prev, advisorOutput: String(advisorOutput) })) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-advisor-context"
            brand="#168a9c"
            mark={<AdvisorContextMark />}
            name={translate('settingsAdvisorContextName')}
            note={failure?.row === 'advisorContext' ? failure.text : translate('settingsAdvisorContextNote')}
            danger={failure?.row === 'advisorContext'}
          >
            <input
              type="number"
              inputMode="numeric"
              min={ADVISOR_LIMITS.context.min}
              max={ADVISOR_LIMITS.context.max}
              step={ADVISOR_LIMITS.context.step}
              className="dsh-progress-number dsh-progress-number-wide"
              data-dsh-part="settings-advisor-context"
              aria-label={translate('settingsAdvisorContextName')}
              value={advisorDrafts['advisorContext'] ?? '100000'}
              disabled={!writable}
              onChange={(event) => { editAdvisorNumber('advisorContext', 'advisorContextTokenBudget', event.target.value, ADVISOR_LIMITS.context) }}
              onBlur={() => { setAdvisorDrafts((prev) => ({ ...prev, advisorContext: String(advisorContext) })) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-advisor-timeout"
            brand="#d97724"
            mark={<AdvisorTimeoutMark />}
            name={translate('settingsAdvisorTimeoutName')}
            note={failure?.row === 'advisorTimeout' ? failure.text : translate('settingsAdvisorTimeoutNote')}
            danger={failure?.row === 'advisorTimeout'}
          >
            <input
              type="number"
              inputMode="numeric"
              min={ADVISOR_LIMITS.timeout.min}
              max={ADVISOR_LIMITS.timeout.max}
              step={ADVISOR_LIMITS.timeout.step}
              className="dsh-progress-number dsh-progress-number-wide"
              data-dsh-part="settings-advisor-timeout"
              aria-label={translate('settingsAdvisorTimeoutName')}
              value={advisorDrafts['advisorTimeout'] ?? '300000'}
              disabled={!writable}
              onChange={(event) => { editAdvisorNumber('advisorTimeout', 'advisorTimeoutMs', event.target.value, ADVISOR_LIMITS.timeout) }}
              onBlur={() => { setAdvisorDrafts((prev) => ({ ...prev, advisorTimeout: String(advisorTimeout) })) }}
            />
          </CardRow>

          <CardRow
            part="settings-row-advisor-retry"
            brand="#7c6aef"
            mark={<AdvisorRetryMark />}
            name={translate('settingsAdvisorRetriesName')}
            note={failure?.row === 'advisorRetry' ? failure.text : translate('settingsAdvisorRetriesNote')}
            danger={failure?.row === 'advisorRetry'}
          >
            <input
              type="number"
              inputMode="numeric"
              min={ADVISOR_LIMITS.retries.min}
              max={ADVISOR_LIMITS.retries.max}
              step={ADVISOR_LIMITS.retries.step}
              className="dsh-progress-number dsh-progress-number-wide"
              data-dsh-part="settings-advisor-retry"
              aria-label={translate('settingsAdvisorRetriesName')}
              value={advisorDrafts['advisorRetry'] ?? '1'}
              disabled={!writable}
              onChange={(event) => { editAdvisorNumber('advisorRetry', 'advisorMaxRetries', event.target.value, ADVISOR_LIMITS.retries) }}
              onBlur={() => { setAdvisorDrafts((prev) => ({ ...prev, advisorRetry: String(advisorRetry) })) }}
            />
          </CardRow>
        </div>
      </div>
    )
  }

  if (detailView === 'promptInjection') {
    const excludedPresetsText = promptInjectionExcludePresetsDraft ?? promptInjectionExcludePresetsValue
    const excludedPresetIds = parsePromptInjectionIdList(excludedPresetsText)
    const excludedPresetKeys = new Set(excludedPresetIds.map((id) => id.toLowerCase()))
    const catalogPresetKeys = new Set(promptInjectionPresets.presets.map((preset) => preset.id.toLowerCase()))
    const legacyExcludedPresets = promptInjectionPresets.status === 'ready' || promptInjectionPresets.status === 'error'
      ? excludedPresetIds.filter((id) => !catalogPresetKeys.has(id.toLowerCase()))
      : []
    const presetControlsDisabled = !writable || promptInjectionPresetSaving
    const showPresetList = (promptInjectionPresets.status === 'ready' && promptInjectionPresets.presets.length > 0) || legacyExcludedPresets.length > 0
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-prompt-injection-detail">
        <div className="dsh-progress-detail-head">
          <button type="button" className="dsh-progress-detail-back" data-dsh-part="settings-prompt-injection-back" onClick={() => { setDetailView(null) }}>
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsGroupBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsPromptInjectionName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsPromptInjectionDetailHint')}</p>
        </div>

        <div className="dsh-progress-cards dsh-progress-cards-detail">
          <CardRow
            part="settings-row-prompt-injection-enabled"
            brand={PROMPT_INJECTION_BRAND}
            mark={<PromptInjectionMark />}
            name={translate('settingsPromptInjectionEnabledName')}
            note={translate('settingsPromptInjectionNote')}
            danger={promptInjectionDanger}
            enabled={promptInjectionEnabled}
          >
            <button
              type="button"
              role="switch"
              aria-checked={promptInjectionEnabled}
              aria-label={`${translate('settingsPromptInjectionName')} · ${translate('settingsPromptInjectionEnabledName')}`}
              className="dsh-progress-switch"
              data-dsh-part="settings-prompt-injection-switch"
              disabled={!writable}
              onClick={() => { void write('promptInjection', 'promptInjectionEnabled', !promptInjectionEnabled) }}
            />
          </CardRow>
        </div>
        {promptInjectionDanger && (
          <div className="dsh-progress-seed-status dsh-progress-seed-status-danger" data-dsh-part="settings-prompt-injection-status">
            <span>{promptInjectionNote}</span>
          </div>
        )}

        <section className="dsh-progress-prompt-panel" data-dsh-part="settings-prompt-injection-editor">
          <div className="dsh-progress-prompt-panel-head">
            <div>
              <h4 className="dsh-progress-prompt-panel-title">{translate('settingsPromptInjectionEditorTitle')}</h4>
              <p className="dsh-progress-hint">{translate('settingsPromptInjectionTextHint')}</p>
            </div>
          </div>
          <textarea
            className="dsh-progress-prompt-textarea"
            data-dsh-part="settings-prompt-injection-text"
            aria-label={translate('settingsPromptInjectionTextLabel')}
            placeholder={translate('settingsPromptInjectionTextPlaceholder')}
            rows={12}
            value={promptInjectionDisplayedText}
            disabled={!writable}
            onChange={(event) => { setPromptInjectionDraft(event.target.value) }}
          />
          <div className="dsh-progress-prompt-toolbar">
            <div className="dsh-progress-prompt-actions">
              <button type="button" className="dsh-progress-open" data-dsh-part="settings-prompt-injection-save" disabled={!writable} onClick={savePromptInjectionText}>{translate('settingsPromptInjectionSave')}</button>
              <button type="button" className="dsh-progress-open" data-dsh-part="settings-prompt-injection-reset" disabled={!writable} onClick={resetPromptInjectionText}>{translate('settingsPromptInjectionReset')}</button>
            </div>
            <span className="dsh-progress-prompt-count">{translate('settingsPromptInjectionLength').replace('{n}', String(promptInjectionDisplayedText.length))}</span>
          </div>
        </section>

        <section className="dsh-progress-prompt-panel" data-dsh-part="settings-prompt-injection-exclusions">
          <div className="dsh-progress-prompt-panel-head">
            <div>
              <h4 className="dsh-progress-prompt-panel-title">{translate('settingsPromptInjectionExclusionsTitle')}</h4>
              <p className="dsh-progress-hint">{translate('settingsPromptInjectionExclusionsHint')}</p>
            </div>
          </div>
          <div className="dsh-progress-prompt-exclusion">
            <div className="dsh-progress-prompt-exclusion-head">
              <div>
                <h5 className="dsh-progress-prompt-exclusion-title">{translate('settingsPromptInjectionExcludePresetsName')}</h5>
                <p className="dsh-progress-hint">{translate('settingsPromptInjectionExcludePresetsHint')}</p>
              </div>
              <div className="dsh-progress-prompt-exclusion-meta">
                <span className="dsh-progress-prompt-preset-summary" role="status">
                  {excludedPresetIds.length === 0
                    ? translate('settingsPromptInjectionPresetSummaryNone')
                    : translate('settingsPromptInjectionPresetSummary').replace('{n}', String(excludedPresetIds.length))}
                </span>
                {excludedPresetIds.length > 0 && (
                  <button type="button" className="dsh-progress-open" data-dsh-part="settings-prompt-injection-presets-clear" disabled={presetControlsDisabled} onClick={() => { void savePromptInjectionExcludedPresets('') }}>
                    {translate('settingsPromptInjectionPresetsClear')}
                  </button>
                )}
              </div>
            </div>
            {promptInjectionPresets.status === 'loading' && (
              <div className="dsh-progress-prompt-catalog-status" role="status">{translate('settingsPromptInjectionPresetsLoading')}</div>
            )}
            {promptInjectionPresets.status === 'error' && (
              <div className="dsh-progress-prompt-catalog-status dsh-progress-prompt-catalog-error" role="alert">
                <span>{translate('settingsPromptInjectionPresetsError')}</span>
                <button type="button" className="dsh-progress-open" data-dsh-part="settings-prompt-injection-presets-retry" onClick={() => { void loadPromptInjectionPresetCatalog() }}>
                  {translate('settingsPromptInjectionPresetsRetry')}
                </button>
              </div>
            )}
            {showPresetList && (
              <div className="dsh-progress-prompt-preset-list" data-dsh-part="settings-prompt-injection-exclude-presets" role="group" aria-label={translate('settingsPromptInjectionExcludePresetsName')}>
                {promptInjectionPresets.status === 'ready' && promptInjectionPresets.presets.map((preset) => {
                  const selected = excludedPresetKeys.has(preset.id.toLowerCase())
                  const displayName = preset.name ?? preset.id
                  return (
                    <label
                      key={preset.id}
                      className="dsh-progress-prompt-preset-option"
                      data-checked={selected ? 'true' : 'false'}
                      data-disabled={presetControlsDisabled ? 'true' : 'false'}
                      title={preset.description}
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        disabled={presetControlsDisabled}
                        data-preset-id={preset.id}
                        onChange={(event) => { void savePromptInjectionExcludedPresets(togglePromptInjectionPresetExcluded(excludedPresetsText, preset.id, event.target.checked)) }}
                      />
                      <span className="dsh-progress-prompt-preset-copy">
                        <span className="dsh-progress-prompt-preset-name">{displayName}</span>
                        {displayName !== preset.id && <span className="dsh-progress-prompt-preset-id">{preset.id}</span>}
                      </span>
                    </label>
                  )
                })}
                {legacyExcludedPresets.map((id) => (
                  <label key={`legacy:${id.toLowerCase()}`} className="dsh-progress-prompt-preset-option" data-checked="true" data-legacy="true" data-disabled={presetControlsDisabled ? 'true' : 'false'}>
                    <input
                      type="checkbox"
                      checked
                      disabled={presetControlsDisabled}
                      data-preset-id={id}
                      onChange={(event) => { void savePromptInjectionExcludedPresets(togglePromptInjectionPresetExcluded(excludedPresetsText, id, event.target.checked)) }}
                    />
                    <span className="dsh-progress-prompt-preset-copy">
                      <span className="dsh-progress-prompt-preset-name">{id}</span>
                      <span className="dsh-progress-prompt-preset-id">{translate('settingsPromptInjectionPresetLegacy')}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
            {promptInjectionPresets.status === 'ready' && promptInjectionPresets.presets.length === 0 && legacyExcludedPresets.length === 0 && (
              <div className="dsh-progress-prompt-catalog-status">{translate('settingsPromptInjectionPresetsEmpty')}</div>
            )}
          </div>
          <div className="dsh-progress-prompt-exclusion">
            <h5 className="dsh-progress-prompt-exclusion-title">{translate('settingsPromptInjectionExcludeSessionsName')}</h5>
            <p className="dsh-progress-hint">{translate('settingsPromptInjectionExcludeSessionsHint')}</p>
            <textarea
              className="dsh-progress-prompt-textarea dsh-progress-prompt-sessions"
              data-dsh-part="settings-prompt-injection-exclude-sessions"
              aria-label={translate('settingsPromptInjectionExcludeSessionsName')}
              rows={3}
              placeholder={translate('settingsPromptInjectionExcludeSessionsPlaceholder')}
              value={promptInjectionExcludeSessionsDraft ?? promptInjectionExcludeSessionsValue}
              disabled={!writable}
              onChange={(event) => { setPromptInjectionExcludeSessionsDraft(event.target.value) }}
              onBlur={() => { void write('promptInjection', 'promptInjectionExcludeSessions', promptInjectionExcludeSessionsDraft ?? promptInjectionExcludeSessionsValue); setPromptInjectionExcludeSessionsDraft(undefined) }}
            />
          </div>
        </section>
      </div>
    )
  }

  if (detailView === 'reasoningSeed') {
    const reasoningSeedError = unavailable
      ?? (snapshot.status === 'ready' && !snapshot.writable ? translate('settingsUnavailable') : undefined)
      ?? (failure?.row === 'reasoningSeed' ? failure.text : undefined)
    return (
      <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings-reasoning-seed-detail">
        <div className="dsh-progress-detail-head">
          <button
            type="button"
            className="dsh-progress-detail-back"
            data-dsh-part="settings-reasoning-seed-back"
            onClick={() => { setDetailView(null) }}
          >
            <span className="dsh-progress-detail-back-icon" aria-hidden="true"><Chevron /></span>
            {translate('settingsReasoningSeedBack')}
          </button>
          <h3 className="dsh-progress-detail-title">{translate('settingsReasoningSeedName')}</h3>
          <p className="dsh-progress-hint">{translate('settingsReasoningSeedDetailHint')}</p>
        </div>

        {reasoningSeedError !== undefined && (
          <p
            className="dsh-progress-seed-status dsh-progress-seed-status-danger"
            role="alert"
            data-dsh-part="settings-reasoning-seed-error"
          >
            {reasoningSeedError}
          </p>
        )}

        {reasoningSeedCatalog.status === 'loading' && (
          <p className="dsh-progress-seed-status" role="status">{translate('settingsReasoningSeedCatalogLoading')}</p>
        )}
        {reasoningSeedCatalog.status === 'error' && (
          <div className="dsh-progress-seed-status" role="alert">
            <span>{translate('settingsReasoningSeedCatalogError')}</span>
            {loadReasoningSeedRoutes !== undefined && (
              <button
                type="button"
                className="dsh-progress-open"
                data-dsh-part="settings-reasoning-seed-retry"
                onClick={() => { void loadReasoningSeedCatalog() }}
              >
                {translate('settingsReasoningSeedRetry')}
              </button>
            )}
          </div>
        )}
        {reasoningSeedCatalog.status === 'ready' && reasoningSeedGroups.length === 0 && (
          <p className="dsh-progress-seed-status" role="status">{translate('settingsReasoningSeedCatalogEmpty')}</p>
        )}

        {reasoningSeedGroups.length > 0 && (
          <div className="dsh-progress-seed-toolbar" data-dsh-part="settings-reasoning-seed-summary">
            <span className="dsh-progress-seed-summary" role="status">
              {activeReasoningSeedTargets.length > 0
                ? translate('settingsReasoningSeedSummary').replace('{n}', String(activeReasoningSeedTargets.length))
                : translate('settingsReasoningSeedSummaryNone')}
            </span>
            <button
              type="button"
              className="dsh-progress-open"
              data-dsh-part="settings-reasoning-seed-clear"
              disabled={!writable || activeReasoningSeedTargets.length === 0}
              onClick={() => { write('reasoningSeed', 'reasoningSeedTargets', []) }}
            >
              {translate('settingsReasoningSeedClearAll')}
            </button>
          </div>
        )}

        {reasoningSeedGroups.length > 0 && (
          <div className="dsh-progress-seed-groups">
            {reasoningSeedGroups.map((group) => {
              const listed = group.rows.some((row) => row.route !== undefined)
              const on = group.rows.filter((row) => activeReasoningSeedKeys.has(reasoningSeedTargetKey(row.target))).length
              const all = on === group.rows.length
              const expanded = expandedSeedGroups.has(group.provider.trim().toLowerCase())
              const routesId = `dsh-progress-seed-routes-${group.provider}`
              const note = listed
                ? translate('settingsReasoningSeedGroupCount').replace('{on}', String(on)).replace('{total}', String(group.rows.length))
                : translate(group.state === 'disabled' ? 'settingsReasoningSeedDisabledNote' : 'settingsReasoningSeedUnlistedNote')
              return (
                <section
                  key={group.provider}
                  className="dsh-progress-seed-group"
                  data-dsh-part={`settings-reasoning-seed-provider-${group.provider}`}
                  data-state={listed ? 'listed' : group.state}
                  data-expanded={expanded ? 'true' : 'false'}
                  aria-label={group.providerName}
                >
                  <div className="dsh-progress-seed-group-head">
                    <button
                      type="button"
                      className="dsh-progress-seed-group-expand"
                      data-dsh-part="settings-reasoning-seed-provider-expand"
                      data-provider={group.provider}
                      aria-expanded={expanded}
                      aria-controls={routesId}
                      onClick={() => { toggleSeedGroup(group.provider) }}
                    >
                      <span className="dsh-progress-seed-group-chevron" aria-hidden="true"><Chevron /></span>
                      <SeedProviderIcon provider={group.provider} name={group.providerName} />
                      <span className="dsh-progress-card-copy">
                        <span className="dsh-progress-seed-group-title">
                          <span className="dsh-progress-card-name">{group.providerName}</span>
                          {!listed && (
                            <span
                              className="dsh-progress-seed-badge"
                              data-state={group.state}
                              data-dsh-part="settings-reasoning-seed-provider-state"
                            >
                              {translate(SEED_STATE_KEYS[group.state])}
                            </span>
                          )}
                        </span>
                        <span className="dsh-progress-card-note">{note}</span>
                      </span>
                    </button>
                    {group.rows.length > 1 && (
                      <button
                        type="button"
                        className="dsh-progress-open"
                        data-dsh-part="settings-reasoning-seed-provider-toggle"
                        data-provider={group.provider}
                        aria-label={`${group.providerName} · ${translate(all ? 'settingsReasoningSeedGroupDisableAll' : 'settingsReasoningSeedGroupEnableAll')}`}
                        disabled={!writable}
                        onClick={() => { applyReasoningSeedTargets(group.rows.map((row) => row.target), !all) }}
                      >
                        {translate(all ? 'settingsReasoningSeedGroupDisableAll' : 'settingsReasoningSeedGroupEnableAll')}
                      </button>
                    )}
                  </div>
                  {expanded && (
                    <div className="dsh-progress-seed-routes" id={routesId} role="group" aria-label={group.providerName}>
                      {group.rows.map((row) => {
                        const active = activeReasoningSeedKeys.has(reasoningSeedTargetKey(row.target))
                        const detail = row.route === undefined && listed
                          ? translate('settingsReasoningSeedRouteUnlisted')
                          : row.detail
                        return (
                          <button
                            key={reasoningSeedTargetKey(row.target)}
                            type="button"
                            role="checkbox"
                            aria-checked={active}
                            aria-label={`${group.providerName} · ${row.name}`}
                            className="dsh-progress-seed-route"
                            data-dsh-part={row.route === undefined ? 'settings-reasoning-seed-route-extra' : 'settings-reasoning-seed-route'}
                            data-provider={row.target.provider}
                            data-model={row.target.model}
                            {...(row.route === undefined ? {} : { 'data-legacy-default': row.route.legacyDefault ? 'true' : 'false' })}
                            disabled={!writable}
                            onClick={() => { applyReasoningSeedTargets([row.target]) }}
                          >
                            <span className="dsh-progress-seed-route-copy">
                              <span className="dsh-progress-seed-route-name">{row.name}</span>
                              {detail !== undefined && <span className="dsh-progress-seed-route-detail">{detail}</span>}
                            </span>
                            <span className="dsh-progress-seed-toggle" aria-hidden="true" />
                          </button>
                        )
                      })}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  type MainSection = 'overview' | 'interaction' | 'runtime' | 'models'
  type ChipTone = 'on' | 'off' | 'warn' | 'info'
  interface MainEntry {
    readonly section: MainSection
    readonly part: string
    readonly configurePart: string
    readonly brand: string
    readonly mark: ReactNode
    readonly name: string
    readonly note: string
    readonly danger?: boolean
    readonly enabled?: boolean
    readonly chips?: ReactNode
    readonly action: string
    readonly onOpen: () => void
    /** Setting names inside the subpage, so a search can land on the group that owns them. */
    readonly subKeys: readonly string[]
  }

  const chip = (text: string, tone: ChipTone): ReactNode => (
    <span className="dsh-progress-chip" data-tone={tone}>{text}</span>
  )
  const onOffChip = (on: boolean): ReactNode => chip(translate(on ? 'settingsStatusOn' : 'settingsStatusOff'), on ? 'on' : 'off')
  const countChip = (flags: readonly boolean[]): ReactNode => {
    const on = flags.filter(Boolean).length
    return chip(
      translate('settingsStatusCount').replace('{on}', String(on)).replace('{total}', String(flags.length)),
      on === 0 ? 'off' : 'on',
    )
  }
  const scaffoldingChipKey = scaffoldingMode === 'full'
    ? 'settingsScaffoldingChipFull'
    : scaffoldingMode === 'minimal' ? 'settingsScaffoldingChipMinimal' : 'settingsScaffoldingChipAdaptive'
  // Save failures stay visible on the main card after the detail page closes.
  const promptInjectionCardNote = promptInjectionDanger ? promptInjectionNote : translate('settingsPromptInjectionCardNote')

  const entries: readonly MainEntry[] = [
    {
      section: 'overview',
      part: 'settings-row-context-inspector-group',
      configurePart: 'settings-context-inspector-configure',
      brand: '#168a9c',
      mark: <ContextInspectorMark />,
      name: translate('settingsContextGroupName'),
      note: translate('settingsContextGroupNote'),
      action: translate('settingsContextInspect'),
      onOpen: () => { setDetailView('contextInspector') },
      subKeys: [],
    },
    {
      section: 'interaction',
      part: 'settings-row-progress-group',
      configurePart: 'settings-progress-configure',
      brand: '#4d6bfe',
      mark: <ProgressMark />,
      name: translate('settingsEnabledName'),
      note: progressFailure ?? translate('settingsProgressGroupNote'),
      danger: progressFailure !== undefined,
      enabled,
      chips: onOffChip(enabled),
      action: translate('settingsGroupConfigure'),
      onOpen: () => { setDetailView('progress') },
      subKeys: ['settingsThresholdName', 'settingsLanguageName', 'settingsPanelName'],
    },
    {
      section: 'interaction',
      part: 'settings-row-advisor',
      configurePart: 'settings-advisor-configure',
      brand: '#3f7d8c',
      mark: <AdvisorMark />,
      name: translate('settingsAdvisorEnabledName'),
      note: unavailable ?? advisorFailure ?? translate('settingsAdvisorCardNote'),
      danger: advisorFailure !== undefined || unavailable !== undefined,
      enabled: advisorFeatureEnabled && advisorEnabled,
      chips: advisorFeatureEnabled ? onOffChip(advisorEnabled) : chip(translate('settingsStatusDisabled'), 'off'),
      action: translate('settingsAdvisorConfigure'),
      onOpen: openAdvisorDetail,
      subKeys: [
        'settingsAdvisorFeatureName', 'settingsAdvisorDefaultName', 'settingsAdvisorSessionBudgetName', 'settingsAdvisorMaxTokensName',
        'settingsAdvisorContextName', 'settingsAdvisorTimeoutName', 'settingsAdvisorRetriesName',
      ],
    },
    {
      section: 'interaction',
      part: 'settings-row-prompt-injection',
      configurePart: 'settings-prompt-injection-configure',
      brand: PROMPT_INJECTION_BRAND,
      mark: <PromptInjectionMark />,
      name: translate('settingsPromptInjectionName'),
      note: promptInjectionCardNote,
      danger: promptInjectionDanger,
      enabled: promptInjectionEnabled,
      chips: onOffChip(promptInjectionEnabled),
      action: translate('settingsGroupConfigure'),
      onOpen: openPromptInjectionDetail,
      subKeys: ['settingsPromptInjectionEnabledName', 'settingsPromptInjectionExcludePresetsName', 'settingsPromptInjectionExcludeSessionsName'],
    },
    {
      section: 'runtime',
      part: 'settings-row-cache-group',
      configurePart: 'settings-cache-configure',
      brand: '#2f9e6e',
      mark: <CacheWarmupMark />,
      name: translate('settingsCacheGroupName'),
      note: cacheFailure ?? translate('settingsCacheGroupNote'),
      danger: cacheFailure !== undefined,
      chips: countChip([
        cacheWarmup, cacheWarmupAllProviders, retrieval, cacheWaitWarmup, idleEnabled, compactOnModelRequest, compactBeforeCacheExpiry, deferredBatchPruning,
        compactionRouteSkipWarmCache, rollingCompaction, cacheAffinity, kimiSpeedAffinity, deepseekV41FlashOptimization, openModelsOptimization,
      ]),
      action: translate('settingsGroupConfigure'),
      onOpen: () => { setDetailView('cache') },
      subKeys: [
        'settingsCacheWarmupName', 'settingsCacheWarmupAllProvidersName', 'settingsRetrievalName', 'settingsCacheWaitWarmupName',
        'settingsIdleWarmupName', 'settingsCompactThresholdName', 'settingsCompactSoftRatioName', 'settingsCompactDecisionModeName',
        'settingsCompactOnModelRequestName', 'settingsCompactBeforeCacheExpiryName', 'settingsDeferredBatchPruningName', 'settingsCompactionRouteSkipWarmCacheName',
        'settingsRollingCompactionName', 'settingsCacheAffinityName', 'settingsKimiSpeedAffinityName',
        'settingsDeepSeekV41FlashOptimizationName', 'settingsOpenModelsOptimizationName', 'settingsOpenModelsStateAnchorName',
      ],
    },
    {
      section: 'runtime',
      part: 'settings-row-execution-group',
      configurePart: 'settings-execution-configure',
      brand: '#566179',
      mark: <DispatchGuardMark />,
      name: translate('settingsExecutionGroupName'),
      note: executionFailure ?? translate('settingsExecutionGroupNote'),
      danger: executionFailure !== undefined,
      chips: countChip([planModePipeline, dispatchExecutionGuard, toolRunawayGuard, completionObservation, completionCheck]),
      action: translate('settingsGroupConfigure'),
      onOpen: () => { setDetailView('execution') },
      subKeys: [
        'settingsPlanModePipelineName', 'settingsDispatchExecutionGuardName', 'settingsToolRunawayGuardName',
        'settingsCompletionObservationName', 'settingsCompletionCheckName', 'settingsCompletionQuestionCheckName',
        'settingsCompletionBlockerMarkersName',
      ],
    },
    {
      section: 'runtime',
      part: 'settings-row-credential-storage-group',
      configurePart: 'settings-credential-storage-configure',
      brand: '#87643c',
      mark: <CacheWarmupMark />,
      name: translate('settingsCredentialStorageGroupName'),
      note: credentialStorageError ?? (credentialStorage.value?.unavailable === 'no-credentials-service'
        ? translate('settingsCredentialStorageUnavailable')
        : translate('settingsCredentialStorageGroupNote')),
      danger: credentialStorageError !== undefined || credentialStorage.value?.unavailable === 'no-credentials-service',
      chips: credentialStorage.value === undefined
        ? chip(translate('settingsCredentialStorageChipGlobal'), 'info')
        : chip(
          credentialStorage.value.mode === 'credentials'
            ? translate('settingsCredentialStorageCredentialsOption')
            : translate('settingsCredentialStorageKeyringOption'),
          credentialStorage.value.unavailable === undefined ? 'info' : 'warn',
        ),
      action: translate('settingsGroupConfigure'),
      onOpen: openCredentialStorageDetail,
      subKeys: [
        'settingsCredentialStorageKeyringOption', 'settingsCredentialStorageCredentialsOption',
        'settingsCredentialStorageKeyringHint', 'settingsCredentialStorageCredentialsHint',
      ],
    },
    {
      section: 'runtime',
      part: 'settings-row-scaffolding-group',
      configurePart: 'settings-scaffolding-configure',
      brand: '#4d6bfe',
      mark: <ScaffoldingMark />,
      name: translate('settingsScaffoldingGroupName'),
      note: scaffoldingFailure ?? translate('settingsScaffoldingGroupNote'),
      danger: scaffoldingFailure !== undefined,
      chips: chip(translate(scaffoldingChipKey), 'info'),
      action: translate('settingsGroupConfigure'),
      onOpen: () => { setDetailView('scaffolding') },
      subKeys: ['settingsScaffoldingModeName', 'settingsRuntimeMeterName', 'settingsPollingLoopGuardName'],
    },
    {
      section: 'models',
      part: 'settings-row-reasoning-seed',
      configurePart: 'settings-reasoning-seed-configure',
      brand: '#7a5cc4',
      mark: <ReasoningSeedMark />,
      name: translate('settingsReasoningSeedName'),
      note: unavailable ?? (failure?.row === 'reasoningSeed' ? failure.text : translate('settingsReasoningSeedNote')),
      danger: failure?.row === 'reasoningSeed' || unavailable !== undefined,
      enabled: reasoningSeedActive,
      chips: (
        <>
          {reasoningSeedActive
            ? chip(translate('settingsStatusModels').replace('{count}', String(activeReasoningSeedTargets.length)), 'on')
            : onOffChip(false)}
          {chip(translate('settingsStatusExperimental'), 'warn')}
        </>
      ),
      action: translate('settingsReasoningSeedConfigure'),
      onOpen: openReasoningSeedDetail,
      subKeys: [],
    },
    {
      section: 'models',
      part: 'settings-row-tools-group',
      configurePart: 'settings-tools-configure',
      brand: '#8a5a9e',
      mark: <TeamBoardMark />,
      name: translate('settingsToolsGroupName'),
      note: toolsFailure ?? translate('settingsToolsGroupNote'),
      danger: toolsFailure !== undefined,
      chips: countChip([teamPolicyCacheGuard, mediaTools]),
      action: translate('settingsGroupConfigure'),
      onOpen: () => { setDetailView('tools') },
      subKeys: ['settingsTeamPolicyCacheGuardName', 'settingsMediaToolsName'],
    },
  ]

  const query = settingsQuery.trim().toLocaleLowerCase()
  const visible = entries.flatMap((entry) => {
    if (query === '') return [{ entry, hits: [] as string[] }]
    const hits = entry.subKeys.map((key) => translate(key)).filter((name) => name.toLocaleLowerCase().includes(query))
    const self = entry.name.toLocaleLowerCase().includes(query) || entry.note.toLocaleLowerCase().includes(query)
    return self || hits.length > 0 ? [{ entry, hits }] : []
  })

  const renderEntry = ({ entry, hits }: { entry: MainEntry, hits: readonly string[] }): ReactNode => (
    <CardRow
      key={entry.part}
      part={entry.part}
      brand={entry.brand}
      mark={entry.mark}
      name={entry.name}
      note={entry.note}
      nav
      navPart={entry.configurePart}
      navLabel={`${entry.name} · ${entry.action}`}
      onOpen={entry.onOpen}
      tile={32}
      {...(entry.section === 'overview' ? { feature: true } : {})}
      {...(entry.danger === undefined ? {} : { danger: entry.danger })}
      {...(entry.enabled === undefined ? {} : { enabled: entry.enabled })}
      {...(entry.chips === undefined ? {} : { chips: entry.chips })}
      {...(hits.length === 0 ? {} : {
        extra: (
          <span className="dsh-progress-card-match">
            {translate('settingsSearchMatches').replace('{items}', hits.join(' · '))}
          </span>
        ),
      })}
    >
      <Chevron />
    </CardRow>
  )

  const sections: readonly { id: Exclude<MainSection, 'overview'>, title: string }[] = [
    { id: 'interaction', title: translate('settingsSectionInteraction') },
    { id: 'runtime', title: translate('settingsSectionRuntime') },
    { id: 'models', title: translate('settingsSectionModels') },
  ]
  const overview = visible.filter((item) => item.entry.section === 'overview')

  return (
    <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings">
      <p className="dsh-progress-hint" data-dsh-part="settings-hint">{translate('settingsHint')}</p>
      <label className="dsh-progress-search">
        <span className="dsh-progress-search-icon" aria-hidden="true"><SearchMark /></span>
        <input
          type="search"
          className="dsh-progress-search-input"
          data-dsh-part="settings-search"
          placeholder={translate('settingsSearchPlaceholder')}
          aria-label={translate('settingsSearchPlaceholder')}
          value={settingsQuery}
          onChange={(event) => { setSettingsQuery(event.currentTarget.value) }}
        />
      </label>
      {overview.map(renderEntry)}
      {sections.map((section) => {
        const rows = visible.filter((item) => item.entry.section === section.id)
        if (rows.length === 0) return null
        return (
          <section key={section.id} className="dsh-progress-section" data-dsh-part={`settings-section-${section.id}`}>
            <h4 className="dsh-progress-section-title">{section.title}</h4>
            <div className="dsh-progress-cards dsh-progress-cards-grouped">
              {rows.map(renderEntry)}
            </div>
          </section>
        )
      })}
      {visible.length === 0 && (
        <p className="dsh-progress-search-empty" data-dsh-part="settings-search-empty">{translate('settingsSearchEmpty')}</p>
      )}
    </div>
  )
}
