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
import { AdvisorEffortTrigger, AdvisorModelTrigger, type AdvisorInjected } from './features/advisor/AdvisorModelOption.tsx'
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
import { installSubagentStyles } from './features/subagent/styles.ts'
import { dictionaries as subagentDicts, NS_SUBAGENT, type SubagentLocaleKey } from './features/subagent/locales.ts'
import { MandateToolView } from './features/dispatch-ledger/MandateToolView.tsx'
import { installDispatchLedgerStyles } from './features/dispatch-ledger/styles.ts'
import { dictionaries as dispatchLedgerDicts, NS_DISPATCH_LEDGER, type DispatchLedgerLocaleKey } from './features/dispatch-ledger/locales.ts'
import { CodeRunToolView } from './features/codemode/CodeRunToolView.tsx'
import { createUseCodeRunSubCalls, createUseProgramCallsOpen, type SessionsServiceLike } from './features/codemode/sub-call-activity.ts'
import { installSessionIslandActivities } from './features/session-island/index.tsx'
import { installCodemodeStyles } from './features/codemode/styles.ts'
import { CODE_RUN_TOOL_NAME } from './features/codemode/tool-name.ts'
import { installSessionQuotaPanel } from './features/session-quota/index.ts'
import { dictionaries as sessionQuotaDicts, NS_SESSION_QUOTA, type SessionQuotaLocaleKey } from './features/session-quota/locales.ts'
import { installSessionQuotaStyles } from './features/session-quota/styles.ts'
import { RELAYONE_IMAGE_TOOL_NAME, RELAYONE_VIDEO_TOOL_NAME } from '../shared/relayone-contracts.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  /**
   * Every namespace this plugin registers, typed by that line's own dictionary.
   *
   * These were `any`, which made a renamed or misspelled key invisible to the
   * compiler: the card rendered the key name itself and only a human noticed.
   * Each line exports its key union beside its dictionaries, so this map is now
   * the compile-time half of the locale contract.
   */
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
  // The provider cards resolve their copy through this runtime instead of their
  // own dictionary object, so their text follows the active locale.
  installLineLocale(ctx.locale)
