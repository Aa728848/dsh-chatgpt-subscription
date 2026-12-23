import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { CODEX_IMAGE_TOOL_NAME } from '../compat.ts'
import { CodexComposerQuota } from './providers/codex-chatgpt/CodexComposerQuota.tsx'
import { CodexImageToolView, type ImageLoader } from './providers/codex-chatgpt/CodexImageToolView.tsx'
import { ProviderHubSection } from './hub/ProviderHubSection.tsx'
import { SubscriptionApi } from './providers/codex-chatgpt/api.ts'
import { dictionaries, NS, type LocaleKey } from './providers/codex-chatgpt/locales.ts'
import { installLineLocale } from './common/line-locale.ts'
import { installHostLocaleMirror } from './common/host-locale-mirror.ts'
import { installRussianLocale } from './locales-ru/index.ts'
import { installStyles } from './providers/codex-chatgpt/styles.ts'
import { installHubStyles } from './hub/hub-styles.ts'
import { installModelChecklistStyles } from './common/model-checklist-styles.ts'
import { installSwitchStyles } from './common/switch-styles.ts'
import { dictionaries as modelChecklistDicts, NS_MODEL_CHECKLIST, type ModelChecklistLocaleKey } from './common/model-checklist-labels.ts'
import { installPoolStyles } from './common/styles.ts'
import { ClaudeComposerQuota } from './providers/claude/ClaudeComposerQuota.tsx'
import { dictionaries as claudeDicts, NS_CLAUDE, type ClaudeLocaleKey } from './providers/claude/locales.ts'
import { installClaudeStyles } from './providers/claude/styles.ts'
import { CommandCodeComposerQuota } from './providers/command-code/CommandCodeComposerQuota.tsx'
import { dictionaries as commandCodeDicts, NS_COMMAND_CODE, type CommandCodeLocaleKey } from './providers/command-code/locales.ts'
import { KimiCodeComposerQuota } from './providers/kimi-code/KimiCodeComposerQuota.tsx'
import { dictionaries as kimiCodeDicts, NS_KIMI_CODE, type KimiCodeLocaleKey } from './providers/kimi-code/locales.ts'
import { installKimiCodeStyles } from './providers/kimi-code/styles.ts'
import { MinimaxCodeComposerQuota } from './providers/minimax-code/MinimaxCodeComposerQuota.tsx'
import { MinimaxVideoDocumentBody } from './providers/minimax-code/MinimaxVideoDocumentBody.tsx'
import { MinimaxVideoToolView } from './providers/minimax-code/MinimaxVideoToolView.tsx'
import { MINIMAX_VIDEO_PREVIEW_ID, minimaxVideoPreviewDefinition } from './providers/minimax-code/document-preview.ts'
import { dictionaries as minimaxCodeDicts, NS_MINIMAX_CODE, type MinimaxCodeLocaleKey } from './providers/minimax-code/locales.ts'
import { installMinimaxCodeStyles } from './providers/minimax-code/styles.ts'
import { MINIMAX_VIDEO_TOOL_NAME, type ReadVideoBytes, unwrapVideoBytes } from './providers/minimax-code/video-contract.ts'
import type { DocumentPreviewRegistryService, WorkspaceFilesRemote } from './providers/minimax-code/video-slots.ts'
import { GlmCodingPlanComposerQuota } from './providers/glm-coding-plan/GlmCodingPlanComposerQuota.tsx'
import { dictionaries as glmCodingPlanDicts, NS_GLM_CODING_PLAN, type GlmCodingPlanLocaleKey } from './providers/glm-coding-plan/locales.ts'
import { installGlmCodingPlanStyles } from './providers/glm-coding-plan/styles.ts'
import { dictionaries as ollamaDicts, NS_OLLAMA, type OllamaLocaleKey } from './providers/ollama/locales.ts'
import { AntigravityAcpComposerBadge } from './providers/antigravity-acp/AntigravityAcpComposerBadge.tsx'
import { dictionaries as antigravityAcpDicts, NS_ANTIGRAVITY_ACP, type AntigravityAcpLocaleKey } from './providers/antigravity-acp/locales.ts'
import { installAntigravityAcpStyles } from './providers/antigravity-acp/styles.ts'
import { StepCodeComposerQuota } from './providers/step-code/StepCodeComposerQuota.tsx'
import { dictionaries as stepCodeDicts, NS_STEP_CODE, type StepCodeLocaleKey } from './providers/step-code/locales.ts'
import { installStepCodeStyles } from './providers/step-code/styles.ts'
import { ClinePassComposerQuota } from './providers/cline-pass/ClinePassComposerQuota.tsx'
import { dictionaries as clinePassDicts, NS_CLINE_PASS, type ClinePassLocaleKey } from './providers/cline-pass/locales.ts'
import { installClinePassStyles } from './providers/cline-pass/styles.ts'
import { QoderComposerQuota } from './providers/qoder/QoderComposerQuota.tsx'
import { dictionaries as qoderDicts, NS_QODER, type QoderLocaleKey } from './providers/qoder/locales.ts'
import { installQoderStyles } from './providers/qoder/styles.ts'
import { OpenDesignComposerQuota } from './providers/opendesign/OpenDesignComposerQuota.tsx'
import { dictionaries as openDesignDicts, NS_OPENDESIGN, type OpenDesignLocaleKey } from './providers/opendesign/locales.ts'
import { installOpenDesignStyles } from './providers/opendesign/styles.ts'
import { setupMermaidObserver } from './features/mermaid/renderer.ts'
import { createVideoCommandHost, installVideoCommand } from './providers/minimax-code/video-command-host.tsx'
import { installProgressUpdatesClient } from './features/progress-updates/index.ts'
import { installProgressUpdatesStyles } from './features/progress-updates/styles.ts'
import { dictionaries as progressUpdatesDicts, NS_PROGRESS_UPDATES, type ProgressUpdatesLocaleKey } from './features/progress-updates/locales.ts'
import { WorkBuddyComposerQuota } from './providers/workbuddy/WorkBuddyComposerQuota.tsx'
import { dictionaries as workBuddyDicts, NS_WORKBUDDY, type WorkBuddyLocaleKey } from './providers/workbuddy/locales.ts'
import { installWorkBuddyStyles } from './providers/workbuddy/styles.ts'
import { QianwenComposerQuota } from './providers/qianwen-token-plan/QianwenComposerQuota.tsx'
import { dictionaries as qianwenDicts, NS_QIANWEN, type QianwenLocaleKey } from './providers/qianwen-token-plan/locales.ts'
import { installQianwenStyles } from './providers/qianwen-token-plan/styles.ts'
import { CopilotComposerQuota } from './providers/copilot/CopilotComposerQuota.tsx'
import { dictionaries as copilotDicts, NS_COPILOT, type CopilotLocaleKey } from './providers/copilot/locales.ts'
import { installCopilotStyles } from './providers/copilot/styles.ts'
import { ArkComposerQuota } from './providers/volcengine-ark/ArkComposerQuota.tsx'
import { dictionaries as arkDicts, NS_ARK, type ArkLocaleKey } from './providers/volcengine-ark/locales.ts'
import { installArkStyles } from './providers/volcengine-ark/styles.ts'
import { QianfanComposerQuota } from './providers/qianfan-token-plan/QianfanComposerQuota.tsx'
import { dictionaries as qianfanDicts, NS_QIANFAN, type QianfanLocaleKey } from './providers/qianfan-token-plan/locales.ts'
import { installQianfanStyles } from './providers/qianfan-token-plan/styles.ts'
import { LongcatComposerQuota } from './providers/longcat/LongcatComposerQuota.tsx'
import { dictionaries as longcatDicts, NS_LONGCAT, type LongcatLocaleKey } from './providers/longcat/locales.ts'
import { installLongcatStyles } from './providers/longcat/styles.ts'
import { GrokComposerQuota } from './providers/grok/GrokComposerQuota.tsx'
import { dictionaries as grokDicts, NS_GROK, type GrokLocaleKey } from './providers/grok/locales.ts'
import { installGrokStyles } from './providers/grok/styles.ts'
import { XiaomiMimoComposerQuota } from './providers/xiaomi-mimo/MimoComposerQuota.tsx'
import { dictionaries as xiaomiMimoDicts, NS_XIAOMI_MIMO, type XiaomiMimoLocaleKey } from './providers/xiaomi-mimo/locales.ts'
import { installXiaomiMimoStyles } from './providers/xiaomi-mimo/styles.ts'
import { TokenHubComposerQuota } from './providers/tencent-tokenhub/TokenHubComposerQuota.tsx'
import { dictionaries as tokenHubDicts, NS_TOKENHUB, type TokenHubLocaleKey } from './providers/tencent-tokenhub/locales.ts'
import { installTokenHubStyles } from './providers/tencent-tokenhub/styles.ts'
import { AtpComposerQuota } from './providers/alibaba-token-plan/AtpComposerQuota.tsx'
import { dictionaries as atpDicts, NS_ATP, type AtpLocaleKey } from './providers/alibaba-token-plan/locales.ts'
import { installAtpStyles } from './providers/alibaba-token-plan/styles.ts'
import { OpenCodeZenComposerQuota } from './providers/opencode-zen/OpenCodeZenComposerQuota.tsx'
import { dictionaries as zenDicts, NS_ZEN, type ZenLocaleKey } from './providers/opencode-zen/locales.ts'
import { installZenStyles } from './providers/opencode-zen/styles.ts'
import { RelayOneComposerQuota } from './providers/relayone/RelayOneComposerQuota.tsx'
import { dictionaries as relayOneDicts, NS_RELAYONE, type RelayOneLocaleKey } from './providers/relayone/locales.ts'
import { installRelayOneStyles } from './providers/relayone/styles.ts'
import { CompactAfterTurnToggle, type CompactAfterTurnToggleProps } from './features/compact-after-turn/CompactAfterTurnToggle.tsx'
import { dictionaries as compactAfterTurnDicts, NS_COMPACT_AFTER_TURN, type CompactAfterTurnLocaleKey } from './features/compact-after-turn/locales.ts'
import { installCompactAfterTurnStyles } from './features/compact-after-turn/styles.ts'
import { ADVISOR_MENU_PANE_KEY, AdvisorEffortTrigger, AdvisorModelMenuEntry, AdvisorModelMenuPane, AdvisorModelTrigger, type AdvisorInjected } from './features/advisor/AdvisorModelOption.tsx'
import { dictionaries as advisorDicts, NS_ADVISOR, type AdvisorLocaleKey } from './features/advisor/locales.ts'
import { installAdvisorStyles } from './features/advisor/styles.ts'
import { dictionaries as claudeApiDicts, NS_CLAUDE_API, type ClaudeApiLocaleKey } from './providers/claude-api/locales.ts'
import { installClaudeApiStyles } from './providers/claude-api/styles.ts'
import { dictionaries as chatgptApiDicts, NS_CHATGPT_API, type ChatGptApiLocaleKey } from './providers/chatgpt-api/locales.ts'
import { installChatGptApiStyles } from './providers/chatgpt-api/styles.ts'
import { dictionaries as awsQuickDicts, NS_AWS_QUICK, type AwsQuickLocaleKey } from './providers/aws-quick/locales.ts'
import { installAwsQuickStyles } from './providers/aws-quick/styles.ts'
import { OpenCodeGoComposerQuota } from './providers/opencode-go/OpenCodeGoComposerQuota.tsx'
import { dictionaries as openCodeGoDicts, NS_OPENCODE_GO, type OpenCodeGoLocaleKey } from './providers/opencode-go/locales.ts'
import { installOpenCodeGoStyles } from './providers/opencode-go/styles.ts'
import { dictionaries as sub2ApiDicts, NS_SUB2API, type Sub2ApiLocaleKey } from './providers/sub2api/locales.ts'
import { installSub2ApiStyles } from './providers/sub2api/styles.ts'
import { CodeartsComposerQuota } from './providers/codearts/CodeartsComposerQuota.tsx'
import { dictionaries as codeartsDicts, NS_CODEARTS, type CodeartsLocaleKey } from './providers/codearts/locales.ts'
import { installCodeartsStyles } from './providers/codearts/styles.ts'
import { installSubagentSettingsCard } from './features/subagent/index.ts'
import { SubagentModelsToolView } from './features/subagent/SubagentModelsToolView.tsx'
import { installSubagentModelsStyles } from './features/subagent/subagent-models-styles.ts'
import { installSubagentStyles } from './features/subagent/styles.ts'
import { dictionaries as subagentDicts, NS_SUBAGENT, type SubagentLocaleKey } from './features/subagent/locales.ts'
import { MandateToolView } from './features/dispatch-ledger/MandateToolView.tsx'
import { installDispatchLedgerStyles } from './features/dispatch-ledger/styles.ts'
import { dictionaries as dispatchLedgerDicts, NS_DISPATCH_LEDGER, type DispatchLedgerLocaleKey } from './features/dispatch-ledger/locales.ts'
import { installSwarmStyles } from './features/swarm/styles.ts'
import { installSwarmChatCard, installSwarmSessionPanel } from './features/swarm/index.ts'
import { dictionaries as swarmDicts, NS_SWARM, type SwarmLocaleKey } from './features/swarm/locales.ts'
import { CodeRunToolView } from './features/codemode/CodeRunToolView.tsx'
import { createUseCodeRunSubCalls, createUseProgramCallsOpen, type SessionsServiceLike } from './features/codemode/sub-call-activity.ts'
import { installSessionIslandActivities } from './features/session-island/index.tsx'
import { installCodemodeStyles } from './features/codemode/styles.ts'
import { CODE_RUN_TOOL_NAME } from './features/codemode/tool-name.ts'
import { installSessionQuotaPanel } from './features/session-quota/index.ts'
import { dictionaries as sessionQuotaDicts, NS_SESSION_QUOTA, type SessionQuotaLocaleKey } from './features/session-quota/locales.ts'
import { installSessionQuotaStyles } from './features/session-quota/styles.ts'
import { RELAYONE_IMAGE_TOOL_NAME, RELAYONE_VIDEO_TOOL_NAME } from '../shared/relayone-contracts.ts'
import { SUB2API_IMAGE_TOOL_NAME } from '../shared/sub2api-contracts.ts'
import { VercelTokenPassComposerQuota } from './providers/vercel-token-pass/VercelTokenPassComposerQuota.tsx'
import { dictionaries as vercelTokenPassDicts, NS_VERCEL_TOKEN_PASS, type VercelTokenPassLocaleKey } from './providers/vercel-token-pass/locales.ts'
import { installVercelTokenPassStyles } from './providers/vercel-token-pass/styles.ts'
import { ComposioSection } from './providers/composio/ComposioSection.tsx'
import { dictionaries as composioDicts, NS_COMPOSIO, type ComposioLocaleKey } from './providers/composio/locales.ts'
import { installComposioStyles } from './providers/composio/styles.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  /** Every registered namespace, typed by its own dictionary, so a renamed key is a compile error instead of rendering the key name. */
  interface LocaleNamespaceMap {
    'dsh-chatgpt-subscription': LocaleKey
    'dsh-claude': ClaudeLocaleKey
    'dsh-command-code': CommandCodeLocaleKey
    'dsh-kimi-code': KimiCodeLocaleKey
    'dsh-minimax-code': MinimaxCodeLocaleKey
    'dsh-glm-coding-plan': GlmCodingPlanLocaleKey
    'dsh-ollama': OllamaLocaleKey
    'dsh-antigravity-acp': AntigravityAcpLocaleKey
    'dsh-step-code': StepCodeLocaleKey
    'dsh-cline-pass': ClinePassLocaleKey
    'dsh-qoder': QoderLocaleKey
    'dsh-opendesign': OpenDesignLocaleKey
    'dsh-progress-updates': ProgressUpdatesLocaleKey
    'dsh-workbuddy': WorkBuddyLocaleKey
    'dsh-subagent-settings': SubagentLocaleKey
    'dsh-dispatch-ledger': DispatchLedgerLocaleKey
    'dsh-swarm': SwarmLocaleKey
    'dsh-qianwen-token-plan': QianwenLocaleKey
    'dsh-relayone': RelayOneLocaleKey
    'dsh-claude-api': ClaudeApiLocaleKey
    'dsh-chatgpt-api': ChatGptApiLocaleKey
    'dsh-aws-quick': AwsQuickLocaleKey
    'dsh-advisor': AdvisorLocaleKey
    'dsh-opencode-go': OpenCodeGoLocaleKey
    'dsh-sub2api': Sub2ApiLocaleKey
    'dsh-codearts': CodeartsLocaleKey
    'dsh-copilot': CopilotLocaleKey
    'dsh-volcengine-ark': ArkLocaleKey
    'dsh-qianfan-token-plan': QianfanLocaleKey
    'dsh-longcat': LongcatLocaleKey
    'dsh-grok': GrokLocaleKey
    'dsh-xiaomi-mimo': XiaomiMimoLocaleKey
    'dsh-tencent-tokenhub': TokenHubLocaleKey
    'dsh-alibaba-token-plan': AtpLocaleKey
    'dsh-opencode-zen': ZenLocaleKey
    'dsh-compact-after-turn': CompactAfterTurnLocaleKey
    'dsh-session-quota': SessionQuotaLocaleKey
    'dsh-model-checklist': ModelChecklistLocaleKey
  'dsh-vercel-token-pass': VercelTokenPassLocaleKey
  'dsh-composio': ComposioLocaleKey
  }
}

