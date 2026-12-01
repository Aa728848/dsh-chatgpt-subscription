/** Reverse preset row: mounts reverse_board only when presets/reverse is selected. */

import type { Context } from '@deepseek-ai/cordis'

import { installReverseBoard } from '../host/runtime/reverse/index.ts'

export const name = 'dsh-chatgpt-subscription-reverse-board'

export const inject: string[] = []

export function apply(ctx: Context): void {
  ctx.effect(() => installReverseBoard(ctx as never), 'dsh-chatgpt-subscription: reverse-board')
}