// The Host composes provider names and its own errors without any locale of its
// own; this is the one seam that tells it which language the page is in.
ctx.effect(() => installHostLocaleMirror(ctx.locale), 'dsh-chatgpt-subscription: host locale mirror')
  // Russian is a language pack, not a third column of the shipped dictionaries:
  // it registers itself as a selectable language and one dictionary per namespace.
  installRussianLocale(ctx)
  ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-chatgpt-subscription: dictionaries')
  ctx.effect(() => installStyles(), 'dsh-chatgpt-subscription: styles')
  ctx.effect(() => {
    installHubStyles()
    installModelChecklistStyles()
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
  // Antigravity（ACP）：追加在既有线路之后。样式表无条件安装；数据是否出现由宿主决定。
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
  // Claude API: dictionaries and styles only. The line has no quota badge, so it
  // registers no conversation.input.right slot (a user decision).
  ctx.effect(() => ctx.locale.register(NS_CLAUDE_API, claudeApiDicts), 'dsh-claude-api: dictionaries')
  ctx.effect(() => {
    installClaudeApiStyles()
    return () => {}
  }, 'dsh-claude-api: styles')
  // ChatGPT API: dictionaries and styles only; no quota badge slot.
  ctx.effect(() => ctx.locale.register(NS_CHATGPT_API, chatgptApiDicts), 'dsh-chatgpt-api: dictionaries')
  ctx.effect(() => { installChatGptApiStyles(); return () => {} }, 'dsh-chatgpt-api: styles')
  // AWS Quick: no account-pool or quota slot; settings dictionary and styles only.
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
  // 「子智能体」设置卡：遮蔽宿主同名卡（同 id、priority -10），并在宿主的授权清单
  // 之外再记一份「全局默认 + 按主代理模型」的两级列表。样式表无条件安装，
  // 注册本身在 installSubagentSettingsCard 里按服务是否就绪决定。
  ctx.effect(() => ctx.locale.register(NS_SUBAGENT, subagentDicts), 'dsh-subagent-settings: dictionaries')
  ctx.effect(() => ctx.locale.register(NS_DISPATCH_LEDGER, dispatchLedgerDicts), 'dsh-dispatch-ledger: dictionaries')
  ctx.effect(() => {
    installSubagentStyles()
    return () => {}
  }, 'dsh-subagent-settings: styles')
  // Badge variants the shared account-pool card adds on top of each provider's
  // own stylesheet; additive, so it never restyles an existing tab.
  ctx.effect(() => {
    installPoolStyles()
    installCodemodeStyles()
  installDispatchLedgerStyles()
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

  // One sidebar entry hosts every subscription provider behind tabs instead
  // of registering a separate settings page per provider.
  const ProviderHubSectionWrapper: React.FC<React.ComponentProps<typeof ProviderHubSection>> = (props) => {
    // The hub reuses the refresh callback contract so a model toggle in any
    // provider tab repaints the conversation model picker.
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
  // 顺序 42：接在 claude-quota(41) 之后顺延，而不是插进既有号之间。
  // 这串 order 只要求互不撞号且保持递增；给新线路重排既有线路的号，会让一条已经
  // 上线的线路的槽位位置无谓地变一次，顺延则旧号全部不动。
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'glm-coding-plan-quota', order: 42, locale: NS_GLM_CODING_PLAN,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, GlmCodingPlanComposerQuota))
  // 顺序 43：接在 glm-coding-plan-quota(42) 之后顺延，理由与 42 那条注释相同——
  // 既有槽位一个 order 都不动，新线路只往后拿号。
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'step-code-quota', order: 43, locale: NS_STEP_CODE,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, StepCodeComposerQuota))
  // 顺序 44：同样接在既有线路之后顺延，不动 35–43 任何一格。
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'cline-pass-quota', order: 44, locale: NS_CLINE_PASS,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, ClinePassComposerQuota))
  // 顺序 45：接在 cline-pass-quota(44) 之后顺延，理由同上——既有槽位一个 order 都不动。
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'qoder-quota', order: 45, locale: NS_QODER,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, QoderComposerQuota))
  // 顺序 46：接在 qoder-quota(45) 之后顺延，理由同上——既有槽位一个 order 都不动。
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'opendesign-quota', order: 46, locale: NS_OPENDESIGN,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, OpenDesignComposerQuota))
  // 顺序 47：WorkBuddy 只取新末尾，历史 39 空位不复用。
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'workbuddy-quota', order: 47, locale: NS_WORKBUDDY,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, WorkBuddyComposerQuota))
  // 顺序 48：Antigravity（ACP）。Append-only：47 及以前的 order 全部不动，
  // 注册顺序也接在 WorkBuddy 之后（注入序列与 order 同序）。
  // 本线路的胶囊只显示套餐档位与最近一轮 token 用量；官方 ACP 不公布剩余额度，
  // 因此 selectFacts 永远返回不带 percent 的事实，不会画出伪造的百分比条。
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
  // One-shot "compact after this turn" row in the composer's model menu. The
  // slot arrived in DSH 0.2.2-rc.2; on an older harness it is never provided,
  // so this registration simply never runs (and a refusal must not fail apply).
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
  // Advisor expands its model list inline, so native and redrawn model selectors
  // both work even when the selector skin does not implement keyed detail panes.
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
  // Order 63: Huawei Cloud CodeArts. Append-only: all earlier badge orders stay put.
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'codearts-quota', order: 63, locale: NS_CODEARTS,
    inject: (sessionId) => composerBadgeInject(ctx, sessionId),
  }, CodeartsComposerQuota))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: CODEX_IMAGE_TOOL_NAME,
    locale: NS,
    inject: (sessionId) => ({
      loadImage: imageLoader(ctx, sessionId),
    }),
  }, CodexImageToolView))
  // MiniMax 生成视频：与上面的生图卡片同一种解剖结构，只是媒体区换成 16:9 视频台。
  // 视频读不出来时卡片照常显示，只有视频台退回虚线占位——所以这里即使取字节日志
  // 通道缺席也不影响注册。
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: MINIMAX_VIDEO_TOOL_NAME,
    locale: NS_MINIMAX_CODE,
    inject: (sessionId) => ({
      sessionId,
      readVideo: videoBytesLoader(ctx),
    }),
  }, MinimaxVideoToolView))
  // RelayOne reuses the existing media anatomy and durable attachment/workspace contracts.
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: RELAYONE_IMAGE_TOOL_NAME, locale: NS,
    inject: (sessionId) => ({ loadImage: imageLoader(ctx, sessionId) }),
  }, CodexImageToolView))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: RELAYONE_VIDEO_TOOL_NAME, locale: NS_MINIMAX_CODE,
    inject: (sessionId) => ({ sessionId, readVideo: videoBytesLoader(ctx) }),
  }, MinimaxVideoToolView))
  // Code Mode `code_run`：与宿主内置 `run_code` 对齐的折叠行（含子调用活动摘要与完全展开联动）+ 语法高亮源码卡片 + 独立输出区。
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
  // DSH 0.2.3-alpha.4+ 会话岛：面板收起时在胶囊上显示正在运行中的顾问评审与长耗时媒体任务。
  installSessionIslandActivities(ctx as never)
  // 派发卡片：按工具名占用 `tool.call.toolview`（占用即替换整行），把 mandate 头
  // 拆成结构、把结果与 MANDATE_* 拒绝码单独留在醒目位置。只影响这两个工具名。
  //
  // `priority: -10` 不是可选装饰：宿主自己的 `details-toolview` 已经用**默认**
  // priority 0 占了 `subagent` 与 `subagent_fork`。keyed 槽位一个 key 在一个
  // priority 上只允许一条，同优先级再注册会抛错；而这个错发生在 `apply()` 里，
  // Cordis 会判定整个客户端插件启动失败并**回滚它的全部注册**——设置枢纽、额度
  // 胶囊、工具卡片会一起消失。keyed 槽位里最低优先级的那条渲染，所以降到 -10
  // 才是"遮蔽宿主那张 details 行"，用同 id + `priority: -10` 遮蔽宿主设置卡
  // 是同一个道理（见 ./subagent/index.ts）。
  for (const key of ['subagent', 'subagent_fork'] as const) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key,
      priority: -10,
      locale: NS_DISPATCH_LEDGER,
    }, MandateToolView))
  }

  // MiniMax 视频的侧边栏渲染器：两段注册（定义 + keyed 正文），id 是同一个字符串。
  // 形状照抄宿主 ui-sidebar-documentpreview 的 image/index.ts。
  installVideoDocumentPreview(ctx)

  // 「子智能体」设置卡：注册进插件页的 `plugins.item`，只在宿主服务这两个命名空间
  // 时出现。服务缺席时整段是空操作，绝不会让 apply() 抛错。
  installSubagentSettingsCard(ctx)

  // 「进展更新」客户端半边：对话流进展行、侧栏面板、以及它自己的设置分区。
  // 单独一个子模块（./progress-updates/），与 kimi-code 这些线路同一种
  // 组织方式：入口只负责调用，注册细节留在子模块里。
  installProgressUpdatesClient(ctx)

  // 会话详情栏订阅额度卡片：挂到 DSH 原生 `conversation.session.panel.section`
  // 槽位；检测到槽位可用时自动隐藏底部输入框胶囊，旧版宿主无此槽位时保持原胶囊。
  installSessionQuotaPanel(ctx)

  // MiniMax 视频的第二个用户入口：`/video` 斜杠命令 + 参数弹窗。
  //
  // 视频工具是模型自主调用的，用户唯一的入口是自然语言，于是他既不知道有哪些参数，
  // 也无从知道那些参数会怎么被联动规则改写。命令给出参数，弹窗给出表单，提交只把
  // 参数**填进输入框**——用户看一眼再发送（详见 ./minimax-code/video-command.ts）。
  //
  // 两段分开注册，理由与「进展更新」那段相同：命令挂在宿主的 commandUi 上，弹窗
  // 容器挂在 conversation.input.overlay 上，任何一段缺席都只该少一个功能，而不是
  // 让整个插件 apply 失败。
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