export const inject = [
  'slots',
  'locale',
  'modelDirectories',
  'conversation',
  'sessions',
  'remote',
  'remote.session',
]

export function apply(ctx: ClientContext): void {
  // Provider cards resolve copy through this runtime so text follows the active locale.
  installLineLocale(ctx.locale)
// The Host composes provider names and errors without a locale; this tells it which language the page is in.
ctx.effect(() => installHostLocaleMirror(ctx.locale), 'dsh-chatgpt-subscription: host locale mirror')
  // Russian is a language pack: it registers as a selectable language and one dictionary per namespace.
  installRussianLocale(ctx)
  ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-chatgpt-subscription: dictionaries')
  ctx.effect(() => installStyles(), 'dsh-chatgpt-subscription: styles')
  ctx.effect(() => {
    installHubStyles()
    installModelChecklistStyles()
    installSwitchStyles()
    return () => {}
  }, 'dsh-chatgpt-subscription: hub styles')
  ctx.effect(() => ctx.locale.register(NS_MODEL_CHECKLIST, modelChecklistDicts), 'dsh-model-checklist: dictionaries')
  ctx.effect(() => ctx.locale.register(NS_CLAUDE, claudeDicts), 'dsh-claude: dictionaries')
  ctx.effect(() => {
    installClaudeStyles()
    return () => {}
  }, 'dsh-claude: styles')
  ctx.effect(() => ctx.locale.register(NS_COMMAND_CODE, commandCodeDicts), 'dsh-command-code: dictionaries')
  ctx.effect(() => ctx.locale.register(NS_KIMI_CODE, kimiCodeDicts), 'dsh-kimi-code: dictionaries')
  ctx.effect(() => {
    installKimiCodeStyles()
    return () => {}
  }, 'dsh-kimi-code: styles')
  ctx.effect(() => ctx.locale.register(NS_MINIMAX_CODE, minimaxCodeDicts), 'dsh-minimax-code: dictionaries')
  ctx.effect(() => {
    installMinimaxCodeStyles()
    return () => {}
  }, 'dsh-minimax-code: styles')
  ctx.effect(() => ctx.locale.register(NS_GLM_CODING_PLAN, glmCodingPlanDicts), 'dsh-glm-coding-plan: dictionaries')
  ctx.effect(() => {
    installGlmCodingPlanStyles()
    return () => {}
  }, 'dsh-glm-coding-plan: styles')
  ctx.effect(() => ctx.locale.register(NS_OLLAMA, ollamaDicts), 'dsh-ollama: dictionaries')
  // Antigravity (ACP): styles install unconditionally; the host decides whether data appears.
  ctx.effect(() => ctx.locale.register(NS_ANTIGRAVITY_ACP, antigravityAcpDicts), 'dsh-antigravity-acp: dictionaries')
  ctx.effect(() => {
    installAntigravityAcpStyles()
    return () => {}
  }, 'dsh-antigravity-acp: styles')
  ctx.effect(() => ctx.locale.register(NS_PROGRESS_UPDATES, progressUpdatesDicts), 'dsh-progress-updates: dictionaries')
  ctx.effect(() => {
    installProgressUpdatesStyles()
    return () => {}
  }, 'dsh-progress-updates: styles')
  ctx.effect(() => ctx.locale.register(NS_STEP_CODE, stepCodeDicts), 'dsh-step-code: dictionaries')
  ctx.effect(() => {
    installStepCodeStyles()
    return () => {}
  }, 'dsh-step-code: styles')
  ctx.effect(() => ctx.locale.register(NS_CLINE_PASS, clinePassDicts), 'dsh-cline-pass: dictionaries')
  ctx.effect(() => {
    installClinePassStyles()
    return () => {}
  }, 'dsh-cline-pass: styles')
  ctx.effect(() => ctx.locale.register(NS_QODER, qoderDicts), 'dsh-qoder: dictionaries')
  ctx.effect(() => {
    installQoderStyles()
    return () => {}
  }, 'dsh-qoder: styles')
  ctx.effect(() => ctx.locale.register(NS_OPENDESIGN, openDesignDicts), 'dsh-opendesign: dictionaries')
  ctx.effect(() => {
    installOpenDesignStyles()
    return () => {}
  }, 'dsh-opendesign: styles')
  ctx.effect(() => ctx.locale.register(NS_WORKBUDDY, workBuddyDicts), 'dsh-workbuddy: dictionaries')
  ctx.effect(() => {
    installWorkBuddyStyles()
    return () => {}
  }, 'dsh-workbuddy: styles')
  ctx.effect(() => ctx.locale.register(NS_QIANWEN, qianwenDicts), 'dsh-qianwen-token-plan: dictionaries')
  ctx.effect(() => {
    installQianwenStyles()
    return () => {}
  }, 'dsh-qianwen-token-plan: styles')
  ctx.effect(() => ctx.locale.register(NS_RELAYONE, relayOneDicts), 'dsh-relayone: dictionaries')
  ctx.effect(() => {
    installRelayOneStyles()
    return () => {}
  }, 'dsh-relayone: styles')
  ctx.effect(() => ctx.locale.register(NS_COMPACT_AFTER_TURN, compactAfterTurnDicts), 'dsh-compact-after-turn: dictionaries')
  ctx.effect(() => { installCompactAfterTurnStyles(); return () => undefined }, 'dsh-compact-after-turn: styles')
  ctx.effect(() => ctx.locale.register(NS_ADVISOR, advisorDicts), 'dsh-advisor: dictionaries')
  ctx.effect(() => installAdvisorStyles(), 'dsh-advisor: styles')
  ctx.effect(() => ctx.locale.register(NS_SESSION_QUOTA, sessionQuotaDicts), 'dsh-session-quota: dictionaries')
  ctx.effect(() => installSessionQuotaStyles(), 'dsh-session-quota: styles')
  // Claude API: dictionaries and styles only; no quota badge slot.
  ctx.effect(() => ctx.locale.register(NS_CLAUDE_API, claudeApiDicts), 'dsh-claude-api: dictionaries')
  ctx.effect(() => {
    installClaudeApiStyles()
    return () => {}
  }, 'dsh-claude-api: styles')
  // ChatGPT API: dictionaries and styles only; no quota badge slot.
  ctx.effect(() => ctx.locale.register(NS_CHATGPT_API, chatgptApiDicts), 'dsh-chatgpt-api: dictionaries')
  ctx.effect(() => { installChatGptApiStyles(); return () => {} }, 'dsh-chatgpt-api: styles')
  // AWS Quick: settings dictionary and styles only; no account-pool or quota slot.
  ctx.effect(() => ctx.locale.register(NS_AWS_QUICK, awsQuickDicts), 'dsh-aws-quick: dictionaries')
  ctx.effect(() => { installAwsQuickStyles(); return () => {} }, 'dsh-aws-quick: styles')
  ctx.effect(() => ctx.locale.register(NS_OPENCODE_GO, openCodeGoDicts), 'dsh-opencode-go: dictionaries')
  ctx.effect(() => { installOpenCodeGoStyles(); return () => {} }, 'dsh-opencode-go: styles')
  ctx.effect(() => ctx.locale.register(NS_SUB2API, sub2ApiDicts), 'dsh-sub2api: dictionaries')
  ctx.effect(() => { installSub2ApiStyles(); return () => {} }, 'dsh-sub2api: styles')
  ctx.effect(() => ctx.locale.register(NS_CODEARTS, codeartsDicts), 'dsh-codearts: dictionaries')
  ctx.effect(() => { installCodeartsStyles(); return () => {} }, 'dsh-codearts: styles')
  ctx.effect(() => ctx.locale.register(NS_COPILOT, copilotDicts), 'dsh-copilot: dictionaries')
  ctx.effect(() => { installCopilotStyles(); return () => {} }, 'dsh-copilot: styles')
  ctx.effect(() => ctx.locale.register(NS_ARK, arkDicts), 'dsh-volcengine-ark: dictionaries')
  ctx.effect(() => { installArkStyles(); return () => {} }, 'dsh-volcengine-ark: styles')
  ctx.effect(() => ctx.locale.register(NS_QIANFAN, qianfanDicts), 'dsh-qianfan-token-plan: dictionaries')
  ctx.effect(() => { installQianfanStyles(); return () => {} }, 'dsh-qianfan-token-plan: styles')
  ctx.effect(() => ctx.locale.register(NS_LONGCAT, longcatDicts), 'dsh-longcat: dictionaries')
  ctx.effect(() => { installLongcatStyles(); return () => {} }, 'dsh-longcat: styles')
  ctx.effect(() => ctx.locale.register(NS_GROK, grokDicts), 'dsh-grok: dictionaries')
  ctx.effect(() => { installGrokStyles(); return () => {} }, 'dsh-grok: styles')
  ctx.effect(() => ctx.locale.register(NS_XIAOMI_MIMO, xiaomiMimoDicts), 'dsh-xiaomi-mimo: dictionaries')
  ctx.effect(() => { installXiaomiMimoStyles(); return () => {} }, 'dsh-xiaomi-mimo: styles')
  ctx.effect(() => ctx.locale.register(NS_TOKENHUB, tokenHubDicts), 'dsh-tencent-tokenhub: dictionaries')
  ctx.effect(() => { installTokenHubStyles(); return () => {} }, 'dsh-tencent-tokenhub: styles')
  ctx.effect(() => ctx.locale.register(NS_ATP, atpDicts), 'dsh-alibaba-token-plan: dictionaries')
  ctx.effect(() => { installAtpStyles(); return () => {} }, 'dsh-alibaba-token-plan: styles')
  ctx.effect(() => ctx.locale.register(NS_ZEN, zenDicts), 'dsh-opencode-zen: dictionaries')
  ctx.effect(() => { installZenStyles(); return () => {} }, 'dsh-opencode-zen: styles')
  ctx.effect(() => ctx.locale.register(NS_VERCEL_TOKEN_PASS, vercelTokenPassDicts), 'dsh-vercel-token-pass: dictionaries')
  ctx.effect(() => { installVercelTokenPassStyles(); return () => {} }, 'dsh-vercel-token-pass: styles')
  ctx.effect(() => ctx.locale.register(NS_COMPOSIO, composioDicts), 'dsh-composio: dictionaries')
  ctx.effect(() => { installComposioStyles(); return () => {} }, 'dsh-composio: styles')
  // Subagent card: same id and lower priority shadow the host card; the plugin keeps its own global-plus-per-primary-model lists.
  ctx.effect(() => ctx.locale.register(NS_SUBAGENT, subagentDicts), 'dsh-subagent-settings: dictionaries')
  ctx.effect(() => ctx.locale.register(NS_DISPATCH_LEDGER, dispatchLedgerDicts), 'dsh-dispatch-ledger: dictionaries')
  ctx.effect(() => ctx.locale.register(NS_SWARM, swarmDicts), 'dsh-swarm: dictionaries')
  ctx.effect(() => {
    installSubagentStyles()
    installSubagentModelsStyles()
    return () => {}
  }, 'dsh-subagent-settings: styles')
  // Additive badge variants for the shared account-pool card; no existing tab is restyled.
  ctx.effect(() => {
    installPoolStyles()
    installCodemodeStyles()
  installDispatchLedgerStyles()
    installSwarmStyles()
    return () => {}
  }, 'dsh-chatgpt-subscription: pool styles')
  ctx.effect(() => setupMermaidObserver(), 'dsh-mermaid: observer')

  const t = ctx.locale.bind(NS)

  const handleModelDirectoryReload = () => {
    try {
      const conv = ctx.conversation as unknown as { activeSessionId?: string; currentSessionId?: string; activeId?: string }
      const activeSessionId = conv?.activeSessionId || conv?.currentSessionId || conv?.activeId
      if (activeSessionId && ctx.modelDirectories) {
        const dir = ctx.modelDirectories.directoryFor(activeSessionId as any)
        void dir?.load?.().catch?.(() => undefined)
      }
    } catch {
      // best-effort
    }
  }

  // One sidebar entry hosts every provider behind tabs instead of a separate settings page per line.
  const ProviderHubSectionWrapper: React.FC<React.ComponentProps<typeof ProviderHubSection>> = (props) => {
    // The hub reuses the refresh callback contract so a model toggle repaints the conversation picker.
    return <ProviderHubSection {...props} onModelChange={handleModelDirectoryReload} />
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'subscription-hub',
    order: 45,
    label: () => t('hubTitle'),
    locale: NS,
  }, ProviderHubSectionWrapper))

  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'codex-subscription-quota', order: 35, locale: NS,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId, { withApi: true }),
  }, CodexComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'command-code-quota', order: 37, locale: NS_COMMAND_CODE,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, CommandCodeComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'kimi-code-quota', order: 38, locale: NS_KIMI_CODE,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, KimiCodeComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'minimax-code-quota', order: 40, locale: NS_MINIMAX_CODE,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, MinimaxCodeComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'claude-quota', order: 41, locale: NS_CLAUDE,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, ClaudeComposerQuota))
  // Slot orders are append-only: a new line takes the next number, leaving every existing position unchanged.
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'glm-coding-plan-quota', order: 42, locale: NS_GLM_CODING_PLAN,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, GlmCodingPlanComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'step-code-quota', order: 43, locale: NS_STEP_CODE,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, StepCodeComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'cline-pass-quota', order: 44, locale: NS_CLINE_PASS,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, ClinePassComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'qoder-quota', order: 45, locale: NS_QODER,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, QoderComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'opendesign-quota', order: 46, locale: NS_OPENDESIGN,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, OpenDesignComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'workbuddy-quota', order: 47, locale: NS_WORKBUDDY,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, WorkBuddyComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'antigravity-acp-quota', order: 48, locale: NS_ANTIGRAVITY_ACP,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, AntigravityAcpComposerBadge))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'qianwen-token-plan-quota', order: 49, locale: NS_QIANWEN,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, QianwenComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'relayone-quota', order: 50, locale: NS_RELAYONE,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, RelayOneComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'opencode-go-quota', order: 51, locale: NS_OPENCODE_GO,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, OpenCodeGoComposerQuota))
  // One-shot "compact after this turn" row; older harnesses never provide the slot, so this registration simply does not run.
  ctx.slots.inject('conversation.input.model.options', () => {
    try {
      return ctx.slots.register({
        name: 'conversation.input.model.options',
        id: 'compact-after-turn',
        locale: NS_COMPACT_AFTER_TURN,
        inject: (sessionId): Pick<CompactAfterTurnToggleProps, 'sessionId'> => ({ sessionId: String(sessionId) }),
      }, CompactAfterTurnToggle)
    } catch {
      return () => {}
    }
  })
  // Composer seats appear only while Advisor is active; the model menu owns its switch and catalog.
  ctx.slots.inject('conversation.input.right', () => {
    try {
      const inject = (sessionId: string): AdvisorInjected => {
        const directory = ctx.modelDirectories.directoryFor(sessionId as SessionId)
        return { sessionId: String(sessionId), directory: directory.store, load: () => { void directory.load().catch(() => undefined) } }
      }
      const modelRow = ctx.slots.register({
        name: 'conversation.input.right', id: 'advisor-model', order: 52, locale: NS_ADVISOR, inject,
      }, AdvisorModelTrigger)
      const effortRow = ctx.slots.register({
        name: 'conversation.input.right', id: 'advisor-effort', order: 53, locale: NS_ADVISOR, inject,
      }, AdvisorEffortTrigger)
      return () => { effortRow(); modelRow() }
    } catch { return () => {} }
  })
  // Older harnesses without model-menu extension slots simply omit the menu row and keep settings-page defaults.
  try {
    ctx.slots.inject('conversation.input.model.options', () => {
      try {
        return ctx.slots.register({
          name: 'conversation.input.model.options',
          id: ADVISOR_MENU_PANE_KEY,
          locale: NS_ADVISOR,
          inject: (sessionId): AdvisorInjected => {
            const directory = ctx.modelDirectories.directoryFor(sessionId as SessionId)
            return { sessionId: String(sessionId), directory: directory.store, load: () => { void directory.load().catch(() => undefined) } }
          },
        }, AdvisorModelMenuEntry)
      } catch { return () => {} }
    })
  } catch { /* model-menu options slot not provided */ }
  try {
    ctx.slots.inject('conversation.input.model.pane', () => {
      try {
        return ctx.slots.register({
          name: 'conversation.input.model.pane',
          key: ADVISOR_MENU_PANE_KEY,
          locale: NS_ADVISOR,
          inject: (sessionId): AdvisorInjected => {
            const directory = ctx.modelDirectories.directoryFor(sessionId as SessionId)
            return { sessionId: String(sessionId), directory: directory.store, load: () => { void directory.load().catch(() => undefined) } }
          },
        }, AdvisorModelMenuPane)
      } catch { return () => {} }
    })
  } catch { /* model-menu pane slot not provided */ }
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'copilot-quota', order: 54, locale: NS_COPILOT,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, CopilotComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'volcengine-ark-quota', order: 55, locale: NS_ARK,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, ArkComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'qianfan-token-plan-quota', order: 56, locale: NS_QIANFAN,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, QianfanComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'longcat-quota', order: 57, locale: NS_LONGCAT,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, LongcatComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'xiaomi-mimo-quota', order: 58, locale: NS_XIAOMI_MIMO,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, XiaomiMimoComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'tencent-tokenhub-quota', order: 59, locale: NS_TOKENHUB,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, TokenHubComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'alibaba-token-plan-quota', order: 60, locale: NS_ATP,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, AtpComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'opencode-zen-quota', order: 61, locale: NS_ZEN,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, OpenCodeZenComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'grok-quota', order: 62, locale: NS_GROK,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, GrokComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'codearts-quota', order: 63, locale: NS_CODEARTS,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, CodeartsComposerQuota))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'vercel-token-pass-quota', order: 64, locale: NS_VERCEL_TOKEN_PASS,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, VercelTokenPassComposerQuota))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: CODEX_IMAGE_TOOL_NAME,
    locale: NS,
    inject: (sessionId) => ({
      loadImage: imageLoader(ctx, sessionId),
    }),
  }, CodexImageToolView))
  // MiniMax video uses the same anatomy as the image card, with a 16:9 stage; unreadable video falls back to a placeholder.
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: MINIMAX_VIDEO_TOOL_NAME,
    locale: NS_MINIMAX_CODE,
    inject: (sessionId) => ({
      sessionId,
      readVideo: videoBytesLoader(ctx),
    }),
  }, MinimaxVideoToolView))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: RELAYONE_IMAGE_TOOL_NAME, locale: NS,
    inject: (sessionId) => ({ loadImage: imageLoader(ctx, sessionId) }),
  }, CodexImageToolView))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: RELAYONE_VIDEO_TOOL_NAME, locale: NS_MINIMAX_CODE,
    inject: (sessionId) => ({ sessionId, readVideo: videoBytesLoader(ctx) }),
  }, MinimaxVideoToolView))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: SUB2API_IMAGE_TOOL_NAME, locale: NS,
    inject: (sessionId) => ({ loadImage: imageLoader(ctx, sessionId) }),
  }, CodexImageToolView))
  // Code Mode `code_run`: collapsible row aligned with the host's `run_code`, syntax-highlighted source and separate output.
  const useProgramCallsOpen = createUseProgramCallsOpen(ctx as unknown as { get?(name: string): unknown })
  const sessionsService = (ctx as unknown as { sessions?: SessionsServiceLike }).sessions
    ?? (typeof (ctx as { get?: unknown }).get === 'function'
      ? (ctx.get('sessions' as never) as SessionsServiceLike | undefined)
      : undefined)
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: CODE_RUN_TOOL_NAME,
    locale: NS,
    inject: (sessionId) => ({
      useSubCalls: createUseCodeRunSubCalls(sessionsService, sessionId),
      useProgramCallsOpen,
    }),
  }, CodeRunToolView))
  // DSH 0.2.3-alpha.4+ session island: running advisor reviews and long media tasks on the collapsed capsule.
  installSessionIslandActivities(ctx as never)
  // Mandate card occupies `tool.call.toolview` for subagent tools. `priority: -10` is required: the host already registered these keys at priority 0, and a duplicate at the same priority throws inside apply, rolling back every client registration. Lowest priority renders.
  for (const key of ['subagent', 'subagent_fork'] as const) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key,
      priority: -10,
      locale: NS_DISPATCH_LEDGER,
    }, MandateToolView))
  }
  // Route discovery has its own grouped card; a lower priority shadows the host's flat text detail row.
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'list_subagent_models',
    priority: -10,
    locale: NS_SUBAGENT,
  }, SubagentModelsToolView))
  installVideoDocumentPreview(ctx)

  // Subagent settings card in `plugins.item`, only when the host serves both namespaces; absence is a no-op.
  installSubagentSettingsCard(ctx)
  // Swarm publishes a real chat artifact outside process folding, plus a native session-details panel.
  installSwarmChatCard(ctx)
  installSwarmSessionPanel(ctx)

  // Progress Updates client half: transcript rows, sidebar panel and its own settings section.
  installProgressUpdatesClient(ctx)

  // Session-details quota card; when its slot is active the bottom composer capsules hide, otherwise they remain.
  installSessionQuotaPanel(ctx)

  // MiniMax video command: `/video` plus a parameter dialog. Submitting only fills the composer so the user reviews before sending. The command and overlay register separately, so either can be absent without failing apply.
  ctx.effect(() => installVideoCommand(ctx), 'dsh-minimax-code: /video command')
  const VideoCommandHost = createVideoCommandHost(ctx)
  ctx.slots.inject('conversation.input.overlay', () => {
    try {
      return ctx.slots.register({
        name: 'conversation.input.overlay',
        id: 'minimax-video-form',
        order: 3,
        locale: NS_MINIMAX_CODE,
      }, VideoCommandHost)
    } catch {
      return () => {}
    }
  })
}

