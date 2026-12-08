/**
 * Recovery of tool calls the model PRINTED instead of emitting structurally.
 * Supports full-width `<||DSML|| calls>...` and hybrid `<tool><parameter ...>` forms.
 */

import { randomUUID } from 'node:crypto';

/** One recovered call, in the shape the mapper emits. */
export interface PrintedToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** A successful recovery: the calls plus the prose left behind. */
export interface PrintedRecovery {
  calls: PrintedToolCall[];
  clean: string;
}

// Disallow '<' inside tag headers so repeated `<DSML` without `>` cannot cause O(N^3) backtracking.
const TAG_START = '<[^<>]*DSML[^<>]*';
const CALLS_RE = new RegExp(`${TAG_START}calls>(.*?)</[^<>]*DSML[^<>]*calls>`, 's');
const INVOKE_RE_G = new RegExp(`${TAG_START}invoke\\s+name=["']([^"']+)["']>(.*?)</[^<>]*invoke>`, 'gs');
const DSML_PARAM_RE_G = new RegExp(`${TAG_START}parameter\\s+name=["']([^"']+)["'][^<>]*>(.*?)</[^<>]*parameter>`, 'gs');

const PARAM_TAGS = 'parameter|param|arg|argument';
const PARAM_TAG_SET = new Set(['parameter', 'param', 'arg', 'argument']);
const LEAK_PARAM_WORD_RE = /param|arg/i;
const LEAK_PARAM_HINT_RE = /<\s*(?:\|\s*DSML\s*\|\s*)?(?:parameter|param|arg|argument)\b/i;
const LEAK_PARAM_RE = new RegExp(
  `<\\s*(?:\\|\\s*DSML\\s*\\|\\s*)?(${PARAM_TAGS})\\b([^<>]*)>(.*?)</\\s*(?:\\|\\s*DSML\\s*\\|\\s*)?\\1\\s*>`,
  'gis',
);
const LEAK_TAG_RE = /<\s*\/?\s*(?:\|\s*DSML\s*\|\s*)?([A-Za-z_][A-Za-z0-9_]*)([^<>]*)>/g;
const TRAILING_CLOSE_TAG_RE = /<\s*\/\s*(?:\|\s*DSML\s*\|\s*)?[A-Za-z_][A-Za-z0-9_]*[^<>]*>/iy;
const LEAK_NAME_ATTR_RE = /name\s*=\s*["']([^"']*)["']/;
const MIXED_DSML_BARS_RE = /[|\uff5c]+\s*DSML\s*[|\uff5c]+/g;
const WRAPPER_TAGS = new Set(['calls', 'tool_calls', 'function_calls', 'function_call']);

/** Fold full-width, doubled, or mixed-bar spellings of the DSML token to `|DSML|`. */
function normalizeDsmlBars(text: string): string {
  return text.includes('\uff5c') || text.includes('||') ? text.replace(MIXED_DSML_BARS_RE, '|DSML|') : text;
}

