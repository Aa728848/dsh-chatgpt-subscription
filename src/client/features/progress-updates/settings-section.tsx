/**
 * 设置页里的「进展更新」分区：说明 + 缓存、计划、执行守卫、工具失控治理、
 * 阈值、语言与面板等卡片行。
 *
 * ## 视觉来源
 *
 * 结构与排版照订阅服务那套 hub 设置页（`../hub/hub-styles.ts` 的 `dsh-hub-card*`
 * 与 `../hub/HubOverview.tsx` 的三行布局）：左侧一个方块标记，中间名称 + 一行
 * 说明，右侧控件。CSS 逐条抄进 `./styles.ts`（方案 B：不做跨包同步）。
 *
 * ## 两级，但都在设置分区内
 *
 * 主列表保留总开关、缓存/执行/团队三个分类入口、顾问、精简思考、阈值、语言与
 * 进展面板入口。三个分类以及顾问、精简思考各有一层二级配置：一级卡片只给摘要与
 * 「配置」，点开后在同一分区内切换为具体字段或模型列表，返回按钮回到主列表。
 * 二级页不会打开设置弹层之外的新面板。
 *
 * ## 数据
 *
 * 开关、阈值与输出语言经 {@link ProgressSettingsForm} 读写（见 `./settings-binding.ts`）：写入
 * 走宿主共享设置表单，三条字段在宿主 `Config` schema 里都是 `volatile()`，保存即
 * 生效，不需要重启插件行。表单通道缺席（没有设置服务的部署）时控件渲染成禁用态，
 * 并在说明行写明原因——宁可不给点，也不做一个存不住的假开关。
 *
 * 文案全部走 locale（本插件 `dsh-progress-updates` 命名空间），组件本身不出现
 * 硬编码文案。
 *
 * @module @eddyskywalker/dsh-chatgpt-subscription/client/progress-updates/settings-section
 */

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  DEFAULT_REASONING_SEED_TARGETS,
  parseReasoningSeedTargets,
  reasoningSeedTargetKey,
  type ReasoningSeedModelId,
  type ReasoningSeedRouteOption,
  type ReasoningSeedTarget,
} from '../../../shared/reasoning-seed-models.ts'
import { fallbackTranslate, type CopySeat } from './updates-panel.tsx'
import { formatCapacity, parseCapacityOrZero } from '../../common/format.ts'
import type {
  ConfigFormSnapshot,
  ProgressSettingsForm,
  ProgressUpdatesField,
  ProgressUpdatesLanguage,
  ProgressUpdatesSettingsValues,
} from './settings-binding.ts'

/** 入口注入给设置页的座位：按 kind 打开侧栏面板。 */
export interface ProgressUpdatesSettingsInjected {
  /** 打开右侧栏的进展面板（阶段一注册的那个 kind）。 */
  openPanel: () => void
  /** 设置表单通道；缺席表示这个部署没有可用的设置服务。 */
  settings?: ProgressSettingsForm
  /** 读取宿主当前可回放的供应商模型目录；缺席时二级页显示不可用。 */
  loadReasoningSeedRoutes?: () => Promise<readonly ReasoningSeedRouteOption[]>
}

/** 设置壳交来的 owner 面：关掉设置面板。 */
export interface SettingsShellProps {
  /** 关掉设置面板（开关状态由壳持有）。 */
  close: () => void
}

/** 组件 props：壳的关闭回调 + 注入的打开动作与表单 + 可选文案座位。 */
export type ProgressUpdatesSettingsProps = ProgressUpdatesSettingsInjected & SettingsShellProps & CopySeat

/** 阈值的允许范围，与宿主 schema（`min(1).max(50)`）一致。 */
export const NUDGE_THRESHOLD_MIN = 1
/** 阈值上限。 */
export const NUDGE_THRESHOLD_MAX = 50
/** 宿主 schema 里的默认阈值（`NUDGE_THRESHOLD`，两处同一个数）。 */
export const NUDGE_THRESHOLD_DEFAULT = 24

/** 压缩阈值默认值：0 表示不限制，与宿主 schema 的默认一致。 */
export const COMPACT_THRESHOLD_DEFAULT = 0

/** 顾问数字字段的范围与默认值，逐项照抄宿主 `Config` schema。 */
export const ADVISOR_LIMITS = {
  budget: { min: 0, max: 10_000_000, step: 1, fallback: 200_000 },
  output: { min: 256, max: 32_768, step: 1, fallback: 4_096 },
  context: { min: 8_000, max: 1_000_000, step: 1, fallback: 100_000 },
  timeout: { min: 1_000, max: 540_000, step: 1, fallback: 540_000 },
  retries: { min: 0, max: 3, step: 1, fallback: 1 },
} as const

