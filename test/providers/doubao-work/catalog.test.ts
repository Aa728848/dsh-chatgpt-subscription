/** Offline catalog/codec/precedence tests for Doubao Work. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
  DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
} from '../../../src/shared/doubao-work-contracts.ts'
import {
  DOUBAO_WORK_CONTEXT_256K_TOKENS,
  DOUBAO_WORK_CONTEXT_300K_TOKENS,
  DOUBAO_WORK_CONTEXT_1M_TOKENS,
  DOUBAO_WORK_FALLBACK_MODELS,
  DOUBAO_WORK_KNOWN_MODELS,
  DOUBAO_WORK_SNAPSHOT_VERSION,
  effectiveDoubaoWorkContextWindow,
  doubaoWorkModelFromLive,
  doubaoWorkModelOptions,
  doubaoWorkRequiresContextProfile,
  mergeDoubaoWorkCatalogs,
  parsePersistedDoubaoWorkModelEntries,
  parseDoubaoWorkModelMenu,
  persistedDoubaoWorkModelRecord,
  readDoubaoWorkModelMenu,
  resolveDoubaoWorkModel,
  selectDoubaoWorkCatalog,
} from '../../../src/host/providers/doubao-work/model-catalog.ts'
import { BOT_ID } from '../../../src/host/providers/doubao-work/types.ts'

const flash = DOUBAO_WORK_KNOWN_MODELS.find(model => model.id === 'deepseek-v4-1-flash')!
const qwen300 = DOUBAO_WORK_KNOWN_MODELS.find(model => model.id === 'qwen3-8-max')!
const auto = DOUBAO_WORK_KNOWN_MODELS.find(model => model.id === 'auto')!

const MENU_CREDS = {
  id: 'synthetic-menu-account', alias: 'Synthetic menu',
  cookie: 'sessionid=synthetic-menu-session; theme=light',
  deviceId: 'synthetic-menu-device', webId: 'synthetic-menu-web', uid: null, nickname: null,
  createdAt: 1, updatedAt: 2,
}

function briefListPayload(): Record<string, unknown> {
  return {
    code: 0,
    data: {
      entry_list: [
        {
          key: 'decoy-entry',
          active_switch_conf: {
            menu_conf_v2: {
              mode_list: { item_list: [{
                default_conversation_mode: 'office',
                model_list: { item_list: [{ model_item_key: 'person-decoy-menu' }] },
              }] },
            },
          },
        },
        {
          key: 'deep-thinking',
          active_switch_conf: {
            menu_conf_v2: {
              mode_list: {
                item_list: [
                  {
                    default_conversation_mode: 'chat',
                    model_list: { item_list: [{ model_item_key: 'person-chat-mode' }] },
                  },
                  {
                    default_conversation_mode: 'office',
                    model_list: {
                      item_list: [
                        {
                          model_item_key: flash.wireId,
                          name: 'DeepSeek menu live',
                          context_length_config: {
                            default_key: '300k',
                            option_list: [{ key: '256k' }, { key: '300k' }, { key: '1m' }],
                          },
                          reasoning_effort_config: {
                            default_level: 5,
                            option_list: [{ level: 3 }, { level: 5 }, { level: 7 }],
                          },
                          model_extra_params: { temperature: 0.2, nested: { enabled: true } },
                        },
                        {
                          model_item_key: 'person-fresh-menu-261230',
                          name: 'Fresh 1M menu model',
                          total_window_size: 1_000_000,
                          supports_images: true,
                          conversation_mode_list: ['office'],
                        },
                        { model_item_key: 'person-upgrade-menu', subscribe_config: { need_upgrade: true } },
                        { model_item_key: 'person-image-only', conversation_mode_list: ['image'] },
                        { name: 'Missing wire id' },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  }
}

describe('Doubao Work bundled model facts', () => {
  it('keeps the nine observed fallback rows and their distinct wire ids', () => {
    expect(DOUBAO_WORK_FALLBACK_MODELS.map(model => model.id)).toEqual([
      'auto', 'seed-lite-7b', 'deepseek-v4-1-flash', 'kimi-k3-1-pro',
      'kimi-k3-1-pro-highspeed', 'kimi-k3', 'glm-5-3', 'glm-5-3-flash', 'deepseek-v4-pro-ga',
    ])
    expect(new Set(DOUBAO_WORK_KNOWN_MODELS.map(model => model.wireId)).size).toBe(DOUBAO_WORK_KNOWN_MODELS.length)
    expect(new Set(DOUBAO_WORK_KNOWN_MODELS.map(model => model.id)).size).toBe(DOUBAO_WORK_KNOWN_MODELS.length)
  })

  it('never presents the local output reservation as an upstream hard cap', () => {
    for (const model of DOUBAO_WORK_KNOWN_MODELS) {
      expect(model.defaultMaxTokens, model.id).toBe(DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS)
      expect(model.maxOutputTokens, model.id).toBe(DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS)
      expect(model.upstreamMaxOutputTokens, model.id).toBeNull()
      expect(model.maxOutputEvidence, model.id).toBe('local-budget')
      expect(model.nativeInputModalities, model.id).toBe('not-disclosed')
      expect(model.supportsTools, model.id).toBe(false)
      expect(model.toolCalling, model.id).toBe('prompt-simulated')
      expect(model.historicalReasoningReplay, model.id).toBe('disabled-unverified')
      expect(model.supportsReasoningStream, model.id).toBe(true)
      expect(model.supportsImages, model.id).toBe(false)
      expect(model.promptCache, model.id).toBe('unverified')
      expect(model.thinkingDisableable, model.id).toBe(false)
    }
  })

  it('keeps the 256k default / 1m maximum, menu keys and explicit 1m profile separate', () => {
    expect(flash).toMatchObject({
      wireId: 'person-deepseek-v4-1-flash-261017',
      defaultContextWindow: DOUBAO_WORK_CONTEXT_256K_TOKENS,
      maxContextWindow: DOUBAO_WORK_CONTEXT_1M_TOKENS,
      contextWindowOptionKeys: ['256k', '300k', '1m'],
      contextWindowDefaultKey: '256k',
      contextMemoryProfileKey: '1m',
      modelExtraParams: {},
      contextWindowEvidence: 'menu-snapshot',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      reasoningEvidence: 'menu-snapshot',
      supportsImages: false,
    })
    expect(qwen300).toMatchObject({
      defaultContextWindow: DOUBAO_WORK_CONTEXT_256K_TOKENS,
      maxContextWindow: DOUBAO_WORK_CONTEXT_300K_TOKENS,
      contextWindowOptionKeys: ['256k', '300k'],
      contextMemoryProfileKey: null,
      reasoningEfforts: [],
      availability: 'live-discovered',
    })
    expect(qwen300.contextWindowOptionKeys).not.toContain('1m')
  })

  it('keeps automatic routing dynamic and without a fabricated reasoning ladder', () => {
    expect(auto).toMatchObject({
      identity: 'dynamic-route', availability: 'bundled', automaticRouting: true,
      defaultContextWindow: DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
      maxContextWindow: DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
      reasoningEfforts: [], defaultReasoningEffort: null, supportsImages: false,
    })
  })
})

describe('Doubao Work verified brief_list model menu', () => {
  it('reads the office menu from the deep-thinking entry without leaking decoy modes or upgrade rows', () => {
    const entries = parseDoubaoWorkModelMenu(briefListPayload())!
    expect(entries).toHaveLength(2)
    expect(entries.map(entry => entry.wireId)).toEqual([flash.wireId, 'person-fresh-menu-261230'])
    expect(entries.find(entry => entry.id === flash.id)).toMatchObject({
      identity: 'exact', name: 'DeepSeek menu live',
      defaultContextWindow: DOUBAO_WORK_CONTEXT_300K_TOKENS,
      maxContextWindow: DOUBAO_WORK_CONTEXT_1M_TOKENS,
      contextWindowOptionKeys: ['256k', '300k', '1m'], contextWindowDefaultKey: '300k',
      contextMemoryProfileKey: '1m', contextWindowEvidence: 'menu-snapshot',
      reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', reasoningEvidence: 'menu-snapshot',
      modelExtraParams: { temperature: 0.2, nested: { enabled: true } },
      supportsImages: false, supportsTools: false,
    })
    const fresh = entries.find(entry => entry.wireId === 'person-fresh-menu-261230')!
    expect(fresh).toMatchObject({
      id: 'person-fresh-menu-261230', identity: 'unknown', name: 'Fresh 1M menu model',
      defaultContextWindow: DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
      maxContextWindow: DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
      reasoningEfforts: [], supportsImages: false, supportsTools: false,
      historicalReasoningReplay: 'disabled-unverified', source: 'live menu observation',
    })
  })

  it('refuses a payload without the verified deep-thinking office menu', () => {
    expect(parseDoubaoWorkModelMenu({ code: 0, data: { entry_list: [] } })).toBeUndefined()
  })

  it('reads brief_list with the verified bot_id language_code body and Cookie header', async () => {
    const calls: Array<{ url: URL; method: string | undefined; body: unknown; headers: Record<string, string> }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: new URL(String(input)), method: init?.method,
        body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string>,
      })
      return Response.json(briefListPayload())
    }) as unknown as typeof fetch
    const entries = await readDoubaoWorkModelMenu(MENU_CREDS, { fetchFn })
    expect(entries.map(entry => entry.wireId)).toEqual([flash.wireId, 'person-fresh-menu-261230'])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url.origin).toBe('https://www.doubao.com')
    expect(calls[0]!.url.pathname).toBe('/alice/slot/action_bar_v3/brief_list')
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.body).toEqual({ bot_id: BOT_ID, language_code: 'zh' })
    expect(calls[0]!.headers.Cookie).toBe(MENU_CREDS.cookie)
    expect(calls[0]!.url.toString()).not.toContain('synthetic-menu-session')
  })

  it('wires the brief_list reader into the production catalog refresh and connection test', () => {
    const source = readFileSync(new URL('../../../src/index.ts', import.meta.url), 'utf8')
    expect(source).toMatch(/import\s*\{[^}]*\breadDoubaoWorkModelMenu\b[^}]*\}\s*from '\.\/host\/providers\/doubao-work\/model-catalog\.ts'/s)
    const start = source.indexOf('const refreshDoubaoWorkCatalog = async')
    const end = source.indexOf('const doubaoWorkQuota = new DoubaoWorkQuotaService', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const refresh = source.slice(start, end)
    expect(refresh).toContain('doubaoWorkAccountPool.getCredentialAccount(doubaoWorkClient.fetchFn)')
    expect(refresh).toContain('await readDoubaoWorkModelMenu(selected.credentials, { client: doubaoWorkClient })')
    expect(source).toContain('catalogRefresh: refreshDoubaoWorkCatalog')
    expect(source).toContain('connectionTest: async () => ({ modelCount: (await refreshDoubaoWorkCatalog()).models.length })')
  })
})

describe('Doubao Work exact model resolution', () => {
  it('does not let suffixes, dates or faster variants inherit a known model', () => {
    expect(resolveDoubaoWorkModel('person-deepseek-v4-1-flash-261017').id).toBe('deepseek-v4-1-flash')
    for (const id of ['deepseek-v4-1-flash-high', 'deepseek-v4-1-flash-261017', 'kimi-k3-1', 'person-kimi-k3-261111-high']) {
      const resolved = resolveDoubaoWorkModel(id)
      expect(resolved.identity, id).toBe('unknown')
      expect(resolved.wireId, id).toBe(id)
      expect(resolved.supportsImages, id).toBe(false)
      expect(resolved.reasoningEfforts, id).toEqual([])
      expect(resolved.defaultContextWindow, id).toBe(DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW)
    }
    expect(resolveDoubaoWorkModel('kimi-k3-1-pro-highspeed').supportsImages).toBe(false)
  })

  it('applies a live observation without widening omitted fields', () => {
    const observed = doubaoWorkModelFromLive({
      wireId: 'person-kimi-k3-261111', name: '  Kimi K3 live  ', defaultContextWindow: 300_000,
      maxContextWindow: 300_000, contextWindowOptionKeys: ['256k', '300k', '1m', 'bad key', '300k'],
      contextWindowDefaultKey: '300k', reasoningEfforts: ['low', 'medium', 'high', 'unsupported', 'high'],
      defaultReasoningEffort: 'high',
    })
    expect(observed).toMatchObject({
      id: 'kimi-k3', wireId: 'person-kimi-k3-261111', name: 'Kimi K3 live',
      defaultContextWindow: 300_000, maxContextWindow: 300_000, identity: 'exact',
      contextWindowOptionKeys: ['256k', '300k', '1m'], contextWindowDefaultKey: '300k',
      reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'high',
      contextWindowEvidence: 'menu-snapshot', reasoningEvidence: 'menu-snapshot',
      supportsImages: false, source: flash.source,
    })
    expect(() => doubaoWorkModelFromLive({ wireId: 'not a wire id' })).toThrow(/wire id/)
  })

  it('never accepts an image or native-tool claim from a live observation', () => {
    const claimed = doubaoWorkModelFromLive({
      wireId: 'person-image-claim-261231',
      name: 'Synthetic image claim',
      supportsImages: true,
      nativeInputModalities: 'image',
      supportsTools: true,
    } as unknown as Parameters<typeof doubaoWorkModelFromLive>[0])
    expect(claimed).toMatchObject({
      identity: 'unknown', supportsImages: false, supportsTools: false, toolCalling: 'prompt-simulated',
      nativeInputModalities: 'not-disclosed', historicalReasoningReplay: 'disabled-unverified',
    })
  })

  it('demotes invalid observed defaults instead of sending an unsupported choice', () => {
    const observed = doubaoWorkModelFromLive({
      wireId: 'person-new-unknown-model', defaultContextWindow: 200_000, maxContextWindow: 300_000,
      contextWindowOptionKeys: ['256k', '300k'], contextWindowDefaultKey: '1m',
      reasoningEfforts: ['low'], defaultReasoningEffort: 'max',
    })
    expect(observed.identity).toBe('unknown')
    expect(observed.availability).toBe('live-discovered')
    expect(observed.contextWindowDefaultKey).toBeNull()
    expect(observed.defaultReasoningEffort).toBeNull()
    expect(observed.supportsImages).toBe(false)
    expect(observed.description).toContain('未登记')
  })
})

describe('Doubao Work snapshot codec and precedence', () => {
  it('round-trips every row through the production writer and keeps evidence labels and extras intact', () => {
    const withExtra = doubaoWorkModelFromLive({
      wireId: flash.wireId,
      modelExtraParams: { memory_profile: 'captured', nested: { enabled: true } },
    })
    const rows = [...DOUBAO_WORK_KNOWN_MODELS.filter(model => model.id !== flash.id), withExtra]
    const persisted = rows.map(persistedDoubaoWorkModelRecord)
    const parsed = parsePersistedDoubaoWorkModelEntries(JSON.stringify(persisted))!
    expect(parsed).toEqual(rows)
    expect(parsed.find(model => model.id === 'auto')).toMatchObject({
      contextWindowEvidence: 'local-budget', reasoningEvidence: 'not-disclosed',
    })
    expect(parsed.find(model => model.id === flash.id)?.modelExtraParams).toEqual({
      memory_profile: 'captured', nested: { enabled: true },
    })
    expect(parsed.find(model => model.id === flash.id)).toMatchObject({
      contextMemoryProfileKey: '1m', contextWindowDefaultKey: '256k',
      defaultContextWindow: DOUBAO_WORK_CONTEXT_256K_TOKENS, maxContextWindow: DOUBAO_WORK_CONTEXT_1M_TOKENS,
      contextWindowOptionKeys: ['256k', '300k', '1m'],
    })
    expect(parsed.find(model => model.id === 'glm-5-4')).toMatchObject({
      contextWindowEvidence: 'menu-snapshot', reasoningEvidence: 'not-disclosed',
    })
  })

  it('invalidates the whole snapshot on schema drift, duplicate wire ids or impossible facts', () => {
    const valid = DOUBAO_WORK_FALLBACK_MODELS.slice(0, 2).map(persistedDoubaoWorkModelRecord)
    expect(parsePersistedDoubaoWorkModelEntries(valid)).toHaveLength(2)
    const mutations: Array<(rows: typeof valid) => unknown> = [
      rows => rows.map((row, index) => index === 0 ? { ...row, version: DOUBAO_WORK_SNAPSHOT_VERSION + 1 } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, version: 1 } : row),
      rows => rows.map((row, index) => index === 1 ? { ...row, wireId: rows[0]!.wireId } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, maxContextWindow: 1 } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, defaultReasoningEffort: 'high' } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, contextWindowDefaultKey: 'missing' } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, reasoningEfforts: ['low', 'invalid'] } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, name: '   ' } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, contextWindowSource: 'official-live-menu' } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, contextWindowSource: 'unknown' } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, contextWindowEvidence: 'guessed' } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, reasoningEvidence: 'guessed' } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, modelExtraParams: { bad: Number.NaN } } : row),
      rows => rows.map((row, index) => index === 0 ? { ...row, contextMemoryProfileKey: undefined } : row),
    ]
    for (const mutate of mutations) {
      expect(parsePersistedDoubaoWorkModelEntries(mutate(valid.map(row => structuredClone(row))))).toBeUndefined()
    }
    expect(parsePersistedDoubaoWorkModelEntries('{not json')).toBeUndefined()
    expect(parsePersistedDoubaoWorkModelEntries([])).toBeUndefined()
  })

  it('applies live > snapshot > bundled per exact wire id while keeping the bundled floor', () => {
    const snapshot = parsePersistedDoubaoWorkModelEntries([
      persistedDoubaoWorkModelRecord(doubaoWorkModelFromLive({
        wireId: flash.wireId, name: 'Snapshot Flash', defaultContextWindow: 300_000, maxContextWindow: 300_000,
        contextWindowOptionKeys: ['256k', '300k'], contextWindowDefaultKey: '300k',
        reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high',
      })),
      persistedDoubaoWorkModelRecord(doubaoWorkModelFromLive({
        wireId: 'seed-lite-7b', name: 'Snapshot Lite', defaultContextWindow: 200_000, maxContextWindow: 200_000,
      })),
    ])!
    const live = [doubaoWorkModelFromLive({
      wireId: flash.wireId, name: 'Live Flash', defaultContextWindow: 900_000, maxContextWindow: 900_000,
      contextWindowOptionKeys: ['1m'], contextWindowDefaultKey: '1m', contextMemoryProfileKey: '1m',
    })]

    const liveChoice = selectDoubaoWorkCatalog({ live, snapshot, bundled: DOUBAO_WORK_FALLBACK_MODELS })
    expect(liveChoice.source).toBe('live')
    expect(liveChoice.models.find(model => model.wireId === flash.wireId)).toMatchObject({
      name: 'Live Flash', defaultContextWindow: 900_000, maxContextWindow: 900_000,
      contextWindowSource: 'official-live-menu',
    })
    expect(liveChoice.models.find(model => model.wireId === 'seed-lite-7b')).toMatchObject({
      name: 'Snapshot Lite', defaultContextWindow: 200_000, contextWindowSource: 'saved-account-menu',
    })
    expect(liveChoice.models.find(model => model.id === 'glm-5-3')).toMatchObject({
      defaultContextWindow: 256_000, contextWindowSource: 'third-party-menu-snapshot',
    })
    expect(liveChoice.models.find(model => model.id === 'auto')).toMatchObject({ contextWindowSource: 'local-budget' })

    const snapshotChoice = selectDoubaoWorkCatalog({ live: [], snapshot, bundled: DOUBAO_WORK_FALLBACK_MODELS })
    expect(snapshotChoice.source).toBe('snapshot')
    expect(snapshotChoice.models.find(model => model.wireId === flash.wireId)).toMatchObject({
      name: 'Snapshot Flash', maxContextWindow: 300_000, contextWindowSource: 'saved-account-menu',
    })

    const bundledChoice = selectDoubaoWorkCatalog({ live: [], snapshot: [], bundled: DOUBAO_WORK_FALLBACK_MODELS })
    expect(bundledChoice.source).toBe('bundled')
    expect(bundledChoice.models).toBe(DOUBAO_WORK_FALLBACK_MODELS)
  })

  it('keeps an unknown live id conservative and unions it with the baseline', () => {
    const unknown = doubaoWorkModelFromLive({ wireId: 'person-brand-new-261230', name: 'Brand New' })
    const selection = selectDoubaoWorkCatalog({ live: [unknown], bundled: DOUBAO_WORK_FALLBACK_MODELS })
    expect(selection.source).toBe('live')
    expect(selection.models).toHaveLength(DOUBAO_WORK_FALLBACK_MODELS.length + 1)
    expect(selection.models.find(model => model.wireId === unknown.wireId)).toMatchObject({
      identity: 'unknown', defaultContextWindow: 128_000, maxContextWindow: 128_000,
      contextWindowSource: 'local-budget',
      reasoningEfforts: [], supportsImages: false, historicalReasoningReplay: 'disabled-unverified',
    })
    expect(mergeDoubaoWorkCatalogs(DOUBAO_WORK_FALLBACK_MODELS, [{ ...flash, name: 'Replacement' }])
      .find(model => model.wireId === flash.wireId)?.name).toBe('Replacement')
  })
})

describe('Doubao Work context budget controls', () => {
  it('requires the explicit profile only above 300k for a 1m row', () => {
    expect(doubaoWorkRequiresContextProfile(flash, 256_000)).toBe(false)
    expect(doubaoWorkRequiresContextProfile(flash, 300_000)).toBe(false)
    expect(doubaoWorkRequiresContextProfile(flash, 300_001)).toBe(true)
    expect(doubaoWorkRequiresContextProfile(flash, 1_000_000)).toBe(true)
    expect(doubaoWorkRequiresContextProfile(qwen300, 300_000)).toBe(false)
  })

  it('clamps overrides to the exact model maximum and ignores invalid values', () => {
    expect(effectiveDoubaoWorkContextWindow(flash, { [flash.id]: 1_500_000 })).toBe(DOUBAO_WORK_CONTEXT_1M_TOKENS)
    expect(effectiveDoubaoWorkContextWindow(flash, { [flash.id]: 300_000 })).toBe(300_000)
    expect(effectiveDoubaoWorkContextWindow(flash, { [flash.id]: 0 })).toBe(256_000)
    expect(effectiveDoubaoWorkContextWindow(flash, { [flash.id]: -1 })).toBe(256_000)
  })

  it('keeps null = all and [] = explicit all-off in model options', () => {
    const all = doubaoWorkModelOptions({ enabledModelIds: null, contextWindowOverrides: { [flash.id]: 300_000 } })
    expect(all.every(model => model.enabled)).toBe(true)
    expect(all.find(model => model.id === flash.id)?.contextWindow).toBe(300_000)
    expect(doubaoWorkModelOptions({ enabledModelIds: [] }).some(model => model.enabled)).toBe(false)
    const one = doubaoWorkModelOptions({ enabledModelIds: ['seed-lite-7b'] })
    expect(one.filter(model => model.enabled).map(model => model.id)).toEqual(['seed-lite-7b'])
    expect(one.find(model => model.id === flash.id)?.hint).toContain('本地')
  })
})