/**
 * The seats every composer badge is handed.
 *
 * Seven registrations each repeated this eight-line factory verbatim, and the
 * only difference between them was whether ChatGPT's own badge also reads the
 * subscription API directly. It lives here so a badge added later cannot forget
 * the directory seat (the badge resolves the session's model list through it) or
 * the reload callback that keeps that list fresh.
 *
 * The session id arrives as a plain string while the directory service takes the
 * branded one, so the cast lives here rather than at seven call sites.
 */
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

/**
 * Why the seven registrations below are spelled out rather than driven from a
 * table.
 *
 * `ctx.slots.register` is generic over the slot key *and* the locale namespace,
 * and it is overloaded; the component's props are composed from both. A table
 * would have to hold components of different namespaces, so the correlation
 * between a row's `locale` and its `component` would be erased — and a helper
 * that keeps the correlation generically fails overload resolution inside its
 * own body, because the namespace parameter is still unresolved there. Both
 * roads end in a cast against the harness's composed-props internals, which is a
 * version-sensitive seam this plugin does not add. What each row repeats is only
 * the registration object; the eight-line seat factory is
 * {@link composerBadgeInject}.
 */

/**
 * Resolve one session-authorized image URL.
 *
 * Harness 0.1.2 moved this from `resolveImage` on `conversation` to `imageUrl`
 * on `uiConversation`, so both shapes stay supported.
 */
