/** Optional session-island integration: running advisor reviews and long media tasks on the collapsed panel capsule; skipped when the host lacks `sessionActivities`. */

import type { ReactElement } from 'react'
import { NS, type LocaleKey } from '../../providers/codex-chatgpt/locales.ts'
import {
  readSessionRunningToolActivities,
  type PluginIslandActivity,
  type SessionsServiceLike,
} from '../codemode/sub-call-activity.ts'
import type { ProgressSettingsForm } from '../progress-updates/settings-binding.ts'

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
  'sub2api_generate_image',
  'qwen_generate_image',
  'qwen_generate_video',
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
  settings?: ProgressSettingsForm,
): { getSnapshot: () => readonly PluginIslandActivity[]; subscribe: (listener: () => void) => () => void } {
  let cached: readonly PluginIslandActivity[] = EMPTY_ACTIVITIES
  return {
    getSnapshot: () => {
      try {
        if (settings?.getSnapshot().value?.advisorUiEnabled === false) {
          cached = EMPTY_ACTIVITIES
          return cached
        }
        const binding = sessions?.binding?.(sessionId)
        if (binding === undefined) {
          cached = EMPTY_ACTIVITIES
          return cached
        }
        const running = binding.session?.getSnapshot?.().running !== false
        const next = readSessionRunningToolActivities(binding.eventSource, toolNames, running)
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
        const offSettings = settings?.subscribe(listener)
        if (typeof offSettings === 'function') offs.push(offSettings)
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

interface SessionPanelActivityItemLike extends Omit<PluginIslandActivity, 'status'> {
  readonly status: 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive'
  readonly text: string
}

interface SessionPanelActivitiesServiceLike {
  register(source: {
    readonly id: string
    readonly title: () => string
    readonly observe: (sessionId: unknown) => {
      getSnapshot: () => readonly SessionPanelActivityItemLike[]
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
    readonly sessionPanelActivities?: SessionPanelActivitiesServiceLike
    readonly sessionActivities?: SessionActivitiesServiceLike
    readonly slots?: SessionIslandSlotsLike
    effect(fn: () => () => void, label?: string): unknown
  }) => void): unknown
}

function observePanelToolSet(
  sessions: SessionsServiceLike | undefined,
  sessionId: unknown,
  toolNames: ReadonlySet<string>,
  text: string,
  settings?: ProgressSettingsForm,
): { getSnapshot: () => readonly SessionPanelActivityItemLike[]; subscribe: (listener: () => void) => () => void } {
  const source = observeToolSet(sessions, sessionId, toolNames, settings)
  let raw: readonly PluginIslandActivity[] = EMPTY_ACTIVITIES
  let mapped: readonly SessionPanelActivityItemLike[] = []
  return {
    getSnapshot: () => {
      const next = source.getSnapshot()
      if (next !== raw) {
        raw = next
        mapped = next.map(item => ({
          ...item,
          status: item.status === 'queued' ? 'waiting' : item.status === 'stopping' ? 'running' : item.status,
          text,
        }))
      }
      return mapped
    },
    subscribe: source.subscribe,
  }
}

function registerActivityIcons(slots: SessionIslandSlotsLike | undefined): void {
  const slotName = 'conversation.session.panel.activity.icon'
  const injectSlot = slots?.inject
  const registerSlot = slots?.register
  if (typeof injectSlot !== 'function' || typeof registerSlot !== 'function') return
  try {
    injectSlot.call(slots, slotName, () => registerSlot.call(slots, { name: slotName, key: ADVISOR_ACTIVITY_ID }, AdvisorActivityIcon))
    injectSlot.call(slots, slotName, () => registerSlot.call(slots, { name: slotName, key: MEDIA_ACTIVITY_ID }, MediaActivityIcon))
  } catch {
    // Older hosts do not declare the activity icon slot.
  }
}

export function installSessionIslandActivities(ctx: SessionIslandContextLike, settings?: ProgressSettingsForm): void {
  const t = typeof ctx.locale?.bind === 'function'
    ? ctx.locale.bind(NS)
    : ((key: LocaleKey) => (key === 'sessionIslandAdvisor' ? '顾问评审' : '媒体任务'))
  const sessions = ctx.sessions ?? (ctx.get?.('sessions') as SessionsServiceLike | undefined)
  if (typeof ctx.inject !== 'function') return

  try {
    ctx.inject(['sessionPanelActivities'], (scope) => {
      const svc = scope.sessionPanelActivities
      if (typeof svc?.register !== 'function') return
      scope.effect(() => svc.register({
        id: ADVISOR_ACTIVITY_ID,
        title: () => t('sessionIslandAdvisor'),
        observe: sessionId => observePanelToolSet(sessions, sessionId, ADVISOR_TOOLS, t('sessionIslandAdvisor'), settings),
      }), 'dsh-chatgpt-subscription: session panel advisor activity')
      scope.effect(() => svc.register({
        id: MEDIA_ACTIVITY_ID,
        title: () => t('sessionIslandMedia'),
        observe: sessionId => observePanelToolSet(sessions, sessionId, MEDIA_TOOLS, t('sessionIslandMedia')),
      }), 'dsh-chatgpt-subscription: session panel media activity')
    })
  } catch {
    // The previous generation has no sessionPanelActivities service.
  }

  try {
    ctx.inject(['sessionActivities'], (scope) => {
      const svc = scope.sessionActivities
      if (typeof svc?.registerSource !== 'function') return
      scope.effect(
        () => svc.registerSource({
          id: ADVISOR_ACTIVITY_ID,
          title: () => t('sessionIslandAdvisor'),
          observe: (sessionId) => observeToolSet(sessions, sessionId, ADVISOR_TOOLS, settings),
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
    })
  } catch {
    // Current hosts replace sessionActivities with sessionPanelActivities.
  }

  registerActivityIcons(ctx.slots)
}
