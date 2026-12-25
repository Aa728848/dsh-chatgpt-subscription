/**
 * Model catalog for the WorkBuddy / CodeBuddy subscription.
 */

import type { WorkBuddyModelCredits, WorkBuddyRegion } from '../../../shared/workbuddy-contracts.ts'
import { DEFAULT_CONTEXT_WINDOW, FALLBACK_MAX_TOKENS } from './types.ts'
import { openAiGptContextWindow } from '../../common/openai-gpt-defaults.ts'
import { convergeWorkBuddyEffort } from '../../../shared/workbuddy-contracts.ts'

export interface WorkBuddyModelEntry {
  id: string
  name: string
  /**
   * Context length the gateway serves **by default** for this model.
   *
   * This route sends no explicit context-length parameter, so this is the
   * figure DSH's compaction and overflow decisions must use. It is not always
   * the model's maximum: the gateway reports both (for example
   * `deepseek-v4.1-flash` serves 300000 by default and allows 1000000).
   */
  contextWindow: number
  /** Largest context length the model accepts when one is requested. */
  maxContextWindow: number
  /** Output cap requested when the caller omits one. */
  maxTokens: number
  /** Regions whose backend serves this id. */
  regions: readonly WorkBuddyRegion[]
  /**
   * Consumption multiplier per region, as `/v3/config` publishes it. Optional on purpose: the multiplier
   * is the one field the gateway may omit for a model it otherwise describes (`default-model` ships an
   * empty string), so every catalog literal in this repo — test fixtures and the live parser alike —
   * must stay valid without it.
   */
  credits?: WorkBuddyModelCredits
  /** Whether the model accepts image input. */
  supportsImage: boolean
  /** Reasoning ladder the model accepts; empty for a non-reasoning model. */
  reasoningEfforts: readonly string[]
  /** Level this route selects when the caller names none. */
  defaultReasoningEffort: string | null
  /** Whether the model can be asked to skip thinking entirely. */
  canDisableThinking: boolean
  /** One-line note shown beside the model in the settings card. */
  description: string
}

/**
 * Models the gateway serves but does not publish in `/v3/config`. and `gemini-3.8-flash` all answered a normal streaming completion with 200 while being absent from
 * `/v3/config` entirely, and a reachable gateway *replaces* the shipped table with that list — so a row living only in the fallback would drop out of the picker the
 * moment the catalog loaded. The list is empty as of the 2026-11-16 read: all three ids are published now, with figures measured on the wire, and their rows therefore
 * live in {@link FALLBACK_MODELS} like any other. The seam stays rather than being deleted because the gap it covers belongs to the gateway, not to those three models:
 * the next id it serves without listing belongs here, and {@link withUnpublishedModels} is what keeps such a row offered.
 */
export const UNPUBLISHED_MODELS: readonly WorkBuddyModelEntry[] = []

/**
 * Offline fallback catalog, transcribed from a live `/v3/config` read.
 *
 * Last transcribed 2026-11-16 from both backends, with later live-read rows
 * appended as they launched. Used when the gateway cannot be reached (first run
 * before sign-in, or a network failure); a reachable gateway always wins.
 */
