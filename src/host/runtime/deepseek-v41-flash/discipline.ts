/**
 * DeepSeek V4.1 Flash 专属静态纪律段：鼓励以查询代替长时间推理，减少工具噪声，
 * 并保持面向用户的输出可读。正文逐字节恒定，不随步数或工具列表变化。
 */
import { allowsModelGuidance, readStateAnchorSetting, type ModelScaffoldingOptions, type StateAnchorOption } from '../scaffolding-policy.ts'
import { isDeepSeekV41Flash, readScopeRoute, resolveDeepSeekFlashGeneration, type FlashGenerationResolver } from './match.ts'
import { installSystemPromptTailSection } from '../event-host.ts'

/** 注入系统提示词的分节名（全局唯一）。 */
export const DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION = 'plugin:deepseek-v41-flash-discipline'

/**
 * 恒定排序值：高于所有内置分节，保证经排序后落于系统提示词末尾，且跨步不触发增量更新。
 */
export const DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER = 20_000

/** 逐字节恒定的纪律正文；刻意不用密集加粗列表，避免模型把高噪声格式镜像到回复里。 */
export const DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT = [
  '## DeepSeek V4.1 Flash Execution & Output Guidance',
  '',
  '### Execution and reasoning',
  'Follow the latest goal, corrections, permissions and limits. Use tools for facts that can change a decision; reserve deeper reasoning for trade-offs, causes and edge cases. Batch independent reads and return concise evidence with paths, symbols and diagnostics. Respect time and cost limits; never assume a tool is free. Do not rerun a passed check without a relevant change.',
  '',
  'Before calling something absent, unused, unaffected or already handled, check the decisive evidence. A search miss can hide configuration, registrations or generated callers. A rule restated from memory is not evidence: verify uncertain contracts against the installed version.',
  '',
  'Before a shared or irreversible change, find what depends on the target, identify one downstream effect it can trigger and check authorization. Guards and failing tests arrive only after an action. Verify affected callers and the actual workflow afterward.',
  '',
  'If two attempts yield no new evidence, isolate the smallest failing case, change the hypothesis or report the blocker. Keep useful progress; do not restart a scan after compaction. Use the latest goal and [V4.1-Flash State Anchor] when resuming; deliver only when all GOAL items and user-stated completion conditions are verified. State any gaps honestly: green tests alone are not completion.',
  '',
  '### Readable final responses',
  'Answer in the user’s language and requested format without reducing internal reasoning depth. Lead with the result, then the evidence, risks and unresolved work. Keep simple answers short. Use headings only for distinct topics; avoid dense formatting, log dumps and tool-by-tool narration.',
].join('\n')

/** Fixed per route; leave formatting and tool mechanics to the host. */
export const DEEPSEEK_FLASH_1214_DISCIPLINE = [
  '## DeepSeek Flash execution',
  'Follow the latest scope and approvals. Verify facts and installed APIs. Skip unchanged rechecks.',
  'Batch reads; use Promise.allSettled for partial results. Cite evidence, not logs.',
  'Before shared or irreversible changes, check authority, downstream effects and a reversible alternative.',
  'Order dependencies. Test callers and real workflows, including rendered UI. Reobserve before resuming; never replay uncertain actions.',
  'For speedups compare equal workloads and outputs; at a plateau probe a distinct approach. If stuck, change tack or report the blocker. Answer in the user’s language.',
].join('\n')

export interface DisciplineGuardOptions extends ModelScaffoldingOptions {
  readonly stateAnchorMode?: StateAnchorOption | undefined
  readonly enabled?: () => boolean
  readonly generationOf?: FlashGenerationResolver | undefined
}

/** 安装仅对 V4.1 Flash 生效的纪律注入器；宿主无事件总线时返回空操作。 */
export function installDeepSeekV41FlashDiscipline(
  ctx: unknown,
  options: DisciplineGuardOptions = {},
): () => void {
  // A live gateway catalog refresh must not rewrite the system prefix of an active route.
  const sections = new WeakMap<object, { provider?: string; model: string; text: string }>()
  return installSystemPromptTailSection(ctx, {
    enabled: options.enabled,
    resolveSection: (scope, modelSelection) => {
      const route = readScopeRoute(scope, modelSelection)
      const { provider, model } = route
      if (!model || !isDeepSeekV41Flash(model, provider)) return undefined
      if (!allowsModelGuidance(options, scope, route)) return undefined
      const session = scope && typeof scope === 'object' && 'session' in scope ? scope.session : scope
      const owner = session && typeof session === 'object' ? session : undefined
      const cached = owner && sections.get(owner)
      const unchanged = cached && cached.model === model && cached.provider === provider
      const text = unchanged
        ? cached.text
        : (options.generationOf ?? resolveDeepSeekFlashGeneration)(route) === '1214'
          ? DEEPSEEK_FLASH_1214_DISCIPLINE : DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT
      if (owner && !unchanged) sections.set(owner, { ...(provider ? { provider } : {}), model, text })
      return {
        name: DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION,
        order: DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER,
        text: readStateAnchorSetting(options.stateAnchorMode) === 'off'
          ? text.replace(' and [V4.1-Flash State Anchor]', '') : text,
        interpolate: false,
      }
    },
  })
}
