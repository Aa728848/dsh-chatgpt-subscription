
import type { Context } from '@deepseek-ai/cordis'

import { installReverseBoard } from '../host/runtime/reverse/index.ts'

export const name = 'dsh-chatgpt-subscription-reverse-board'

export const inject: string[] = []

export interface Config {
  stewardWakeSeconds?: number
}

export function apply(ctx: Context, config: Config = {}): void {
  // Read row config from the Loader's second argument; reading ctx.config touches an
  // uninjected service and makes the reverse preset unmountable.
  // touches an uninjected service and makes the whole reverse preset unmountable.
  const intervalMs = typeof config.stewardWakeSeconds === 'number' && Number.isFinite(config.stewardWakeSeconds)
    ? config.stewardWakeSeconds * 1000
    : undefined
  ctx.effect(
    () => installReverseBoard(ctx as never, intervalMs === undefined ? {} : { intervalMs }),
    'dsh-chatgpt-subscription: reverse-board',
  )
}
