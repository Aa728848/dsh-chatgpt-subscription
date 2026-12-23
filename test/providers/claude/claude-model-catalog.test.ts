/**
 * Fidelity lock for `CLAUDE_MODELS` against the local pi-ai snapshot.
 * Snapshot-only assertions skip loudly when it is absent; curated extras must be declared explicitly.
 */

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CLAUDE_CURRENT_MODEL_CAPABILITIES,
  CLAUDE_MID_CONVERSATION_SYSTEM_MESSAGE_MODEL_IDS,
  CLAUDE_MODELS,
  CLAUDE_MODEL_IDS,
  DEFAULT_VISIBLE_MODEL_IDS,
  FALLBACK_MODELS,
  claudeFastModeFor,
  claudeMinCliVersionFor,
  claudeModelCanDisableThinking,
  claudeModelSupportsImage,
  claudeModelSupportsTemperature,
  claudeReasoningEfforts,
  claudeSupportsMidConversationSystemMessages,
  claudeThinkingMode,
  defaultContextWindowFor,
  maxOutputTokensFor,
  resolveClaudeModel,
  type ClaudeModelEntry,
} from '../../../src/host/providers/claude/model-catalog.ts'
import { assertClaudeCliVersionMeetsFloor } from '../../../src/host/providers/claude/adapter.ts'
import {
  CLAUDE_CLI_VERSION,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  claudeCliVersion,
  compareDottedVersions,
  meetsDottedVersionFloor,
  setClaudeCliVersion,
} from '../../../src/host/providers/claude/types.ts'

/** Snapshot path is configurable; defaults to the local harness layout. */
const REFERENCE_ROOT = process.env.DSH_CLAUDE_REFERENCE_ROOT
  ?? path.join(os.homedir(), 'Documents', 'deepseek-harness')

const REFERENCE_CATALOG_PATH = path.join(
  REFERENCE_ROOT,
  'node_modules', '.pnpm', 'node_modules', '@earendil-works', 'pi-ai',
  'dist', 'providers', 'data', 'anthropic.json',
)

const REFERENCE_KEY = 'anthropic-messages'

/** Snapshot entry count this table is transcribed against; both snapshot and table must match it. */
const REFERENCE_ENTRY_COUNT = 18

/**
 * Rows the snapshot cannot verify verbatim: predated/removed ids, plus declared field divergences.
 * Must equal the table's non-snapshot ids exactly, so additions and stale entries both fail.
 */
const LOCALLY_CURATED_MODEL_IDS: readonly string[] = [
  'claude-fable-5-2',
  'claude-haiku-5-5',
  'claude-opus-5-5',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
]

/**
 * Fields where a curated row deliberately overrides a newer snapshot.
 * Main case: pi-ai's `mid-convo` form would force `high`, above these models' documented `medium` default.
 */
const SNAPSHOT_AGREES_BUT_CURATED_WINS: readonly { id: string; field: string }[] = [
  { id: 'claude-fable-5-2', field: 'thinkingMode' },
  { id: 'claude-fable-5-2', field: 'supportsTemperature' },
  { id: 'claude-opus-5-5', field: 'thinkingMode' },
  { id: 'claude-haiku-5-5', field: 'thinkingMode' },
]
/** Whether a curated row deliberately keeps `field` against a snapshot that carries it. */
function hasCuratedField(id: string, field: string): boolean {
  return SNAPSHOT_AGREES_BUT_CURATED_WINS.some((entry) => entry.id === id && entry.field === field)
}

interface ReferenceEntry {
  id: string
  name: string
  reasoning?: boolean
  input?: string[]
  contextWindow?: number
  maxTokens?: number
  thinkingLevelMap?: Record<string, string | null>
  compat?: {
    forceAdaptiveThinking?: boolean
    supportsMidConvoEffort?: boolean
    supportsTemperature?: boolean
  }
}

