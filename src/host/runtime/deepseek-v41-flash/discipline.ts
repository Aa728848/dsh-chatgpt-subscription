/**
 * DeepSeek V4.1 Flash 专属静态纪律段：鼓励以查询代替长时间推理，减少工具噪声，
 * 并保持面向用户的输出可读。正文逐字节恒定，不随步数或工具列表变化。
 */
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
  'Verify locally checkable facts—file contents, line numbers, types, schemas, error traces, and test outcomes—through tools instead of speculating across long internal deliberation. Reserve deep reasoning for architecture trade-offs, root-cause synthesis, and edge-case checks.',
  '',
  'Before concluding that something is absent, unused, unaffected, impossible, or already handled, run the cheap check that would change your decision if you were wrong; confident shortcuts are where errors concentrate. A search with no hits only shows that no direct reference was found: registrations, configuration, string lookups, and generated code can still depend on the target.',
  '',
  'Before a change that other code or data may rely on (deleting, renaming, overwriting, or altering a signature, schema, or configuration), use tools to find what depends on the target and confirm those dependents still work afterward. Read-only checks are cheap here, so do not ration them. Runtime notices, guards, and failing tests arrive only after an action has happened; they are not a reason to skip a check before it.',
  '',
  'Tool use is free or cheap in this session, and the budget is ample. Do not conserve reads, searches, tool calls, or verification to protect a budget; use as much support as the task needs, including parallel reads and re-checks after changes (no need to re-run an identical check that already passed on unchanged state).',
  '',
  'Before a state-changing action—delete, rename, publish, submit, overwrite, or change a shared contract—name the immediate state it changes and one downstream effect it can trigger. If that effect is not written in the rules or visible in a tool result, run one minimal check instead of assuming it away.',
  '',
  'When you notice a risk you cannot handle now, put it in the task list with the condition that makes it urgent; do not leave it only in prose. A rule restated from memory is not evidence: verify an ambiguous limit with one minimal tool call.',
  '',
  'When inspecting multiple files, searching symbols, or reading large logs, prefer one programmatic batch (`code_run` / `run_code`) or parallel read-only calls that return concise structured evidence rather than raw log dumps.',
  '',
  'Act as soon as you have a clear plan or verified evidence instead of re-deriving settled facts. If two consecutive attempts in the same direction add no new evidence or hit the same error, switch to minimal reproduction or inspect the underlying definition. Follow `[V4.1-Flash State Anchor]` notices to stay on the primary goal, and deliver only when all GOAL items and user-stated completion conditions are verified; green tests alone are not completion.',
  '',
  '### Readable final responses',
  'Write final answers for comfortable human reading in the same language the user used, without reducing internal reasoning depth.',
  '',
  'Lead with the direct conclusion or outcome in one or two complete sentences, then organize supporting details by importance. Scale the structure to the task: keep brief answers as short plain paragraphs without unnecessary headings or bullet walls, and use short `##` / `###` headings only when a longer explanation genuinely spans distinct topics.',
  '',
  'Use clear, complete sentences with natural transitions instead of telegraphic chains packed with arrows, slashes, or stacked parentheticals. Limit each sentence to at most one brief parenthetical note, keep paragraphs to roughly 3–4 lines, and leave a blank line around headings, lists, and fenced code blocks.',
  '',
  'Use formatting sparingly. Reserve bold for occasional genuine emphasis—never bold every bullet lead-in, full sentences, or inline code spans. Keep lists flat (at most two levels deep, 3–6 concise items per group). Use Markdown tables only for compact multi-column comparisons (2–4 short columns), never for multi-sentence prose. Summarize tool work by outcome and verified evidence rather than narrating every read or command, and cite paths or symbols instead of pasting long unmodified code blocks.',
].join('\n')

/** Fixed per route; leave formatting and tool mechanics to the host. */
export const DEEPSEEK_FLASH_1214_DISCIPLINE = [
  '## DeepSeek Flash execution',
  'Follow the latest user goal and corrections. Use tools to check decision-changing facts, then act. Do not re-read unchanged evidence or rerun a passing check without a reason.',
  'Batch independent read-only checks. In Code Mode use Promise.allSettled when partial results are useful; keep each result linked to its source and report failed members. Return concise evidence, not entire logs.',
  'Keep dependent operations and mutations ordered. Check affected callers before changing shared behavior. Verify the resulting state; a dispatched action or a successful sibling check does not prove the whole task succeeded.',
  'If attempts stop producing evidence, change approach or report the blocker. Preserve user approvals and scope. On desktop tasks, observe fresh state after changes or resuming; never repeat uncertain input blindly.',
  'Finish against the requested criteria. Answer in the user’s language with verified outcomes, remaining risks and unresolved work.',
].join('\n')

export interface DisciplineGuardOptions {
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
        text,
        interpolate: false,
      }
    },
  })
}
