import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { modelTrialArm } from './host/common/model-trial.ts'
import { installModelExperiment } from './host/runtime/model-experiment.ts'
export { modelExperimentTarget } from './host/runtime/model-experiment.ts'
import { attachProgressSettings } from './entries/progress-updates.ts'
import { attachPlanModePipelineSettings, resolvePlanModePipelineEnabled } from './entries/plan-mode-pipeline.ts'
import { resolveProgressUpdatesSettings } from './host/runtime/progress-updates/index.ts'
import type { ProgressUpdateLanguage } from './host/runtime/progress-updates/prompt.ts'
import { NUDGE_THRESHOLD as PROGRESS_NUDGE_THRESHOLD } from './host/runtime/progress-updates/store.ts'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { dshHomeDir } from './host/common/home.ts'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-web'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { CodexChatGptAdapter, PROVIDER_ID } from './host/providers/codex-chatgpt/adapter.ts'
import { loadCodexCatalog } from './host/providers/codex-chatgpt/codex-catalog.ts'
import { CodexAccountPool, codexAccountQuota } from './host/providers/codex-chatgpt/codex-account-pool.ts'
import { createCodexFetchProvider } from './host/providers/codex-chatgpt/codex-fetch.ts'
import { resolveFetchConfiguration, DEFAULT_FETCH_MAX_BODY_CHARS, DEFAULT_FETCH_MAX_RESPONSE_BYTES } from './host/infra/network/fetch-configuration.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS } from './host/common/idle-watchdog.ts'
import { HostLocaleRuntime, installHostLocale } from './host/common/i18n/index.ts'
import { webServerOrigin } from './host/common/webserver-compat.ts'
import { createCodexImageTool } from './host/providers/codex-chatgpt/codex-images.ts'
import { createCodexDotsTools } from './host/providers/codex-chatgpt/codex-dots.ts'
import { createCodexSearchProvider } from './host/providers/codex-chatgpt/codex-search.ts'
import { OAuthService } from './host/providers/codex-chatgpt/oauth-service.ts'
import { ProxyManager } from './host/infra/network/proxy-manager.ts'
import { CONTROLLED_PROVIDERS, CONTROLLED_ROUTE_PROVIDERS, createControlledModelFetch, readModelRequestLimits, type ControlledProvider } from './host/common/model-request-control.ts'
import { resolveToolRunawayGuardEnabled } from './host/common/tool-runaway.ts'
import { parsePromptCacheOverrides, promptCachePolicyKey } from './host/common/prompt-cache-policy.ts'
import type { PromptCacheOverride } from './host/common/prompt-cache-policy.ts'
import { promptCachePolicyOf } from './host/common/prompt-cache-policy.ts'
import {
  evaluateSessionCacheLiveness,
  resolveEffectiveCacheTtl,
  type EffectiveCacheTtl,
} from './host/common/cache-liveness.ts'
import { promptCacheActivityStore } from './host/common/cache-activity.ts'
import { cacheWarmupHitRatio, cacheWarmupModelChanged, cacheWarmupUsageReports } from './host/runtime/cache-warmup/usage.ts'
import {
  COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT,
  COMPACT_SOFT_RATIO_DEFAULT,
  COMPACT_SOFT_RATIO_MAX,
  belowThreshold,
  defaultMaxSoftTokens,
  defaultMinSafeOutputTokens,
  evaluateCompactionWatermarks,
  resolveCompactDecisionMode,
  planIdleExpiryCompaction,
  resolveCompactBeforeCacheExpiry,
  resolveCompactOnModelRequest,
  resolveCompactSoftRatio,
  resolveCompactThreshold,
  resolveCompactionRouteSkipWarmCache,
  resolveDeferredBatchPruning,
  resolveRollingCompaction,
  type ArmedTaskFacts,
  type CompactDecisionMode,
} from './host/runtime/compaction-gate.ts'
import { matchingRouteSample, modelLimitsOf, readPressurePolicy } from './host/runtime/compaction/pressure.ts'
import type { DetectedRoute } from './host/runtime/deepseek-v41-flash/match.ts'
import { resolveModelCapabilityTier } from './host/common/model-capability-tier.ts'
import {
  PRUNER_SERVICE_NAME,
  readSessionProvider,
  type SessionLike as PrunerSessionLike,
  type ToolResultPruner,
} from './entries/tool-result-pruner.ts'
import { claimProviderRoute } from './host/common/provider-route.ts'
import { catalogTotal } from './host/common/catalog-snapshot.ts'
import { createDiagnosticFetch } from './host/common/request-diagnostics.ts'
import { registerPreferenceStore } from './host/providers/codex-chatgpt/preferences.ts'
import { ResponsesClient } from './host/providers/codex-chatgpt/responses-client.ts'
import { CodexWebSocketTransport, codexWebSocketEnabled } from './host/providers/codex-chatgpt/codex-websocket.ts'
import { CodexClientVersionResolver } from './host/providers/codex-chatgpt/client-version.ts'
import { registerHubOverviewRoutes, type HubSummarySource } from './host/infra/hub/hub-overview.ts'
import { registerUpdateRoutes } from './host/infra/hub/update-check.ts'
import { registerRoutes } from './host/providers/codex-chatgpt/routes.ts'
import {
  installCompactAfterTurn,
  resolveCompactAgentProvider,
  type CompactAfterTurnAgent,
  type CompactAfterTurnController,
  type CompactAfterTurnHost,
} from './host/runtime/compact-after-turn/index.ts'
import { installAdvisor } from './host/runtime/advisor/index.ts'
import { ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET } from './shared/advisor-contracts.ts'
import { CODEX_MODEL_CATALOG } from './shared/model-catalog.ts'
import { createPlatformTokenStore } from './host/infra/storage/platform-token-store.ts'
import { SearchProviderSwitcher } from './host/infra/network/search-provider-switcher.ts'
import { startWebProviderReconciler } from './host/infra/network/web-provider-reconciler.ts'
import { UsageService } from './host/providers/codex-chatgpt/usage-service.ts'
import { registerWidgetBoard, type WidgetBoardContext } from './host/runtime/widget-board/provider.ts'
import { configurePoolStorage, describePoolStorageChoice } from './host/common/pool-storage.ts'
import { PoolStorageSettings } from './host/common/pool-storage-settings.ts'
import { makeCredentialStorageRoute } from './host/runtime/credential-storage/routes.ts'
import { asCredentialsSeam } from './host/common/credentials-compat.ts'
import { CommandCodeAdapter, resolveZeroDataRetention } from './host/providers/command-code/adapter.ts'
import { CommandCodeAccountPool } from './host/providers/command-code/account-pool.ts'
import { registerCommandCodeRoutes } from './host/providers/command-code/routes.ts'
import {
  FileCredentialStore as CommandCodeCredentialStore,
  FileModelSettingsStore as CommandCodeModelSettingsStore,
  registerCommandCodePreferenceStore,
} from './host/providers/command-code/token-store.ts'
import { PROVIDER_ID as COMMAND_CODE_PROVIDER_ID, PROVIDER_NAME as COMMAND_CODE_PROVIDER_NAME } from './host/providers/command-code/types.ts'
import { OllamaAdapter } from './host/providers/ollama/adapter.ts'
import { registerOllamaRoutes } from './host/providers/ollama/routes.ts'
import { OllamaAccountPool } from './host/providers/ollama/account-pool.ts'
import { PROVIDER_ID as OLLAMA_PROVIDER_ID, PROVIDER_NAME as OLLAMA_PROVIDER_NAME } from './host/providers/ollama/types.ts'
import { FileCredentialStore as OllamaCredentialStore, FileModelSettingsStore as OllamaModelSettingsStore } from './host/providers/ollama/token-store.ts'
import { acpProxyEnvironment } from './host/providers/antigravity-acp/proxy.ts'
import { AntigravityAcpAdapter, type AcpLaunch } from './host/providers/antigravity-acp/adapter.ts'
import { sessionDirectory } from './host/providers/antigravity-acp/session-identity.ts'
import { AntigravityAcpSettingsStore } from './host/providers/antigravity-acp/settings.ts'
import { AntigravityAcpSessionStateStore } from './host/providers/antigravity-acp/session-state.ts'
import { AntigravityAcpUpstreamCooldownStore } from './host/providers/antigravity-acp/cooldown.ts'
import { AcpCatalog } from './host/providers/antigravity-acp/catalog.ts'
import { AcpClient } from './host/providers/antigravity-acp/acp-client.ts'
import { AcpBinaryCache, acpLaunchArgs, resolveAcpBinary } from './host/providers/antigravity-acp/binary.ts'
import { AUTH_PROBE_BUDGET_MS, createLoginManager, logout as logoutAntigravity, probeAuth } from './host/providers/antigravity-acp/login.ts'
import { registerAntigravityAcpRoutes } from './host/providers/antigravity-acp/routes.ts'
import { AcpAuthCache } from './host/providers/antigravity-acp/auth-cache.ts'
import { runDoctor } from './host/providers/antigravity-acp/doctor.ts'
import { readCatalogFrom } from './host/providers/antigravity-acp/catalog.ts'
import { registerAntigravityAcpSubagent } from './host/providers/antigravity-acp/subagent.ts'
import { PROVIDER_ID as ANTIGRAVITY_ACP_PROVIDER_ID, PROVIDER_NAME as ANTIGRAVITY_ACP_PROVIDER_NAME, AUTH_REQUIRED_MESSAGE } from './host/providers/antigravity-acp/types.ts'
import { AwsQuickAdapter } from './host/providers/aws-quick/adapter.ts'
import { AwsQuickSettingsStore } from './host/providers/aws-quick/settings.ts'
import { AwsQuickOutpost } from './host/providers/aws-quick/outpost.ts'
import { AwsQuickAccountStore } from './host/providers/aws-quick/accounts.ts'
import { AwsQuickPool } from './host/providers/aws-quick/pool.ts'
import { AwsQuickToolTransportRouter } from './host/providers/aws-quick/tool-transport.ts'
import { registerAwsQuickRoutes } from './host/providers/aws-quick/routes.ts'
import { PROVIDER_ID as AWS_QUICK_PROVIDER_ID, PROVIDER_NAME as AWS_QUICK_PROVIDER_NAME, QUICK_MODELS } from './host/providers/aws-quick/types.ts'
import { OpenCodeGoAdapter } from './host/providers/opencode-go/adapter.ts'
import { OpenCodeGoAccountPool } from './host/providers/opencode-go/account-pool.ts'
import { OpenCodeGoCatalogManager, openCodeGoModelOptions } from './host/providers/opencode-go/model-catalog.ts'
import { OpenCodeGoSettingsStore } from './host/providers/opencode-go/token-store.ts'
import { registerOpenCodeGoRoutes } from './host/providers/opencode-go/routes.ts'
import { OPENCODE_GO_PROVIDER_ID, OPENCODE_GO_PROVIDER_NAME } from './shared/opencode-go-contracts.ts'
import { Sub2ApiAdapter } from './host/providers/sub2api/adapter.ts'
import { createSub2ApiImageTool } from './host/providers/sub2api/image-tool.ts'
import { Sub2ApiAccountPool } from './host/providers/sub2api/account-pool.ts'
import { Sub2ApiCatalogManager, sub2ApiModelOptions } from './host/providers/sub2api/model-catalog.ts'
import { Sub2ApiSettingsStore } from './host/providers/sub2api/token-store.ts'
import { registerSub2ApiRoutes } from './host/providers/sub2api/routes.ts'
import { TRANSPORT_BODY_TIMEOUT_MS as SUB2API_TRANSPORT_BODY_TIMEOUT_MS, TRANSPORT_HEADERS_TIMEOUT_MS as SUB2API_TRANSPORT_HEADERS_TIMEOUT_MS } from './host/providers/sub2api/types.ts'
import { SUB2API_PROVIDER_ID, SUB2API_PROVIDER_NAME } from './shared/sub2api-contracts.ts'
import { CopilotAdapter } from './host/providers/copilot/adapter.ts'
import { CopilotAccountPool } from './host/providers/copilot/account-pool.ts'
import { CopilotCatalogManager } from './host/providers/copilot/catalog-manager.ts'
import { registerCopilotRoutes } from './host/providers/copilot/routes.ts'
import { CopilotSessionTokenCache } from './host/providers/copilot/session-token.ts'
import { CopilotSettingsStore } from './host/providers/copilot/token-store.ts'
import { convergeCopilotSelection } from './host/providers/copilot/model-catalog.ts'
import { COPILOT_PROVIDER_ID, COPILOT_PROVIDER_NAME } from './shared/copilot-contracts.ts'
import { VolcengineArkAdapter } from './host/providers/volcengine-ark/adapter.ts'
import { ArkCredentialStore, ArkSettingsStore } from './host/providers/volcengine-ark/token-store.ts'
import { ARK_MODEL_CATALOG, catalogModelOptions as arkCatalogModelOptions } from './host/providers/volcengine-ark/model-catalog.ts'
import { registerVolcengineArkRoutes } from './host/providers/volcengine-ark/routes.ts'
import { VOLCENGINE_ARK_PROVIDER_ID, VOLCENGINE_ARK_PROVIDER_NAME } from './shared/volcengine-ark-contracts.ts'
import { QianfanTokenPlanAdapter } from './host/providers/qianfan-token-plan/adapter.ts'
import { QianfanCredentialStore, QianfanSettingsStore } from './host/providers/qianfan-token-plan/token-store.ts'
import { QIANFAN_MODEL_CATALOG, catalogModelOptions as qianfanCatalogModelOptions } from './host/providers/qianfan-token-plan/model-catalog.ts'
import { registerQianfanTokenPlanRoutes } from './host/providers/qianfan-token-plan/routes.ts'
import { QIANFAN_TOKEN_PLAN_PROVIDER_ID, QIANFAN_TOKEN_PLAN_PROVIDER_NAME } from './shared/qianfan-token-plan-contracts.ts'
import { LongcatAdapter } from './host/providers/longcat/adapter.ts'
import { LongcatCredentialStore, LongcatSettingsStore } from './host/providers/longcat/token-store.ts'
import { LongcatCatalogManager, LONGCAT_MODEL_CATALOG, longcatModelOptions } from './host/providers/longcat/model-catalog.ts'
import { registerLongcatRoutes } from './host/providers/longcat/routes.ts'
import { LONGCAT_PROVIDER_ID, LONGCAT_PROVIDER_NAME } from './shared/longcat-contracts.ts'
import { XiaomiMimoTokenPlanAdapter } from './host/providers/xiaomi-mimo/adapter.ts'
import { XiaomiMimoCredentialStore, XiaomiMimoSettingsStore } from './host/providers/xiaomi-mimo/token-store.ts'
import { XIAOMI_MIMO_MODEL_CATALOG, catalogModelOptions as xiaomiMimoCatalogModelOptions } from './host/providers/xiaomi-mimo/model-catalog.ts'
import { registerXiaomiMimoTokenPlanRoutes } from './host/providers/xiaomi-mimo/routes.ts'
import { XIAOMI_MIMO_PROVIDER_ID, XIAOMI_MIMO_PROVIDER_NAME } from './shared/xiaomi-mimo-contracts.ts'
import { GrokAdapter } from './host/providers/grok/adapter.ts'
import { GrokCredentialStore, GrokSettingsStore } from './host/providers/grok/token-store.ts'
import { GrokCatalogManager, GROK_MODEL_CATALOG, grokModelOptions } from './host/providers/grok/model-catalog.ts'
import { registerGrokRoutes } from './host/providers/grok/routes.ts'
import { GrokLoginManager } from './host/providers/grok/oauth.ts'
import { GrokAccountPool } from './host/providers/grok/pool.ts'
import { GROK_PROVIDER_ID, GROK_PROVIDER_NAME } from './shared/grok-contracts.ts'
import { TencentTokenHubAdapter } from './host/providers/tencent-tokenhub/adapter.ts'
import { TokenHubCredentialStore, TokenHubSettingsStore } from './host/providers/tencent-tokenhub/token-store.ts'
import { TOKENHUB_MODEL_CATALOG, catalogModelOptions as tokenHubCatalogModelOptions } from './host/providers/tencent-tokenhub/model-catalog.ts'
import { registerTencentTokenHubRoutes } from './host/providers/tencent-tokenhub/routes.ts'
import { TENCENT_TOKENHUB_PROVIDER_ID, TENCENT_TOKENHUB_PROVIDER_NAME } from './shared/tencent-tokenhub-contracts.ts'
import { AlibabaTokenPlanAdapter } from './host/providers/alibaba-token-plan/adapter.ts'
import { AtpCredentialStore, AtpSettingsStore } from './host/providers/alibaba-token-plan/token-store.ts'
import { ATP_MODEL_CATALOG, catalogModelOptions as atpCatalogModelOptions } from './host/providers/alibaba-token-plan/model-catalog.ts'
import { registerAlibabaTokenPlanRoutes } from './host/providers/alibaba-token-plan/routes.ts'
import { ALIBABA_TOKEN_PLAN_PROVIDER_ID, ALIBABA_TOKEN_PLAN_PROVIDER_NAME } from './shared/alibaba-token-plan-contracts.ts'
import { OpenCodeZenAdapter } from './host/providers/opencode-zen/adapter.ts'
import { OpenCodeZenCredentialStore, OpenCodeZenSettingsStore } from './host/providers/opencode-zen/token-store.ts'
import { OpenCodeZenCatalogManager, OPENCODE_ZEN_MODEL_CATALOG, openCodeZenModelOptions } from './host/providers/opencode-zen/model-catalog.ts'
import { registerOpenCodeZenRoutes } from './host/providers/opencode-zen/routes.ts'
import { OPENCODE_ZEN_PROVIDER_ID, OPENCODE_ZEN_PROVIDER_NAME } from './shared/opencode-zen-contracts.ts'
import { KimiCodeAdapter } from './host/providers/kimi-code/adapter.ts'
import { KimiSpeedAffinity } from './host/providers/kimi-code/speed-affinity.ts'
import { resolvedKimiContextWindow } from './host/providers/kimi-code/client.ts'
import { KimiCodeAccountPool } from './host/providers/kimi-code/account-pool.ts'
import { registerKimiCodeRoutes } from './host/providers/kimi-code/routes.ts'
import { createKimiVideoTool, servesKimiVideoTool } from './host/providers/kimi-code/video-tool.ts'
import { createMinimaxGenerateVideoTool, createMinimaxUnderstandVideoTool } from './host/providers/minimax-code/video-tool.ts'
import { MINIMAX_GENERATE_IMAGE_TOOL_NAME, createMinimaxMediaTools } from './host/providers/minimax-code/media-tool.ts'
import { MAX_VIDEO_FILE_BYTES, readVideoBytes } from './host/providers/kimi-code/video-store.ts'
import type { VideoAttachmentRef } from './host/providers/kimi-code/modalities.ts'
import { readNativeVideoFile } from './host/common/native-video.ts'
import { installNativeVideoAdmission } from './host/common/native-video-admission.ts'
import { installNativeAudioAdmission } from './host/common/native-audio-admission.ts'
import { createAudioReadTool } from './host/common/audio-read-tool.ts'
import { CODEX_CHATGPT_PROVIDER_ID } from './compat.ts'
import { createVideoReadTool, setVideoReadAvailable } from './host/common/video-read-tool.ts'
import { loadAgentToolRegistry, offerToModels, offerToModelsWhenEnabled } from './host/common/model-scoped-tool.ts'
import { registerToolWhenEnabled } from './host/common/tool-gate.ts'
import { locateFfmpeg } from './host/common/video-read.ts'
import { codexModelSupportsAudioInput, codexModelSupportsVideoRead } from './shared/model-catalog.ts'

/** The largest composer video GPT-6.3 Astra may read locally through video_read. */
const MAX_LOCAL_VIDEO_READ_BYTES = 4 * 1024 * 1024 * 1024
import {
  FileCredentialStore as KimiCodeCredentialStore,
  FileModelSettingsStore as KimiCodeModelSettingsStore,
  registerKimiCodePreferenceStore,
} from './host/providers/kimi-code/token-store.ts'
import {
  PROVIDER_ID as KIMI_CODE_PROVIDER_ID,
  PROVIDER_NAME as KIMI_CODE_PROVIDER_NAME,
  TRANSPORT_HEADERS_TIMEOUT_MS as KIMI_CODE_TRANSPORT_HEADERS_TIMEOUT_MS,
} from './host/providers/kimi-code/types.ts'
import {
  installKimiRepeatBreaker,
  type KimiRepeatBreakerContext,
} from './host/providers/kimi-code/repeat-breaker.ts'
import {
  installKimiToolArgumentRecovery,
  type RecoveryContext as KimiToolArgumentRecoveryContext,
} from './host/providers/kimi-code/tool-argument-recovery.ts'
import { MinimaxCodeAdapter } from './host/providers/minimax-code/adapter.ts'
import { MinimaxCodeAccountPool } from './host/providers/minimax-code/account-pool.ts'
import { registerMinimaxCodeRoutes } from './host/providers/minimax-code/routes.ts'
import {
  installMinimaxRuntimeEnhancements,
  type MinimaxRuntimeEnhancementsContext,
} from './host/providers/minimax-code/runtime-enhancements.ts'
// MinMax keeps its model catalog in memory; overview reads its size from there.
// The quota reader shares the import because the board needs this line's client.
import {
  catalogSize as minimaxCodeCatalogSize,
  fetchTokenPlanQuota as fetchMinimaxTokenPlanQuota,
} from './host/providers/minimax-code/client.ts'
import {
  MinimaxCodeCredentialStore,
  MinimaxCodeModelSettingsStore,
  registerMinimaxCodePreferenceStore,
} from './host/providers/minimax-code/token-store.ts'
import {
  MAX_REQUEST_VIDEO_BYTES as MINIMAX_MAX_REQUEST_VIDEO_BYTES,
  PROVIDER_ID as MINIMAX_CODE_PROVIDER_ID,
  PROVIDER_NAME as MINIMAX_CODE_PROVIDER_NAME,
} from './host/providers/minimax-code/types.ts'
import { ClaudeAdapter } from './host/providers/claude/adapter.ts'
import { ClaudeAccountPool } from './host/providers/claude/account-pool.ts'
import { registerClaudeRoutes } from './host/providers/claude/routes.ts'
import { getCachedCatalog as getCachedClaudeCatalog } from './host/providers/claude/client.ts'
import {
  FileCredentialStore as ClaudeCredentialStore,
  FileModelSettingsStore as ClaudeModelSettingsStore,
  registerClaudePreferenceStore,
} from './host/providers/claude/token-store.ts'
import { PROVIDER_ID as CLAUDE_PROVIDER_ID, PROVIDER_NAME as CLAUDE_PROVIDER_NAME } from './host/providers/claude/types.ts'
import { GlmCodingPlanAdapter } from './host/providers/glm-coding-plan/adapter.ts'
import { GlmCodingPlanAccountPool } from './host/providers/glm-coding-plan/account-pool.ts'
import { glmCodingPlanSettingsSource, registerGlmCodingPlanRoutes } from './host/providers/glm-coding-plan/routes.ts'
import { catalogSize as glmCodingPlanCatalogSize } from './host/providers/glm-coding-plan/model-catalog.ts'
import {
  GlmCodingPlanCredentialStore,
  GlmCodingPlanModelSettingsStore,
  registerGlmCodingPlanPreferenceStore,
} from './host/providers/glm-coding-plan/token-store.ts'
import { PROVIDER_ID as GLM_CODING_PLAN_PROVIDER_ID, PROVIDER_NAME as GLM_CODING_PLAN_PROVIDER_NAME } from './host/providers/glm-coding-plan/types.ts'
import { StepCodeAdapter, stepCodeCatalogSize } from './host/providers/step-code/adapter.ts'
import { StepCodeAccountPool } from './host/providers/step-code/account-pool.ts'
import { registerStepCodeRoutes, stepCodeSettingsSource } from './host/providers/step-code/routes.ts'
import {
  StepCodeCredentialStore,
  StepCodeModelSettingsStore,
  registerStepCodePreferenceStore,
} from './host/providers/step-code/token-store.ts'
import { PROVIDER_ID as STEP_CODE_PROVIDER_ID, PROVIDER_NAME as STEP_CODE_PROVIDER_NAME } from './host/providers/step-code/types.ts'
import { createClinePassLine } from './host/providers/cline-pass/line.ts'
import { QoderAdapter, cachedQoderModelCatalog, convergeQoderSelection } from './host/providers/qoder/adapter.ts'
import { createQoderTrafficGuardFetch } from './host/providers/qoder/traffic-guard.ts'
import { QoderAccountPool } from './host/providers/qoder/account-pool.ts'
import { registerQoderRoutes, qoderSettingsSource, warmQoderCatalogOnStartup } from './host/providers/qoder/routes.ts'
import {
  QoderCredentialStore,
  QoderModelSettingsStore,
  registerQoderPreferenceStore,
} from './host/providers/qoder/token-store.ts'
import { loadQoderQuota, qoderCatalogIsLive } from './host/providers/qoder/client.ts'
import { PROVIDER_ID as QODER_PROVIDER_ID, PROVIDER_NAME as QODER_PROVIDER_NAME } from './host/providers/qoder/types.ts'
import { createOpenDesignLine } from './host/providers/opendesign/line.ts'
import {
  CHECKIN_TICK_MS as MINIMAX_CODE_CHECKIN_TICK_MS,
  MinimaxCodeCheckinService,
} from './host/providers/minimax-code/checkin.ts'
import {
  DEFAULT_SUBAGENT_INHERIT_TOOLS,
  SUBAGENT_MODEL_SELECTION_NAMESPACE,
  effectiveAllowedRoutes,
  effectiveAllowParentFork,
  installSubagentModelAuthorization,
  normalizeDelegationToolNames,
  normalizeInheritToolNames,
  readSubagentRoutingPreference,
  validateDelegationToolNames,
  type PolicySession,
  type SessionsResolver,
} from './host/runtime/guards/subagent-model-authorization.ts'
import { installCompactionPrompt, type PromptContext as CompactionPromptContext } from './host/infra/hub/compaction-prompt.ts'
import { installTurnSettlement } from './host/runtime/turn-settlement/index.ts'
import { observeShortFlashPrompts } from './host/runtime/deepseek-v41-flash/auxiliary-prompt.ts'
import { installToolResultPrunerGuard } from './host/runtime/guards/tool-result-pruner-guard.ts'
import { installPlanModeCacheGuard } from './host/runtime/guards/plan-mode-cache-guard.ts'
import { installPtcSdkCacheGuard } from './host/runtime/guards/ptc-sdk-cache-guard.ts'
import { installSettledJobGuard } from './host/runtime/guards/settled-job-guard.ts'
import {
  installTeamPolicyCacheGuard,
  resolveTeamPolicyCacheGuardEnabled,
} from './host/runtime/guards/team-policy-cache-guard.ts'
import { StepCompaction } from './host/runtime/compaction/step-compaction.ts'
import {
  isResponsesRemoteCompactionModel,
} from './host/runtime/compaction/remote-owners.ts'
import { scanServiceStore, serviceOf } from './host/runtime/guards/cache-guard-shared.ts'
import { asRuntimeEventHost, subscribeRuntimeEvent } from './host/runtime/event-host.ts'
import { installCompactionPolicyGuard } from './host/runtime/guards/compaction-policy-guard.ts'
import { RollingCompaction, rollingCacheBudget } from './host/runtime/guards/rolling-compaction.ts'
import { CompactionHandoff } from './host/runtime/compaction/handoff.ts'
import {
  installTimelineCacheGuard,
  resolveTimelineCacheGuardEnabled,
} from './host/runtime/guards/timeline-cache-guard.ts'
import {
  installDispatchExecutionGuard,
  resolveDispatchExecutionGuardEnabled,
  isDelegatedCaller,
  isDelegatedSession,
} from './host/runtime/guards/dispatch-execution-guard.ts'
import { canonicalPromptSourceText, installDispatchLedger } from './host/runtime/dispatch-ledger/index.ts'
import { promptRefDescriptor } from './host/runtime/dispatch-ledger/policy.ts'
import type { DispatchLedgerSessions } from './host/runtime/dispatch-ledger/guard.ts'
import { installBundledPresets } from './host/runtime/presets/preset-sync.ts'
import { sweepTeamBoards } from './host/runtime/presets/team-board-sweep.ts'
import {
  DISPATCH_PRESET,
  installDirectPreset,
  installDispatchPreset,
  installReversePreset,
  installSwarmPreset,
} from './host/runtime/presets/agent-preset.ts'
import { makeSwarmBoardRoute } from './host/runtime/swarm/routes.ts'
import { installSwarmContinuationGuard, installSwarmReadOnlyGuard } from './host/runtime/swarm/index.ts'
import { setSwarmLimitsSource, setSwarmRunSettledSource, swarmRegistry } from './host/runtime/swarm/registry.ts'
import { normalizeSwarmLimits } from './shared/swarm-config.ts'
import { installPollingLoopGuard } from './host/runtime/guards/polling-loop-guard.ts'
import {
  defaultResolveContextWindow,
  defaultResolveReservedOutputTokens,
  installRuntimeMeter,
  type RuntimeMeterCollector,
} from './host/runtime/meter/index.ts'
import { makeContextBreakdownRoute } from './host/runtime/meter/context-breakdown.ts'
import {
  resolveCacheWarmupAllProviders,
  resolvePollingLoopGuardEnabled,
  resolveRuntimeMeterMode,
  resolveScaffoldingDecision,
  resolveScaffoldingMode,
} from './host/runtime/scaffolding-policy.ts'
import type { RuntimeMeterMode, ScaffoldingMode } from './shared/runtime-meter.ts'
import { auditChildRoutes, type AuditedSessions } from './host/runtime/guards/subagent-route-audit.ts'
import type { PoolStorageMode, SubagentRouteAuditDto } from './shared/contracts.ts'
import type { ReasoningSeedTarget } from './shared/reasoning-seed-models.ts'
import {
  createFileRelayProbeSink,
  installRelayProbe,
  relayProbeEnabled,
  relayProbeEnvFile,
  relayProbeLogPath,
  type RelayProbeContext,
} from './host/infra/network/relay-probe.ts'
import {
  installReasoningCollapseGuard,
  type GuardOptions,
  type ReasoningCollapseContext,
} from './host/runtime/reasoning-collapse-guard/index.ts'
import {
  createStateAnchorSessionStore,
  installDeepSeekV41FlashOptimizations,
  isDeepSeekV41Flash,
  isDeepSeekV41FlashScope,
  readScopeRoute,
  readSessionRoute,
  resolveDeepSeekFlashGeneration,
  type FlashGenerationResolver,
  resolveDeepSeekV41FlashOptimizationEnabled,
} from './host/runtime/deepseek-v41-flash/index.ts'
import { installPromptInjection, setPromptInjectionSettingsReader } from './host/runtime/prompt-injection.ts'
import { makePromptInjectionPresetsRoute, promptInjectionPresetReaderOf } from './host/runtime/prompt-injection-routes.ts'
import {
  installDeepSeekV41FlashReasoningSeed,
  resolveReasoningSeedSelection,
} from './host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import {
  cacheReasoningSeedCatalog,
  makeReasoningSeedRoutesRoute,
  REASONING_SEED_ROUTE_BUDGET_MS,
  type ReasoningSeedCatalogReader,
} from './host/runtime/deepseek-v41-flash/routes.ts'
import {
  installOpenModelsOptimizations,
  isOpenModelCacheWarmupProtected,
  isOpenModelPrefixCacheProtected,
  resolveOpenModelsOptimizationEnabled,
  resolveOpenModelsStateAnchorMode,
  type OpenModelsStateAnchorSetting,
} from './host/runtime/open-models/index.ts'
import { installGoalSummary } from './host/runtime/goal-summary/index.ts'
import { compactionTargetFor, type CompactionRouteTarget } from './shared/compaction-route.ts'
import {
  installCompactionRoute,
  type CompactionChunk,
  type CompactionModelInfo,
  type CompactionRouteContext,
  type CompactionRouteHandle,
  type CompactionStreamListener,
  type CompactionStreamOptions,
} from './host/runtime/compaction-route/index.ts'
import {
  installSessionTitleGuard,
  type SessionTitleGuardContext,
} from './host/runtime/session-title-guard/index.ts'
import {
  installNoAnswerResume,
  type NoAnswerResumeContext,
  type NoAnswerResumeOptions,
} from './host/runtime/no-answer-resume/index.ts'
import {
  installCacheWarmup,
  type CacheWarmupContext,
} from './host/runtime/cache-warmup/install.ts'
import {
  FileResultReferenceStore,
  clearCacheWarmupUsage,
  type ResultReferenceStore,
} from './host/runtime/cache-warmup/index.ts'
import { tryRunFiberTask } from './host/common/fiber-lifecycle.ts'
import {
  installDeferredBatchPruner,
  isThinkingSignatureProtectedProvider,
  type DeferredBatchPrunerContext,
} from './host/runtime/cache-warmup/deferred-batch-pruner.ts'
import { cacheActivityAt, kimiWarmupHint, sessionCacheState } from './host/providers/kimi-code/session-cache-state.ts'
import { KimiIdleWarmup } from './host/providers/kimi-code/idle-warmup.ts'
import { IDLE_WARMUP_DEFAULTS } from './shared/kimi-code-idle.ts'
import {
  CACHE_WAIT_WARMUP_SETTING_DESCRIPTION,
  agentRegistry,
  createCacheWaitWorkReader,
  defaultTimer,
  installKimiCacheWait,
  resolveCacheWaitWarmupEnabled,
  type KimiCacheWaitContext,
} from './host/providers/kimi-code/cache-wait.ts'
import {
  CACHE_AFFINITY_SETTING_DESCRIPTION,
  resolveCacheAffinityEnabled,
} from './host/providers/kimi-code/cache-affinity.ts'
import {
  CACHE_WARMUP_SETTING_DESCRIPTION,
  CACHE_WARMUP_RETRIEVAL_SETTING_DESCRIPTION,
  readCacheWarmupConfigField,
  resolveCacheWarmupSettings,
} from './host/runtime/cache-warmup/settings.ts'
import { WorkBuddyAdapter } from './host/providers/workbuddy/adapter.ts'
import { WorkBuddyAccountPool } from './host/providers/workbuddy/account-pool.ts'
import { registerWorkBuddyRoutes } from './host/providers/workbuddy/routes.ts'
import {
  fetchAccountQuota as fetchWorkBuddyAccountQuota,
  getCachedCatalog as getCachedWorkBuddyCatalog,
} from './host/providers/workbuddy/client.ts'
import {
  FileCredentialStore as WorkBuddyCredentialStore,
  FileModelSettingsStore as WorkBuddyModelSettingsStore,
  WorkBuddyAtRestKeyStore,
  registerWorkBuddyPreferenceStore,
} from './host/providers/workbuddy/token-store.ts'
import { WorkBuddyUsageLedger } from './host/providers/workbuddy/guardrails.ts'
import { PROVIDER_ID as WORKBUDDY_PROVIDER_ID, PROVIDER_NAME as WORKBUDDY_PROVIDER_NAME } from './host/providers/workbuddy/types.ts'
import { CHECKIN_TICK_MS as WORKBUDDY_CHECKIN_TICK_MS, WorkBuddyCheckinService } from './host/providers/workbuddy/checkin.ts'
import { QianwenTokenPlanAdapter } from './host/providers/qianwen-token-plan/adapter.ts'
import { registerQianwenTokenPlanRoutes } from './host/providers/qianwen-token-plan/routes.ts'
import { QianwenCredentialStore, QianwenSettingsStore } from './host/providers/qianwen-token-plan/token-store.ts'
import { QIANWEN_MODEL_CATALOG, catalogModelOptions as qianwenCatalogModelOptions } from './host/providers/qianwen-token-plan/model-catalog.ts'
import { createQianwenImageTool } from './host/providers/qianwen-token-plan/image-tool.ts'
import { createQianwenVideoTool } from './host/providers/qianwen-token-plan/video-tool.ts'
import { PROVIDER_ID as QIANWEN_PROVIDER_ID, PROVIDER_NAME as QIANWEN_PROVIDER_NAME } from './host/providers/qianwen-token-plan/types.ts'
import { CodeartsAdapter } from './host/providers/codearts/adapter.ts'
import { CodeartsAccountPool } from './host/providers/codearts/account-pool.ts'
import { CodeartsCatalogManager, catalogModelOptions as codeartsCatalogModelOptions } from './host/providers/codearts/catalog.ts'
import { CodeartsLoginManager } from './host/providers/codearts/login.ts'
import { registerCodeartsRoutes } from './host/providers/codearts/routes.ts'
import { CodeartsCredentialStore, CodeartsSettingsStore } from './host/providers/codearts/token-store.ts'
import { PROVIDER_ID as CODEARTS_PROVIDER_ID, PROVIDER_NAME as CODEARTS_PROVIDER_NAME } from './host/providers/codearts/types.ts'
import { RelayOneAccountPool } from './host/providers/relayone/account-pool.ts'
import { RelayOneAdapter } from './host/providers/relayone/adapter.ts'
import { registerRelayOneRoutes, warmRelayOneCatalogOnStartup } from './host/providers/relayone/routes.ts'
import { RelayOneCredentialStore, RelayOneSettingsStore } from './host/providers/relayone/token-store.ts'
import { RelayOneCatalogManager } from './host/providers/relayone/catalog-manager.ts'
import { relayOneModelOptions } from './host/providers/relayone/model-catalog.ts'
import { PROVIDER_ID as RELAYONE_PROVIDER_ID, PROVIDER_NAME as RELAYONE_PROVIDER_NAME } from './host/providers/relayone/types.ts'
import { createRelayOneImageTool } from './host/providers/relayone/image-tool.ts'
import { createRelayOneVideoTool } from './host/providers/relayone/video-tool.ts'
import { createGrokImageTool } from './host/providers/grok/image-tool.ts'
import { createGrokVideoTool } from './host/providers/grok/video-tool.ts'
import { WorkBuddyAutomationService } from './host/providers/workbuddy/automation.ts'
import {
  createWorkBuddyImageTool,
  createWorkBuddyVideoTool,
  createWorkBuddyWebFetchTool,
  createWorkBuddyWebSearchTool,
} from './host/providers/workbuddy/tools.ts'
import { DEFAULT_WORKBUDDY_FEATURES, type WorkBuddyFeatureSettings } from './shared/workbuddy-contracts.ts'
import { RelayOneQuotaReader } from './host/providers/relayone/quota.ts'
import { ClaudeApiAdapter } from './host/providers/claude-api/adapter.ts'
import { ClaudeApiAccountPool } from './host/providers/claude-api/account-pool.ts'
import { registerClaudeApiRoutes, warmClaudeApiCatalogOnStartup } from './host/providers/claude-api/routes.ts'
import { ClaudeApiCredentialStore, ClaudeApiSettingsStore } from './host/providers/claude-api/token-store.ts'
import { ClaudeApiCatalogManager } from './host/providers/claude-api/catalog-manager.ts'
import { ClaudeApiClientVersionResolver } from './host/providers/claude-api/client-version.ts'
import { ClaudeApiCompactionStore } from './host/providers/claude-api/compaction-store.ts'
import { claudeApiModelOptions } from './host/providers/claude-api/model-catalog.ts'
import { PROVIDER_ID as CLAUDE_API_PROVIDER_ID, PROVIDER_NAME as CLAUDE_API_PROVIDER_NAME } from './host/providers/claude-api/types.ts'
import { ChatGptApiAdapter } from './host/providers/chatgpt-api/adapter.ts'
import { ChatGptApiAccountPool } from './host/providers/chatgpt-api/account-pool.ts'
import { registerChatGptApiRoutes, warmChatGptApiCatalogOnStartup } from './host/providers/chatgpt-api/routes.ts'
import { ChatGptApiSettingsStore } from './host/providers/chatgpt-api/token-store.ts'
import { ChatGptApiCatalogManager } from './host/providers/chatgpt-api/catalog-manager.ts'
import { ChatGptApiCacheStats } from './host/providers/chatgpt-api/cache-stats.ts'
import { chatGptApiModelOptions } from './host/providers/chatgpt-api/model-catalog.ts'
import { PROVIDER_ID as CHATGPT_API_PROVIDER_ID, PROVIDER_NAME as CHATGPT_API_PROVIDER_NAME } from './host/providers/chatgpt-api/types.ts'
import { VercelTokenPassAdapter } from './host/providers/vercel-token-pass/adapter.ts'
import { VercelTokenPassCredentialStore, VercelTokenPassSettingsStore } from './host/providers/vercel-token-pass/token-store.ts'
import { VercelTokenPassCatalogManager, VERCEL_TOKEN_PASS_MODEL_CATALOG, vercelTokenPassModelOptions } from './host/providers/vercel-token-pass/model-catalog.ts'
import { registerVercelTokenPassRoutes } from './host/providers/vercel-token-pass/routes.ts'
import { VERCEL_TOKEN_PASS_PROVIDER_ID, VERCEL_TOKEN_PASS_PROVIDER_NAME } from './shared/vercel-token-pass-contracts.ts'
import { ComposioAdapter } from './host/providers/composio/adapter.ts'
import { ComposioCredentialStore, ComposioSettingsStore } from './host/providers/composio/token-store.ts'
import { ComposioAccountPool } from './host/providers/composio/account-pool.ts'
import { COMPOSIO_MODEL_CATALOG, catalogModelOptions as composioCatalogModelOptions } from './host/providers/composio/model-catalog.ts'
import { registerComposioRoutes } from './host/providers/composio/routes.ts'
import { COMPOSIO_PROVIDER_ID, COMPOSIO_PROVIDER_NAME } from './shared/composio-contracts.ts'
import { DoubaoWorkAdapter } from './host/providers/doubao-work/adapter.ts'
import { DoubaoWorkClient } from './host/providers/doubao-work/client.ts'
import { doubaoWorkText } from './host/providers/doubao-work/messages.ts'
import { DoubaoWorkAccountPool } from './host/providers/doubao-work/account-pool.ts'
import { CHECKIN_TICK_MS as DOUBAO_WORK_CHECKIN_TICK_MS, DoubaoWorkCheckinService } from './host/providers/doubao-work/checkin.ts'
import {
  DOUBAO_WORK_FALLBACK_MODELS,
  doubaoWorkModelOptions,
  parsePersistedDoubaoWorkModelEntries,
  persistedDoubaoWorkModelRecord,
  readDoubaoWorkModelMenu,
  selectDoubaoWorkCatalog,
  type DoubaoWorkModelEntry,
} from './host/providers/doubao-work/model-catalog.ts'
import { clearDoubaoWorkQuotaCache, DoubaoWorkQuotaService } from './host/providers/doubao-work/quota.ts'
import { registerDoubaoWorkRoutes } from './host/providers/doubao-work/routes.ts'
import { DoubaoWorkCredentialStore } from './host/providers/doubao-work/token-store.ts'
import {
  DOUBAO_WORK_PROVIDER_ID,
  DOUBAO_WORK_PROVIDER_NAME,
  isDoubaoWorkReasoningEffort,
  type DoubaoWorkCatalogSource,
  type DoubaoWorkSettingsDto,
  type DoubaoWorkSettingsUpdateDto,
  type DoubaoWorkStatusDto,
} from './shared/doubao-work-contracts.ts'
import { SingleKeySettingsStore } from './host/providers/_openai-chat/token-store.ts'
import { readCatalogSnapshot, writeCatalogSnapshot } from './host/common/catalog-snapshot.ts'
import { isRecord } from './host/common/json-utils.ts'