type ImageUrlResolver = (sessionId: string, attachment: ImageAttachmentRef) => Promise<string>

/** Composer-badge seats built once so a later badge cannot forget the model-directory seat or its reload callback; the branded session-id cast lives here rather than at seven call sites. */
function composerBadgeInject(ctx: ClientContext, sessionId: string, options: { withApi?: boolean } = {}) {
  const directory = ctx.modelDirectories.directoryFor(sessionId as SessionId)
  return {
    ...(options.withApi === true ? { api: new SubscriptionApi() } : {}),
    directory: directory.store,
    loadModelDirectory: () => {
      void directory.load().catch(() => undefined)
    },
  }
}

/** Registrations stay spelled out because `ctx.slots.register` is generic over both slot key and namespace; a table would erase that correlation and end in a cast against harness internals. */

/** Harness 0.1.2 moved image resolution from `conversation.resolveImage` to `uiConversation.imageUrl`; support both shapes. */
function imageLoader(ctx: ClientContext, sessionId: string): ImageLoader {
  const current = ctx.get('uiConversation') as unknown as { imageUrl?: ImageUrlResolver } | undefined
  const currentResolve = current?.imageUrl?.bind(current)
  if (currentResolve !== undefined) return (attachment) => currentResolve(sessionId, attachment)
  const legacy = ctx.get('conversation') as unknown as { resolveImage?: ImageUrlResolver } | undefined
  const legacyResolve = legacy?.resolveImage?.bind(legacy)
  if (legacyResolve !== undefined) return (attachment) => legacyResolve(sessionId, attachment)
  return () => Promise.reject(new Error('no client service resolves an image URL'))
}

