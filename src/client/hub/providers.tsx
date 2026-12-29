/** Provider registry: one descriptor per subscription line; the overview, navigation and card rendering all read this table. */
import type { ReactElement } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { ROUTE_PREFIX } from '../../compat.ts'
import type { LineProxyProviderId } from '../../shared/contracts.ts'
import { MINIMAX_CODE_ROUTE_PREFIX } from '../../shared/minimax-code-contracts.ts'
import {
  GLM_CODING_PLAN_PROVIDER_NAME,
  GLM_CODING_PLAN_ROUTE_PREFIX,
} from '../../shared/glm-coding-plan-contracts.ts'
import {
  STEP_CODE_PROVIDER_NAME,
  STEP_CODE_ROUTE_PREFIX,
} from '../../shared/step-code-contracts.ts'
import { CodexSubscriptionSection } from '../providers/codex-chatgpt/CodexSubscriptionSection.tsx'
import { CommandCodeSection } from '../providers/command-code/CommandCodeSection.tsx'
import { KimiCodeSection } from '../providers/kimi-code/KimiCodeSection.tsx'
import { MinimaxCodeSection } from '../providers/minimax-code/MinimaxCodeSection.tsx'
import { GlmCodingPlanSection } from '../providers/glm-coding-plan/GlmCodingPlanSection.tsx'
import { ClaudeSection } from '../providers/claude/ClaudeSection.tsx'
import { OllamaSection } from '../providers/ollama/OllamaSection.tsx'
import { AntigravityAcpSection } from '../providers/antigravity-acp/AntigravityAcpSection.tsx'
import { AwsQuickSection } from '../providers/aws-quick/AwsQuickSection.tsx'
import { OpenCodeGoSection } from '../providers/opencode-go/OpenCodeGoSection.tsx'
import { CopilotSection } from '../providers/copilot/CopilotSection.tsx'
import { VolcengineArkSection } from '../providers/volcengine-ark/ArkSection.tsx'
import { COPILOT_PROVIDER_NAME, COPILOT_ROUTE_PREFIX } from '../../shared/copilot-contracts.ts'
import { VOLCENGINE_ARK_PROVIDER_NAME, VOLCENGINE_ARK_ROUTE_PREFIX } from '../../shared/volcengine-ark-contracts.ts'
import { OPENCODE_GO_PROVIDER_NAME, OPENCODE_GO_ROUTE_PREFIX } from '../../shared/opencode-go-contracts.ts'
import { StepCodeSection } from '../providers/step-code/StepCodeSection.tsx'
import { ClinePassSection } from '../providers/cline-pass/ClinePassSection.tsx'
import { CLINE_PASS_PROVIDER_NAME, CLINE_PASS_ROUTE_PREFIX } from '../../shared/cline-pass-contracts.ts'
import { QoderSection } from '../providers/qoder/QoderSection.tsx'
import { QODER_PROVIDER_NAME, QODER_ROUTE_PREFIX } from '../../shared/qoder-contracts.ts'
import { OpenDesignSection } from '../providers/opendesign/OpenDesignSection.tsx'
import { OPENDESIGN_PROVIDER_NAME, OPENDESIGN_ROUTE_PREFIX } from '../../shared/opendesign-contracts.ts'
import { WorkBuddySection } from '../providers/workbuddy/WorkBuddySection.tsx'
import { QianwenTokenPlanSection } from '../providers/qianwen-token-plan/QianwenTokenPlanSection.tsx'
import { QIANWEN_TOKEN_PLAN_PROVIDER_NAME, QIANWEN_TOKEN_PLAN_ROUTE_PREFIX } from '../../shared/qianwen-token-plan-contracts.ts'
import { RelayOneSection } from '../providers/relayone/RelayOneSection.tsx'
import { RELAYONE_PROVIDER_NAME, RELAYONE_ROUTE_PREFIX } from '../../shared/relayone-contracts.ts'
import { ClaudeApiSection } from '../providers/claude-api/ClaudeApiSection.tsx'
import { CLAUDE_API_PROVIDER_NAME, CLAUDE_API_ROUTE_PREFIX } from '../../shared/claude-api-contracts.ts'
import { ChatGptApiSection } from '../providers/chatgpt-api/ChatGptApiSection.tsx'
import { CodeartsSection } from '../providers/codearts/CodeartsSection.tsx'
import { CHATGPT_API_PROVIDER_NAME, CHATGPT_API_ROUTE_PREFIX } from '../../shared/chatgpt-api-contracts.ts'
import { QianfanTokenPlanSection } from '../providers/qianfan-token-plan/QianfanSection.tsx'
import { QIANFAN_TOKEN_PLAN_PROVIDER_NAME, QIANFAN_TOKEN_PLAN_ROUTE_PREFIX } from '../../shared/qianfan-token-plan-contracts.ts'
import { LongcatSection } from '../providers/longcat/LongcatSection.tsx'
import { LONGCAT_PROVIDER_NAME, LONGCAT_ROUTE_PREFIX } from '../../shared/longcat-contracts.ts'
import { XiaomiMimoTokenPlanSection } from '../providers/xiaomi-mimo/MimoSection.tsx'
import { XIAOMI_MIMO_PROVIDER_NAME, XIAOMI_MIMO_ROUTE_PREFIX } from '../../shared/xiaomi-mimo-contracts.ts'
import { TencentTokenHubSection } from '../providers/tencent-tokenhub/TokenHubSection.tsx'
import { TENCENT_TOKENHUB_PROVIDER_NAME, TENCENT_TOKENHUB_ROUTE_PREFIX } from '../../shared/tencent-tokenhub-contracts.ts'
import { AlibabaTokenPlanSection } from '../providers/alibaba-token-plan/AtpSection.tsx'
import { ALIBABA_TOKEN_PLAN_PROVIDER_NAME, ALIBABA_TOKEN_PLAN_ROUTE_PREFIX } from '../../shared/alibaba-token-plan-contracts.ts'
import { OpenCodeZenSection } from '../providers/opencode-zen/OpenCodeZenSection.tsx'
import { Sub2ApiSection } from '../providers/sub2api/Sub2ApiSection.tsx'
import { SUB2API_PROVIDER_NAME, SUB2API_ROUTE_PREFIX } from '../../shared/sub2api-contracts.ts'
import { CODEARTS_PROVIDER_NAME, CODEARTS_ROUTE_PREFIX } from '../../shared/codearts-contracts.ts'
import { GrokSection } from '../providers/grok/GrokSection.tsx'
import { GROK_PROVIDER_NAME, GROK_ROUTE_PREFIX } from '../../shared/grok-contracts.ts'
import { OPENCODE_ZEN_PROVIDER_NAME, OPENCODE_ZEN_ROUTE_PREFIX } from '../../shared/opencode-zen-contracts.ts'
import { VercelTokenPassSection } from '../providers/vercel-token-pass/VercelTokenPassSection.tsx'
import { ComposioSection } from '../providers/composio/ComposioSection.tsx'
import { COMPOSIO_PROVIDER_NAME, COMPOSIO_ROUTE_PREFIX } from '../../shared/composio-contracts.ts'
import { VERCEL_TOKEN_PASS_PROVIDER_NAME, VERCEL_TOKEN_PASS_ROUTE_PREFIX } from '../../shared/vercel-token-pass-contracts.ts'
import { DoubaoWorkSection } from '../providers/doubao-work/DoubaoWorkSection.tsx'
import { DOUBAO_WORK_PROVIDER_NAME, DOUBAO_WORK_ROUTE_PREFIX } from '../../shared/doubao-work-contracts.ts'
import type { HubProviderId } from './brand-icons.tsx'