interface Volatile<T> {
  get(): T
}

/**
 * 运行期配置：`volatile()` 字段在 loader 解析后是活引用，这也是 apply 实际拿到的形状。
 * profile 里的普通值见 ConfigInput。
 */
export interface Config {
  /**
   * 进展更新总开关，默认开启。volatile 使设置保存后原地生效。
   * 字段留在核心行而非独立 loader 行：profile patch 按行 id 替换整行 config，搬走会抹掉
   * 用户已写的配置。工具、提示词与催促都挂在插件行，任何线路可用。
   */
  progressUpdates?: Volatile<boolean>
  /** 连续这么多轮有工具调用却没有进展更新时提醒一次；默认 24。 */
  progressUpdatesNudgeThreshold?: Volatile<number>
  /** 输出语言：auto 跟随对话（默认）、zh、en、ru。 */
  progressUpdatesLanguage?: Volatile<ProgressUpdateLanguage>
  advisorFeatureEnabled?: Volatile<boolean>
  advisorEnabled?: Volatile<boolean>
  advisorProvider?: Volatile<string>
  advisorModel?: Volatile<string>
  advisorReasoningEffort?: Volatile<string>
  advisorMaxTokens?: Volatile<number>
  advisorTimeoutMs?: Volatile<number>
  advisorMaxRetries?: Volatile<number>
  advisorContextTokenBudget?: Volatile<number>
  /** 单对话累计顾问 token 上限；0 不限，默认 1000000。 */
  advisorSessionTokenBudget?: Volatile<number>
  /**
   * 计划模式管线总开关，默认开启。volatile 保存后下一步生效。
   * 实现位于独立 loader 行，字段留在核心行同样是为了不抹掉 profile 中已有的键。
   */
  planModePipeline?: Volatile<boolean>
  /**
   * 调度执行守卫总开关，默认开启。只在执行期用 `ctx.tools.guard()` 拦截子代理越权与
   * sleep 空等，不碰工具声明面，因此前缀缓存零漂移。volatile 保存后下一步生效。
   */
  dispatchExecutionGuard?: Volatile<boolean>
  /** 工具失控治理：对同参重复、同族报错、不变轮询分级提醒；仅 Kimi 保留第 12 次强停。 */
  toolRunawayGuard?: Volatile<boolean>
  /** 记录回合收尾原因、输出上限和实际用量，默认开启。 */
  completionObservation?: Volatile<boolean>
  /** 检查待办与交付条件，必要时提醒补交缺失的答复；默认关闭。 */
  completionCheck?: Volatile<boolean>
  /** 询问式结尾检查（低风险可逆操作提醒直接执行，高风险或长汇报提醒使用正式提问工具），默认关闭。 */
  completionQuestionCheck?: Volatile<boolean>
  /** 允许使用机器可读阻塞类别并从展示文本移除标记，默认关闭。 */
  completionBlockerMarkers?: Volatile<boolean>
  /**
   * 四个图片/视频工具的总开关，默认开启。volatile 只允许保存；apply 只读一次，不热切换，
   * 修改后需重载插件或重启。
   */
  mediaTools?: Volatile<boolean>
  /**
   * Agent Teams 策略段缓存守卫，默认开启。该段开/关会改写 system prompt；守卫摘段并以
   * 尾部用户消息投递，使 system 段逐字节恒定。volatile 保存后下一步生效。
   */
  teamPolicyCacheGuard?: Volatile<boolean>
  /**
   * Timeline 规划段缓存守卫，默认开启。该段与任务工具描述都会随 volatile 设置变化；
   * 守卫按会话冻结正文并改为尾部投递，未安装 Timeline 时完全静默。
   */
  timelineCacheGuard?: Volatile<boolean>
  /** DeepSeek V4.1 Flash 专项优化总开关，严格按模型隔离，不影响其它线路。 */
  deepseekV41FlashOptimization?: Volatile<boolean>
  /**
   * 实验性精简思考示范，默认关闭。只改请求不写会话；未设置时沿用旧布尔开关，
   * 一旦设置（包括空数组）就完全接管。
   */
  reasoningSeedTargets?: Volatile<readonly ReasoningSeedTarget[] | undefined>
  /** 提示词注入总开关。 */
  promptInjectionEnabled?: Volatile<boolean>
  /** 用户自行填写并注入系统提示词的正文；留空不注入。 */
  promptInjectionText?: Volatile<string | undefined>
  /** 按预设 ID 排除（逗号分隔，大小写不敏感）；留空表示不排除。 */
  promptInjectionExcludePresets?: Volatile<string | undefined>
  /** 按会话 ID 排除（逗号分隔，精确匹配）；留空表示不排除。 */
  promptInjectionExcludeSessions?: Volatile<string | undefined>
  /** @deprecated 使用 `reasoningSeedTargets`；仅在新字段缺席时参与兼容。 */
  deepseekV41FlashReasoningSeed?: Volatile<boolean>
  /** @deprecated 使用 `reasoningSeedTargets`；仅在新字段缺席时参与兼容。 */
  minimaxM4ReasoningSeed?: Volatile<boolean>
  /** 已登记开源模型与特定型号画像的运行时专项优化总开关，按精确型号与线路隔离。 */
  openModelsOptimization?: Volatile<boolean>
  /** 模型状态锚沿用原配置键，供通用画像和 DeepSeek V4.1 Flash 共同读取。 */
  openModelsStateAnchor?: Volatile<OpenModelsStateAnchorSetting>
  /** 运行时脚手架模式：adaptive 按模型画像与预设自适应，full 保留全部认知增强，minimal 仅留底层硬护栏与客观度量。 */
  scaffoldingMode?: Volatile<ScaffoldingMode>
  /** 尾部客观资源仪表盘：auto 跨水位台阶或缓存异常时附带，always 每步附带，off 关闭。 */
  runtimeMeter?: Volatile<RuntimeMeterMode>
  /** 高频空轮询提醒：连续多次查询未变状态时在工具结果尾部给出客观提示。 */
  pollingLoopGuard?: Volatile<boolean>
  /** 将入库前大结果 ref:// 投影扩展到全部线路（不限于默认受控线路）。 */
  cacheWarmupAllProviders?: Volatile<boolean>
  /**
   * 结果预览总开关，默认开启。超大工具结果换成 ref:// 预览，原文由 cache_warmup_result
   * 补读；只影响之后产生的新结果。线路范围由 cacheWarmupProviders 控制。
   */
  cacheWarmup?: Volatile<boolean>
  /** 产生新结果预览的线路；默认覆盖 controlled providers，空数组全部关闭。 */
  cacheWarmupProviders?: Volatile<readonly string[]>
  /**
   * 跳过本插件线路上的自动会话标题请求（purpose: session-title），改用确定性首条消息标题，
   * 避免额外消耗；默认开启。
   */
  skipSessionTitle?: Volatile<boolean>
  /** 检索型结果投影独立开关，默认开启；与总开关共用线路范围。 */
  cacheWarmupRetrieval?: Volatile<boolean>
  /**
   * 等待缓存续热：Kimi 主会话等待子代理时每 20 分钟续热一次，防止 25 分钟缓存过期重建。
   */
  cacheWaitWarmup?: Volatile<boolean>
  idleCacheWarmup?: Volatile<boolean>
  idleCacheWarmupMaxCount?: Volatile<number>
  idleCacheWarmupMaxMinutes?: Volatile<number>
  idleCacheWarmupMinTokens?: Volatile<number>
  /** 账号缓存亲和：轮换优先选前缀缓存仍热且余额不低于 20% 的账号。 */
  cacheAffinity?: Volatile<boolean>
  kimiSpeedAffinity?: Volatile<boolean>
  /** 全部任务完成后压缩的上下文阈值；0 不限，同时门控子代理完成后的自动压缩。 */
  compactAfterTasksThreshold?: Volatile<number>
  /** 仅协同与积极模式启用回合内检查点。 */
  compactDecisionMode?: Volatile<CompactDecisionMode>
  compactOnModelRequest?: Volatile<boolean>
  /** 软水位以 DSH 的实际压力上限为分母。 */
  compactSoftRatio?: Volatile<number>
  /** 上下文过软水位且缓存即将到期时，优先在缓存失效前顺手压缩。 */
  compactBeforeCacheExpiry?: Volatile<boolean>
  /** 缓存失效或切路由重建前缀时，批量无损瘦身陈旧大工具结果并落盘 ref://。 */
  deferredBatchPruning?: Volatile<boolean>
  /** 原会话前缀缓存仍热时跳过异构模型压缩改派，避免高价冷写整段历史。 */
  compactionRouteSkipWarmCache?: Volatile<boolean>
  /** 仅在热缓存下保留早期原文，不影响常规压缩和溢出恢复。 */
  rollingCompaction?: Volatile<boolean>
  /** 部署级缓存语义覆盖；非 volatile，修改后重载插件。 */
  promptCacheOverrides?: Record<string, PromptCacheOverride>
  /** Web fetch 选择；auto 沿用代理/搜索驱动的选择，plugin 使用插件目标策略。 */
  fetchProvider?: 'auto' | 'plugin' | 'dsh'
  /** 插件 fetch 解码字符上限；DSH 工具可能再次截断。 */
  fetchMaxBodyChars?: number
  /** 插件 fetch 响应字节上限。 */
  fetchMaxResponseBytes?: number
  /**
   * 启动时把本包内置 preset 同步到 harness-home 的 preset 根目录，默认开启。
   * 只写/退役本包自己的 id，绝不碰用户自建 preset。
   */
  syncAgentPresets?: boolean
  /**
   * 子代理模型白名单是否也约束“未选模型、继承父路由”的委派；默认开启。
   */
  subagentModelAuthorization?: boolean
  /** 授权守卫识别的委派工具名，默认 subagent。 */
  subagentModelTools?: string[]
  /**
   * 始终在调用者路由上运行、因而不暴露 provider/model 的委派工具，默认
   * `['subagent_fork','spawn_teammate']`；空数组交回内建行为。
   */
  subagentModelInheritTools?: string[]
  /** session 按会话记录的名单执行；preference 也对未记录名单的会话执行当前设置。 */
  subagentModelScope?: 'session' | 'preference'
  /**
   * 推理坍塌守卫调优，默认关闭。设为对象（{} 用默认值）才启用，false 保持关闭。
   */
  reasoningCollapseGuard?: GuardOptions | false
  /** 回合无回答也无工具调用时是否续跑；缺省或 false 保持失败。 */
  noAnswerResume?: NoAnswerResumeOptions | false
  /** Codex 流空闲预算，毫秒。按传输活动计时；0 不是关闭，实际下限 1ms。 */
  codexStreamIdleTimeoutMs?: number
  /**
   * 每个线路账号池的存储位置。keyring 用平台密钥环；credentials 用 DSH 凭据库，
   * 适合没有桌面密钥环的服务器。设置卡的选择会覆盖这里的部署默认。
   */
  poolStorage?: PoolStorageMode
}

/** profile 输入形状：volatile 字段在这里是普通值，与运行期 Config 分开声明。 */
export interface ConfigInput {
  fetchProvider?: 'auto' | 'plugin' | 'dsh'
  fetchMaxBodyChars?: number
  fetchMaxResponseBytes?: number
  syncAgentPresets?: boolean
  subagentModelAuthorization?: boolean
  subagentModelTools?: string[]
  subagentModelInheritTools?: string[]
  subagentModelScope?: 'session' | 'preference'
  reasoningCollapseGuard?: GuardOptions | false
  noAnswerResume?: NoAnswerResumeOptions | false
  progressUpdates?: boolean
  progressUpdatesNudgeThreshold?: number
  progressUpdatesLanguage?: ProgressUpdateLanguage
  advisorFeatureEnabled?: boolean
  advisorEnabled?: boolean
  advisorProvider?: string
  advisorModel?: string
  advisorReasoningEffort?: string
  advisorMaxTokens?: number
  advisorTimeoutMs?: number
  advisorMaxRetries?: number
  advisorContextTokenBudget?: number
  advisorSessionTokenBudget?: number
  planModePipeline?: boolean
  dispatchExecutionGuard?: boolean
  toolRunawayGuard?: boolean
  completionObservation?: boolean
  completionCheck?: boolean
  completionQuestionCheck?: boolean
  completionBlockerMarkers?: boolean
  mediaTools?: boolean
  teamPolicyCacheGuard?: boolean
  timelineCacheGuard?: boolean
  deepseekV41FlashOptimization?: boolean
  reasoningSeedTargets?: ReasoningSeedTarget[]
  promptInjectionEnabled?: boolean
  promptInjectionText?: string
  promptInjectionExcludePresets?: string
  promptInjectionExcludeSessions?: string
  deepseekV41FlashReasoningSeed?: boolean
  minimaxM4ReasoningSeed?: boolean
  openModelsOptimization?: boolean
  openModelsStateAnchor?: OpenModelsStateAnchorSetting
  scaffoldingMode?: ScaffoldingMode
  runtimeMeter?: RuntimeMeterMode
  compactDecisionMode?: CompactDecisionMode
  compactOnModelRequest?: boolean
  pollingLoopGuard?: boolean
  cacheWarmupAllProviders?: boolean
  cacheWarmup?: boolean
  cacheWarmupProviders?: string[]
  cacheWarmupRetrieval?: boolean
  cacheWaitWarmup?: boolean
  idleCacheWarmup?: boolean
  idleCacheWarmupMaxCount?: number
  idleCacheWarmupMaxMinutes?: number
  idleCacheWarmupMinTokens?: number
  cacheAffinity?: boolean
  kimiSpeedAffinity?: boolean
  promptCacheOverrides?: Record<string, PromptCacheOverride>
  codexStreamIdleTimeoutMs?: number
  /** 号池存储后端：keyring（平台密钥环）或 credentials（DSH 凭据库，服务器推荐）。没有 auto，不可用选择照实报错。 */
  poolStorage?: PoolStorageMode
}

export const Config: z<ConfigInput, Config> = z.object({
  fetchProvider: z.union([z.const('auto'), z.const('plugin'), z.const('dsh')]).default('auto')
    .description('网页抓取通道：auto 自动选择，plugin 使用插件抓取，dsh 使用宿主默认抓取。'),
  fetchMaxBodyChars: z.number().min(1).max(Number.MAX_SAFE_INTEGER).step(1).default(DEFAULT_FETCH_MAX_BODY_CHARS)
    .description('插件抓取正文的最大字符数。'),
  fetchMaxResponseBytes: z.number().min(1).max(Number.MAX_SAFE_INTEGER).step(1).default(DEFAULT_FETCH_MAX_RESPONSE_BYTES)
    .description('插件抓取响应体的最大字节数。'),
  syncAgentPresets: z.boolean().default(true)
    .description('自动注册并同步随包提供的调度预设。'),
  subagentModelAuthorization: z.boolean().default(true)
    .description('将子代理模型白名单同时作用于继承主模型的委派调用。'),
  subagentModelTools: z.array(z.string()).default([])
    .description('额外受子代理模型白名单约束的委派工具名列表。'),
  subagentModelInheritTools: z.array(z.string()).default(DEFAULT_SUBAGENT_INHERIT_TOOLS as unknown as string[])
    .description('默认继承主模型路由、需校核白名单的委派工具名列表。'),
  subagentModelScope: z.union([z.const('session'), z.const('preference')]).default('session')
    .description('子代理白名单生效范围：session 仅按会话记录校验，preference 同时应用当前设置卡配置。'),
  reasoningCollapseGuard: z.union([z.object({}), z.const(false)]).default(false)
    .description('推理复读熔断器；传入配置对象开启，false 关闭。'),
  noAnswerResume: z.union([z.object({}), z.const(false)]).default({})
    .description('在回合无回答且无工具调用结束时自动续跑；设 false 关闭。'),
  progressUpdates: z.boolean().default(true).volatile()
    .description('允许 Agent 在执行过程中汇报阶段进展并在侧栏展示。'),
  progressUpdatesNudgeThreshold: z.number().step(1).min(1).max(50).default(PROGRESS_NUDGE_THRESHOLD).volatile()
    .description('连续工具调用达到该轮数仍未汇报进展时发出提醒。'),
  progressUpdatesLanguage: z.union([z.const('auto'), z.const('zh'), z.const('en'), z.const('ru')]).default('auto').volatile()
    .description('进展更新的输出语言：auto 跟随对话语言。'),
  advisorFeatureEnabled: z.boolean().default(true).volatile()
    .description('启用本插件的内置顾问；关闭后重载插件或重启生效。'),
  advisorEnabled: z.boolean().default(false).volatile()
    .description('新对话默认开启顾问；开启后会把对话和工具结果发给所选顾问模型。'),
  advisorProvider: z.string().default('').volatile()
    .description('新对话的默认顾问 Provider。'),
  advisorModel: z.string().default('').volatile()
    .description('新对话的默认顾问模型。'),
  advisorReasoningEffort: z.string().default('auto').volatile()
    .description('顾问模型的推理强度；auto 使用模型默认值。'),
  advisorMaxTokens: z.number().min(256).max(32768).step(1).default(4096).volatile()
    .description('顾问单次回复的最大 token 数。'),
  advisorTimeoutMs: z.number().min(1000).max(540000).step(1).default(540000).volatile()
    .description('顾问单次咨询的总超时毫秒数。'),
  advisorMaxRetries: z.number().min(0).max(3).step(1).default(1).volatile()
    .description('顾问遇到临时错误时的最大追加重试次数。'),
  advisorContextTokenBudget: z.number().min(8000).max(1000000).step(1).default(100000).volatile()
    .description('转发给顾问的对话上下文预算。'),
  advisorSessionTokenBudget: z.number().min(0).max(10000000).step(1).default(ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET).volatile()
    .description('单个对话累计可消耗的顾问 token 上限；0 表示不限制。'),
  planModePipeline: z.boolean().default(true).volatile()
    .description('允许调度模式按需进入或退出计划模式。'),
  dispatchExecutionGuard: z.boolean().default(true).volatile()
    .description('拦截子代理越权调用主控工具以及等待期间的空转睡眠命令。'),
  toolRunawayGuard: z.boolean().default(true).volatile()
    .description('检测到重复调用、连续同类错误或无变化轮询时提醒模型中止失控循环。'),
  completionObservation: z.boolean().default(true).volatile()
    .description('记录收尾原因、输出受限、用量与提醒统计，不主动续跑。'),
  completionCheck: z.boolean().default(false).volatile()
    .description('有未完成待办、交付条件或明确漏答证据时提醒补交，可能增加请求；开启时关闭 auto-continue 自治循环。'),
  completionQuestionCheck: z.boolean().default(false).volatile()
    .description('以文字反问收尾时进行提醒：低风险可逆工作提醒直接执行，高风险或长汇报仅提醒改用正式提问工具（对所有模型生效）；开启时建议关闭 auto-continue 自治循环。'),
  completionBlockerMarkers: z.boolean().default(false).volatile()
    .description('允许模型用独立行声明阻塞类别，展示时移除标记并阻止完成度提醒（对所有模型生效）。'),
  mediaTools: z.boolean().default(true).volatile()
    .description('注册插件内置的图片与视频工具（修改后需重载插件生效）。'),
  teamPolicyCacheGuard: z.boolean().default(true).volatile()
    .description('保持 Agent Teams 系统提示稳定，切换团队开关时不重建前缀缓存。'),
  timelineCacheGuard: z.boolean().default(true).volatile()
    .description('保持 Timeline 系统提示与工具描述稳定，避免中途变更使前缀缓存失效。'),
  deepseekV41FlashOptimization: z.boolean().default(true).volatile()
    .description('启用 DeepSeek V4.1 Flash 的上下文稳定性与推理防坍塌优化。'),
  promptInjectionEnabled: z.boolean().default(false).volatile()
    .description('提示词注入总开关；由主插件直接加入系统提示词。'),
  promptInjectionText: z.string().default('').volatile()
    .description('用户自行填写并注入系统提示词的正文；留空不注入。'),
  promptInjectionExcludePresets: z.string().default('').volatile()
    .description('按预设 ID 排除提示词注入（逗号分隔）；留空表示不排除。'),
  promptInjectionExcludeSessions: z.string().default('').volatile()
    .description('按会话 ID 排除提示词注入（逗号分隔）；留空表示不排除。'),
  reasoningSeedTargets: z.union([
    z.array(z.object({
      provider: z.string().min(1),
      model: z.string().min(1),
    })),
    z.const(undefined),
  ]).volatile()
    .description('实验性：选择哪些供应商模型使用精简思考示范；候选来自当前模型目录中支持示范回放的路线。新会话从头开启最稳定；中途切换会让一次缓存失效。'),
  deepseekV41FlashReasoningSeed: z.boolean().default(false).volatile()
    .description('兼容旧配置：仅在 reasoningSeedTargets 未设置时生效。'),
  minimaxM4ReasoningSeed: z.boolean().default(false).volatile()
    .description('兼容旧配置：仅在 reasoningSeedTargets 未设置时生效。'),
  openModelsOptimization: z.boolean().default(true).volatile()
    .description('为已登记的开源模型与特定型号提供运行时稳定性、执行引导与前缀缓存保护。'),
  openModelsStateAnchor: z.union([
    z.const('auto'),
    z.const('recovery'),
    z.const('full'),
    z.const('off'),
  ]).default('auto').volatile()
    .description('模型状态锚（含 DeepSeek V4.1 Flash）：auto 按型号选择；recovery 仅压缩恢复与跨水位；full 另含周期提醒；off 关闭。'),
  scaffoldingMode: z.union([
    z.const('adaptive'),
    z.const('full'),
    z.const('minimal'),
  ]).default('adaptive').volatile()
    .description('运行时脚手架模式：adaptive 按模型画像与预设自适应，full 启用全部认知增强并允许 DeepSeek V4.1 Flash 在长任务中额外请求目标摘要，minimal 保留前缀缓存与安全等底层硬护栏及客观仪表盘。'),
  runtimeMeter: z.union([
    z.const('auto'),
    z.const('always'),
    z.const('off'),
  ]).default('auto').volatile()
    .description('尾部客观资源仪表盘：auto 仅在跨水位、大输出或缓存异常时附带一行，always 每步附带，off 关闭。'),
  pollingLoopGuard: z.boolean().default(true).volatile()
    .description('检测到同一后台任务或子代理连续多次空轮询时，在工具结果尾部提示改用更长单次超时或等待完成通知。'),
  cacheWarmupAllProviders: z.boolean().default(true).volatile()
    .description('将入库前大结果预览投影扩展到全部供应线路，从源头避免大日志挤占上下文。'),
  cacheWarmup: z.boolean().default(true).volatile()
    .description(CACHE_WARMUP_SETTING_DESCRIPTION),
  cacheWarmupProviders: z.array(z.string()).default([...CONTROLLED_ROUTE_PROVIDERS]).volatile()
    .description('启用大结果预览投影的线路列表；留空数组表示全部关闭。'),
  skipSessionTitle: z.boolean().default(true).volatile()
    .description('跳过本插件线路的自动会话标题模型请求，改用首条消息作为标题。'),
  cacheWarmupRetrieval: z.boolean().default(true).volatile()
    .description(CACHE_WARMUP_RETRIEVAL_SETTING_DESCRIPTION),
  cacheWaitWarmup: z.boolean().default(true).volatile()
    .description(CACHE_WAIT_WARMUP_SETTING_DESCRIPTION),
  idleCacheWarmup: z.boolean().default(false).volatile()
    .description('空闲时按限额为 Kimi 会话续热，可能产生额外请求费用。'),
  idleCacheWarmupMaxCount: z.number().min(1).max(6).step(1)
    .default(IDLE_WARMUP_DEFAULTS.idleCacheWarmupMaxCount).volatile().description('每次空闲最多续热次数。'),
  idleCacheWarmupMaxMinutes: z.number().min(1).max(240).step(1)
    .default(IDLE_WARMUP_DEFAULTS.idleCacheWarmupMaxMinutes).volatile().description('允许续热的最长空闲分钟数。'),
  idleCacheWarmupMinTokens: z.number().min(1).max(1048576).step(1)
    .default(IDLE_WARMUP_DEFAULTS.idleCacheWarmupMinTokens).volatile().description('允许续热的最低缓存命中量。'),
  cacheAffinity: z.boolean().default(true).volatile()
    .description(CACHE_AFFINITY_SETTING_DESCRIPTION),
  kimiSpeedAffinity: z.boolean().default(true).volatile()
    .description('Kimi K3.1 Pro 新会话优先尝试历史表现较快的线路。重启后保留记录，不额外发送测速请求。'),
  compactAfterTasksThreshold: z.number().min(0).max(Number.MAX_SAFE_INTEGER).step(1)
    .default(COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT).volatile()
    .description('会话完成后上下文不足该 token 数就不压缩；0 表示不限制。'),
  compactDecisionMode: z.union([z.const('conservative'), z.const('cooperative'), z.const('aggressive')])
    .default('cooperative').volatile()
    .description('保守沿用原流程，智能协同允许在任务阶段之间申请压缩，积极更早开放申请。'),
  compactOnModelRequest: z.boolean().default(true).volatile()
    .description('关掉后，模型不能再自己申请压缩，也不会收到阶段提醒。你点的「本轮结束后压缩」和 DSH 的自动压缩照常。'),
  compactSoftRatio: z.number().min(0).max(COMPACT_SOFT_RATIO_MAX).step(0.05)
    .default(COMPACT_SOFT_RATIO_DEFAULT).volatile()
    .description('上下文占窗口达到该软水位比例时标记里程碑压缩时机（默认 0.6，设为 0 关闭比例水位）。'),
  compactBeforeCacheExpiry: z.boolean().default(true).volatile()
    .description('上下文已过软水位且前缀缓存即将到期时，优先趁缓存仍热顺手完成压缩。'),
  deferredBatchPruning: z.boolean().default(false).volatile()
    .description('仅在前缀缓存失效或切模型重建前缀时，批量将陈旧大工具结果无损转为 ref 句柄（自动排除带思考签名约束的线路）。'),
  compactionRouteSkipWarmCache: z.boolean().default(true).volatile()
    .description('原会话前缀缓存仍热时跳过异构压缩路由改派，由原模型低价读取缓存直接压缩；缓存过期后再改派。'),
  rollingCompaction: z.boolean().default(true).volatile()
    .description('支持的线路在缓存仍热时可保留部分早期原文；关闭后仍正常压缩。'),
  promptCacheOverrides: z.object({}).default({})
    .description('按线路覆盖缓存策略参数（修改后需重载插件生效）。'),
  codexStreamIdleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).step(1).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS)
    .description('Codex 流式请求空闲超时毫秒数。'),
  poolStorage: z.union([z.const('keyring'), z.const('credentials')]).default('keyring')
    .description('多账号池与单 Key 线路的凭据后端：keyring 使用系统密钥环，credentials 使用 DSH 凭据库（无桌面服务器推荐）。'),
})

type DoubaoWorkStoredSettings = DoubaoWorkSettingsDto & { selectionVersion: number }
const DOUBAO_WORK_SETTINGS_VERSION = 1
function doubaoWorkSettingsPath(): string { return join(dshHomeDir(), 'storages', 'doubao-work-settings.json') }
const DOUBAO_WORK_CATALOG_SNAPSHOT = 'doubao-work'

function defaultDoubaoWorkSettings(): DoubaoWorkStoredSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: DOUBAO_WORK_SETTINGS_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    checkin: { enabled: false },
  }
}

function parseDoubaoWorkSettings(value: unknown): DoubaoWorkStoredSettings {
  const record = isRecord(value) ? value : {}
  const enabledModelIds = Array.isArray(record.enabledModelIds)
    ? [...new Set(record.enabledModelIds
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      .map(id => id.trim()))]
    : null
  const contextWindowOverrides: Record<string, number> = {}
  if (isRecord(record.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(record.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) contextWindowOverrides[id] = raw
    }
  }
  return {
    enabled: record.enabled !== false,
    enabledModelIds,
    selectionVersion: DOUBAO_WORK_SETTINGS_VERSION,
    contextWindowOverrides,
    defaultReasoningEffort: isDoubaoWorkReasoningEffort(record.defaultReasoningEffort) ? record.defaultReasoningEffort : null,
    checkin: { enabled: isRecord(record.checkin) && record.checkin.enabled === true },
  }
}

function mergeDoubaoWorkSettings(
  current: DoubaoWorkStoredSettings,
  patch: DoubaoWorkSettingsUpdateDto,
): DoubaoWorkStoredSettings {
  const contextWindowOverrides = { ...current.contextWindowOverrides }
  if (patch.contextWindowOverrides !== undefined) {
    for (const [id, raw] of Object.entries(patch.contextWindowOverrides)) {
      if (raw === null) { delete contextWindowOverrides[id]; continue }
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) contextWindowOverrides[id] = raw
    }
  }
  return parseDoubaoWorkSettings({
    ...current,
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.enabledModelIds === undefined ? {} : { enabledModelIds: patch.enabledModelIds }),
    ...(patch.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: patch.defaultReasoningEffort }),
    ...(patch.checkin === undefined ? {} : { checkin: { ...current.checkin, ...patch.checkin } }),
    contextWindowOverrides,
    selectionVersion: DOUBAO_WORK_SETTINGS_VERSION,
  })
}

const DOUBAO_WORK_CHAT_PATH = '/chat/completion'
const DOUBAO_WORK_SCOPED_CHAT_PATH = '/chat/completions'
const DOUBAO_WORK_SCOPE_PREFIX = 'doubao-work-cookie:'

/** Keep Doubao's Cookie-scoped generation gate local to its own line adapter. */
function createDoubaoWorkFetch(diagnosticFetch: typeof fetch, limits: ReturnType<typeof readModelRequestLimits>): typeof fetch {
  const restoreFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = init ?? {}
    if (!(typeof input === 'string' || input instanceof URL) || (request.method ?? 'GET').toUpperCase() !== 'POST') {
      return diagnosticFetch(input, init)
    }
    const url = new URL(String(input))
    const headers = new Headers(request.headers)
    if (url.pathname !== DOUBAO_WORK_SCOPED_CHAT_PATH || !headers.get('x-api-key')?.startsWith(DOUBAO_WORK_SCOPE_PREFIX)) {
      return diagnosticFetch(input, init)
    }
    url.pathname = DOUBAO_WORK_CHAT_PATH
    headers.delete('x-api-key')
    return diagnosticFetch(url.toString(), { ...request, headers })
  }) as typeof fetch
  const guardedFetch = createControlledModelFetch(restoreFetch, { provider: DOUBAO_WORK_PROVIDER_ID, limits })
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = init ?? {}
    if (!(typeof input === 'string' || input instanceof URL) || (request.method ?? 'GET').toUpperCase() !== 'POST') {
      return guardedFetch(input, init)
    }
    const url = new URL(String(input))
    if (url.pathname !== DOUBAO_WORK_CHAT_PATH) return guardedFetch(input, init)
    const headers = new Headers(request.headers)
    const cookie = headers.get('cookie') ?? ''
    // The transient scope is hashed and removed before diagnostics or the network see the request.
    headers.set('x-api-key', DOUBAO_WORK_SCOPE_PREFIX + createHash('sha256').update(cookie).digest('hex'))
    url.pathname = DOUBAO_WORK_SCOPED_CHAT_PATH
    return guardedFetch(url.toString(), { ...request, headers })
  }) as typeof fetch
}

function classifyDoubaoWorkEndpoint(_url: string, pathname: string): 'chat_completions' | null {
  return pathname === '/chat/completion' || pathname === '/chat/async/chunk_stream' ? 'chat_completions' : null
}
export const inject = ['webServer', 'llm', 'attachments', 'tools', 'settings', 'loader']

