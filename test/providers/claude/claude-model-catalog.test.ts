/**
 * Fidelity lock for the Claude capability table.
 *
 * WHAT THIS FILE PROVES, AND WHAT IT DOES NOT.
 *
 * It proves exactly one thing: that `CLAUDE_MODELS` is a faithful
 * transcription of the reference snapshot at
 * `<checkout>/node_modules/.pnpm/node_modules/@earendil-works/pi-ai/dist/providers/data/anthropic.json`,
 * field by field and row by row, with the reference's own resolution rules
 * re-implemented here from its source. If someone edits a number in the table,
 * or the snapshot moves under it, a test fails.
 *
 * It does NOT prove that the Anthropic server serves any of these models, nor
 * that this account is entitled to them, nor that the transcribed window and
 * output cap are what the server will grant. The snapshot is a third-party
 * artifact; the authority is the server's own `GET /v1/models` read through
 * the account's credential. A green run here is evidence about *this file's
 * relationship to that snapshot*, and nothing else.
 *
 * WHAT CHANGED WHEN THE SNAPSHOT MOVED.
 *
 * The shipped table may carry rows the snapshot predates or no longer carries —
 * today `claude-sonnet-4-5` and its dated alias. It also keeps adaptive thinking
 * for `claude-fable-5-2`, `claude-opus-5-5` and `claude-haiku-5-5` where the
 * snapshot's mid-convo form would outrank a MEDIUM default. Making the lock
 * "at least these rows" would have been the cheap fix and it would have been a
 * lie: a table
 * that had silently dropped a transcribed row, or replaced one with an invented
 * row that merely fits the shape, would still pass. So the lock is split into three assertions that
 * together still fail on every drift the old id-equality caught:
 *
 * 1. every reference entry still gets its field-by-field comparison, including a
 *    guard that two reference entries the catalog transcribes identically cannot
 *    be served by one row;
 * 2. the snapshot's ids must appear in the catalog's ids in the SAME RELATIVE
 *    ORDER — as a subsequence, not as a prefix plus a suffix;
 * 3. every id the snapshot does not carry must be declared on
 *    {@link LOCALLY_CURATED_MODEL_IDS}, and that list must be EXACTLY the extras,
 *    so an invented or typo'd id cannot slip in and a stale list cannot rot.
 *
 * The curated rows are the one part of the table this file cannot check against
 * the snapshot, so they are checked against their own documented values instead,
 * and the list is a deliberate, reviewable act rather than an escape hatch.
 *
 * The reference snapshot is a local artifact and may be absent on another
 * machine. When it is missing, the fidelity assertions are SKIPPED and say so in
 * their own test name — never quietly turned into a pass. Set
 * `DSH_CLAUDE_REFERENCE_ROOT` to a checkout of the harness to run them.
 *
 * Assertions 1 and 2 are snapshot-only and are gated as whole tests. Assertion 3
 * is the one that survives without it, and in weakened form: with no baseline to
 * be "extra" TO, all it can still say is that each declared curated id names a
 * real row. Everything snapshot-reading inside the always-running tests is gated
 * at the point of use, because an ungated read does not fail to check anything —
 * it FAILS. That is how this file broke CI on a machine with no harness checkout
 * while passing on the author's, where the snapshot exists.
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

/**
 * Where the reference snapshot lives.
 *
 * The harness checkout is not part of this repository, so the location is
 * configurable rather than hard-coded to one developer's profile. The default
 * mirrors how the harness is laid out on a machine that has it installed.
 */
const REFERENCE_ROOT = process.env.DSH_CLAUDE_REFERENCE_ROOT
  ?? path.join(os.homedir(), 'Documents', 'deepseek-harness')

const REFERENCE_CATALOG_PATH = path.join(
  REFERENCE_ROOT,
  'node_modules', '.pnpm', 'node_modules', '@earendil-works', 'pi-ai',
  'dist', 'providers', 'data', 'anthropic.json',
)

/** The snapshot's own key for the Anthropic Messages entries. */
const REFERENCE_KEY = 'anthropic-messages'

/**
 * The number of entries the snapshot is expected to carry.
 *
 * A tripwire, not a source of truth: it names the count this table was last
 * transcribed against, so a snapshot that has grown or shrunk trips the
 * fidelity lock instead of being silently accepted. It is deliberately NOT read
 * back out of the snapshot, because a constant that recomputes itself asserts
 * nothing. The assertions below compare it BOTH ways — against the snapshot and
 * against the table — so bumping it is a deliberate edit that has to agree with
 * both.
 *
 * 16 as of pi-ai 1.8.0. That snapshot added `claude-fable-5-2` and dropped the
 * two `claude-sonnet-4-5` aliases. Fable 5.2 is field-checked like any other
 * snapshot row, except for its declared thinking-mode and temperature divergences.
 */
