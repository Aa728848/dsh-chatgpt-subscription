import type { Context } from '@deepseek-ai/cordis'
import { installSwarmBoard } from '../host/runtime/swarm/index.ts'

export const name = 'dsh-chatgpt-subscription-swarm-board'
export const inject: string[] = []

export function apply(ctx: Context): void {
  ctx.effect(() => installSwarmBoard(ctx as never), 'dsh-chatgpt-subscription: swarm-board')
}