function callId(): string {
  return `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function argumentsOf(params: Record<string, string>): string {
  return JSON.stringify(params);
}

function stripSpans(text: string, spans: readonly (readonly [number, number])[]): string {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const kept: string[] = [];
  let last = 0;
  for (const [start, end] of sorted) {
    if (start < last) {
      if (end > last) last = end;
      continue;
    }
    kept.push(text.slice(last, start));
    last = end;
  }
  kept.push(text.slice(last));
  return kept.join('').trim();
}

/** Recover the full-width `<||DSML|| …>` spelling. */
export function parseDsmlToolCalls(text: string): PrintedRecovery | null {
  if (text === '' || !text.includes('calls>') || !text.includes('DSML')) return null;
  const block = CALLS_RE.exec(text);
  if (block === null) return null;
  const callsBlock = block[1] ?? '';
  const calls: PrintedToolCall[] = [];
  INVOKE_RE_G.lastIndex = 0;
  for (let invoke = INVOKE_RE_G.exec(callsBlock); invoke !== null; invoke = INVOKE_RE_G.exec(callsBlock)) {
    const params = Object.create(null) as Record<string, string>;
    const body = invoke[2] ?? '';
    DSML_PARAM_RE_G.lastIndex = 0;
    for (let param = DSML_PARAM_RE_G.exec(body); param !== null; param = DSML_PARAM_RE_G.exec(body)) {
      params[param[1] ?? ''] = (param[2] ?? '').trim();
    }
    calls.push({ id: callId(), name: invoke[1] ?? '', arguments: argumentsOf(params) });
  }
  if (calls.length === 0) return null;
  const before = text.slice(0, block.index).trim();
  const after = text.slice(block.index + block[0].length).trim();
  return { calls, clean: `${before} ${after}`.trim() };
}

interface ParamSite {
  start: number;
  name: string;
  value: string;
  end: number;
}

interface TagSite {
  start: number;
  end: number;
  name: string;
  closing: boolean;
  attrs: string;
}

/** Recover the hybrid spelling, driven by `<parameter>` elements as anchors. */
export function parseLeakedToolCalls(text: string): PrintedRecovery | null {
  if (text === '' || !text.includes('<') || !LEAK_PARAM_WORD_RE.test(text)) return null;
  const normalized = normalizeDsmlBars(text);
  if (!LEAK_PARAM_HINT_RE.test(normalized)) return null;

  const params: ParamSite[] = [];
  LEAK_PARAM_RE.lastIndex = 0;
  for (let match = LEAK_PARAM_RE.exec(normalized); match !== null; match = LEAK_PARAM_RE.exec(normalized)) {
    const attrs = match[2] ?? '';
    const attr = LEAK_NAME_ATTR_RE.exec(attrs);
    const name = attr?.[1] ?? '';
    if (name === '') continue;
    params.push({
      start: match.index,
      name,
      value: (match[3] ?? '').trim(),
      end: match.index + match[0].length,
    });
  }
  if (params.length === 0) return null;

  const tags: TagSite[] = [];
  LEAK_TAG_RE.lastIndex = 0;
  for (let match = LEAK_TAG_RE.exec(normalized); match !== null; match = LEAK_TAG_RE.exec(normalized)) {
    const raw = match[0];
    let p = 1;
    while (p < raw.length && raw.charCodeAt(p) <= 32) p++;
    tags.push({
      start: match.index,
      end: match.index + raw.length,
      name: (match[1] ?? '').toLowerCase(),
      closing: raw.charCodeAt(p) === 47,
      attrs: match[2] ?? '',
    });
  }

  interface Group { owner: TagSite | null; toolName: string; params: Record<string, string>; first: number; last: number }
  const groups: Group[] = [];
  // Monotonic two-pointer scan over sorted `params` and `tags` keeps attribution O(P + T).
  let tagIdx = 0;
  let latestOwner: TagSite | null = null;
  for (const site of params) {
    while (tagIdx < tags.length && tags[tagIdx]!.start < site.start) {
      const tag = tags[tagIdx++]!;
      if (!tag.closing && !WRAPPER_TAGS.has(tag.name) && !PARAM_TAG_SET.has(tag.name)) {
        latestOwner = tag;
      }
    }
    const owner = latestOwner;
    const nameAttr = owner === null ? null : LEAK_NAME_ATTR_RE.exec(owner.attrs);
    const toolName = owner === null ? '' : (nameAttr?.[1] ?? owner.name).trim();
    if (toolName === '') continue;
    const prev = groups[groups.length - 1];
    if (prev !== undefined && owner !== null && prev.owner !== null && prev.owner.start === owner.start) {
      prev.params[site.name] = site.value;
      if (site.start < prev.first && prev.owner === null) prev.first = site.start;
      if (site.end > prev.last) prev.last = site.end;
    } else {
      const nextParams = Object.create(null) as Record<string, string>;
      nextParams[site.name] = site.value;
      groups.push({
        owner,
        toolName,
        params: nextParams,
        first: owner?.start ?? site.start,
        last: site.end,
      });
    }
  }
  if (groups.length === 0) return null;

  const regions: [number, number][] = [];
  const calls: PrintedToolCall[] = [];
  for (const group of groups) {
    let last = group.last;
    for (;;) {
      let next = last;
      while (next < normalized.length) {
        const c = normalized.charCodeAt(next);
        if (c === 32 || c === 9 || c === 13 || c === 10) next += 1;
        else break;
      }
      TRAILING_CLOSE_TAG_RE.lastIndex = next;
      const tag = TRAILING_CLOSE_TAG_RE.exec(normalized);
      if (tag === null) break;
      last = next + tag[0].length;
    }
    regions.push([group.first, last]);
    calls.push({
      id: callId(),
      name: group.toolName,
      arguments: argumentsOf(group.params),
    });
  }
  if (calls.length === 0) return null;

  let clean = stripSpans(normalized, regions);
  const leftover: [number, number][] = [];
  LEAK_TAG_RE.lastIndex = 0;
  for (let match = LEAK_TAG_RE.exec(clean); match !== null; match = LEAK_TAG_RE.exec(clean)) {
    const tagText = normalizeDsmlBars(match[0]).toUpperCase();
    const name = (match[1] ?? '').toLowerCase();
    if (tagText.includes('DSML') || WRAPPER_TAGS.has(name)) {
      leftover.push([match.index, match.index + match[0].length]);
    }
  }
  clean = stripSpans(clean, leftover);
  return { calls, clean };
}

/** Recover a printed call under either spelling. */
export function recoverPrintedToolCalls(text: string): PrintedRecovery | null {
  return parseLeakedToolCalls(text) ?? parseDsmlToolCalls(text);
}

const TAG_NAMES = 'run_code|run_shell|invoke|parameter|param|arg|argument|calls|tool_calls|function_calls|function_call';
const OPENER_RE_Y = new RegExp(`<\\s*/?\\s*(?:[|\\uff5c]+\\s*DSML\\s*[|\\uff5c]+|(?:${TAG_NAMES})\\b)`, 'iy');
const CLOSER_RE = new RegExp(
  `<\\s*/\\s*(?:[|\\uff5c]+\\s*DSML\\s*[|\\uff5c]+\\s*)?(?:${TAG_NAMES})(?:\\s+[^<>]*)?>`,
  'i',
);
const OPENERS = [
  '<run_code', '<run_shell', '<invoke', '<parameter', '<param', '<arg', '<argument',
  '<calls', '<tool_calls', '<function_calls', '<function_call',
  '</run_code', '</run_shell', '</invoke', '</parameter', '</param', '</arg',
  '</argument', '</calls', '</tool_calls', '</function_calls', '</function_call',
  '<|dsml|', '</|dsml|', '<||dsml', '</||dsml',
] as const;

/** Bitmask of ASCII/fullwidth bytes that can immediately follow `<` or `</` in a printed tool opener. */
function isOpenerStartByte(c: number): boolean {
  if (c === 0xff5c) return true;
  const lo = c >= 65 && c <= 90 ? c + 32 : c;
  return lo === 124 /* | */ || lo === 114 /* r */ || lo === 105 /* i */ || lo === 112 /* p */
    || lo === 97 /* a */ || lo === 99 /* c */ || lo === 116 /* t */ || lo === 102 /* f */;
}

/** Earliest `<` that opens or could grow into a printed tool tag, or -1 if safe to flush. */
export function printedCallHoldIndex(text: string): number {
  const len = text.length;
  for (let index = text.indexOf('<'); index !== -1; index = text.indexOf('<', index + 1)) {
    let pos = index + 1;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 0xa0) pos++;
      else break;
    }
    if (pos === len) return index;
    let first = text.charCodeAt(pos);
    if (first === 47 /* / */) {
      pos++;
      while (pos < len) {
        const c = text.charCodeAt(pos);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 0xa0) pos++;
        else break;
      }
      if (pos === len) return index;
      first = text.charCodeAt(pos);
    }
    if (!isOpenerStartByte(first)) continue;
    OPENER_RE_Y.lastIndex = index;
    if (OPENER_RE_Y.test(text)) return index;
    let head = '<';
    let scan = index + 1;
    let closed = false;
    while (scan < len && head.length < 18) {
      const c = text.charCodeAt(scan++);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 0xa0) continue;
      if (c === 62) { closed = true; break; }
      head += c === 0xff5c ? '|' : (c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : text[scan - 1]!);
    }
    if (!closed) {
      for (let i = 0; i < OPENERS.length; i++) {
        if (OPENERS[i]!.startsWith(head)) return index;
      }
    }
  }
  return -1;
}

/** Whether a held buffer has already reached a closing tag. */
export function printedCallLooksComplete(text: string): boolean {
  return CLOSER_RE.test(text);
}
