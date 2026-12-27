/** Keep progress policy in one stable section, independent of volatile display and language settings. */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { PROGRESS_HEADING } from '../../common/progress-guidance.ts'

/** 分节名全局唯一；保留原拼写，避免搬家后出现第二个分节。 */
export const PROGRESS_SECTION_NAME = 'plugin:progress-updates'

export const PROGRESS_SECTION_ORDER = 220

/** 输出语言只管 `progress_update` 的标题与正文，不影响会话其它输出。 */
export type ProgressUpdateLanguage = 'auto' | 'zh' | 'en' | 'ru'

export const PROGRESS_UPDATE_LANGUAGES: readonly ProgressUpdateLanguage[] = ['auto', 'zh', 'en', 'ru']

/** 引导词说明多步任务应主动汇报思路、结论、阶段、长等待与阻塞；L0 单点不强制开场收尾。 */
export const PROGRESS_GUIDANCE = [
  PROGRESS_HEADING,
  '',
  'Use `progress_update` without ending the turn. For L2, delegated or long-running work, the lead must send:',
  '- Opening: before the first tool call, state the plan.',
  '- Closing: before the final answer, report results, checks and gaps.',
  '',
  'Use at most one opening and one closing update per complex multi-step task. L0 single-point work and quick, local L1 tasks do not require opening or closing updates.',
  'Otherwise report only a meaningful conclusion, phase change, long wait or blocker; skip unchanged status. As a subagent, describe only your own subtask progress, not overall completion.',
  'Never announce an intended tool call instead of making it. Work, ask a necessary question or finish between updates. If a repeat-tool reminder names `progress_update`, do not answer with another progress update.',
].join('\n')

export const PROGRESS_LANGUAGE_DIRECTIVES: Readonly<Record<ProgressUpdateLanguage, string>> = {
  auto: 'Write the title and the message of every progress update in the language the user is writing in, whatever it is. Follow the conversation; do not fall back to English unless the user does.',
  zh: 'Write the title and the message of every progress update in Simplified Chinese, even when the conversation is in another language.',
  en: 'Write the title and the message of every progress update in English, even when the conversation is in another language.',
  ru: 'Write the title and the message of every progress update in Russian, even when the conversation is in another language.',
}

export function progressLanguageDirective(language: ProgressUpdateLanguage): string {
  return PROGRESS_LANGUAGE_DIRECTIVES[language] ?? PROGRESS_LANGUAGE_DIRECTIVES.auto
}

/**
 * 分节里只放恒定指令：分节属于缓存前缀，会话中途改字会让整段前缀失效并重新计费。
 * zh/en 的固定语言要求由尾部消息投递。
 */
export const FIXED_LANGUAGE_DIRECTIVE = PROGRESS_LANGUAGE_DIRECTIVES.auto

/** 生成恒定分节文本；不接受开关或语言参数，开关语义只留给工具本身。 */
export function progressSectionText(): () => string {
  return () => PROGRESS_GUIDANCE + '\n\n' + FIXED_LANGUAGE_DIRECTIVE
}

/** 语言覆盖通知的来源 kind，便于客户端与日志区分通知和真人输入。 */
export const LANGUAGE_NOTICE_SOURCE_KIND = 'progress-updates-language'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'progress-updates-language': { kind: 'progress-updates-language' } & { form?: 'notice', summary?: string }
  }
}

export function languageOverrideNoticeText(language: ProgressUpdateLanguage): string {
  return 'Progress update output language override: ' + progressLanguageDirective(language)
    + ' This overrides the default instruction to write progress updates in the language the user is writing in;'
    + ' it applies to every progress update from now on.'
}

export function languageDefaultNoticeText(): string {
  return 'Progress update output language override ended: write the title and the message of every progress update'
    + ' in the language the user is writing in again (any earlier instruction to always use one fixed language'
    + ' no longer applies).'
}

/** 用 DSH 消息工厂造通知：手写字面量缺少 id/source 会在追加时被拒绝。 */
export function createLanguageNotice(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: LANGUAGE_NOTICE_SOURCE_KIND, form: 'notice', summary },
  })
}

export interface LanguageNoticeOutcome {
  readonly notice?: { readonly text: string, readonly summary: string }
  readonly remembered: ProgressUpdateLanguage
}

/**
 * 仅当模型当前知道的档位与设置不一致时通知：首次切换、切回 auto 都投一次，同档位
 * 重复设置不重复投递。
 */
export function resolveLanguageNotice(
  current: ProgressUpdateLanguage,
  remembered: ProgressUpdateLanguage | undefined,
): LanguageNoticeOutcome {
  const known = remembered ?? 'auto'
  if (current === known) return { remembered: current }
  if (current === 'auto') {
    return {
      notice: { text: languageDefaultNoticeText(), summary: 'progress update language: auto' },
      remembered: 'auto',
    }
  }
  return {
    notice: { text: languageOverrideNoticeText(current), summary: `progress update language: ${current}` },
    remembered: current,
  }
}
