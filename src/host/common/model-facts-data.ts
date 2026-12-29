import {
  type ModelFactsRecord,
  type ModelInputModality,
  confirmedFact,
  conflictingFact,
  defineModelFactsRecord,
  notApplicableFact,
  notDisclosedFact,
} from './model-facts.ts'

const GROK_MODEL_DOC = 'https://docs.grok.com/developers/grok-4-7.md'
const GROK_RESPONSES_DOC = 'https://docs.grok.com/developers/responses.md'
const STEP_MODEL_DOC = 'https://platform.stepfun.com/docs/zh/api-reference/models/step-5'
const STEP_PREVIEW_HF = 'https://huggingface.co/stepfun-ai/Step-5-Preview'
const STEP_GA_ANNOUNCEMENT = 'https://x.com/StepFun_ai/status/2127593712020799889'
const LONGCAT_MODEL_DOC = 'https://longcat.chat/platform/docs/zh/APIDocs/Models.html'
const LONGCAT_PRICING_DOC = 'https://longcat.chat/platform/docs/zh/APIDocs/Pricing.html'
const LONGCAT_RESPONSES_DOC = 'https://longcat.chat/platform/docs/api/responses'
const MINIMAX_MODEL_DOC = 'https://platform.minimaxi.com/docs/guides/models'
const MINIMAX_DEEPSEEK_CATALOG = 'https://models.dev/api.json'
const MINIMAX_RESPONSES_SCHEMA = 'https://platform.minimax.io/docs/api-reference/text/api/openapi-responses.json'
const MINIMAX_M4_REPORT = 'https://github.com/MiniMax-AI/MiniMax-M4/blob/main/docs/MiniMax_M4_Technical_Report.pdf'
const QODER_MODEL_LIST = 'https://api3.qoder.sh/algo/api/v2/model/list?Encode=1'
const QODER_QCS_CONFIG = 'https://openapi.qoder.sh/api/v1/qcs/config/resolve'
const COMMAND_CODE_MODEL_REGISTRY = 'https://api.commandcode.ai/provider/v1/models'
const OPENDESIGN_MODEL_PRICES = 'https://amr-api.open-design.ai/api/v1/public/model-prices'
const TENCENT_MINIMAX_DOC = 'https://cloud.tencent.com/document/product/1823/132246'
const KIMI_CODE_MODEL_DOC = 'https://www.kimi.com/code/docs/en/kimi-code/models.html'
const KIMI_K32_FLASH_BLOG = 'https://www.kimi.com/en/blog/kimi-k3-2-flash'
const GLM_51_DOC = 'https://docs.z.ai/guides/llm/glm-5.1'
const GLM_53_DOC = 'https://docs.z.ai/guides/llm/glm-5.3'
const GLM_54_DOC = 'https://docs.z.ai/guides/llm/glm-5.4'
const WORKBUDDY_GATEWAY_CONFIG = 'https://www.workbuddy.cn/docs/models'
const DEEPSEEK_CHAT_COMPLETION_DOC = 'https://api-docs.deepseek.com/api/create-chat-completion'
const DEEPSEEK_MODEL_PRICING_DOC = 'https://api-docs.deepseek.com/quick_start/pricing'
const MISTRAL_LARGE_4_HF = 'https://huggingface.co/mistralai/Mistral-Large-4-1T-A52B'
const NEMOTRON_3_ULTRA_HF = 'https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16'
const NEMOTRON_35_SUPER_VL_HF = 'https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16'
const MUSE_SPARK_OPEN_HF = 'https://huggingface.co/meta-models/Muse-Spark-Open-816B-A42B'
const OPENPANGU_2_PRO_HF = 'https://huggingface.co/openpangu/openPangu-2.0-Pro'
const OPENPANGU_2_FLASH_HF = 'https://huggingface.co/openpangu/openPangu-2.0-Flash'
const ORNITH_15_122B_HF = 'https://huggingface.co/ornith-ai/Ornith-1.5-122B'
const BEAM_10_HF = 'https://huggingface.co/reflection/Beam-1.0-501B-A23B'
const INKLING_HF = 'https://huggingface.co/thinkingmachines/Inkling'
const INKLING_SMALL_HF = 'https://huggingface.co/thinkingmachines/Inkling-Small'
const LAGUNA_S_21_HF = 'https://huggingface.co/poolside/Laguna-S-2.1'
const QWEN3_VL_235B_HF = 'https://huggingface.co/Qwen/Qwen3-VL-235B-A22B-Instruct'
const SAKANA_FUGU_DOC = 'https://sakana.ai'
const VERCEL_TOKEN_PASS_MODEL_DOC = 'https://vercel.com/docs/ai-gateway/token-pass'
const VERCEL_AI_GATEWAY_MODEL_CATALOG = 'https://ai-gateway.vercel.sh/v1/models'
const VERCEL_AI_GATEWAY_CACHE_DOC = 'https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching'
const CLAUDE_MODELS_OVERVIEW = 'https://platform.claude.com/docs/en/models/overview'
const OPENCODE_ZEN_MODELS = 'https://opencode.ai/zen/v1/models'
const OPENCODE_GO_MODELS = 'https://opencode.ai/inference/go/v1/models'
const HUNYUAN_HY41_FLASH_MODEL_CARD = 'https://huggingface.co/tencent/Hy4.1-flash'
const COMMAND_CODE_MODELS = 'https://api.commandcode.ai/provider/v1/models'
const RELAYONE_PRICING = 'https://api.z1rry.cyou/api/pricing'
const MODELS_DEV_CATALOG = 'https://models.dev/api.json'

const AS_OF = '2026-11-30'
const AS_OF_M4 = '2026-12-03'
const AS_OF_DEEPSEEK = '2026-12-14'
const AS_OF_QODER_SOTA = '2026-12-07'
const AS_OF_OPEN_MODELS = '2026-12-08'
const AS_OF_QODER_QCS = '2026-12-10'
const AS_OF_VERCEL_TOKEN_PASS = '2026-12-17'
const AS_OF_OPENDESIGN_FLASH_ECO_1214 = '2026-12-21'
const AS_OF_K3_2_FLASH = '2026-12-22'
const AS_OF_K3_2_FLASH_GATEWAYS = '2026-12-23'
const AS_OF_HY4_1_FLASH = '2026-12-24'
const AS_OF_KIMI_CODE = '2026-12-24'
const AS_OF_WORKBUDDY_DESKTOP_CATALOG = '2026-12-25'
const DOUBAO_WORK_MENU_SOURCE = 'https://github.com/miaocell/magpie-doubao-work-auth/blob/c48678acb256d1e6f7db332eb5d713a15a0bed87/lib/models.mjs'
const DOUBAO_WORK_OFFICIAL_HELP_SOURCE = 'https://www.doubao.com/work/docs/zh-cn/articles/047323472965-work-task-mode (page updated 2026-12-11)'
const AS_OF_DOUBAO_WORK = '2026-12-29'

interface DoubaoWorkFactSeed {
  readonly id: string
  readonly wireId: string
  readonly name: string
  readonly dynamic?: boolean
  readonly context?: number
  readonly contextNote?: string
  readonly efforts?: readonly string[]
  readonly defaultEffort?: string
  readonly reasoningSource?: string
}

function doubaoWorkFactFields(seed: DoubaoWorkFactSeed): ModelFactsRecord['fields'] {
  const reasoningSource = seed.reasoningSource ?? DOUBAO_WORK_MENU_SOURCE
  return {
    contextWindowTokens: seed.context === undefined
      ? notDisclosedFact<number>(DOUBAO_WORK_MENU_SOURCE, 'No exact Work menu/snapshot row discloses this window for this account-dependent model; the line keeps only a local budget.')
      : seed.contextNote === undefined
        ? confirmedFact(seed.context, DOUBAO_WORK_MENU_SOURCE, 'Exact Work brief_list menu evidence carried by the route catalog; this is not a vendor-published API limit.')
        : confirmedFact(seed.context, DOUBAO_WORK_MENU_SOURCE, seed.contextNote),
    maxOutputTokens: notDisclosedFact<number>(DOUBAO_WORK_MENU_SOURCE, 'No upstream output ceiling is disclosed; the line reserves 32,768 tokens locally and does not send max_tokens.'),
    defaultMaxOutputTokens: notDisclosedFact<number>(DOUBAO_WORK_MENU_SOURCE, 'No upstream default output is disclosed; 32,768 is a local request budget only.'),
    reasoningEfforts: seed.efforts === undefined
      ? notDisclosedFact<readonly string[]>(reasoningSource, 'No exact reasoning ladder was captured for this model.')
      : confirmedFact(seed.efforts, reasoningSource, 'Exact Work menu evidence mapped from the upstream integer levels; no extra effort is inferred.'),
    defaultReasoningEffort: seed.defaultEffort === undefined
      ? notDisclosedFact<string>(reasoningSource, 'No default reasoning effort is disclosed for this model.')
      : confirmedFact(seed.defaultEffort, reasoningSource, 'Exact Work menu default; the route still clamps to each row ladder.'),
    inputModalities: notDisclosedFact<readonly ModelInputModality[]>(DOUBAO_WORK_MENU_SOURCE, 'No native input-modality contract is disclosed; this line sends text only and does not bridge images.'),
    structuredOutput: notDisclosedFact<boolean>(DOUBAO_WORK_MENU_SOURCE, 'No structured-output contract is disclosed for this route.'),
    automaticPromptCaching: notDisclosedFact<boolean>(DOUBAO_WORK_MENU_SOURCE, 'No upstream cache field, hit counter or TTL evidence exists for this route.'),
    explicitCacheControl: notDisclosedFact<boolean>(DOUBAO_WORK_MENU_SOURCE, 'No explicit cache-control field is evidenced for this route.'),
  }
}