export interface HubDetailRenderProps {
  t: (key: any) => string
  onModelChange?: () => void
  runtime: PropsRuntime<'settings.section'>
}

export type HubProviderCategory = 'subscription' | 'api-key' | 'local'

export interface HubProviderDescriptor {
  id: HubProviderId
  /** Fallback literal name when the language pack has no entry; the dictionary is asked first. */
  name: string
  category: HubProviderCategory
  /** Each line keeps exactly one writer of its `enabled` flag; the aggregated overview route stays read-only. */
  setEnabled: ((enabled: boolean) => Promise<void>) | null
  /** Per-line proxy preference key; null when an external CLI owns networking. */
  proxyLine: LineProxyProviderId | null
  renderDetail(props: HubDetailRenderProps): ReactElement
}

async function postLineSettings(prefix: string, body: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${prefix}/settings`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const envelope = await response.json() as { ok: boolean; error?: { message?: string } | string }
  if (!response.ok || !envelope.ok) {
    const error = envelope.error
    throw new Error(typeof error === 'object' && error !== null ? error.message ?? 'Request failed' : String(error ?? 'Request failed'))
  }
}

async function setChatGptEnabled(enabled: boolean): Promise<void> {
  const response = await fetch(`${ROUTE_PREFIX}/preferences/update`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  const envelope = await response.json() as { ok: boolean; error?: { message?: string } }
  if (!response.ok || !envelope.ok) throw new Error(envelope.error?.message ?? 'Request failed')
}

/** Dictionary name first; the locale service answers with the key on a miss, which is how the fallback is detected. */
export function hubCardName(descriptor: HubProviderDescriptor, t: (key: string) => string): string {
  const key = `cardName.${descriptor.id}`
  const text = t(key)
  return text === key ? descriptor.name : text
}

export const HUB_PROVIDERS: readonly HubProviderDescriptor[] = [
  {
    id: 'chatgpt',
    proxyLine: 'codex-chatgpt',
    name: 'ChatGPT',
    category: 'subscription',
    setEnabled: setChatGptEnabled,
    renderDetail: ({ t, runtime }) => <CodexSubscriptionSection t={t} {...runtime} />,
  },
  {
    id: 'command-code',
    proxyLine: 'command-code',
    name: 'Command Code',
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings('/command-code/api', { enabled }),
    renderDetail: ({ onModelChange }) => <CommandCodeSection onModelChange={onModelChange} />,
  },
  {
    id: 'kimi-code',
    proxyLine: 'kimi-code',
    name: 'Kimi Code',
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings('/kimi-code/api', { enabled }),
    renderDetail: ({ onModelChange }) => <KimiCodeSection onModelChange={onModelChange} />,
  },
  {
    id: 'minimax-code',
    proxyLine: 'minimax-code',
    name: 'MiniMax Code',
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(MINIMAX_CODE_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <MinimaxCodeSection onModelChange={onModelChange} />,
  },
  {
    id: 'glm-coding-plan',
    proxyLine: 'glm-coding-plan',
    name: GLM_CODING_PLAN_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(GLM_CODING_PLAN_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <GlmCodingPlanSection onModelChange={onModelChange} />,
  },
  {
    id: 'claude',
    proxyLine: 'claude-subscription',
    name: 'Claude',
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings('/claude/api', { enabled }),
    renderDetail: ({ onModelChange }) => <ClaudeSection onModelChange={onModelChange} />,
  },
  {
    id: 'claude-api',
    proxyLine: 'claude-api',
    name: CLAUDE_API_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(CLAUDE_API_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <ClaudeApiSection onModelChange={onModelChange} />,
  },
  {
    id: 'ollama',
    proxyLine: 'ollama',
    name: 'Ollama',
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings('/ollama/api', { enabled }),
    renderDetail: ({ onModelChange }) => <OllamaSection onModelChange={onModelChange} />,
  },
  {
    id: 'step-code',
    proxyLine: 'step-code',
    name: STEP_CODE_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(STEP_CODE_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <StepCodeSection onModelChange={onModelChange} />,
  },
  {
    id: 'cline-pass',
    proxyLine: 'cline-pass',
    name: CLINE_PASS_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(CLINE_PASS_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <ClinePassSection onModelChange={onModelChange} />,
  },
  {
    id: 'qoder',
    proxyLine: 'qoder',
    name: QODER_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(QODER_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <QoderSection onModelChange={onModelChange} />,
  },
  {
    id: 'opendesign',
    proxyLine: 'opendesign',
    name: OPENDESIGN_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(OPENDESIGN_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <OpenDesignSection onModelChange={onModelChange} />,
  },
  {
    id: 'workbuddy',
    proxyLine: 'workbuddy-subscription',
    name: 'WorkBuddy',
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings('/workbuddy/api', { enabled }),
    renderDetail: ({ onModelChange }) => <WorkBuddySection onModelChange={onModelChange} />,
  },
  {
    id: 'antigravity-acp',
    proxyLine: 'antigravity-acp',
    name: 'Antigravity (ACP)',
    category: 'local',
    setEnabled: (enabled) => postLineSettings('/antigravity-acp/api', { enabled }),
    renderDetail: ({ onModelChange }) => <AntigravityAcpSection onModelChange={onModelChange} />,
  },
  {
    id: 'qianwen-token-plan',
    proxyLine: 'qianwen-token-plan',
    name: QIANWEN_TOKEN_PLAN_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(QIANWEN_TOKEN_PLAN_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <QianwenTokenPlanSection onModelChange={onModelChange} />,
  },
  {
    id: 'relayone',
    proxyLine: 'relayone',
    name: RELAYONE_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(RELAYONE_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <RelayOneSection onModelChange={onModelChange} />,
  },
  {
    id: 'aws-quick',
    proxyLine: null,
    name: 'AWS Quick',
    category: 'local',
    setEnabled: (enabled) => postLineSettings('/aws-quick/api', { enabled }),
    renderDetail: ({ onModelChange }) => <AwsQuickSection onModelChange={onModelChange} />,
  },
  {
    id: 'opencode-go',
    proxyLine: 'opencode-go',
    name: OPENCODE_GO_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(OPENCODE_GO_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <OpenCodeGoSection onModelChange={onModelChange} />,
  },
  {
    id: 'copilot',
    proxyLine: 'copilot',
    name: COPILOT_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(COPILOT_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <CopilotSection onModelChange={onModelChange} />,
  },
  {
    id: 'volcengine-ark',
    proxyLine: 'volcengine-ark',
    name: VOLCENGINE_ARK_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(VOLCENGINE_ARK_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <VolcengineArkSection onModelChange={onModelChange} />,
  },
  {
    id: 'qianfan-token-plan',
    proxyLine: 'qianfan-token-plan',
    name: QIANFAN_TOKEN_PLAN_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(QIANFAN_TOKEN_PLAN_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <QianfanTokenPlanSection onModelChange={onModelChange} />,
  },
  {
    id: 'longcat',
    proxyLine: 'longcat',
    name: LONGCAT_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(LONGCAT_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <LongcatSection onModelChange={onModelChange} />,
  },
  {
    id: 'xiaomi-mimo',
    proxyLine: 'xiaomi-mimo',
    name: XIAOMI_MIMO_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(XIAOMI_MIMO_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <XiaomiMimoTokenPlanSection onModelChange={onModelChange} />,
  },
  {
    id: 'tencent-tokenhub',
    proxyLine: 'tencent-tokenhub',
    name: TENCENT_TOKENHUB_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(TENCENT_TOKENHUB_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <TencentTokenHubSection onModelChange={onModelChange} />,
  },
  {
    id: 'alibaba-token-plan',
    proxyLine: 'alibaba-token-plan',
    name: ALIBABA_TOKEN_PLAN_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(ALIBABA_TOKEN_PLAN_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <AlibabaTokenPlanSection onModelChange={onModelChange} />,
  },
  {
    id: 'grok',
    proxyLine: 'grok',
    name: GROK_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(GROK_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <GrokSection onModelChange={onModelChange} />,
  },
  {
    id: 'opencode-zen',
    proxyLine: 'opencode-zen',
    name: OPENCODE_ZEN_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(OPENCODE_ZEN_ROUTE_PREFIX, { enabled }),
    renderDetail: () => <OpenCodeZenSection />,
  },
  {
    id: 'sub2api',
    proxyLine: 'sub2api',
    name: SUB2API_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(SUB2API_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <Sub2ApiSection onModelChange={onModelChange} />,
  },
  {
    id: 'chatgpt-api',
    proxyLine: 'chatgpt-api',
    name: CHATGPT_API_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(CHATGPT_API_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <ChatGptApiSection onModelChange={onModelChange} />,
  },
  {
    id: 'codearts',
    proxyLine: 'codearts',
    name: CODEARTS_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(CODEARTS_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <CodeartsSection onModelChange={onModelChange} />,
  },
  {
    id: 'vercel-token-pass',
    proxyLine: 'vercel-token-pass',
    name: VERCEL_TOKEN_PASS_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(VERCEL_TOKEN_PASS_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <VercelTokenPassSection onModelChange={onModelChange} />,
  },
  {
    id: 'composio',
    proxyLine: 'composio',
    name: COMPOSIO_PROVIDER_NAME,
    category: 'api-key',
    setEnabled: (enabled) => postLineSettings(COMPOSIO_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <ComposioSection onModelChange={onModelChange} />,
  },
  {
    id: 'doubao-work',
    proxyLine: 'doubao-work',
    name: DOUBAO_WORK_PROVIDER_NAME,
    category: 'subscription',
    setEnabled: (enabled) => postLineSettings(DOUBAO_WORK_ROUTE_PREFIX, { enabled }),
    renderDetail: ({ onModelChange }) => <DoubaoWorkSection onModelChange={onModelChange} />,
  },
]

export function hubProviderDescriptor(id: string): HubProviderDescriptor | undefined {
  return HUB_PROVIDERS.find((provider) => provider.id === id)
}