function readReferenceEntries(): ReferenceEntry[] | null {
  try {
    const raw = fs.readFileSync(REFERENCE_CATALOG_PATH, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, Record<string, ReferenceEntry> | undefined>
    const entries = parsed[REFERENCE_KEY]
    if (entries === undefined || entries === null || typeof entries !== 'object') return null
    const values = Object.values(entries)
    return values.length > 0 ? values : null
  } catch {
    return null
  }
}

const referenceEntries = readReferenceEntries()
const hasReference = referenceEntries !== null

/** Snapshot-only assertions skip — never pass — when the reference is absent. */
const itWithReference = it.skipIf(!hasReference)

const EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Reference thinking levels: a non-reasoning entry has only `off`; null mappings are removed and `xhigh`/`max` require a mapping. */
function referenceLevels(entry: ReferenceEntry): string[] {
  if (entry.reasoning !== true) return ['off']
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = entry.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

/** Maps reference effort levels: explicit strings pass through, otherwise low/medium/high with `high` as the catch-all. */
function referenceEffort(entry: ReferenceEntry, level: string): string {
  const mapped = entry.thinkingLevelMap?.[level]
  if (typeof mapped === 'string') return mapped
  if (level === 'minimal' || level === 'low') return 'low'
  if (level === 'medium') return 'medium'
  return 'high'
}

/** Wire values in escalating order; `minimal` and `low` collapse because both send `low`. */
function referenceLadder(entry: ReferenceEntry): string[] {
  return [...new Set(referenceLevels(entry).filter((level) => level !== 'off').map((level) => referenceEffort(entry, level)))]
}

/** Reference priority: mid-convo outranks adaptive; it requires its block binding, or requests fail with persistent 400s. */
function referenceThinkingMode(entry: ReferenceEntry): ClaudeModelEntry['thinkingMode'] {
  if (entry.reasoning !== true) return 'none'
  if (entry.compat?.supportsMidConvoEffort === true) return 'mid-convo'
  return entry.compat?.forceAdaptiveThinking === true ? 'adaptive' : 'budget'
}

/** Absent `supportsTemperature` in the reference means supported. */
function referenceSupportsTemperature(entry: ReferenceEntry): boolean {
  return entry.compat?.supportsTemperature ?? true
}

/** Disabled thinking is available unless the thinking-level map explicitly maps `off` to null. */
function referenceCanDisableThinking(entry: ReferenceEntry): boolean {
  return entry.thinkingLevelMap?.off !== null
}

describe('claude model catalog / reference snapshot presence', () => {
  it('reports whether the reference snapshot was found, and skips (never passes) the fidelity checks when it was not', () => {
    if (!hasReference) {
      // Deliberately loud: a skipped fidelity lock is a gap in coverage, and a
      // silent skip reads like a pass in a summary line.
      console.warn(
        `[claude-model-catalog] reference snapshot NOT FOUND at ${REFERENCE_CATALOG_PATH} — `
        + 'the transcription fidelity assertions were SKIPPED, not passed. '
        + 'Set DSH_CLAUDE_REFERENCE_ROOT to a harness checkout to run them.',
      )
    }
    // The shipped table is checked on every machine: extras match the declared curated ids exactly,
    // and ids are unique.
    expect(new Set(CLAUDE_MODEL_IDS).size).toBe(CLAUDE_MODEL_IDS.length)

    // Without a snapshot there is no baseline for "extra", so only the subset checks that still mean something run.
    if (hasReference) {
      const snapshotIdSet = new Set((referenceEntries as ReferenceEntry[]).map((entry) => entry.id))
      const extraIds = CLAUDE_MODEL_IDS.filter((id) => !snapshotIdSet.has(id))
      const curatedIdSet = new Set(LOCALLY_CURATED_MODEL_IDS)

      for (const id of extraIds) {
        expect(
          curatedIdSet.has(id),
          `${id} is in CLAUDE_MODELS but not in the reference snapshot and not declared on `
          + 'LOCALLY_CURATED_MODEL_IDS. A row the snapshot does not carry is unchecked by the '
          + 'fidelity test: add its id to that list only after justifying its values from a '
          + 'documented source, or remove the row.',
        ).toBe(true)
      }
      for (const id of LOCALLY_CURATED_MODEL_IDS) {
        if (SNAPSHOT_AGREES_BUT_CURATED_WINS.some((entry) => entry.id === id)) {
          // A declared divergence is still field-checked; only the named curated-wins field is exempt, and that declaration is verified below.
          continue
        }
        expect(
          extraIds,
          `${id} is declared locally curated but the snapshot DOES carry it, so the row can be `
          + 'transcribed and locked like every other one. Remove it from the curated list, or '
          + 'record the one field the table keeps in SNAPSHOT_AGREES_BUT_CURATED_WINS.',
        ).toContain(id)
      }
    } else {
      // Snapshotless: the curated ids must still be REAL rows, and every row on
      // the curated list must be one the table carries. That is weaker than the
      // check above — it cannot tell a transcribed row from an invented one —
      // so it does not claim to replace it.
      for (const id of LOCALLY_CURATED_MODEL_IDS) {
        expect(
          CLAUDE_MODEL_IDS,
          `${id} is declared locally curated but the table does not carry it.`,
        ).toContain(id)
      }
    }

    // With the snapshot present, the length relation is exact: snapshot rows
    // plus the curated rows the snapshot STILL lacks, no third kind. A curated id
    // the snapshot now carries is not an extra — it is one of the snapshot rows,
    // already counted in REFERENCE_ENTRY_COUNT — so counting the whole curated list
    // here would double-count it and demand a row that must not exist.
    if (hasReference) {
      const entries = referenceEntries as ReferenceEntry[]
      const snapshotIdSet = new Set(entries.map((entry) => entry.id))
      // The table is the snapshot, plus only the rows the snapshot lacks.
      expect(entries).toHaveLength(REFERENCE_ENTRY_COUNT)
      expect(CLAUDE_MODEL_IDS.filter((id) => !snapshotIdSet.has(id)).sort())
        .toEqual([...LOCALLY_CURATED_MODEL_IDS].filter((id) => !snapshotIdSet.has(id)).sort())
    } else {
      expect(CLAUDE_MODELS.length).toBeGreaterThanOrEqual(REFERENCE_ENTRY_COUNT)
    }
  })
})

describe('claude model catalog / transcription fidelity', () => {
  // This block reads the snapshot, so skip rather than fail when it is absent; snapshot-free checks are plain `it`s.
  itWithReference(
    'matches the reference snapshot field by field — this proves the TRANSCRIPTION is faithful, NOT that the server serves these models',
    () => {
      const entries = referenceEntries as ReferenceEntry[]
      expect(entries).toHaveLength(REFERENCE_ENTRY_COUNT)

      // Snapshot ids must stay a subsequence of the table: curated rows may be inserted anywhere,
      // but transcribed ids may not be dropped, substituted, or reordered among themselves.
      const catalogIds = CLAUDE_MODELS.map((model) => model.id)
      let cursor = 0
      const matched: string[] = []
      for (const id of catalogIds) {
        if (cursor < entries.length && entries[cursor].id === id) {
          matched.push(id)
          cursor += 1
        }
      }
      expect(
        matched,
        'the reference snapshot\'s ids must occur in CLAUDE_MODELS as a subsequence in the '
        + 'same relative order; unmatched below',
      ).toEqual(entries.map((entry) => entry.id))

      for (const entry of entries) {
        // `find` would return WHICHEVER row came first for a duplicated id and
        // let the second one drift unobserved, so the row count for an id is
        // asserted as well as its fields.
        const rowsForId = CLAUDE_MODELS.filter((model) => model.id === entry.id)
        expect(rowsForId, `expected exactly one table row for ${entry.id}`).toHaveLength(1)
        const model = rowsForId[0] as ClaudeModelEntry

        expect(model.name).toBe(entry.name)
        expect(model.contextWindow).toBe(entry.contextWindow)
        expect(model.maxTokens).toBe(entry.maxTokens)
        expect(model.supportsImage).toBe((entry.input ?? []).includes('image'))
        if (hasCuratedField(entry.id, 'supportsTemperature')) {
          expect(model.supportsTemperature, entry.id + ' keeps a temperature divergence').not.toBe(referenceSupportsTemperature(entry))
        } else {
          expect(model.supportsTemperature, entry.id + ' supportsTemperature').toBe(referenceSupportsTemperature(entry))
        }
        // Declared exceptions: these rows are transcribed like every other,
        // except on the fields the curated rows deliberately keep. Asserted in
        // the OTHER direction so they cannot rot into a silent match: if a future
        // snapshot stops disagreeing, this fails and says to retire the entry.
        if (hasCuratedField(entry.id, 'thinkingMode')) {
          expect(model.thinkingMode).not.toBe(referenceThinkingMode(entry))
        } else {
          expect(model.thinkingMode).toBe(referenceThinkingMode(entry))
        }
        expect(model.reasoningEfforts).toEqual(referenceLadder(entry))
        if (hasCuratedField(entry.id, 'canDisableThinking')) {
          expect(model.canDisableThinking).not.toBe(referenceCanDisableThinking(entry))
        } else {
          expect(model.canDisableThinking).toBe(referenceCanDisableThinking(entry))
        }
      }
    },
  )

  it('transcribes the reasoning ladder rather than guessing it from the family name', () => {
    // Every assertion here reads a SHIPPED row, never the snapshot: the point is
    // that these rows disagree with each other, which is checkable on a machine
    // with no snapshot at all.
    const sonnet45 = resolveClaudeModel('claude-sonnet-4-5')
    const sonnet46 = resolveClaudeModel('claude-sonnet-4-6')
    expect(sonnet45.thinkingMode).toBe('budget')
    expect(sonnet46.thinkingMode).toBe('adaptive')

    // These pairs are what makes "nothing is inferred from the name" checkable:
    // same family, different ladder or different thinking form. The snapshot
    // half below is guarded because it cannot run without the reference artifact.
    if (hasReference) {
      const byId = new Map((referenceEntries as ReferenceEntry[]).map((entry) => [entry.id, entry]))
      // Both Fable 5 forms share a family but use different thinking forms.
      const fable5 = byId.get('claude-fable-5')
      const fable51 = byId.get('claude-fable-5-1')
      expect(fable5, 'the snapshot must carry claude-fable-5').toBeDefined()
      expect(fable51, 'the snapshot must carry claude-fable-5-1').toBeDefined()
      expect(referenceThinkingMode(fable5 as ReferenceEntry)).toBe('adaptive')
      expect(referenceThinkingMode(fable51 as ReferenceEntry)).toBe('mid-convo')
    }

    const opus46 = resolveClaudeModel('claude-opus-4-6')
    const opus47 = resolveClaudeModel('claude-opus-4-7')
    expect(opus46.supportsTemperature).toBe(true)
    expect(opus47.supportsTemperature).toBe(false)
    expect(opus46.reasoningEfforts).not.toEqual(opus47.reasoningEfforts)
  })

  it('records at least one model per thinking mode, so no branch of the rule is vacuous', () => {
    const modes = new Set(CLAUDE_MODELS.map((model) => model.thinkingMode))
    // All three reasoning branches must be exercised by real rows, or the rule
    // is only partly testable. 'mid-convo' in particular is the branch whose
    // omission produces persistent 400s, so a table that never reaches it would
    // be untested exactly where it matters.
    expect(modes).toContain('mid-convo')
    expect(modes).toContain('adaptive')
    expect(modes).toContain('budget')
    // All snapshot entries reason, so 'none' has no row to demonstrate
    // it; the stub below covers that branch instead.
    expect(modes).not.toContain('none')
  })

  // Both directions of the mid-convo classification, and the reason this test
  // exists at all: it is the second half that keeps a NEW row from being dropped
  // into the forced-high bucket without anyone deciding to.
  it('keeps mid-convo pinned to documented high-default models and transcribed managed-effort rows', () => {
    const midConvo = CLAUDE_MODELS.filter((model) => model.thinkingMode === 'mid-convo')
    const midConvoIds = midConvo.map((model) => model.id).sort()

    // This form forces `effort: 'high'` when none is named. Snapshot rows flagged
    // `supportsMidConvoEffort` without a curated-wins declaration transcribe to it;
    // the declared medium-default divergences keep 'adaptive' below.
    expect(midConvoIds).toEqual([
      'claude-fable-5-1',
      'claude-opus-5',
      'claude-opus-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5-6',
    ])

    // Guard the premise the list above rests on: among the rows the snapshot
    // carries, these are exactly the ones it flags as managed-effort. If the
    // snapshot ever flags another, the pinned list must be revisited rather than
    // quietly left short. Curated rows are outside what the snapshot can judge.
    if (hasReference) {
      const entries = referenceEntries as ReferenceEntry[]
      const snapshotIds = new Set(entries.map((entry) => entry.id))
      const managed = entries
        .filter((entry) => entry.compat?.supportsMidConvoEffort === true)
        .map((entry) => entry.id)
        .sort()
      // Curated divergence rows stay 'adaptive'; transcribed managed-effort rows are already in midConvoIds.
      expect(managed).toEqual(
        midConvoIds.filter((id) => snapshotIds.has(id))
          .concat(Array.from(SNAPSHOT_AGREES_BUT_CURATED_WINS)
            .filter((entry) => entry.field === 'thinkingMode')
            .map((entry) => entry.id)
            .filter((id) => managed.includes(id)))
          .sort(),
      )
    }

    // Opus 5.5 is documented as adaptive with a MEDIUM default effort, so it must
    // stay out of that set. Asserted on the row it is about, next to the reason,
    // because this is the failure mode a future reader is most likely to
    // reintroduce: it also refuses a temperature, like both models above.
    const opus55 = resolveClaudeModel('claude-opus-5-5')
    expect(opus55.thinkingMode).toBe('adaptive')
    expect(opus55.thinkingMode).not.toBe('mid-convo')
    expect(midConvo.some((model) => model.id === 'claude-opus-5-5')).toBe(false)
    // ...and it is not merely absent from the set by accident of a short list.
    expect(midConvoIds).not.toContain('claude-opus-5-5')
  })

  itWithReference('labels the managed-effort models mid-convo rather than adaptive', () => {
    const entries = referenceEntries as ReferenceEntry[]
    const managed = entries.filter((entry) => entry.compat?.supportsMidConvoEffort === true)
    // Guard the premise: if the snapshot ever stops carrying this flag the test
    // below would pass vacuously, so assert the population is non-empty first.
    expect(managed.length).toBeGreaterThan(0)
    for (const entry of managed) {
      expect(referenceThinkingMode(entry)).toBe('mid-convo')
      if (hasCuratedField(entry.id, 'thinkingMode')) {
        // The declared exception, asserted rather than skipped: the table
        // deliberately keeps 'adaptive' here because the forced-high
        // mid-convo form would outrank this model's documented MEDIUM
        // default effort. If the snapshot ever stops flagging the model
        // mid-convo, the entry is stale and this fails to retire it.
        expect(resolveClaudeModel(entry.id).thinkingMode).toBe('adaptive')
        continue
      }
      expect(resolveClaudeModel(entry.id).thinkingMode).toBe('mid-convo')
    }
    // Managed-effort rows also force adaptive; the collapsed rule would classify them correctly while
    // dropping `block_binding` and the forced effort, so assert both branches disagree.
    expect(managed.every((entry) => entry.compat?.forceAdaptiveThinking === true)).toBe(true)
    for (const entry of managed) {
      const collapsed = entry.compat?.forceAdaptiveThinking === true ? 'adaptive' : 'budget'
      expect(collapsed).not.toBe('mid-convo')
    }
  })
})

describe('claude model catalog / locally curated rows', () => {
  // Curated rows have no independent artifact, so these assertions are their coverage and come from
  // vendor documentation; undocumented values are marked as inferences.

  it('carries Claude Fable 5.2 with the official catalog 5102 capabilities', () => {
    const row = resolveClaudeModel('claude-fable-5-2')
    expect(row.name).toBe('Claude Fable 5.2')
    expect(row.contextWindow).toBe(1_000_000)
    expect(row.maxTokens).toBe(128_000)
    expect(row.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(row.canDisableThinking).toBe(false)
    // The official default is MEDIUM: adaptive preserves it, whereas mid-convo
    // would force high when the caller names no effort. per_turn_effort still
    // requires the preserved-thinking prefix binding on the adaptive form.
    expect(row.thinkingMode).toBe('adaptive')
    expect(row.bindsThinkingToPrefix).toBe(true)
    expect(CLAUDE_MODEL_IDS).toContain('claude-fable-5-2')
    expect(FALLBACK_MODELS).toContain(row)
    expect(defaultContextWindowFor('claude-fable-5-2')).toBe(1_000_000)
    expect(maxOutputTokensFor('claude-fable-5-2')).toBe(128_000)
    expect(claudeReasoningEfforts('claude-fable-5-2')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(claudeModelCanDisableThinking('claude-fable-5-2')).toBe(false)
    expect(claudeSupportsMidConversationSystemMessages('claude-fable-5-2')).toBe(true)
  })

  it('carries Claude Opus 5.5 as a curated row with the documented values', () => {
    const row = CLAUDE_MODELS.find((model) => model.id === 'claude-opus-5-5')
    expect(row, 'claude-opus-5-5 must be a row in CLAUDE_MODELS').toBeDefined()
    const opus55 = row as ClaudeModelEntry

    expect(opus55.name).toBe('Claude Opus 5.5')
    expect(opus55.contextWindow).toBe(1_000_000)
    expect(opus55.maxTokens).toBe(128_000)
    expect(opus55.supportsImage).toBe(true)

    // Temperature is documented as unsupported: it is incompatible with extended
    // thinking, and thinking cannot be turned off on this model.
    expect(opus55.supportsTemperature).toBe(false)
    expect(claudeModelSupportsTemperature('claude-opus-5-5')).toBe(false)

    // The whole documented ladder, all five levels, in escalating order — and
    // through the accessor, so a copy that dropped a rung would fail here.
    expect([...opus55.reasoningEfforts]).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(claudeReasoningEfforts('claude-opus-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('documents thinking as always-on for Claude Opus 5.5', () => {
    const opus55 = resolveClaudeModel('claude-opus-5-5')

    // Both forms of "stop thinking" are 400s on this model: `{ type: 'disabled' }`
    // and the manual budget form `{ type: 'enabled', budget_tokens: N }`. The
    // only accepted forms are an omitted `thinking` field or
    // `{ type: 'adaptive' }`. So the flag is a documented FALSE, not an
    // unknown defaulted to false.
    expect(opus55.canDisableThinking).toBe(false)
    expect(claudeModelCanDisableThinking('claude-opus-5-5')).toBe(false)

    // 'adaptive' is the form the vendor names as equivalent to sending nothing;
    // 'budget' is the form it rejects outright. Failing here means a request
    // this line would build is one the model refuses.
    expect(opus55.thinkingMode).toBe('adaptive')
    expect(claudeThinkingMode('claude-opus-5-5')).toBe('adaptive')
    expect(opus55.thinkingMode).not.toBe('budget')
    expect(opus55.thinkingMode).not.toBe('none')
  })

  it('resolves Claude Opus 5.5 through the same lookups as every transcribed row', () => {
    // The curated row is a normal row: it must not be reachable only through a
    // direct table scan, or the adapter's own lookups would fall back to the
    // conservative stub and quietly send the wrong request for it.
    expect(resolveClaudeModel('claude-opus-5-5').id).toBe('claude-opus-5-5')
    expect(defaultContextWindowFor('claude-opus-5-5')).toBe(1_000_000)
    expect(maxOutputTokensFor('claude-opus-5-5')).toBe(128_000)
    expect(claudeModelSupportsImage('claude-opus-5-5')).toBe(true)
    expect(CLAUDE_MODEL_IDS).toContain('claude-opus-5-5')
    // And it is in the fallback view, which is the table itself: a curated row
    // that the fallback hid would be unreachable before the live listing answers.
    expect(FALLBACK_MODELS.some((model) => model.id === 'claude-opus-5-5')).toBe(true)
  })

  it('carries Claude Sonnet 5.5 as a curated row with the documented values', () => {
    // A live-only id must get a catalog row; otherwise it resolves to the stub with no effort ladder, images,
    // or adequate context window.
    const row = CLAUDE_MODELS.find((model) => model.id === 'claude-sonnet-5-5')
    expect(row, 'claude-sonnet-5-5 must be a row in CLAUDE_MODELS').toBeDefined()
    const sonnet55 = row as ClaudeModelEntry

    expect(sonnet55.name).toBe('Claude Sonnet 5.5')
    expect(defaultContextWindowFor('claude-sonnet-5-5')).toBe(1_000_000)
    expect(maxOutputTokensFor('claude-sonnet-5-5')).toBe(128_000)
    expect(claudeModelSupportsImage('claude-sonnet-5-5')).toBe(true)
    expect(claudeReasoningEfforts('claude-sonnet-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    // Documented: a non-default temperature is a 400.
    expect(claudeModelSupportsTemperature('claude-sonnet-5-5')).toBe(false)
    // Documented: { type: 'disabled' } and the budget form are both 400s.
    expect(claudeModelCanDisableThinking('claude-sonnet-5-5')).toBe(false)
    // Documented default effort HIGH plus a prefix-bound thinking block: the
    // form that sends block_binding and forces high when nothing is named.
    expect(claudeThinkingMode('claude-sonnet-5-5')).toBe('mid-convo')

    // No floor is claimed for it: none has been observed.
    expect(claudeMinCliVersionFor('claude-sonnet-5-5')).toBeUndefined()
  })

  it('carries Claude Haiku 5.5 as a curated row with the documented values', () => {
    // The model the live listing names but this table predates: without the row
    // it resolves to the conservative stub — a 200K window, no images, no effort
    // ladder, and a temperature the model answers with a 400.
    const row = CLAUDE_MODELS.find((model) => model.id === 'claude-haiku-5-5')
    expect(row, 'claude-haiku-5-5 must be a row in CLAUDE_MODELS').toBeDefined()
    const haiku55 = row as ClaudeModelEntry

    expect(haiku55.name).toBe('Claude Haiku 5.5')
    // Up from 200K/64K on Haiku 4.5: a fixed id with no date suffix and no alias.
    expect(defaultContextWindowFor('claude-haiku-5-5')).toBe(1_000_000)
    expect(maxOutputTokensFor('claude-haiku-5-5')).toBe(128_000)
    expect(claudeModelSupportsImage('claude-haiku-5-5')).toBe(true)

    // Documented: omit temperature, top_p and top_k. A temperature has to be 1
    // and a top_p 0.99; anything else is a 400, top_p: 1 included.
    expect(haiku55.supportsTemperature).toBe(false)
    expect(claudeModelSupportsTemperature('claude-haiku-5-5')).toBe(false)

    // The manual budget form Haiku 4.5 used is a 400 on this model, so the row
    // must not inherit 'budget' from its own predecessor.
    expect(haiku55.thinkingMode).toBe('adaptive')
    expect(claudeThinkingMode('claude-haiku-5-5')).toBe('adaptive')
    // …and NOT 'mid-convo': the documented default effort is medium, so the
    // form's forced 'high' would outrank the model's own default. Same trap as
    // Opus 5.5, which also refuses a temperature.
    expect(haiku55.thinkingMode).not.toBe('mid-convo')

    // The first Haiku model with effort levels: all five, and no 'minimal'.
    expect(claudeReasoningEfforts('claude-haiku-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    // Documented asymmetry: { type: 'disabled' } is accepted at low/medium/high
    // and is a 400 at xhigh/max, so the answer is TRUE — not a guess, and not the
    // 'no map means nothing forbids it' default the snapshot's rule would give.
    expect(haiku55.canDisableThinking).toBe(true)
    expect(claudeModelCanDisableThinking('claude-haiku-5-5')).toBe(true)

    // Documented as a prefix-check model, and it stays 'adaptive' rather than
    // mid-convo, so the binding is what carries it.
    expect(haiku55.bindsThinkingToPrefix).toBe(true)

    // No floor is claimed: none has been observed.
    expect(claudeMinCliVersionFor('claude-haiku-5-5')).toBeUndefined()
  })

  it('reaches Claude Haiku 5.5 through the same lookups as every other row', () => {
    expect(resolveClaudeModel('claude-haiku-5-5').id).toBe('claude-haiku-5-5')
    expect(CLAUDE_MODEL_IDS).toContain('claude-haiku-5-5')
    expect(FALLBACK_MODELS.some((model) => model.id === 'claude-haiku-5-5')).toBe(true)
    // A curated row is a normal row: reachable by id, not only by table scan, or
    // the adapter would resolve it to the stub and send the wrong request.
    expect(defaultContextWindowFor('claude-haiku-5-5')).toBe(1_000_000)
  })

  it('keeps the locally curated list honest against the table', () => {
    // Every declared curated id must be a real row. Without this, the list could
    // name a model the table dropped and the extras check above would still pass
    // (the extras would just be smaller), which is the rot this guards.
    expect(LOCALLY_CURATED_MODEL_IDS.length).toBeGreaterThan(0)
    for (const id of LOCALLY_CURATED_MODEL_IDS) {
      expect(CLAUDE_MODEL_IDS).toContain(id)
      expect(resolveClaudeModel(id).id).toBe(id)
    }
    expect(new Set(LOCALLY_CURATED_MODEL_IDS).size).toBe(LOCALLY_CURATED_MODEL_IDS.length)
    // No curated id may duplicate a transcribed row; declared divergences are the opposite case and must
    // remain in the snapshot so a stale declaration fails. Guarded because the set is empty without it.
    if (hasReference) {
      const snapshotIdSet = new Set((referenceEntries as ReferenceEntry[]).map((entry) => entry.id))
      for (const id of LOCALLY_CURATED_MODEL_IDS) {
        if (SNAPSHOT_AGREES_BUT_CURATED_WINS.some((entry) => entry.id === id)) {
          expect(
            snapshotIdSet.has(id),
            id + ' is declared a snapshot-agrees-but-curated-wins divergence, but this '
              + 'snapshot does not carry it. The declaration is stale: either the row is now'
              + ' fully transcribed (drop the id from the curated list) or delete the entry.',
          ).toBe(true)
          continue
        }
        expect(snapshotIdSet.has(id)).toBe(false)
      }
    }
  })

  // The declaration itself is coverage. Without this, an entry could exempt a row that does not diverge,
  // silently switching off checks that should keep running.
  it('keeps every declared divergence real: the id exists, is curated, and still disagrees', () => {
    expect(new Set(SNAPSHOT_AGREES_BUT_CURATED_WINS.map((entry) => `${entry.id}:${entry.field}`)).size)
      .toBe(SNAPSHOT_AGREES_BUT_CURATED_WINS.length)
    for (const { id, field } of SNAPSHOT_AGREES_BUT_CURATED_WINS) {
      // It only means anything as a CURATED id; a stray entry would exempt a row
      // whose every other field is already checked, hiding coverage.
      expect(LOCALLY_CURATED_MODEL_IDS, id + ' is declared a divergence but is not curated')
        .toContain(id)
      const row = CLAUDE_MODELS.find((model) => model.id === id) as ClaudeModelEntry | undefined
      expect(row, id + ' is declared a divergence but is not a row in CLAUDE_MODELS').toBeDefined()
      // The field is a real one, so a typo cannot quietly exempt nothing.
      expect(Object.keys(row as ClaudeModelEntry)).toContain(field)
    }
    // Without a snapshot there is nothing to disagree with, so the divergence
    // cannot be confirmed — say so rather than let the block read as covered.
    if (!hasReference) {
      console.warn(
        '[claude-model-catalog] no reference snapshot: the ' + SNAPSHOT_AGREES_BUT_CURATED_WINS.length
        + ' declared divergence(s) could NOT be confirmed and were SKIPPED, not passed.',
      )
      return
    }
    for (const { id, field } of SNAPSHOT_AGREES_BUT_CURATED_WINS) {
      const entry = (referenceEntries as ReferenceEntry[]).find((candidate) => candidate.id === id)
      expect(entry, id + ' is declared a divergence but the snapshot does not carry it').toBeDefined()
      const row = CLAUDE_MODELS.find((model) => model.id === id) as ClaudeModelEntry
      // On the exempted field the table must still DISAGREE with the snapshot.
      // If these two ever match, the reason to keep the row has gone: fail here
      // so the entry gets retired instead of quietly becoming a second copy of
      // the rule above.
      const tableValue = (row as unknown as Record<string, unknown>)[field]
      const snapshotValue = field === 'thinkingMode'
        ? referenceThinkingMode(entry as ReferenceEntry)
        : field === 'supportsTemperature'
          ? referenceSupportsTemperature(entry as ReferenceEntry)
        : field === 'canDisableThinking'
          ? referenceCanDisableThinking(entry as ReferenceEntry)
          : undefined
      expect(
        tableValue,
        id + ' no longer diverges from the snapshot on ' + field + ': the table now stores '
          + String(tableValue) + ' and the snapshot says ' + String(snapshotValue)
          + '. Re-check the vendor effort page, then remove the id from the curated list'
          + ' and drop the id from SNAPSHOT_AGREES_BUT_CURATED_WINS.',
      ).not.toBe(snapshotValue)
    }
  })
})

describe('claude model catalog / lookups', () => {
  it('resolves the CURRENT-MODEL template for an unknown id rather than another model\'s capabilities', () => {
    const template = resolveClaudeModel('claude-does-not-exist')
    expect(template).toEqual({
      id: 'claude-does-not-exist',
      name: 'claude-does-not-exist',
      ...CLAUDE_CURRENT_MODEL_CAPABILITIES,
    })
    // The distinction that matters: the template is not the first catalog row.
    expect(template).not.toEqual(CLAUDE_MODELS[0])
  })

  it('gives an unknown id the shape of the CURRENT generation: adaptive, the full ladder, images, 1M/128K', () => {
    // The unknown-id template must use the current-model shape; a claim-nothing stub degrades images,
    // thinking, and context without evidence.
    const unknown = resolveClaudeModel('claude-some-future-release')
    expect(unknown.thinkingMode).toBe('adaptive')
    expect(unknown.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(unknown.supportsImage).toBe(true)
    expect(unknown.contextWindow).toBe(1_000_000)
    expect(unknown.maxTokens).toBe(128_000)
    // The two fields the enumeration does not name are set the SAFE way:
    // omitting a parameter is never an error, sending an unsupported one is.
    expect(unknown.supportsTemperature).toBe(false)
    expect(unknown.canDisableThinking).toBe(false)
    // The prefix binding is what the preserved-thinking prefix check needs.
    expect(unknown.bindsThinkingToPrefix).toBe(true)
  })

  it('hands out a COPY of the template ladder, so a caller cannot mutate it for the next id', () => {
    const first = resolveClaudeModel('claude-future-a')
    // The catalog entry declares the ladder readonly, so the mutation needs an
    // explicit test-only widening. It widens THE ARRAY THE CALLER RECEIVED
    // and nothing else: a copy of that array would push into a throwaway and
    // prove nothing about what the caller can reach.
    const received = first.reasoningEfforts as string[]
    received.push('injected')
    // The caller's own array is the one that changed...
    expect(first.reasoningEfforts).toContain('injected')
    // ...and the template every later id inherits is untouched.
    expect(CLAUDE_CURRENT_MODEL_CAPABILITIES.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(resolveClaudeModel('claude-future-b').reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('resolves the stub only on a miss, and the real row on a hit', () => {
    expect(resolveClaudeModel('claude-opus-5').name).toBe('Claude Opus 5')
    expect(resolveClaudeModel('claude-opus-5-nonexistent').name).toBe('claude-opus-5-nonexistent')
  })

  it('returns the reasoning ladder as a copy, so a caller cannot mutate the frozen table', () => {
    const before = [...resolveClaudeModel('claude-opus-4-7').reasoningEfforts]
    const ladder = claudeReasoningEfforts('claude-opus-4-7')
    expect(ladder).toEqual(before)

    ladder.push('injected')
    ladder[0] = 'injected'
    ladder.reverse()

    // Neither the returned array nor the table moved.
    expect(ladder).not.toEqual(before)
    expect(claudeReasoningEfforts('claude-opus-4-7')).toEqual(before)
    expect([...resolveClaudeModel('claude-opus-4-7').reasoningEfforts]).toEqual(before)
  })

  it('gives every accessor the current-model template for an unknown id', () => {
    const unknown = 'claude-unknown-model'
    expect(defaultContextWindowFor(unknown)).toBe(1_000_000)
    expect(maxOutputTokensFor(unknown)).toBe(128_000)
    expect(claudeModelSupportsImage(unknown)).toBe(true)
    expect(claudeReasoningEfforts(unknown)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(claudeThinkingMode(unknown)).toBe('adaptive')
    expect(claudeModelSupportsTemperature(unknown)).toBe(false)
    expect(claudeModelCanDisableThinking(unknown)).toBe(false)
  })

  it('agrees with resolveClaudeModel for every shipped row, through every accessor', () => {
    for (const model of CLAUDE_MODELS) {
      expect(defaultContextWindowFor(model.id)).toBe(model.contextWindow)
      expect(maxOutputTokensFor(model.id)).toBe(model.maxTokens)
      expect(claudeModelSupportsImage(model.id)).toBe(model.supportsImage)
      expect(claudeReasoningEfforts(model.id)).toEqual([...model.reasoningEfforts])
      expect(claudeThinkingMode(model.id)).toBe(model.thinkingMode)
      expect(claudeModelSupportsTemperature(model.id)).toBe(model.supportsTemperature)
      expect(claudeModelCanDisableThinking(model.id)).toBe(model.canDisableThinking)
    }
  })

  it('honours an explicit catalog, including an empty one', () => {
    const custom: ClaudeModelEntry[] = [{
      id: 'custom-model',
      name: 'Custom',
      contextWindow: 42,
      maxTokens: 7,
      supportsImage: true,
      supportsTemperature: false,
      thinkingMode: 'adaptive',
      reasoningEfforts: ['low', 'max'],
      canDisableThinking: false,
    }]
    expect(resolveClaudeModel('custom-model', custom).name).toBe('Custom')
    expect(defaultContextWindowFor('custom-model', custom)).toBe(42)
    expect(maxOutputTokensFor('custom-model', custom)).toBe(7)
    expect(claudeModelSupportsImage('custom-model', custom)).toBe(true)
    expect(claudeReasoningEfforts('custom-model', custom)).toEqual(['low', 'max'])
    expect(claudeThinkingMode('custom-model', custom)).toBe('adaptive')
    expect(claudeModelSupportsTemperature('custom-model', custom)).toBe(false)
    expect(claudeModelCanDisableThinking('custom-model', custom)).toBe(false)

    // The shipped table is not reachable through a custom catalog, and an empty
    // one degrades to the stub rather than falling back to the shipped rows.
    expect(resolveClaudeModel('claude-opus-5', custom).name).toBe('claude-opus-5')
    expect(resolveClaudeModel('claude-opus-5', []).contextWindow).toBe(1_000_000)
  })

  it('ships a frozen table whose fallback view is the table itself', () => {
    expect(Object.isFrozen(CLAUDE_MODELS)).toBe(true)
    expect(FALLBACK_MODELS).toBe(CLAUDE_MODELS)
  })

  it('offers only ids the table actually carries in the default picker set', () => {
    expect(DEFAULT_VISIBLE_MODEL_IDS.length).toBeGreaterThan(0)
    for (const id of DEFAULT_VISIBLE_MODEL_IDS) {
      expect(CLAUDE_MODEL_IDS).toContain(id)
    }
    expect(new Set(DEFAULT_VISIBLE_MODEL_IDS).size).toBe(DEFAULT_VISIBLE_MODEL_IDS.length)
  })

  it('keeps the shipped client version at or above every model\'s declared floor — the invariant that would have caught the Opus 5.5 bug', () => {
    // Every shipped row's floor must not exceed the shipped default, or the picker offers a model the
    // package cannot call. Assert the constant, not claudeCliVersion(), which pins and env vars can move.
    const floors = CLAUDE_MODELS
      .filter((model) => model.minCliVersion !== undefined)
      .map((model) => ({ id: model.id, floor: model.minCliVersion as string }))

    // Guard the premise: if the table ever loses every floor, this test would
    // pass while checking nothing, and the next model added would be unchecked.
    expect(
      floors.length,
      'no row in CLAUDE_MODELS declares a minCliVersion, so this invariant checks nothing',
    ).toBeGreaterThan(0)

    for (const { id, floor } of floors) {
      expect(
        compareDottedVersions(CLAUDE_CLI_VERSION, floor),
        'CLAUDE_CLI_VERSION is ' + CLAUDE_CLI_VERSION + ' but ' + id + ' requires '
        + floor + ' or newer. Raise CLAUDE_CLI_VERSION in src/host/claude/types.ts to at least '
        + floor + ' — a published @anthropic-ai/claude-code release — or lower ' + id + "'s "
        + 'minCliVersion if the floor itself was recorded wrongly. Shipping the current pair '
        + 'advertises a model that every request for it will refuse with '
        + 'claude_code_version_too_old.',
      ).toBeGreaterThanOrEqual(0)
    }

    // The same statement through the helper the adapter's pre-flight uses, so the
    // two cannot disagree about whether the shipped default clears a floor.
    expect(meetsDottedVersionFloor(CLAUDE_CLI_VERSION, '2.1.280')).toBe(true)

    // And the recorded floor really is the shipped row's own field, reached the
    // way the adapter reaches it.
    expect(claudeMinCliVersionFor('claude-opus-5-5')).toBe('2.1.280')

    // Sonnet 5.5 requires 2.1.284; the shipped default must clear this floor too.
    expect(meetsDottedVersionFloor(CLAUDE_CLI_VERSION, '2.1.284')).toBe(true)

    // Haiku 5.5 requires 2.1.293; a lower shipped default would advertise a model every request must refuse.
    expect(meetsDottedVersionFloor(CLAUDE_CLI_VERSION, '2.1.293')).toBe(true)
  })

  it('refuses locally, naming both versions, when the effective version is lowered below a floor', () => {
    // A version below the floor must be stopped locally rather than sent upstream. The pin is cleared in a finally
    // block so no later test in this file or process inherits it.
    try {
      setClaudeCliVersion('2.1.251')
      expect(claudeCliVersion()).toBe('2.1.251')

      // Below the floor: refused, and the refusal lives on the request path so a
      // model nothing is being asked for is untouched.
      expect(() => assertClaudeCliVersionMeetsFloor('claude-opus-5-5')).toThrow(/claude_code_version_too_old|2.1.280/)

      // At the floor and above it: allowed. 'At the floor' is the boundary a
      // strictly-greater comparison would get wrong.
      for (const version of ['2.1.280', '2.1.283', '2.2.0']) {
        setClaudeCliVersion(version)
        expect(() => assertClaudeCliVersionMeetsFloor('claude-opus-5-5')).not.toThrow()
      }

      // No floor recorded -> nothing to check -> the request is untouched. This is
      // "no known floor", not "no floor".
      setClaudeCliVersion('1.0.0')
      expect(claudeMinCliVersionFor('claude-opus-5')).toBeUndefined()
      expect(() => assertClaudeCliVersionMeetsFloor('claude-opus-5')).not.toThrow()
      expect(() => assertClaudeCliVersionMeetsFloor('claude-does-not-exist')).not.toThrow()
    } finally {
      setClaudeCliVersion(null)
    }
    expect(claudeCliVersion()).toBe(CLAUDE_CLI_VERSION)
  })

  it('compares dotted versions totally, so a malformed claim refuses instead of throwing', () => {
    expect(compareDottedVersions('2.1.283', '2.1.280')).toBeGreaterThan(0)
    expect(compareDottedVersions('2.1.280', '2.1.280')).toBe(0)
    expect(compareDottedVersions('2.1.279', '2.1.280')).toBeLessThan(0)
    // A missing segment is 0, not NaN.
    expect(compareDottedVersions('2.1', '2.1.0')).toBe(0)
    expect(compareDottedVersions('2.0', '2.1.280')).toBeLessThan(0)
    // Numeric, not lexicographic: '2.1.9' is OLDER than '2.1.10'.
    expect(compareDottedVersions('2.1.9', '2.1.10')).toBeLessThan(0)
    // Nothing here may throw, however malformed the input.
    for (const [left, right] of [['', ''], ['abc', '2.1.280'], ['2.x.1', '2.1.280'], ['...', '.'], ['v2.1.283', '2.1.280']]) {
      expect(() => compareDottedVersions(left as string, right as string)).not.toThrow()
    }
    expect(compareDottedVersions('abc', '0.0.0')).toBe(0)
    expect(meetsDottedVersionFloor('2.1.283', undefined)).toBe(true)
    expect(meetsDottedVersionFloor('2.1.283', '')).toBe(true)
    // A claim this line cannot parse is refused against a real floor: the check
    // exists to stop an unknown claim from reaching a server that already refused
    // one, so failing open would defeat it.
    expect(meetsDottedVersionFloor('not-a-version', '2.1.280')).toBe(false)
  })

  it('leads the default picker with the newest flagship', () => {
    // Order is pinned: it controls the first row a new user sees. The untouched-install comparison in
    // `resolveEnabledModelIds` is set-based, so reordering does not change which models are enabled.
    expect(DEFAULT_VISIBLE_MODEL_IDS[0]).toBe('claude-opus-5-6')
    expect(resolveClaudeModel(DEFAULT_VISIBLE_MODEL_IDS[0]).name).toBe('Claude Opus 5.6')
  })
})

describe('claude model catalog / mid-conversation system messages', () => {
  it('names exactly the models the vendor documents as accepting one', () => {
    // Vendor mid-conversation system-message list; mythos-5 is excluded.
    expect([...CLAUDE_MID_CONVERSATION_SYSTEM_MESSAGE_MODEL_IDS].sort()).toEqual([
      'claude-fable-5',
      'claude-fable-5-1',
      'claude-fable-5-2',
      'claude-haiku-5-5',
      'claude-mythos-5-1',
      'claude-mythos-preview',
      'claude-opus-4-8',
      'claude-opus-5',
      'claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5-6',
    ])
  })

  it('excludes Claude Sonnet 5, which the vendor names as NOT supporting the feature', () => {
    // The vendor says it in as many words: "This feature is not available on
    // Claude Sonnet 5. Use the top-level system field there instead."
    expect(CLAUDE_MODELS.some((model) => model.id === 'claude-sonnet-5')).toBe(true)
    expect(claudeSupportsMidConversationSystemMessages('claude-sonnet-5')).toBe(false)
  })

  it('keeps the FOLDED behaviour for every shipped model outside the official list', () => {
    for (const model of CLAUDE_MODELS) {
      const supported = CLAUDE_MID_CONVERSATION_SYSTEM_MESSAGE_MODEL_IDS.includes(model.id)
      expect(claudeSupportsMidConversationSystemMessages(model.id)).toBe(supported)
    }
    // The negative cases named by the vendor's own list.
    expect(claudeSupportsMidConversationSystemMessages('claude-sonnet-4-6')).toBe(false)
    expect(claudeSupportsMidConversationSystemMessages('claude-opus-4-6')).toBe(false)
    expect(claudeSupportsMidConversationSystemMessages('claude-haiku-4-5')).toBe(false)
  })

  it('treats an UNKNOWN id as a current model, so it keeps the message in place', () => {
    // An unknown id inherits the current-generation template, and every
    // current-generation model is on the official list. The check is against
    // the SHIPPED table rather than a caller's catalog on purpose: the live
    // listing names ids this table predates, and those are exactly the
    // "unknown" case.
    expect(claudeSupportsMidConversationSystemMessages('claude-not-here-yet')).toBe(true)
    expect(claudeSupportsMidConversationSystemMessages('vertex_ai/claude-sonnet-4-6')).toBe(true)
  })
})

describe('claude model catalog / Claude 5.6 series', () => {
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6'] as const) {
    it('carries ' + id + ' with transcribed 1M/128K, mid-convo thinking and prefix binding', () => {
      expect(CLAUDE_MODEL_IDS).toContain(id)
      expect(FALLBACK_MODELS.some(model => model.id === id)).toBe(true)
      expect(DEFAULT_VISIBLE_MODEL_IDS).toContain(id)
      expect(defaultContextWindowFor(id)).toBe(1_000_000)
      expect(maxOutputTokensFor(id)).toBe(128_000)
      expect(claudeModelSupportsImage(id)).toBe(true)
      expect(claudeModelSupportsTemperature(id)).toBe(false)
      expect(claudeThinkingMode(id)).toBe('mid-convo')
      expect(claudeReasoningEfforts(id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
      expect(claudeModelCanDisableThinking(id)).toBe(false)
      expect(resolveClaudeModel(id).bindsThinkingToPrefix).toBe(true)
      expect(claudeFastModeFor(id)).toBeNull()
      expect(claudeSupportsMidConversationSystemMessages(id)).toBe(true)
      // No observed upstream version floor; never inferred from the CLI release date.
      expect(claudeMinCliVersionFor(id)).toBeUndefined()
    })
  }

  it('does not leak the 5.6 curated row to unregistered suffixes or point versions', () => {
    for (const id of ['claude-opus-5-6-fast', 'claude-sonnet-5-6:free', 'claude-opus-5-7', 'claude-sonnet-5-60']) {
      expect(resolveClaudeModel(id).name).toBe(id)
      expect(FALLBACK_MODELS.some(model => model.id === id)).toBe(false)
    }
  })
})