/** Exact rows plus their upstream wire aliases, so route ids and captured wire ids resolve to the same facts. */
function doubaoWorkFactRecords(): ModelFactsRecord[] {
  const lite = ['low', 'medium', 'high'] as const
  const standard = ['low', 'medium', 'high', 'xhigh', 'max'] as const
  const glm = ['low', 'high', 'max'] as const
  const seeds: readonly DoubaoWorkFactSeed[] = [
    { id: 'auto', wireId: '9', name: 'Auto', dynamic: true },
    { id: 'seed-lite-7b', wireId: 'seed-lite-7b', name: 'Doubao 2.1 Lite', context: 256_000, efforts: lite, defaultEffort: 'high' },
    { id: 'deepseek-v4-1-flash', wireId: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an option and requires the explicit 1m profile.', efforts: standard, defaultEffort: 'high' },
    { id: 'kimi-k3-1-pro', wireId: 'person-kimi-k3-1-pro-261111', name: 'Kimi K3.1 Pro', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option.', efforts: standard, defaultEffort: 'high' },
    { id: 'kimi-k3-1-pro-highspeed', wireId: 'person-kimi-k3-1-pro-highspeed-261111', name: 'Kimi K3.1 Pro Highspeed', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option.', efforts: standard, defaultEffort: 'high' },
    { id: 'kimi-k3', wireId: 'person-kimi-k3-261111', name: 'Kimi K3', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option.', efforts: standard, defaultEffort: 'high' },
    { id: 'glm-5-3', wireId: 'person-glm-5-3-261111', name: 'GLM 5.3', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option.', efforts: glm, defaultEffort: 'high' },
    { id: 'glm-5-3-flash', wireId: 'person-glm-5-3-flash-261111', name: 'GLM 5.3 Flash', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option.', efforts: glm, defaultEffort: 'high' },
    { id: 'deepseek-v4-pro-ga', wireId: 'person-deepseek-v4-pro-ga-260813', name: 'DeepSeek V4 Pro', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option.', efforts: standard, defaultEffort: 'high' },
    { id: 'doubao-2-1-pro', wireId: '5', name: 'Doubao 2.1 Pro', context: 256_000, efforts: lite, defaultEffort: 'high', reasoningSource: DOUBAO_WORK_OFFICIAL_HELP_SOURCE },
    { id: 'glm-5-4', wireId: 'person-glm-5-4', name: 'GLM 5.4', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option; no reasoning ladder was captured.' },
    { id: 'qwen4-max', wireId: 'person-qwen4-max', name: 'Qwen 4 Max', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option; no reasoning ladder was captured.' },
    { id: 'qwen3-8-max', wireId: 'person-qwen3-8-max', name: 'Qwen 3.8 Max', context: 256_000, contextNote: 'The menu default is 256,000; 300,000 is advertised only as an option; no reasoning ladder was captured.' },
    { id: 'mimo-v2-6-flash', wireId: 'person-mimo-v2-6-flash', name: 'MiMo V2.6 Flash', context: 256_000, contextNote: 'The menu default is 256,000; 1M is advertised only as an explicit profile option; no reasoning ladder was captured.' },
    { id: 'mimo-v2-6-pro', wireId: 'person-mimo-v2-6-pro', name: 'MiMo V2.6 Pro', context: 256_000, contextNote: 'The menu default is 256,000; 300,000 is advertised only as an option; no reasoning ladder was captured.' },
    { id: 'minimax-m4', wireId: 'person-minimax-m4', name: 'MiniMax M4' },
  ]
  return seeds.flatMap((seed): ModelFactsRecord[] => {
    const fields = doubaoWorkFactFields(seed)
    const identity = seed.dynamic === true ? 'dynamic-route' as const : 'exact' as const
    const canonicalId = seed.dynamic === true ? null : seed.id
    const records = [defineModelFactsRecord({
      id: seed.id, provider: 'doubao-work', wireId: seed.id, identity, canonicalId,
      resolvedVersion: seed.name, asOf: AS_OF_DOUBAO_WORK, fields,
    })]
    if (seed.wireId !== seed.id) records.push(defineModelFactsRecord({
      id: seed.id, provider: 'doubao-work', wireId: seed.wireId,
      identity: seed.dynamic === true ? 'dynamic-route' : 'provider-alias', canonicalId,
      resolvedVersion: seed.name, asOf: AS_OF_DOUBAO_WORK, fields,
    }))
    return records
  })
}

function relayOneDeepSeekFields(): ModelFactsRecord['fields'] {
  return {
    contextWindowTokens: confirmedFact(1_000_000, DEEPSEEK_MODEL_PRICING_DOC),
    maxOutputTokens: confirmedFact(393_216, DEEPSEEK_CHAT_COMPLETION_DOC),
    defaultMaxOutputTokens: notDisclosedFact<number>(
      DEEPSEEK_CHAT_COMPLETION_DOC,
      'The default is effort-dependent: 8K with thinking off, 64K with thinking on, and 128K with reasoning_effort=max.',
    ),
    reasoningEfforts: confirmedFact(['none', 'low', 'high', 'max'], DEEPSEEK_CHAT_COMPLETION_DOC),
    defaultReasoningEffort: confirmedFact('high', DEEPSEEK_CHAT_COMPLETION_DOC),
    // DeepSeek's own API advertises Vision for deepseek-flash, but RelayOne's routes for this
    // family accept text only, so the route fact conflicts with the vendor's model card.
    inputModalities: conflictingFact(
      DEEPSEEK_MODEL_PRICING_DOC,
      'The vendor documents Vision support; the RelayOne deployment accepts no image input for this family.',
      ['text'],
    ),
    structuredOutput: confirmedFact(true, DEEPSEEK_CHAT_COMPLETION_DOC),
    automaticPromptCaching: confirmedFact(true, DEEPSEEK_MODEL_PRICING_DOC),
    explicitCacheControl: notDisclosedFact<boolean>(DEEPSEEK_CHAT_COMPLETION_DOC),
  }
}

function vercelTokenPassFields(input: {
  contextWindowTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly string[]
  inputModalities: readonly ModelInputModality[]
  explicitCacheControl: boolean
}): ModelFactsRecord['fields'] {
  return {
    contextWindowTokens: confirmedFact(input.contextWindowTokens, VERCEL_AI_GATEWAY_MODEL_CATALOG),
    maxOutputTokens: confirmedFact(input.maxOutputTokens, VERCEL_AI_GATEWAY_MODEL_CATALOG),
    defaultMaxOutputTokens: notDisclosedFact<number>(VERCEL_AI_GATEWAY_MODEL_CATALOG, 'The catalog publishes a ceiling, not a default request reservation.'),
    reasoningEfforts: confirmedFact(input.reasoningEfforts, VERCEL_AI_GATEWAY_MODEL_CATALOG),
    defaultReasoningEffort: notDisclosedFact<string>(VERCEL_AI_GATEWAY_MODEL_CATALOG, 'Reasoning options are declared without a route-specific default.'),
    inputModalities: confirmedFact(input.inputModalities, VERCEL_AI_GATEWAY_MODEL_CATALOG, 'Gateway endpoint modalities; this plugin currently maps text and image attachments only.'),
    structuredOutput: confirmedFact(true, VERCEL_AI_GATEWAY_MODEL_CATALOG),
    automaticPromptCaching: confirmedFact(true, VERCEL_AI_GATEWAY_CACHE_DOC),
    explicitCacheControl: input.explicitCacheControl
      ? confirmedFact(true, VERCEL_AI_GATEWAY_CACHE_DOC)
      : notDisclosedFact<boolean>(VERCEL_AI_GATEWAY_MODEL_CATALOG, 'The route has implicit caching; no model-specific explicit-marker contract is declared.'),
    openWeights: notDisclosedFact<boolean>(VERCEL_TOKEN_PASS_MODEL_DOC, 'Token Pass describes featured open-weight models, but this route evidence is not proof of downloadable weight files.'),
  }
}

export const MODEL_FACT_RECORDS: readonly ModelFactsRecord[] = [
  defineModelFactsRecord({
    id: 'grok-4.7',
    provider: 'grok',
    wireId: 'grok-4.7',
    identity: 'exact',
    canonicalId: 'grok-4.7',
    resolvedVersion: 'grok-4.7',
    asOf: AS_OF,
    fields: {
      contextWindowTokens: confirmedFact(500_000, GROK_MODEL_DOC),
      maxOutputTokens: notApplicableFact<number>(
        GROK_MODEL_DOC,
        'Official model documentation states "No text output limit". The API default remains 128000 and can be increased; the shared 500000-token context window still applies.',
      ),
      defaultMaxOutputTokens: confirmedFact(128_000, GROK_RESPONSES_DOC),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh'], GROK_RESPONSES_DOC),
      defaultReasoningEffort: confirmedFact('high', GROK_RESPONSES_DOC),
      inputModalities: confirmedFact(['text', 'image'], GROK_MODEL_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'step-5',
    provider: 'step-code',
    wireId: 'step-5',
    identity: 'exact',
    canonicalId: 'step-5',
    resolvedVersion: 'Step 5',
    asOf: AS_OF,
    fields: {
      contextWindowTokens: confirmedFact(1_048_576, STEP_MODEL_DOC),
      maxOutputTokens: confirmedFact(65_536, STEP_MODEL_DOC),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], STEP_MODEL_DOC),
      defaultReasoningEffort: confirmedFact('high', STEP_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], STEP_MODEL_DOC),
      openWeights: confirmedFact(
        false,
        STEP_GA_ANNOUNCEMENT,
        'The GA announcement says "Open weights are coming". Official HF/ModelScope/GitHub channels contain only Preview weights, so GA weights are not currently released.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'step-5-preview',
    provider: 'step-code',
    wireId: 'step-5-preview',
    identity: 'exact',
    canonicalId: 'step-5-preview',
    resolvedVersion: 'Step 5 Preview',
    asOf: AS_OF,
    fields: {
      contextWindowTokens: confirmedFact(
        1_048_576,
        STEP_PREVIEW_HF,
        'The Hugging Face weight configuration declares a 1M window; this row still describes the hosted API, whose output ceiling is 65536.',
      ),
      maxOutputTokens: confirmedFact(65_536, STEP_MODEL_DOC),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high'], STEP_MODEL_DOC),
      defaultReasoningEffort: confirmedFact('high', STEP_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], STEP_MODEL_DOC),
      openWeights: confirmedFact(true, STEP_PREVIEW_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'LongCat-2.5',
    provider: 'longcat',
    wireId: 'LongCat-2.5',
    identity: 'exact',
    canonicalId: 'LongCat-2.5',
    resolvedVersion: 'LongCat-2.5',
    asOf: AS_OF,
    fields: {
      contextWindowTokens: confirmedFact(
        1_048_576,
        LONGCAT_MODEL_DOC,
        'The open-weight Hugging Face config declares 524288 positions; the managed API documents 1048576.',
      ),
      maxOutputTokens: confirmedFact(262_144, LONGCAT_MODEL_DOC),
      automaticPromptCaching: confirmedFact(
        true,
        LONGCAT_PRICING_DOC,
        'Cache-hit input tokens have a published discounted price, so the managed service caches prompts automatically.',
      ),
      explicitCacheControl: notDisclosedFact<boolean>(
        LONGCAT_RESPONSES_DOC,
        'Chat Completions and Messages publish no cache_control; Responses publishes prompt_cache_key and cached-token usage, not an explicit breakpoint contract.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'DeepSeek-Flash',
    provider: 'minimax-code',
    wireId: 'DeepSeek-Flash',
    identity: 'provider-alias',
    canonicalId: 'deepseek/deepseek-v4.1-flash-1214',
    resolvedVersion: 'DeepSeek-V4.1-Flash-1214',
    asOf: AS_OF_DEEPSEEK,
    fields: {
      // MiniMax M Plan publishes this self-hosted offering under the picker id DeepSeek-Flash.
      // Values below are from the minimax and minimax-cn entries in models.dev's public catalog.
      contextWindowTokens: confirmedFact(1_000_000, MINIMAX_DEEPSEEK_CATALOG),
      maxOutputTokens: confirmedFact(393_216, MINIMAX_DEEPSEEK_CATALOG),
      defaultMaxOutputTokens: notDisclosedFact<number>(
        MINIMAX_DEEPSEEK_CATALOG,
        'The M Plan catalog declares the output ceiling but no recommended request default; this route asks for the declared ceiling.',
      ),
      reasoningEfforts: confirmedFact(['none', 'low', 'high', 'max'], MINIMAX_DEEPSEEK_CATALOG),
      defaultReasoningEffort: notDisclosedFact<string>(
        MINIMAX_DEEPSEEK_CATALOG,
        'No default effort is declared; an untouched conversation omits output_config and leaves it to the service.',
      ),
      inputModalities: confirmedFact(['text', 'image'], MINIMAX_DEEPSEEK_CATALOG),
      openWeights: confirmedFact(true, MINIMAX_DEEPSEEK_CATALOG),
      automaticPromptCaching: confirmedFact(true, MINIMAX_DEEPSEEK_CATALOG),
      explicitCacheControl: notDisclosedFact<boolean>(
        MINIMAX_DEEPSEEK_CATALOG,
        'The catalog marks automatic cache-read pricing but exposes no explicit prompt-cache-control contract.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'MiniMax-M4',
    provider: 'minimax-code',
    wireId: 'MiniMax-M4',
    identity: 'exact',
    canonicalId: 'MiniMax-M4',
    resolvedVersion: 'MiniMax-M4',
    asOf: AS_OF,
    fields: {
      architecture: confirmedFact(
        'MoE with MiniMax Sparse Attention 2 (MSA2) on all attention layers and MFlashKV',
        MINIMAX_M4_REPORT,
        'The report publishes 2.74T total and 66B active parameters. MFlashKV offload is an inference-system feature, not a prompt-cache API contract.',
      ),
      contextWindowTokens: confirmedFact(1_000_000, MINIMAX_MODEL_DOC),
      openWeights: confirmedFact(
        false,
        MINIMAX_M4_REPORT,
        'The report calls M4 open-weight, but the repository and API documentation still say weights are to follow; no public GA weight files are published.',
      ),
      maxOutputTokens: confirmedFact(262_144, MINIMAX_MODEL_DOC),
      defaultMaxOutputTokens: confirmedFact(131_072, MINIMAX_MODEL_DOC),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], MINIMAX_MODEL_DOC),
      defaultReasoningEffort: confirmedFact('max', MINIMAX_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], MINIMAX_MODEL_DOC),
      automaticPromptCaching: confirmedFact(true, MINIMAX_MODEL_DOC),
      explicitCacheControl: confirmedFact(false, MINIMAX_MODEL_DOC),
      structuredOutput: notDisclosedFact<boolean>(
        MINIMAX_RESPONSES_SCHEMA,
        'Responses text.format only publishes text; the M4 OpenAI and Anthropic schemas contain no json_schema output contract.',
      ),
    },
  }),

  ...(['Sonus', 'Cantus'] as const).map(id =>
    defineModelFactsRecord({
      id,
      provider: 'qoder',
      wireId: id,
      // Qoder only publishes product names and gateway keys; neither is a vendor model id.
      identity: 'stealth',
      canonicalId: null,
      resolvedVersion: null,
      asOf: AS_OF_QODER_SOTA,
      fields: {
        contextWindowTokens: confirmedFact(
          1_000_000,
          QODER_MODEL_LIST,
          `The authenticated live row for ${id} reports a 1M context_config option.`,
        ),
        reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], QODER_MODEL_LIST),
        defaultReasoningEffort: confirmedFact('high', QODER_MODEL_LIST),
        inputModalities: confirmedFact(['text', 'image'], QODER_MODEL_LIST),
      },
    }),
  ),

  defineModelFactsRecord({
    id: 'MiniMax-M4',
    provider: 'qoder',
    wireId: 'MiniMax-M4',
    identity: 'exact',
    canonicalId: 'MiniMax-M4',
    resolvedVersion: 'MiniMax-M4',
    asOf: AS_OF_M4,
    fields: {
      contextWindowTokens: confirmedFact(
        1_000_000,
        QODER_MODEL_LIST,
        'The authenticated catalog row with key mmodel_latest reports context_config.default.token_count=1000000.',
      ),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], QODER_MODEL_LIST),
      inputModalities: confirmedFact(
        ['text', 'image'],
        QODER_MODEL_LIST,
        'is_vl=true. The MiniMax model card also lists video, but this route does not expose a video bridge.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'Qwen4-Max',
    provider: 'qoder',
    wireId: 'Qwen4-Max',
    identity: 'provider-alias',
    canonicalId: 'Qwen4-Max',
    resolvedVersion: 'Qwen4-Max',
    asOf: AS_OF_QODER_QCS,
    fields: {
      maxOutputTokens: conflictingFact(
        QODER_QCS_CONFIG,
        'The official Qoder 1.1.96 client logged model_max_output_tokens.models.qmodel_latest=64000, '
        + 'while a live global account on 2026-12-10 received the namespace without that key and resolved to the '
        + '32000 default. The output limit is account/config-dependent, not a fixed model fact.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'minimax/minimax-m4',
    provider: 'command-code',
    wireId: 'minimax/minimax-m4',
    identity: 'exact',
    canonicalId: 'MiniMax-M4',
    resolvedVersion: 'MiniMax-M4',
    asOf: AS_OF_M4,
    fields: {
      contextWindowTokens: confirmedFact(
        1_000_000,
        COMMAND_CODE_MODEL_REGISTRY,
        'The public registry row reports context_length=1000000 and only /chat/completions.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'minimax-m4',
    provider: 'opendesign',
    wireId: 'minimax-m4',
    identity: 'exact',
    canonicalId: 'MiniMax-M4',
    resolvedVersion: 'MiniMax-M4',
    asOf: AS_OF_M4,
    fields: {
      contextWindowTokens: confirmedFact(
        1_000_000,
        MINIMAX_MODEL_DOC,
        'The public price list confirms availability; the gateway publishes no capability fields, so this window is the model card figure.',
      ),
      maxOutputTokens: confirmedFact(
        262_144,
        MINIMAX_MODEL_DOC,
        'The public price list is OPENDESIGN_MODEL_PRICES and carries no output ceiling; this is the hosted MiniMax API ceiling.',
      ),
      structuredOutput: notDisclosedFact<boolean>(
        OPENDESIGN_MODEL_PRICES,
        'The gateway price row confirms availability but publishes no structured-output contract.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'deepseek-v4.1-flash-eco-1214',
    provider: 'opendesign',
    wireId: 'deepseek-v4.1-flash-eco-1214',
    identity: 'exact',
    canonicalId: 'deepseek-v4.1-flash-eco-1214',
    resolvedVersion: 'DeepSeek-V4.1-Flash-Eco-1214',
    asOf: AS_OF_OPENDESIGN_FLASH_ECO_1214,
    fields: {
      contextWindowTokens: confirmedFact(
        1_000_000,
        DEEPSEEK_MODEL_PRICING_DOC,
        'Vendor V4.1 Flash window. The exact Eco-1214 row is confirmed by OPENDESIGN_MODEL_PRICES, which publishes no capability columns.',
      ),
      inputModalities: confirmedFact(
        ['text', 'image'],
        DEEPSEEK_MODEL_PRICING_DOC,
        'Vendor V4.1 Flash vision input. The gateway listing under-reports this Eco variant as text-only even though the route accepts images.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'minimax-m4',
    provider: 'tencent-tokenhub',
    wireId: 'minimax-m4',
    identity: 'exact',
    canonicalId: 'MiniMax-M4',
    resolvedVersion: 'MiniMax-M4',
    asOf: AS_OF_M4,
    fields: {
      contextWindowTokens: confirmedFact(1_000_000, TENCENT_MINIMAX_DOC),
      maxOutputTokens: confirmedFact(524_288, TENCENT_MINIMAX_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], TENCENT_MINIMAX_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'k3',
    provider: 'kimi-code',
    wireId: 'k3',
    identity: 'exact',
    canonicalId: 'k3',
    resolvedVersion: 'K3',
    asOf: AS_OF_KIMI_CODE,
    fields: {
      contextWindowTokens: confirmedFact(
        262_144,
        KIMI_CODE_MODEL_DOC,
        'Plus/Moderato allows 262144; Pro/Allegretto and above unlock 1048576.',
      ),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], KIMI_CODE_MODEL_DOC),
      defaultReasoningEffort: confirmedFact('high', KIMI_CODE_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], KIMI_CODE_MODEL_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'k3-256k',
    provider: 'kimi-code',
    wireId: 'k3-256k',
    identity: 'exact',
    canonicalId: 'k3-256k',
    resolvedVersion: 'K3',
    asOf: AS_OF_KIMI_CODE,
    fields: {
      contextWindowTokens: confirmedFact(262_144, KIMI_CODE_MODEL_DOC),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], KIMI_CODE_MODEL_DOC),
      defaultReasoningEffort: confirmedFact('high', KIMI_CODE_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image'], KIMI_CODE_MODEL_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'kimi-for-coding',
    provider: 'kimi-code',
    wireId: 'kimi-for-coding',
    identity: 'provider-alias',
    canonicalId: null,
    resolvedVersion: 'K2.8 Preview',
    asOf: AS_OF,
    fields: {
      contextWindowTokens: confirmedFact(1_048_576, KIMI_CODE_MODEL_DOC),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], KIMI_CODE_MODEL_DOC),
      defaultReasoningEffort: confirmedFact('max', KIMI_CODE_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], KIMI_CODE_MODEL_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'kimi-for-coding-highspeed',
    provider: 'kimi-code',
    wireId: 'kimi-for-coding-highspeed',
    identity: 'exact',
    canonicalId: 'kimi-for-coding-highspeed',
    resolvedVersion: 'K2.7 Code HighSpeed',
    asOf: AS_OF,
    fields: {
      contextWindowTokens: confirmedFact(262_144, KIMI_CODE_MODEL_DOC),
      reasoningEfforts: confirmedFact(['high'], KIMI_CODE_MODEL_DOC),
      defaultReasoningEffort: confirmedFact('high', KIMI_CODE_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], KIMI_CODE_MODEL_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'k3.1-pro',
    provider: 'kimi-code',
    wireId: 'k3.1-pro',
    identity: 'exact',
    canonicalId: 'k3.1-pro',
    resolvedVersion: 'K3.1 Pro',
    asOf: AS_OF_KIMI_CODE,
    fields: {
      contextWindowTokens: confirmedFact(
        262_144,
        KIMI_CODE_MODEL_DOC,
        'Plus/Moderato allows 262144; Pro/Allegretto and above unlock 1048576.',
      ),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], KIMI_CODE_MODEL_DOC),
      defaultReasoningEffort: confirmedFact(
        'high',
        KIMI_CODE_MODEL_DOC,
        'The Kimi Code entry defaults to high; the API documentation defaults to max.',
      ),
      inputModalities: confirmedFact(['text', 'image', 'video'], KIMI_CODE_MODEL_DOC),
    },
  }),
  defineModelFactsRecord({
    id: 'k3.1-pro-highspeed',
    provider: 'kimi-code',
    wireId: 'k3.1-pro-highspeed',
    identity: 'exact',
    canonicalId: 'k3.1-pro-highspeed',
    resolvedVersion: 'K3.1 Pro Highspeed',
    asOf: AS_OF_KIMI_CODE,
    fields: {
      contextWindowTokens: confirmedFact(1_048_576, KIMI_CODE_MODEL_DOC, 'Available on Pro/Allegretto and above.'),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], KIMI_CODE_MODEL_DOC, 'Thinking cannot be disabled.'),
      defaultReasoningEffort: confirmedFact('high', KIMI_CODE_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], KIMI_CODE_MODEL_DOC),
    },
  }),
  defineModelFactsRecord({
    id: 'k3.2-flash',
    provider: 'kimi-code',
    wireId: 'k3.2-flash',
    identity: 'exact',
    canonicalId: 'k3.2-flash',
    resolvedVersion: 'K3.2 Flash',
    asOf: AS_OF_KIMI_CODE,
    fields: {
      // A planned weight release is not evidence that the files are available.
      architecture: notDisclosedFact(
        KIMI_K32_FLASH_BLOG,
        'Launch blog describes a smaller model for speed and cost efficiency without publishing parameter count or attention architecture.',
      ),
      contextWindowTokens: confirmedFact(
        1_048_576,
        KIMI_CODE_MODEL_DOC,
        'Both the official model table and live /v1/models listing report 1048576 on legacy Andante / new Plus and above.',
      ),
      maxOutputTokens: notDisclosedFact(
        KIMI_CODE_MODEL_DOC,
        'Kimi Code publishes a context window, not an independent output ceiling. The plugin budgets output locally.',
      ),
      defaultMaxOutputTokens: notDisclosedFact(
        KIMI_CODE_MODEL_DOC,
        'The completion default documented for the pay-as-you-go API is not a Kimi Code subscription default.',
      ),
      reasoningEfforts: confirmedFact(
        ['low', 'high', 'max'],
        KIMI_CODE_MODEL_DOC,
        'Thinking cannot be disabled: none/disabled is rejected with HTTP 400.',
      ),
      defaultReasoningEffort: confirmedFact('high', KIMI_CODE_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image', 'video'], KIMI_CODE_MODEL_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'GLM-5.1',
    provider: 'glm-coding-plan',
    wireId: 'GLM-5.1',
    identity: 'exact',
    canonicalId: 'GLM-5.1',
    resolvedVersion: 'GLM-5.1',
    asOf: AS_OF,
    fields: {
      architecture: confirmedFact('MoE + MLA + DSA, 78 layers', GLM_51_DOC),
      contextWindowTokens: confirmedFact(
        202_752,
        GLM_51_DOC,
        'The API documentation rounds this window to 200K; the official configuration uses 202752.',
      ),
      maxOutputTokens: confirmedFact(128_000, GLM_51_DOC),
      inputModalities: confirmedFact(['text'], GLM_51_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'GLM-5.3',
    provider: 'glm-coding-plan',
    wireId: 'GLM-5.3',
    identity: 'exact',
    canonicalId: 'GLM-5.3',
    resolvedVersion: 'GLM-5.3',
    asOf: AS_OF,
    fields: {
      architecture: confirmedFact('GLM-5.2 base with post-training', GLM_53_DOC),
      contextWindowTokens: confirmedFact(1_048_576, GLM_53_DOC),
      maxOutputTokens: confirmedFact(128_000, GLM_53_DOC),
      inputModalities: confirmedFact(['text'], GLM_53_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'GLM-5.4',
    provider: 'glm-coding-plan',
    wireId: 'GLM-5.4',
    identity: 'exact',
    canonicalId: 'GLM-5.4',
    resolvedVersion: 'GLM-5.4',
    asOf: AS_OF,
    fields: {
      architecture: confirmedFact(
        '28-layer loop block repeated twice',
        GLM_54_DOC,
        'Preserved Thinking is enabled by default. The dedicated top-k is not disclosed; the inherited 2048 is not a GLM-5.4-specific value.',
      ),
      contextWindowTokens: confirmedFact(1_048_576, GLM_54_DOC),
      maxOutputTokens: confirmedFact(128_000, GLM_54_DOC),
    },
  }),

  defineModelFactsRecord({
    id: 'default-model',
    provider: 'workbuddy-subscription',
    wireId: 'default-model',
    identity: 'dynamic-route',
    canonicalId: null,
    resolvedVersion: null,
    asOf: AS_OF,
    fields: {},
  }),

  defineModelFactsRecord({
    id: 'hy4-preview-x',
    provider: 'workbuddy-subscription',
    wireId: 'hy4-preview-x',
    identity: 'unknown',
    canonicalId: null,
    resolvedVersion: null,
    asOf: AS_OF,
    fields: {},
  }),

  defineModelFactsRecord({
    id: 'hunyuan-chat',
    provider: 'workbuddy-subscription',
    wireId: 'hunyuan-chat',
    identity: 'unknown',
    canonicalId: null,
    resolvedVersion: null,
    asOf: AS_OF,
    fields: {
      architecture: conflictingFact(
        WORKBUDDY_GATEWAY_CONFIG,
        'Gateway id only: it is neither confirmed as Hunyuan TurboS nor safe to bind to another Hunyuan row, so no backend capability is inherited.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'minimax-m4',
    provider: 'workbuddy-subscription',
    wireId: 'minimax-m4',
    identity: 'exact',
    canonicalId: 'MiniMax-M4',
    resolvedVersion: 'MiniMax-M4',
    asOf: AS_OF_M4,
    fields: {
      contextWindowTokens: confirmedFact(
        1_000_000,
        WORKBUDDY_GATEWAY_CONFIG,
        'The CN /v3/config row reports contextWindow=1000000 and maxContextWindow=1000000; intl does not list this id.',
      ),
      maxOutputTokens: confirmedFact(128_000, WORKBUDDY_GATEWAY_CONFIG),
      reasoningEfforts: confirmedFact(
        ['low', 'medium', 'high', 'xhigh', 'max'],
        WORKBUDDY_GATEWAY_CONFIG,
      ),
      defaultReasoningEffort: confirmedFact('high', WORKBUDDY_GATEWAY_CONFIG),
      inputModalities: confirmedFact(['text', 'image'], WORKBUDDY_GATEWAY_CONFIG),
    },
  }),

  ...(['Auto', 'Ultimate', 'Performance', 'Fast', 'Efficient'] as const).map(id =>
    defineModelFactsRecord({
      id,
      provider: 'qoder',
      wireId: id,
      identity: 'dynamic-route',
      canonicalId: null,
      resolvedVersion: null,
      asOf: AS_OF,
      fields: {},
    }),
  ),

  defineModelFactsRecord({
    id: 'deepseek-v4.1-flash-1214', provider: 'relayone', wireId: 'deepseek-v4.1-flash-1214',
    identity: 'provider-alias', canonicalId: 'deepseek-flash', resolvedVersion: 'DeepSeek-V4.1-Flash-1214',
    asOf: AS_OF_DEEPSEEK, fields: relayOneDeepSeekFields(),
  }),
  defineModelFactsRecord({
    id: 'deepseek-v4.1-flash-1017', provider: 'relayone', wireId: 'deepseek-v4.1-flash-1017',
    identity: 'provider-alias', canonicalId: 'deepseek-flash', resolvedVersion: 'DeepSeek-V4.1-Flash-1017',
    asOf: AS_OF_DEEPSEEK, fields: relayOneDeepSeekFields(),
  }),
  defineModelFactsRecord({
    id: 'deepseek-v4.1-flash', provider: 'relayone', wireId: 'deepseek-v4.1-flash',
    identity: 'provider-alias', canonicalId: 'deepseek-flash', resolvedVersion: 'DeepSeek-V4.1-Flash-1214',
    asOf: AS_OF_DEEPSEEK, fields: relayOneDeepSeekFields(),
  }),
  defineModelFactsRecord({
    id: 'deepseek-flash', provider: 'relayone', wireId: 'deepseek-flash',
    identity: 'exact', canonicalId: 'deepseek-flash', resolvedVersion: 'DeepSeek-V4.1-Flash-1214',
    asOf: AS_OF_DEEPSEEK, fields: relayOneDeepSeekFields(),
  }),
  defineModelFactsRecord({
    id: 'deepseek-v4-flash', provider: 'relayone', wireId: 'deepseek-v4-flash',
    identity: 'provider-alias', canonicalId: 'deepseek-flash', resolvedVersion: 'DeepSeek-V4.1-Flash-1214',
    asOf: AS_OF_DEEPSEEK, fields: relayOneDeepSeekFields(),
  }),
  defineModelFactsRecord({
    id: 'deepseek-v4-flash-vision-exp', provider: 'relayone', wireId: 'deepseek-v4-flash-vision-exp',
    identity: 'provider-alias', canonicalId: 'deepseek-flash', resolvedVersion: 'DeepSeek-V4.1-Flash-1214',
    asOf: AS_OF_DEEPSEEK, fields: relayOneDeepSeekFields(),
  }),
  defineModelFactsRecord({
    id: 'deepseek-v4-pro', provider: 'relayone', wireId: 'deepseek-v4-pro',
    identity: 'exact', canonicalId: 'deepseek-v4-pro', resolvedVersion: 'DeepSeek-V4-Pro-0813',
    asOf: AS_OF_DEEPSEEK, fields: relayOneDeepSeekFields(),
  }),

  defineModelFactsRecord({
    id: 'mistral/mistral-large-4',
    provider: 'command-code',
    wireId: 'mistral/mistral-large-4',
    identity: 'exact',
    canonicalId: 'Mistral-Large-4-1T-A52B',
    resolvedVersion: 'Mistral Large 4',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (1T total, ~52B active) with MLA + DSA top-2048 indexer across 72 layers',
        MISTRAL_LARGE_4_HF,
      ),
      contextWindowTokens: confirmedFact(
        524_288,
        COMMAND_CODE_MODEL_REGISTRY,
        'Open weights support 1M natively; the Command Code route registers 524288.',
      ),
      maxOutputTokens: confirmedFact(262_144, COMMAND_CODE_MODEL_REGISTRY),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high'], COMMAND_CODE_MODEL_REGISTRY),
      inputModalities: confirmedFact(['text', 'image'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, MISTRAL_LARGE_4_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'nvidia/nemotron-3-ultra-550b-a55b',
    provider: 'command-code',
    wireId: 'nvidia/nemotron-3-ultra-550b-a55b',
    identity: 'exact',
    canonicalId: 'NVIDIA-Nemotron-3-Ultra-550B-A55B',
    resolvedVersion: 'Nemotron 3 Ultra',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'Hybrid Mamba-2 + Attention LatentMoE (550B total, 55B active)',
        NEMOTRON_3_ULTRA_HF,
      ),
      contextWindowTokens: confirmedFact(1_000_000, COMMAND_CODE_MODEL_REGISTRY),
      inputModalities: confirmedFact(['text'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, NEMOTRON_3_ULTRA_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'nvidia/nemotron-3.5-super-vl',
    provider: 'command-code',
    wireId: 'nvidia/nemotron-3.5-super-vl',
    identity: 'exact',
    canonicalId: 'NVIDIA-Nemotron-3.5-Super-VL-120B-A12B',
    resolvedVersion: 'Nemotron 3.5 Super VL',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'Hybrid Mamba-2 + Attention MoE (120B total, 12B active, 88 layers)',
        NEMOTRON_35_SUPER_VL_HF,
      ),
      contextWindowTokens: confirmedFact(
        262_144,
        COMMAND_CODE_MODEL_REGISTRY,
        'Open weights support up to 1M natively; the Command Code route registers 262144.',
      ),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high'], COMMAND_CODE_MODEL_REGISTRY),
      inputModalities: confirmedFact(['text', 'image'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, NEMOTRON_35_SUPER_VL_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'meta/muse-spark-open',
    provider: 'command-code',
    wireId: 'meta/muse-spark-open',
    identity: 'exact',
    canonicalId: 'Muse-Spark-Open-816B-A42B',
    resolvedVersion: 'Muse Spark Open',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (816B total, ~42B active, 62 layers) with 46 SWA (W=2048) + 16 global GQA layers',
        MUSE_SPARK_OPEN_HF,
      ),
      contextWindowTokens: confirmedFact(1_048_576, COMMAND_CODE_MODEL_REGISTRY),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high'], COMMAND_CODE_MODEL_REGISTRY),
      inputModalities: confirmedFact(['text', 'image'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, MUSE_SPARK_OPEN_HF, 'Distinct from closed Muse Spark 1.x and Muse Wonder API models.'),
    },
  }),

  ...(['ornith/ornith-1.5-122b', 'ornith/ornith-1.5-122b:free'] as const).map(id =>
    defineModelFactsRecord({
      id,
      provider: 'command-code',
      wireId: id,
      identity: 'exact',
      canonicalId: 'Ornith-1.5-122B',
      resolvedVersion: 'Ornith 1.5 122B',
      asOf: AS_OF_OPEN_MODELS,
      fields: {
        architecture: confirmedFact(
          'Qwen3.5-MoE derivative (48 layers: 36 Gated DeltaNet + 12 global GQA, 3:1 ratio)',
          ORNITH_15_122B_HF,
        ),
        contextWindowTokens: confirmedFact(262_144, COMMAND_CODE_MODEL_REGISTRY),
        inputModalities: confirmedFact(['text', 'image'], COMMAND_CODE_MODEL_REGISTRY),
        openWeights: confirmedFact(true, ORNITH_15_122B_HF),
      },
    }),
  ),

  defineModelFactsRecord({
    id: 'reflection/beam:free',
    provider: 'command-code',
    wireId: 'reflection/beam:free',
    identity: 'provider-alias',
    canonicalId: 'Beam-1.0-501B-A23B',
    resolvedVersion: 'Beam 1.0',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (501B total, 23B active) with gated GQA, SWA (W=512) + global NoPE attention',
        BEAM_10_HF,
      ),
      contextWindowTokens: confirmedFact(1_048_576, COMMAND_CODE_MODEL_REGISTRY),
      maxOutputTokens: confirmedFact(131_072, COMMAND_CODE_MODEL_REGISTRY),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], COMMAND_CODE_MODEL_REGISTRY),
      inputModalities: confirmedFact(['text'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, BEAM_10_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'thinkingmachines/inkling',
    provider: 'command-code',
    wireId: 'thinkingmachines/inkling',
    identity: 'provider-alias',
    canonicalId: 'Inkling',
    resolvedVersion: 'Inkling',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (975B total, 41B active, 66 layers) with 5:1 SWA (W=512) + global GQA, relative attention and SConv',
        INKLING_HF,
      ),
      contextWindowTokens: confirmedFact(
        256_000,
        COMMAND_CODE_MODEL_REGISTRY,
        'Open weights support 1M natively; the Command Code route registers 256000.',
      ),
      inputModalities: confirmedFact(['text', 'image'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, INKLING_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'thinkingmachines/inkling-small',
    provider: 'command-code',
    wireId: 'thinkingmachines/inkling-small',
    identity: 'exact',
    canonicalId: 'Inkling-Small',
    resolvedVersion: 'Inkling Small',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (276B total, 12B active) with SWA + global hybrid relative attention and SConv',
        INKLING_SMALL_HF,
      ),
      contextWindowTokens: confirmedFact(1_000_000, COMMAND_CODE_MODEL_REGISTRY),
      inputModalities: confirmedFact(['text', 'image'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, INKLING_SMALL_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'poolside/laguna-s-2.1-free',
    provider: 'command-code',
    wireId: 'poolside/laguna-s-2.1-free',
    identity: 'exact',
    canonicalId: 'Laguna-S-2.1',
    resolvedVersion: 'Laguna S 2.1',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (118B total, 8B active, 48 layers) with 3:1 SWA (W=512) + global GQA',
        LAGUNA_S_21_HF,
      ),
      contextWindowTokens: confirmedFact(
        256_000,
        COMMAND_CODE_MODEL_REGISTRY,
        'Open weights support 1M natively; the Command Code free route registers 256000.',
      ),
      maxOutputTokens: confirmedFact(32_768, COMMAND_CODE_MODEL_REGISTRY),
      inputModalities: confirmedFact(['text'], COMMAND_CODE_MODEL_REGISTRY),
      openWeights: confirmedFact(true, LAGUNA_S_21_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'sakana/fugu-ultra',
    provider: 'command-code',
    wireId: 'sakana/fugu-ultra',
    identity: 'dynamic-route',
    canonicalId: null,
    resolvedVersion: null,
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      openWeights: confirmedFact(
        false,
        SAKANA_FUGU_DOC,
        'Multi-agent orchestration endpoint routing across frontier backend models rather than a single open-weight model.',
      ),
    },
  }),

  defineModelFactsRecord({
    id: 'OpenPangu-2.0-Pro',
    provider: 'codearts',
    wireId: 'OpenPangu-2.0-Pro',
    identity: 'exact',
    canonicalId: 'openPangu-2.0-Pro',
    resolvedVersion: 'openPangu 2.0 Pro',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (505B total, 18B active) with MLA and 1:2 DSA/SWA layered hybrid attention',
        OPENPANGU_2_PRO_HF,
      ),
      contextWindowTokens: confirmedFact(
        524_288,
        OPENPANGU_2_PRO_HF,
        'Native open-weight context length; CodeArts cold-start fallback keeps a conservative local budget until live discovery.',
      ),
      openWeights: confirmedFact(true, OPENPANGU_2_PRO_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'OpenPangu-2.0-Flash',
    provider: 'codearts',
    wireId: 'OpenPangu-2.0-Flash',
    identity: 'exact',
    canonicalId: 'openPangu-2.0-Flash',
    resolvedVersion: 'openPangu 2.0 Flash',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (92B total, 6B active) with MLA and 1:2 DSA/SWA layered hybrid attention',
        OPENPANGU_2_FLASH_HF,
      ),
      contextWindowTokens: confirmedFact(
        524_288,
        OPENPANGU_2_FLASH_HF,
        'Native open-weight context length; CodeArts cold-start fallback keeps a conservative local budget until live discovery.',
      ),
      openWeights: confirmedFact(true, OPENPANGU_2_FLASH_HF),
    },
  }),

  defineModelFactsRecord({
    id: 'Qwen3-VL-235B',
    provider: 'codearts',
    wireId: 'Qwen3-VL-235B',
    identity: 'exact',
    canonicalId: 'Qwen3-VL-235B-A22B',
    resolvedVersion: 'Qwen3 VL 235B',
    asOf: AS_OF_OPEN_MODELS,
    fields: {
      architecture: confirmedFact(
        'MoE (235B total, 22B active, 94 layers) with dense GQA full attention (64 Q / 4 KV heads)',
        QWEN3_VL_235B_HF,
      ),
      openWeights: confirmedFact(true, QWEN3_VL_235B_HF),
    },
  }),

  ...([
    { wireId: 'moonshotai/kimi-k3', identity: 'exact', canonicalId: 'kimi-k3', resolvedVersion: 'Kimi K3', fields: vercelTokenPassFields({ contextWindowTokens: 1_000_000, maxOutputTokens: 131_072, reasoningEfforts: ['low', 'high', 'max'], inputModalities: ['text', 'image', 'pdf', 'video'], explicitCacheControl: true }) },
    { wireId: 'moonshotai/kimi-k3.1-pro', identity: 'exact', canonicalId: 'kimi-k3.1-pro', resolvedVersion: 'Kimi K3.1 Pro', fields: vercelTokenPassFields({ contextWindowTokens: 1_000_000, maxOutputTokens: 262_144, reasoningEfforts: ['low', 'high', 'max'], inputModalities: ['text', 'image'], explicitCacheControl: false }) },
    { wireId: 'zai/glm-5.3', identity: 'exact', canonicalId: 'GLM-5.3', resolvedVersion: 'GLM 5.3', fields: vercelTokenPassFields({ contextWindowTokens: 1_000_000, maxOutputTokens: 1_000_000, reasoningEfforts: ['low', 'high', 'max'], inputModalities: ['text'], explicitCacheControl: true }) },
    { wireId: 'zai/glm-5.3-flash', identity: 'exact', canonicalId: 'GLM-5.3-Flash', resolvedVersion: 'GLM 5.3 Flash', fields: vercelTokenPassFields({ contextWindowTokens: 1_000_000, maxOutputTokens: 131_000, reasoningEfforts: ['low', 'high', 'max'], inputModalities: ['text', 'image', 'video'], explicitCacheControl: false }) },
    { wireId: 'deepseek/deepseek-v4.1-flash', identity: 'provider-alias', canonicalId: 'deepseek-v4.1-flash-1214', resolvedVersion: 'DeepSeek-V4.1-Flash-1214', fields: vercelTokenPassFields({ contextWindowTokens: 1_048_576, maxOutputTokens: 32_768, reasoningEfforts: ['none', 'low', 'high', 'max'], inputModalities: ['text', 'image', 'pdf'], explicitCacheControl: false }) },
    { wireId: 'deepseek/deepseek-v4.1-flash-1017', identity: 'exact', canonicalId: 'deepseek-v4.1-flash-1017', resolvedVersion: 'DeepSeek-V4.1-Flash-1017', fields: vercelTokenPassFields({ contextWindowTokens: 1_048_576, maxOutputTokens: 262_144, reasoningEfforts: ['none', 'low', 'high', 'max'], inputModalities: ['text', 'image', 'pdf'], explicitCacheControl: false }) },
    { wireId: 'deepseek/deepseek-v4.1-flash-1214', identity: 'exact', canonicalId: 'deepseek-v4.1-flash-1214', resolvedVersion: 'DeepSeek-V4.1-Flash-1214', fields: vercelTokenPassFields({ contextWindowTokens: 1_048_576, maxOutputTokens: 262_144, reasoningEfforts: ['none', 'low', 'high', 'max'], inputModalities: ['text', 'image', 'pdf'], explicitCacheControl: false }) },
    { wireId: 'amazon/ergo-1.0', identity: 'exact', canonicalId: 'amazon-ergo-1.0', resolvedVersion: 'Amazon Ergo 1.0', fields: vercelTokenPassFields({ contextWindowTokens: 1_048_576, maxOutputTokens: 131_072, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], inputModalities: ['text'], explicitCacheControl: true }) },
  ] as const).map(record => defineModelFactsRecord({
    id: record.wireId,
    provider: 'vercel-token-pass',
    wireId: record.wireId,
    identity: record.identity,
    canonicalId: record.canonicalId,
    resolvedVersion: record.resolvedVersion,
    asOf: AS_OF_VERCEL_TOKEN_PASS,
    fields: record.fields,
  })),

  // Synthetic unscoped route marker; concrete Arena ids stay route-scoped through the provider catalog.
  defineModelFactsRecord({
    id: 'kimi-k3.2-flash',
    provider: 'opendesign',
    wireId: 'kimi-k3.2-flash',
    identity: 'exact',
    canonicalId: 'kimi-k3.2-flash',
    resolvedVersion: 'Kimi K3.2 Flash',
    asOf: AS_OF_K3_2_FLASH,
    fields: {
      contextWindowTokens: confirmedFact(1_048_576, KIMI_CODE_MODEL_DOC, 'The public OpenDesign price list confirms this exact wire id; the vendor publishes a 1M window.'),
      maxOutputTokens: notDisclosedFact(KIMI_CODE_MODEL_DOC, 'Neither the Kimi K3.2 launch material nor the OpenDesign price list publishes an output ceiling.'),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], KIMI_CODE_MODEL_DOC, 'Kimi K3.2 Flash always thinks and accepts these three levels.'),
      inputModalities: confirmedFact(['text', 'image'], KIMI_CODE_MODEL_DOC, 'Vendor model accepts text, image and video; the OpenDesign seam maps text and image inputs only.'),
    },
  }),
  ...(['claude-opus-5.6', 'claude-sonnet-5.6'] as const).map((wireId): ModelFactsRecord => defineModelFactsRecord({
    id: wireId,
    provider: 'opendesign',
    wireId,
    identity: 'exact',
    canonicalId: wireId,
    resolvedVersion: wireId === 'claude-opus-5.6' ? 'Claude Opus 5.6' : 'Claude Sonnet 5.6',
    asOf: AS_OF_K3_2_FLASH,
    fields: {
      contextWindowTokens: confirmedFact(1_000_000, CLAUDE_MODELS_OVERVIEW, 'The public OpenDesign price list confirms this exact wire id; Anthropic publishes a 1M window.'),
      maxOutputTokens: confirmedFact(128_000, CLAUDE_MODELS_OVERVIEW, 'Vendor ceiling; the gateway does not publish a separate cap.'),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], CLAUDE_MODELS_OVERVIEW),
      inputModalities: confirmedFact(['text', 'image'], CLAUDE_MODELS_OVERVIEW, 'OpenDesign maps text and image attachments for this route.'),
    },
  })),
  ...(['claude-opus-5-6', 'claude-sonnet-5-6'] as const).flatMap((wireId): ModelFactsRecord[] => {
    const resolvedVersion = wireId === 'claude-opus-5-6' ? 'Claude Opus 5.6' : 'Claude Sonnet 5.6';
    const fields: ModelFactsRecord['fields'] = {
      contextWindowTokens: confirmedFact(1_000_000, CLAUDE_MODELS_OVERVIEW),
      maxOutputTokens: confirmedFact(128_000, CLAUDE_MODELS_OVERVIEW),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], CLAUDE_MODELS_OVERVIEW),
      inputModalities: confirmedFact(['text', 'image'], CLAUDE_MODELS_OVERVIEW),
    };
    return [
      defineModelFactsRecord({ id: wireId, provider: 'opencode-zen', wireId, identity: 'exact', canonicalId: wireId, resolvedVersion, asOf: AS_OF_K3_2_FLASH, fields: { ...fields, contextWindowTokens: confirmedFact(1_000_000, OPENCODE_ZEN_MODELS), maxOutputTokens: confirmedFact(128_000, OPENCODE_ZEN_MODELS) } }),
      defineModelFactsRecord({ id: wireId, provider: 'copilot', wireId, identity: 'exact', canonicalId: wireId, resolvedVersion, asOf: AS_OF_K3_2_FLASH, fields: { ...fields, contextWindowTokens: confirmedFact(1_000_000, MODELS_DEV_CATALOG, 'The GitHub Copilot provider row reports the live listing limits.'), maxOutputTokens: confirmedFact(128_000, MODELS_DEV_CATALOG, 'The GitHub Copilot provider row reports the live listing limits.') } }),
    ];
  }),
  // Synthetic unscoped route marker; concrete Arena ids stay route-scoped through the provider catalog.
  defineModelFactsRecord({
    id: 'composio/remote-sandbox',
    provider: 'composio',
    wireId: 'openai/gpt-6.1-sol',
    identity: 'unknown',
    canonicalId: null,
    resolvedVersion: null,
    asOf: '2026-12-21',
    fields: {},
  }),

  defineModelFactsRecord({
    id: 'kimi-k3.2-flash',
    provider: 'opencode-go',
    wireId: 'kimi-k3.2-flash',
    identity: 'exact',
    canonicalId: 'moonshotai/kimi-k3.2-flash',
    resolvedVersion: 'Kimi K3.2 Flash',
    asOf: AS_OF_K3_2_FLASH_GATEWAYS,
    fields: {
      contextWindowTokens: confirmedFact(1_048_576, OPENCODE_GO_MODELS, 'The public Go listing reports limit.context=1048576.'),
      maxOutputTokens: confirmedFact(1_048_576, OPENCODE_GO_MODELS, 'The public Go listing reports limit.output=1048576; this is the gateway ceiling, not a recommended default.'),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], OPENCODE_GO_MODELS),
      defaultReasoningEffort: confirmedFact('high', OPENCODE_GO_MODELS, 'capabilities.reasoning.default declares effort high.'),
      inputModalities: confirmedFact(['text', 'image', 'video'], OPENCODE_GO_MODELS, 'modalities.input lists image and video MIME types alongside text.'),
    },
  }),

  defineModelFactsRecord({
    id: 'Kimi-K3.2-Flash',
    provider: 'qoder',
    wireId: 'Kimi-K3.2-Flash',
    identity: 'exact',
    canonicalId: 'Kimi-K3.2-Flash',
    resolvedVersion: 'Kimi-K3.2-Flash',
    asOf: AS_OF_K3_2_FLASH_GATEWAYS,
    fields: {
      contextWindowTokens: confirmedFact(1_000_000, QODER_MODEL_LIST, 'Qoder announces 1M context; the authenticated global row is persisted after the plugin 500K work-window cap.'),
      maxOutputTokens: notDisclosedFact<number>(QODER_MODEL_LIST, 'The live row declares no max_output_tokens; output budget follows Qoder QCS or the 32,000 fallback.'),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], QODER_MODEL_LIST, 'The live thinking_config for key kmodel lists all five enabled efforts.'),
      inputModalities: confirmedFact(['text', 'image'], QODER_MODEL_LIST, 'is_vl=true and the vendor also supports video; Qoder exposes image input only.'),
    },
  }),

  defineModelFactsRecord({
    id: 'kimi-k3.2-flash',
    provider: 'workbuddy-subscription',
    wireId: 'kimi-k3.2-flash',
    identity: 'exact',
    canonicalId: 'kimi-k3.2-flash',
    resolvedVersion: 'Kimi-K3.2-Flash',
    asOf: AS_OF_WORKBUDDY_DESKTOP_CATALOG,
    fields: {
      contextWindowTokens: confirmedFact(1_000_000, WORKBUDDY_GATEWAY_CONFIG, 'The desktop /v3/config rows in both regions report maxAllowedSize=1000000 and defaultLength=300000.'),
      maxOutputTokens: confirmedFact(128_000, WORKBUDDY_GATEWAY_CONFIG),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], WORKBUDDY_GATEWAY_CONFIG),
      defaultReasoningEffort: confirmedFact('high', WORKBUDDY_GATEWAY_CONFIG),
      inputModalities: confirmedFact(['text', 'image'], WORKBUDDY_GATEWAY_CONFIG, 'supportsImage=true; WorkBuddy maps image attachments on this route.'),
    },
  }),

  defineModelFactsRecord({
    id: 'kimi-k3.2-flash-paid',
    provider: 'workbuddy-subscription',
    wireId: 'kimi-k3.2-flash-paid',
    identity: 'provider-alias',
    canonicalId: 'kimi-k3.2-flash',
    resolvedVersion: 'Kimi-K3.2-Flash',
    asOf: AS_OF_WORKBUDDY_DESKTOP_CATALOG,
    fields: {
      contextWindowTokens: confirmedFact(1_000_000, WORKBUDDY_GATEWAY_CONFIG, 'The intl desktop /v3/config row reports maxAllowedSize=1000000 and defaultLength=300000.'),
      maxOutputTokens: confirmedFact(128_000, WORKBUDDY_GATEWAY_CONFIG),
      reasoningEfforts: confirmedFact(['low', 'medium', 'high', 'xhigh', 'max'], WORKBUDDY_GATEWAY_CONFIG),
      defaultReasoningEffort: confirmedFact('high', WORKBUDDY_GATEWAY_CONFIG),
      inputModalities: confirmedFact(['text', 'image'], WORKBUDDY_GATEWAY_CONFIG, 'supportsImage=true; WorkBuddy maps image attachments on this route.'),
    },
  }),

  defineModelFactsRecord({
    id: 'kimi-k3.2-flash',
    provider: 'relayone',
    wireId: 'kimi-k3.2-flash',
    identity: 'exact',
    canonicalId: 'kimi-k3.2-flash',
    resolvedVersion: 'Kimi K3.2 Flash',
    asOf: AS_OF_K3_2_FLASH_GATEWAYS,
    fields: {
      contextWindowTokens: confirmedFact(1_048_576, KIMI_CODE_MODEL_DOC, 'The public MOSBRIDGE pricing catalog now lists kimi-k3.2-flash; the adapter follows the vendor 1M window.'),
      maxOutputTokens: notDisclosedFact<number>(KIMI_CODE_MODEL_DOC, 'Kimi publishes no maximum output ceiling; MOSBRIDGE keeps its conservative 32,768 gateway budget.'),
      reasoningEfforts: confirmedFact(['low', 'high', 'max'], KIMI_CODE_MODEL_DOC, 'The gateway listing is payload-qualified; MOSBRIDGE follows the vendor ladder rather than inheriting generic low/medium/high.'),
      defaultReasoningEffort: confirmedFact('high', KIMI_CODE_MODEL_DOC),
      inputModalities: confirmedFact(['text', 'image'], KIMI_CODE_MODEL_DOC, 'The vendor accepts image and video; the MOSBRIDGE adapter maps text and image inputs only.'),
    },
  }),

  defineModelFactsRecord({
    id: 'hy4.1-flash',
    provider: 'workbuddy-subscription',
    wireId: 'hy4.1-flash',
    identity: 'exact',
    canonicalId: 'hy4.1-flash',
    resolvedVersion: 'Hy4.1 flash',
    asOf: AS_OF_HY4_1_FLASH,
    fields: {
      architecture: confirmedFact('Hybrid sparse attention + SWA (1:3) MoE; 220B total (including 64B Engram), 12B active, 42 layers', HUNYUAN_HY41_FLASH_MODEL_CARD),
      contextWindowTokens: confirmedFact(1_000_000, WORKBUDDY_GATEWAY_CONFIG, 'The authenticated CN /v3/config row reports maxAllowedSize=1000000 and maxInputTokens=960000; its defaultLength is 300000 and intl does not list this id.'),
      maxOutputTokens: confirmedFact(64_000, WORKBUDDY_GATEWAY_CONFIG, 'The CN /v3/config row reports maxOutputTokens=64000.'),
      reasoningEfforts: confirmedFact(['high'], WORKBUDDY_GATEWAY_CONFIG, 'supportedEfforts lists high only and canDisableThinking is false.'),
      defaultReasoningEffort: confirmedFact('high', WORKBUDDY_GATEWAY_CONFIG),
      inputModalities: confirmedFact(['text', 'image'], WORKBUDDY_GATEWAY_CONFIG, 'supportsImages=true; WorkBuddy maps image attachments on this route.'),
      openWeights: confirmedFact(true, HUNYUAN_HY41_FLASH_MODEL_CARD),
    },
  }),

  defineModelFactsRecord({
    id: 'hy4.1-flash-paid',
    provider: 'workbuddy-subscription',
    wireId: 'hy4.1-flash-paid',
    identity: 'provider-alias',
    canonicalId: 'hy4.1-flash',
    resolvedVersion: 'Hy4.1 flash',
    asOf: AS_OF_HY4_1_FLASH,
    fields: {
      architecture: confirmedFact('Hybrid sparse attention + SWA (1:3) MoE; 220B total (including 64B Engram), 12B active, 42 layers', HUNYUAN_HY41_FLASH_MODEL_CARD),
      contextWindowTokens: confirmedFact(1_000_000, WORKBUDDY_GATEWAY_CONFIG, 'The authenticated CN /v3/config row reports maxAllowedSize=1000000 and maxInputTokens=960000; its defaultLength is 300000 and intl does not list this id.'),
      maxOutputTokens: confirmedFact(64_000, WORKBUDDY_GATEWAY_CONFIG, 'The CN /v3/config row reports maxOutputTokens=64000.'),
      reasoningEfforts: confirmedFact(['high'], WORKBUDDY_GATEWAY_CONFIG, 'supportedEfforts lists high only and canDisableThinking is false.'),
      defaultReasoningEffort: confirmedFact('high', WORKBUDDY_GATEWAY_CONFIG),
      inputModalities: confirmedFact(['text', 'image'], WORKBUDDY_GATEWAY_CONFIG, 'supportsImages=true; WorkBuddy maps image attachments on this route.'),
      openWeights: confirmedFact(true, HUNYUAN_HY41_FLASH_MODEL_CARD),
    },
  }),

  defineModelFactsRecord({
    id: 'hy4-flash',
    provider: 'opencode-go',
    wireId: 'hy4-flash',
    identity: 'provider-alias',
    canonicalId: 'tencent/hy4-flash',
    resolvedVersion: 'Hy4.1 flash',
    asOf: AS_OF_HY4_1_FLASH,
    fields: {
      architecture: confirmedFact('Hybrid sparse attention + SWA (1:3) MoE; 220B total (including 64B Engram), 12B active, 42 layers', HUNYUAN_HY41_FLASH_MODEL_CARD),
      contextWindowTokens: confirmedFact(1_048_576, OPENCODE_GO_MODELS, 'The live Go listing now names id hy4-flash "Hy4.1 flash" and reports limit.context=1048576; its canonical_id and release_date still carry the previous Hy4 flash metadata.'),
      maxOutputTokens: confirmedFact(65_536, OPENCODE_GO_MODELS, 'limit.output=65536; this is the route ceiling, not a recommended default.'),
      reasoningEfforts: confirmedFact(['none', 'high'], OPENCODE_GO_MODELS, 'capabilities.reasoning.effort lists none and high; Go exposes both values.'),
      inputModalities: confirmedFact(['text', 'image'], OPENCODE_GO_MODELS, 'modalities.input lists text and image MIME types.'),
      openWeights: confirmedFact(true, HUNYUAN_HY41_FLASH_MODEL_CARD),
    },
  }),

  defineModelFactsRecord({
    id: 'hy4-flash-free',
    provider: 'opencode-zen',
    wireId: 'hy4-flash-free',
    identity: 'provider-alias',
    canonicalId: 'tencent/hy4-flash',
    resolvedVersion: 'Hy4.1 flash Free',
    asOf: AS_OF_HY4_1_FLASH,
    fields: {
      architecture: confirmedFact('Hybrid sparse attention + SWA (1:3) MoE; 220B total (including 64B Engram), 12B active, 42 layers', HUNYUAN_HY41_FLASH_MODEL_CARD),
      contextWindowTokens: confirmedFact(1_048_576, OPENCODE_ZEN_MODELS, 'The live Zen listing now names id hy4-flash-free "Hy4.1 flash Free" and reports limit.context=1048576; its canonical_id and release_date still carry the previous Hy4 flash metadata.'),
      maxOutputTokens: confirmedFact(65_536, OPENCODE_ZEN_MODELS, 'limit.output=65536; this is the route ceiling, not a recommended default.'),
      reasoningEfforts: confirmedFact(['none', 'high'], OPENCODE_ZEN_MODELS, 'The raw listing advertises none and high; the Zen adapter whitelist exposes only high as a selectable effort.'),
      inputModalities: confirmedFact(['text', 'image'], OPENCODE_ZEN_MODELS, 'modalities.input lists text and image MIME types.'),
      openWeights: confirmedFact(true, HUNYUAN_HY41_FLASH_MODEL_CARD),
    },
  }),

  defineModelFactsRecord({
    id: 'tencent/hy4.1-flash',
    provider: 'command-code',
    wireId: 'tencent/hy4.1-flash',
    identity: 'exact',
    canonicalId: 'tencent/hy4.1-flash',
    resolvedVersion: 'Hy4.1 flash',
    asOf: AS_OF_HY4_1_FLASH,
    fields: {
      architecture: confirmedFact('Hybrid sparse attention + SWA (1:3) MoE; 220B total (including 64B Engram), 12B active, 42 layers', HUNYUAN_HY41_FLASH_MODEL_CARD),
      contextWindowTokens: confirmedFact(1_024_000, COMMAND_CODE_MODELS, 'The live catalog reports context_length=1024000 for tencent/hy4.1-flash.'),
      maxOutputTokens: notDisclosedFact<number>(COMMAND_CODE_MODELS, 'The live row declares no output cap; the overlay keeps maxTokens=null so the provider chooses.'),
      reasoningEfforts: confirmedFact(['high'], HUNYUAN_HY41_FLASH_MODEL_CARD, 'The official model card supports high (default, thinking enabled) and no_think; the route overlay exposes the positive high level only.'),
      defaultReasoningEffort: confirmedFact('high', HUNYUAN_HY41_FLASH_MODEL_CARD),
      inputModalities: confirmedFact(['text', 'image'], HUNYUAN_HY41_FLASH_MODEL_CARD, 'The model natively accepts text and image inputs; Command Code maps attachments on this route.'),
      openWeights: confirmedFact(true, HUNYUAN_HY41_FLASH_MODEL_CARD),
    },
  }),

  ...doubaoWorkFactRecords(),
]

export default MODEL_FACT_RECORDS
