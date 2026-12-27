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
  'Summarize a new result or blocker and what comes next; use a short title and details in the body.',
  'When you run as a subagent, finishing your subtask is not the same as finishing the overall task.',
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