/**
 * 没有表单通道时的空快照。写成模块级常量，是因为
 * `useSyncExternalStore` 要求 `getSnapshot` 返回稳定引用。
 */
const NO_SETTINGS_SNAPSHOT: ConfigFormSnapshot<ProgressUpdatesSettingsValues> = Object.freeze({
  status: 'unavailable',
  value: undefined,
  base: undefined,
  user: undefined,
  revision: undefined,
  writable: false,
}) as ConfigFormSnapshot<ProgressUpdatesSettingsValues>

/** 没有表单通道时的订阅（永不回调）。 */
const NO_SETTINGS_SUBSCRIBE = (): (() => void) => () => {}

/** 没有表单通道时的快照读取。 */
const NO_SETTINGS_READ = (): ConfigFormSnapshot<ProgressUpdatesSettingsValues> => NO_SETTINGS_SNAPSHOT

/** 行尾 chevron，与 hub 卡片同一个形状（14px、1.5 描边）。 */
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

/** 第一行的标记：一条带箭头的进展线。 */
function ProgressMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 14.5 8.5 10l3 3L16 8" />
      <path d="M12.4 8H16v3.6" />
    </svg>
  )
}

/** 第二行的标记：三条阈值刻度。 */
function ThresholdMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h12M4 10h8M4 14h5" />
    </svg>
  )
}

/** 第三行的标记：一个地球，对应「输出语言」。 */
function LanguageMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="7" />
      <path d="M3 10h14" />
      <ellipse cx="10" cy="10" rx="3.2" ry="7" />
    </svg>
  )
}

/** 第四行的标记：一块右侧栏面板。 */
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

/** 等待缓存续热那一行的标记：带循环刷新弧线的时钟（周期续热保活）。 */
function CacheWaitWarmupMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6" />
      <path d="M16.5 3.8v2.8h-2.8" />
      <path d="M10 6.8V10l2.2 1.4" />
    </svg>
  )
}

/** 压缩阈值那一行的标记：一条被两侧箭头压向中间的横线（上下文够长才压）。 */
function CompactThresholdMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 10h12" />
      <path d="m7.4 6.4 2.6-2.6 2.6 2.6" />
      <path d="m7.4 13.6 2.6 2.6 2.6-2.6" />
    </svg>
  )
}

/** 账号缓存亲和那一行的标记：号池两层里靠上的那层带勾（优先用缓存还热的账号）。 */
function CacheAffinityMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.8" width="13" height="5" rx="1.6" />
      <rect x="3.5" y="11.2" width="13" height="5" rx="1.6" />
      <path d="m6.2 6.3 1.2 1.2 2.1-2.3" />
    </svg>
  )
}

/** 精简思考示范那一行的标记：一个灯泡（示范一段更短的思考先例）。 */
function ReasoningSeedMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 2.8a5 5 0 0 0-3 9v1.4h6V11.8a5 5 0 0 0-3-9Z" />
      <path d="M8 16.4h4" />
    </svg>
  )
}

/** 计划模式管线那一行的标记：一份带勾的计划（计划先出、再交审批）。 */
function PlanModeMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.5" width="13" height="13" rx="2" />
      <path d="m7 10 2 2 4-4.5" />
    </svg>
  )
}

/** 调度执行守卫那一行的标记：一面带勾的盾牌（挡住越权调用）。 */
function DispatchGuardMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3 4.5 5.2v4.6c0 3.8 2.3 6.4 5.5 7.2 3.2-.8 5.5-3.4 5.5-7.2V5.2L10 3Z" />
      <path d="m7.5 10 1.8 1.8 3.4-3.6" />
    </svg>
  )
}

/**
 * 「Agent Teams 策略段」标记：一块带勾选行的共享任务板。
 * @returns 与其它行同规格的 20px 图标。
 */
function TeamBoardMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="13" height="11" rx="2" />
      <path d="m6.5 8.4 1.4 1.4 2.4-2.6" />
      <path d="M12 8.6h2M6.5 12.8h7.5" />
    </svg>
  )
}

/** 媒体工具那一行的标记：一张带播放符号的图片（生图与视频共用）。 */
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

/** 顾问开关那一行的标记：两枚对望的气泡（第二意见）。 */
function AdvisorMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8.2a3.7 3.7 0 0 1 3.7-3.7h3.1a3.7 3.7 0 0 1 0 7.4H8.9L6.3 14v-2.3a3.7 3.7 0 0 1-2.8-3.5Z" />
      <path d="M12.2 6.2h.6a3.4 3.4 0 0 1 3.4 3.4c0 1.5-1 2.8-2.4 3.2v1.9l-2.1-1.6" />
    </svg>
  )
}