export const FALLBACK_MODELS: readonly WorkBuddyModelEntry[] = [
  {
    id: 'default-model',
    name: 'Auto',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxContextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    regions: ['intl'],
    // A routing alias, not a model: its target and capabilities are whatever
    // the subscription serves today, so the catalog claims neither.
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '动态路由，具体后端由订阅决定',
  },
  {
    id: 'fast-model',
    name: 'Fast',
    contextWindow: 200000,
    maxContextWindow: 200000,
    maxTokens: 32000,
    regions: ['intl'],
    credits: { intl: '0.34' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '响应快，适合简单任务',
  },
  {
    id: 'balanced-model',
    name: 'Balanced',
    contextWindow: 256000,
    maxContextWindow: 256000,
    maxTokens: 32000,
    regions: ['intl'],
    credits: { intl: '0.59' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '速度与质量兼顾，日常工作首选',
  },
  {
    id: 'primary-model',
    name: 'Primary',
    contextWindow: 272000,
    maxContextWindow: 272000,
    maxTokens: 72000,
    regions: ['intl'],
    credits: { intl: '3.31' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '高质量输出，胜任复杂任务',
  },
    // intl serves 300000 by default and allows 1M; cn serves 1M outright, so
    // the smaller served default is the window both regions honour. cn allows
    // switching thinking off here since the 2026-11-16 read but intl does not,
    // so the merged flag stays false.
  {
    id: 'deepseek-v4.1-flash',
    name: 'Deepseek-V4.1-Flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl', 'cn'],
    credits: { cn: '0.11', intl: '0.00' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'DeepSeek · 修订版 1214 · 原生多模态模型，支持 1M 上下文',
  },
  {
    id: 'deepseek-v4.1-flash-sg',
    name: 'Deepseek-V4.1-Flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '0.03' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'DeepSeek 旗舰模型，支持 1M 上下文窗口，原生多模态',
  },
    // intl serves 300000 by default and caps output at 32000; cn serves 1M and
    // allows 131072. Both figures take the smaller side.
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 32000,
    regions: ['intl', 'cn'],
    credits: { cn: '0.08', intl: '0.08' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Z.ai · 原生多模态模型，擅长视觉理解与专业任务',
  },
  {
    id: 'gpt-6-astra',
    name: 'GPT-6-Astra',
    contextWindow: 400000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '6.67' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: true,
    description: 'OpenAI 旗舰模型，擅长复杂推理与长程任务',
  },
    // The preview build. cn replaced it with `hy4std` and the `hy4flash` pair.
    // intl keeps serving it, so this row is intl-only and must not be offered
    // to cn.
  {
    id: 'hy4-preview',
    name: 'Hy4 Preview',
    contextWindow: 200000,
    maxContextWindow: 1000000,
    maxTokens: 64000,
    regions: ['intl'],
    credits: { intl: '0.29' },
    supportsImage: true,
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '混元思考模型，具有增强的推理能力',
  },
    // cn dropped `hy3` on the 2026-11-16 read (together with `hy3-x` and
    // `hy4free`); intl still serves it, so the row survives as intl-only.
  {
    id: 'hy3',
    name: 'Hy3',
    contextWindow: 192000,
    maxContextWindow: 192000,
    maxTokens: 64000,
    regions: ['intl'],
    credits: { intl: '0.00' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '混元思考模型，具有增强的推理能力',
  },
  {
    id: 'gpt-5.6-sol',
    name: 'GPT-5.6-Sol',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '3.47' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: true,
    description: 'OpenAI 旗舰模型，擅长复杂推理与长程任务',
  },
  {
    id: 'gpt-5.6-terra',
    name: 'GPT-5.6-Terra',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '1.39' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: true,
    description: 'OpenAI 均衡模型，兼顾能力、速度与成本',
  },
  {
    id: 'gpt-5.6-luna',
    name: 'GPT-5.6-Luna',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '0.14' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: true,
    description: 'OpenAI 轻量模型，响应快速，适合日常任务',
  },
  {
    id: 'gpt-5.5',
    name: 'GPT-5.5',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '3.31' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'OpenAI 旗舰编码模型，擅长长程任务',
  },
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    contextWindow: 272000,
    maxContextWindow: 272000,
    maxTokens: 72000,
    regions: ['intl'],
    credits: { intl: '1.65' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'OpenAI 旗舰编码模型，擅长长程任务',
  },
    // intl caps output at 48000 where cn allows 64000, and only intl lets the
    // trace be switched off. cn declares `max` as the default rung since the
    // 2026-11-16 read; the merged entry keeps `high`, the conservative rung
    // both regions declare and accept.
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 48000,
    regions: ['intl', 'cn'],
    credits: { cn: '0.69', intl: '0.69' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Z.ai · 旗舰模型，擅长复杂软件工程与长程智能体任务',
  },
    // intl caps output at 48000 where cn allows 64000, and the two region
    // ladders (`high`/`xhigh` on intl, `low`/`high`/`max` on cn since the
    // 2026-11-16 read) still share exactly the `high` rung.
  {
    id: 'glm-5.2',
    name: 'GLM-5.2',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 48000,
    regions: ['intl', 'cn'],
    credits: { cn: '0.79', intl: '0.79' },
    supportsImage: true,
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Z.ai · 支持 1M 上下文，擅长长程任务',
  },
    // intl serves 300000 by default and allows 1M; cn serves 1M outright.
  {
    id: 'minimax-m3.1-flash',
    name: 'MiniMax-M3.1-Flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl', 'cn'],
    credits: { cn: '0.08', intl: '0.08' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'max',
    canDisableThinking: false,
    description: 'MiniMax · 原生多模态，擅长办公、智能体与编程任务，推理速度优异',
  },
    // intl serves 300000 by default and allows 1M; cn serves 1M outright.
  {
    id: 'kimi-k3.1-pro',
    name: 'Kimi-K3.1-Pro',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 32000,
    regions: ['intl', 'cn'],
    credits: { cn: '0.97', intl: '0.97' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Moonshot AI · 新一代旗舰，办公、编程、3D 创作、金融研究与建模及长程智能体任务',
  },
  {
    id: 'kimi-k3.1-pro-highspeed',
    name: 'Kimi-K3.1-Pro-Highspeed',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 32000,
    regions: ['intl'],
    credits: { intl: '1.56' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'K3.1 Pro 高速版本，响应速度提升至 K3.1 Pro 的 2–3 倍，交互更流畅。',
  },
  {
    id: 'kimi-k3',
    name: 'Kimi-K3',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 32000,
    regions: ['intl'],
    credits: { intl: '1.62' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '擅长处理复杂的长程自主任务，前端开发能力突出，同时在知识工作与科研推理上表现出色。',
  },
  {
    id: 'grok-4.7',
    name: 'Grok-4.7',
    contextWindow: 200000,
    maxContextWindow: 500000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '1.90' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'SpaceXAI 打造的前沿模型，专为编程、智能体任务及知识型工作而设计。',
  },
    // Served but unpublished on the 2026-10-09 read, published by 2026-11-04.
    // the window inherited from `gemini-3.5-flash` is replaced by the real one.
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini-3.8-Flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 65536,
    regions: ['intl'],
    credits: { intl: '0.95' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
    canDisableThinking: false,
    description: '能力均衡，适合日常使用',
  },
  {
    id: 'gpt-6-sol',
    name: 'GPT-6-Sol',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '1.33' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '专为复杂编码和智能体工作流构建的模型',
  },
  {
    id: 'gpt-6-luna',
    name: 'GPT-6-Luna',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '0.07' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '专为单一聚焦、高吞吐量任务打造的高效模型',
  },
  {
    id: 'gpt-6.1-sol',
    name: 'GPT-6.1-Sol',
    contextWindow: 272000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '1.33' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '专为复杂编码和智能体工作流构建的模型',
  },
  {
    id: 'default',
    name: 'Default',
    contextWindow: 56000,
    maxContextWindow: 56000,
    maxTokens: 24000,
    regions: ['cn'],
    credits: { cn: '2.00' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['cn'],
    credits: { cn: '0.51' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'DeepSeek · 旗舰模型，支持 1M 上下文',
  },
  {
    id: 'deepseek-v4-flash',
    name: 'Deepseek-V4-Flash',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 50000,
    regions: ['cn'],
    credits: { cn: '0.17' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'deepseek-v3-2-volc',
    name: 'DeepSeek-V3.2',
    contextWindow: 96000,
    maxContextWindow: 96000,
    maxTokens: 32000,
    regions: ['cn'],
    credits: { cn: '0.29' },
    supportsImage: false,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'minimax-m2.5',
    name: 'MiniMax-M2.5',
    contextWindow: 200000,
    maxContextWindow: 200000,
    maxTokens: 48000,
    regions: ['cn'],
    credits: { cn: '0.18' },
    supportsImage: false,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'minimax-m2.7',
    name: 'MiniMax-M2.7',
    contextWindow: 200000,
    maxContextWindow: 200000,
    maxTokens: 48000,
    regions: ['cn'],
    credits: { cn: '0.19' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'MiniMax · 软件工程与办公工作流，涵盖调试与重构',
  },
  {
    id: 'glm-5.0',
    name: 'GLM-5.0',
    contextWindow: 200000,
    maxContextWindow: 200000,
    maxTokens: 48000,
    regions: ['cn'],
    credits: { cn: '0.80' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'glm-5.0-turbo',
    name: 'GLM-5.0-Turbo',
    contextWindow: 200000,
    maxContextWindow: 200000,
    maxTokens: 48000,
    regions: ['cn'],
    credits: { cn: '0.95' },
    supportsImage: false,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'glm-4.7',
    name: 'GLM-4.7',
    contextWindow: 200000,
    maxContextWindow: 200000,
    maxTokens: 48000,
    regions: ['cn'],
    credits: { cn: '0.23' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'glm-4.6',
    name: 'GLM-4.6',
    contextWindow: 168000,
    maxContextWindow: 168000,
    maxTokens: 32000,
    regions: ['cn'],
    credits: { cn: '0.23' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'glm-4.6v',
    name: 'GLM-4.6V',
    contextWindow: 128000,
    maxContextWindow: 128000,
    maxTokens: 32000,
    regions: ['cn'],
    credits: { cn: '0.11' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'kimi-k3-1',
    name: 'Kimi-K3',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 32000,
    regions: ['cn'],
    credits: { cn: '1.62' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Moonshot AI · 擅长大型代码库开发与复杂长程自主任务，前端开发、知识工作与科研推理突出（前代模型）',
  },
  {
    id: 'kimi-k2.8-preview',
    name: 'Kimi-K2.8-Preview',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 64000,
    regions: ['cn'],
    credits: { cn: '0.77' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: true,
    description: 'Moonshot AI · 擅长复杂长程自主任务、知识工作与科研推理，前端开发突出',
  },
  {
    id: 'kimi-k2.5',
    name: 'Kimi-K2.5',
    contextWindow: 164000,
    maxContextWindow: 164000,
    maxTokens: 32000,
    regions: ['cn'],
    credits: { cn: '0.45' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'kimi-k2-thinking',
    name: 'Kimi-K2-Thinking',
    contextWindow: 164000,
    maxContextWindow: 164000,
    maxTokens: 32000,
    regions: ['cn'],
    credits: { cn: '0.54' },
    supportsImage: false,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'hy4-preview-x',
    // Independent gateway id. Its identity conflicts with the intl preview row
    // and is not officially confirmed, so it must not inherit that row's name
    // or capabilities.
    name: 'hy4-preview-x',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxContextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    regions: ['cn'],
    credits: { cn: '0.29' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'hunyuan-chat',
    // Gateway id only. It is neither confirmed as TurboS nor safe to map onto
    // another Hunyuan row.
    name: 'hunyuan-chat',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxContextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    regions: ['cn'],
    credits: { cn: '0.10' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'space-bunny',
    name: 'Space-Bunny',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['cn'],
    credits: { cn: '0.08' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'max',
    canDisableThinking: false,
    description: '匿名模型 · 推理速度极快，编码能力强劲，支持原生多模态输入',
  },
  {
    id: 'step-5-preview',
    name: 'Step-5-Preview',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 64000,
    regions: ['cn'],
    credits: { cn: '0.33' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'StepFun · 新一代旗舰，编程、专业知识工作与多步骤智能体任务，支持 1M 上下文',
  },
  {
    id: 'mimo-v2.6-pro',
    name: 'Xiaomi MiMo-V2.6-Pro',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['cn'],
    credits: { cn: '0.13' },
    supportsImage: true,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Xiaomi · 旗舰推理模型，面向专业、复杂长程工作流，兼顾高阶科研与网络安全',
  },
    // A gateway id (a probable alias at most), not an officially confirmed
    // model name. Keep it independent and claim no capabilities for it.
  {
    id: 'hy4std',
    name: 'hy4std',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxContextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    regions: ['cn'],
    credits: { cn: '0.29' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
    // Gateway ids, cn-only. The free suffix is not evidence that this row shares
    // its sibling's capability shape, so neither entry inherits from the other.
  {
    id: 'hy4flash-free',
    name: 'hy4flash-free',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxContextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    regions: ['cn'],
    credits: { cn: '0.00' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'hy4flash',
    name: 'hy4flash',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxContextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    regions: ['cn'],
    credits: { cn: '0.03' },
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  },
  {
    id: 'minimax-m4',
    name: 'MiniMax-M4',
    contextWindow: 1000000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['cn'],
    credits: { cn: '0.35' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'MiniMax 全新旗舰模型，办公场景王者，支持长程编码，Coding to Everything',
  },
  // The desktop gateway publishes the base id in both regions and an intl-only
  // paid id with the same capabilities. Both advertise a 300K served default
  // within a 1M maximum; the CLI identity's shorter catalog is not authoritative.
  {
    id: 'kimi-k3.2-flash',
    name: 'Kimi-K3.2-Flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl', 'cn'],
    credits: { cn: '0.10', intl: '0.00' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Kimi 首个 Flash 模型，主打速度、成本与性能的平衡，面向日常高频任务和低延迟场景。',
  },
  {
    id: 'kimi-k3.2-flash-paid',
    name: 'Kimi-K3.2-Flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 128000,
    regions: ['intl'],
    credits: { intl: '0.10' },
    supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: 'Kimi 首个 Flash 模型，主打速度、成本与性能的平衡，面向日常高频任务和低延迟场景。',
  },
  // 2026-12-24 CN /v3/config read. Both rows are published under the same display name;
  // the paid row carries an explicit `-paid` id while the base id is the limited-time free tier.
  {
    id: 'hy4.1-flash',
    name: 'Hy4.1 flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 64000,
    regions: ['cn'],
    credits: { cn: '0.00' },
    supportsImage: true,
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '更轻量、更高效的日常主力模型。适合日常办公等高频、规模化场景',
  },
  {
    id: 'hy4.1-flash-paid',
    name: 'Hy4.1 flash',
    contextWindow: 300000,
    maxContextWindow: 1000000,
    maxTokens: 64000,
    regions: ['cn'],
    credits: { cn: '0.03' },
    supportsImage: true,
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    canDisableThinking: false,
    description: '更轻量、更高效的日常主力模型。适合日常办公等高频、规模化场景',
  },
]

/**
 * Models the picker offers on a fresh install.
 *
 * Deliberately short: the catalog holds every id the subscription serves, and
 * the picker is far more usable with the handful of general-purpose models. The
 * card lets a user add the rest, and a first-run default expands to everything
 * the account's region can actually call.
 */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = [
  'glm-5.3',
  'deepseek-v4.1-flash',
  'hy4std',
  'kimi-k3.1-pro',
]

/**
 * "Never edited" is recognised by matching the CURRENT shipped set, so replacing the set outright
 * would turn every existing install into what looks like a user who hand-picked a short list — and the
 * picker would quietly narrow to it, because the 2026-11-04 refresh dropped two of the retired ids
 * outright (`kimi-k2.6` is gone from both regions, `hy4-preview` is intl-only now).
 */
const RETIRED_DEFAULT_SELECTIONS: readonly (readonly string[])[] = [
  ['glm-5.3', 'deepseek-v4.1-flash', 'hy4-preview', 'kimi-k2.6'],
]

/**
 * Whether a stored selection is still a shipped default, i.e. the user never
 * touched the picker.
 *
 * Same size and same members, not order-sensitive: the card writes the list in
 * catalog order, which one default can spell two ways.
 */
export function isUntouchedModelSelection(stored: readonly string[]): boolean {
  if (stored.length === 0) return false
  return [DEFAULT_VISIBLE_MODEL_IDS, ...RETIRED_DEFAULT_SELECTIONS].some((shipped) => {
    const known = new Set(shipped)
    return stored.length === known.size && stored.every((id) => known.has(id))
  })
}

/** Every id the fallback knows, in declaration order. */
export const WORKBUDDY_MODEL_IDS: readonly string[] = FALLBACK_MODELS.map((model) => model.id)

/**
 * Add the served-but-unpublished models to a live `/v3/config` catalog. A reachable gateway replaces
 * the shipped table with the list it publishes, so a model it serves without listing ({@link
 * UNPUBLISHED_MODELS}) would drop out of the picker the moment the catalog loads. Merging here keeps
 * it offered. A published entry always wins: the gateway is the authority on anything it does
 * describe, so these rows only fill ids the payload is silent about.
 */
export function withUnpublishedModels(
  catalog: readonly WorkBuddyModelEntry[],
  region: WorkBuddyRegion,
): WorkBuddyModelEntry[] {
  const known = new Set(catalog.map((model) => model.id))
  const extra = UNPUBLISHED_MODELS.filter(
    (model) => model.regions.includes(region) && !known.has(model.id),
  )
  return extra.length > 0 ? [...catalog, ...extra] : [...catalog]
}

/**
 * Resolve one entry from a catalog.
 *
 * An unknown id resolves to a synthetic text-only entry rather than the first
 * catalog row: reporting a real model's capabilities for an id it does not
 * describe would mis-declare image support and route a request to a 400.
 */
export function resolveWorkBuddyModel(
  id: string,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): WorkBuddyModelEntry {
  const found = catalog.find((model) => model.id === id)
  if (found !== undefined) {
    // Normalize on read rather than editing the transcribed table: the gateway
    // names a default from a wider vocabulary than the ladder it publishes for
    // the same model (`medium` for entries that expose only `low`/`high`/`max`).
    // Left as-is, that value is dropped by the level-resolution step, no
    // `reasoning_effort` is sent, and the model returns empty reasoning.
    const ladder = found.reasoningEfforts
    const declared = found.defaultReasoningEffort
    if (declared === null || ladder.includes(declared)) return found
    return { ...found, defaultReasoningEffort: convergeWorkBuddyEffort(declared, ladder) }
  }
  return {
    id,
    name: id,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxContextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    regions: ['cn', 'intl'],
    // Nothing is published for an id no catalog describes, so no rate is.
    credits: {},
    supportsImage: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    canDisableThinking: false,
    description: '',
  }
}

/** Whether one catalog knows this exact id. */
export function isWorkBuddyModelId(
  id: unknown,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): id is string {
  return typeof id === 'string' && catalog.some((model) => model.id === id)
}

/**
 * Vendor families, resolved from a model id. In a picker that reads as noise — the eye cannot tell
 * that the GPT entries belong together — so the list is grouped by family before it is shown. The
 * rules are ordered, first match wins. Only families this subscription actually serves are listed: a
 * rule for a model that cannot appear would be a guess about a future catalog.
 */
const WORKBUDDY_VENDOR_RULES: ReadonlyArray<{ re: RegExp; family: string }> = [
  // WorkBuddy's own routing aliases, which are not a vendor at all — they
  // forward to whichever model the subscription points them at today.
  { re: /^(default|fast|balanced|primary|deep)(-model)?$/, family: 'alias' },
  { re: /^gpt-/, family: 'openai' },
  { re: /^gemini-/, family: 'google' },
  { re: /^glm-/, family: 'zhipu' },
  { re: /^kimi-/, family: 'moonshot' },
  { re: /^deepseek-/, family: 'deepseek' },
  // Tencent's own family: `hy3`/`hy4std`/`hy4flash` are Hunyuan (`hy` is the
  // vendor's own short spelling) and `hunyuan-chat` is the same vendor spelled
  // out, so both must land in one group.
  { re: /^hy[0-9]/, family: 'tencent' },
  { re: /^hunyuan/, family: 'tencent' },
  { re: /^minimax-/, family: 'minimax' },
  { re: /^mimo-/, family: 'xiaomi' },
  { re: /^step-/, family: 'stepfun' },
  { re: /^grok-/, family: 'xai' },
  { re: /^space-bunny$/, family: 'space-bunny' },
]

/** The vendor family one model belongs to. */
export function workBuddyModelVendor(id: string): string {
  const value = id.toLowerCase()
  for (const rule of WORKBUDDY_VENDOR_RULES) {
    if (rule.re.test(value)) return rule.family
  }
  return id
}

/**
 * Numeric segments of a model id, e.g. `gpt-6-astra` → [6].
 *
 * Version numbers are compared as numbers, so GPT-6.0 sorts below GPT-6.6 rather
 * than above it as it would if the strings were compared.
 */
function versionSegments(id: string): number[] {
  return [...id.toLowerCase().matchAll(/\d+/g)].map((match) => Number(match[0]))
}

/**
 * Order two models of one family, newest generation first. Catalog order alone is not good enough. The
 * models served but not published are appended after the published list, which left `gpt-6-sol` below
 * `gpt-5.4` — the newest models at the bottom of their own group. Ties keep catalog order, so
 * `deepseek-v4.1-flash` still leads its `-flash-sg` sibling.
 */
function compareWithinFamily(a: { id: string }, b: { id: string }): number {
  const left = versionSegments(a.id)
  const right = versionSegments(b.id)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const x = left[index]
    const y = right[index]
    // One id runs out of segments: the longer one names a refinement of it
    // (`gpt-5.6` vs `gpt-5.6-sol`), so it follows.
    if (x === undefined) return 1
    if (y === undefined) return -1
    if (x !== y) return y - x
  }
  return 0
}

/**
 * Group a list so every vendor's models sit together.
 *
 * Families appear in the order their first model does — the catalog decides
 * which vendor leads, not this function — and each family is ordered newest
 * generation first.
 */
export function groupWorkBuddyModelsByVendor<T extends { id: string }>(models: readonly T[]): T[] {
  const families = new Map<string, T[]>()
  for (const model of models) {
    const family = workBuddyModelVendor(model.id)
    const bucket = families.get(family)
    if (bucket === undefined) families.set(family, [model])
    else bucket.push(model)
  }
  return [...families.values()]
    .map((bucket) => [...bucket].sort(compareWithinFamily))
    .flat()
}

/**
 * Models an account in `region` can actually call, grouped by vendor.
 *
 * Grouped here rather than in the settings card because this is also what the
 * request path resolves against: one ordering rule, so the picker and the
 * adapter can never disagree about which models a region offers.
 */
export function modelsForRegion(
  region: WorkBuddyRegion,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): WorkBuddyModelEntry[] {
  return groupWorkBuddyModelsByVendor(catalog.filter((model) => model.regions.includes(region)))
}

/**
 * Regions the shipped table lists for one exact id, or undefined for an id it
 * does not describe. Unknown stays unknown: claiming either region for it would
 * steer requests away from accounts that may well serve it.
 */
export function workBuddyModelRegions(
  id: string,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): readonly WorkBuddyRegion[] | undefined {
  const regions = new Set<WorkBuddyRegion>()
  for (const model of catalog) {
    if (model.id === id) for (const region of model.regions) regions.add(region)
  }
  return regions.size === 0 ? undefined : [...regions]
}

/** Every selectable model advertises image input; upstream owns acceptance. */
export function workBuddyModelSupportsImage(
  _id: string,
  _catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): boolean {
  return true
}

/**
 * Reasoning ladder one model accepts, plus `none` when its trace can be turned off.
 *
 * The ladder in the catalog is what the model ACCEPTS, so `none` never appears
 * in it; `canDisableThinking` is the separate statement that switching thinking
 * off is allowed, and this is the single place that turns it into the one level
 * the picker can offer. Callers that need the ladder alone read the entry.
 */
export function workBuddyReasoningEfforts(
  id: string,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): readonly string[] {
  const entry = resolveWorkBuddyModel(id, catalog)
  if (!entry.canDisableThinking || entry.reasoningEfforts.length === 0) return entry.reasoningEfforts
  return entry.reasoningEfforts.includes('none') ? entry.reasoningEfforts : ['none', ...entry.reasoningEfforts]
}

/**
 * Consumption multiplier per region one model publishes.
 *
 * Read through {@link resolveWorkBuddyModel} like the other accessors, so an id
 * no catalog describes reports `{}` — "no rate published" rather than a rate
 * of zero.
 */
export function workBuddyModelCredits(
  id: string,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): WorkBuddyModelCredits {
  return resolveWorkBuddyModel(id, catalog).credits ?? {}
}

/** Output cap requested when the caller omits one. */
export function maxOutputTokensFor(
  id: string,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): number {
  return resolveWorkBuddyModel(id, catalog).maxTokens || FALLBACK_MAX_TOKENS
}

/** Context window assumed when no override is saved. */
export function defaultContextWindowFor(
  id: string,
  catalog: readonly WorkBuddyModelEntry[] = FALLBACK_MODELS,
): number {
  return openAiGptContextWindow(id)
    ?? (resolveWorkBuddyModel(id, catalog).contextWindow || DEFAULT_CONTEXT_WINDOW)
}
