/** Registers the persistent chat artifact and the session-details card through host-managed UI services. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { SwarmSessionSection } from './SwarmSessionSection.tsx'
import { SwarmRunCard } from './SwarmRunCard.tsx'
import { swarmRunDefinition, SWARM_RUN_NODE_KIND } from './swarm-chat-node.ts'
import { NS_SWARM, zh } from './locales.ts'

export const SWARM_SECTION_ID = 'dsh-swarm-run'
export const SWARM_SECTION_ORDER = 24
type SlotService = { inject?: (name: string, cb: () => (() => void) | void) => unknown; register?: (options: Record<string, unknown>, component: unknown) => () => void }

export function installSwarmSessionPanel(ctx: ClientContext): void {
  const slots = ctx.slots as unknown as SlotService
  if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') return
  slots.inject('conversation.session.panel.section', () => {
    try {
      return slots.register!({
        name: 'conversation.session.panel.section',
        id: SWARM_SECTION_ID,
        order: SWARM_SECTION_ORDER,
        label: () => ctx.locale?.bind?.(NS_SWARM)('sessionTitle') ?? zh.sessionTitle,
        locale: NS_SWARM,
        inject: (sessionId: unknown) => ({ sessionId: typeof sessionId === 'string' ? sessionId : undefined }),
      }, SwarmSessionSection)
    } catch { return () => {} }
  })
}

/** A real chat row, not a tool view: it stays visible during step/Turn folding and after the turn closes. */
export function installSwarmChatCard(ctx: ClientContext): void {
  let conversation: { events?: { register?: (definition: unknown) => () => void } } | undefined
  try { conversation = (ctx as unknown as { get?: (name: string) => unknown }).get?.('uiConversation') as typeof conversation } catch { conversation = undefined }
  const slots = ctx.slots as unknown as SlotService
  if (typeof conversation?.events?.register !== 'function' || typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') return
  const registerDefinition = conversation.events.register.bind(conversation.events)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => registerDefinition(swarmRunDefinition), 'dsh-swarm: run conversation definition')
  } else { registerDefinition(swarmRunDefinition) }
  slots.inject('conversation.chat.node', () => {
    try {
      return slots.register!({
        name: 'conversation.chat.node',
        key: SWARM_RUN_NODE_KIND,
        locale: NS_SWARM,
      }, SwarmRunCard)
    } catch { return () => {} }
  })
}