const REFERENCE_ENTRY_COUNT = 16

/**
 * Catalog rows the snapshot predates, no longer carries, or that keep a documented
 * field divergence, newest first.
 *
 * Every id here is a row this file CANNOT check verbatim against the snapshot,
 * and each one has to be justified on its own before it is added: the snapshot is
 * the only independent witness the transcribed rows have, and this list is the
 * narrow, explicit hole in that coverage. It is deliberately NOT "whatever the
 * table happens to contain" — the assertions below derive the extras FROM the
 * table and require them to equal this list's non-snapshot subset exactly, so a
 * new row fails here until someone writes its id down, and a stale entry fails
 * too.
 *
 * `claude-fable-5-2`, `claude-opus-5-5` and `claude-haiku-5-5` are carried by
 * newer snapshots, so their rows sit in the snapshot's own positions and are
 * field-checked like any other, with ONLY the declared exceptions in
 * `SNAPSHOT_AGREES_BUT_CURATED_WINS` below. Keeping them on this list is what
 * makes those exceptions visible and lets a stale declaration fail loudly. The
 * two `claude-sonnet-4-5` aliases are kept because the table still serves them
 * even though pi-ai 1.8.0 no longer carries them.
 *
 * `claude-haiku-5-5` also documents `canDisableThinking` as true: the vendor
 * accepts `thinking: { type: 'disabled' }` at low/medium/high effort (including
 * the server default `medium`) and refuses it only at xhigh/max. pi-ai 1.1.0
 * disagreed with that row through `off: null`; pi-ai 1.3.0 omits `off`, so the
 * snapshot now agrees and no exception remains for this field.
 *
 * The deliberate exceptions are explained where they are declared, below.
 */
const LOCALLY_CURATED_MODEL_IDS: readonly string[] = [
  'claude-fable-5-2',
  'claude-haiku-5-5',
  'claude-opus-5-5',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
]

/**
 * Curated rows a NEWER snapshot happens to carry, and the fields on each that
 * the curated row deliberately does NOT transcribe.
 *
 * The snapshot is a version-specific local artifact, not a dependency, so this
 * table must not rot when a harness upgrade makes the file grow. When a snapshot
 * DOES carry a curated id, the row stops being an unverified hole in the fidelity
 * lock and every field becomes checkable against an independent witness — with
 * only the exceptions recorded here:
 *
 * - `claude-fable-5-2` / `claude-opus-5-5` / `claude-haiku-5-5` - `thinkingMode`.
 *   Newer pi-ai flags all three `supportsMidConvoEffort`, which
 *   `referenceThinkingMode` reads as 'mid-convo'. That form sends
 *   `output_config = { effort: <named> ?? 'high' }`, so it would FORCE high
 *   whenever the caller names no effort, while the vendor documents these models'
 *   default effort as MEDIUM. Transcribing it would silently outrank the user
 *   and think — and bill — harder than they asked, which is the precise failure
 *   the curated 'adaptive' rows (with `bindsThinkingToPrefix: true`) exist to
 *   prevent.
 *
 * `claude-haiku-5-5` no longer needs a `canDisableThinking` exception: pi-ai
 * 1.3.0 removed the old `off: null` marker, so `referenceCanDisableThinking`
 * returns true just like the curated row.
 *
 * - `claude-fable-5-2` - `supportsTemperature`. The table follows the vendor's
 *   always-on thinking rule and refuses a non-default temperature; pi-ai omits
 *   the flag, and its default means true. The snapshot is not used to override
 *   that documented refusal.
 *
 * Before removing an entry here, re-check the vendor's extended-thinking effort
 * page for the model's documented DEFAULT effort (`high` is the only value for
 * which the forced `mid-convo` form is safe) and disabled-thinking rules.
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

/** Read the snapshot, or null when this machine does not have it. */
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

/**
 * The fidelity assertions run only against the real snapshot.
 *
 * `skipIf` keeps the distinction visible in the reporter: an absent snapshot
 * shows up as a skip, so a machine without the harness cannot report a green
 * "the transcription matches" it never actually checked.
 */
const itWithReference = it.skipIf(!hasReference)

// ---------------------------------------------------------------------------
// The reference's own rules, re-implemented from its source
// ---------------------------------------------------------------------------

