import type { Context } from '@deepseek-ai/cordis'
import { installSupervisor } from '../host/runtime/supervisor/index.ts'

export const name = 'dsh-chatgpt-subscription-supervisor'
export const inject = ['tools', 'sessionProjections']

export function apply(ctx: Context): void {
  ctx.effect(() => installSupervisor(ctx), 'dsh-chatgpt-subscription: supervisor')
}