/** 顾问预算那一行的标记：一枚硬币（成本闸门）。 */
function AdvisorBudgetMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" />
      <path d="M12.3 7.6c-.6-.6-1.4-.9-2.3-.9-1.4 0-2.4.7-2.4 1.7 0 1.1 1 1.5 2.4 1.8 1.4.3 2.4.7 2.4 1.7 0 1-1 1.7-2.4 1.7-.9 0-1.7-.3-2.3-.9" />
      <path d="M10 5.6v1M10 13.4v1" />
    </svg>
  )
}

/** 顾问输出上限那一行的标记：一块向下收窄的量尺。 */
function AdvisorOutputMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4" width="13" height="12" rx="2" />
      <path d="M6.8 8h6.4M6.8 11h4M6.8 14h2" />
    </svg>
  )
}

/** 顾问上下文预算那一行的标记：一叠层叠的历史。 */
function AdvisorContextMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4" width="13" height="4" rx="1.4" />
      <rect x="3.5" y="9" width="13" height="4" rx="1.4" />
      <path d="M6 15h8" />
    </svg>
  )
}

/** 顾问超时那一行的标记：一只钟。 */
function AdvisorTimeoutMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.4V10l2.4 1.6" />
    </svg>
  )
}

/** 顾问重试那一行的标记：一段循环箭头。 */
function AdvisorRetryMark(): ReactNode {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16 10a6 6 0 1 1-1.8-4.3" />
      <path d="M16 3.9v2.9h-2.9" />
    </svg>
  )
}


/** 二级页里按供应商聚合的一组可回放模型。 */
interface ReasoningSeedProviderGroup {
  readonly provider: string
  readonly providerName: string
  readonly routes: readonly ReasoningSeedRouteOption[]
}

/**
 * 按供应商聚合目录路线，保持宿主返回顺序。
 * @param routes - 宿主目录。
 * @returns 供应商分组。
 */
function groupReasoningSeedRoutes(
  routes: readonly ReasoningSeedRouteOption[],
): ReasoningSeedProviderGroup[] {
  const groups = new Map<string, { providerName: string; routes: ReasoningSeedRouteOption[] }>()
  for (const route of routes) {
    const current = groups.get(route.provider)
    if (current === undefined) {
      groups.set(route.provider, { providerName: route.providerName, routes: [route] })
    } else {
      current.routes.push(route)
    }
  }
  return Array.from(groups, ([provider, group]) => ({
    provider,
    providerName: group.providerName,
    routes: group.routes,
  }))
}

/**
 * 一行卡片的外壳：左侧方块、中间名称与说明、右侧控件。
 * @param props - 行内各部件与是否关闭态。
 * @returns 一行设置。
 */
function CardRow(props: {
  /** 行标识，落到 data-dsh-part 上供测试与皮肤锚定。 */
  part: string
  /** 左侧标记的品牌色（方块底色按它淡染）。 */
  brand: string
  /** 左侧标记。 */
  mark: ReactNode
  /** 名称。 */
  name: string
  /** 名称下方那一行说明。 */
  note: string
  /** 说明是否按错误色渲染（写入被拒时用）。 */
  danger?: boolean
  /** 行是否显示为关闭态（名称与说明变淡）。 */
  enabled?: boolean
  /** 右侧控件。 */
  children: ReactNode
}): ReactNode {
  const { part, brand, mark, name, note, danger, enabled, children } = props
  return (
    <div
      className="dsh-progress-card"
      data-dsh-part={part}
      data-enabled={enabled === false ? 'false' : 'true'}
    >
      <span
        className="dsh-progress-brand-tile"
        aria-hidden="true"
        style={{ width: 40, height: 40, ['--dsh-progress-brand' as string]: brand }}
      >
        {mark}
      </span>
      <span className="dsh-progress-card-copy">
        <span className="dsh-progress-card-name">{name}</span>
        <span className={danger === true ? 'dsh-progress-card-note dsh-progress-note-danger' : 'dsh-progress-card-note'}>
          {note}
        </span>
      </span>
      <span className="dsh-progress-card-side">{children}</span>
    </div>
  )
}

/**
 * 进展更新的设置分区：主列表加顾问、精简思考示范两层配置。
 * @param props - 壳的关闭回调、注入的打开动作与表单、文案座位。
 * @returns 设置页里的这一页。
 */