function imageLoader(ctx: ClientContext, sessionId: string): ImageLoader {
  const current = ctx.get('uiConversation') as unknown as { imageUrl?: ImageUrlResolver } | undefined
  const currentResolve = current?.imageUrl?.bind(current)
  if (currentResolve !== undefined) return (attachment) => currentResolve(sessionId, attachment)
  const legacy = ctx.get('conversation') as unknown as { resolveImage?: ImageUrlResolver } | undefined
  const legacyResolve = legacy?.resolveImage?.bind(legacy)
  if (legacyResolve !== undefined) return (attachment) => legacyResolve(sessionId, attachment)
  return () => Promise.reject(new Error('no client service resolves an image URL'))
}

/**
 * 从上下文里读一个**可选**的浏览器服务，读不到就当作没有。
 *
 * 只有 `get` 是 Cordis 的基础成员；没写进 `inject` 的服务名直接当属性读会抛错。
 * 而本文件要读的这几个（`remote` 的命名空间、宿主的 `documentPreviews`）都属于
 * 「装了才有」：文档预览插件不是本插件的依赖。
 *
 * 与 `./progress-updates/index.ts` 的 `serviceOf` 同形——那边这么写是因为
 * `sidebarRight*` 可选，这边同理。测试里的上下文替身没有 `get`，所以取值本身
 * 也必须包在 try 里，而不是只包 `ctx.get` 的调用。
 *
 * @param ctx - 浏览器根上下文。
 * @param name - 服务名。
 * @returns 服务实例，或 undefined。
 */
function optionalService(ctx: ClientContext, name: string): unknown {
  try {
    return (ctx as unknown as { get?: (service: string) => unknown }).get?.(name)
  } catch {
    // 上下文拒绝查询（服务不存在或已卸载）：按缺失处理。
    return undefined
  }
}

/**
 * 从上下文里解析 `remote.workspaceFiles` 命名空间。
 *
 * 在真实宿主中，`remote.workspaceFiles` 是 `ClientRemoteService` 通过
 * `new RemoteNamespaceService(ctx, 'workspaceFiles')` 注册的独立 Cordis 服务
 * （服务名 `'remote.workspaceFiles'`）。由于本插件的静态 `inject` 只声明了
 * `'remote'` 与 `'remote.session'`，直接读 `ctx.remote.workspaceFiles` 属性会触发
 * Cordis 的属性守卫并抛出 `cannot get property "remote.workspaceFiles" without inject`。
 * 因此这里优先走 `optionalService(ctx, 'remote.workspaceFiles')`（即 `ctx.get`），
 * 仅在测试替身把 `workspaceFiles` 挂成普通对象属性时才在 `try/catch` 内回退读取。
 */