export function apply(ctx: Context, pluginConfig: Config = {}): void {
  const promptCacheOverrides = parsePromptCacheOverrides(pluginConfig.promptCacheOverrides)
  const localVideoReadProviderIds = [CODEX_CHATGPT_PROVIDER_ID, CHATGPT_API_PROVIDER_ID, SUB2API_PROVIDER_ID, COMMAND_CODE_PROVIDER_ID]
  // MiniMax 的视频预算按 base64 字节计，原生附件是原始字节。
  const minimaxNativeVideoBytes = Math.floor(MINIMAX_MAX_REQUEST_VIDEO_BYTES * 3 / 4)
  // Host 语言运行时只建一次并发布到模块槽；各适配器在组句时读取，dispose 时摘除。
  const localeRuntime = new HostLocaleRuntime()
  installHostLocale(localeRuntime)
  ctx.effect(() => () => installHostLocale(undefined), 'dsh-chatgpt-subscription: host locale')
  // The composer video and local video_read tool are only offered by a route whose
  // current UI setting states that the host can read videos. Each route still owns
  // its model gate, so listing the provider here never exposes the tool broadly.
  const localVideoReadLimits = Object.fromEntries(localVideoReadProviderIds.map(provider => [provider, MAX_LOCAL_VIDEO_READ_BYTES]))
  installNativeVideoAdmission(ctx, {
    [KIMI_CODE_PROVIDER_ID]: MAX_VIDEO_FILE_BYTES,
    [MINIMAX_CODE_PROVIDER_ID]: minimaxNativeVideoBytes,
    ...localVideoReadLimits,
  }, (provider, model, signal) => ctx.llm.resolveModelInfo(provider, model, signal))
  // The DSH tool is reachable only to agents on a provider and model that can use it;
  // each request then adds or withholds the definition according to its live UI switch.
  void Promise.all([locateFfmpeg(), loadAgentToolRegistry()]).then(([tools, AgentToolRegistry]) => {
    if (tools === undefined) return
    setVideoReadAvailable(true)
    const localVideoRead = new Set(localVideoReadProviderIds)
    const servesVideo = (selection: { provider?: string; model?: string }): boolean =>
      selection.provider !== undefined && localVideoRead.has(selection.provider)
      && codexModelSupportsVideoRead(selection.model ?? '')
    offerToModels(ctx, createVideoReadTool(ctx.attachments), servesVideo, AgentToolRegistry, 'dsh-chatgpt-subscription: video_read tool')
  }).catch(() => undefined)
  void loadAgentToolRegistry().then((AgentToolRegistry) => {
    if (AgentToolRegistry === undefined) return
    // Sub2API decides audio input from the live catalog; its adapter removes this tool
    // per request unless the selected model and protocol can accept audio.
    const servesAudioRead = (selection: { provider?: string; model?: string }): boolean => {
      if (selection.provider === SUB2API_PROVIDER_ID) return true
      return (selection.provider === CODEX_CHATGPT_PROVIDER_ID || selection.provider === CHATGPT_API_PROVIDER_ID)
        && codexModelSupportsAudioInput(selection.model ?? '')
    }
    offerToModels(ctx, createAudioReadTool(ctx.attachments), servesAudioRead, AgentToolRegistry, 'dsh-chatgpt-subscription: audio_read tool')
  }).catch(() => undefined)
  // 用户音频不再直接内联，只在 agent/pre-step 注入按需读取的标签提示。
  installNativeAudioAdmission(ctx, [CODEX_CHATGPT_PROVIDER_ID, CHATGPT_API_PROVIDER_ID, SUB2API_PROVIDER_ID],
    (provider, model, signal) => ctx.llm.resolveModelInfo(provider, model, signal), { files: ctx.attachments })
  const fetchConfiguration = resolveFetchConfiguration(pluginConfig)
  // 号池存储位置：设置卡文档优先，其次 profile poolStorage；getter 让运行中的设置变更生效。
  // 凭据存储可选并通过 get 读取：旧 host 没有该服务，inject 会导致插件无法挂载。
  const poolStorageSettings = new PoolStorageSettings()
  void poolStorageSettings.hydrate().catch(() => undefined)
  configurePoolStorage({
    mode: () => poolStorageSettings.effective(pluginConfig.poolStorage),
    ready: () => poolStorageSettings.hydrate().catch(() => undefined),
    // Getter, not captured: credentials is absent from inject, and a late-mounted
    // service captured here would report no-credentials-service forever.
    credentials: () => asCredentialsSeam(ctx.get('credentials')),
    logger: ctx.logger,
  })
  const readCredentialStorage = async () => {
    await poolStorageSettings.hydrate().catch(() => undefined)
    const mode = poolStorageSettings.effective(pluginConfig.poolStorage)
    let credentialsAvailable = false
    try {
      credentialsAvailable = asCredentialsSeam(ctx.get('credentials')) !== undefined
    } catch {
      // An unavailable optional service is reported as such, not used to hide the setting.
    }
    return describePoolStorageChoice(mode, process.platform, credentialsAvailable)
  }
  ctx.effect(() => ctx.webServer.register(makeCredentialStorageRoute({
    read: readCredentialStorage,
    update: async (mode) => {
      await poolStorageSettings.update(mode)
      return readCredentialStorage()
    },
  })), 'dsh-chatgpt-subscription: credential storage setting route')
  // Newer harnesses register presets from the plugin row; older ones read the
  // harness-home copy, which remains the fallback.
  if (pluginConfig.syncAgentPresets !== false) {
    ctx.effect(
      () => {
        // A preset-specific registration failure is logged; declaration-capable hosts do
        // not read the copied tree, so the limitation stays visible.
        const installs = [
          installDispatchPreset(ctx),
          installReversePreset(ctx),
          installDirectPreset(ctx),
          installSwarmPreset(ctx),
        ]
        const install = installs.every(result => result === 'registered') ? 'registered' : 'legacy'
        return installBundledPresets(ctx, install)
      },
      'dsh-chatgpt-subscription: agent preset sync',
    )
  }

  // A surviving board belongs to a crashed run. Sweep this plugin's temp namespace
  // by file name, never recursively and never through a link.
  try {
    const swept = sweepTeamBoards()
    if (swept.removedFiles > 0 || swept.removedDirs > 0) {
      ctx.logger.info('[dsh-chatgpt-subscription] removed ' + String(swept.removedFiles)
        + ' stale team board file(s) and ' + String(swept.removedDirs) + ' empty director(ies)')
    }
  } catch (error) {
    ctx.logger.warn('[dsh-chatgpt-subscription] team board sweep skipped: ' + String(error))
  }

  // 进展更新实现在自己的 loader 行上，开关声明在这里；两行挂载顺序不定，因此先挂的一方
  // 等待另一方交付。
  attachProgressSettings(() => resolveProgressUpdatesSettings(pluginConfig))

  // 计划模式管线在 preset 行上，开关声明在这里；递交读取函数而非值，每次读 volatile 引用。
  attachPlanModePipelineSettings(() => resolvePlanModePipelineEnabled(pluginConfig))

  // 功能总开关在安装时读取一次；会话默认开关仍按 volatile 配置动态继承。
  // A saved per-session advisor selection must not trigger any extra model calls in either arm.
  if (modelTrialArm() === undefined) ctx.effect(() => installAdvisor(ctx, pluginConfig), 'dsh-chatgpt-subscription: advisor')

  const store = createPlatformTokenStore()
  const preferences = registerPreferenceStore(ctx.settings)
  ctx.effect(() => setSwarmLimitsSource(() => normalizeSwarmLimits(preferences.status())), 'dsh-chatgpt-subscription: swarm limits')
  ctx.effect(() => ctx.webServer.register(makeSwarmBoardRoute()), 'dsh-chatgpt-subscription: swarm board route')
  // 回退文档在加载路径外读取；文件落地前用出厂默认，读取失败无害。
  void preferences.hydrate().catch(() => undefined)

  const resolveSessionEffectiveTtl = (
    provider: string,
    model?: string,
    recordedTtlMs?: number,
  ): EffectiveCacheTtl => resolveEffectiveCacheTtl({
    provider,
    model,
    recordedTtlMs,
    overrides: promptCacheOverrides,
  })

  const providerCacheTtlMs = (provider: string, model?: string): number | undefined => {
    const resolved = resolveSessionEffectiveTtl(provider, model)
    return resolved.ttlMs !== undefined && resolved.ttlMs > 0 ? resolved.ttlMs : undefined
  }

  /** 主请求规模与缓存活动时间分开计算：续热只延长后者。 */
  const sessionActivity = (
    provider: string,
    sessionId: string | undefined,
    model?: string,
  ): { totalTokens?: number; ttlMs?: number; lastActiveAt?: number } => {
    if (sessionId === undefined || sessionId === '') return {}
    if (cacheWarmupModelChanged(sessionId, provider, model)) return {}
    if (provider === KIMI_CODE_PROVIDER_ID) {
      const record = sessionCacheState.read(sessionId)
      return record === undefined
        ? {}
        : { totalTokens: record.totalTokens, lastActiveAt: cacheActivityAt(record) }
    }
    const activity = promptCacheActivityStore(provider).read(sessionId)
    return activity === undefined
      ? {}
      : {
          totalTokens: activity.totalTokens,
          lastActiveAt: activity.lastActiveAt,
          ...(activity.ttlMs === undefined ? {} : { ttlMs: activity.ttlMs }),
        }
  }

  const sessionLiveness = (sessionId: string, provider: string, model?: string) => {
    const activity = sessionActivity(provider, sessionId, model)
    const reports = cacheWarmupUsageReports(sessionId, provider, model)
    const latestReport = reports.length > 0 ? reports[reports.length - 1] : undefined
    const previousReport = reports.length > 1 ? reports[reports.length - 2] : undefined
    const meterSnap = matchingRouteSample(runtimeMeterCollector?.latestSnapshot(sessionId), { provider, model })
    const ttl = resolveSessionEffectiveTtl(provider, model ?? meterSnap?.model, activity.ttlMs ?? latestReport?.cacheTtlMs)
    const lastActiveAt = activity.lastActiveAt ?? latestReport?.at ?? meterSnap?.at
    const latestPromptTokens = latestReport !== undefined
      ? latestReport.inputTokens + latestReport.cacheReadTokens
      : undefined
    return evaluateSessionCacheLiveness({
      ttl,
      lastActiveAt,
      now: Date.now(),
      latestHitRatio: latestReport !== undefined ? cacheWarmupHitRatio(latestReport) : undefined,
      previousHitRatio: previousReport !== undefined ? cacheWarmupHitRatio(previousReport) : undefined,
      latestPromptTokens,
    })
  }

  // 压缩默认用会话自身模型；预设不属于本插件，改在 llm/stream 处重路由即可覆盖所有预设，
  // 未配置目标时保持惰性。原会话缓存仍热时可跳过异构冷写，节省重算成本。
  const readCompactionTarget = (source: string) => compactionTargetFor(preferences.status(), source)
  const compactionRouteStreamScope = new AsyncLocalStorage<boolean>()
  const DIRECT_COLD_ROUTE_TTL_MS = 60_000
  const MAX_PENDING_DIRECT_COLD_ROUTES = 64
  const pendingDirectColdRoutes = new Map<string, { target: CompactionRouteTarget; expiresAt: number }>()
  let compactionRouteHandle: CompactionRouteHandle | undefined

  const prunePendingDirectColdRoutes = (now: number): void => {
    for (const [key, entry] of pendingDirectColdRoutes) {
      if (entry.expiresAt <= now) pendingDirectColdRoutes.delete(key)
    }
    while (pendingDirectColdRoutes.size >= MAX_PENDING_DIRECT_COLD_ROUTES) {
      const oldest = pendingDirectColdRoutes.keys().next().value
      if (typeof oldest !== 'string') break
      pendingDirectColdRoutes.delete(oldest)
    }
  }

  const rememberPendingDirectColdRoute = (sessionId: string | undefined, target: CompactionRouteTarget): void => {
    const now = Date.now()
    prunePendingDirectColdRoutes(now)
    const key = typeof sessionId === 'string' && sessionId !== ''
      ? `s:${sessionId}`
      : `r:${target.provider}\0${target.model}`
    pendingDirectColdRoutes.delete(key)
    pendingDirectColdRoutes.set(key, { target, expiresAt: now + DIRECT_COLD_ROUTE_TTL_MS })
  }

  const takePendingDirectColdRoute = (options: CompactionStreamOptions): CompactionRouteTarget | undefined => {
    const now = Date.now()
    const hasSession = typeof options.sessionId === 'string' && options.sessionId !== ''
    const key = hasSession
      ? `s:${options.sessionId}`
      : `r:${options.provider ?? ''}\0${options.model ?? ''}`
    const entry = pendingDirectColdRoutes.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= now) {
      pendingDirectColdRoutes.delete(key)
      return undefined
    }
    if (entry.target.provider !== options.provider || entry.target.model !== options.model) {
      return undefined
    }
    pendingDirectColdRoutes.delete(key)
    return entry.target
  }

  const wrapCompactionStreamInScope = (iterable: AsyncIterable<CompactionChunk>): AsyncIterable<CompactionChunk> => ({
    [Symbol.asyncIterator]() {
      const iterator = iterable[Symbol.asyncIterator]()
      return {
        next: () => compactionRouteStreamScope.run(true, () => iterator.next()),
        ...(iterator.return === undefined
          ? {}
          : { return: (value?: unknown) => compactionRouteStreamScope.run(true, () => iterator.return!(value)) }),
        ...(iterator.throw === undefined
          ? {}
          : { throw: (err?: unknown) => compactionRouteStreamScope.run(true, () => iterator.throw!(err)) }),
      }
    },
  })

  const resolveColdSummarizationTarget = (
    sessionId: string | undefined,
    provider: string,
    model: string,
  ): CompactionRouteTarget | null => {
    const target = readCompactionTarget(provider)
    if (target === null) return null
    if (target.provider === provider && target.model === model) return null
    // 若目标线路本身配置了不同的本地压缩目标，暂不直派，避免 A -> B -> C 二次改派。
    const chained = readCompactionTarget(target.provider)
    if (chained !== null && (chained.provider !== target.provider || chained.model !== target.model)) {
      return null
    }
    const skipWarmCache = resolveCompactionRouteSkipWarmCache(pluginConfig)
    if (skipWarmCache) {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      const state = sessionLiveness(sessionId, provider, model).state
      if (state === 'warm' || state === 'expiring') return null
    }
    rememberPendingDirectColdRoute(sessionId, target)
    return target
  }

  ctx.effect(() => {
    const llm = ctx.llm as unknown as {
      stream(options: CompactionStreamOptions): AsyncIterable<CompactionChunk>
      listModels(provider: string): Promise<readonly CompactionModelInfo[]>
    }
    const routeCtx: CompactionRouteContext = {
      on: (event, listener, options) => (ctx as unknown as CompactionRouteContext).on?.(event, listener, options),
      logger: ctx.logger,
    }
    const observeDirectColdRoute: CompactionStreamListener = (options, next) => {
      if (compactionRouteStreamScope.getStore() === true || options?.purpose !== 'compaction') {
        return next()
      }
      const target = takePendingDirectColdRoute(options)
      if (target === undefined) return next()
      return (async function* observeDirectCold() {
        let sawCleanFinish = false
        for await (const chunk of next()) {
          if (chunk?.type === 'finish') {
            const kind = chunk.reason?.kind
            sawCleanFinish = kind !== 'error' && kind !== 'aborted'
          }
          yield chunk
        }
        if (sawCleanFinish) {
          compactionRouteHandle?.noteDirectRoute(target)
        }
      })()
    }
    const offDirectCold = routeCtx.on?.('llm/stream', observeDirectColdRoute, { global: true })
    const handle = installCompactionRoute(
      routeCtx,
      {
        stream: (options) => wrapCompactionStreamInScope(compactionRouteStreamScope.run(true, () => llm.stream(options))),
        listModels: (provider) => llm.listModels(provider),
        readTarget: readCompactionTarget,
        skipWhenOriginCacheWarm: () => resolveCompactionRouteSkipWarmCache(pluginConfig),
        isOriginCacheWarm: (options) => {
          if (typeof options.provider !== 'string' || typeof options.sessionId !== 'string') return false
          const state = sessionLiveness(options.sessionId, options.provider, options.model).state
          return state === 'warm' || state === 'expiring'
        },
      },
    )
    if (handle === undefined) {
      if (typeof offDirectCold === 'function') offDirectCold()
      pendingDirectColdRoutes.clear()
      ctx.logger.warn('[dsh-chatgpt-subscription] compaction route skipped: this harness exposes no event bus')
      return () => undefined
    }
    compactionRouteHandle = handle
    return () => {
      if (compactionRouteHandle === handle) compactionRouteHandle = undefined
      if (typeof offDirectCold === 'function') offDirectCold()
      pendingDirectColdRoutes.clear()
      compactionRouteStreamScope.disable()
      handle.dispose()
    }
  }, 'dsh-chatgpt-subscription: compaction route')

  const handoff = new CompactionHandoff(() => resolveCacheWarmupSettings(pluginConfig).retrievalEnabled === true)
  ctx.effect(() => handoff.bindTaskBoundary(ctx), 'dsh-chatgpt-subscription: compaction task boundary')
  const rolling = new RollingCompaction((sessionId, provider, model) => {
    if (!resolveRollingCompaction(pluginConfig)) return undefined
    if (!resolveCompactionRouteSkipWarmCache(pluginConfig)) {
      const target = readCompactionTarget(provider)
      if (target && (target.provider !== provider || target.model !== model)) return undefined
    }
    const override = promptCacheOverrides[provider] ?? promptCacheOverrides[promptCachePolicyKey(provider)]
    return rollingCacheBudget(provider, override, sessionLiveness(sessionId, provider, model),
      cacheWarmupUsageReports(sessionId, provider, model).at(-1))
  }, (...args) => runtimeMeterCollector?.recordCompaction(...args))

  const zenCatalog = new OpenCodeZenCatalogManager()
  const flashGeneration: FlashGenerationResolver = route => resolveDeepSeekFlashGeneration(route,
    id => zenCatalog.entriesNow().find(entry => entry.id === id)?.canonicalId)

  // Non-blocking 60s cache of resolved model contextWindow & defaultMaxTokens so
  // dual-watermark math matches DSH compaction-basic's real output-reservation ceiling.
  const MODEL_LIMITS_TTL_MS = 60_000
  const MODEL_LIMITS_MAX_ENTRIES = 128
  const modelLimitsCache = new Map<string, { at: number; contextWindow?: number; reservedOutputTokens?: number }>()
  const modelLimitsInflight = new Set<string>()
  let limitsGeneration = 0
  ctx.effect(() => ctx.on('llm/adapters-updated', () => {
    limitsGeneration++
    modelLimitsCache.clear()
    modelLimitsInflight.clear()
  }), 'dsh-chatgpt-subscription: invalidate model budgets')
  const readCachedModelLimits = (
    provider: string | undefined,
    model: string | undefined,
  ): { contextWindow?: number; reservedOutputTokens?: number } | undefined => {
    if (provider === undefined || provider === '' || model === undefined || model === '') return undefined
    const key = `${provider}\0${model}`
    const now = Date.now()
    const cached = modelLimitsCache.get(key)
    if (cached !== undefined && now - cached.at < MODEL_LIMITS_TTL_MS) {
      return cached
    }
    if (!modelLimitsInflight.has(key) && typeof ctx.llm?.resolveModelInfo === 'function') {
      modelLimitsInflight.add(key)
      const generation = limitsGeneration
      void Promise.resolve().then(() => ctx.llm.resolveModelInfo(provider, model))
        .then((info) => {
          if (generation !== limitsGeneration) return
          modelLimitsCache.set(key, { at: Date.now(), ...modelLimitsOf(info) })
          if (modelLimitsCache.size > MODEL_LIMITS_MAX_ENTRIES) {
            const oldest = modelLimitsCache.keys().next().value
            if (typeof oldest === 'string') modelLimitsCache.delete(oldest)
          }
        })
        .catch(() => undefined)
        .finally(() => { if (generation === limitsGeneration) modelLimitsInflight.delete(key) })
    }
    return cached
  }

  // 只在同一路由的摘要请求里还原保留区，压缩指令始终放在末尾。
  let compactAfterTurnController: CompactAfterTurnController | undefined
  let cacheWaitPendingWork: ((sessionId: string) => boolean) | undefined
  const compactOnModelRequest = () => resolveCompactOnModelRequest(pluginConfig)
  const stepCompaction = new StepCompaction({
    mode: () => resolveCompactDecisionMode(pluginConfig),
    softRatio: () => resolveCompactSoftRatio(pluginConfig),
    blocked: id => (cacheWaitPendingWork?.(id) ?? false) || (compactAfterTurnController?.state(id).phase ?? 'off') !== 'off',
    minSafeOutputTokens: (route) => {
      const limits = readCachedModelLimits(route.provider, route.model)
      return defaultMinSafeOutputTokens(limits?.reservedOutputTokens, limits?.contextWindow)
    },
    allowNotice: (agent, route) => {
      if (!compactOnModelRequest()) return false
      const decision = resolveScaffoldingDecision({
        mode: resolveScaffoldingMode(pluginConfig), meterMode: resolveRuntimeMeterMode(pluginConfig),
        scope: agent, provider: route.provider, model: route.model,
      })
      return decision.allowRuntimeMeter && decision.allowModelCognitiveCrutches
    },
  })
  ctx.effect(() => {
    const off = subscribeRuntimeEvent(
      asRuntimeEventHost(ctx),
      'session/event',
      (session: unknown, event: unknown) => {
        if (event === null || typeof event !== 'object') return
        const evt = event as { type?: unknown; data?: unknown }
        if (evt.type !== 'compaction/end') return
        const sessionObj = session !== null && typeof session === 'object'
          ? session as { id?: unknown; header?: { id?: unknown } }
          : undefined
        const sessionId = typeof sessionObj?.id === 'string' && sessionObj.id.length > 0
          ? sessionObj.id
          : typeof sessionObj?.header?.id === 'string' && sessionObj.header.id.length > 0
            ? sessionObj.header.id
            : undefined
        if (sessionId === undefined) return
        const route = readSessionRoute(session)
        const routeKey = route.provider && route.model ? `${route.provider}/${route.model}` : undefined
        const data = evt.data !== null && typeof evt.data === 'object'
          ? evt.data as { error?: unknown }
          : undefined
        stepCompaction.noteCompactionEnd(sessionId, routeKey, data?.error !== undefined)
      },
    )
    return () => { off?.() }
  }, 'dsh-chatgpt-subscription: step compaction failure sync')
  ctx.effect(() => {
    const handle = installCompactionPrompt({
      on: (event, listener, options) => (ctx as unknown as CompactionPromptContext).on?.(event, listener, options),
      get: (name) => ctx.get(name),
      logger: ctx.logger,
    }, {
      readPrefix: request => rolling.prefixFor(request),
      readRegionTokens: request => rolling.regionTokensFor(request.sessionId),
      readHandoffNotes: (sessionId) => (
        typeof sessionId === 'string' && sessionId !== ''
          ? stepCompaction.handoffNotes(sessionId) ?? compactAfterTurnController?.handoffNotes(sessionId)
          : undefined
      ),
    })
    return () => handle?.dispose()
  }, 'dsh-chatgpt-subscription: compaction prompt')

  // 自动标题是当前线路的一次额外请求，会消耗额度。本插件线路在 llm/stream 短路，
  // 适配器不派发、零消耗，标题回退到 DSH 的确定性首条消息标题。
  ctx.effect(() => {
    const handle = installSessionTitleGuard(
      {
        on: (event, listener, options) => (ctx as unknown as SessionTitleGuardContext).on?.(event, listener, options),
      },
      {
        providers: CONTROLLED_ROUTE_PROVIDERS,
        enabled: () => readCacheWarmupConfigField(pluginConfig.skipSessionTitle) !== false,
      },
    )
    return () => handle?.dispose()
  }, 'dsh-chatgpt-subscription: session title guard')

  /**
   * 这些 host 面守卫把服务扩展到本包不拥有的 preset：原地压平一个接缝，dispose 时
   * 精确还原，且幂等。pruner 要同时查两处注册表；plan-mode 必须在官方行注册工具前安装，
   * 晚装只告警。
   */
  const deepSeekV41FlashEnabled = (): boolean => resolveDeepSeekV41FlashOptimizationEnabled(pluginConfig)
  const openModelsEnabled = (): boolean => resolveOpenModelsOptimizationEnabled(pluginConfig)
  const scaffoldingMode = () => resolveScaffoldingMode(pluginConfig)
  const stateAnchorMode = () => resolveOpenModelsStateAnchorMode(pluginConfig)
  const trial = installModelExperiment(ctx, import.meta.url, {
    mode: resolveScaffoldingMode(pluginConfig), anchor: stateAnchorMode(),
    runaway: resolveToolRunawayGuardEnabled(pluginConfig), openCache: openModelsEnabled(), flashCache: deepSeekV41FlashEnabled(),
  })
  // Protocol repair and runaway guards must not be coupled to advisory scaffolding.
  const modelExecution = (enabled: () => boolean) => trial === undefined ? enabled() : trial === 'optimized'
  const matchProtectedModelScope = (scope: unknown, modelSelection?: unknown): boolean =>
    (deepSeekV41FlashEnabled() && isDeepSeekV41FlashScope(scope, modelSelection))
    || (openModelsEnabled() && isOpenModelPrefixCacheProtected(scope, modelSelection))

  ctx.effect(() => {
    const guard = installToolResultPrunerGuard(ctx, {
      skipDeepSeekV41Flash: deepSeekV41FlashEnabled,
      skipOpenModels: openModelsEnabled,
    })
    return () => guard.dispose()
  }, 'dsh-chatgpt-subscription: tool result pruner guard')

  ctx.effect(() => {
    const guard = installPlanModeCacheGuard(ctx)
    return () => guard.dispose()
  }, 'dsh-chatgpt-subscription: plan mode cache guard')

  ctx.effect(() => {
    const guard = installPtcSdkCacheGuard(ctx, {
      matchScope: matchProtectedModelScope,
    })
    return () => guard.dispose()
  }, 'dsh-chatgpt-subscription: PTC SDK cache guard')

  ctx.effect(() => {
    const guard = installSettledJobGuard(ctx)
    return () => guard.dispose()
  }, 'dsh-chatgpt-subscription: settled job guard')

  ctx.effect(
    () => installPollingLoopGuard(ctx, {
      enabled: () => resolvePollingLoopGuardEnabled(pluginConfig),
    }),
    'dsh-chatgpt-subscription: polling loop guard',
  )

  let runtimeMeterCollector: RuntimeMeterCollector | undefined
  const anchorLimits = {
    resolveContextWindow: (agent: unknown, route: DetectedRoute) => defaultResolveContextWindow(agent)
      ?? readCachedModelLimits(route.provider, route.model)?.contextWindow,
    resolveReservedOutputTokens: (agent: unknown, route: DetectedRoute) => defaultResolveReservedOutputTokens(agent)
      ?? readCachedModelLimits(route.provider, route.model)?.reservedOutputTokens,
  }
  const pressureBudget = (agent: CompactAfterTurnAgent, provider: string, sessionId?: string) => {
    const activeModel = readScopeRoute(agent).model
    const sample = matchingRouteSample(sessionId ? runtimeMeterCollector?.latestSnapshot(sessionId) : undefined,
      { provider, model: activeModel })
    const model = activeModel ?? sample?.model
    const limits = readCachedModelLimits(provider, model)
    return {
      model,
      contextTokens: sample?.contextTokens,
      contextWindow: defaultResolveContextWindow(agent) ?? limits?.contextWindow ?? sample?.contextWindow,
      reservedOutputTokens: defaultResolveReservedOutputTokens(agent) ?? limits?.reservedOutputTokens ?? sample?.reservedOutputTokens,
      capabilityTier: resolveModelCapabilityTier(model, provider),
      ...(readPressurePolicy(agent, { provider, model }) ?? sample?.pressurePolicy),
    }
  }

  ctx.effect(() => {
    const handle = installRuntimeMeter(ctx, {
      mode: () => resolveRuntimeMeterMode(pluginConfig),
      resolveContextWindow: (agent, provider, model) =>
        defaultResolveContextWindow(agent) ?? readCachedModelLimits(provider, model)?.contextWindow,
      resolveReservedOutputTokens: (agent, provider, model) =>
        defaultResolveReservedOutputTokens(agent) ?? readCachedModelLimits(provider, model)?.reservedOutputTokens,
    })
    runtimeMeterCollector = handle.collector
    return () => {
      if (runtimeMeterCollector === handle.collector) runtimeMeterCollector = undefined
      handle.dispose()
    }
  }, 'dsh-chatgpt-subscription: runtime meter')

  // Agent Teams 策略段开关翻转会改写 system prompt；守卫摘段并改为尾部投递一次，
  // 使 system 段恒定，与计划模式守卫共用接缝且互不重叠。
  ctx.effect(() => {
    const guard = installTeamPolicyCacheGuard(ctx, {
      enabled: () => resolveTeamPolicyCacheGuardEnabled(pluginConfig),
    })
    return () => guard.dispose()
  }, 'dsh-chatgpt-subscription: team policy cache guard')

  // Timeline 把语言与写作提示词暴露为 volatile；守卫按会话冻结首次正文并改为尾部投递，
  // 未安装 timeline 时只记一条 warn。
  ctx.effect(() => {
    const guard = installTimelineCacheGuard(ctx, {
      enabled: () => resolveTimelineCacheGuardEnabled(pluginConfig),
      matchScope: matchProtectedModelScope,
    })
    return () => guard.dispose()
  }, 'dsh-chatgpt-subscription: timeline cache guard')

  // V4.1 Flash 与开源模型共用一份会话状态账本，跨模型切换时无缝继承目标、文件与待办老化。
  const stateAnchorStore = createStateAnchorSessionStore()
  ctx.effect(() => () => stateAnchorStore.clear(), 'dsh-chatgpt-subscription: state anchor store')

  // Optional same-route summarization is a separate model request, reserved for full scaffolding.
  const goalSummary = installGoalSummary(ctx, {
    enabled: () => scaffoldingMode() === 'full' && stateAnchorMode() !== 'off' && modelExecution(deepSeekV41FlashEnabled),
  })
  ctx.effect(() => () => goalSummary.dispose(), 'dsh-chatgpt-subscription: goal summary')

  // V4.1 Flash 专属运行时优化，严格按模型门控；全局 reasoningCollapseGuard 已启用时跳过
  // 内置坍塌守卫，避免叠两层监听器。
  ctx.effect(() => {
    const handle = installDeepSeekV41FlashOptimizations(ctx, {
      generationOf: flashGeneration,
      enabled: () => modelExecution(deepSeekV41FlashEnabled),
      scaffoldingMode,
      runawayEnabled: () => resolveToolRunawayGuardEnabled(pluginConfig),
      skipCollapseGuard: pluginConfig.reasoningCollapseGuard !== false,
      stateAnchorOptions: {
        mode: stateAnchorMode,
        goalSummary, sessionStore: stateAnchorStore,
        ...anchorLimits,
      },
    })
    return () => handle.dispose()
  }, 'dsh-chatgpt-subscription: DeepSeek V4.1 Flash optimizations')

  // 精简思考示范：具体路线默认关闭，按模型与线路承载能力双重门控。
  // Command Code 默认路由丢弃 V4.1 Flash 历史推理；ZDR 会转发。
  const reasoningSeedProviderAllowed = (provider: string): boolean => provider !== 'command-code'
    || resolveZeroDataRetention(undefined, commandCodePreferences.status().zeroDataRetention)
  ctx.effect(() => installDeepSeekV41FlashReasoningSeed(ctx, {
    selection: () => resolveReasoningSeedSelection(pluginConfig),
    allowProvider: reasoningSeedProviderAllowed,
  }), 'dsh-chatgpt-subscription: DeepSeek V4.1 Flash reasoning seed')

  // 只把当前安装且能承载示范回放的路线交给浏览器，避免静态清单与真实目录漂移。
  ctx.effect(() => {
    const llm = ctx.llm as unknown as ReasoningSeedCatalogReader
    const catalog = cacheReasoningSeedCatalog(llm)
    const unsubscribe = ctx.on('llm/adapters-updated', catalog.invalidate)
    const dispose = ctx.webServer.register(makeReasoningSeedRoutesRoute(catalog.reader, {
      allowProvider: reasoningSeedProviderAllowed,
      timeoutMs: REASONING_SEED_ROUTE_BUDGET_MS,
    }))
    return () => {
      unsubscribe()
      dispose()
    }
  }, 'dsh-chatgpt-subscription: reasoning seed model catalog')

  // 提示词注入由主插件直接挂载；设置每次组装提示词时重读，volatile 保存后即时生效。
  ctx.effect(() => {
    const disposeReader = setPromptInjectionSettingsReader(() => {
      const enabled = pluginConfig.promptInjectionEnabled
      const text = pluginConfig.promptInjectionText
      const excludePresets = pluginConfig.promptInjectionExcludePresets
      const excludeSessions = pluginConfig.promptInjectionExcludeSessions
      return {
        enabled: typeof enabled === 'boolean' ? enabled : enabled?.get() === true,
        text: typeof text === 'string' ? text : text?.get(),
        excludePresets: typeof excludePresets === 'string' ? excludePresets : excludePresets?.get(),
        excludeSessions: typeof excludeSessions === 'string' ? excludeSessions : excludeSessions?.get(),
      }
    })
    const disposeSection = installPromptInjection(ctx)
    return () => { disposeSection(); disposeReader() }
  }, 'dsh-chatgpt-subscription: prompt injection')

  ctx.effect(() => ctx.webServer.register(makePromptInjectionPresetsRoute({
    reader: () => promptInjectionPresetReaderOf(ctx),
  })), 'dsh-chatgpt-subscription: prompt injection preset catalog')

  // 已登记开源模型与特定型号画像（含 Kimi K3.2 Flash 等显式登记型号）的优化总成；严格按精确型号与线路
  // 门控，DeepSeek V4.1 Flash 走上方专属总成，未登记模型零改动。
  // 不默认接入后台 goalSummary，避免在本地 Ollama、限流免费或按次计费线路产生额外请求。
  ctx.effect(() => {
    const handle = installOpenModelsOptimizations(ctx, {
      enabled: () => modelExecution(openModelsEnabled),
      scaffoldingMode,
      runawayEnabled: () => resolveToolRunawayGuardEnabled(pluginConfig),
      skipCollapseGuard: pluginConfig.reasoningCollapseGuard !== false,
      stateAnchorOptions: {
        sessionStore: stateAnchorStore,
        ...anchorLimits,
        stateAnchorMode,
      },
    })
    return () => handle.dispose()
  }, 'dsh-chatgpt-subscription: open-models runtime optimizations')

  // MiniMax 专属：参数修复、PTC 直调提醒、工具失控守卫；线路判定走结构探测，
  // 不碰工具声明面。
  ctx.effect(
    () => installMinimaxRuntimeEnhancements(ctx as unknown as MinimaxRuntimeEnhancementsContext, {
      runawayEnabled: () => resolveToolRunawayGuardEnabled(pluginConfig),
    }),
    'dsh-chatgpt-subscription: MiniMax runtime enhancements',
  )

  // 共享工具失控守卫：覆盖 MiniMax 之外的全部插件线路（仅 kimi-code 保留第 12 次强停，
  // 其余线路仅按分级文案提醒），不碰工具声明面。
  ctx.effect(
    () => installKimiRepeatBreaker(ctx as unknown as KimiRepeatBreakerContext, {
      // MiniMax 使用自己更完整的官方失控配置；其它线路共享分级提醒，不继承 Kimi 强停。
      providers: CONTROLLED_ROUTE_PROVIDERS.filter(provider => provider !== 'minimax-code'),
      globalEnabled: () => resolveToolRunawayGuardEnabled(pluginConfig),
    }),
    'dsh-chatgpt-subscription: shared tool runaway guard',
  )

  // 参数流失控后的单次恢复：提示追加到失败 attempt 后并由同一 turn/step 立即重试；
  // 第二次仍失控则交还默认错误处理。
  ctx.effect(
    () => installKimiToolArgumentRecovery(ctx as unknown as KimiToolArgumentRecoveryContext),
    'dsh-chatgpt-subscription: Kimi tool argument recovery',
  )

  // 调度执行守卫：执行期拦截子代理越权与等待期 sleep 空等，只走 ctx.tools.guard()，
  // 不碰工具声明面，Kimi 前缀缓存零漂移。开关为 volatile，每次执行重读。
  ctx.effect(() => installDispatchExecutionGuard(ctx, {
    enabled: () => resolveDispatchExecutionGuardEnabled(pluginConfig),
  }), 'dsh-chatgpt-subscription: dispatch execution guard')

  // 蜂窝只读成员可能被独立挂载为 direct 预设，不继承 swarm 预设内的守卫；在主插件
  // 根作用域安装，按本进程运行中的成员会话拦截写文件工具，不影响其他代理。
  ctx.effect(() => installSwarmReadOnlyGuard(ctx), 'dsh-chatgpt-subscription: swarm read-only guard')

  // 蜂窝队列自行汇总结果；宿主若未遵守 caller 投递，或外部代理面板把所有子代理再汇总成
  // 线程摘要，这些自动消息都会在主代理收尾后额外拉起一轮。按成员归属丢弃，不碰人工输入。
  ctx.effect(() => installSwarmContinuationGuard(ctx), 'dsh-chatgpt-subscription: swarm continuation guard')

  // 调度账本：执行期防重/所有权守卫加只读查询工具；复用 dispatchExecutionGuard 开关，
  // 一次性注册，只走 ctx.tools.guard()，不碰工具声明面。
  ctx.effect(() => installDispatchLedger(ctx, {
    enabled: () => resolveDispatchExecutionGuardEnabled(pluginConfig),
    sessions: () => ctx.get('sessions') as DispatchLedgerSessions | undefined,
    // 提示词修订号取 preset 稳定序列化文本的摘要；只进工具结果与守卫校验，不进 system
    // prompt，前缀缓存零漂移。
    promptRef: promptRefDescriptor(canonicalPromptSourceText(DISPATCH_PRESET)).ref,
  }), 'dsh-chatgpt-subscription: dispatch ledger')

  const commandCodeStore = new CommandCodeCredentialStore()
  // Command Code 每把 Key 一个凭据；旧单凭据文件投影为主账号，无需迁移。
  const commandCodeAccountPool = new CommandCodeAccountPool({ store: commandCodeStore })
  const commandCodeModelSettings = new CommandCodeModelSettingsStore()
  const commandCodePreferences = registerCommandCodePreferenceStore(ctx.settings, commandCodeModelSettings)

  const kimiCodeStore = new KimiCodeCredentialStore()
  // Kimi 每个登录账号一个凭据；旧单凭据文件投影为主账号，无需迁移。
  const kimiCodeAccountPool = new KimiCodeAccountPool({ store: kimiCodeStore })
  const kimiCodeModelSettings = new KimiCodeModelSettingsStore()
  const kimiCodePreferences = registerKimiCodePreferenceStore(ctx.settings, kimiCodeModelSettings)

  let claudeApiPreferences: ClaudeApiSettingsStore | undefined
  // policies.find() 为同步调用；保留惰性同步状态（默认与 ClaudeApiSettings.serverCompaction 一致为 true）。
  const CLAUDE_API_SERVER_COMPACTION_REFRESH_MS = 2_000
  let claudeApiServerCompactionEnabled = true
  let claudeApiServerCompactionReadAt = 0
  let claudeApiServerCompactionRefreshing = false
  const refreshClaudeApiServerCompaction = (store: ClaudeApiSettingsStore | undefined = claudeApiPreferences): void => {
    if (store === undefined || claudeApiServerCompactionRefreshing) return
    claudeApiServerCompactionRefreshing = true
    claudeApiServerCompactionReadAt = Date.now()
    void store.read()
      .then((settings) => {
        if (claudeApiPreferences === store) {
          claudeApiServerCompactionEnabled = settings.serverCompaction !== false
        }
      })
      .catch(() => undefined)
      .finally(() => {
        claudeApiServerCompactionRefreshing = false
      })
  }
  const readClaudeApiServerCompactionEnabled = (): boolean => {
    if (
      claudeApiPreferences !== undefined
      && Date.now() - claudeApiServerCompactionReadAt >= CLAUDE_API_SERVER_COMPACTION_REFRESH_MS
    ) {
      refreshClaudeApiServerCompaction(claudeApiPreferences)
    }
    return claudeApiServerCompactionEnabled
  }

  const isLosslessPruner = (candidate: unknown): candidate is Pick<ToolResultPruner, 'pruneSessionLossless'> =>
    candidate !== null && typeof candidate === 'object'
    && typeof (candidate as Partial<ToolResultPruner>).pruneSessionLossless === 'function'

  const resolvePrunerForSession = (session: unknown): Pick<ToolResultPruner, 'pruneSessionLossless'> | undefined => {
    const sessionCtx = session !== null && typeof session === 'object'
      ? (session as { ctx?: unknown }).ctx
      : undefined
    const scoped = serviceOf(sessionCtx, PRUNER_SERVICE_NAME)
    if (isLosslessPruner(scoped)) return scoped
    try {
      const root = ctx.get(PRUNER_SERVICE_NAME)
      if (isLosslessPruner(root)) return root
    } catch {
      // Ignore unavailable root service lookup during teardown.
    }
    let found: Pick<ToolResultPruner, 'pruneSessionLossless'> | undefined
    scanServiceStore(ctx, PRUNER_SERVICE_NAME, (candidate) => {
      if (!found && isLosslessPruner(candidate)) {
        found = candidate
        return true
      }
      return false
    })
    return found
  }

  ctx.effect(() => {
    const guard = installCompactionPolicyGuard(ctx, {
      steps: stepCompaction,
      rolling,
      handoff,
      contextWindowFor: (model) =>
        resolvedKimiContextWindow(model, kimiCodePreferences.status().contextWindowOverrides),
      isClaudeApiServerCompactionEnabled: readClaudeApiServerCompactionEnabled,
      isRemoteCompactionRoute: (provider, model) =>
        isResponsesRemoteCompactionModel(provider, model),
      resolveColdSummarizationTarget,
      overflowLosslessPrune: async (session) => {
        const headerProvider = readSessionProvider(session)?.trim()
        const provider = headerProvider ? headerProvider : (readSessionRoute(session).provider?.trim() ?? '')
        if (provider === '' || isThinkingSignatureProtectedProvider(provider)) return
        const pruner = resolvePrunerForSession(session)
        if (pruner === undefined) return
        const refStore = getSharedRefStore()
        if (refStore === undefined) return
        await pruner.pruneSessionLossless(session as PrunerSessionLike, {
          bypassProviderSkip: true,
          refStore,
        })
      },
    })
    return () => guard.dispose()
  }, 'dsh-chatgpt-subscription: compaction policy guard')

  // MiniMax 自己维护 auth.json；本线路读取并续期该文件，不再保存第二份。
  const minimaxCodeStore = new MinimaxCodeCredentialStore()
  // 有设置 seam 时注册模型选择，否则镜像到 JSON 文件；设置卡、模型选择和请求共用
  // 同一个 store。
  const minimaxCodeModelSettings = new MinimaxCodeModelSettingsStore()
  const minimaxCodePreferences = registerMinimaxCodePreferenceStore(ctx.settings, minimaxCodeModelSettings)
  // 号池采用 MiniMax 自己的 auth.json，原地续期但从不删除，已登录桌面端的用户可
  // 直接轮换账号，无需二次登录。
  const minimaxCodeAccountPool = new MinimaxCodeAccountPool({ store: minimaxCodeStore })

  const claudeStore = new ClaudeCredentialStore()
  const claudeModelSettings = new ClaudeModelSettingsStore()
  const claudePreferences = registerClaudePreferenceStore(ctx.settings, claudeModelSettings)
  // 号池是路由表，凭据文档是镜像主账号；每次选号重读 pinned account，因为它在服务
  // 期间可能变化。
  const claudeAccountPool = new ClaudeAccountPool({
    store: claudeStore,
    preferAccountId: () => claudePreferences.status().selectedAccountId,
  })

  // GLM：浏览器 OAuth 与 adopt 产出同种凭据，国区/国际区可同池；凭据文件仅镜像主账号。
  const glmCodingPlanStore = new GlmCodingPlanCredentialStore()
  const glmCodingPlanModelSettings = new GlmCodingPlanModelSettingsStore()
  const glmCodingPlanPreferences = registerGlmCodingPlanPreferenceStore(ctx.settings, glmCodingPlanModelSettings)
  const glmCodingPlanAccountPool = new GlmCodingPlanAccountPool({
    store: glmCodingPlanStore,
    preferAccountId: () => glmCodingPlanPreferences.status().selectedAccountId ?? null,
  })

  // Step Code：区域由凭据 profile 唯一决定（去重键含区域）；凭据不过期也无刷新链，
  // refresh 钩子恒抛错是刻意的。
  const stepCodeStore = new StepCodeCredentialStore()
  const stepCodeModelSettings = new StepCodeModelSettingsStore()
  const stepCodePreferences = registerStepCodePreferenceStore(ctx.settings, stepCodeModelSettings)
  const stepCodeAccountPool = new StepCodeAccountPool({
    preferAccountId: () => stepCodePreferences.status().selectedAccountId,
  })

  // Qoder：全球区/中国站可同池，区域由凭据唯一决定（去重键含区域）。与 step-code
  // 不同，凭据会过期且可刷新，refresh 钩子是活的。
  const qoderStore = new QoderCredentialStore()
  const qoderModelSettings = new QoderModelSettingsStore()
  const qoderPreferences = registerQoderPreferenceStore(ctx.settings, qoderModelSettings)
  const qoderAccountPool = new QoderAccountPool({
    preferAccountId: () => qoderPreferences.status().selectedAccountId,
  })

  const workBuddyStore = new WorkBuddyCredentialStore()
  const workBuddyUsageLedger = new WorkBuddyUsageLedger()
  void workBuddyUsageLedger.load().catch(() => undefined)
  const workBuddyAtRestKey = new WorkBuddyAtRestKeyStore()
  void workBuddyAtRestKey.load().catch(() => null)
  const workBuddyModelSettings = new WorkBuddyModelSettingsStore()
  const workBuddyPreferences = registerWorkBuddyPreferenceStore(ctx.settings, workBuddyModelSettings)
  const workBuddyAccountPool = new WorkBuddyAccountPool({
    store: workBuddyStore,
    selection: () => {
      const current = workBuddyPreferences.status()
      return {
        selectedAccountId: current.selectedAccountId,
        hiddenAccountIds: current.hiddenAccountIds,
        modelRules: current.modelRules,
        preferExpiringCredits: current.preferExpiringCredits,
      }
    },
  })

  const readSubagentRoutingOverrides = () => {
    const current = preferences.status()
    const defaultAllowedModels = current.subagentDefaultModels ?? []
    const byMainModel = current.subagentModelsByMainModel ?? {}
    const roleModels = current.subagentRoleModels ?? {}
    const allowParentForkByMainModel = current.subagentAllowParentForkByMainModel ?? {}
    return {
      ...defaultAllowedModels.length > 0 ? { defaultAllowedModels } : {},
      ...Object.keys(byMainModel).length > 0 ? { byMainModel } : {},
      ...Object.keys(roleModels).length > 0 ? { roleModels } : {},
      ...current.subagentDefaultAllowParentFork === true ? { defaultAllowParentFork: true } : {},
      ...Object.keys(allowParentForkByMainModel).length > 0 ? { allowParentForkByMainModel } : {},
    }
  }
  const delegationToolNames = normalizeDelegationToolNames(pluginConfig.subagentModelTools)
  const delegationInheritNames = normalizeInheritToolNames(pluginConfig.subagentModelInheritTools)
  if (pluginConfig.subagentModelAuthorization !== false) {
    ctx.inject(['sessions'], scoped => {
      const sessions = scoped.get('sessions') as SessionsResolver | undefined
      if (sessions === undefined) return
      scoped.effect(() => {
        // A tools service without the guard extension keeps built-in delegation instead of
        // failing plugin load.
        if (typeof scoped.tools?.guard !== 'function') return () => undefined
        return installSubagentModelAuthorization(scoped, sessions, {
          toolNames: delegationToolNames,
          inheritToolNames: delegationInheritNames,
          scope: pluginConfig.subagentModelScope ?? 'session',
          routingOverrides: readSubagentRoutingOverrides,
        })
      }, 'dsh-chatgpt-subscription: subagent model authorization')
    })
  }

  /**
   * Stop degenerate reasoning repetition before it burns the output budget, then
   * resume on a fresh step. Inert without an event bus; default false leaves all
   * install, queue and per-turn bookkeeping unwired until opted in.
   */
  if (pluginConfig.reasoningCollapseGuard !== false) {
    const guardOptions: GuardOptions = pluginConfig.reasoningCollapseGuard ?? {}
    ctx.effect(() => {
      const dispose = installReasoningCollapseGuard(ctx as unknown as ReasoningCollapseContext, guardOptions)
      if (dispose === undefined) {
        ctx.logger.warn('[dsh-chatgpt-subscription] reasoning-collapse guard skipped: this harness exposes no event bus')
        return () => undefined
      }
      return dispose
    }, 'dsh-chatgpt-subscription: reasoning collapse guard')
  }

  /**
   * An answerless turn is honest but unfinished; the harness cannot continue it.
   * The hook steers one continuation once the Agent is idle. Enabled by default;
   * set `noAnswerResume: false` to skip installation.
   */
  if (pluginConfig.noAnswerResume !== false) {
    const resumeOptions: NoAnswerResumeOptions = pluginConfig.noAnswerResume ?? {}
    ctx.effect(() => {
      const dispose = installNoAnswerResume(ctx as unknown as NoAnswerResumeContext, resumeOptions)
      if (dispose === undefined) {
        ctx.logger.warn('[dsh-chatgpt-subscription] no-answer resume skipped: this harness exposes no event bus')
        return () => undefined
      }
      return dispose
    }, 'dsh-chatgpt-subscription: no-answer resume')
  }

  let sharedRefStore: ResultReferenceStore | undefined
  const getSharedRefStore = (): ResultReferenceStore | undefined => {
    if (sharedRefStore !== undefined) return sharedRefStore
    try {
      const construct = FileResultReferenceStore as unknown as new () => ResultReferenceStore
      sharedRefStore = new construct()
      void sharedRefStore.maintain?.().catch(() => undefined)
    } catch {
      return undefined
    }
    return sharedRefStore
  }

  ctx.effect(() => {
    const offDeleted = typeof (ctx as { on?: unknown }).on === 'function'
      ? (ctx as unknown as { on(event: string, listener: (payload: unknown) => void): unknown }).on('workspace/session-deleted', (payload: unknown) => {
          if (payload === null || typeof payload !== 'object') return
          const sessionIds = (payload as { sessionIds?: unknown }).sessionIds
          if (!Array.isArray(sessionIds)) return
          const validIds = sessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
          if (validIds.length === 0) return
          for (const id of validIds) {
            stateAnchorStore.deleteSession(id)
            goalSummary.deleteSession(id)
            clearCacheWarmupUsage(id)
          }
          const store = sharedRefStore
          if (typeof store?.purgeSession === 'function') {
            void tryRunFiberTask(ctx, async () => {
              for (const id of validIds) {
                await store.purgeSession!(id).catch(() => undefined)
              }
            })
          }
        })
      : undefined
    return () => {
      if (typeof offDeleted === 'function') offDeleted()
    }
  }, 'dsh-chatgpt-subscription: session deleted cleanup')

  // 受控线路共用同一套按意图和结果形状判定的无损预览。
  // 没有安装期开关：volatile 值在 apply 时不是最终值，每次投影由 projectDecision
  // 重读，关闭是逐次判断。
  ctx.effect(() => installCacheWarmup(ctx as unknown as CacheWarmupContext, {
    // 函数而非快照：设置卡保存后就地生效，不重挂插件行。
    settings: () => resolveCacheWarmupSettings(pluginConfig),
    store: getSharedRefStore,
    observeTool: (exec, result, decision) => handoff.evidence.record(exec, result, decision),
    cacheTtlMs: providerCacheTtlMs,
    admitRoute: route =>
      resolveCacheWarmupAllProviders(pluginConfig)
      || (deepSeekV41FlashEnabled() && isDeepSeekV41Flash(route.model, route.provider))
      || (openModelsEnabled() && isOpenModelCacheWarmupProtected(route.model, route.provider)),
    compactOnModelRequest,
    onCheckpoint: input => {
      if (input.timing === 'next_safe_step') return stepCompaction.checkpoint(input)
      const { sessionId, arm, handoffNotes } = input
      if (compactAfterTurnController === undefined) return undefined
      const next = compactAfterTurnController.setArmed(sessionId, arm, handoffNotes)
      return {
        armed: next.phase === 'armed',
        ...(next.handoffNotes === undefined ? {} : { handoffNotes: next.handoffNotes }),
      }
    },
    durableHint: (sessionId, provider) => {
      if (provider !== undefined && provider !== KIMI_CODE_PROVIDER_ID) return undefined
      const record = sessionCacheState.read(sessionId)
      return record && kimiWarmupHint(record)
    },
  }), 'dsh-chatgpt-subscription: cache warmup')

  // 缓存失效窗口的批量延迟无损瘦身：默认关闭，仅在缓存过期或切路由重建前缀时批量把
  // 陈旧超大工具结果落盘为 ref:// 句柄，并严格排除 Claude 等思考签名约束线路。
  ctx.effect(() => installDeferredBatchPruner(ctx as unknown as DeferredBatchPrunerContext, {
    enabled: () => resolveDeferredBatchPruning(pluginConfig),
    getSession: (sessionId) => {
      const sessions = ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      try {
        return sessions?.get?.(sessionId) as PrunerSessionLike | undefined
      } catch {
        return undefined
      }
    },
    getPruner: () => {
      try {
        const svc = ctx.get(PRUNER_SERVICE_NAME) as Partial<ToolResultPruner> | undefined
        return typeof svc?.pruneSessionLossless === 'function'
          ? svc as Pick<ToolResultPruner, 'pruneSessionLossless'>
          : undefined
      } catch {
        return undefined
      }
    },
    getRefStore: getSharedRefStore,
    cacheTtlMs: providerCacheTtlMs,
    resolveEffectiveTtl: (provider, model) => resolveSessionEffectiveTtl(provider, model),
    lastActiveAt: (sessionId, provider, model) => sessionActivity(provider, sessionId, model).lastActiveAt
      ?? matchingRouteSample(runtimeMeterCollector?.latestSnapshot(sessionId), { provider, model })?.at,
  }), 'dsh-chatgpt-subscription: deferred batch pruner')

  // Parent waiting is separate from provider cache lifetime: watch turn/delegation
  // events, never deadline a child, and warm every 20 minutes while children run.
  let claudeAdapter: ClaudeAdapter | undefined
  // 续热控制器回答“还有委托在跑吗”，压缩控制器接住“批次刚清空”；两个安装块互相引用，
  // 先声明后接线。
  let requestTaskComplete: ((sessionId: string) => void) | undefined

  /** 该线路自动续热使用的缓存档；无续热时 undefined。 */
  const keepaliveTierMs = (provider: string): number | undefined => {
    try {
      const override = promptCacheOverrides[provider] ?? promptCacheOverrides[promptCachePolicyKey(provider)]
      const policy = promptCachePolicyOf(provider, override)
      return policy.waitWarmup ? policy.ttlMs : undefined
    } catch {
      return undefined
    }
  }

  /** 实际请求缓存档：先看记录，再看线路设置；订阅线默认 1 小时档，API 线默认 5 分钟档。 */
  const mainTierMs = async (provider: string, sessionId: string | undefined, model?: string): Promise<number | undefined> => {
    const recorded = sessionActivity(provider, sessionId, model).ttlMs
    if (recorded !== undefined) return recorded
    if (provider === CLAUDE_PROVIDER_ID || provider === 'claude') {
      return claudePreferences.status().cacheTtl === '5m' ? 5 * 60_000 : 60 * 60_000
    }
    if (provider === CLAUDE_API_PROVIDER_ID) {
      return (await claudeApiPreferences?.read())?.cacheTtl === '1h' ? 60 * 60_000 : 5 * 60_000
    }
    return undefined
  }

  const autoCompactAfterTasksOf = async (provider: string): Promise<boolean> => {
    if (provider === KIMI_CODE_PROVIDER_ID) return kimiCodePreferences.status().autoCompactAfterTasks === true
    if (provider === CLAUDE_PROVIDER_ID || provider === 'claude') return claudePreferences.status().autoCompactAfterTasks === true
    if (provider === CLAUDE_API_PROVIDER_ID) return (await claudeApiPreferences?.read())?.autoCompactAfterTasks === true
    return false
  }

  let idleWarmup: KimiIdleWarmup | undefined
  let idleAdapter: KimiCodeAdapter | undefined
  let refreshCacheWaitExternalWork: ((sessionId: string) => void) | undefined
  ctx.effect(() => {
    const host = ctx as unknown as KimiCacheWaitContext
    // A swarm queue survives between dependency waves, when the host may briefly report
    // no active child. The queue itself remains authoritative delegated work until it drains.
    const swarmQueueActive = (sessionId: string): boolean => swarmRegistry().controllers.has(sessionId)
    idleWarmup = new KimiIdleWarmup({
      timer: defaultTimer(), agents: agentRegistry(host), work: createCacheWaitWorkReader(host, swarmQueueActive),
      policy: () => ({
        enabled: pluginConfig.idleCacheWarmup?.get() === true,
        ttlMs: keepaliveTierMs(KIMI_CODE_PROVIDER_ID),
        maxCount: pluginConfig.idleCacheWarmupMaxCount?.get() ?? IDLE_WARMUP_DEFAULTS.idleCacheWarmupMaxCount,
        maxMinutes: pluginConfig.idleCacheWarmupMaxMinutes?.get() ?? IDLE_WARMUP_DEFAULTS.idleCacheWarmupMaxMinutes,
        minTokens: pluginConfig.idleCacheWarmupMinTokens?.get() ?? IDLE_WARMUP_DEFAULTS.idleCacheWarmupMinTokens,
      }),
      report: (id, reason, nextAt) => sessionCacheState.noteIdleWarmupStatus(id, reason, nextAt),
      onWarmed: (id, accountId, success) => sessionCacheState.noteIdleWarmupSuccess(id, accountId, success),
      send: async (...args) => await idleAdapter?.sendIdleWarmup(...args) ?? 'failed',
    })
    const dispose = installKimiCacheWait(host, {
      idle: idleWarmup,
      warmup: () => resolveCacheWaitWarmupEnabled(pluginConfig, process.env),
      overrides: promptCacheOverrides,
      activity: (sessionId, provider = KIMI_CODE_PROVIDER_ID, model) => {
        const direct = sessionActivity(provider, sessionId, model)
        if (direct.lastActiveAt !== undefined) {
          return {
            lastActiveAt: direct.lastActiveAt,
            ...(direct.totalTokens === undefined ? {} : { totalTokens: direct.totalTokens }),
            ...(direct.ttlMs === undefined ? {} : { ttlMs: direct.ttlMs }),
          }
        }
        const reports = cacheWarmupUsageReports(sessionId, provider, model)
        const latest = reports.length > 0 ? reports[reports.length - 1] : undefined
        if (latest !== undefined) {
          return {
            lastActiveAt: latest.at,
            totalTokens: latest.totalTokens,
            ...(latest.cacheTtlMs === undefined ? {} : { ttlMs: latest.cacheTtlMs }),
          }
        }
        const meterSnap = matchingRouteSample(runtimeMeterCollector?.latestSnapshot(sessionId), { provider, model })
        if (meterSnap === undefined) return undefined
        return {
          lastActiveAt: meterSnap.at,
          ...(meterSnap.contextTokens === undefined ? {} : { totalTokens: meterSnap.contextTokens }),
        }
      },
      resolveFallbackWaitPolicy: (session, provider, model) => {
        const recordedTtlMs = sessionActivity(provider, session.id, model).ttlMs
          ?? (() => {
            const reports = cacheWarmupUsageReports(session.id, provider, model)
            return reports.length > 0 ? reports[reports.length - 1]?.cacheTtlMs : undefined
          })()
        const effective = resolveSessionEffectiveTtl(provider, model, recordedTtlMs)
        if (effective.infinite === true || effective.ttlMs === undefined || effective.ttlMs <= 5 * 60_000) {
          return undefined
        }
        // MiniMax 30m routes warm at 20m; other long-TTL routes (OpenAI 30m/1h, Gemini 1h, Kimi 25m, etc.)
        // use the standard `ttlMs - 5m` margin.
        const isMiniMax30m = effective.ttlMs === 30 * 60_000 && (
          provider === 'minimax' || (typeof model === 'string' && model.toLowerCase().includes('minimax'))
        )
        return {
          ttlMs: effective.ttlMs,
          ...(isMiniMax30m ? { warmupMs: 20 * 60_000 } : {}),
          waitJobs: true,
        }
      },
      keepalive: async (sessionId, provider) => {
        if (provider !== 'claude' && provider !== 'claude-subscription') return false
        return await claudeAdapter?.tryCacheTouch(sessionId) ?? false
      },
      onController: (controller) => {
        cacheWaitPendingWork = (sessionId) => controller.pendingWork(sessionId)
        refreshCacheWaitExternalWork = (sessionId) => { controller.refreshExternalWork(sessionId) }
      },
      externalWork: swarmQueueActive,
      onWorkSettled: (sessionId) => { requestTaskComplete?.(sessionId) },
    })
    if (dispose === undefined) {
      ctx.logger.warn('[dsh-chatgpt-subscription] Kimi cache wait skipped: this harness exposes no event bus')
      return () => undefined
    }
    const releaseRunSettled = setSwarmRunSettledSource((sessionId) => { refreshCacheWaitExternalWork?.(sessionId) })
    return () => {
      releaseRunSettled()
      refreshCacheWaitExternalWork = undefined
      dispose()
    }
  }, 'dsh-chatgpt-subscription: Kimi cache wait')

  // One-shot compact when this turn ends. The controller uses the agent-scoped
  // /compact command because preset realms differ; root engines are an optional
  // compatibility fallback, so compaction is not declared in inject.
  let compactionEngine: unknown
  ctx.inject(['compaction'], scoped => {
    compactionEngine = scoped.get('compaction')
    scoped.effect(() => () => { compactionEngine = undefined }, 'dsh-chatgpt-subscription: compaction engine')
  })
  ctx.effect(() => {
    const dispose = installCompactAfterTurn(ctx as unknown as CompactAfterTurnHost, {
      engine: () => compactionEngine,
      pendingInput: (agent) => {
        try {
          const projections = ctx.get('sessionProjections') as { stateOf?(target: unknown, key: string): unknown } | undefined
          const inbox = projections?.stateOf?.(agent.session, 'inbox')
          if (!inbox || typeof inbox !== 'object') return false
          const nextStep = (inbox as { nextStep?: unknown }).nextStep
          const nextTurn = (inbox as { nextTurn?: unknown }).nextTurn
          return (Array.isArray(nextStep) && nextStep.length > 0) || (Array.isArray(nextTurn) && nextTurn.length > 0)
        } catch { return false }
      },
      autoCompact: async (agent) => {
        const sessionId = agent.session?.id
        const provider = resolveCompactAgentProvider(agent)
        const delegated = isDelegatedCaller(agent, ctx)
          || (typeof sessionId === 'string' && isDelegatedSession(sessionId, ctx))
        const threshold = resolveCompactThreshold(pluginConfig)
        const activity = typeof sessionId === 'string' && provider !== undefined
          ? sessionActivity(provider, sessionId, readScopeRoute(agent).model)
          : {}
        const contextTokens = activity.totalTokens
        if (delegated) {
          // 子代理沿用各自线路开关；未到阈值仍不压缩。
          if (provider === CLAUDE_PROVIDER_ID || provider === 'claude' || provider === 'claude-subscription') {
            return claudePreferences.status().autoCompactSubagents && !belowThreshold(threshold, contextTokens)
          }
          if (provider === CLAUDE_API_PROVIDER_ID) {
            const settings = await claudeApiPreferences?.read()
            return settings?.autoCompactSubagents === true && !belowThreshold(threshold, contextTokens)
          }
          return false
        }
        // 主对话不再在回合刚结束时强行压缩，交给下方闲置临期看门狗（idleExpiryPolicy）。
        return false
      },
      idleExpiryPolicy: async (agent) => {
        const sessionId = agent.session?.id
        const provider = resolveCompactAgentProvider(agent)
        if (provider === undefined || typeof sessionId !== 'string' || sessionId === '') {
          return { kind: 'none' }
        }
        const delegated = isDelegatedCaller(agent, ctx) || isDelegatedSession(sessionId, ctx)
        if (delegated) return { kind: 'none' }
        const budget = pressureBudget(agent, provider, sessionId)
        const activity = sessionActivity(provider, sessionId, budget.model)
        const liveness = sessionLiveness(sessionId, provider, budget.model)
        return planIdleExpiryCompaction({
          enabled: resolveCompactBeforeCacheExpiry(pluginConfig),
          pendingWork: cacheWaitPendingWork?.(sessionId) ?? false,
          unfinishedWork: handoff.evidence.inProgress(agent.session),
          ...budget,
          minSafeOutputTokens: defaultMinSafeOutputTokens(budget.reservedOutputTokens, budget.contextWindow),
          maxSoftTokens: defaultMaxSoftTokens(budget.contextWindow, budget.capabilityTier),
          contextTokens: activity.totalTokens ?? budget.contextTokens,
          softRatio: resolveCompactSoftRatio(pluginConfig),
          fixedThreshold: resolveCompactThreshold(pluginConfig),
          cacheTtlMs: liveness.effectiveTtlMs,
          cacheRemainingMs: liveness.remainingMs,
          cacheAlive: liveness.state === 'warm' || liveness.state === 'expiring',
        })
      },
      taskPolicy: async (agent): Promise<ArmedTaskFacts | undefined> => {
        const sessionId = agent.session?.id
        const provider = resolveCompactAgentProvider(agent)
        if (provider === undefined) return undefined
        const delegated = isDelegatedCaller(agent, ctx)
          || (typeof sessionId === 'string' && isDelegatedSession(sessionId, ctx))
        if (delegated) return { enabled: false, pendingWork: false, eligible: true }
        if (!(await autoCompactAfterTasksOf(provider))) {
          return { enabled: false, pendingWork: false, eligible: true }
        }
        // 5 分钟档没有续热窗口，回到一次性开关原本的时点。
        const writtenTtlMs = await mainTierMs(provider, typeof sessionId === 'string' ? sessionId : undefined, readScopeRoute(agent).model)
        const keepaliveTtlMs = keepaliveTierMs(provider)
        if (writtenTtlMs !== undefined && keepaliveTtlMs !== undefined && writtenTtlMs !== keepaliveTtlMs) {
          return { enabled: false, pendingWork: false, eligible: true }
        }
        const threshold = resolveCompactThreshold(pluginConfig)
        const budget = pressureBudget(agent, provider, typeof sessionId === 'string' ? sessionId : undefined)
        const contextTokens = typeof sessionId === 'string'
          ? sessionActivity(provider, sessionId, budget.model).totalTokens
          : undefined
        const softRatio = resolveCompactSoftRatio(pluginConfig)
        let eligible = !belowThreshold(threshold, contextTokens)
        if (eligible && threshold === 0 && softRatio > 0 && budget.contextWindow !== undefined && contextTokens !== undefined) {
          const watermark = evaluateCompactionWatermarks({
            ...budget,
            minSafeOutputTokens: defaultMinSafeOutputTokens(budget.reservedOutputTokens, budget.contextWindow),
            maxSoftTokens: defaultMaxSoftTokens(budget.contextWindow, budget.capabilityTier),
            contextTokens,
            softRatio,
            compactBeforeCacheExpiry: resolveCompactBeforeCacheExpiry(pluginConfig),
          })
          eligible = watermark.shouldCompactAtMilestone
        }
        return {
          enabled: true,
          pendingWork: typeof sessionId === 'string' && (cacheWaitPendingWork?.(sessionId) ?? false),
          eligible,
        }
      },
      onController: (controller) => {
        compactAfterTurnController = controller
        requestTaskComplete = (sessionId) => controller.requestTaskComplete(sessionId)
      },
    })
    if (dispose === undefined) {
      ctx.logger.warn('[dsh-chatgpt-subscription] compact-after-turn skipped: this harness exposes no event bus')
      return () => undefined
    }
    return () => {
      compactAfterTurnController = undefined
      dispose()
    }
  }, 'dsh-chatgpt-subscription: compact after turn')

  ctx.effect(() => {
    const listSessions = () => {
      const sessions = ctx.get('sessions') as { list?: () => readonly unknown[] } | undefined
      try {
        const listed = sessions?.list?.()
        return Array.isArray(listed) ? listed as never[] : []
      } catch {
        return []
      }
    }
    const getSession = (sessionId: string) => {
      const sessions = ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      try {
        return sessions?.get?.(sessionId) as never
      } catch {
        return undefined
      }
    }
    return ctx.webServer.register(makeContextBreakdownRoute({
      llm: ctx.llm,
      listSessions,
      getSession,
      meterCollector: () => runtimeMeterCollector,
      compactController: () => compactAfterTurnController,
      resolveModelLimits: (provider, model) => readCachedModelLimits(provider, model),
      softRatio: () => resolveCompactSoftRatio(pluginConfig),
      compactBeforeCacheExpiry: () => resolveCompactBeforeCacheExpiry(pluginConfig),
      cacheTtlMs: providerCacheTtlMs,
    }))
  }, 'dsh-chatgpt-subscription: context breakdown route')

  ctx.effect(() => installTurnSettlement(ctx, {
    enabled: () => pluginConfig.completionObservation?.get() !== false,
    observeAuxiliary: observeShortFlashPrompts(flashGeneration, purpose => {
      if (deepSeekV41FlashEnabled()) ctx.logger.info?.(`DeepSeek Flash 1214: near-empty system prompt on ${purpose}; check for opening anomalies.`)
    }),
    completionCheck: () => pluginConfig.completionCheck?.get() === true,
    questionCheck: () => pluginConfig.completionQuestionCheck?.get() === true,
    markersEnabled: () => pluginConfig.completionBlockerMarkers?.get() === true,
    allowSteering: (session) => resolveScaffoldingDecision({
      mode: resolveScaffoldingMode(pluginConfig),
      meterMode: resolveRuntimeMeterMode(pluginConfig),
      scope: { session, ctx },
    }).allowTurnSettlementSteering,
    pendingWork: sessionId => cacheWaitPendingWork?.(sessionId) ?? false,
    logger: ctx.logger,
  }), 'dsh-chatgpt-subscription: turn settlement')

  // Read-only relay diagnostic: durable events plus live Agent snapshot answer what
  // the parent did with the child's completion. Metadata only, one log file.
  const probeEnvFile = relayProbeEnvFile()
  if (relayProbeEnabled(process.env, { envFile: probeEnvFile })) {
    const probePath = relayProbeLogPath(process.env, { envFile: probeEnvFile })
    ctx.effect(() => {
      ctx.logger.info(`[dsh-chatgpt-subscription] relay probe writing to ${probePath}`)
      return installRelayProbe(ctx as unknown as RelayProbeContext, {
        sink: createFileRelayProbeSink({ path: probePath }),
        path: probePath,
      })
    }, 'dsh-chatgpt-subscription: relay probe')
  }

  ctx.effect(() => {
    const proxyManager = new ProxyManager({
      getPreferences: () => preferences.status(),
      logger: ctx.logger,
    })
    // One proxy chain per line, so lines can sit behind different proxies; the cached
    // wrapper keeps a stable object identity.
    const lineProxyFetches = new Map<string, ReturnType<ProxyManager['createFetch']>>()
    const proxyFetchFor = (line: string): ReturnType<ProxyManager['createFetch']> => {
      let fetchForLine = lineProxyFetches.get(line)
      if (fetchForLine === undefined) {
        // Kimi and Sub2API first-chunk budgets outlast undici's 300 s default header and
        // body deadlines; raise both transport limits above the app window so it settles first.
        const transportHeadersTimeoutMs = line === 'kimi-code'
          ? KIMI_CODE_TRANSPORT_HEADERS_TIMEOUT_MS
          : line === 'sub2api' ? SUB2API_TRANSPORT_HEADERS_TIMEOUT_MS : undefined
        const transportBodyTimeoutMs = line === 'kimi-code'
          ? KIMI_CODE_TRANSPORT_HEADERS_TIMEOUT_MS
          : line === 'sub2api' ? SUB2API_TRANSPORT_BODY_TIMEOUT_MS : undefined
        fetchForLine = proxyManager.createFetch({
          line,
          ...(transportHeadersTimeoutMs === undefined ? {} : { headersTimeoutMs: transportHeadersTimeoutMs }),
          ...(transportBodyTimeoutMs === undefined ? {} : { bodyTimeoutMs: transportBodyTimeoutMs }),
          // Cloudflare and local proxies can reset h2 with NGHTTP2_PROTOCOL_ERROR; HTTP/1.1
          // is accepted by every hop.
          ...(line === 'opendesign' ? { allowH2: false } : {}),
        })
        lineProxyFetches.set(line, fetchForLine)
      }
      return fetchForLine
    }
    // Plugin-owned requests with no line (web fetch, search, update check, media)
    // follow the ChatGPT line and its proxy.
    const proxyFetch = proxyFetchFor('codex-chatgpt')
    const providerLimits = readModelRequestLimits()
    // Opt-in diagnosis only: three separate waits for slow-first-token reports.
    const providerTiming = process.env.DSH_PROVIDER_TIMING === '1'
      ? (record: unknown): void => ctx.logger.info('[provider-timing] ' + JSON.stringify(record))
      : undefined
    const baseFetchFor = (provider: ControlledProvider) => proxyFetchFor(provider === 'claude' ? 'claude-subscription' : provider)
    const modelFetch = Object.fromEntries(CONTROLLED_PROVIDERS.map(provider => {
      const doubaoWork = provider === DOUBAO_WORK_PROVIDER_ID
      const diagnosticFetch = createDiagnosticFetch(baseFetchFor(provider), {
        provider,
        onRecord: record => ctx.logger.info('[provider-diagnostics] ' + JSON.stringify(record)),
        ...(doubaoWork ? { classifyEndpoint: classifyDoubaoWorkEndpoint } : {}),
      })
      return [
        provider,
        doubaoWork
          ? createDoubaoWorkFetch(diagnosticFetch, providerLimits)
          : createControlledModelFetch(diagnosticFetch, { provider, limits: providerLimits }),
      ]
    })) as Record<ControlledProvider, typeof fetch>
    const disposeCommandCodeRoutes = registerCommandCodeRoutes(
      ctx,
      commandCodeStore,
      commandCodeModelSettings,
      commandCodePreferences,
      {
        fetchFn: proxyFetchFor('command-code'),
        serving: () => commandCodeClaim.serving(),
        conflict: () => commandCodeClaim.conflict(),
      },
      commandCodeAccountPool,
    )
    const commandCodeAdapter = new CommandCodeAdapter(
      commandCodeStore,
      commandCodeModelSettings,
      commandCodePreferences,
      { fetchFn: modelFetch['command-code'], attachments: ctx.attachments },
      commandCodeAccountPool,
    )

    // Ollama: API-key accounts rotated through the shared pool kernel.
    const ollamaStore = new OllamaCredentialStore()
    const ollamaModelSettings = new OllamaModelSettingsStore()
    const ollamaAccountPool = new OllamaAccountPool({ store: ollamaStore })
    const ollamaAdapter = new OllamaAdapter(
      ollamaStore,
      ollamaModelSettings,
      { fetchFn: modelFetch.ollama, attachments: ctx.attachments },
      ollamaAccountPool,
    )
    // Antigravity ACP：官方 agy CLI 持有协议、登录与网络；插件只翻译一次调用并把
    // 工具回调路由回 MCP 桥。单账号设计：ACP 只持有一套凭据，本线路不读不拷贝，
    // 号池会承诺协议做不到的事。
    const antigravityAcpSettings = new AntigravityAcpSettingsStore()
    const antigravityAcpSessionState = new AntigravityAcpSessionStateStore()
    const antigravityAcpCooldown = new AntigravityAcpUpstreamCooldownStore()
    // Resolve the executable once: finding it reads disk and runs agy --version; the card,
    // badge and self-check share the cached answer. Download only on explicit action.
    const acpProxy = () => acpProxyEnvironment(proxyManager)
    const antigravityAcpBinary = new AcpBinaryCache(async (options) => {
      const settings = await antigravityAcpSettings.read()
      return resolveAcpBinary(settings.binaryPath, {
        download: options.download !== false,
        fetchFn: (input, init) => proxyFetchFor('antigravity-acp')(input, init),
      })
    })
    const resolveAntigravityLaunch = async (options: { download?: boolean } = {}) => {
      const resolved = await antigravityAcpBinary.read({ download: options.download !== false })
      if (resolved.binary === undefined) {
        throw new Error(resolved.diagnostics.error ?? 'No usable Antigravity CLI (agy) was found.')
      }
      return { proxyEnv: acpProxy(), command: resolved.binary.path, args: acpLaunchArgs(resolved.binary), version: resolved.binary.version }
    }
    const antigravityAcpCatalog = new AcpCatalog(
      resolveAntigravityLaunch,
      (launch) => new AcpClient({ command: launch.command, args: launch.args, proxyEnv: launch.proxyEnv, cwd: process.cwd() }),
      'default',
    )
    const antigravityAcpAdapter = new AntigravityAcpAdapter({
      settings: antigravityAcpSettings,
      cwd: id => sessionDirectory(ctx, id),
      resolveLaunch: resolveAntigravityLaunch,
      loadCatalog: async (options) => {
        const read = await antigravityAcpCatalog.read(options)
        return read === undefined ? undefined : {
          models: read.models, synced: !read.fromSnapshot,
          ...(read.imageSupported === undefined ? {} : { imageSupported: read.imageSupported }),
        }
      },
      attachments: ctx.attachments,
      sessionState: antigravityAcpSessionState,
      cooldown: antigravityAcpCooldown,
    })
    // Cold start reads the persisted snapshot; live refresh runs behind it.
    void antigravityAcpCatalog.rehydrate().catch(() => undefined)
    /**
     * Cache the auth probe (each spawns agy) and invalidate on sign-in/refresh. The
     * probe never installs: it reports only what is on disk, so "not installed" answers
     * "not signed in" rather than downloading behind a card.
     */
    const antigravityAcpAuth = new AcpAuthCache(() => probeAuthWithLaunch(async () => {
      const resolved = await antigravityAcpBinary.read({ download: false })
      if (resolved.binary === undefined) {
        throw new Error(resolved.diagnostics.error ?? 'No usable Antigravity CLI (agy) was found.')
      }
      return {
        command: resolved.binary.path,
        args: acpLaunchArgs(resolved.binary),
        proxyEnv: acpProxy(),
        version: resolved.binary.version,
      }
    }))
    // Tool clips live in the plugin's store, composer clips in DSH's attachment store and
    // are marked dsh-file; both verify bytes and share one reader.
    const kimiVideos = {
      readVideo: async (ref: VideoAttachmentRef, signal?: AbortSignal) => {
        if (ref.origin === 'dsh-file') {
          return readNativeVideoFile(ctx.attachments, ref, MAX_VIDEO_FILE_BYTES, signal)
        }
        return { data: await readVideoBytes(ref), mediaType: ref.mediaType }
      },
    }
    const kimiSpeedAffinity = new KimiSpeedAffinity(() => pluginConfig.kimiSpeedAffinity?.get() !== false)
    const kimiCodeAdapter = new KimiCodeAdapter(
      kimiCodeStore,
      kimiCodeModelSettings,
      kimiCodePreferences,
      {
        fetchFn: modelFetch['kimi-code'],
        speedAffinity: kimiSpeedAffinity,
        idleWarmup,
        attachments: ctx.attachments,
        videos: kimiVideos,
        // Live getter: a captured volatile value would route by an answer the user changed.
        cacheAffinity: () => resolveCacheAffinityEnabled(pluginConfig, process.env),
      },
      kimiCodeAccountPool,
    )
    idleAdapter = kimiCodeAdapter
    const kimiCodeClaim = claimProviderRoute(ctx, {
      providerId: KIMI_CODE_PROVIDER_ID,
      label: KIMI_CODE_PROVIDER_NAME,
      adapter: kimiCodeAdapter,
    })

    const ollamaClaim = claimProviderRoute(ctx, {
      providerId: OLLAMA_PROVIDER_ID,
      label: OLLAMA_PROVIDER_NAME,
      adapter: ollamaAdapter,
      // This line never watched adapters-updated; it claims once at setup.
      watch: false,
    })
    // Settings register unconditionally: the card is the only way to add the first key,
    // so gating on winning the route would strand a contested id.
    const disposeOllamaRoutes = registerOllamaRoutes(ctx, {
      accountPool: ollamaAccountPool,
      modelSettings: ollamaModelSettings,
      fetchFn: proxyFetchFor('ollama'),
    })

    const antigravityAcpLogin = createLoginManager({
      onAuthChanged: () => {
        antigravityAcpAuth.invalidate()
        antigravityAcpCatalog.invalidate()
        void antigravityAcpAdapter.forgetConversations().catch(() => undefined)
      },
    })
    const antigravityAcpClaim = claimProviderRoute(ctx, {
      providerId: ANTIGRAVITY_ACP_PROVIDER_ID,
      label: ANTIGRAVITY_ACP_PROVIDER_NAME,
      adapter: antigravityAcpAdapter,
    })
    const disposeAntigravityAcpRoutes = registerAntigravityAcpRoutes(ctx, {
      settings: antigravityAcpSettings,
      catalog: antigravityAcpCatalog,
      resolveBinary: async (options) => {
        const resolved = await antigravityAcpBinary.read({ download: options?.fresh === true })
        return {
          binary: resolved.binary,
          error: resolved.diagnostics.error,
          deferred: resolved.diagnostics.deferred === true,
        }
      },
      invalidateBinary: () => antigravityAcpBinary.invalidate(),
      resetSessions: async () => {
        antigravityAcpAuth.invalidate()
        await antigravityAcpAdapter.forgetConversations()
      },
      login: async (loginOptions) => {
        try {
          const launch = await resolveAntigravityLaunch()
          const started = await antigravityAcpLogin.start(launch, loginOptions)
          // A sign-in changes the answer, so its cached probe must not outlive it.
          antigravityAcpAuth.invalidate()
          return started
        } catch (error) {
          return { started: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
      loginSession: () => antigravityAcpLogin.snapshot(),
      submitLoginCode: async (code) => {
        const result = await antigravityAcpLogin.submitCode(code)
        if (result.ok) antigravityAcpAuth.invalidate()
        return result
      },
      cancelLogin: () => antigravityAcpLogin.cancel(),
      logout: async () => {
        try {
          const launch = await resolveAntigravityLaunch()
          const result = await logoutAntigravity(launch)
          if (result.ok) {
            antigravityAcpAuth.invalidate()
            antigravityAcpCatalog.invalidate()
            await antigravityAcpAdapter.forgetConversations().catch(() => undefined)
          }
          return result
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
      auth: (options?: { force?: boolean }) => antigravityAcpAuth.read(options),
      usage: () => antigravityAcpAdapter.usage(),
      occupancy: () => antigravityAcpAdapter.occupancy(),
      recovery: () => antigravityAcpAdapter.recovery(),
      toolActivity: () => antigravityAcpAdapter.toolActivity(),
      runDoctor: () => runDoctor({
        resolveBinary: async () => {
          const resolved = await antigravityAcpBinary.read({ download: true })
          return resolved.binary === undefined
            ? { error: resolved.diagnostics.error }
            : { path: resolved.binary.path, version: resolved.binary.version, kind: resolved.binary.kind }
        },
        resolveLaunch: resolveAntigravityLaunch,
        spawnClient: (launch) => new AcpClient({ command: launch.command, args: launch.args, proxyEnv: launch.proxyEnv, cwd: process.cwd() }),
        readCatalog: (client) => readCatalogFrom(client),
        probeAuth: (client) => probeAuth(client),
      }),
      conflict: () => antigravityAcpClaim.conflict(),
    })
    // Subagent registration only where a subagents service exists; older generations
    // and the main-model line are unaffected.
    const disposeAntigravityAcpSubagent = registerAntigravityAcpSubagent(ctx, {
      reserve: () => antigravityAcpAdapter.reserveDelegation(),
      resolveLaunch: resolveAntigravityLaunch,
      settings: antigravityAcpSettings,
    })

    const commandCodeClaim = claimProviderRoute(ctx, {
      providerId: COMMAND_CODE_PROVIDER_ID,
      label: COMMAND_CODE_PROVIDER_NAME,
      adapter: commandCodeAdapter,
    })

    const disposeKimiCodeRoutes = registerKimiCodeRoutes(
      ctx,
      kimiCodeStore,
      kimiCodeModelSettings,
      kimiCodePreferences,
      {
        fetchFn: proxyFetchFor('kimi-code'),
        serving: () => kimiCodeClaim.serving(),
        conflict: () => kimiCodeClaim.conflict(),
      },
      kimiCodeAccountPool,
    )

    const glmCodingPlanAdapter = new GlmCodingPlanAdapter(
      glmCodingPlanStore,
      glmCodingPlanModelSettings,
      glmCodingPlanPreferences,
      {
        fetchFn: modelFetch[GLM_CODING_PLAN_PROVIDER_ID],
        attachments: ctx.attachments,
        accountPool: glmCodingPlanAccountPool,
      },
    )
    const glmCodingPlanClaim = claimProviderRoute(ctx, {
      providerId: GLM_CODING_PLAN_PROVIDER_ID,
      label: GLM_CODING_PLAN_PROVIDER_NAME,
      adapter: glmCodingPlanAdapter,
    })
    const disposeGlmCodingPlanRoutes = registerGlmCodingPlanRoutes(
      ctx,
      glmCodingPlanSettingsSource(glmCodingPlanPreferences, glmCodingPlanModelSettings),
      {
        fetchFn: proxyFetchFor('glm-coding-plan'),
        serving: () => glmCodingPlanClaim.serving(),
        conflict: () => glmCodingPlanClaim.conflict(),
        accountPool: glmCodingPlanAccountPool,
      },
    )

    // Native-composer videos use the pre-step admission; this reader hands DSH-stored
    // bytes to the mapper.
    const minimaxVideos = {
      readVideo: async (ref: VideoAttachmentRef, signal?: AbortSignal) => {
        if (ref.origin === 'dsh-file') {
          return readNativeVideoFile(ctx.attachments, ref, minimaxNativeVideoBytes, signal)
        }
        throw new Error('MiniMax video input is only wired for native DSH attachments')
      },
    }
    const minimaxCodeAdapter = new MinimaxCodeAdapter(
      minimaxCodeStore,
      { fetchFn: modelFetch['minimax-code'], attachments: ctx.attachments, videos: minimaxVideos, accountPool: minimaxCodeAccountPool, promptCache: promptCacheOverrides['minimax-code'] },
      minimaxCodeModelSettings,
      minimaxCodePreferences,
    )
    const minimaxCodeClaim = claimProviderRoute(ctx, {
      providerId: MINIMAX_CODE_PROVIDER_ID,
      label: MINIMAX_CODE_PROVIDER_NAME,
      adapter: minimaxCodeAdapter,
    })

    // Daily check-in scheduler: the startup pass is the daily run; the interval covers a
    // process that survives midnight.
    // process that survives midnight.
    let minimaxCodeAppVersion: string | undefined
    try {
      const requireFn = createRequire(import.meta.url)
      const manifest = requireFn('../package.json') as { version?: unknown }
      if (typeof manifest.version === 'string') minimaxCodeAppVersion = manifest.version
    } catch {
      minimaxCodeAppVersion = undefined
    }
    const minimaxCodeCheckin = new MinimaxCodeCheckinService(minimaxCodeAccountPool, {
      fetchFn: proxyFetchFor('minimax-code'),
      settings: () => minimaxCodePreferences.status().checkin ?? { enabled: true },
      // Wait for the preference store on hosts without the register seam; otherwise startup
      // reads defaults and checks in after the user disabled it.
      ready: () => minimaxCodePreferences.ready(),
      ...(minimaxCodeAppVersion === undefined ? {} : { appVersion: minimaxCodeAppVersion }),
      logger: ctx.logger,
    })
    const minimaxCodeCheckinTick = (): void => {
      void minimaxCodeCheckin.tick().catch((error) => {
        ctx.logger.warn(`[dsh-chatgpt-subscription] MiniMax Code check-in tick failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    const minimaxCodeCheckinTimer = setInterval(minimaxCodeCheckinTick, MINIMAX_CODE_CHECKIN_TICK_MS)
    minimaxCodeCheckinTick()

    const disposeMinimaxCodeRoutes = registerMinimaxCodeRoutes(ctx, minimaxCodeStore, {
      fetchFn: proxyFetchFor('minimax-code'),
      serving: () => minimaxCodeClaim.serving(),
      conflict: () => minimaxCodeClaim.conflict(),
      accountPool: minimaxCodeAccountPool,
      checkin: minimaxCodeCheckin,
    }, minimaxCodeModelSettings, minimaxCodePreferences)

    const claudeCodeVersion = new ClaudeApiClientVersionResolver({ fetchFn: proxyFetchFor('claude-subscription') })
    claudeAdapter = new ClaudeAdapter(
      claudeStore,
      claudeModelSettings,
      claudePreferences,
      { fetchFn: modelFetch.claude, attachments: ctx.attachments, accountPool: claudeAccountPool, promptCache: promptCacheOverrides[CLAUDE_PROVIDER_ID] ?? promptCacheOverrides.claude, version: claudeCodeVersion, isDelegatedSession: (sessionId) => isDelegatedSession(sessionId, ctx) },
    )
    // Registered unconditionally: no prior state holds it back. Only another adapter
    // owning the id prevents the claim, and claimProviderRoute reports that.
    const claudeClaim = claimProviderRoute(ctx, {
      providerId: CLAUDE_PROVIDER_ID,
      label: CLAUDE_PROVIDER_NAME,
      adapter: claudeAdapter,
    })

    const disposeClaudeRoutes = registerClaudeRoutes(
      ctx,
      claudeStore,
      claudeModelSettings,
      claudePreferences,
      {
        fetchFn: proxyFetchFor('claude-subscription'),
        version: claudeCodeVersion,
        serving: () => claudeClaim.serving(),
        conflict: () => claudeClaim.conflict(),
        accountPool: claudeAccountPool,
      },
    )

    const stepCodeAdapter = new StepCodeAdapter(
      stepCodeStore,
      stepCodeModelSettings,
      stepCodePreferences,
      {
        fetchFn: modelFetch[STEP_CODE_PROVIDER_ID],
        attachments: ctx.attachments,
        accountPool: stepCodeAccountPool,
        promptCache: promptCacheOverrides['step-code'],
      },
    )
    const stepCodeClaim = claimProviderRoute(ctx, {
      providerId: STEP_CODE_PROVIDER_ID,
      label: STEP_CODE_PROVIDER_NAME,
      adapter: stepCodeAdapter,
    })
    const disposeStepCodeRoutes = registerStepCodeRoutes(
      ctx,
      stepCodeSettingsSource(stepCodePreferences, stepCodeModelSettings),
      {
        fetchFn: proxyFetchFor('step-code'),
        serving: () => stepCodeClaim.serving(),
        conflict: () => stepCodeClaim.conflict(),
        accountPool: stepCodeAccountPool,
        promptCache: promptCacheOverrides['step-code'],
      },
    )

    // Cline Pass: stores, pool, engine, adapter and routes live in the line module;
    // this wiring claims the route and owns the disposers.
    const clinePassLine = createClinePassLine(ctx, {
      fetchFn: proxyFetchFor('cline-pass'),
      modelFetchFn: modelFetch['cline-pass'],
      attachments: ctx.attachments,
    })

    const qoderAdapter = new QoderAdapter(
      qoderStore,
      qoderModelSettings,
      qoderPreferences,
      {
        fetchFn: createQoderTrafficGuardFetch(modelFetch[QODER_PROVIDER_ID]),
        attachments: ctx.attachments,
        accountPool: qoderAccountPool,
        cacheAffinity: () => resolveCacheAffinityEnabled(pluginConfig, process.env),
        promptCache: promptCacheOverrides['qoder'],
        timing: providerTiming ?? (record => {
          const firstMs = record.firstContentMs === null ? record.totalMs
            : record.preFetchMs + (record.headersMs ?? 0) + record.firstContentMs
          if (firstMs >= 10_000) ctx.logger.info('[provider-timing] ' + JSON.stringify(record))
        }),
      },
    )
    const qoderClaim = claimProviderRoute(ctx, {
      providerId: QODER_PROVIDER_ID,
      label: QODER_PROVIDER_NAME,
      adapter: qoderAdapter,
    })
    const disposeQoderRoutes = registerQoderRoutes(
      ctx,
      qoderSettingsSource(qoderPreferences, qoderModelSettings),
      {
        fetchFn: proxyFetchFor('qoder'),
        serving: () => qoderClaim.serving(),
        conflict: () => qoderClaim.conflict(),
        accountPool: qoderAccountPool,
      },
    )
    /**
     * 启动时预热 Qoder 目录，跑在插件装载背后：磁盘快照可在重启后立即回填，否则第一次
     * 打开设置页前会显示随包兜底表。不能 await：无快照时是一次真实上游请求，等待会让离线
     * 变成插件装不上；失败吞掉。
     */
    void warmQoderCatalogOnStartup(ctx, {
      fetchFn: proxyFetchFor('qoder'),
      accountPool: qoderAccountPool,
    }).catch(() => undefined)

    // OpenDesign: line internals live in its module. Synced catalog entries persist in
    // the line's settings, so restart rehydrates from a local read with no network.
    const openDesignLine = createOpenDesignLine(ctx, {
      fetchFn: proxyFetchFor('opendesign'),
      modelFetchFn: modelFetch['opendesign'],
      attachments: ctx.attachments,
    })

    const workBuddyAdapter = new WorkBuddyAdapter(
      workBuddyStore,
      workBuddyModelSettings,
      workBuddyPreferences,
      {
        fetchFn: modelFetch[WORKBUDDY_PROVIDER_ID],
        attachments: ctx.attachments,
        accountPool: workBuddyAccountPool,
        usageLedger: workBuddyUsageLedger,
      },
    )
    const workBuddyClaim = claimProviderRoute(ctx, {
      providerId: WORKBUDDY_PROVIDER_ID,
      label: WORKBUDDY_PROVIDER_NAME,
      adapter: workBuddyAdapter,
    })
    const workBuddyCheckin = new WorkBuddyCheckinService(workBuddyStore, {
      fetchFn: proxyFetchFor('workbuddy-subscription'),
      settings: () => workBuddyPreferences.status().checkin,
      ready: () => workBuddyPreferences.ready(),
      logger: ctx.logger,
    })
    const workBuddyCheckinTick = (): void => {
      void workBuddyCheckin.tick().catch((error) => {
        ctx.logger.warn(`[dsh-chatgpt-subscription] WorkBuddy check-in tick failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    const workBuddyCheckinTimer = setInterval(workBuddyCheckinTick, WORKBUDDY_CHECKIN_TICK_MS)
    workBuddyCheckinTick()
    // Reward automations and the subscription's own tools follow the card's
    // switches, all off until the user turns one on.
    let workBuddyFeatures: WorkBuddyFeatureSettings = { ...DEFAULT_WORKBUDDY_FEATURES }
    const workBuddyToolDisposers = new Map<'webTools' | 'imageTool' | 'videoTool', () => void>()
    const workBuddyToolFetch = proxyFetchFor('workbuddy-subscription')
    const registerWorkBuddyTools = (key: 'webTools' | 'imageTool' | 'videoTool'): (() => void) => {
      if (key === 'imageTool') return ctx.tools.register(createWorkBuddyImageTool(ctx.attachments, workBuddyAccountPool, { fetchFn: workBuddyToolFetch }))
      if (key === 'videoTool') return ctx.tools.register(createWorkBuddyVideoTool(ctx, workBuddyAccountPool, { fetchFn: workBuddyToolFetch }))
      const disposeSearch = ctx.tools.register(createWorkBuddyWebSearchTool(workBuddyAccountPool, { fetchFn: workBuddyToolFetch }))
      const disposeFetch = ctx.tools.register(createWorkBuddyWebFetchTool(workBuddyAccountPool, { fetchFn: workBuddyToolFetch }))
      return () => { disposeSearch(); disposeFetch() }
    }
    const applyWorkBuddyFeatures = (features: WorkBuddyFeatureSettings): void => {
      workBuddyFeatures = features
      // Image and video tools also honour the plugin-wide media switch.
      const media = pluginConfig.mediaTools?.get() !== false
      const lineEnabled = workBuddyPreferences.status().enabled !== false
      const wanted = {
        webTools: features.webTools && lineEnabled,
        imageTool: features.imageTool && media && lineEnabled,
        videoTool: features.videoTool && media && lineEnabled,
      }
      for (const key of ['webTools', 'imageTool', 'videoTool'] as const) {
        const current = workBuddyToolDisposers.get(key)
        if (wanted[key] && current === undefined) workBuddyToolDisposers.set(key, registerWorkBuddyTools(key))
        else if (!wanted[key] && current !== undefined) {
          current()
          workBuddyToolDisposers.delete(key)
        }
      }
    }
    const workBuddyAutomation = new WorkBuddyAutomationService(workBuddyStore, {
      fetchFn: workBuddyToolFetch,
      features: () => workBuddyFeatures,
      ready: () => workBuddyPreferences.ready(),
      logger: ctx.logger,
    })
    const workBuddyAutomationTick = (): void => {
      void workBuddyAutomation.tick().catch((error) => {
        ctx.logger.warn(`[dsh-chatgpt-subscription] WorkBuddy automation tick failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    const workBuddyAutomationTimer = setInterval(workBuddyAutomationTick, WORKBUDDY_CHECKIN_TICK_MS)
    void Promise.all([workBuddyModelSettings.read(), workBuddyPreferences.ready()]).then(([settings]) => {
      applyWorkBuddyFeatures(settings.features)
      workBuddyAutomationTick()
    }).catch(() => undefined)
    const disposeWorkBuddyRoutes = registerWorkBuddyRoutes(
      ctx,
      workBuddyStore,
      workBuddyModelSettings,
      workBuddyPreferences,
      {
        fetchFn: proxyFetchFor('workbuddy-subscription'),
        serving: () => workBuddyClaim.serving(),
        conflict: () => workBuddyClaim.conflict(),
        accountPool: workBuddyAccountPool,
        checkin: workBuddyCheckin,
        automation: workBuddyAutomation,
        onFeaturesChanged: applyWorkBuddyFeatures,
        atRestKey: workBuddyAtRestKey,
      },
    )
    void workBuddyAccountPool.syncDesktopAccounts().catch(() => undefined)

    // Qwen Token Plan: one encrypted key, static official catalog, explicit prefix
    // caching and encrypted-thinking replay. No pool.
    const qianwenStore = new QianwenCredentialStore()
    const qianwenSettings = new QianwenSettingsStore()
    const qianwenAdapter = new QianwenTokenPlanAdapter(qianwenStore, qianwenSettings, {
      fetchFn: modelFetch[QIANWEN_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[QIANWEN_PROVIDER_ID],
      ...(providerTiming === undefined ? {} : { timing: providerTiming }),
    })
    const qianwenClaim = claimProviderRoute(ctx, {
      providerId: QIANWEN_PROVIDER_ID, label: QIANWEN_PROVIDER_NAME, adapter: qianwenAdapter,
    })
    const disposeQianwenRoutes = registerQianwenTokenPlanRoutes(ctx, qianwenStore, qianwenSettings, {
      fetchFn: proxyFetchFor(QIANWEN_PROVIDER_ID),
      serving: () => qianwenClaim.serving(),
      conflict: () => qianwenClaim.conflict(),
    })

    // CodeArts: OAuth2 (PKCE + DPoP) to temporary STS keys, then signed Chat
    // Completions. Pool owns rotation; catalog is discovered and snapshotted.
    const codeartsStore = new CodeartsCredentialStore()
    const codeartsSettings = new CodeartsSettingsStore()
    const codeartsPool = new CodeartsAccountPool({ store: codeartsStore })
    const codeartsCatalog = new CodeartsCatalogManager(proxyFetchFor(CODEARTS_PROVIDER_ID))
    const codeartsLogin = new CodeartsLoginManager(codeartsPool, codeartsCatalog, codeartsStore, {
      fetchFn: proxyFetchFor(CODEARTS_PROVIDER_ID),
      onCatalogChanged: () => ctx.emit?.('llm/adapters-updated'),
    })
    const codeartsAdapter = new CodeartsAdapter(codeartsPool, codeartsSettings, codeartsCatalog, {
      fetchFn: modelFetch[CODEARTS_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[CODEARTS_PROVIDER_ID],
      cacheAffinity: () => resolveCacheAffinityEnabled(pluginConfig, process.env),
    })
    const codeartsClaim = claimProviderRoute(ctx, {
      providerId: CODEARTS_PROVIDER_ID, label: CODEARTS_PROVIDER_NAME, adapter: codeartsAdapter,
    })
    const disposeCodeartsRoutes = registerCodeartsRoutes(ctx, {
      pool: codeartsPool, settings: codeartsSettings, catalog: codeartsCatalog, login: codeartsLogin,
      options: {
        fetchFn: proxyFetchFor(CODEARTS_PROVIDER_ID),
        serving: () => codeartsClaim.serving(),
        conflict: () => codeartsClaim.conflict(),
      },
    })
    void codeartsCatalog.warm().catch(() => undefined)

    // RelayOne: multi-key pool, credential-scoped live groups, three wire protocols.
    // The primary key is mirrored into the pre-pool file for existing installs.
    const relayOneStore = new RelayOneCredentialStore()
    const relayOneSettings = new RelayOneSettingsStore()
    const relayOnePool = new RelayOneAccountPool({ store: relayOneStore })
    const relayOneEndpoint = async () => (await relayOneSettings.read()).endpoint
    const relayOneCatalog = new RelayOneCatalogManager(relayOnePool, {
      fetchFn: proxyFetchFor(RELAYONE_PROVIDER_ID),
      endpoint: relayOneEndpoint,
      onChanged: () => ctx.emit?.('llm/adapters-updated'),
    })
    const relayOneQuota = new RelayOneQuotaReader(relayOnePool, { fetchFn: proxyFetchFor(RELAYONE_PROVIDER_ID), endpoint: relayOneEndpoint })
    const relayOneAdapter = new RelayOneAdapter(relayOneStore, relayOneSettings, relayOneCatalog, {
      fetchFn: modelFetch[RELAYONE_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[RELAYONE_PROVIDER_ID],
      accountPool: relayOnePool,
    })
    const relayOneClaim = claimProviderRoute(ctx, {
      providerId: RELAYONE_PROVIDER_ID, label: RELAYONE_PROVIDER_NAME, adapter: relayOneAdapter,
    })
    const disposeRelayOneRoutes = registerRelayOneRoutes(ctx, relayOneStore, relayOneSettings, relayOneCatalog, {
      quota: relayOneQuota,
      accountPool: relayOnePool,
      serving: () => relayOneClaim.serving(),
      conflict: () => relayOneClaim.conflict(),
    })
    void warmRelayOneCatalogOnStartup(relayOneCatalog).catch(() => undefined)

    // Claude API: pooled encrypted keys, each with its own compatible endpoint.
    const claudeApiStore = new ClaudeApiCredentialStore()
    const claudeApiSettings = new ClaudeApiSettingsStore()
    const originalClaudeApiUpdate = claudeApiSettings.update.bind(claudeApiSettings)
    claudeApiSettings.update = async (patch) => {
      const next = await originalClaudeApiUpdate(patch)
      if (claudeApiPreferences === claudeApiSettings) {
        claudeApiServerCompactionEnabled = next.serverCompaction !== false
        claudeApiServerCompactionReadAt = Date.now()
      }
      return next
    }
    claudeApiPreferences = claudeApiSettings
    refreshClaudeApiServerCompaction(claudeApiSettings)
    const claudeApiPool = new ClaudeApiAccountPool({ store: claudeApiStore, settingsStore: claudeApiSettings })
    const claudeApiVersion = claudeCodeVersion
    const stopClaudeApiVersion = claudeApiVersion.start()
    const claudeApiCompaction = new ClaudeApiCompactionStore()
    void claudeApiCompaction.warm().catch(() => undefined)
    const claudeApiCatalog = new ClaudeApiCatalogManager(claudeApiPool, claudeApiSettings, {
      version: claudeApiVersion,
      fetchFn: proxyFetchFor(CLAUDE_API_PROVIDER_ID),
      onChanged: () => ctx.emit?.('llm/adapters-updated'),
    })
    const claudeApiAdapter = new ClaudeApiAdapter(claudeApiPool, claudeApiSettings, claudeApiCatalog, {
      fetchFn: modelFetch[CLAUDE_API_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[CLAUDE_API_PROVIDER_ID],
      version: claudeApiVersion,
      compactionStore: claudeApiCompaction,
      isDelegatedSession: (sessionId) => isDelegatedSession(sessionId, ctx),
    })
    const claudeApiClaim = claimProviderRoute(ctx, {
      providerId: CLAUDE_API_PROVIDER_ID, label: CLAUDE_API_PROVIDER_NAME, adapter: claudeApiAdapter,
    })
    const disposeClaudeApiRoutes = registerClaudeApiRoutes(ctx, claudeApiPool, claudeApiSettings, claudeApiCatalog, {
      version: claudeApiVersion,
      serving: () => claudeApiClaim.serving(),
      conflict: () => claudeApiClaim.conflict(),
      fetchFn: proxyFetchFor(CLAUDE_API_PROVIDER_ID),
    })
    void warmClaudeApiCatalogOnStartup(claudeApiCatalog).catch(() => undefined)

    // ChatGPT API: pooled OpenAI keys with independent endpoints and native Responses.
    const chatgptApiSettings = new ChatGptApiSettingsStore()
    const chatgptApiPool = new ChatGptApiAccountPool()
    const chatgptApiCacheStats = new ChatGptApiCacheStats()
    const chatgptApiCatalog = new ChatGptApiCatalogManager(chatgptApiPool, chatgptApiSettings, {
      fetchFn: proxyFetchFor(CHATGPT_API_PROVIDER_ID),
      onChanged: () => ctx.emit?.('llm/adapters-updated'),
    })
    const chatgptApiAdapter = new ChatGptApiAdapter(chatgptApiPool, chatgptApiSettings, chatgptApiCatalog, {
      fetchFn: modelFetch[CHATGPT_API_PROVIDER_ID],
      attachments: ctx.attachments,
      cacheStats: chatgptApiCacheStats,
      cacheAffinity: () => resolveCacheAffinityEnabled(pluginConfig, process.env),
      promptCache: promptCacheOverrides[CHATGPT_API_PROVIDER_ID],
    })
    const chatgptApiClaim = claimProviderRoute(ctx, {
      providerId: CHATGPT_API_PROVIDER_ID, label: CHATGPT_API_PROVIDER_NAME, adapter: chatgptApiAdapter,
    })
    const disposeChatGptApiRoutes = registerChatGptApiRoutes(ctx, chatgptApiPool, chatgptApiSettings, chatgptApiCatalog, {
      serving: () => chatgptApiClaim.serving(),
      conflict: () => chatgptApiClaim.conflict(),
      fetchFn: proxyFetchFor(CHATGPT_API_PROVIDER_ID),
      cacheStats: chatgptApiCacheStats,
    })
    void warmChatGptApiCatalogOnStartup(chatgptApiCatalog).catch(() => undefined)

    // AWS Quick: each pooled account can carry DSH tools. The persisted toolTransport
    // setting selects temporary virtual outposts (default) or the legacy persistent connector.
    const awsQuickSettings = new AwsQuickSettingsStore()
    const awsQuickOutpost = new AwsQuickOutpost(awsQuickSettings)
    const awsQuickAccounts = new AwsQuickAccountStore()
    const awsQuickToolBridge = new AwsQuickToolTransportRouter(awsQuickSettings, awsQuickOutpost)
    const awsQuickPool = new AwsQuickPool(awsQuickSettings, awsQuickOutpost, awsQuickAccounts, { onLaneRemoved: (outpost) => awsQuickToolBridge.forgetLane(outpost) })
    const awsQuickAdapter = new AwsQuickAdapter({ settings: awsQuickSettings, outpost: awsQuickOutpost, toolBridge: awsQuickToolBridge, attachments: ctx.attachments, pool: awsQuickPool, onModelsUpdated: () => ctx.emit('llm/models-updated', AWS_QUICK_PROVIDER_ID) })
    const awsQuickClaim = claimProviderRoute(ctx, {
      providerId: AWS_QUICK_PROVIDER_ID, label: AWS_QUICK_PROVIDER_NAME, adapter: awsQuickAdapter,
    })
    const disposeAwsQuickRoutes = registerAwsQuickRoutes(ctx, {
      settings: awsQuickSettings, outpost: awsQuickOutpost, tools: awsQuickToolBridge, accounts: awsQuickAccounts, pool: awsQuickPool, conflict: () => awsQuickClaim.conflict(),
    })

    const openCodeGoSettings = new OpenCodeGoSettingsStore()
    const openCodeGoPool = new OpenCodeGoAccountPool()
    const openCodeGoCatalog = new OpenCodeGoCatalogManager()
    const openCodeGoAdapter = new OpenCodeGoAdapter(openCodeGoSettings, openCodeGoCatalog, {
      fetchFn: modelFetch[OPENCODE_GO_PROVIDER_ID], attachments: ctx.attachments, accountPool: openCodeGoPool,
      promptCache: promptCacheOverrides[OPENCODE_GO_PROVIDER_ID],
    })
    const openCodeGoClaim = claimProviderRoute(ctx, { providerId: OPENCODE_GO_PROVIDER_ID, label: OPENCODE_GO_PROVIDER_NAME, adapter: openCodeGoAdapter })
    const disposeOpenCodeGoRoutes = registerOpenCodeGoRoutes(ctx, openCodeGoPool, openCodeGoSettings, openCodeGoCatalog, {
      fetchFn: proxyFetchFor(OPENCODE_GO_PROVIDER_ID), serving: () => openCodeGoClaim.serving(), conflict: () => openCodeGoClaim.conflict(),
    })

    const sub2ApiSettings = new Sub2ApiSettingsStore()
    const sub2ApiPool = new Sub2ApiAccountPool()
    const sub2ApiCatalog = new Sub2ApiCatalogManager()
    const sub2ApiAdapter = new Sub2ApiAdapter(sub2ApiPool, sub2ApiSettings, sub2ApiCatalog, {
      fetchFn: modelFetch[SUB2API_PROVIDER_ID], attachments: ctx.attachments, accountPool: sub2ApiPool,
      promptCache: promptCacheOverrides[SUB2API_PROVIDER_ID],
      cacheAffinity: () => resolveCacheAffinityEnabled(pluginConfig, process.env),
      reasoningSeed: {
        selection: () => resolveReasoningSeedSelection(pluginConfig),
        allowProvider: reasoningSeedProviderAllowed,
      },
    })
    const sub2ApiClaim = claimProviderRoute(ctx, { providerId: SUB2API_PROVIDER_ID, label: SUB2API_PROVIDER_NAME, adapter: sub2ApiAdapter })
    const disposeSub2ApiRoutes = registerSub2ApiRoutes(ctx, sub2ApiPool, sub2ApiSettings, sub2ApiCatalog, {
      fetchFn: proxyFetchFor(SUB2API_PROVIDER_ID), serving: () => sub2ApiClaim.serving(), conflict: () => sub2ApiClaim.conflict(),
    })

    // Copilot: device-flow sign-in, pooled account, per-request session token; the
    // persisted catalog lets a cold start list models without waiting on the network.
    const copilotPool = new CopilotAccountPool()
    const copilotSettings = new CopilotSettingsStore()
    const copilotSessions = new CopilotSessionTokenCache()
    const copilotCatalog = new CopilotCatalogManager(copilotPool, copilotSessions, {
      fetchFn: proxyFetchFor(COPILOT_PROVIDER_ID),
      onChanged: () => ctx.emit?.('llm/adapters-updated'),
    })
    const copilotAdapter = new CopilotAdapter(copilotPool, copilotSettings, {
      fetchFn: modelFetch[COPILOT_PROVIDER_ID],
      catalog: () => copilotCatalog.snapshot().models,
      catalogSource: () => copilotCatalog.snapshot().source,
      sessions: copilotSessions,
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[COPILOT_PROVIDER_ID],
    })
    const copilotClaim = claimProviderRoute(ctx, {
      providerId: COPILOT_PROVIDER_ID, label: COPILOT_PROVIDER_NAME, adapter: copilotAdapter,
    })
    const disposeCopilotRoutes = registerCopilotRoutes(ctx, {
      settings: copilotSettings,
      accountPool: copilotPool,
      fetchFn: proxyFetchFor(COPILOT_PROVIDER_ID),
      catalog: () => copilotCatalog.snapshot(),
      serving: () => copilotClaim.serving(),
      conflict: () => copilotClaim.conflict(),
    })
    // Warm from the persisted listing, then refresh behind it; setup never waits.
    void (async () => {
      const data = await copilotPool.read()
      const activeId = data.activeAccountId ?? data.accounts.find(account => account.isPrimary)?.id ?? data.accounts[0]?.id
      if (activeId === undefined) return
      await copilotCatalog.warm(activeId)
      await copilotCatalog.refresh(false)
    })().catch(() => undefined)

    const mountSingleKeyLine = <
      TId extends keyof typeof modelFetch & keyof typeof promptCacheOverrides,
      TStore,
      TSettings,
      TAdapter extends Parameters<typeof claimProviderRoute>[1]['adapter'],
    >(
      providerId: TId,
      label: string,
      Store: new () => TStore,
      Settings: new () => TSettings,
      Adapter: new (store: TStore, settings: TSettings, options: {
        fetchFn: (typeof modelFetch)[TId]
        attachments: typeof ctx.attachments
        promptCache: (typeof promptCacheOverrides)[TId]
      }) => TAdapter,
      registerRoutes: (ctx: Context, store: TStore, settings: TSettings, options: {
        fetchFn: typeof fetch
        serving: () => boolean
        conflict: () => string | null
      }) => () => void,
    ) => {
      const store = new Store()
      const settings = new Settings()
      const adapter = new Adapter(store, settings, {
        fetchFn: modelFetch[providerId],
        attachments: ctx.attachments,
        promptCache: promptCacheOverrides[providerId],
      })
      const claim = claimProviderRoute(ctx, { providerId, label, adapter })
      const disposeRoutes = registerRoutes(ctx, store, settings, {
        fetchFn: proxyFetchFor(providerId),
        serving: () => claim.serving(),
        conflict: () => claim.conflict(),
      })
      return { store, settings, claim, disposeRoutes }
    }

    // Ark: Coding/Agent Plan on one encrypted inference key; quota comes from optional AccessKey pair.
    const { store: arkStore, settings: arkSettings, claim: arkClaim, disposeRoutes: disposeArkRoutes } = mountSingleKeyLine(
      VOLCENGINE_ARK_PROVIDER_ID, VOLCENGINE_ARK_PROVIDER_NAME, ArkCredentialStore, ArkSettingsStore, VolcengineArkAdapter, registerVolcengineArkRoutes,
    )

    // Qianfan: one encrypted key, two deployments; quota lives in Baidu Cloud's console session.
    const { store: qianfanStore, settings: qianfanSettings, claim: qianfanClaim, disposeRoutes: disposeQianfanRoutes } = mountSingleKeyLine(
      QIANFAN_TOKEN_PLAN_PROVIDER_ID, QIANFAN_TOKEN_PLAN_PROVIDER_NAME, QianfanCredentialStore, QianfanSettingsStore, QianfanTokenPlanAdapter, registerQianfanTokenPlanRoutes,
    )

    // LongCat: single key and a catalog manager; cold start reads the persisted snapshot.
    const longcatStore = new LongcatCredentialStore()
    const longcatSettings = new LongcatSettingsStore()
    const longcatCatalog = new LongcatCatalogManager()
    const longcatAdapter = new LongcatAdapter(longcatStore, longcatSettings, longcatCatalog, {
      fetchFn: modelFetch[LONGCAT_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[LONGCAT_PROVIDER_ID],
    })
    const longcatClaim = claimProviderRoute(ctx, {
      providerId: LONGCAT_PROVIDER_ID, label: LONGCAT_PROVIDER_NAME, adapter: longcatAdapter,
    })
    const disposeLongcatRoutes = registerLongcatRoutes(ctx, longcatStore, longcatSettings, longcatCatalog, {
      fetchFn: proxyFetchFor(LONGCAT_PROVIDER_ID), serving: () => longcatClaim.serving(), conflict: () => longcatClaim.conflict(),
    })
    void longcatCatalog.restore().catch(() => undefined)

    // Xiaomi MiMo: one key, three regional sites chosen in settings.
    const { store: xiaomiMimoStore, settings: xiaomiMimoSettings, claim: xiaomiMimoClaim, disposeRoutes: disposeXiaomiMimoRoutes } = mountSingleKeyLine(
      XIAOMI_MIMO_PROVIDER_ID, XIAOMI_MIMO_PROVIDER_NAME, XiaomiMimoCredentialStore, XiaomiMimoSettingsStore, XiaomiMimoTokenPlanAdapter, registerXiaomiMimoTokenPlanRoutes,
    )

    // Grok: official Grok Build OAuth or an xAI API key.
    const grokStore = new GrokCredentialStore()
    const grokSettings = new GrokSettingsStore()
    const grokCatalog = new GrokCatalogManager()
    const grokPool = new GrokAccountPool({ store: grokStore })
    const grokLogin = new GrokLoginManager(grokStore, (credentials) => grokPool.addAccount(credentials).then(() => undefined))
    const grokAdapter = new GrokAdapter(grokStore, grokSettings, grokCatalog, {
      fetchFn: modelFetch[GROK_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[GROK_PROVIDER_ID],
      cacheAffinity: () => resolveCacheAffinityEnabled(pluginConfig, process.env),
      login: grokLogin,
      pool: grokPool,
    })
    const grokClaim = claimProviderRoute(ctx, {
      providerId: GROK_PROVIDER_ID, label: GROK_PROVIDER_NAME, adapter: grokAdapter,
    })
    const disposeGrokRoutes = registerGrokRoutes(ctx, grokStore, grokSettings, grokCatalog, grokLogin, grokPool, {
      fetchFn: proxyFetchFor(GROK_PROVIDER_ID), serving: () => grokClaim.serving(), conflict: () => grokClaim.conflict(),
    })
    void grokCatalog.restore().catch(() => undefined)

    // Tencent TokenHub: plan key for inference, optional SecretId/SecretKey for enterprise quota.
    const { store: tokenHubStore, settings: tokenHubSettings, claim: tokenHubClaim, disposeRoutes: disposeTokenHubRoutes } = mountSingleKeyLine(
      TENCENT_TOKENHUB_PROVIDER_ID, TENCENT_TOKENHUB_PROVIDER_NAME, TokenHubCredentialStore, TokenHubSettingsStore, TencentTokenHubAdapter, registerTencentTokenHubRoutes,
    )

    // Alibaba Token Plan: one line over Bailian, Alibaba Cloud and Qwen Cloud.
    const { store: atpStore, settings: atpSettings, claim: atpClaim, disposeRoutes: disposeAtpRoutes } = mountSingleKeyLine(
      ALIBABA_TOKEN_PLAN_PROVIDER_ID, ALIBABA_TOKEN_PLAN_PROVIDER_NAME, AtpCredentialStore, AtpSettingsStore, AlibabaTokenPlanAdapter, registerAlibabaTokenPlanRoutes,
    )

    // OpenCode Zen works with no credential; the public catalog's cache scope names the tier.
    const zenStore = new OpenCodeZenCredentialStore()
    const zenSettings = new OpenCodeZenSettingsStore()
    const zenAdapter = new OpenCodeZenAdapter(zenStore, zenSettings, {
      fetchFn: modelFetch[OPENCODE_ZEN_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[OPENCODE_ZEN_PROVIDER_ID],
      catalog: zenCatalog,
    })
    const zenClaim = claimProviderRoute(ctx, {
      providerId: OPENCODE_ZEN_PROVIDER_ID, label: OPENCODE_ZEN_PROVIDER_NAME, adapter: zenAdapter,
    })
    const disposeZenRoutes = registerOpenCodeZenRoutes(ctx, zenStore, zenSettings, {
      fetchFn: proxyFetchFor(OPENCODE_ZEN_PROVIDER_ID), serving: () => zenClaim.serving(), conflict: () => zenClaim.conflict(), catalog: zenCatalog,
    })
    // Warm the public listing behind setup, never in front; a keyless scope needs no sign-in.
    void zenCatalog.warm(null).catch(() => undefined)

    // Token Pass uses one encrypted Gateway key and a featured-only public catalog.
    const vercelTokenPassStore = new VercelTokenPassCredentialStore()
    const vercelTokenPassSettings = new VercelTokenPassSettingsStore()
    const vercelTokenPassCatalog = new VercelTokenPassCatalogManager()
    const vercelTokenPassAdapter = new VercelTokenPassAdapter(vercelTokenPassStore, vercelTokenPassSettings, vercelTokenPassCatalog, {
      fetchFn: modelFetch[VERCEL_TOKEN_PASS_PROVIDER_ID],
      attachments: ctx.attachments,
      promptCache: promptCacheOverrides[VERCEL_TOKEN_PASS_PROVIDER_ID],
    })
    const vercelTokenPassClaim = claimProviderRoute(ctx, {
      providerId: VERCEL_TOKEN_PASS_PROVIDER_ID, label: VERCEL_TOKEN_PASS_PROVIDER_NAME, adapter: vercelTokenPassAdapter,
    })
    const disposeVercelTokenPassRoutes = registerVercelTokenPassRoutes(ctx, vercelTokenPassStore, vercelTokenPassSettings, vercelTokenPassCatalog, {
      fetchFn: proxyFetchFor(VERCEL_TOKEN_PASS_PROVIDER_ID),
      serving: () => vercelTokenPassClaim.serving(),
      conflict: () => vercelTokenPassClaim.conflict(),
    })
    void vercelTokenPassCatalog.restore().catch(() => undefined)

    // Composio: experimental Arena bridge with per-model image input and a local-tool text protocol.
    const composioStore = new ComposioCredentialStore()
    const composioSettings = new ComposioSettingsStore()
    const composioAccountPool = new ComposioAccountPool({ store: composioStore })
    const composioAdapter = new ComposioAdapter(composioStore, composioSettings, {
      fetchFn: modelFetch[COMPOSIO_PROVIDER_ID],
      attachments: ctx.attachments,
      accountPool: composioAccountPool,
    })
    const composioClaim = claimProviderRoute(ctx, {
      providerId: COMPOSIO_PROVIDER_ID, label: COMPOSIO_PROVIDER_NAME, adapter: composioAdapter,
    })
    const disposeComposioRoutes = registerComposioRoutes(ctx, composioStore, composioSettings, {
      fetchFn: proxyFetchFor(COMPOSIO_PROVIDER_ID),
      serving: () => composioClaim.serving(),
      conflict: () => composioClaim.conflict(),
    }, composioAccountPool)

    // Doubao Work: Cookie-only account pool, JSON settings, persisted catalog snapshot,
    // quota/check-in services and the text-only adapter. The line owns no native tools or cache claims.
    const doubaoWorkStore = new DoubaoWorkCredentialStore()
    const doubaoWorkAccountPool = new DoubaoWorkAccountPool({ store: doubaoWorkStore })
    const doubaoWorkSettingsStore = new SingleKeySettingsStore<DoubaoWorkStoredSettings, DoubaoWorkSettingsUpdateDto>({
      providerLabel: DOUBAO_WORK_PROVIDER_NAME,
      selectionVersion: DOUBAO_WORK_SETTINGS_VERSION,
      defaults: defaultDoubaoWorkSettings,
      parse: parseDoubaoWorkSettings,
      merge: mergeDoubaoWorkSettings,
    }, doubaoWorkSettingsPath())
    let doubaoWorkSettingsState = defaultDoubaoWorkSettings()
    void doubaoWorkSettingsStore.read().then(value => { doubaoWorkSettingsState = value }).catch(() => undefined)
    const doubaoWorkSettings = {
      read: async (): Promise<DoubaoWorkStoredSettings> => {
        const value = await doubaoWorkSettingsStore.read()
        doubaoWorkSettingsState = value
        return value
      },
      update: async (patch: DoubaoWorkSettingsUpdateDto): Promise<DoubaoWorkStoredSettings> => {
        const value = await doubaoWorkSettingsStore.updateSettings(patch)
        doubaoWorkSettingsState = value
        return value
      },
    }
    interface DoubaoWorkCatalogState {
      readonly models: readonly DoubaoWorkModelEntry[]
      readonly source: DoubaoWorkCatalogSource
      readonly fetchedAt: number | null
    }
    const doubaoWorkClient = new DoubaoWorkClient({ fetchFn: modelFetch[DOUBAO_WORK_PROVIDER_ID] })
    let doubaoWorkCatalogState: DoubaoWorkCatalogState | undefined
    let doubaoWorkCatalogError: string | undefined
    let doubaoWorkCatalogRefreshing = false
    const readDoubaoWorkCatalog = async (): Promise<DoubaoWorkCatalogState> => {
      if (doubaoWorkCatalogState !== undefined) return doubaoWorkCatalogState
      const snapshot = await readCatalogSnapshot(DOUBAO_WORK_CATALOG_SNAPSHOT, parsePersistedDoubaoWorkModelEntries)
      const selected = selectDoubaoWorkCatalog({
        ...(snapshot === undefined ? {} : { snapshot: snapshot.models }),
        bundled: DOUBAO_WORK_FALLBACK_MODELS,
      })
      doubaoWorkCatalogState = {
        models: selected.models,
        source: selected.source,
        fetchedAt: snapshot?.fetchedAt ?? null,
      }
      return doubaoWorkCatalogState
    }
    const refreshDoubaoWorkCatalog = async (): Promise<DoubaoWorkCatalogState> => {
      doubaoWorkCatalogRefreshing = true
      try {
        const selected = await doubaoWorkAccountPool.getCredentialAccount(doubaoWorkClient.fetchFn)
        const live = await readDoubaoWorkModelMenu(selected.credentials, { client: doubaoWorkClient })
        const snapshot = await readCatalogSnapshot(DOUBAO_WORK_CATALOG_SNAPSHOT, parsePersistedDoubaoWorkModelEntries)
        const catalog = selectDoubaoWorkCatalog({
          live,
          ...(snapshot === undefined ? {} : { snapshot: snapshot.models }),
          bundled: DOUBAO_WORK_FALLBACK_MODELS,
        })
        const fetchedAt = Date.now()
        doubaoWorkCatalogState = { models: catalog.models, source: catalog.source, fetchedAt }
        await writeCatalogSnapshot(
          DOUBAO_WORK_CATALOG_SNAPSHOT,
          catalog.models.map(persistedDoubaoWorkModelRecord),
          fetchedAt,
        )
        doubaoWorkCatalogError = undefined
        return doubaoWorkCatalogState
      } catch (error) {
        doubaoWorkCatalogError = error instanceof Error ? error.message : String(error)
        throw error
      } finally {
        doubaoWorkCatalogRefreshing = false
      }
    }
    const doubaoWorkQuota = new DoubaoWorkQuotaService({
      pool: doubaoWorkAccountPool,
      client: doubaoWorkClient,
    })
    let doubaoWorkQuotaFlight: Promise<void> | undefined
    let doubaoWorkQuotaController: AbortController | undefined
    let doubaoWorkQuotaRevision = 0
    let doubaoWorkQuotaRefreshing = false
    let doubaoWorkQuotaError: string | undefined
    const doubaoWorkCheckin = new DoubaoWorkCheckinService(doubaoWorkStore, {
      client: doubaoWorkClient,
      settings: () => doubaoWorkSettingsState.checkin,
      ready: async () => { doubaoWorkSettingsState = await doubaoWorkSettingsStore.read() },
      logger: ctx.logger,
    })
    const doubaoWorkAdapter = new DoubaoWorkAdapter({
      pool: doubaoWorkAccountPool,
      readSettings: doubaoWorkSettings.read,
      readCatalog: async () => (await readDoubaoWorkCatalog()).models,
      client: doubaoWorkClient,
      fetchFn: modelFetch[DOUBAO_WORK_PROVIDER_ID],
      enableImageUpload: true,
    })
    const doubaoWorkClaim = claimProviderRoute(ctx, {
      providerId: DOUBAO_WORK_PROVIDER_ID, label: DOUBAO_WORK_PROVIDER_NAME, adapter: doubaoWorkAdapter,
    })
    const readDoubaoWorkStatus = async (): Promise<DoubaoWorkStatusDto> => {
      const settings = await doubaoWorkSettings.read()
      const [poolStatus, catalog, checkin] = await Promise.all([
        doubaoWorkAccountPool.poolStatus(),
        readDoubaoWorkCatalog(),
        doubaoWorkCheckin.summary().catch(() => null),
      ])
      const quotaAccountId = [
        poolStatus.activeAccountId,
        poolStatus.accounts.find(account => account.isPrimary)?.id,
        poolStatus.accounts[0]?.id,
      ].find((id): id is string => id !== undefined && poolStatus.accounts.some(account => account.id === id))
      const quota = doubaoWorkQuota.cached(quotaAccountId)
      return {
        providerId: DOUBAO_WORK_PROVIDER_ID,
        enabled: settings.enabled,
        authenticated: poolStatus.accounts.length > 0,
        poolInstalled: poolStatus.poolInstalled,
        serving: doubaoWorkClaim.serving(),
        conflict: doubaoWorkClaim.conflict(),
        accounts: poolStatus.accounts,
        rotationStrategy: poolStatus.rotationStrategy,
        ...(poolStatus.activeAccountId === undefined ? {} : { activeAccountId: poolStatus.activeAccountId }),
        storagePath: doubaoWorkStore.path(),
        models: doubaoWorkModelOptions(settings, catalog.models),
        enabledModelIds: settings.enabledModelIds,
        contextWindowOverrides: settings.contextWindowOverrides,
        defaultReasoningEffort: settings.defaultReasoningEffort,
        quotaSupported: true,
        ...(quota === undefined ? {} : { quota }),
        quotaRefreshing: doubaoWorkQuotaRefreshing,
        ...(doubaoWorkQuotaError === undefined ? {} : { quotaError: doubaoWorkQuotaError }),
        catalogSource: catalog.source,
        catalogFetchedAt: catalog.fetchedAt,
        catalogRefreshing: doubaoWorkCatalogRefreshing,
        ...(doubaoWorkCatalogError === undefined ? {} : { catalogError: doubaoWorkCatalogError }),
        checkin,
      }
    }
    const disposeDoubaoWorkRoutes = registerDoubaoWorkRoutes(ctx, {
      store: doubaoWorkStore,
      pool: doubaoWorkAccountPool,
      settings: doubaoWorkSettings,
      getStatus: readDoubaoWorkStatus,
      knownModelIds: async () => new Set((await readDoubaoWorkCatalog()).models.map(model => model.id)),
      quotaRefresh: async () => {
        if (doubaoWorkQuotaFlight !== undefined) return doubaoWorkQuotaFlight
        const revision = ++doubaoWorkQuotaRevision
        const controller = new AbortController()
        doubaoWorkQuotaController = controller
        doubaoWorkQuotaRefreshing = true
        doubaoWorkQuotaError = undefined
        const flight = (async () => {
          let accountId: string | undefined
          try {
            const selected = await doubaoWorkAccountPool.getCredentialAccount(doubaoWorkClient.fetchFn)
            accountId = selected.account.id
            await doubaoWorkQuota.refresh(accountId, controller.signal)
          } catch (error) {
            if (revision === doubaoWorkQuotaRevision) {
              doubaoWorkQuotaError = error instanceof Error ? error.message : String(error)
            }
          } finally {
            if (revision === doubaoWorkQuotaRevision) {
              doubaoWorkQuotaRefreshing = false
            } else if (accountId !== undefined) {
              // An account replacement can race an in-flight read; never let that old Cookie repopulate quota.
              clearDoubaoWorkQuotaCache(accountId)
            }
            if (doubaoWorkQuotaController === controller) doubaoWorkQuotaController = undefined
          }
        })()
        doubaoWorkQuotaFlight = flight
        try { await flight } finally {
          if (doubaoWorkQuotaFlight === flight) doubaoWorkQuotaFlight = undefined
        }
      },
      checkinRun: async () => { await doubaoWorkCheckin.tick(true) },
      catalogRefresh: refreshDoubaoWorkCatalog,
      connectionTest: async () => ({ modelCount: (await refreshDoubaoWorkCatalog()).models.length }),
      onAccountsChanged: () => {
        doubaoWorkQuotaRevision += 1
        doubaoWorkQuotaController?.abort()
        doubaoWorkQuotaRefreshing = false
        doubaoWorkQuotaError = undefined
      },
    })
    const doubaoWorkCheckinTick = (): void => {
      void doubaoWorkCheckin.tick().catch((error) => {
        ctx.logger.warn(`[dsh-chatgpt-subscription] Doubao Work check-in tick failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    const doubaoWorkCheckinTimer = setInterval(doubaoWorkCheckinTick, DOUBAO_WORK_CHECKIN_TICK_MS)
    doubaoWorkCheckinTick()

    // ChatGPT pool mirrors into the platform store, so a pre-pool sign-in is projected as
    // primary without an import step.
    // sign-in is the primary account with no migration.
    const codexAccountPool = new CodexAccountPool({ store })
    const oauth = new OAuthService(store, { fetchFn: proxyFetch, logger: ctx.logger, pool: codexAccountPool })
    const usage = new UsageService(oauth, { fetchFn: proxyFetch })
    codexAccountPool.setModelQuota((account, now) => usage.modelQuotaFor(account.id, account.credentials, now))
    // Per-account snapshots let each card row draw its own window. The row id keys them, so
    // a token refresh cannot strand meters on the old credential.
    codexAccountPool.setQuotaSnapshot((account) => {
      const snapshot = usage.snapshotFor(account.id, account.credentials)
      return snapshot === undefined ? undefined : codexAccountQuota(snapshot)
    })
    /**
     * Optional widget board: one widget-type dir, one line-card source and three line
     * capabilities under one handle. Without the service this is a no-op. ChatGPT
     * contributes through `lines`; no ChatGPT-only quota/account source remains.
     */
    registerWidgetBoard(ctx as unknown as WidgetBoardContext, {
      // Line-to-pool mapping lives here because this scope holds every pool; the registry
      // imports no pool class. Quota reaches lines over loopback HTTP, with origin resolved
      // per read because the listener may not have bound yet.
      lines: {
        origin: () => webServerOrigin(ctx.webServer),
        pools: {
          codex: codexAccountPool,
          claude: claudeAccountPool,
          'glm-coding-plan': glmCodingPlanAccountPool,
          'step-code': stepCodeAccountPool,
          qoder: qoderAccountPool,
          'cline-pass': clinePassLine.accountPool,
          opendesign: openDesignLine.accountPool,
          'kimi-code': kimiCodeAccountPool,
          'minimax-code': minimaxCodeAccountPool,
          'command-code': commandCodeAccountPool,
          workbuddy: workBuddyAccountPool,
        },
        /**
         * The two lines whose card shows quota PER ACCOUNT get clients here; a pool row only
         * carries the account that was read. The registry imports no line. No force: one
         * reading per (line, account) per minute plus the clients' own caches.
         */
        accountQuotaClients: {
          qoder: async (credentials, { fetchFn, accountId }) => {
            const read = await loadQoderQuota(
              credentials as Parameters<typeof loadQoderQuota>[0],
              {
                fetchFn,
                // Key snapshots by pool account, not line: quota follows the account, or one row
                // draws another row's numbers.
                cacheKey: accountId,
              },
            )
            return read.ok ? read.snapshot : null
          },
          'minimax-code': async (credentials, { fetchFn, accountId }) => await fetchMinimaxTokenPlanQuota(
            credentials as Parameters<typeof fetchMinimaxTokenPlanQuota>[0],
            { fetchFn, accountId },
          ),
          workbuddy: async (_credentials, { fetchFn, accountId }) => await fetchWorkBuddyAccountQuota(
            workBuddyStore,
            fetchFn,
            false,
            accountId,
            workBuddyPreferences.status().hiddenAccountIds,
          ),
        },
      },
    })
    // Codex CLI client version: npm latest is only adopted when it is a source-verified release.
    const codexClientVersion = new CodexClientVersionResolver({ fetchFn: proxyFetchFor('codex-chatgpt') })
    const stopCodexClientVersion = codexClientVersion.start()
    // Main-turn requests continue their conversation over a WebSocket, as the official client
    // does, so history and images already sent are not uploaded again on every request.
    const codexWebSocket = new CodexWebSocketTransport({
      enabled: () => codexWebSocketEnabled(process.env, preferences.status().responsesWebSocket),
      dispatcher: (url) => proxyManager.webSocketDispatcher('codex-chatgpt', url),
      firstEventTimeoutMs: pluginConfig.codexStreamIdleTimeoutMs,
      logger: ctx.logger,
    })
    const responses = new ResponsesClient(oauth, ctx.attachments, {
      fetchFn: modelFetch['codex-chatgpt'],
      accountPool: codexAccountPool,
      localRawImages: { baseUrl: webServerOrigin(ctx.webServer) },
      onGenerationFinished: () => usage.invalidate(),
      outputVerbosity: () => preferences.status().outputVerbosity,
      fastMode: () => preferences.status().fastMode,
      reasoningSummary: () => preferences.status().reasoningSummary,
      maxImageBytes: () => preferences.status().maxImageBytes ?? null,
      codexStreamIdleTimeoutMs: pluginConfig.codexStreamIdleTimeoutMs,
      promptCache: promptCacheOverrides['codex-chatgpt'],
      webSocket: codexWebSocket,
      version: codexClientVersion,
    })
    // The live listing is authoritative; without a credential the shipped table stands in.
    const adapter = new CodexChatGptAdapter(responses, preferences, (options) => (
      oauth.credentials(undefined, { purpose: 'tool' })
        .then((credentials) => loadCodexCatalog(credentials, { fetchFn: proxyFetch, signal: options?.signal, clientVersion: codexClientVersion.current().value }))
        .catch(() => [])
    ))

    const searchSwitcher = new SearchProviderSwitcher(ctx.loader)
    /**
     * DSH's built-in fetch resolves and pins local DNS and only proxies from the process
     * env, so behind a fake-ip system proxy every web_fetch fails. While this plugin has a
     * proxy, its provider serves instead; with none, built-in keeps the tool.
     */
    let lastFetchDiagnostic: string | undefined
    /**
     * Compute from STORED preferences, never shipped defaults: defaults agree with the
     * existing entry, so an early pass reports `applied` without writing and leaves the
     * built-in provider in place with no later event to repair it.
     */
    const applyWebProviders = (): void => {
      void preferences.hydrate().then(() => {
        const current = preferences.status()
        const pluginFetch = proxyManager.resolveActiveProxyUrl() !== null
        return searchSwitcher.select(current.searchProvider, { pluginFetch, fetchProvider: fetchConfiguration.fetchProvider }).then(() => {
          const status = searchSwitcher.status()
          if (status.state === 'missing' || status.state === 'failed') return
          const reason = fetchConfiguration.fetchProvider !== 'auto' ? 'explicit configuration'
            : current.searchProvider === 'codex' ? 'Codex search selected'
            : pluginFetch ? 'active proxy detected' : 'no proxy or Codex search'
          const diagnostic = `${status.configuredFetchProvider ?? 'DSH default'} (mode=${fetchConfiguration.fetchProvider}; ${reason}; plugin limits=${fetchConfiguration.fetchMaxBodyChars} chars/${fetchConfiguration.fetchMaxResponseBytes} bytes)`
          if (diagnostic !== lastFetchDiagnostic) {
            lastFetchDiagnostic = diagnostic
            ctx.logger.info(`[dsh-chatgpt-subscription] Web fetch provider configured: ${diagnostic}`)
          }
        })
      }).catch(error => {
        ctx.logger.warn(`[dsh-chatgpt-subscription] Web provider selection could not be applied: ${error instanceof Error ? error.message : String(error)}`)
      })
    }

    // The route guard only sees model-authored tool calls. A fork inherits its route, and
    // other plugins can start children without a delegation tool, so this reader
    // reconstructs what ran from durable facts and reports it without blocking.
    const readRouteAudit = (sessionId: string): Promise<SubagentRouteAuditDto> => {
      const sessions = ctx.get('sessions') as unknown as AuditedSessions
      const target = sessions.get(sessionId)
      if (target === undefined) throw new Error(`Unknown session "${sessionId}".`)
      const agent = { session: target as unknown as PolicySession }
      const preference = readSubagentRoutingPreference({
        settings: ctx.settings,
        modelSelection: () => (ctx as unknown as { get?(name: string): unknown }).get?.('subagentModelSelection'),
        routingOverrides: readSubagentRoutingOverrides,
      })
      const allowed = effectiveAllowedRoutes(agent, preference, sessions, pluginConfig.subagentModelScope)
      const allowParentFork = allowed !== undefined && effectiveAllowParentFork(agent, preference, sessions)
      return Promise.resolve({
        sessionId,
        allowedModels: (allowed ?? []).map(route => ({ provider: route.provider, model: route.model })),
        violations: auditChildRoutes(target, sessions, allowed, { allowParentFork, enforceEmptyAllowlist: true }).map(violation => ({
          childId: violation.finding.childId,
          parentId: violation.finding.parentId ?? null,
          provider: violation.finding.provider ?? null,
          label: violation.finding.label ?? null,
          routeProvider: violation.route.provider ?? null,
          routeModel: violation.route.model ?? null,
          sameAsParent: violation.sameAsParent,
        })),
      })
    }

    // Each line answers its own local sign-in question on its own status route; nothing
    // aggregates collaborators here.
    const disposeRoutes = registerRoutes(
      ctx, oauth, usage, preferences, proxyManager, searchSwitcher, readRouteAudit, codexAccountPool, fetchConfiguration,
      // The one mutable deployment choice: the object is the writer, so a mode cannot be
      // stored without invalidating pools.
      { storage: poolStorageSettings, version: codexClientVersion })

    // Overview summary: read closures stay beside their stores, all reads are local
    // snapshots, and opening settings never triggers an upstream call.
    const routable = (accounts: readonly { authStatus?: string }[]): boolean =>
      accounts.some((account) => account.authStatus === undefined || account.authStatus === 'ok')
    const accountHintOf = (
      accounts: readonly { isPrimary?: boolean; alias?: string; email?: string; planType?: string; nickname?: string }[],
    ): string | undefined => {
      const active = accounts.find((a) => a.isPrimary) ?? accounts[0]
      if (!active) return undefined
      const label = active.alias?.trim() || active.planType?.trim() || active.nickname?.trim() || active.email?.trim()
      return label && label.length > 0 ? label : undefined
    }
    // Plan and relay lines share one summary shape: enabled, credential present, model count.
    const planLineSummary = (
      current: { enabled: boolean },
      credentials: unknown,
      options: readonly { id: string; enabled: boolean }[],
      totalModelCount: number,
    ) => {
      const enabledModels = options.filter((model) => model.enabled)
      return {
        enabled: current.enabled,
        accountCount: credentials === null || credentials === undefined ? 0 : 1,
        authenticated: credentials !== null && credentials !== undefined,
        enabledModelCount: enabledModels.length,
        totalModelCount,
        ...(enabledModels.length > 0 ? { modelIds: enabledModels.map((model) => model.id) } : {}),
      }
    }
    const poolLineSource = (
      id: string,
      providerId: string,
      readPrefs: () => { enabled?: boolean; enabledModelIds?: string[] },
      pool: { listAccounts(): Promise<readonly { authStatus?: string; isPrimary?: boolean; alias?: string; email?: string; planType?: string; nickname?: string }[]> },
      totalCount: () => number | Promise<number>,
    ): HubSummarySource => ({
      id,
      providerId,
      canToggle: true,
      read: async () => {
        const current = readPrefs()
        const accounts = await pool.listAccounts().catch(() => [])
        const total = catalogTotal(await totalCount())
        const accountHint = accountHintOf(accounts)
        return {
          enabled: current.enabled !== false,
          accountCount: accounts.length,
          authenticated: routable(accounts),
          enabledModelCount: total === null ? null : Math.min(current.enabledModelIds?.length ?? 0, total),
          totalModelCount: total,
          ...(accountHint ? { accountHint } : {}),
          ...(current.enabledModelIds?.length ? { modelIds: current.enabledModelIds } : {}),
        }
      },
    })
    const planLineSource = <TSettings extends { enabled: boolean }>(
      id: string,
      providerId: string,
      settingsStore: { read(): Promise<TSettings> },
      credStore: { read(): Promise<unknown> },
      optionsOf: (settings: TSettings) => readonly { id: string; enabled: boolean }[],
      totalModelCount: number,
      extra?: { authenticated?: boolean },
    ): HubSummarySource => ({
      id,
      providerId,
      canToggle: true,
      read: async () => {
        const [current, credentials] = await Promise.all([settingsStore.read(), credStore.read()])
        return { ...planLineSummary(current, credentials, optionsOf(current), totalModelCount), ...extra }
      },
    })
    const hubSources: HubSummarySource[] = [
      {
        id: 'chatgpt',
        providerId: PROVIDER_ID,
        canToggle: true,
        read: async () => {
          const current = preferences.status()
          const accounts = await codexAccountPool.listAccounts().catch(() => [])
          const accountHint = accountHintOf(accounts)
          return {
            enabled: current.enabled !== false,
            accountCount: accounts.length,
            authenticated: routable(accounts),
            enabledModelCount: current.visibleModelIds.length,
            totalModelCount: CODEX_MODEL_CATALOG.length,
            ...(accountHint ? { accountHint } : {}),
            ...(current.visibleModelIds.length > 0 ? { modelIds: current.visibleModelIds } : {}),
          }
        },
      },
      poolLineSource('command-code', COMMAND_CODE_PROVIDER_ID, () => commandCodePreferences.status(), commandCodeAccountPool, async () => (await commandCodeModelSettings.read()).catalogModels.length),
      poolLineSource('kimi-code', KIMI_CODE_PROVIDER_ID, () => kimiCodePreferences.status(), kimiCodeAccountPool, async () => (await kimiCodeModelSettings.read()).catalogModels.length),
      poolLineSource('minimax-code', MINIMAX_CODE_PROVIDER_ID, () => minimaxCodePreferences.status(), minimaxCodeAccountPool, minimaxCodeCatalogSize),
      poolLineSource('claude', CLAUDE_PROVIDER_ID, () => claudePreferences.status(), claudeAccountPool, () => getCachedClaudeCatalog().length),
      {
        id: 'claude-api', providerId: CLAUDE_API_PROVIDER_ID, canToggle: true,
        read: async () => {
          const [current, data] = await Promise.all([claudeApiSettings.read(), claudeApiPool.read().catch(() => null)])
          const accounts = data?.accounts ?? []
          if (accounts.length === 0) {
            return {
              enabled: current.enabled,
              accountCount: 0,
              authenticated: false,
              enabledModelCount: null,
              totalModelCount: null,
            }
          }
          await claudeApiCatalog.warm()
          const snapshot = claudeApiCatalog.snapshot()
          const models = claudeApiModelOptions(snapshot.entries, current, snapshot.live)
          const enabledModels = models.filter(model => model.enabled)
          const total = catalogTotal(models.length)
          const summaries = data === null ? [] : claudeApiPool.summariesOf(data)
          const accountHint = accountHintOf(summaries)
          return {
            enabled: current.enabled,
            accountCount: accounts.length,
            authenticated: routable(summaries),
            ...(accountHint ? { accountHint } : {}),
            enabledModelCount: enabledModels.length,
            totalModelCount: total,
            ...(enabledModels.length > 0 ? { modelIds: enabledModels.map(model => model.id) } : {}),
          }
        },
      },
      poolLineSource('glm-coding-plan', GLM_CODING_PLAN_PROVIDER_ID, () => glmCodingPlanPreferences.status(), glmCodingPlanAccountPool, glmCodingPlanCatalogSize),
      {
        id: 'ollama',
        providerId: OLLAMA_PROVIDER_ID,
        canToggle: true,
        read: async () => {
          const accounts = await ollamaAccountPool.listAccounts().catch(() => [])
          const current = await ollamaModelSettings.read()
          const total = catalogTotal(current.catalogModels.length)
          // Selection is tri-state: null means every synced model, [] switches all off.
          const selected = current.enabledModelIds === null ? total : current.enabledModelIds.length
          const accountHint = accountHintOf(accounts)
          const modelIds = current.enabledModelIds ?? current.catalogModels.map(model => model.id)
          return {
            enabled: current.enabled !== false,
            accountCount: accounts.length,
            authenticated: routable(accounts),
            enabledModelCount: total === null || selected === null ? null : Math.min(selected, total),
            totalModelCount: total,
            ...(accountHint ? { accountHint } : {}),
            ...(modelIds.length > 0 ? { modelIds } : {}),
          }
        },
      },
      {
        // ACP has no pool; accountCount is the CLI's one account (0 until it answers), and
        // model counts come from the rehydrated catalogue.
        id: 'antigravity-acp',
        providerId: ANTIGRAVITY_ACP_PROVIDER_ID,
        canToggle: true,
        read: async () => {
          const current = await antigravityAcpSettings.read()
          // The switch is answered before anything is probed. This card is polled
          // by the settings page every time it opens, and the sign-in probe costs a
          // A disabled line must not launch agy just to decorate a card.
          if (!current.enabled) {
            return {
              enabled: false,
              accountCount: 0,
              authenticated: false,
              enabledModelCount: null,
              totalModelCount: null,
            }
          }
          const catalog = await antigravityAcpCatalog.rehydrate()
          const total = catalog === undefined ? null : catalogTotal(catalog.models.length)
          const selected = current.enabledModelIds === null ? total : current.enabledModelIds.length
          // Never block the overview on spawning agy; answer from cache and warm stale data in background.
          const cachedAuth = antigravityAcpAuth.peek()
          if (cachedAuth === undefined) {
            void antigravityAcpAuth.read().catch(() => undefined)
          }
          const authenticated = cachedAuth?.authenticated === true
          const modelIds = current.enabledModelIds ?? catalog?.models.map(model => model.id) ?? []
          return {
            enabled: true,
            accountCount: authenticated ? 1 : 0,
            authenticated,
            enabledModelCount: total === null || selected === null ? null : Math.min(selected, total),
            totalModelCount: total,
            ...(modelIds.length > 0 ? { modelIds } : {}),
          }
        },
      },
      poolLineSource('step-code', STEP_CODE_PROVIDER_ID, () => stepCodePreferences.status(), stepCodeAccountPool, stepCodeCatalogSize),
      // Cline Pass is appended last so no existing card position moves.
      clinePassLine.hubSource,
      // Qoder appends after, keeping existing card order.
      {
        id: 'qoder',
        providerId: QODER_PROVIDER_ID,
        canToggle: true,
        read: async () => {
          const current = qoderPreferences.status()
          const accounts = await qoderAccountPool.listAccounts().catch(() => [])
          const region = accounts.find((account) => account.isPrimary)?.region
            ?? accounts[0]?.region
            ?? 'global'
          const catalog = cachedQoderModelCatalog(region)
          const total = catalogTotal(catalog.length)
          const selected = convergeQoderSelection(
            current.enabledModelIds,
            qoderCatalogIsLive(region),
            catalog,
          )
          const accountHint = accountHintOf(accounts)
          const modelIds = selected ?? catalog.map(model => model.id)
          return {
            enabled: current.enabled !== false,
            accountCount: accounts.length,
            authenticated: routable(accounts),
            enabledModelCount: total === null
              ? null
              : selected === null
                ? total
                : Math.min(selected.length, total),
            totalModelCount: total,
            ...(accountHint ? { accountHint } : {}),
            ...(modelIds.length > 0 ? { modelIds } : {}),
          }
        },
      },
      // OpenDesign appends after, keeping existing card order.
      openDesignLine.hubSource,
      poolLineSource('workbuddy', WORKBUDDY_PROVIDER_ID, () => workBuddyPreferences.status(), workBuddyAccountPool, () => getCachedWorkBuddyCatalog().length),
      {
        id: 'codearts', providerId: CODEARTS_PROVIDER_ID, canToggle: true,
        read: async () => {
          const [current, accounts] = await Promise.all([
            codeartsSettings.read(),
            codeartsPool.listAccounts().catch(() => []),
          ])
          const enabledModels = codeartsCatalogModelOptions(codeartsCatalog.current(), current, codeartsCatalog.isLive()).filter(model => model.enabled)
          return {
            enabled: current.enabled,
            accountCount: accounts.length,
            authenticated: accounts.length > 0,
            enabledModelCount: enabledModels.length,
            totalModelCount: codeartsCatalog.current().length,
            ...(enabledModels.length > 0 ? { modelIds: enabledModels.map(model => model.id) } : {}),
          }
        },
      },
      planLineSource('qianwen-token-plan', QIANWEN_PROVIDER_ID, qianwenSettings, qianwenStore, qianwenCatalogModelOptions, QIANWEN_MODEL_CATALOG.length),
      {
        id: 'relayone', providerId: RELAYONE_PROVIDER_ID, canToggle: true,
        read: async () => {
          const [current, accounts] = await Promise.all([relayOneSettings.read(), relayOnePool.listAccounts().catch(() => [])])
          if (accounts.length === 0) {
            return {
              enabled: current.enabled,
              accountCount: 0,
              authenticated: false,
              enabledModelCount: null,
              totalModelCount: null,
            }
          }
          await relayOneCatalog.warm()
          const models = relayOneModelOptions(relayOneCatalog.snapshot().entries, current).filter(model => model.kind === 'chat')
          const enabledModels = models.filter(model => model.enabled)
          const total = catalogTotal(models.length)
          const accountHint = accountHintOf(accounts)
          return {
            enabled: current.enabled,
            accountCount: accounts.length,
            authenticated: true,
            enabledModelCount: enabledModels.length,
            totalModelCount: total,
            ...(accountHint ? { accountHint } : {}),
            ...(enabledModels.length > 0 ? { modelIds: enabledModels.map(model => model.id) } : {}),
          }
        },
      },
      {
        id: 'aws-quick', providerId: AWS_QUICK_PROVIDER_ID, canToggle: true,
        read: async () => {
          const current = await awsQuickSettings.read()
          const auth = awsQuickOutpost.cachedAuth()
          const poolAccounts = await awsQuickPool.statuses().catch(() => [])
          const modelIds = current.enabledModelIds ?? QUICK_MODELS.map(model => model.id)
          return {
            enabled: current.enabled,
            accountCount: auth.authenticated ? 1 + poolAccounts.filter(account => account.kind === 'external').length : 0,
            authenticated: auth.authenticated,
            enabledModelCount: modelIds.length,
            totalModelCount: QUICK_MODELS.length,
            ...(modelIds.length > 0 ? { modelIds } : {}),
          }
        },
      },
      {
        id: 'opencode-go', providerId: OPENCODE_GO_PROVIDER_ID, canToggle: true,
        read: async () => {
          const [current, data] = await Promise.all([openCodeGoSettings.read(), openCodeGoPool.read()])
          const activeId = current.selectedAccountId ?? data.activeAccountId ?? data.accounts.find(account => account.isPrimary)?.id ?? data.accounts[0]?.id
          if (activeId !== undefined) await openCodeGoCatalog.restore(activeId)
          const accounts = openCodeGoPool.summariesOf(data)
          const models = openCodeGoModelOptions(openCodeGoCatalog.snapshot().entries, current)
          const enabledModels = models.filter(model => model.enabled)
          const accountHint = accountHintOf(accounts)
          return {
            enabled: current.enabled, accountCount: accounts.length, authenticated: accounts.length > 0,
            enabledModelCount: enabledModels.length, totalModelCount: catalogTotal(models.length),
            ...(accountHint ? { accountHint } : {}),
            ...(enabledModels.length > 0 ? { modelIds: enabledModels.map(model => model.id) } : {}),
          }
        },
      },
      {
        id: 'sub2api', providerId: SUB2API_PROVIDER_ID, canToggle: true,
        read: async () => {
          const [current, data] = await Promise.all([sub2ApiSettings.read(), sub2ApiPool.read()])
          const activeId = data.activeAccountId ?? data.accounts.find(account => account.isPrimary)?.id ?? data.accounts[0]?.id
          if (activeId !== undefined) await sub2ApiCatalog.restore(activeId)
          const accounts = sub2ApiPool.summariesOf(data)
          const models = sub2ApiModelOptions(sub2ApiCatalog.snapshot().entries, current)
          const enabledModels = models.filter(model => model.enabled)
          const accountHint = accountHintOf(accounts)
          return {
            enabled: current.enabled, accountCount: accounts.length, authenticated: accounts.length > 0,
            enabledModelCount: enabledModels.length, totalModelCount: catalogTotal(models.length),
            ...(accountHint ? { accountHint } : {}),
            ...(enabledModels.length > 0 ? { modelIds: enabledModels.map(model => model.id) } : {}),
          }
        },
      },
      {
        id: 'copilot', providerId: COPILOT_PROVIDER_ID, canToggle: true,
        read: async () => {
          const [current, data] = await Promise.all([copilotSettings.read(), copilotPool.read()])
          const activeId = current.selectedAccountId ?? data.activeAccountId ?? data.accounts.find(account => account.isPrimary)?.id ?? data.accounts[0]?.id
          if (activeId !== undefined) await copilotCatalog.warm(activeId)
          const accounts = copilotPool.summariesOf(data)
          const snapshot = copilotCatalog.snapshot()
          const models = convergeCopilotSelection(snapshot.models, current.enabledModelIds, snapshot.source)
          const accountHint = accountHintOf(accounts)
          return {
            enabled: current.enabled, accountCount: accounts.length, authenticated: accounts.length > 0,
            enabledModelCount: models.length, totalModelCount: catalogTotal(models.length),
            ...(accountHint ? { accountHint } : {}),
            ...(models.length > 0 ? { modelIds: models.map(model => model.id) } : {}),
          }
        },
      },
      planLineSource('volcengine-ark', VOLCENGINE_ARK_PROVIDER_ID, arkSettings, arkStore, arkCatalogModelOptions, ARK_MODEL_CATALOG.length),
      planLineSource('qianfan-token-plan', QIANFAN_TOKEN_PLAN_PROVIDER_ID, qianfanSettings, qianfanStore, qianfanCatalogModelOptions, QIANFAN_MODEL_CATALOG.length),
      planLineSource('longcat', LONGCAT_PROVIDER_ID, longcatSettings, longcatStore, current => { const s = longcatCatalog.snapshot(); return longcatModelOptions(s.entries, current, s.source) }, LONGCAT_MODEL_CATALOG.length),
      planLineSource('xiaomi-mimo', XIAOMI_MIMO_PROVIDER_ID, xiaomiMimoSettings, xiaomiMimoStore, xiaomiMimoCatalogModelOptions, XIAOMI_MIMO_MODEL_CATALOG.length),
      planLineSource('grok', GROK_PROVIDER_ID, grokSettings, grokStore, current => { const s = grokCatalog.snapshot(); return grokModelOptions(s.entries, current, s.source) }, GROK_MODEL_CATALOG.length),
      planLineSource('tencent-tokenhub', TENCENT_TOKENHUB_PROVIDER_ID, tokenHubSettings, tokenHubStore, tokenHubCatalogModelOptions, TOKENHUB_MODEL_CATALOG.length),
      planLineSource('alibaba-token-plan', ALIBABA_TOKEN_PLAN_PROVIDER_ID, atpSettings, atpStore, atpCatalogModelOptions, ATP_MODEL_CATALOG.length),
      // Keyless is usable, not unauthenticated: free models need no key.
      planLineSource('opencode-zen', OPENCODE_ZEN_PROVIDER_ID, zenSettings, zenStore, current => openCodeZenModelOptions(zenCatalog.entriesNow(), current), OPENCODE_ZEN_MODEL_CATALOG.length, { authenticated: true }),
      {
        id: 'chatgpt-api', providerId: CHATGPT_API_PROVIDER_ID, canToggle: true,
        read: async () => {
          const [current, data] = await Promise.all([chatgptApiSettings.read(), chatgptApiPool.read().catch(() => null)])
          const accounts = data?.accounts ?? []
          if (accounts.length === 0) {
            return {
              enabled: current.enabled, accountCount: 0, authenticated: false,
              enabledModelCount: null, totalModelCount: null,
            }
          }
          await chatgptApiCatalog.warm()
          const snapshot = chatgptApiCatalog.snapshot()
          const models = chatGptApiModelOptions(snapshot.entries, current, snapshot.live)
          const enabledModels = models.filter(model => model.enabled)
          const summaries = data === null ? [] : chatgptApiPool.summariesOf(data)
          const accountHint = accountHintOf(summaries)
          return {
            enabled: current.enabled,
            accountCount: accounts.length,
            authenticated: routable(summaries),
            ...(accountHint ? { accountHint } : {}),
            enabledModelCount: enabledModels.length,
            totalModelCount: catalogTotal(models.length),
            ...(enabledModels.length > 0 ? { modelIds: enabledModels.map(model => model.id) } : {}),
          }
        },
      },
      planLineSource('vercel-token-pass', VERCEL_TOKEN_PASS_PROVIDER_ID, vercelTokenPassSettings, vercelTokenPassStore, current => {
        const snapshot = vercelTokenPassCatalog.snapshot()
        return vercelTokenPassModelOptions(snapshot.entries, current)
      }, VERCEL_TOKEN_PASS_MODEL_CATALOG.length),
      planLineSource('composio', COMPOSIO_PROVIDER_ID, composioSettings, composioStore, composioCatalogModelOptions, COMPOSIO_MODEL_CATALOG.length),
      {
        id: 'doubao-work', providerId: DOUBAO_WORK_PROVIDER_ID, canToggle: true,
        read: async () => {
          const status = await readDoubaoWorkStatus()
          const enabledModels = status.models.filter(model => model.enabled)
          return {
            enabled: status.enabled,
            accountCount: status.accounts.length,
            authenticated: status.accounts.length > 0,
            enabledModelCount: enabledModels.length,
            totalModelCount: catalogTotal(status.models.length),
            ...(enabledModels.length > 0 ? { modelIds: enabledModels.map(model => model.id) } : {}),
          }
        },
      },
    ]
    const disposeHubOverview = registerHubOverviewRoutes(ctx, hubSources)
    // Update check/apply belongs to the page, not a line. Host proxy fetch is required
    // here; one-tap install uses pluginManager and degrades to command-only when absent.
    const disposeUpdateRoutes = registerUpdateRoutes(ctx, { fetchFn: proxyFetch, scheduler: true })
    const disposeAdapter = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
    // Read the volatile switch once at registration: the tool table feeds Kimi's prefix
    // cache, so changes require a reload. Default-on keeps existing declarations stable.
    const mediaToolsEnabled = pluginConfig.mediaTools?.get() !== false
    /**
     * Media tools are registered only for a line that is both enabled and has its own
     * image-tool switch on. Registration reads the startup snapshot, like the global
     * media switch; a later change applies on the next plugin load.
     */
    const codexImageGate = mediaToolsEnabled
      ? preferences.hydrate().then(() => preferences.status().enabled !== false && preferences.status().imageTools === true)
      : false
    registerToolWhenEnabled(
      ctx,
      createCodexImageTool(oauth, ctx.attachments, { fetchFn: proxyFetch }),
      codexImageGate,
      'dsh-chatgpt-subscription: Codex image tool',
    )
    // Dots starts real work in the user's account, so the tool family is registered
    // but every call re-checks the opt-in switch before it reaches ChatGPT.
    const disposeDotsTools = createCodexDotsTools(oauth, preferences, { fetchFn: proxyFetch })
      .map(tool => ctx.tools.register(tool))
    // Kimi video ingress: needs the calling session's route before attaching.
    const kimiVideoGate = mediaToolsEnabled
      ? kimiCodePreferences.ready().then(() => kimiCodePreferences.status().enabled !== false)
      : false
    const kimiVideoTool = createKimiVideoTool(ctx, { fetchFn: proxyFetchFor('kimi-code') })
    offerToModelsWhenEnabled(
      ctx, kimiVideoTool, kimiVideoGate, servesKimiVideoTool, loadAgentToolRegistry,
      'dsh-chatgpt-subscription: Kimi video tool',
    )
    /**
     * MiniMax media tools ride Matrix and use this line's pooled credential. The
     * image generator additionally follows its own switch; video and audio tools
     * follow only the line switch and the global media switch.
     */
    const minimaxMediaState = mediaToolsEnabled
      ? minimaxCodePreferences.ready().then(() => minimaxCodePreferences.status())
      : null
    const minimaxLineGate = minimaxMediaState === null
      ? false
      : minimaxMediaState.then(settings => settings.enabled !== false)
    const minimaxImageGate = minimaxMediaState === null
      ? false
      : minimaxMediaState.then(settings => settings.enabled !== false && settings.imageTools === true)
    const minimaxUnderstandTool = createMinimaxUnderstandVideoTool(ctx, { fetchFn: proxyFetchFor('minimax-code'), pool: minimaxCodeAccountPool })
    offerToModelsWhenEnabled(
      ctx, minimaxUnderstandTool, minimaxLineGate,
      selection => selection.provider === MINIMAX_CODE_PROVIDER_ID,
      loadAgentToolRegistry, 'dsh-chatgpt-subscription: MiniMax video understanding tool',
    )
    registerToolWhenEnabled(
      ctx,
      createMinimaxGenerateVideoTool(ctx, { fetchFn: proxyFetchFor('minimax-code'), pool: minimaxCodeAccountPool }),
      minimaxLineGate,
      'dsh-chatgpt-subscription: MiniMax video generation tool',
    )
    if (mediaToolsEnabled) {
      for (const tool of createMinimaxMediaTools(ctx, { fetchFn: proxyFetchFor('minimax-code'), pool: minimaxCodeAccountPool })) {
        const gate = tool.name === MINIMAX_GENERATE_IMAGE_TOOL_NAME ? minimaxImageGate : minimaxLineGate
        registerToolWhenEnabled(ctx, tool, gate, 'dsh-chatgpt-subscription: ' + tool.name)
      }
    }
    // RelayOne media uses the global media switch, the line switch and the image
    // switch for its image tool; the video tool follows the line switch only.
    const relayOneMediaStores = { store: relayOneStore, settingsStore: relayOneSettings, catalog: relayOneCatalog, pool: relayOnePool }
    const relayOneMediaState = mediaToolsEnabled ? relayOneSettings.read().catch(() => null) : null
    const relayOneImageGate = relayOneMediaState === null
      ? false
      : relayOneMediaState.then(settings => settings !== null && settings.enabled && settings.imageTools === true)
    const relayOneVideoGate = relayOneMediaState === null
      ? false
      : relayOneMediaState.then(settings => settings !== null && settings.enabled)
    registerToolWhenEnabled(
      ctx,
      createRelayOneImageTool(ctx.attachments, relayOneMediaStores, { fetchFn: proxyFetchFor(RELAYONE_PROVIDER_ID) }),
      relayOneImageGate,
      'dsh-chatgpt-subscription: RelayOne image tool',
    )
    registerToolWhenEnabled(
      ctx,
      createRelayOneVideoTool(ctx, relayOneMediaStores, { fetchFn: proxyFetchFor(RELAYONE_PROVIDER_ID) }),
      relayOneVideoGate,
      'dsh-chatgpt-subscription: RelayOne video tool',
    )
    const sub2ApiMediaState = mediaToolsEnabled ? sub2ApiSettings.read().catch(() => null) : null
    const sub2ApiImageGate = sub2ApiMediaState === null
      ? false
      : sub2ApiMediaState.then(settings => settings !== null && settings.enabled && settings.imageTools === true)
    registerToolWhenEnabled(
      ctx,
      createSub2ApiImageTool(ctx.attachments, { pool: sub2ApiPool, settingsStore: sub2ApiSettings }, { fetchFn: proxyFetchFor(SUB2API_PROVIDER_ID) }),
      sub2ApiImageGate,
      'dsh-chatgpt-subscription: Sub2API image tool',
    )
    const grokMediaState = mediaToolsEnabled ? grokSettings.read().catch(() => null) : null
    const grokImageGate = grokMediaState === null
      ? false
      : grokMediaState.then(settings => settings !== null && settings.enabled && settings.imageTools === true)
    const grokVideoGate = grokMediaState === null
      ? false
      : grokMediaState.then(settings => settings !== null && settings.enabled)
    registerToolWhenEnabled(
      ctx,
      createGrokImageTool(ctx.attachments, grokPool, { fetchFn: proxyFetchFor(GROK_PROVIDER_ID) }),
      grokImageGate,
      'dsh-chatgpt-subscription: Grok image tool',
    )
    registerToolWhenEnabled(
      ctx,
      createGrokVideoTool(ctx, grokPool, { fetchFn: proxyFetchFor(GROK_PROVIDER_ID) }),
      grokVideoGate,
      'dsh-chatgpt-subscription: Grok video tool',
    )
    // Qwen media uses the same plan key against native generation endpoints. Image
    // generation is explicitly opt-in; video follows the global and line switches.
    const qianwenMediaState = mediaToolsEnabled ? qianwenSettings.read().catch(() => null) : null
    const qianwenImageGate = qianwenMediaState === null
      ? false
      : qianwenMediaState.then(settings => settings !== null && settings.enabled && settings.imageTools === true)
    const qianwenVideoGate = qianwenMediaState === null
      ? false
      : qianwenMediaState.then(settings => settings !== null && settings.enabled)
    const qianwenMediaStores = { store: qianwenStore, settingsStore: qianwenSettings }
    registerToolWhenEnabled(
      ctx,
      createQianwenImageTool(ctx.attachments, qianwenMediaStores, { fetchFn: proxyFetchFor(QIANWEN_PROVIDER_ID) }),
      qianwenImageGate,
      'dsh-chatgpt-subscription: Qwen image tool',
    )
    registerToolWhenEnabled(
      ctx,
      createQianwenVideoTool(ctx, qianwenMediaStores, { fetchFn: proxyFetchFor(QIANWEN_PROVIDER_ID) }),
      qianwenVideoGate,
      'dsh-chatgpt-subscription: Qwen video tool',
    )

    // Rebind providers when web reloads without resetting the saved selection.
    ctx.inject(['web'], ctx => {
      ctx.web.registerSearchProvider(createCodexSearchProvider(oauth, { fetchFn: proxyFetch }))
      ctx.web.registerFetchProvider(createCodexFetchProvider({
        fetchFn: proxyFetch,
        maxBodyChars: fetchConfiguration.fetchMaxBodyChars,
        maxResponseBytes: fetchConfiguration.fetchMaxResponseBytes,
      }))
      /**
       * Registering is safe; selecting rewrites web config, restarts it and unloads
       * consumers, which the host audits as UNLOADING. Defer past the audit; readiness and
       * later changes still reconcile.
       */
      setTimeout(applyWebProviders, 0)
    })

    // Any preference can change selection (search backend, proxy); selection re-reads
    // the hydrated store, so it acts on the changed document.
    const disposePreferenceWatch = preferences.watch(() => applyWebProviders())

    // Reconcile on launcher readiness and service injection; no timer or user toggle
    // should be needed to repair a startup race.
    const appReady = ctx.get('appReady') as { onReady(listener: () => void): () => void } | undefined
    const disposeReadyWatch = appReady?.onReady(() => applyWebProviders())

    // A proxy discovered after startup must re-select, or the built-in provider keeps the
    // tool and every unreachable fetch fails for the process lifetime.
    const disposeProxyWatch = proxyManager.onSystemProxyDetected(() => {
      applyWebProviders()
    })

    // These triggers are outside this plugin's timing, and a selection holds only while
    // the loader keeps its config. The timer needs no event and repairs a discarded write.
    const disposeWebProviderReconciler = startWebProviderReconciler({ reconcile: () => applyWebProviders() })

    return () => {
      searchSwitcher.dispose()
      disposeReadyWatch?.()
      disposeProxyWatch()
      disposePreferenceWatch()
      disposeWebProviderReconciler()
      for (const dispose of disposeDotsTools.reverse()) dispose()
      disposeAdapter()
      disposeRoutes()
      disposeHubOverview()
      disposeUpdateRoutes()
      disposeOllamaRoutes()
      ollamaClaim.dispose()
      disposeAntigravityAcpRoutes()
      antigravityAcpClaim.dispose()
      disposeAntigravityAcpSubagent?.()
      void antigravityAcpLogin.dispose().catch(() => undefined)
      void antigravityAcpAdapter.dispose().catch(() => undefined)
      disposeCommandCodeRoutes()
      commandCodeClaim.dispose()
      disposeKimiCodeRoutes()
      kimiCodeClaim.dispose()
      kimiSpeedAffinity.flush()
      disposeMinimaxCodeRoutes()
      minimaxCodeClaim.dispose()
      clearInterval(minimaxCodeCheckinTimer)
      disposeClaudeRoutes()
      claudeClaim.dispose()
      disposeGlmCodingPlanRoutes()
      glmCodingPlanClaim.dispose()
      oauth.dispose()
      codexWebSocket.dispose()
      stopCodexClientVersion()
      proxyManager.dispose()
      disposeStepCodeRoutes()
      stepCodeClaim.dispose()
      clinePassLine.dispose()
      disposeQoderRoutes()
      qoderClaim.dispose()
      openDesignLine.dispose()
      disposeWorkBuddyRoutes()
      workBuddyClaim.dispose()
      clearInterval(workBuddyCheckinTimer)
      clearInterval(workBuddyAutomationTimer)
      for (const dispose of workBuddyToolDisposers.values()) dispose()
      workBuddyToolDisposers.clear()
      disposeQianwenRoutes()
      qianwenClaim.dispose()
      disposeCodeartsRoutes()
      codeartsLogin.dispose()
      codeartsClaim.dispose()
      disposeRelayOneRoutes()
      relayOneClaim.dispose()

      disposeClaudeApiRoutes()
      if (claudeApiPreferences === claudeApiSettings) {
        claudeApiPreferences = undefined
        claudeApiServerCompactionEnabled = true
        claudeApiServerCompactionReadAt = 0
      }
      claudeApiClaim.dispose()
      stopClaudeApiVersion()
      disposeChatGptApiRoutes()
      chatgptApiClaim.dispose()
      disposeAwsQuickRoutes()
      awsQuickClaim.dispose()
      void awsQuickAdapter.dispose().catch(() => undefined)
      disposeOpenCodeGoRoutes()
      openCodeGoClaim.dispose()
      disposeSub2ApiRoutes()
      sub2ApiClaim.dispose()
      disposeCopilotRoutes()
      copilotClaim.dispose()
      disposeArkRoutes()
      arkClaim.dispose()
      disposeQianfanRoutes()
      qianfanClaim.dispose()
      disposeLongcatRoutes()
      longcatClaim.dispose()
      disposeXiaomiMimoRoutes()
      xiaomiMimoClaim.dispose()
      disposeGrokRoutes()
      grokClaim.dispose()
      disposeTokenHubRoutes()
      tokenHubClaim.dispose()
      disposeAtpRoutes()
      atpClaim.dispose()
      disposeZenRoutes()
      zenClaim.dispose()
      disposeVercelTokenPassRoutes()
      vercelTokenPassClaim.dispose()
      disposeComposioRoutes()
      composioClaim.dispose()
      disposeDoubaoWorkRoutes()
      doubaoWorkClaim.dispose()
      clearInterval(doubaoWorkCheckinTimer)
    }
  }, 'dsh-chatgpt-subscription: adapter, routes, and lifecycle')
}

/** Bounded CLI sign-in probe that always cleans up; the overview asks every card at once. */
async function probeAuthWithLaunch(
  resolveLaunch: () => Promise<AcpLaunch>,
): Promise<{ authenticated: boolean; method?: string; tier?: { id: string; name: string } }> {
  let client: AcpClient | undefined
  try {
    const launch = await resolveLaunch()
    client = new AcpClient({ command: launch.command, args: launch.args, proxyEnv: launch.proxyEnv, cwd: process.cwd() })
    return await probeAuth(client, AbortSignal.timeout(AUTH_PROBE_BUDGET_MS))
  } finally {
    await client?.dispose().catch(() => undefined)
  }
}

export {
  RELAY_PROBE_ENV,
  RELAY_PROBE_FILE_ENV,
  RELAY_PROBE_FILE_NAME,
  RELAY_PROBE_MAX_BYTES,
  RELAY_SOURCE_KINDS,
  RelayProbe,
  createFileRelayProbeSink,
  installRelayProbe,
  relayProbeEnabled,
  relayProbeEnvFile,
  relayProbeEnvValue,
  relayProbeLogPath,
} from './host/infra/network/relay-probe.ts'
export type {
  AgentsLookup,
  ProbeAgent,
  ProbeEvent,
  ProbeSession,
  RelayProbeContext,
  RelayProbeOptions,
  RelayProbeSink,
} from './host/infra/network/relay-probe.ts'
export {
  DEFAULT_GUARD_OPTIONS,
  RESUME_HINT,
  RESUME_HINT_STRICT,
  collapseScore,
  installReasoningCollapseGuard,
  resolveGuardOptions,
} from './host/runtime/reasoning-collapse-guard/index.ts'
export {
  ANCHOR_CONSECUTIVE_ERROR_THRESHOLD,
  ANCHOR_CONTEXT_WATERMARKS,
  ANCHOR_MIN_PERIODIC_TOKENS,
  ANCHOR_REFERENCE_WINDOW,
  ANCHOR_STEP_INTERVAL,
  ANCHOR_TIER_SPECS,
  DEEPSEEK_OFFICIAL_PROVIDERS,
  DEEPSEEK_V41_FLASH_ANCHOR_PREFIX,
  DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
  DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION,
  DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT,
  DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND,
  EFFORT_DRIFT_WARN_MIN_TOKENS,
  OBSERVATION_HEADER_PREFIX,
  OBSERVATION_TAG_MIN_CHARS,
  OBSERVATION_TAG_TOOLS,
  buildObservationHeader,
  compactGoalSummary,
  createStateAnchorSessionStore,
  deriveAnchorSchedule,
  effectivePeriodicInterval,
  installDeepSeekV41FlashDiscipline,
  installDeepSeekV41FlashObservationTagger,
  installDeepSeekV41FlashOptimizations,
  installDeepSeekV41FlashStateAnchor,
  isDeepSeekV41Flash,
  isDeepSeekV41FlashScope,
  isDeepSeekV41FlashSession,
  readScopeRoute,
  readSessionRoute,
  renderStateAnchorText,
  resolveDeepSeekV41FlashOptimizationEnabled,
} from './host/runtime/deepseek-v41-flash/index.ts'
export type {
  AnchorScheduleSpec,
  AnchorTier,
  DeepSeekV41FlashConfigFields,
  DeepSeekV41FlashOptimizationHandle,
  DeepSeekV41FlashOptimizationOptions,
  DerivedAnchorSchedule,
  DetectedRoute,
  StateAnchorMode,
  StateAnchorOptions,
  StateAnchorSessionStore,
} from './host/runtime/deepseek-v41-flash/index.ts'
export {
  OPEN_MODEL_ANCHOR_PREFIX,
  OPEN_MODEL_ANCHOR_SOURCE_KIND,
  OPEN_MODEL_CONSECUTIVE_ERROR_THRESHOLD,
  OPEN_MODEL_GUARD_NOTICE_SOURCE_KIND,
  OPEN_MODEL_PROFILES,
  READ_ONLY_SPIN_HIGH_CONTEXT_TOKENS,
  anchorTierOfCamp,
  bareOpenModelId,
  installOpenModelDiscipline,
  installOpenModelObservationGuard,
  installOpenModelStateAnchor,
  installOpenModelsOptimizations,
  isDeepSeekV4NonV41Model,
  isGlm54OpenModel,
  isGlm5OpenModel,
  isKimiK31OpenModel,
  isKimiOpenModel,
  isLongSparseOpenModel,
  isMimoOpenModel,
  isMinimaxM4OpenModel,
  isMinimaxOpenModel,
  isOpenModelCacheWarmupProtected,
  isOpenModelPrefixCacheProtected,
  isOpenModelSessionPrefixCacheProtected,
  isQwenOpenModel,
  isStepOpenModel,
  matchOpenModelProfile,
  matchOpenModelScope,
  matchOpenModelSession,
  renderOpenModelStateAnchorText,
  resolveEffectiveOpenModelAnchorMode,
  resolveOpenModelsOptimizationEnabled,
  resolveOpenModelsStateAnchorMode,
  stripEscAnsiSequences,
} from './host/runtime/open-models/index.ts'
export type {
  AttentionArchitectureCamp,
  OpenModelAnchorTier,
  OpenModelDisciplineOptions,
  OpenModelFamily,
  OpenModelObservationGuardOptions,
  OpenModelProfile,
  OpenModelStateAnchorOptions,
  OpenModelsOptimizationConfigFields,
  OpenModelsOptimizationHandle,
  OpenModelsOptimizationOptions,
  OpenModelsStateAnchorSetting,
} from './host/runtime/open-models/index.ts'
export type {
  GuardAgentLike,
  GuardChunk,
  GuardOptions,
  GuardStreamOptions,
  ReasoningCollapseContext,
  ResolvedGuardOptions,
} from './host/runtime/reasoning-collapse-guard/index.ts'
export { ProxyManager, detectSystemProxy } from './host/infra/network/proxy-manager.ts'
export {
  DEFAULT_PARENT_FORK_TOOLS,
  DEFAULT_SUBAGENT_INHERIT_TOOLS,
  SUBAGENT_MODEL_SELECTION_NAMESPACE,
  SUBAGENT_POLICY_EVENT,
  authorizedRoutesFor,
  createSubagentAuthorization,
  delegationDenialReason,
  delegationModeOf,
  effectiveAllowParentFork,
  inheritOverrideReason,
  inheritRouteDenialReason,
  inheritedRouteOf,
  installSubagentModelAuthorization,
  normalizeDelegationToolNames,
  normalizeInheritToolNames,
  parseAllowedRoutes,
  policyRoutesOf,
  subagentModelSelectionPreference,
  unauthorizedRouteReason,
  validateAuthorizationScope,
  validateDelegationToolNames,
  validateInheritToolNames,
} from './host/runtime/guards/subagent-model-authorization.ts'
export {
  auditChildRoutes,
  auditedRoutesOf,
  childRoutesOf,
  effectiveRouteOf,
  readChildDescriptor,
  violationText,
} from './host/runtime/guards/subagent-route-audit.ts'
export type {
  AuditChildRoutesOptions,
  AuditedRoute,
  AuditedSession,
  AuditedSessions,
  ChildRouteFinding,
  RouteViolation,
} from './host/runtime/guards/subagent-route-audit.ts'
export { OAuthService } from './host/providers/codex-chatgpt/oauth-service.ts'
export {
  CodexAccountPool,
  codexPoolPath,
  parseCodexPoolData,
  type CodexPoolAccount,
  type CodexTokenRefresher,
} from './host/providers/codex-chatgpt/codex-account-pool.ts'
export { AccountPoolCore, normalizeRotationStrategy } from './host/common/account-pool.ts'
export { dshHomeDir } from './host/common/home.ts'
export { CodexChatGptAdapter } from './host/providers/codex-chatgpt/adapter.ts'
export { createCodexImageTool } from './host/providers/codex-chatgpt/codex-images.ts'
export { createCodexSearchProvider } from './host/providers/codex-chatgpt/codex-search.ts'
export { createCodexFetchProvider } from './host/providers/codex-chatgpt/codex-fetch.ts'
export { SearchProviderSwitcher, type SearchProviderSwitcherStatus } from './host/infra/network/search-provider-switcher.ts'
export { ResponsesClient, parseResponsesStream } from './host/providers/codex-chatgpt/responses-client.ts'
export { CodexClientVersionResolver } from './host/providers/codex-chatgpt/client-version.ts'
export { UsageService, mapCodexUsage, parseCodexUsage } from './host/providers/codex-chatgpt/usage-service.ts'
export { createPlatformTokenStore } from './host/infra/storage/platform-token-store.ts'
export { MacKeychainTokenStore } from './host/infra/storage/token-store-macos.ts'
export { LinuxFileTokenStore } from './host/infra/storage/token-store-linux.ts'
export { WindowsDpapiTokenStore } from './host/infra/storage/token-store-windows.ts'
export type { TokenStore, StoredOAuthCredentials } from './host/infra/storage/token-store.ts'

export {
  CommandCodeAccountPool,
  commandCodePoolPath,
  commandCodeAccountKey,
  parseCommandCodePoolData,
  type CommandCodePoolAccount,
  type CommandCodeAccountSummaryDto,
} from './host/providers/command-code/account-pool.ts'
export { CommandCodeAdapter } from './host/providers/command-code/adapter.ts'
export {
  FileCredentialStore as CommandCodeCredentialStore,
  FileModelSettingsStore as CommandCodeModelSettingsStore,
  credentialPath as commandCodeCredentialPath,
  modelSettingsPath as commandCodeModelSettingsPath,
  registerCommandCodePreferenceStore,
} from './host/providers/command-code/token-store.ts'
export {
  beginWebLogin as startCommandCodeLogin,
  getWebLoginStatus as getCommandCodeLoginStatus,
  saveApiKey as saveCommandCodeApiKey,
} from './host/providers/command-code/oauth.ts'
export { getCommandCodeWebStatus, registerCommandCodeRoutes } from './host/providers/command-code/routes.ts'
export {
  fetchAccountQuota as fetchCommandCodeQuota,
  clearCachedQuota as clearCommandCodeQuota,
  getCachedQuota as getCommandCodeQuota,
  loadProviderModels as loadCommandCodeModels,
} from './host/providers/command-code/client.ts'
export { KimiCodeAdapter, classifyKimiFailure, KIMI_CODE_RETRY_POLICY_CONFIG } from './host/providers/kimi-code/adapter.ts'
export {
  FileCredentialStore as KimiCodeCredentialStore,
  FileModelSettingsStore as KimiCodeModelSettingsStore,
  credentialPath as kimiCodeCredentialPath,
  modelSettingsPath as kimiCodeModelSettingsPath,
  registerKimiCodePreferenceStore,
  resolveRegion as resolveKimiCodeRegion,
} from './host/providers/kimi-code/token-store.ts'
export {
  beginWebLogin as beginKimiCodeLogin,
  ensureAccessToken as ensureKimiCodeAccessToken,
  getWebLoginStatus as getKimiCodeLoginStatus,
  refreshAccessToken as refreshKimiCodeToken,
  requestDeviceAuthorization as requestKimiCodeDeviceAuthorization,
} from './host/providers/kimi-code/oauth.ts'
export {
  fetchAccountQuota as fetchKimiCodeQuota,
  fetchUserInfo as fetchKimiCodeUserInfo,
  loadProviderModels as loadKimiCodeModels,
  clearCachedQuota as clearKimiCodeQuota,
  getCachedQuota as getKimiCodeQuota,
} from './host/providers/kimi-code/client.ts'
export { getKimiCodeWebStatus, registerKimiCodeRoutes } from './host/providers/kimi-code/routes.ts'
export { MinimaxCodeCheckinService } from './host/providers/minimax-code/checkin.ts'
export {
  ClaudeAdapter,
  codeForFailure as claudeCodeForFailure,
  toLlmError as claudeToLlmError,
} from './host/providers/claude/adapter.ts'
export {
  ClaudeAccountPool,
  claudePoolPath,
  parseClaudePoolData,
  adoptedPoolAccountKey,
  isAdoptedPoolCredential,
  type ClaudePoolAccount,
  type ClaudeAccountSummaryDto,
} from './host/providers/claude/account-pool.ts'
export {
  FileCredentialStore as ClaudeCredentialStore,
  FileModelSettingsStore as ClaudeModelSettingsStore,
  credentialPath as claudeCredentialPath,
  modelSettingsPath as claudeModelSettingsPath,
  parseClaudeCredentials,
  parseClaudeCredentialDocument,
  registerClaudePreferenceStore,
  type ClaudeCredentials,
  type ClaudeModelSettings,
  type ClaudePreferenceStore,
} from './host/providers/claude/token-store.ts'
export {
  beginLogin as beginClaudeLogin,
  cancelLogin as cancelClaudeLogin,
  ensureAccessToken as ensureClaudeAccessToken,
  getLoginStatus as getClaudeLoginStatus,
  refreshAccessToken as refreshClaudeToken,
  resolveLoginInput as resolveClaudeLoginInput,
  submitLoginInput as submitClaudeLoginInput,
} from './host/providers/claude/oauth.ts'
export {
  claudeCodeCredentialPaths,
  claudeCodeCredentialPresence,
  isAdoptedClaudeCredential,
  isAdoptedCredentialExpired,
  readClaudeCodeCredentials,
  ADOPTED_CREDENTIAL_EXPIRED_HINT as CLAUDE_ADOPTED_CREDENTIAL_EXPIRED_HINT,
} from './host/providers/claude/adopt.ts'
export {
  clearCachedCatalog as clearClaudeCatalog,
  clearCachedQuota as clearClaudeQuota,
  classifyFailure as classifyClaudeFailure,
  fetchAccountQuota as fetchClaudeQuota,
  getCachedQuota as getClaudeQuota,
  loadCatalog as loadClaudeCatalog,
  parseUsagePayload as parseClaudeUsagePayload,
  probeConnection as probeClaudeConnection,
} from './host/providers/claude/client.ts'
export {
  getClaudeWebStatus,
  registerClaudeRoutes,
  ROUTE_PREFIX as CLAUDE_ROUTE_PREFIX,
  buildClaudeModelOptions as buildClaudeModelOptions,
  resolveEnabledModelIds as resolveClaudeEnabledModelIds,
} from './host/providers/claude/routes.ts'
export {
  CLAUDE_MODELS,
  CLAUDE_MODEL_IDS,
  DEFAULT_VISIBLE_MODEL_IDS as CLAUDE_DEFAULT_VISIBLE_MODELS,
  FALLBACK_MODELS as CLAUDE_FALLBACK_MODELS,
  claudeModelCanDisableThinking,
  claudeModelSupportsImage,
  claudeModelSupportsTemperature,
  claudeReasoningEfforts,
  claudeThinkingMode,
  defaultContextWindowFor as claudeDefaultContextWindow,
  maxOutputTokensFor as claudeMaxOutputTokens,
  resolveClaudeModel,
  type ClaudeModelEntry,
} from './host/providers/claude/model-catalog.ts'
export {
  API_BASE as CLAUDE_API_BASE,
  MESSAGES_PATH as CLAUDE_MESSAGES_PATH,
  PROVIDER_ID as CLAUDE_PROVIDER_ID,
  PROVIDER_NAME as CLAUDE_PROVIDER_NAME,
  QUOTA_CACHE_TTL_MS as CLAUDE_QUOTA_CACHE_TTL_MS,
  claudeCliVersion,
  setClaudeCliVersion,
} from './host/providers/claude/types.ts'
export {
  CLAUDE_REASONING_EFFORTS,
  isClaudeReasoningEffort,
  type ClaudeAccountQuota,
  type ClaudeConnectionDto,
  type ClaudeLoginFlowDto,
  type ClaudeModelOption,
  type ClaudeQuotaWindow,
  type ClaudeReasoningEffort,
  type ClaudeSettingsUpdateDto,
  type ClaudeWebStatus,
} from './shared/claude-contracts.ts'
export {
  KimiCodeAccountPool,
  kimiCodePoolPath,
  parseKimiCodePoolData,
  type KimiCodePoolAccount,
} from './host/providers/kimi-code/account-pool.ts'
export {
  KIMI_CODE_MODELS,
  kimiCodeModelDef,
} from './host/providers/kimi-code/model-catalog.ts'
export {
  GlmCodingPlanAdapter,
  GLM_CODING_PLAN_RETRY_POLICY_CONFIG,
  GLM_POOL_COOLDOWN_MS,
  buildGlmRequestPlan,
  glmCooldownDecision,
  readGlmResetAt,
  type GlmRequestPlan,
} from './host/providers/glm-coding-plan/adapter.ts'
export {
  GlmAdoptedCredentialRefreshError,
  GlmCodingPlanAccountPool,
  glmCodingPlanPoolIdentity,
  glmCodingPlanPoolPath,
  glmCodingPlanPoolQuota,
  glmCodingPlanPoolStatus,
  parseGlmCodingPlanPoolData,
  type GlmCodingPlanAccountSummary,
  type GlmCodingPlanPoolAccount,
  type GlmCodingPlanPoolStatus,
} from './host/providers/glm-coding-plan/account-pool.ts'
export {
  GLM_CODING_PLAN_PREFERENCES_NAMESPACE,
  GlmCodingPlanCredentialStore,
  GlmCodingPlanModelSettingsStore,
  credentialPath as glmCodingPlanCredentialPath,
  credentialsFromAdopt,
  credentialsFromCliLogin,
  isAdoptedCredential as isAdoptedGlmCodingPlanCredential,
  mergeGlmCodingPlanSettings,
  modelSettingsPath as glmCodingPlanModelSettingsPath,
  parseGlmCodingPlanCredentials,
  registerGlmCodingPlanPreferenceStore,
  type GlmCodingPlanCredentialOrigin,
  type GlmCodingPlanCredentials,
  type GlmCodingPlanModelSettings,
  type GlmCodingPlanPreferenceStore,
  type GlmCodingPlanSettingsPatch,
} from './host/providers/glm-coding-plan/token-store.ts'
export {
  getGlmCodingPlanStatus,
  glmCatalogSize,
  glmCodingPlanSettingsSource,
  glmSubPathOf,
  registerGlmCodingPlanRoutes,
  type GlmCodingPlanRouteOptions,
  type GlmCodingPlanSettingsSource,
} from './host/providers/glm-coding-plan/routes.ts'
export {
  GLM_MODEL_CATALOG,
  GLM_MODEL_IDS,
  catalogModelOptions,
  catalogSize as glmCodingPlanCatalogCount,
  modelsForRegion as glmCodingPlanModelsForRegion,
  resolveGlmModel,
  type GlmModelEntry as GlmCodingPlanModelEntry,
} from './host/providers/glm-coding-plan/model-catalog.ts'
export {
  PROVIDER_ID as GLM_CODING_PLAN_ROUTE_PROVIDER_ID,
  PROVIDER_NAME as GLM_CODING_PLAN_ROUTE_PROVIDER_NAME,
  QUOTA_WINDOW_MINUTES as GLM_CODING_PLAN_QUOTA_WINDOW_MINUTES,
  authorizeUrl as glmCodingPlanAuthorizeUrl,
  convergeGlmEffort,
  isGlmReasoningEffort,
  normalizeRegion as normalizeGlmCodingPlanRegion,
} from './host/providers/glm-coding-plan/types.ts'
export {
  adoptZcodeSignIn as adoptGlmZcodeSignIn,
  isAdoptedZcodeCredential as isAdoptedGlmZcodeCredential,
  zcodeCredentialsPath,
} from './host/providers/glm-coding-plan/adopt.ts'
export {
  fetchGlmQuota,
  getCachedQuota as getCachedGlmCodingPlanQuota,
  loadCatalog as loadGlmCodingPlanCatalog,
  verifyCodingPlanKey as verifyGlmCodingPlanKey,
} from './host/providers/glm-coding-plan/client.ts'

export { MinimaxCodeAdapter, classifyMinimaxFailure, MINIMAX_CODE_RETRY_POLICY_CONFIG } from './host/providers/minimax-code/adapter.ts'
export {
  MinimaxCodeAccountPool,
  minimaxCodePoolPath,
  minimaxCodePoolIdentity,
  minimaxCodePoolStatus,
  parseMinimaxCodePoolData,
  createMinimaxCodeAccountsHandler,
  type MinimaxCodePoolAccount,
  type MinimaxCodeAccountSummaryDto,
} from './host/providers/minimax-code/account-pool.ts'
export {
  MinimaxCodeCredentialStore,
  MinimaxCodeModelSettingsStore,
  authJsonPath as minimaxCodeAuthJsonPath,
  authStateJsonPath as minimaxCodeAuthStateJsonPath,
  credentialIsFresh as minimaxCodeCredentialIsFresh,
  minimaxHomeDir as minimaxCodeHomeDir,
  modelSettingsPath as minimaxCodeModelSettingsPath,
  parseMinimaxCodeCredentials,
  pluginCredentialPath as minimaxCodePluginCredentialPath,
  registerMinimaxCodePreferenceStore,
  type MinimaxCodeCredentialSource,
  type MinimaxCodeCredentials,
  type MinimaxCodeModelSettings,
  type MinimaxCodePreferenceStore,
} from './host/providers/minimax-code/token-store.ts'
export {
  accountFromCredentials as minimaxCodeAccountFromCredentials,
  beginWebLogin as beginMinimaxCodeLogin,
  cancelWebLogin as cancelMinimaxCodeLogin,
  ensureAccessToken as ensureMinimaxCodeAccessToken,
  getWebLogin as getMinimaxCodeLogin,
  isRefreshTokenRejected as isMinimaxCodeRefreshTokenRejected,
  pollWebLogin as pollMinimaxCodeLogin,
  refreshAccessToken as refreshMinimaxCodeToken,
  requestDeviceAuthorization as requestMinimaxCodeDeviceAuthorization,
  resetWebLogins as resetMinimaxCodeLogins,
  revokeToken as revokeMinimaxCodeToken,
  createPkcePair as createMinimaxCodePkcePair,
  type DeviceAuthorization as MinimaxCodeDeviceAuthorization,
  type MinimaxToken,
} from './host/providers/minimax-code/oauth.ts'
export {
  PROBE_MODEL as MINIMAX_CODE_PROBE_MODEL,
  catalogSize as minimaxCodeCatalogSize,
  createMessage as createMinimaxCodeMessage,
  describeCredentials as describeMinimaxCodeCredentials,
  listModelIds as listMinimaxCodeModelIds,
  modelRequestHeaders as minimaxCodeModelRequestHeaders,
  parseAnthropicUsage as parseMinimaxCodeUsage,
  testConnection as testMinimaxCodeConnection,
  summarizeFailureBody as summarizeMinimaxCodeFailureBody,
  clearCachedQuota as clearMinimaxCodeQuota,
  fetchTokenPlanQuota as fetchMinimaxCodeQuota,
  getCachedQuota as getMinimaxCodeQuota,
  parseTokenPlanQuota as parseMinimaxCodeQuota,
  quotaRequestHeaders as minimaxCodeQuotaRequestHeaders,
  resolveQuotaCounts as resolveMinimaxCodeQuotaCounts,
  type MinimaxProbeResult,
  type MinimaxUsage,
} from './host/providers/minimax-code/client.ts'
export {
  MINIMAX_CODE_MODELS,
  buildMinimaxCodeModelOptions,
  contextWindowForModel,
  effortForModel as minimaxCodeEffortForModel,
  isThinkingDisabledEffort,
  minimaxCodeModelDef,
  minimaxCodeModelIds,
  minimaxCodeModelName,
  resolveMinimaxCodeEnabledModelIds,
  resolveMinimaxCodeModelId,
  type MinimaxCodeCatalogModel,
  type MinimaxCodeThinkingMode,
} from './host/providers/minimax-code/model-catalog.ts'
export {
  assertRequestBodyFits as assertMinimaxCodeBodyFits,
  assertStreamComplete as assertMinimaxCodeStreamComplete,
  buildMinimaxRequest,
  clampOutputToContext as clampMinimaxCodeOutputToContext,
  closeMinimaxStream,
  createStreamState as createMinimaxCodeStreamState,
  DEFAULT_MAX_MESSAGE_BODY_BYTES as MINIMAX_CODE_MAX_MESSAGE_BODY_BYTES,
  maxMessageBodyBytes as minimaxCodeMaxMessageBodyBytes,
  maxOutputTokensFor as minimaxCodeMaxOutputTokens,
  processMinimaxStreamLine,
  outputConfigFor as minimaxCodeOutputConfig,
  type MinimaxStreamState,
} from './host/providers/minimax-code/mapper.ts'
export {
  getMinimaxCodeWebStatus,
  registerMinimaxCodeRoutes,
  subPathOf as minimaxCodeSubPathOf,
} from './host/providers/minimax-code/routes.ts'
export {
  AGENT_LLM_PREFIX as MINIMAX_CODE_AGENT_LLM_PREFIX,
  MESSAGES_PATH as MINIMAX_CODE_MESSAGES_PATH,
  REGION_HOSTS as MINIMAX_CODE_REGION_HOSTS,
  accountHost as minimaxCodeAccountHost,
  agentBaseUrl as minimaxCodeAgentBaseUrl,
  isMinimaxCodeReasoningEffort,
  quotaHostCandidates as minimaxCodeQuotaHostCandidates,
  tokenPlanRemainsUrl as minimaxCodeTokenPlanRemainsUrl,
  messagesUrl as minimaxCodeMessagesUrl,
  redactToken as redactMinimaxCodeToken,
} from './host/providers/minimax-code/types.ts'
export {
  MINIMAX_CODE_PROVIDER_ID,
  MINIMAX_CODE_PROVIDER_NAME,
  MINIMAX_CODE_REASONING_EFFORTS,
  MINIMAX_CODE_ROUTE_PREFIX,
  type MinimaxCodeAccount,
  type MinimaxCodeCredentialStorage,
  type MinimaxCodeModelOption,
  type MinimaxCodeQuota,
  type MinimaxCodeReasoningEffort,
  type MinimaxCodeRegion,
  type MinimaxCodeThinkingModeDto,
  type MinimaxCodeWebLogin,
  type MinimaxCodeWebStatus,
} from './shared/minimax-code-contracts.ts'

export {
  StepCodeAdapter,
  STEP_CODE_POOL_COOLDOWN_MS,
  STEP_CODE_RETRY_POLICY_CONFIG,
  cachedStepCodeModelCatalog,
  readStepCodeCacheStats,
  rememberStepCodeCacheUsage,
  stepCodeCatalogSize,
  stepCodeModelCatalogFrom,
  type StepCodeAdapterOptions,
  type StepCodePickedCredential,
} from './host/providers/step-code/adapter.ts'
export {
  StepCodeAccountPool,
  StepCodeCredentialRefreshError,
  stepCodePoolIdentity,
  stepCodePoolPath,
  stepCodePoolQuota,
  stepCodePoolStatus,
  stepCodePoolStatusSlice,
  type StepCodePoolAccount,
  type StepCodePoolStatus,
} from './host/providers/step-code/account-pool.ts'
export {
  getStepCodeStatus,
  registerStepCodeRoutes,
  stepCodeSettingsSource,
  stepCodeSubPathOf,
  type StepCodePoolSlice,
  type StepCodeRouteOptions,
  type StepCodeSettingsSource,
  type StepCodeStatusSources,
} from './host/providers/step-code/routes.ts'
export {
  StepCodeCredentialStore,
  StepCodeModelSettingsStore,
  StepCodeQuotaCredentialStore,
  credentialPath as stepCodeCredentialPath,
  modelSettingsPath as stepCodeModelSettingsPath,
  quotaCredentialPath as stepCodeQuotaCredentialPath,
  registerStepCodePreferenceStore,
  type StepCodeCredentials,
  type StepCodeModelSettings,
  type StepCodePreferenceStore,
  type StepCodeQuotaCredential,
  type StepCodeSettingsPatch,
} from './host/providers/step-code/token-store.ts'
export {
  STEP_CODE_PROVIDER_ID,
  STEP_CODE_PROVIDER_NAME,
  STEP_CODE_ROUTE_PREFIX,
  STEP_CODE_PROFILES,
  type StepCodeAccountSummaryDto,
  type StepCodeAdoptResultDto,
  type StepCodeCacheStatsDto,
  type StepCodeConnectionDto,
  type StepCodeLoginFlowStatus,
  type StepCodeModelOption,
  type StepCodeProfile,
  type StepCodeQuotaSnapshotDto,
  type StepCodeReasoningEffort,
  type StepCodeStatusDto,
} from './shared/step-code-contracts.ts'
export {
  ClinePassAdapter,
  type ClinePassAdapterOptions,
} from './host/providers/cline-pass/adapter.ts'
export {
  ClinePassEngine,
  type ClinePassAccount,
  type ClinePassEngineOptions,
} from './host/providers/cline-pass/engine.ts'
export {
  CLINE_PASS_API_KEY_ENV,
  ClinePassAccountPool,
  clinePassAccountKey,
  clinePassPoolPath,
  parseClinePassPoolData,
  type ClinePassPoolAccount,
} from './host/providers/cline-pass/account-pool.ts'
export {
  CLINE_PASS_ROUTES,
  getClinePassWebStatus,
  registerClinePassRoutes,
  type ClinePassRouteOptions,
} from './host/providers/cline-pass/routes.ts'
export {
  ClinePassModelSettingsStore,
  FileCredentialStore as ClinePassCredentialStore,
  credentialPath as clinePassCredentialPath,
  modelSettingsPath as clinePassModelSettingsPath,
  parseClinePassCredentials,
  parseClinePassModelSettings,
  type ClinePassCatalogModel,
  type ClinePassCredentials,
  type ClinePassModelSettings,
  type ClinePassPreferenceStore,
} from './host/providers/cline-pass/token-store.ts'
export {
  createClinePassLine,
  clinePassKnownModelIds,
  clinePassVisibleModelIds,
  type ClinePassLine,
  type ClinePassLineOptions,
} from './host/providers/cline-pass/line.ts'
export { createClinePassStore, type ClinePassStore } from './host/providers/cline-pass/store.ts'
export {
  chatCompletion as clinePassChatCompletion,
  chatURL as clinePassChatURL,
  fetchGatewayCatalog as fetchClinePassGatewayCatalog,
  fetchOfficialModels as fetchClinePassOfficialModels,
  fetchUsageLimits as fetchClinePassUsageLimits,
  openChatStream as openClinePassChatStream,
  sendJSON as sendClinePassJSON,
  trimBase as trimClinePassBase,
  type ClinePassHttpResult,
  type ClinePassRawUsageLimit,
} from './host/providers/cline-pass/client.ts'
export {
  buildClinePassBody,
  mapFinishReason,
  mapUsage,
  parseServerSentEvents,
  reasoningOf,
  serializeMessages,
  streamErrorCode,
  translate,
  type ClinePassWireBody,
  type ClinePassWireMessage,
} from './host/providers/cline-pass/mapper.ts'
export {
  parseRouting,
  type RoutingFacts,
} from './host/providers/cline-pass/protocol.ts'
export {
  DEFAULT_BASE_URL as CLINE_PASS_DEFAULT_BASE_URL,
  DEFAULT_MODELS as CLINE_PASS_DEFAULT_MODELS,
  MODEL_CATALOG as CLINE_PASS_MODEL_CATALOG,
  POOL_COOLDOWN_MS as CLINE_PASS_POOL_COOLDOWN_MS,
  REASONING_EFFORTS as CLINE_PASS_REASONING_EFFORTS,
  catalogEntry as clinePassCatalogEntry,
  type ClinePassConnection,
  type ClinePassModelInfo,
  type ClinePassModelMeta,
  type ClinePassReasoningEffort,
} from './host/providers/cline-pass/types.ts'
export {
  CLINE_PASS_PROVIDER_ID as CLINE_PASS_ROUTE_PROVIDER_ID,
  CLINE_PASS_PROVIDER_NAME as CLINE_PASS_ROUTE_PROVIDER_NAME,
  CLINE_PASS_ROUTE_PREFIX,
  clinePassAccountQuota,
  clinePassWindowDurationMins,
  clinePassWindowLabel,
  type ClinePassAccountAction,
  type ClinePassAccountSummaryDto,
  type ClinePassAuthResult,
  type ClinePassHistoryRowDto,
  type ClinePassModelDto,
  type ClinePassPoolStatusDto,
  type ClinePassSettingsDto,
  type ClinePassSettingsUpdateDto,
  type ClinePassTestResultDto,
  type ClinePassUsageAccountDto,
  type ClinePassUsageDto,
  type ClinePassUsageWindowDto,
  type ClinePassWebStatus,
} from './shared/cline-pass-contracts.ts'

export {
  QoderAdapter,
  QODER_POOL_COOLDOWN_MS,
  QODER_RETRY_POLICY_CONFIG,
  cachedQoderModelCatalog,
  qoderCatalogSize,
  readQoderCacheStats,
  rememberQoderCacheUsage,
  type QoderAdapterOptions,
  type QoderPickedCredential,
} from './host/providers/qoder/adapter.ts'
export {
  QoderAccountPool,
  qoderPoolIdentity,
  qoderPoolPath,
  qoderPoolQuota,
  qoderPoolStatus,
  qoderPoolStatusSlice,
  qoderRefreshFailureStatus,
  type QoderPoolAccount,
  type QoderPoolStatus,
} from './host/providers/qoder/account-pool.ts'
export {
  getQoderStatus,
  qoderSettingsSource,
  qoderSubPathOf,
  registerQoderRoutes,
  warmQoderCatalogOnStartup,
  type QoderPoolSlice,
  type QoderRouteOptions,
  type QoderSettingsSource,
  type QoderStatusSources,
} from './host/providers/qoder/routes.ts'
export {
  QoderCredentialStore,
  QoderModelSettingsStore,
  credentialPath as qoderCredentialPath,
  modelSettingsPath as qoderModelSettingsPath,
  parseQoderCredentials,
  qoderCredentialsExpireAt,
  qoderCredentialsNeedRefresh,
  registerQoderPreferenceStore,
  type QoderCredentials,
  type QoderModelSettings,
  type QoderPreferenceStore,
  type QoderSettingsPatch,
} from './host/providers/qoder/token-store.ts'
export {
  QODER_PROVIDER_ID,
  QODER_PROVIDER_NAME,
  QODER_ROUTE_PREFIX,
  QODER_REGIONS,
  type QoderAccountSummaryDto,
  type QoderAdoptResultDto,
  type QoderCacheStatsDto,
  type QoderConnectionDto,
  type QoderLoginFlowStatus,
  type QoderModelOption,
  type QoderQuotaSnapshotDto,
  type QoderReasoningEffort,
  type QoderRegion,
  type QoderStatusDto,
} from './shared/qoder-contracts.ts'
export {
  OpenDesignAdapter,
  REASONING_EFFORT_IDS as OPENDESIGN_REASONING_EFFORT_IDS,
  type OpenDesignAdapterOptions,
} from './host/providers/opendesign/adapter.ts'
export {
  OpenDesignAccountPool,
  OPENDESIGN_API_KEY_ENV,
  opendesignAccountKey,
  opendesignPoolPath,
  parseOpenDesignPoolData,
  type OpenDesignAccountPoolOptions,
  type OpenDesignPoolAccount,
  type OpenDesignPoolStatusDto,
} from './host/providers/opendesign/account-pool.ts'
export {
  resolveModelInfo as resolveOpenDesignModelInfo,
  resolveOutputBudget as resolveOpenDesignOutputBudget,
} from './host/providers/opendesign/catalog.ts'
export {
  chatURL as openDesignChatURL,
  fetchGatewayCatalog as fetchOpenDesignGatewayCatalog,
  firstMessage as openDesignFirstMessage,
  modelsURL as openDesignModelsURL,
  openChatStream as openOpenDesignChatStream,
  sendJSON as sendOpenDesignJSON,
  testApiKey as testOpenDesignApiKey,
  trimBase as trimOpenDesignBase,
  withTimeout as withOpenDesignTimeout,
  type OpenDesignHttpResult,
} from './host/providers/opendesign/client.ts'
export {
  buildOpenDesignBody,
  isAuthenticationError as isOpenDesignAuthenticationError,
  mapFinishReason as mapOpenDesignFinishReason,
  mapUsage as mapOpenDesignUsage,
  NO_ANSWER_PHRASE as OPENDESIGN_NO_ANSWER_PHRASE,
  parseServerSentEvents as parseOpenDesignServerSentEvents,
  reasoningOf as openDesignReasoningOf,
  serializeMessages as serializeOpenDesignMessages,
  streamErrorCode as openDesignStreamErrorCode,
  translate as translateOpenDesignStream,
  type OpenDesignWireBody,
  type OpenDesignWireMessage,
} from './host/providers/opendesign/mapper.ts'
export {
  getOpenDesignWebStatus,
  OPENDESIGN_ROUTES,
  registerOpenDesignRoutes,
  type OpenDesignRouteOptions,
} from './host/providers/opendesign/routes.ts'
export {
  bearerFor as openDesignBearerFor,
  credentialPath as openDesignCredentialPath,
  credentialsIdentity as openDesignCredentialsIdentity,
  defaultOpenDesignModelSettings,
  FileCredentialStore as OpenDesignCredentialStore,
  modelSettingsPath as openDesignModelSettingsPath,
  OpenDesignModelSettingsStore,
  parseOpenDesignCredentials,
  parseOpenDesignModelSettings,
  type OpenDesignApiKeyCredentials,
  type OpenDesignCatalogModel,
  type OpenDesignCredentials,
  type OpenDesignModelSettings,
  type OpenDesignPreferenceStore,
} from './host/providers/opendesign/token-store.ts'
export {
  createOpenDesignLine,
  openDesignKnownModelIds,
  openDesignVisibleModelIds,
  type OpenDesignLine,
  type OpenDesignLineOptions,
} from './host/providers/opendesign/line.ts'
export {
  catalogEntry as openDesignCatalogEntry,
  DEFAULT_BASE_URL as OPENDESIGN_DEFAULT_BASE_URL,
  DEFAULT_CONTEXT_WINDOW as OPENDESIGN_DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_CONCURRENT_REQUESTS as OPENDESIGN_DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_MAX_TOKENS as OPENDESIGN_DEFAULT_MAX_TOKENS,
  DEFAULT_MODELS as OPENDESIGN_DEFAULT_MODELS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS as OPENDESIGN_DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  MODEL_CATALOG as OPENDESIGN_MODEL_CATALOG,
  MODEL_PRICES_URL as OPENDESIGN_MODEL_PRICES_URL,
  POOL_COOLDOWN_MS as OPENDESIGN_POOL_COOLDOWN_MS,
  PROVIDER_ID as OPENDESIGN_HOST_PROVIDER_ID,
  PROVIDER_NAME as OPENDESIGN_HOST_PROVIDER_NAME,
  type OpenDesignDiscoveredModel,
  type OpenDesignModelInfo,
  type OpenDesignModelMeta,
} from './host/providers/opendesign/types.ts'
export {
  OPENDESIGN_CONSOLE_URL,
  OPENDESIGN_PROVIDER_ID,
  OPENDESIGN_PROVIDER_NAME,
  OPENDESIGN_ROUTE_PREFIX,
  type OpenDesignAccountAction,
  type OpenDesignAccountSummaryDto,
  type OpenDesignAuthResult,
  type OpenDesignModelDto,
  type OpenDesignModelPricingDto,
  type OpenDesignPoolStatusDto as OpenDesignPoolStatusDtoContract,
  type OpenDesignSettingsDto,
  type OpenDesignSettingsUpdateDto,
  type OpenDesignWebStatus,
} from './shared/opendesign-contracts.ts'
export { WorkBuddyAdapter, classifyFailure as classifyWorkBuddyFailure } from './host/providers/workbuddy/adapter.ts'
export {
  FileCredentialStore as WorkBuddyCredentialStore,
  FileModelSettingsStore as WorkBuddyModelSettingsStore,
  modelSettingsPath as workBuddyModelSettingsPath,
  parseCredentialFile as parseWorkBuddyCredential,
  registerWorkBuddyPreferenceStore,
  scanCredentials as scanWorkBuddyCredentials,
} from './host/providers/workbuddy/token-store.ts'
export {
  fetchAccountQuota as fetchWorkBuddyQuota,
  clearCachedQuota as clearWorkBuddyQuota,
  getCachedQuota as getWorkBuddyQuota,
  clearCachedCatalog as clearWorkBuddyCatalog,
  loadConfigCatalog as loadWorkBuddyModels,
  parseConfigModels as parseWorkBuddyConfigModels,
  refreshCredentials as refreshWorkBuddyCredentials,
  parseBilling as parseWorkBuddyBilling,
} from './host/providers/workbuddy/client.ts'
export { getWorkBuddyWebStatus, registerWorkBuddyRoutes } from './host/providers/workbuddy/routes.ts'
export { WorkBuddyCheckinService } from './host/providers/workbuddy/checkin.ts'
export { WorkBuddyAutomationService } from './host/providers/workbuddy/automation.ts'
export {
  FALLBACK_MODELS as WORKBUDDY_MODELS,
  WORKBUDDY_MODEL_IDS,
  resolveWorkBuddyModel,
  modelsForRegion as workBuddyModelsForRegion,
} from './host/providers/workbuddy/model-catalog.ts'
export { QianwenTokenPlanAdapter, readQianwenCacheHint } from './host/providers/qianwen-token-plan/adapter.ts'
export { registerQianwenTokenPlanRoutes, getQianwenTokenPlanWebStatus } from './host/providers/qianwen-token-plan/routes.ts'
export { QianwenCredentialStore, QianwenSettingsStore } from './host/providers/qianwen-token-plan/token-store.ts'
export { QIANWEN_MODEL_CATALOG } from './host/providers/qianwen-token-plan/model-catalog.ts'
export { createQianwenImageTool } from './host/providers/qianwen-token-plan/image-tool.ts'
export { createQianwenVideoTool } from './host/providers/qianwen-token-plan/video-tool.ts'
export * from './shared/qianwen-token-plan-contracts.ts'
export { CodeartsAdapter } from './host/providers/codearts/adapter.ts'
export { CodeartsAccountPool } from './host/providers/codearts/account-pool.ts'
export { CodeartsCatalogManager, CODEARTS_FALLBACK_MODELS } from './host/providers/codearts/catalog.ts'
export { CodeartsLoginManager } from './host/providers/codearts/login.ts'
export { registerCodeartsRoutes, getCodeartsWebStatus } from './host/providers/codearts/routes.ts'
export { CodeartsCredentialStore, CodeartsSettingsStore } from './host/providers/codearts/token-store.ts'
export * from './shared/codearts-contracts.ts'
export { RelayOneAdapter } from './host/providers/relayone/adapter.ts'
export { registerRelayOneRoutes, getRelayOneWebStatus, warmRelayOneCatalogOnStartup } from './host/providers/relayone/routes.ts'
export { RelayOneCredentialStore, RelayOneSettingsStore } from './host/providers/relayone/token-store.ts'
export { RelayOneCatalogManager } from './host/providers/relayone/catalog-manager.ts'
export { RelayOneQuotaReader } from './host/providers/relayone/quota.ts'
export * from './shared/relayone-contracts.ts'
export { createRelayOneImageTool } from './host/providers/relayone/image-tool.ts'
export { createRelayOneVideoTool } from './host/providers/relayone/video-tool.ts'
export { createGrokImageTool } from './host/providers/grok/image-tool.ts'
export { createGrokVideoTool } from './host/providers/grok/video-tool.ts'
export { ClaudeApiAdapter } from './host/providers/claude-api/adapter.ts'
export { ClaudeApiAccountPool, claudeApiPoolPath } from './host/providers/claude-api/account-pool.ts'
export { registerClaudeApiRoutes, getClaudeApiWebStatus, warmClaudeApiCatalogOnStartup } from './host/providers/claude-api/routes.ts'
export { ClaudeApiCredentialStore, ClaudeApiSettingsStore } from './host/providers/claude-api/token-store.ts'
export { ClaudeApiCatalogManager } from './host/providers/claude-api/catalog-manager.ts'
export { ClaudeApiClientVersionResolver } from './host/providers/claude-api/client-version.ts'
export { ClaudeApiCompactionStore } from './host/providers/claude-api/compaction-store.ts'
export * from './shared/claude-api-contracts.ts'
export { ChatGptApiAdapter } from './host/providers/chatgpt-api/adapter.ts'
export { ChatGptApiAccountPool, chatGptApiPoolPath, parseChatGptApiPoolData } from './host/providers/chatgpt-api/account-pool.ts'
export { registerChatGptApiRoutes, getChatGptApiWebStatus, warmChatGptApiCatalogOnStartup } from './host/providers/chatgpt-api/routes.ts'
export { ChatGptApiSettingsStore } from './host/providers/chatgpt-api/token-store.ts'
export { ChatGptApiCatalogManager } from './host/providers/chatgpt-api/catalog-manager.ts'
export * from './shared/chatgpt-api-contracts.ts'
export { OpenCodeGoAdapter } from './host/providers/opencode-go/adapter.ts'
export { OpenCodeGoAccountPool, parseOpenCodeGoPoolData } from './host/providers/opencode-go/account-pool.ts'
export { OpenCodeGoCatalogManager } from './host/providers/opencode-go/model-catalog.ts'
export { OpenCodeGoSettingsStore } from './host/providers/opencode-go/token-store.ts'
export { registerOpenCodeGoRoutes, getOpenCodeGoWebStatus } from './host/providers/opencode-go/routes.ts'
export * from './shared/opencode-go-contracts.ts'
export { Sub2ApiAdapter, classifySub2ApiResponse } from './host/providers/sub2api/adapter.ts'
export { createSub2ApiImageTool } from './host/providers/sub2api/image-tool.ts'
export { Sub2ApiAccountPool, parseSub2ApiPoolData, sub2ApiPoolPath } from './host/providers/sub2api/account-pool.ts'
export { Sub2ApiCatalogManager, parseSub2ApiModelListing, parsePersistedSub2ApiModelEntries } from './host/providers/sub2api/model-catalog.ts'
export { Sub2ApiSettingsStore, parseSub2ApiSettings } from './host/providers/sub2api/token-store.ts'
export { registerSub2ApiRoutes, getSub2ApiWebStatus, warmSub2ApiCatalogOnStartup } from './host/providers/sub2api/routes.ts'
export * from './shared/sub2api-contracts.ts'
export { CopilotAdapter } from './host/providers/copilot/adapter.ts'
export { CopilotAccountPool, copilotPoolPath } from './host/providers/copilot/account-pool.ts'
export { CopilotCatalogManager } from './host/providers/copilot/catalog-manager.ts'
export { CopilotSessionTokenCache, exchangeCopilotSessionToken } from './host/providers/copilot/session-token.ts'
export { CopilotLoginManager, startCopilotDeviceAuthorization } from './host/providers/copilot/oauth.ts'
export { registerCopilotRoutes } from './host/providers/copilot/routes.ts'
export * from './shared/copilot-contracts.ts'
export { VolcengineArkAdapter } from './host/providers/volcengine-ark/adapter.ts'
export { ArkCredentialStore, ArkSettingsStore } from './host/providers/volcengine-ark/token-store.ts'
export { ARK_MODEL_CATALOG, catalogModelOptions as arkCatalogModelOptions } from './host/providers/volcengine-ark/model-catalog.ts'
export { registerVolcengineArkRoutes, getVolcengineArkWebStatus, readVolcengineArkQuota } from './host/providers/volcengine-ark/routes.ts'
export { signVolcOpenApiRequest } from './host/providers/volcengine-ark/quota.ts'
export * from './shared/volcengine-ark-contracts.ts'
export { QianfanTokenPlanAdapter } from './host/providers/qianfan-token-plan/adapter.ts'
export { QianfanCredentialStore, QianfanSettingsStore } from './host/providers/qianfan-token-plan/token-store.ts'
export { registerQianfanTokenPlanRoutes } from './host/providers/qianfan-token-plan/routes.ts'
export * from './shared/qianfan-token-plan-contracts.ts'
export { LongcatAdapter } from './host/providers/longcat/adapter.ts'
export { LongcatCredentialStore, LongcatSettingsStore } from './host/providers/longcat/token-store.ts'
export { LongcatCatalogManager } from './host/providers/longcat/model-catalog.ts'
export { registerLongcatRoutes } from './host/providers/longcat/routes.ts'
export * from './shared/longcat-contracts.ts'
export { XiaomiMimoTokenPlanAdapter } from './host/providers/xiaomi-mimo/adapter.ts'
export { XiaomiMimoCredentialStore, XiaomiMimoSettingsStore } from './host/providers/xiaomi-mimo/token-store.ts'
export { registerXiaomiMimoTokenPlanRoutes } from './host/providers/xiaomi-mimo/routes.ts'
export * from './shared/xiaomi-mimo-contracts.ts'
export { GrokAdapter } from './host/providers/grok/adapter.ts'
export { GrokCredentialStore, GrokSettingsStore } from './host/providers/grok/token-store.ts'
export { GrokCatalogManager } from './host/providers/grok/model-catalog.ts'
export { GrokLoginManager } from './host/providers/grok/oauth.ts'
export { GrokAccountPool } from './host/providers/grok/pool.ts'
export { registerGrokRoutes } from './host/providers/grok/routes.ts'
export * from './shared/grok-contracts.ts'
export { TencentTokenHubAdapter } from './host/providers/tencent-tokenhub/adapter.ts'
export { TokenHubCredentialStore, TokenHubSettingsStore } from './host/providers/tencent-tokenhub/token-store.ts'
export { registerTencentTokenHubRoutes } from './host/providers/tencent-tokenhub/routes.ts'
export * from './shared/tencent-tokenhub-contracts.ts'
export { AlibabaTokenPlanAdapter } from './host/providers/alibaba-token-plan/adapter.ts'
export { AtpCredentialStore, AtpSettingsStore } from './host/providers/alibaba-token-plan/token-store.ts'
export { registerAlibabaTokenPlanRoutes } from './host/providers/alibaba-token-plan/routes.ts'
export * from './shared/alibaba-token-plan-contracts.ts'
export { OpenCodeZenAdapter } from './host/providers/opencode-zen/adapter.ts'
export { OpenCodeZenCredentialStore, OpenCodeZenSettingsStore } from './host/providers/opencode-zen/token-store.ts'
export { OpenCodeZenCatalogManager } from './host/providers/opencode-zen/model-catalog.ts'
export { registerOpenCodeZenRoutes } from './host/providers/opencode-zen/routes.ts'
export * from './shared/opencode-zen-contracts.ts'
export { VercelTokenPassAdapter } from './host/providers/vercel-token-pass/adapter.ts'
export { VercelTokenPassCredentialStore, VercelTokenPassSettingsStore } from './host/providers/vercel-token-pass/token-store.ts'
export { VercelTokenPassCatalogManager } from './host/providers/vercel-token-pass/model-catalog.ts'
export { registerVercelTokenPassRoutes, getVercelTokenPassWebStatus } from './host/providers/vercel-token-pass/routes.ts'
export { ComposioAdapter } from './host/providers/composio/adapter.ts'
export { ComposioConversationStore } from './host/providers/composio/conversation-store.ts'
export { ComposioCredentialStore, ComposioSettingsStore } from './host/providers/composio/token-store.ts'
export { COMPOSIO_MODEL_CATALOG, catalogModelOptions as composioCatalogModelOptions } from './host/providers/composio/model-catalog.ts'
export { registerComposioRoutes, getComposioWebStatus } from './host/providers/composio/routes.ts'
export * from './shared/composio-contracts.ts'
export * from './shared/vercel-token-pass-contracts.ts'
export { DoubaoWorkAdapter } from './host/providers/doubao-work/adapter.ts'
export { DoubaoWorkAccountPool } from './host/providers/doubao-work/account-pool.ts'
export { DoubaoWorkCheckinService, runDoubaoWorkCheckin } from './host/providers/doubao-work/checkin.ts'
export { DoubaoWorkClient, doubaoWorkRetryAfterMs } from './host/providers/doubao-work/client.ts'
export {
  DOUBAO_WORK_FALLBACK_MODELS,
  DOUBAO_WORK_KNOWN_MODELS,
  doubaoWorkModelOptions,
  parsePersistedDoubaoWorkModelEntries,
  resolveDoubaoWorkModel,
  selectDoubaoWorkCatalog,
} from './host/providers/doubao-work/model-catalog.ts'
export { DoubaoWorkQuotaService, readDoubaoWorkQuota } from './host/providers/doubao-work/quota.ts'
export { registerDoubaoWorkRoutes } from './host/providers/doubao-work/routes.ts'
export { DoubaoWorkCredentialStore, parseDoubaoWorkCredentialBatch } from './host/providers/doubao-work/token-store.ts'
export * from './shared/doubao-work-contracts.ts'