/** Read an optional service through `ctx.get`; names outside the static inject list throw on property access, and a test double may not even expose `get`. */
function optionalService(ctx: ClientContext, name: string): unknown {
  try {
    return (ctx as unknown as { get?: (service: string) => unknown }).get?.(name)
  } catch {
    // The context refused the lookup (service absent or unloaded): treat it as missing.
    return undefined
  }
}

/** `remote.workspaceFiles` is a separate Cordis service outside the static inject list; read it through `optionalService`, with a guarded property fallback for test doubles. */
function resolveWorkspaceFiles(ctx: ClientContext): WorkspaceFilesRemote['workspaceFiles'] | undefined {
  const direct = optionalService(ctx, 'remote.workspaceFiles') as WorkspaceFilesRemote['workspaceFiles'] | undefined
  if (typeof direct?.readBytes === 'function') return direct
  try {
    const remote = optionalService(ctx, 'remote') as WorkspaceFilesRemote | undefined
    const nested = remote?.workspaceFiles
    if (typeof nested?.readBytes === 'function') return nested
  } catch {
    // Cordis refused the undeclared `remote.workspaceFiles` property read: treat it as missing.
  }
  return undefined
}

function videoBytesLoader(ctx: ClientContext): ReadVideoBytes {
  return async (sessionId, path, signal) => {
    const workspaceFiles = resolveWorkspaceFiles(ctx)
    if (workspaceFiles === undefined) {
      throw new Error('no remote workspaceFiles reader is mounted')
    }
    // Harness ≤0.1.6 exposes whole-file reads as `readAll`; ≥0.1.7 folds them into `readBytes` options. The older `readBytes` takes a byte window and would truncate.
    if (typeof workspaceFiles.readAll === 'function') {
      const readAll = workspaceFiles.readAll.bind(workspaceFiles)
      return unwrapVideoBytes(await readAll(sessionId, path, signal))
    }
    if (typeof workspaceFiles.readBytes !== 'function') {
      throw new Error('no remote workspaceFiles reader is mounted')
    }
    const readBytes = workspaceFiles.readBytes.bind(workspaceFiles)
    return unwrapVideoBytes(await readBytes(sessionId, path, {}, signal))
  }
}

