/**
 * 模型可见的 `progress_update` 工具，不结束回合。开关关闭时仍注册以保持工具清单
 * 稳定，但 execute 返回 `displayed:false`，而不是把一次汇报变成失败调用。
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import { nextUpdateId, type ProgressUpdate } from './store.ts'

/** 注册工具名，属于冻结契约。 */
export const NOTIFY_USER_TOOL = 'progress_update'

export const DISABLED_OUTPUT_TEXT = 'Progress updates are disabled; the update was not displayed.'

export const PROGRESS_UPDATE_DESCRIPTION = [
  'Report progress to the user without ending your turn.',
  'For L2, delegated, or long-running multi-step work, two updates are part of the job, not optional narration: send one BEFORE your first tool call (the plan),'
    + ' and one BEFORE your final answer (what was done and what was verified). L0 single-point work and quick local L1 tasks do not require either update.',
  'Use it during the rest of the work so the user can follow along and correct course early:',
  'state your plan near the beginning of the task (what you will do, and in what order);',
  'report a meaningful conclusion the moment you have it (a key fact, the root cause, a verified assumption) rather than narrating every step;',
  'give a stage judgement when one phase ends and the next begins (where things stand, what happens next);',
  'explain what you are waiting for before a long wait such as a test run, an install, or a build;',
  'and say what blocks you — and what you will try next, or what you need from the user — when you are stuck.',
  'Each update has one short title line (plain text, no Markdown, no trailing period) with the details in the message body.',
  'Do not repeat a status that has not changed. Use at most one opening and one closing update per complex multi-step task; do not manufacture either for L0 single-point or quick L1 work.',
  'Never announce an intended tool call instead of making it. After an opening or intermediate update, perform actual work, ask a necessary question, or finish before considering another update.',
  'If a repeat-tool reminder names progress_update, do not answer with another progress update: inspect the previous result and continue with a task tool, a necessary question, or the final response.',
  'When you run as a subagent, describe only your own subtask: finishing your subtask is not the same as finishing the overall task.',
].join(' ')

export interface ProgressUpdateSink {
  push(update: ProgressUpdate): boolean
}

export interface ProgressUpdateResult {
  displayed: boolean
}

export function createProgressUpdateTool(deps: {
  isEnabled: () => boolean
  sink?: () => ProgressUpdateSink | undefined
  sourceOf?: (exec: unknown) => string | undefined
}): ToolDefinition {
  return withToolEnvironment(defineTool({
    name: NOTIFY_USER_TOOL,
    description: PROGRESS_UPDATE_DESCRIPTION,
    parameters: {
      title: {
        type: 'string',
        description: 'One line, about 60 characters at most, in the user\'s language: plain text, no Markdown, no trailing period.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'The details, about 1000 characters at most, in light Markdown: one paragraph of prose plus a few bullets. Tables are supported: when several items share fields, use a GFM pipe table (header row plus a | --- | separator row) instead of one item per line.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          displayed: { type: 'boolean', description: 'Whether the update was actually shown to the user.' },
        },
      },
      render(_args, value): ContentBlock[] {
        return [{
          type: 'text',
          text: value.displayed
            ? 'Progress update displayed.'
            : DISABLED_OUTPUT_TEXT,
        }]
      },
    },
    async execute(args, exec): Promise<ProgressUpdateResult> {
      if (!deps.isEnabled()) return { displayed: false }
      const sink = deps.sink?.()
      if (sink === undefined) return { displayed: false }
      const at = Date.now()
      const source = deps.sourceOf?.(exec)
      const update: ProgressUpdate = {
        id: nextUpdateId(at),
        message: args.message,
        at,
        ...(args.title === undefined || args.title.trim() === '' ? {} : { title: args.title.trim() }),
        ...(source === undefined ? {} : { source }),
      }
      return { displayed: sink.push(update) }
    },
  }), 'independent')
}