/** Level order, from dist/models.js:550 in the reference. */
const EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * Levels a reference entry exposes.
 *
 * Transcribed from `getSupportedThinkingLevels` (dist/models.js:550-562):
 * a model that does not reason has only `off`; a level mapped to `null` is
 * removed; `xhigh` and `max@ exist only when the map names them.
 */
function referenceLevels(entry: ReferenceEntry): string[] {
  if (entry.reasoning !== true) return ['off']
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = entry.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

/**
 * Wire value one level maps to.
 *
 * Transcribed from `mapThinkingLevelToEffort`
 * (dist/api/anthropic-messages.js:638-653): a string in the map is sent
 * verbatim, otherwise the level collapses onto low/medium/high with `high` as
 * the catch-all. `off` is not an effort level and never reaches this function.
 */
function referenceEffort(entry: ReferenceEntry, level: string): string {
  const mapped = entry.thinkingLevelMap?.[level]
  if (typeof mapped === 'string') return mapped
  if (level === 'minimal' || level === 'low') return 'low'
  if (level === 'medium') return 'medium'
  return 'high'
}

/**
 * The ladder this line stores: wire values, de-duplicated, in escalating order.
 *
 * The de-duplication is this line's own documented choice — `minimal` and `low`
 * both send `low`, and exposing both would advertise a distinction the model
 * cannot make.
 */
function referenceLadder(entry: ReferenceEntry): string[] {
  return [...new Set(referenceLevels(entry).filter((level) => level !== 'off').map((level) => referenceEffort(entry, level)))]
}

/**
 * Thinking form, from dist/api/anthropic-messages.js:842-874.
 *
 * The guards are read IN SOURCE ORDER, because that order is load-bearing:
 *
 * 1. line 842 `supportsMidConvoEffort === true` -> 'mid-convo'. Checked first and
 *    unconditionally, so it outranks both the adaptive flag and "thinking off".
 *    It sends `block_binding: { prefix_mismatch_behavior: 'drop_block' }` plus
 *    `output_config`; the reference comments that omitting this is what turns a
 *    prefix mismatch into a persistent 400.
 * 2. line 855 `forceAdaptiveThinking === true` -> 'adaptive'.
 * 3. line 863 otherwise -> 'budget', the reference's own "Budget-based thinking
 *    for older models".
 * 4. a model that does not reason -> 'none'.
 *
 * Collapsing 1 and 2 is the mistake this function exists to prevent: it would
 * make the fidelity lock agree with a table that had lost a wire requirement.
 */
function referenceThinkingMode(entry: ReferenceEntry): ClaudeModelEntry['thinkingMode'] {
  if (entry.reasoning !== true) return 'none'
  if (entry.compat?.supportsMidConvoEffort === true) return 'mid-convo'
  return entry.compat?.forceAdaptiveThinking === true ? 'adaptive' : 'budget'
}

/** Temperature support, from dist/api/anthropic-messages.js:126: absent means true. */
function referenceSupportsTemperature(entry: ReferenceEntry): boolean {
  return entry.compat?.supportsTemperature ?? true
}

/** `{ type: 'disabled' }` is only sent when the map does not forbid it (line 871). */
function referenceCanDisableThinking(entry: ReferenceEntry): boolean {
  return entry.thinkingLevelMap?.off !== null
}

// ---------------------------------------------------------------------------
// Snapshot presence
// ---------------------------------------------------------------------------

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
    // The shape of the shipped table is checkable with or without the snapshot,
    // so it is asserted unconditionally, in BOTH directions: the extras must be
    // exactly the declared curated ids. The upper half is what catches an
    // invented or typo'd id — before the curated list existed, the row count
    // alone did that, and a count that is merely "at least 14" would not.
    // No duplicate ids, curated ids included: two rows for one id would make
    // every lookup below silently depend on which row came first. This holds on
    // every machine, so it is asserted unconditionally.
    expect(new Set(CLAUDE_MODEL_IDS).size).toBe(CLAUDE_MODEL_IDS.length)

    // "Extra" is only a MEANINGFUL word next to the snapshot. Without it there is
    // no baseline to be extra TO: `referenceEntries ?? []` would make every one of
    // the transcribed rows look unaccounted for and fail the check below, which is
    // exactly what this file did on CI — where the harness checkout that carries
    // the snapshot does not exist — while passing locally, where it does. The
    // snapshotless machine keeps the subset of these checks that still mean
    // something (see the `else` branch); it does not get to pretend it verified
    // anything about the extras.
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
          // Curated on purpose against a snapshot that does carry it: the row is
          // still checked field by field below, and the one field the table keeps
          // is named in SNAPSHOT_AGREES_BUT_CURATED_WINS. The assertion below is
          // what eventually retires such an id, so it is bypassed here ONLY
          // because the divergence is declared — and the bottom of this file
          // asserts the declaration against the snapshot itself.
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

// ---------------------------------------------------------------------------
// Fidelity: every field of every row
// ---------------------------------------------------------------------------

describe('claude model catalog / transcription fidelity', () => {
  // `itWithReference`, because every assertion below reads the snapshot: with no
  // snapshot this test dereferenced null and failed, which is how it broke CI.
  // A SKIPPED line is the honest report here — this claim cannot be checked
  // without the reference, and a machine that lacks it must not read as a pass.
  //
  // The checks in this describe block that do NOT need the snapshot are plain
  // `it`s and gate their own snapshot reads with `hasReference`.
  itWithReference(
    'matches the reference snapshot field by field — this proves the TRANSCRIPTION is faithful, NOT that the server serves these models',
    () => {
      const entries = referenceEntries as ReferenceEntry[]
      expect(entries).toHaveLength(REFERENCE_ENTRY_COUNT)

      // The snapshot's ids must appear in the table in the SAME RELATIVE ORDER.
      //
      // Subsequence, not `toEqual`: the table may append rows the snapshot
      // predates, and it may insert them anywhere, because a curated row has no
      // position in a snapshot that never carried it. What is still forbidden is
      // everything id-equality was really protecting against — a dropped or
      // substituted transcribed id, or the transcribed rows reordered among
      // themselves. A run that matches releases plus one interpolation does not
      // match every snapshot id.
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
      // pi-ai 1.8.0 dropped the old Sonnet 4.5 aliases but carries both Fable 5
      // forms, whose thinking forms differ for the same family.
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
    // The snapshot's 16 entries all reason, so 'none' has no row to demonstrate
    // it; the stub below covers that branch instead.
    expect(modes).not.toContain('none')
  })

  // Both directions of the mid-convo classification, and the reason this test
  // exists at all: it is the second half that keeps a NEW row from being dropped
  // into the forced-high bucket without anyone deciding to.
  it('keeps mid-convo to the models whose documented default effort is high', () => {
    const midConvo = CLAUDE_MODELS.filter((model) => model.thinkingMode === 'mid-convo')
    const midConvoIds = midConvo.map((model) => model.id).sort()

    // The exact set, not just a lower bound. 'mid-convo' is not a label for "the
    // model reasons adaptively"; it is a wire requirement that ALSO forces
    // `output_config = { effort: 'high' }` whenever the caller names no effort.
    // That override is correct exactly when the vendor documents `high` as the
    // model's own default, and it silently outranks the user when it does not.
    // So the ids are pinned here: adding a third one is a deliberate edit to this
    // list plus a check of that model's documented default effort, not a
    // one-word change in the catalog.
    // Sonnet 5.5 is the curated member: its documented default effort is high.
    expect(midConvoIds).toEqual(['claude-fable-5-1', 'claude-opus-5', 'claude-sonnet-5-5'])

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
      // The snapshot flags three rows the table does NOT follow:
      // `claude-fable-5-2`, `claude-opus-5-5` and `claude-haiku-5-5`. All are
      // curated 'adaptive' rows because the
      // forced-high mid-convo form would outrank their vendor-documented MEDIUM
      // default (see SNAPSHOT_AGREES_BUT_CURATED_WINS). Excluded here by that
      // declaration, so the guard still catches any unexpected managed-effort model.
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
    // Both managed-effort entries ALSO set forceAdaptiveThinking, and that
    // overlap is precisely why the collapsed two-branch rule is a silent bug
    // rather than a loud one: such a model is still classified 'adaptive', so it
    // looks right, while the request loses `block_binding` and the forced
    // `output_config.effort`. Assert the overlap so this stays visible, and
    // assert the two rules actually disagree on these rows.
    expect(managed.every((entry) => entry.compat?.forceAdaptiveThinking === true)).toBe(true)
    for (const entry of managed) {
      const collapsed = entry.compat?.forceAdaptiveThinking === true ? 'adaptive' : 'budget'
      expect(collapsed).not.toBe('mid-convo')
    }
  })
})

// ---------------------------------------------------------------------------
// Locally curated rows — checked against their documented values, not a snapshot
// ---------------------------------------------------------------------------

describe('claude model catalog / locally curated rows', () => {
  // Why this block exists rather than "the snapshot covers it": it does not. A
  // curated row's values are the one part of the table no independent artifact
  // in this checkout can contradict, so the assertions below ARE the coverage,
  // and they are written from the vendor's published documentation for the
  // model. Anything asserted here that is not in that documentation is marked as
  // an inference in the comment above it.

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
    // THE REPORTED BUG: the live listing named claude-sonnet-5-5, the table did
    // not, so it resolved to the conservative stub — no effort ladder ("this
    // model accepts no thinking level" on the card), no images, a 200K window,
    // and a temperature the model refuses.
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
    // No curated id may secretly duplicate a transcribed row: the snapshot is the
    // stronger source, so such a row should just be checked like every other one.
    // Guarded — without the snapshot this set is empty and the loop would pass
    // while asserting nothing about duplication.
    //
    // A declared divergence is not that: its row is still transcribed and checked
    // field by field, on the ONE field named in SNAPSHOT_AGREES_BUT_CURATED_WINS.
    // So those ids are required to BE in the snapshot — the opposite direction —
    // which is what makes a stale declaration fail here instead of hiding.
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

  // The declaration itself is coverage. Without this, an entry could sit in
  // SNAPSHOT_AGREES_BUT_CURATED_WINS exempting a row that no longer diverges,
  // silently switching off checks that were supposed to keep running.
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

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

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
    // THE OLD BEHAVIOUR WAS A CLAIM-NOTHING STUB: no images, no thinking form,
    // an empty ladder and a 200K window. Every one of those is a claim about
    // a model nobody described, and every one of them makes the request
    // WORSE: a picture the model could read becomes a placeholder, the
    // request sends no thinking field at all, and the conversation is
    // compacted five times earlier than it has to be.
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
    // THE REGRESSION LOCK FOR THIS WHOLE BUG.
    //
    // Upstream refuses a request whose reported client version is below the
    // model's own floor. The reported version is CLAUDE_CLI_VERSION (or a pin, or
    // DSH_CLAUDE_CLI_VERSION) and the floors are the catalog's minCliVersion
    // values, so a default BELOW a floor a shipped row declares is a model this
    // package offers in its own picker and then cannot call at all. That is what
    // shipped: a 2.1.251 default beside claude-opus-5-5's 2.1.280 floor, for the
    // very model the default picker leads with.
    //
    // Written over EVERY row rather than over the one known floor, because the
    // failure this guards against is a FUTURE row arriving with a higher floor
    // and nobody raising the default to match. Asserted against the shipped
    // constant and not against claudeCliVersion(), which a pin or an environment
    // variable can move — the default is the thing that ships to everyone.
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

    // Not a recorded floor but the release that first shipped Claude Sonnet 5.5.
    // Upstream gated Opus 5.5 on exactly its own first release, so a default
    // below this one cannot be relied on to reach Sonnet 5.5.
    expect(meetsDottedVersionFloor(CLAUDE_CLI_VERSION, '2.1.284')).toBe(true)

    // And the same statement for Claude Haiku 5.5, added in Claude Code 2.1.293.
    // This one is NOT hypothetical: when that row was added, npm's `stable`
    // dist-tag still read 2.1.285 — the value this constant had been sitting on
    // — while `latest` was already 2.1.293. A default left at `stable` advertises
    // a Haiku that every request for it would be refused for.
    expect(meetsDottedVersionFloor(CLAUDE_CLI_VERSION, '2.1.293')).toBe(true)
  })

  it('refuses locally, naming both versions, when the effective version is lowered below a floor', () => {
    // The pre-flight half of the same invariant: a version that IS too low must
    // be stopped here rather than sent and refused upstream. The pin is used to
    // simulate it, and cleared in a finally block so no later test in this file —
    // or in any other file sharing this process — inherits a lowered version.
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
    // Order, not just membership: this list is what a fresh install starts
    // ticked, and it is also the value an install is compared against to decide
    // whether its stored list was ever edited (see `resolveEnabledModelIds` in
    // the adapter and the routes. That comparison is set-based, so reordering
    // here does not change which models an untouched install enables — but it
    // does change the first row a new user sees, which is why it is pinned.
    expect(DEFAULT_VISIBLE_MODEL_IDS[0]).toBe('claude-opus-5-5')
    expect(resolveClaudeModel(DEFAULT_VISIBLE_MODEL_IDS[0]).name).toBe('Claude Opus 5.5')
  })
})

// ---------------------------------------------------------------------------
// Mid-conversation system messages
// ---------------------------------------------------------------------------

describe('claude model catalog / mid-conversation system messages', () => {
  it('names exactly the models the vendor documents as accepting one', () => {
    // TRANSCRIBED from the vendor's own "Mid-conversation system messages and
    // tool changes" page, with mythos-5 removed by the newer 2.1.330 binary capability catalog.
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
      'claude-sonnet-5-5',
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