export function ProgressUpdatesSettingsSection(props: ProgressUpdatesSettingsProps): ReactNode {
  const { openPanel, close, settings, loadReasoningSeedRoutes, t } = props
  const translate = (key: string): string => (t === undefined ? fallbackTranslate(key) : t(key as never))

  // 表单快照走 useSyncExternalStore：宿主接受写入后表单会重发快照，开关与输入框
  // 因此显示的是**宿主真正接受的值**，而不是本组件乐观猜的值。通道缺席时挂一组
  // 恒定的空座位——hook 不能有条件地少调。
  const snapshot = useSyncExternalStore(
    settings?.subscribe ?? NO_SETTINGS_SUBSCRIBE,
    settings?.getSnapshot ?? NO_SETTINGS_READ,
    settings?.getSnapshot ?? NO_SETTINGS_READ,
  )

  /** 写入被拒/失败时落在哪一行、说什么。 */
  const [failure, setFailure] = useState<{ row: 'enabled' | 'threshold' | 'language' | 'cacheWarmup' | 'retrieval' | 'cacheWaitWarmup' | 'compactThreshold' | 'cacheAffinity' | 'planModePipeline' | 'dispatchExecutionGuard' | 'toolRunawayGuard' | 'completionObservation' | 'completionCheck' | 'completionQuestionCheck' | 'completionBlockerMarkers' | 'compactAfterTurnAbortOnSystemInput' | 'reasoningSeed' | 'mediaTools' | 'teamPolicyCacheGuard' | 'advisor' | 'advisorBudget' | 'advisorOutput' | 'advisorContext' | 'advisorTimeout' | 'advisorRetry', text: string } | undefined>(undefined)
  // 同一时刻只开一个二级页：两个入口都从主列表进入，返回后回到同一条路由。
  const [detailView, setDetailView] = useState<'advisor' | 'reasoningSeed' | 'cache' | 'execution' | 'tools' | null>(null)
  const [reasoningSeedCatalog, setReasoningSeedCatalog] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error'
    routes: readonly ReasoningSeedRouteOption[]
  }>({ status: 'idle', routes: [] })

  const value = snapshot.value ?? {}
  // 没有表单通道，或宿主还没答上来/明确说这份文档不收写入：都只能只读。
  const writable = settings !== undefined && snapshot.status === 'ready' && snapshot.writable
  const enabled = value.progressUpdates !== false
  const cacheWarmup = value.cacheWarmup !== false
  const retrieval = value.cacheWarmupRetrieval !== false
  const cacheWaitWarmup = value.cacheWaitWarmup !== false
  // 缺键 = 开：宿主 schema 上是 default(true)，老配置没有这个键时界面必须同样读成开，
  // 否则用户看到的是关着、而号池其实照旧按缓存亲和选账号。
  const cacheAffinity = value.cacheAffinity !== false
  // 缺键 = 开：宿主 schema 上是 `default(true)`，老配置没有这个键时界面必须同样
  // 读成开，否则用户看到的是关着、而调度模式其实照旧自动进计划模式。
  const planModePipeline = value.planModePipeline !== false
  // 缺键 = 开：宿主 schema 上是 default(true)，老配置没有这个键时界面必须同样读成开，
  // 否则用户看到的是关着、而守卫其实照旧生效。
  const dispatchExecutionGuard = value.dispatchExecutionGuard !== false
  // 缺键 = 开：所有线路获得提醒，只有 Kimi 的既有强停配置保持不变。
  const toolRunawayGuard = value.toolRunawayGuard !== false
  const completionObservation = value.completionObservation !== false
  const completionCheck = value.completionCheck === true
  const completionQuestionCheck = value.completionQuestionCheck === true
  const completionBlockerMarkers = value.completionBlockerMarkers === true
  const compactAfterTurnAbortOnSystemInput = value.compactAfterTurnAbortOnSystemInput !== false
  // 缺键 = 开：与宿主注册期开关一致，老配置升级后不会意外失去媒体工具。
  const mediaTools = value.mediaTools !== false
  // 新字段缺键时回显旧开关，保证升级前已经打开的两个模型仍勾着；
  // 一旦新字段存在（包括空数组），旧开关只作为历史配置，不再参与显示。
  const explicitReasoningSeedTargets = value.reasoningSeedTargets === undefined
    ? undefined
    : parseReasoningSeedTargets(value.reasoningSeedTargets)
  const legacyReasoningSeedModels: ReasoningSeedModelId[] = []
  if (value.deepseekV41FlashReasoningSeed === true) legacyReasoningSeedModels.push('deepseek-v41-flash')
  if (value.minimaxM4ReasoningSeed === true) legacyReasoningSeedModels.push('minimax-m4')
  // 缺键 = CodeArts V4.1 Flash 默认开启；显式空数组仍然表示关闭。旧开关只保留
  // “明确开启”的接管语义，否则默认路线继续生效。
  const reasoningSeedActive = explicitReasoningSeedTargets === undefined
    ? true
    : explicitReasoningSeedTargets.length > 0
  // 缺键 = 开：宿主 schema 上是 default(true)，缺键时界面必须同样读成开。
  const teamPolicyCacheGuard = value.teamPolicyCacheGuard !== false
  // 顾问这一组：缺键一律落回宿主 schema 的默认值，界面读数与运行时一致。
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
  // 语言只有三个合法取值；读不到（老配置）就是 auto，与宿主 schema 的默认一致。
  const language: ProgressUpdatesLanguage = value.progressUpdatesLanguage === 'zh'
    || value.progressUpdatesLanguage === 'en'
    || value.progressUpdatesLanguage === 'ru'
    ? value.progressUpdatesLanguage
    : 'auto'

  // 输入框的草稿文本：宿主没有立刻接受时（例如打了个超出范围的半截数字），
  // 输入框仍要显示用户敲的东西，而不是弹回旧值。宿主值一变就重新同步。
  const [draft, setDraft] = useState(() => String(threshold))
  useEffect(() => { setDraft(String(threshold)) }, [threshold])

  // 压缩阈值：缺键落回宿主默认的 0（不限制）。输入接受 1000000 / 100K / 1M。
  const compactThreshold = typeof value.compactAfterTasksThreshold === 'number'
    ? value.compactAfterTasksThreshold
    : COMPACT_THRESHOLD_DEFAULT
  const [compactThresholdDraft, setCompactThresholdDraft] = useState(() => formatCapacity(compactThreshold))
  useEffect(() => { setCompactThresholdDraft(formatCapacity(compactThreshold)) }, [compactThreshold])

  /**
   * 顾问的五个数字字段各有一份草稿文本：与催促阈值同一条策略——只有落进
   * 宿主 schema 范围的整数才提交，半截输入留在框里不打扰宿主。
   */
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

  /**
   * 提交一个顾问数字字段。
   * @param row - 出问题的是哪一行。
   * @param field - 本插件 Config 的根字段名。
   * @param raw - 输入框原始文本。
   * @param bounds - 合法范围。
   */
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

  /**
   * 写一个字段；宿主拒绝、传输失败、没有通道都落到该行的说明行上。
   * @param row - 出问题的是哪一行。
   * @param field - 字段名（本插件 Config 的根字段）。
   * @param next - 新值。
   */
  const write = (row: 'enabled' | 'threshold' | 'language' | 'cacheWarmup' | 'retrieval' | 'cacheWaitWarmup' | 'compactThreshold' | 'cacheAffinity' | 'planModePipeline' | 'dispatchExecutionGuard' | 'toolRunawayGuard' | 'completionObservation' | 'completionCheck' | 'completionQuestionCheck' | 'completionBlockerMarkers' | 'compactAfterTurnAbortOnSystemInput' | 'reasoningSeed' | 'mediaTools' | 'teamPolicyCacheGuard' | 'advisor' | 'advisorBudget' | 'advisorOutput' | 'advisorContext' | 'advisorTimeout' | 'advisorRetry', field: ProgressUpdatesField, next: boolean | number | string | readonly string[] | readonly ReasoningSeedTarget[]): void => {
    setFailure(undefined)
    if (settings === undefined) {
      setFailure({ row, text: translate('settingsUnavailable') })
      return
    }
    let answer: Promise<boolean>
    try {
      answer = settings.set(field, next)
    } catch (error) {
      setFailure({ row, text: error instanceof Error ? error.message : String(error) })
      return
    }
    // false 是契约里的拒绝/跳过答复（宿主不收这个值、条目不可写），必须让用户
    // 看见，否则没落地的值会读成已生效。
    void Promise.resolve(answer).then(
      (accepted) => {
        if (!accepted) setFailure({ row, text: translate('settingsSaveFailed') })
        return undefined
      },
      (error: unknown) => {
        setFailure({ row, text: error instanceof Error ? error.message : String(error) })
        return undefined
      },
    )
  }

  /** 读取宿主目录；失败时保留二级页并提供重试。 */
  const loadReasoningSeedCatalog = async (): Promise<void> => {
    if (loadReasoningSeedRoutes === undefined) {
      setReasoningSeedCatalog({ status: 'error', routes: [] })
      return
    }
    setReasoningSeedCatalog({ status: 'loading', routes: [] })
    try {
      const routes = await loadReasoningSeedRoutes()
      setReasoningSeedCatalog({ status: 'ready', routes })
    } catch {
      setReasoningSeedCatalog({ status: 'error', routes: [] })
    }
  }

  /** 打开二级配置页；第一次打开时才读取目录。 */
  const openReasoningSeedDetail = (): void => {
    setDetailView('reasoningSeed')
    if (reasoningSeedCatalog.status === 'idle') void loadReasoningSeedCatalog()
  }

  /** 打开顾问的二级配置页。 */
  const openAdvisorDetail = (): void => { setDetailView('advisor') }

  /**
   * 切换一条供应商模型路线；空集合即关闭整个功能。
   * @param target - 要切换的供应商模型路线。
   */
  const toggleReasoningSeedTarget = (target: ReasoningSeedTarget): void => {
    const routes = reasoningSeedCatalog.routes
    const catalogKeys = new Set(routes.map((route) => reasoningSeedTargetKey(route)))
    const legacyTargets = routes
      .filter((route) => route.legacyDefault && route.family !== undefined && legacyReasoningSeedModels.includes(route.family))
      .map((route) => ({ provider: route.provider, model: route.model }))
    const current = explicitReasoningSeedTargets
      ?? (legacyTargets.length > 0 ? legacyTargets : [...DEFAULT_REASONING_SEED_TARGETS])
    const keys = new Set(current.map((entry) => reasoningSeedTargetKey(entry)))
    const key = reasoningSeedTargetKey(target)
    if (keys.has(key)) keys.delete(key)
    else keys.add(key)
    const catalogTargets = routes.map((route) => ({ provider: route.provider, model: route.model }))
    const extras = (current).filter((entry) => !catalogKeys.has(reasoningSeedTargetKey(entry)))
    write('reasoningSeed', 'reasoningSeedTargets', [
      ...catalogTargets.filter((entry) => keys.has(reasoningSeedTargetKey(entry))),
      ...extras.filter((entry) => keys.has(reasoningSeedTargetKey(entry))),
    ])
  }

  /**
   * 阈值输入：只有落进 1..50 的整数才提交，半截输入不打扰宿主。
   * @param raw - 输入框的原始文本。
   */
  const editThreshold = (raw: string): void => {
    setDraft(raw)
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < NUDGE_THRESHOLD_MIN || parsed > NUDGE_THRESHOLD_MAX) return
    write('threshold', 'progressUpdatesNudgeThreshold', parsed)
  }

  /**
   * 压缩阈值输入：输入期间只改草稿，避免每次按键都写入并触发 K/M 回显。
   * @param raw - 输入框的原始文本。
   */
  const editCompactThreshold = (raw: string): void => {
    setCompactThresholdDraft(raw)
  }

  /**
   * 提交压缩阈值：失焦或 Enter 时解析一次；非法输入回到宿主当前值。
   */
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

  /** 打开面板再收起设置。 */
  const open = (): void => {
    // 先开面板再关设置：顺序反过来的话，壳一收起来面板会跟着那一帧一起丢焦点。
    try {
      openPanel()
    } catch {
      // 没装右侧栏时打开必然抛错；设置页不该因此整页报错。
    }
    try {
      close()
    } catch {
      // 壳的关闭回调缺失或已失效：按钮本身仍然完成了一次打开。
    }
  }

  const reasoningSeedGroups = reasoningSeedCatalog.status === 'ready'
    ? groupReasoningSeedRoutes(reasoningSeedCatalog.routes)
    : []
  const catalogTargetKeys = new Set(reasoningSeedCatalog.routes.map((route) => reasoningSeedTargetKey(route)))
  const legacyReasoningSeedTargets = reasoningSeedCatalog.routes
    .filter((route) => route.legacyDefault && route.family !== undefined && legacyReasoningSeedModels.includes(route.family))
    .map((route) => ({ provider: route.provider, model: route.model }))
  const configuredReasoningSeedTargets = explicitReasoningSeedTargets
    ?? (legacyReasoningSeedTargets.length > 0 ? legacyReasoningSeedTargets : [...DEFAULT_REASONING_SEED_TARGETS])
  const extraReasoningSeedTargets = reasoningSeedCatalog.status === 'ready'
    ? configuredReasoningSeedTargets.filter((target) => !catalogTargetKeys.has(reasoningSeedTargetKey(target)))
    : []
  const activeReasoningSeedTargets = explicitReasoningSeedTargets ?? configuredReasoningSeedTargets
  const activeReasoningSeedKeys = new Set(activeReasoningSeedTargets.map((target) => reasoningSeedTargetKey(target)))
  const unavailable = settings === undefined ? translate('settingsUnavailable') : undefined
  // 二级页收起后，主卡片仍要能看出顾问组里有一次保存失败。
  const advisorFailure = failure !== undefined && failure.row.startsWith('advisor') ? failure.text : undefined
  const failureIn = (rows: readonly string[]): string | undefined =>
    failure !== undefined && rows.includes(failure.row) ? failure.text : undefined
  const cacheFailure = failureIn([
    'cacheWarmup', 'retrieval', 'cacheWaitWarmup', 'compactThreshold', 'cacheAffinity',
  ])
  const executionFailure = failureIn([
    'planModePipeline', 'dispatchExecutionGuard', 'toolRunawayGuard', 'completionObservation',
    'completionCheck', 'completionQuestionCheck', 'completionBlockerMarkers', 'compactAfterTurnAbortOnSystemInput',
  ])
  const toolsFailure = failureIn(['teamPolicyCacheGuard', 'mediaTools'])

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

      <CardRow
        part="settings-row-compact-abort-system-input"
        brand="#4f7f72"
        mark={<DispatchGuardMark />}
        name={translate('settingsCompactAbortSystemInputName')}
        note={failure?.row === 'compactAfterTurnAbortOnSystemInput' ? failure.text : translate('settingsCompactAbortSystemInputNote')}
        danger={failure?.row === 'compactAfterTurnAbortOnSystemInput'}
        enabled={compactAfterTurnAbortOnSystemInput}
      >
        <button type="button" role="switch" aria-checked={compactAfterTurnAbortOnSystemInput} aria-label={translate('settingsCompactAbortSystemInputName')} className="dsh-progress-switch" data-dsh-part="settings-compact-abort-system-input-switch" disabled={!writable} onClick={() => { write('compactAfterTurnAbortOnSystemInput', 'compactAfterTurnAbortOnSystemInput', !compactAfterTurnAbortOnSystemInput) }} />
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

        <div className="dsh-progress-cards">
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

        <div className="dsh-progress-cards">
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

        <div className="dsh-progress-cards">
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

        <div className="dsh-progress-cards">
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
              value={advisorDrafts['advisorBudget'] ?? '200000'}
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
        {reasoningSeedCatalog.status === 'ready' && reasoningSeedGroups.length === 0 && extraReasoningSeedTargets.length === 0 && (
          <p className="dsh-progress-seed-status" role="status">{translate('settingsReasoningSeedCatalogEmpty')}</p>
        )}

        {(reasoningSeedGroups.length > 0 || extraReasoningSeedTargets.length > 0) && (
          <div className="dsh-progress-cards">
            {reasoningSeedGroups.map((group) => {
              const selected = group.routes.some((route) => activeReasoningSeedKeys.has(reasoningSeedTargetKey(route)))
              return (
                <CardRow
                  key={group.provider}
                  part={`settings-reasoning-seed-provider-${group.provider}`}
                  brand="#7a5cc4"
                  mark={<span className="dsh-progress-seed-provider-mark">{group.providerName.slice(0, 1).toUpperCase()}</span>}
                  name={group.providerName}
                  note={translate('settingsReasoningSeedProviderNote')}
                  enabled={selected}
                >
                  <span
                    className="dsh-progress-seed-picker"
                    role="group"
                    aria-label={group.providerName}
                  >
                    {group.routes.map((route) => {
                      const active = activeReasoningSeedKeys.has(reasoningSeedTargetKey(route))
                      return (
                        <button
                          key={route.model}
                          type="button"
                          role="checkbox"
                          aria-checked={active}
                          aria-label={`${group.providerName} · ${route.modelName}`}
                          className="dsh-progress-seed-choice"
                          data-dsh-part="settings-reasoning-seed-route"
                          data-provider={route.provider}
                          data-model={route.model}
                          data-legacy-default={route.legacyDefault ? 'true' : 'false'}
                          disabled={!writable}
                          onClick={() => { toggleReasoningSeedTarget({ provider: route.provider, model: route.model }) }}
                        >
                          {route.modelName}
                        </button>
                      )
                    })}
                  </span>
                </CardRow>
              )
            })}

            {extraReasoningSeedTargets.length > 0 && (
              <CardRow
                part="settings-reasoning-seed-other"
                brand="#8f8d84"
                mark={<span className="dsh-progress-seed-provider-mark">?</span>}
                name={translate('settingsReasoningSeedOtherName')}
                note={translate('settingsReasoningSeedOtherNote')}
                enabled
              >
                <span
                  className="dsh-progress-seed-picker"
                  role="group"
                  aria-label={translate('settingsReasoningSeedOtherName')}
                >
                  {extraReasoningSeedTargets.map((target) => (
                    <button
                      key={reasoningSeedTargetKey(target)}
                      type="button"
                      role="checkbox"
                      aria-checked="true"
                      aria-label={`${target.provider} · ${target.model}`}
                      className="dsh-progress-seed-choice"
                      data-dsh-part="settings-reasoning-seed-route-extra"
                      data-provider={target.provider}
                      data-model={target.model}
                      disabled={!writable}
                      onClick={() => { toggleReasoningSeedTarget(target) }}
                    >
                      {target.provider} · {target.model}
                    </button>
                  ))}
                </span>
              </CardRow>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="dsh-progress-overview" data-dsh-plugin="progress-updates" data-dsh-part="settings">
      <p className="dsh-progress-hint" data-dsh-part="settings-hint">{translate('settingsHint')}</p>
      <div className="dsh-progress-cards">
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
          part="settings-row-cache-group"
          brand="#2f9e6e"
          mark={<CacheWarmupMark />}
          name={translate('settingsCacheGroupName')}
          note={cacheFailure ?? translate('settingsCacheGroupNote')}
          danger={cacheFailure !== undefined}
        >
          <button
            type="button"
            className="dsh-progress-open"
            data-dsh-part="settings-cache-configure"
            aria-label={`${translate('settingsCacheGroupName')} · ${translate('settingsGroupConfigure')}`}
            onClick={() => { setDetailView('cache') }}
          >
            {translate('settingsGroupConfigure')}
            <span className="dsh-progress-chevron" aria-hidden="true"><Chevron /></span>
          </button>
        </CardRow>

        <CardRow
          part="settings-row-execution-group"
          brand="#566179"
          mark={<DispatchGuardMark />}
          name={translate('settingsExecutionGroupName')}
          note={executionFailure ?? translate('settingsExecutionGroupNote')}
          danger={executionFailure !== undefined}
        >
          <button
            type="button"
            className="dsh-progress-open"
            data-dsh-part="settings-execution-configure"
            aria-label={`${translate('settingsExecutionGroupName')} · ${translate('settingsGroupConfigure')}`}
            onClick={() => { setDetailView('execution') }}
          >
            {translate('settingsGroupConfigure')}
            <span className="dsh-progress-chevron" aria-hidden="true"><Chevron /></span>
          </button>
        </CardRow>

        <CardRow
          part="settings-row-tools-group"
          brand="#8a5a9e"
          mark={<TeamBoardMark />}
          name={translate('settingsToolsGroupName')}
          note={toolsFailure ?? translate('settingsToolsGroupNote')}
          danger={toolsFailure !== undefined}
        >
          <button
            type="button"
            className="dsh-progress-open"
            data-dsh-part="settings-tools-configure"
            aria-label={`${translate('settingsToolsGroupName')} · ${translate('settingsGroupConfigure')}`}
            onClick={() => { setDetailView('tools') }}
          >
            {translate('settingsGroupConfigure')}
            <span className="dsh-progress-chevron" aria-hidden="true"><Chevron /></span>
          </button>
        </CardRow>

        <CardRow
          part="settings-row-reasoning-seed"
          brand="#7a5cc4"
          mark={<ReasoningSeedMark />}
          name={translate('settingsReasoningSeedName')}
          note={unavailable
            ?? (failure?.row === 'reasoningSeed' ? failure.text : translate('settingsReasoningSeedNote'))}
          danger={failure?.row === 'reasoningSeed' || unavailable !== undefined}
          enabled={reasoningSeedActive}
        >
          <button
            type="button"
            className="dsh-progress-open"
            data-dsh-part="settings-reasoning-seed-configure"
            onClick={openReasoningSeedDetail}
          >
            {translate('settingsReasoningSeedConfigure')}
            <span className="dsh-progress-chevron" aria-hidden="true"><Chevron /></span>
          </button>
        </CardRow>

        <CardRow
          part="settings-row-advisor"
          brand="#3f7d8c"
          mark={<AdvisorMark />}
          name={translate('settingsAdvisorEnabledName')}
          note={unavailable
            ?? (advisorFailure ?? translate('settingsAdvisorEnabledNote'))}
          danger={advisorFailure !== undefined || unavailable !== undefined}
          enabled={advisorEnabled}
        >
          <button
            type="button"
            role="switch"
            aria-checked={advisorEnabled}
            aria-label={translate('settingsAdvisorEnabledName')}
            className="dsh-progress-switch"
            data-dsh-part="settings-advisor-switch"
            disabled={!writable}
            onClick={() => { write('advisor', 'advisorEnabled', !advisorEnabled) }}
          />
          <button
            type="button"
            className="dsh-progress-open"
            data-dsh-part="settings-advisor-configure"
            aria-label={`${translate('settingsAdvisorEnabledName')} · ${translate('settingsAdvisorConfigure')}`}
            onClick={openAdvisorDetail}
          >
            {translate('settingsAdvisorConfigure')}
            <span className="dsh-progress-chevron" aria-hidden="true"><Chevron /></span>
          </button>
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
            {/* A forced language, not the UI language: 'auto' already follows the
                conversation, and this one exists for a user who wants Russian
                output while chatting in another language. */}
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