/** Try property access for injected child scopes and test doubles, then fall back to `optionalService`. */
function documentPreviewsOf(scope: ClientContext): DocumentPreviewRegistryService | undefined {
  try {
    const direct = (scope as unknown as { documentPreviews?: DocumentPreviewRegistryService }).documentPreviews
    if (direct !== undefined) return direct
  } catch {
    // Cordis refused the undeclared property read: fall back to optionalService.
  }
  return optionalService(scope, 'documentPreviews') as DocumentPreviewRegistryService | undefined
}

/** Mount the MiniMax video sidebar renderer in two registrations sharing one id: declare mp4/webm/mov/m4v at extension priority, then render the keyed tab body. Both register under `ctx.effect`, and a late `documentPreviews` service is picked up through `ctx.inject`. */
function installVideoDocumentPreview(ctx: ClientContext): void {
  const registerPreview = (scope: ClientContext): (() => void) => {
    const registry = documentPreviewsOf(scope)
    if (typeof registry?.register !== 'function') return () => {}
    try {
      const t = ctx.locale.bind(NS_MINIMAX_CODE)
      return registry.register(minimaxVideoPreviewDefinition(() => t('videoTitle')))
    } catch {
      return () => {}
    }
  }
  const immediate = documentPreviewsOf(ctx)
  const injectService = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (scope: ClientContext) => void) => void
  }).inject
  if (typeof immediate?.register === 'function' || typeof injectService !== 'function') {
    if (typeof immediate?.register === 'function') {
      ctx.effect(() => registerPreview(ctx), 'dsh-minimax-code: video preview definition')
    }
  } else {
    injectService.call(ctx, ['documentPreviews'], (scope) => {
      scope.effect(() => registerPreview(scope), 'dsh-minimax-code: video preview definition')
    })
  }
  // Do not inject a byte channel: `loading: 'bytes-complete'` already hands the full file through the slot's `content`, and reading again would send it twice.
  ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register({
    name: 'sidebar.right.tab.document',
    key: MINIMAX_VIDEO_PREVIEW_ID,
    locale: NS_MINIMAX_CODE,
  }, MinimaxVideoDocumentBody))
}
