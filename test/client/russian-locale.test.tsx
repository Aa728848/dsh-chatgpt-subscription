// @vitest-environment jsdom
/** Russian pack: every dictionary covers its sibling's exact key set, and installing it registers the language plus one dictionary per namespace. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocaleSnapshot } from '@deepseek-ai/dsh-client-locale/client'
import type { ClaudeWebStatus } from '../../src/shared/claude-contracts.ts'
import { dictionaries as antigravityAcpDicts, NS_ANTIGRAVITY_ACP } from '../../src/client/providers/antigravity-acp/locales.ts'
import { dictionaries as claudeDicts, NS_CLAUDE } from '../../src/client/providers/claude/locales.ts'
import { dictionaries as clinePassDicts, NS_CLINE_PASS } from '../../src/client/providers/cline-pass/locales.ts'
import { dictionaries as commandCodeDicts, NS_COMMAND_CODE } from '../../src/client/providers/command-code/locales.ts'
import { dictionaries as dispatchLedgerDicts, NS_DISPATCH_LEDGER } from '../../src/client/features/dispatch-ledger/locales.ts'
import { dictionaries as glmDicts, NS_GLM_CODING_PLAN } from '../../src/client/providers/glm-coding-plan/locales.ts'
import { dictionaries as kimiDicts, NS_KIMI_CODE } from '../../src/client/providers/kimi-code/locales.ts'
import { dictionaries as minimaxDicts, NS_MINIMAX_CODE } from '../../src/client/providers/minimax-code/locales.ts'
import { dictionaries as ollamaDicts, NS_OLLAMA } from '../../src/client/providers/ollama/locales.ts'
import { dictionaries as openDesignDicts, NS_OPENDESIGN } from '../../src/client/providers/opendesign/locales.ts'
import { dictionaries as progressUpdatesDicts, NS_PROGRESS_UPDATES } from '../../src/client/features/progress-updates/locales.ts'
import { dictionaries as qoderDicts, NS_QODER } from '../../src/client/providers/qoder/locales.ts'
import { dictionaries as stepCodeDicts, NS_STEP_CODE } from '../../src/client/providers/step-code/locales.ts'
import { dictionaries as workbuddyDicts, NS_WORKBUDDY } from '../../src/client/providers/workbuddy/locales.ts'
import { dictionaries as qianwenDicts, NS_QIANWEN } from '../../src/client/providers/qianwen-token-plan/locales.ts'
import { dictionaries as relayOneDicts, NS_RELAYONE } from '../../src/client/providers/relayone/locales.ts'
import { dictionaries as claudeApiDicts, NS_CLAUDE_API } from '../../src/client/providers/claude-api/locales.ts'
import { dictionaries as chatgptApiDicts, NS_CHATGPT_API } from '../../src/client/providers/chatgpt-api/locales.ts'
import { dictionaries as awsQuickDicts, NS_AWS_QUICK } from '../../src/client/providers/aws-quick/locales.ts'
import { dictionaries as hubDicts, NS } from '../../src/client/providers/codex-chatgpt/locales.ts'
import { ClaudeSection } from '../../src/client/providers/claude/ClaudeSection.tsx'
import { installLineLocale } from '../../src/client/common/line-locale.ts'
import { RU_LOCALE, installRussianLocale } from '../../src/client/locales-ru/index.ts'
import { dictionary as antigravityAcpRu } from '../../src/client/locales-ru/antigravity-acp.ts'
import { dictionaries as qianfanTokenPlanDicts, NS_QIANFAN } from '../../src/client/providers/qianfan-token-plan/locales.ts'
import { dictionaries as longcatDicts, NS_LONGCAT } from '../../src/client/providers/longcat/locales.ts'
import { dictionaries as xiaomiMimoDicts, NS_XIAOMI_MIMO } from '../../src/client/providers/xiaomi-mimo/locales.ts'
import { dictionaries as tencentTokenhubDicts, NS_TOKENHUB } from '../../src/client/providers/tencent-tokenhub/locales.ts'
import { dictionaries as alibabaTokenPlanDicts, NS_ATP } from '../../src/client/providers/alibaba-token-plan/locales.ts'
import { dictionary as claudeRu } from '../../src/client/locales-ru/claude.ts'
import { dictionary as clinePassRu } from '../../src/client/locales-ru/cline-pass.ts'
import { dictionary as commandCodeRu } from '../../src/client/locales-ru/command-code.ts'
import { dictionary as dispatchLedgerRu } from '../../src/client/locales-ru/dispatch-ledger.ts'
import { dictionary as glmRu } from '../../src/client/locales-ru/glm-coding-plan.ts'
import { dictionary as hubRu } from '../../src/client/locales-ru/hub.ts'
import { dictionary as qianfanRu } from '../../src/client/locales-ru/qianfan-token-plan.ts'
import { dictionary as longcatRu } from '../../src/client/locales-ru/longcat.ts'
import { dictionary as xiaomiMimoRu } from '../../src/client/locales-ru/xiaomi-mimo.ts'
import { dictionary as tencentTokenHubRu } from '../../src/client/locales-ru/tencent-tokenhub.ts'
import { dictionary as alibabaTokenPlanRu } from '../../src/client/locales-ru/alibaba-token-plan.ts'
import { dictionary as kimiRu } from '../../src/client/locales-ru/kimi-code.ts'
import { dictionary as minimaxRu } from '../../src/client/locales-ru/minimax-code.ts'
import { dictionary as ollamaRu } from '../../src/client/locales-ru/ollama.ts'
import { dictionary as openDesignRu } from '../../src/client/locales-ru/opendesign.ts'
import { dictionary as progressUpdatesRu } from '../../src/client/locales-ru/progress-updates.ts'
import { dictionary as qoderRu } from '../../src/client/locales-ru/qoder.ts'
import { dictionary as stepCodeRu } from '../../src/client/locales-ru/step-code.ts'
import { dictionary as workbuddyRu } from '../../src/client/locales-ru/workbuddy.ts'
import { dictionary as qianwenRu } from '../../src/client/locales-ru/qianwen-token-plan.ts'
import { dictionary as relayOneRu } from '../../src/client/locales-ru/relayone.ts'
import { dictionary as claudeApiRu } from '../../src/client/locales-ru/claude-api.ts'
import { dictionary as chatgptApiRu } from '../../src/client/locales-ru/chatgpt-api.ts'
import { dictionary as awsQuickRu } from '../../src/client/locales-ru/aws-quick.ts'
import { dictionaries as compactAfterTurnDicts, NS_COMPACT_AFTER_TURN } from '../../src/client/features/compact-after-turn/locales.ts'
import { dictionary as compactAfterTurnRu } from '../../src/client/locales-ru/compact-after-turn.ts'
import { dictionaries as sessionQuotaDicts, NS_SESSION_QUOTA } from '../../src/client/features/session-quota/locales.ts'
import { dictionary as sessionQuotaRu } from '../../src/client/locales-ru/session-quota.ts'
import { dictionaries as modelChecklistDicts, NS_MODEL_CHECKLIST } from '../../src/client/common/model-checklist-labels.ts'
import { dictionary as modelChecklistRu } from '../../src/client/locales-ru/model-checklist.ts'
import { dictionaries as openCodeGoDicts, NS_OPENCODE_GO } from '../../src/client/providers/opencode-go/locales.ts'
import { dictionaries as openCodeZenDicts, NS_ZEN } from '../../src/client/providers/opencode-zen/locales.ts'
import { dictionaries as grokDicts, NS_GROK } from '../../src/client/providers/grok/locales.ts'
import { dictionaries as sub2ApiDicts, NS_SUB2API } from '../../src/client/providers/sub2api/locales.ts'
import { dictionary as openCodeGoRu } from '../../src/client/locales-ru/opencode-go.ts'
import { dictionary as openCodeZenRu } from '../../src/client/locales-ru/opencode-zen.ts'
import { dictionary as grokRu } from '../../src/client/locales-ru/grok.ts'
import { dictionary as sub2ApiRu } from '../../src/client/locales-ru/sub2api.ts'
import { dictionaries as advisorDicts, NS_ADVISOR } from '../../src/client/features/advisor/locales.ts'
import { dictionary as advisorRu } from '../../src/client/locales-ru/advisor.ts'
import { dictionaries as copilotDicts, NS_COPILOT } from '../../src/client/providers/copilot/locales.ts'
import { dictionary as copilotRu } from '../../src/client/locales-ru/copilot.ts'
import { dictionaries as arkDicts, NS_ARK } from '../../src/client/providers/volcengine-ark/locales.ts'
import { dictionary as arkRu } from '../../src/client/locales-ru/volcengine-ark.ts'
import { dictionaries as codeartsDicts, NS_CODEARTS } from '../../src/client/providers/codearts/locales.ts'
import { dictionary as codeartsRu } from '../../src/client/locales-ru/codearts.ts'
import { dictionaries as vercelTokenPassDicts, NS_VERCEL_TOKEN_PASS } from '../../src/client/providers/vercel-token-pass/locales.ts'
import { dictionary as vercelTokenPassRu } from '../../src/client/locales-ru/vercel-token-pass.ts'
import { dictionaries as composioDicts, NS_COMPOSIO } from '../../src/client/providers/composio/locales.ts'
import { dictionary as composioRu } from '../../src/client/locales-ru/composio.ts'
import { dictionaries as doubaoWorkDicts, NS_DOUBAO_WORK } from '../../src/client/providers/doubao-work/locales.ts'
import { dictionary as doubaoWorkRu } from '../../src/client/locales-ru/doubao-work.ts'

const NAMESPACES = [
  { ns: NS, zh: hubDicts.zh as Record<string, string>, en: hubDicts.en as Record<string, string>, ru: hubRu },
  { ns: NS_CLAUDE, zh: claudeDicts.zh as Record<string, string>, en: claudeDicts.en as Record<string, string>, ru: claudeRu },
  { ns: NS_COMMAND_CODE, zh: commandCodeDicts.zh as Record<string, string>, en: commandCodeDicts.en as Record<string, string>, ru: commandCodeRu },
  { ns: NS_KIMI_CODE, zh: kimiDicts.zh as Record<string, string>, en: kimiDicts.en as Record<string, string>, ru: kimiRu },
  { ns: NS_MINIMAX_CODE, zh: minimaxDicts.zh as Record<string, string>, en: minimaxDicts.en as Record<string, string>, ru: minimaxRu },
  { ns: NS_GLM_CODING_PLAN, zh: glmDicts.zh as Record<string, string>, en: glmDicts.en as Record<string, string>, ru: glmRu },
  { ns: NS_OLLAMA, zh: ollamaDicts.zh as Record<string, string>, en: ollamaDicts.en as Record<string, string>, ru: ollamaRu },
  { ns: NS_STEP_CODE, zh: stepCodeDicts.zh as Record<string, string>, en: stepCodeDicts.en as Record<string, string>, ru: stepCodeRu },
  { ns: NS_CLINE_PASS, zh: clinePassDicts.zh as Record<string, string>, en: clinePassDicts.en as Record<string, string>, ru: clinePassRu },
  { ns: NS_QODER, zh: qoderDicts.zh as Record<string, string>, en: qoderDicts.en as Record<string, string>, ru: qoderRu },
  { ns: NS_OPENDESIGN, zh: openDesignDicts.zh as Record<string, string>, en: openDesignDicts.en as Record<string, string>, ru: openDesignRu },
  { ns: NS_PROGRESS_UPDATES, zh: progressUpdatesDicts.zh as Record<string, string>, en: progressUpdatesDicts.en as Record<string, string>, ru: progressUpdatesRu },
  { ns: NS_WORKBUDDY, zh: workbuddyDicts.zh as Record<string, string>, en: workbuddyDicts.en as Record<string, string>, ru: workbuddyRu },
  { ns: NS_DISPATCH_LEDGER, zh: dispatchLedgerDicts.zh as Record<string, string>, en: dispatchLedgerDicts.en as Record<string, string>, ru: dispatchLedgerRu },
  { ns: NS_ANTIGRAVITY_ACP, zh: antigravityAcpDicts.zh as Record<string, string>, en: antigravityAcpDicts.en as Record<string, string>, ru: antigravityAcpRu },
  { ns: NS_QIANWEN, zh: qianwenDicts.zh as Record<string, string>, en: qianwenDicts.en as Record<string, string>, ru: qianwenRu },
  { ns: NS_RELAYONE, zh: relayOneDicts.zh as Record<string, string>, en: relayOneDicts.en as Record<string, string>, ru: relayOneRu },
  { ns: NS_CLAUDE_API, zh: claudeApiDicts.zh as Record<string, string>, en: claudeApiDicts.en as Record<string, string>, ru: claudeApiRu },
  { ns: NS_CHATGPT_API, zh: chatgptApiDicts.zh as Record<string, string>, en: chatgptApiDicts.en as Record<string, string>, ru: chatgptApiRu },
  { ns: NS_AWS_QUICK, zh: awsQuickDicts.zh as Record<string, string>, en: awsQuickDicts.en as Record<string, string>, ru: awsQuickRu },
  { ns: NS_COMPACT_AFTER_TURN, zh: compactAfterTurnDicts.zh as Record<string, string>, en: compactAfterTurnDicts.en as Record<string, string>, ru: compactAfterTurnRu },
  { ns: NS_SESSION_QUOTA, zh: sessionQuotaDicts.zh as Record<string, string>, en: sessionQuotaDicts.en as Record<string, string>, ru: sessionQuotaRu },
  { ns: NS_MODEL_CHECKLIST, zh: modelChecklistDicts.zh as Record<string, string>, en: modelChecklistDicts.en as Record<string, string>, ru: modelChecklistRu },
  { ns: NS_OPENCODE_GO, zh: openCodeGoDicts.zh as Record<string, string>, en: openCodeGoDicts.en as Record<string, string>, ru: openCodeGoRu },
  { ns: NS_ADVISOR, zh: advisorDicts.zh as Record<string, string>, en: advisorDicts.en as Record<string, string>, ru: advisorRu },
  { ns: NS_COPILOT, zh: copilotDicts.zh as Record<string, string>, en: copilotDicts.en as Record<string, string>, ru: copilotRu },
  { ns: NS_ARK, zh: arkDicts.zh as Record<string, string>, en: arkDicts.en as Record<string, string>, ru: arkRu },
  { ns: NS_QIANFAN, zh: qianfanTokenPlanDicts.zh as Record<string, string>, en: qianfanTokenPlanDicts.en as Record<string, string>, ru: qianfanRu },
  { ns: NS_LONGCAT, zh: longcatDicts.zh as Record<string, string>, en: longcatDicts.en as Record<string, string>, ru: longcatRu },
  { ns: NS_XIAOMI_MIMO, zh: xiaomiMimoDicts.zh as Record<string, string>, en: xiaomiMimoDicts.en as Record<string, string>, ru: xiaomiMimoRu },
  { ns: NS_TOKENHUB, zh: tencentTokenhubDicts.zh as Record<string, string>, en: tencentTokenhubDicts.en as Record<string, string>, ru: tencentTokenHubRu },
  { ns: NS_ATP, zh: alibabaTokenPlanDicts.zh as Record<string, string>, en: alibabaTokenPlanDicts.en as Record<string, string>, ru: alibabaTokenPlanRu },
  { ns: NS_ZEN, zh: openCodeZenDicts.zh as Record<string, string>, en: openCodeZenDicts.en as Record<string, string>, ru: openCodeZenRu },
  { ns: NS_GROK, zh: grokDicts.zh as Record<string, string>, en: grokDicts.en as Record<string, string>, ru: grokRu },
  { ns: NS_SUB2API, zh: sub2ApiDicts.zh as Record<string, string>, en: sub2ApiDicts.en as Record<string, string>, ru: sub2ApiRu },
  { ns: NS_CODEARTS, zh: codeartsDicts.zh as Record<string, string>, en: codeartsDicts.en as Record<string, string>, ru: codeartsRu },
  { ns: NS_VERCEL_TOKEN_PASS, zh: vercelTokenPassDicts.zh as Record<string, string>, en: vercelTokenPassDicts.en as Record<string, string>, ru: vercelTokenPassRu },
  { ns: NS_COMPOSIO, zh: composioDicts.zh as Record<string, string>, en: composioDicts.en as Record<string, string>, ru: composioRu },
  { ns: NS_DOUBAO_WORK, zh: doubaoWorkDicts.zh as Record<string, string>, en: doubaoWorkDicts.en as Record<string, string>, ru: doubaoWorkRu },
]

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map((match) => match[0]).sort()
}

const CJK = /[\u4e00-\u9fff]/

describe('Russian language pack', () => {
  it.each(NAMESPACES)('$ns covers the same keys as its shipped dictionaries', ({ zh, en, ru }) => {
    expect(Object.keys(ru).sort()).toEqual(Object.keys(zh).sort())
    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort())
  })

  it.each(NAMESPACES)('$ns keeps every {placeholder} intact', ({ en, ru }) => {
    // A dropped placeholder does not fail any type; the sentence renders with the placeholder gone.
    for (const [key, template] of Object.entries(ru)) {
      expect(placeholders(template), `${key}`).toEqual(placeholders(en[key] ?? ''))
    }
  })

  it.each(NAMESPACES)('$ns is actually Russian, not a copy of the fallback', ({ zh, en, ru }) => {
    for (const [key, template] of Object.entries(ru)) {
      expect(CJK.test(template), `${key} still contains Chinese`).toBe(false)
      // Some shipped keys are deliberately empty (a unit suffix already in the template).
      if ((en[key] ?? '') === '') continue
      expect(template.trim(), `${key} is empty`).not.toBe('')
    }
    // Brand-only keys may equal English; a whole namespace copying English means nobody translated it.
    const untouched = Object.entries(ru).filter(([key, template]) => template === en[key]).length
    expect(untouched).toBeLessThan(Object.keys(zh).length)
  })

  it('describes credential storage for account pools and single-key lines without internal terms', () => {
    const storageKeys = [
      'poolStorageKeyringHint', 'poolStorageCredentialsHint', 'poolStorageSwitchWarning',
      'poolStorageUnavailableKeyring', 'poolStorageUnavailableCredentials', 'poolStorageUnavailableStore',
    ] as const
    for (const dictionary of [hubDicts.zh, hubDicts.en, hubRu]) {
      for (const key of storageKeys) expect(dictionary[key]).not.toMatch(/poolStorage|ctx\.credentials|harness|grant/)
      expect(dictionary.poolStorageKeyringHint).toMatch(/seven|семи|七/)
      expect(dictionary.poolStorageCredentialsHint).toMatch(/seven|семи|七/)
      expect(dictionary.poolStorageSwitchWarning).toMatch(/API/)
    }
  })

  it('registers the language once and one dictionary per namespace', () => {
    const languages: Array<Record<string, unknown>> = []
    const dictionaries: Array<[string, string, Record<string, string>]> = []
    const disposers: Array<() => void> = []
    const ctx = {
      effect(factory: () => () => void) {
        const dispose = factory()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      locale: {
        addLanguage(input: Record<string, unknown>) {
          languages.push(input)
          return () => undefined
        },
        register(ns: string, locale: string, dict: Record<string, string>) {
          dictionaries.push([ns, locale, dict])
          return () => undefined
        },
      },
    }

    installRussianLocale(ctx as never)

    expect(languages).toEqual([{ id: RU_LOCALE, label: 'Русский', fallback: 'en' }])
    expect(dictionaries.map(([ns]) => ns).sort()).toEqual(NAMESPACES.map(({ ns }) => ns).sort())
    expect(dictionaries.every(([, locale]) => locale === RU_LOCALE)).toBe(true)
    expect(disposers).toHaveLength(NAMESPACES.length + 1)
  })

  it('tolerates addLanguage or register collisions if another plugin already installed Russian', () => {
    const dictionaries: string[] = []
    const ctx = {
      effect(factory: () => () => void) {
        factory()
      },
      locale: {
        addLanguage() {
          throw new Error('locale "ru" is already registered')
        },
        register(ns: string) {
          if (ns === NS) {
            throw new Error(`dictionary for ${ns} is already registered`)
          }
          dictionaries.push(ns)
          return () => undefined
        },
      },
    }

    expect(() => installRussianLocale(ctx as never)).not.toThrow()
    // Even if one namespace throws, the remaining namespaces must still register.
    expect(dictionaries).toHaveLength(NAMESPACES.length - 1)
    expect(dictionaries).not.toContain(NS)
  })

  it('keeps ru out of the main Composio dictionaries and registers it exactly once through the Russian pack', () => {
    expect(Object.keys(composioDicts)).toEqual(['zh', 'en'])
    expect(Object.hasOwn(composioDicts, 'ru')).toBe(false)
    const ruRegistrations: Array<[string, string, Record<string, string>]> = []
    const ctx = {
      effect(factory: () => () => void) { factory() },
      locale: {
        addLanguage() { return () => undefined },
        register(ns: string, locale: string, dict: Record<string, string>) {
          if (ns === NS_COMPOSIO && locale === RU_LOCALE) ruRegistrations.push([ns, locale, dict])
          return () => undefined
        },
      },
    }
    for (const [locale, dict] of Object.entries(composioDicts)) ctx.locale.register(NS_COMPOSIO, locale, dict)
    expect(ruRegistrations).toHaveLength(0)
    installRussianLocale(ctx as never)
    expect(ruRegistrations).toEqual([[NS_COMPOSIO, RU_LOCALE, composioRu]])
  })
})

const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT

function status(): ClaudeWebStatus {
  return {
    enabled: true,
    authenticated: true,
    hasCredentials: true,
    storagePath: '/tmp/claude-credentials.json',
    serving: true,
    conflict: null,
    claudeCodeSignInAvailable: false,
    claudeCodePaths: [],
    account: { email: 'user@example.com', subscriptionType: 'max' },
    quota: null,
    lastFetchedAt: Date.now(),
    quotaError: null,
    models: [],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    selectedAccountId: null,
    accounts: [],
    rotationStrategy: 'sequential',
    cacheTtl: null,
  }
}

let root: Root | null = null
let container: HTMLDivElement | null = null
let realFetch: typeof fetch | undefined

beforeEach(() => {
  vi.stubGlobal('open', vi.fn())
})

afterEach(async () => {
  if (root !== null) await act(async () => root!.unmount())
  root = null
  container?.remove()
  container = null
  globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment
  if (realFetch !== undefined) globalThis.fetch = realFetch
  realFetch = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('a card rendered in Russian', () => {
  it('shows the Russian dictionary, and falls back to English for a key the pack lacks', async () => {
    const revision = 0
    const snapshot: LocaleSnapshot = {
      active: RU_LOCALE,
      locales: [{ id: 'en', label: 'English' }, { id: RU_LOCALE, label: 'Русский', fallback: 'en' }],
      revision,
    }
    // The runtime's lookup walks ru → en; the stub mirrors that, which is what the card depends on.
    installLineLocale({
      register: () => () => undefined,
      bind: (ns: string) => (key: string) => {
        if (ns !== NS_CLAUDE) return key
        return claudeRu[key as keyof typeof claudeRu] ?? claudeDicts.en[key as keyof typeof claudeDicts.en] ?? key
      },
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
    } as never)

    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    realFetch ??= globalThis.fetch
    globalThis.fetch = vi.fn(async () => Response.json({ ok: true, value: status() })) as unknown as typeof fetch
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(createElement(ClaudeSection, {})))

    expect(container.textContent).toContain(claudeRu.quotaSection)
    expect(container.textContent).not.toContain(claudeDicts.zh.quotaSection)
    expect(container.textContent).not.toContain(claudeDicts.en.quotaSection)
  })
})