function resolveWorkspaceFiles(ctx: ClientContext): WorkspaceFilesRemote['workspaceFiles'] | undefined {
  const direct = optionalService(ctx, 'remote.workspaceFiles') as WorkspaceFilesRemote['workspaceFiles'] | undefined
  if (typeof direct?.readBytes === 'function') return direct
  try {
    const remote = optionalService(ctx, 'remote') as WorkspaceFilesRemote | undefined
    const nested = remote?.workspaceFiles
    if (typeof nested?.readBytes === 'function') return nested
  } catch {
    // Cordis 拒绝未声明 inject 的 `remote.workspaceFiles` 属性读：按缺失处理。
  }
  return undefined
}

/**
 * 取视频字节：把 `ctx.remote.workspaceFiles` 的整文件读取收成一条窄通道。
 * @param ctx - 浏览器根上下文。
 * @returns 与 `readBytes` 同形的取字节通道。
 */
function videoBytesLoader(ctx: ClientContext): ReadVideoBytes {
  return async (sessionId, path, signal) => {
    const workspaceFiles = resolveWorkspaceFiles(ctx)
    if (workspaceFiles === undefined) {
      throw new Error('no remote workspaceFiles reader is mounted')
    }
    // ≤0.1.6 那一代把整文件读取放在 readAll 上；≥0.1.7 把它并进了
    // readBytes 的 options 形态。旧世代的 readBytes 收的是**字节窗口**，
    // 拿它读整文件只会读到 maxBytes 那么多，所以那一代走 readAll。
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

/**
 * 从上下文里取 `documentPreviews` 注册表。
 *
 * 先试属性读（供 `ctx.inject(['documentPreviews'], scope => …)` 的子 scope 与测试
 * 替身使用），被 Cordis 拒绝时退回 `optionalService`（`ctx.get`）。
 */
function documentPreviewsOf(scope: ClientContext): DocumentPreviewRegistryService | undefined {
  try {
    const direct = (scope as unknown as { documentPreviews?: DocumentPreviewRegistryService }).documentPreviews
    if (direct !== undefined) return direct
  } catch {
    // Cordis 拒绝未声明 inject 的属性读：退回 optionalService。
  }
  return optionalService(scope, 'documentPreviews') as DocumentPreviewRegistryService | undefined
}

/**
 * 挂载 MiniMax 视频的侧边栏渲染器。
 *
 * 两个注册各管一半，形状逐字照抄宿主
 * `ui-sidebar-documentpreview/src/client/image/index.ts`：
 *
 * 1. `documentPreviews.register` 声明「mp4/webm/mov/m4v 归我」，`priority: 'extension'`
 *    让外部实现排在内置实现之前（`document/registry.ts` 的排序规则）；
 * 2. `sidebar.right.tab.document` 的 keyed 槽用**同一个 id** 注册正文。
 *
 * 两段都包在 `ctx.effect` 里，返回注册器给的幂等卸载函数：插件行被禁用时定义与
 * 正文一起消失，不会留下一个注册了却渲染不出的实现。
 *
 * `documentPreviews` 是宿主文档预览插件通过 `ctx.reflect.provide` 给的服务，它的
 * `inject` 比本插件多 `sidebarRightTabs` / `remote.workspaceFiles` / `resources`，
 * 因此在浏览器启动时通常晚于本插件激活。若它在 `apply(ctx)` 瞬间尚未上线，则通过
 * `ctx.inject(['documentPreviews'], …)` 在它上线时自动补注册。
 *
 * @param ctx - 浏览器根上下文。
 */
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
  // 正文不注入取字节通道：定义的 `loading: 'bytes-complete'` 已经让宿主把整段
  // 文件读好，再通过 keyed 槽的 `content` 交下来（内置的图像渲染器同一条路）。
  // 自己再读一遍等于把同一段字节在 RPC 上传两次。
  ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register({
    name: 'sidebar.right.tab.document',
    key: MINIMAX_VIDEO_PREVIEW_ID,
    locale: NS_MINIMAX_CODE,
  }, MinimaxVideoDocumentBody))
}
