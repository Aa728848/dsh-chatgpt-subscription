/** Reverse preset row: mounts reverse_board only when presets/reverse is selected. */

import type { Context } from '@deepseek-ai/cordis'

import { installReverseBoard } from '../host/runtime/reverse/index.ts'

export const name = 'dsh-chatgpt-subscription-reverse-board'

export const inject: string[] = []

export interface Config {
  /** Root Steward heartbeat interval; omitted uses 90 seconds. */
  stewardWakeSeconds?: number
}

export function apply(ctx: Context, config: Config = {}): void {
  // The Loader passes row config as the second argument. Reading ctx.config
  // touches an uninjected service and makes the whole reverse preset unmountable.
  const intervalMs = typeof config.stewardWakeSeconds === 'number' && Number.isFinite(config.stewardWakeSeconds)
    ? config.stewardWakeSeconds * 1000
    : undefined
  ctx.effect(
    () => installReverseBoard(ctx as never, intervalMs === undefined ? {} : { intervalMs }),
    'dsh-chatgpt-subscription: reverse-board',
  )
}
