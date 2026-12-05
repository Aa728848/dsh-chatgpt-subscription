/**
 * DSH 0.2.3-alpha.4+ 会话岛（`sessionActivities`）可选集成。
 *
 * 在会话面板收起时，通过 `ctx.sessionActivities.registerSource` 与 keyed 插槽
 * `conversation.session.panel.activity.icon` 在胶囊上实时显示正在运行中的：
 * - 顾问评审（`consult_advisor`）
 * - 长耗时媒体任务（图片 / 视频 / 音频生成与理解）
 *
 * 通过 `ctx.inject(['sessionActivities'], ...)` 可选挂载，旧代宿主缺少该服务时静默跳过。
 */

import type { ReactElement } from 'react'
import { NS, type LocaleKey } from '../../providers/codex-chatgpt/locales.ts'
import {
  extractRunningToolActivities,
  type PluginIslandActivity,
  type SessionsServiceLike,
} from '../codemode/sub-call-activity.ts'

export const ADVISOR_ACTIVITY_ID = 'dsh-chatgpt-advisor'
export const MEDIA_ACTIVITY_ID = 'dsh-chatgpt-media'

const ADVISOR_TOOLS: ReadonlySet<string> = new Set(['consult_advisor'])

const MEDIA_TOOLS: ReadonlySet<string> = new Set([
  'codex_images',
  'kimi_understand_video',
  'grok_generate_image',
  'grok_generate_video',
  'relayone_generate_image',
  'relayone_generate_video',
  'minimax_generate_image',
  'minimax_search_images',
  'minimax_reverse_image_search',
  'minimax_generate_speech',
  'minimax_generate_music',
  'minimax_understand_audio',
  'minimax_transcribe_audio',
  'minimax_understand_video',
  'minimax_generate_video',
])

const EMPTY_ACTIVITIES: readonly PluginIslandActivity[] = Object.freeze([])

function sameActivities(left: readonly PluginIslandActivity[], right: readonly PluginIslandActivity[]): boolean {
  return left.length === right.length
    && left.every((item, index) => item.id === right[index]?.id && item.status === right[index]?.status)
}

function observeToolSet(
  sessions: SessionsServiceLike | undefined,
  sessionId: unknown,
  toolNames: ReadonlySet<string>,
): { getSnapshot: () => readonly PluginIslandActivity[]; subscribe: (listener: () => void) => () => void } {
  let cached: readonly PluginIslandActivity[] = EMPTY_ACTIVITIES
  return {
    getSnapshot: () => {
      try {
        const binding = sessions?.binding?.(sessionId)
        if (binding === undefined) {
          cached = EMPTY_ACTIVITIES
          return cached
        }
        const running = binding.session?.getSnapshot?.().running !== false
        const entries = binding.eventSource?.getSnapshot?.().entries
        const next = extractRunningToolActivities(entries, toolNames, running)
        if (sameActivities(cached, next)) return cached
        cached = next.length === 0 ? EMPTY_ACTIVITIES : next
        return cached
      } catch {
        cached = EMPTY_ACTIVITIES
        return cached
      }
    },
    subscribe: (listener) => {
      const offs: Array<() => void> = []
      try {
        const binding = sessions?.binding?.(sessionId)
        const offEvents = binding?.eventSource?.subscribe?.(listener)
        if (typeof offEvents === 'function') offs.push(offEvents)
        const offSession = binding?.session?.subscribe?.(listener)
        if (typeof offSession === 'function') offs.push(offSession)
      } catch {
        // ignore missing binding
      }
      return () => {
        for (const off of offs) {
          try { off() } catch { /* ignore */ }
        }
      }
    },
  }
}

function AdvisorActivityIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5v3.5l2.2 1.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function MediaActivityIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.8" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6.6 6.1L10.3 8l-3.7 1.9V6.1z" fill="currentColor" />
    </svg>
  )
}

interface SessionActivitiesServiceLike {
  registerSource(source: {
    readonly id: string
    readonly title: () => string
    readonly observe: (sessionId: unknown) => {
      getSnapshot: () => readonly PluginIslandActivity[]
      subscribe: (listener: () => void) => () => void
    }
  }): () => void
}

interface SessionIslandSlotsLike {
  inject?(slotName: string, callback: () => () => void): unknown
  register?(meta: { name: string; key: string }, component: () => ReactElement): () => void
}

interface SessionIslandContextLike {
  readonly sessions?: SessionsServiceLike
  readonly locale?: { bind?(namespace: string): (key: LocaleKey) => string }
  readonly slots?: SessionIslandSlotsLike
  get?(name: string): unknown
  inject?(deps: readonly string[], callback: (scope: {
    readonly sessionActivities?: SessionActivitiesServiceLike
    readonly slots?: SessionIslandSlotsLike
    effect(fn: () => () => void, label?: string): unknown
  }) => void): unknown
}

/** 可选挂载会话岛活动来源与图标；旧代宿主缺少 `sessionActivities` 时静默跳过。 */
export function installSessionIslandActivities(ctx: SessionIslandContextLike): void {
  const t = typeof ctx.locale?.bind === 'function'
    ? ctx.locale.bind(NS)
    : ((key: LocaleKey) => (key === 'sessionIslandAdvisor' ? '顾问评审' : '媒体任务'))
  const sessions = ctx.sessions ?? (ctx.get?.('sessions') as SessionsServiceLike | undefined)
  const slotName = 'conversation.session.panel.activity.icon'

  if (typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['sessionActivities'], (scope) => {
      const svc = scope.sessionActivities
      if (typeof svc?.registerSource !== 'function') return
      scope.effect(
        () => svc.registerSource({
          id: ADVISOR_ACTIVITY_ID,
          title: () => t('sessionIslandAdvisor'),
          observe: (sessionId) => observeToolSet(sessions, sessionId, ADVISOR_TOOLS),
        }),
        'dsh-chatgpt-subscription: session island advisor activity',
      )
      scope.effect(
        () => svc.registerSource({
          id: MEDIA_ACTIVITY_ID,
          title: () => t('sessionIslandMedia'),
          observe: (sessionId) => observeToolSet(sessions, sessionId, MEDIA_TOOLS),
        }),
        'dsh-chatgpt-subscription: session island media activity',
      )
      const slots = scope.slots ?? ctx.slots
      const injectSlot = slots?.inject
      const registerSlot = slots?.register
      if (typeof injectSlot === 'function' && typeof registerSlot === 'function') {
        try {
          injectSlot.call(slots, slotName, () => registerSlot.call(slots, { name: slotName, key: ADVISOR_ACTIVITY_ID }, AdvisorActivityIcon))
          injectSlot.call(slots, slotName, () => registerSlot.call(slots, { name: slotName, key: MEDIA_ACTIVITY_ID }, MediaActivityIcon))
        } catch {
          // ignore on older hosts without the activity icon slot
        }
      }
    })
  } catch {
    // ignore unsupported inject host
  }
}
