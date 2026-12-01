/** Deterministic value/UCB route scoring; no hidden model dependency. @module */
import type { ReverseNode, ReverseRouteStat } from './types.ts'

export interface RouteScore {
  readonly island: string
  readonly score: number
  readonly exploration: number
}

function numberAttr(node: ReverseNode, key: string, fallback: number): number {
  const value = node.attrs[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function routeIsland(node: ReverseNode): string {
  if (typeof node.attrs.island === 'string' && node.attrs.island.length > 0) return node.attrs.island
  const text = `${node.key} ${node.label}`.toLowerCase()
  for (const [island, pattern] of [
    ['crypto', /crypto|cipher|encrypt|decrypt|aes|rsa|key/],
    ['protocol', /protocol|packet|socket|http|tls/],
    ['anti-debug', /debug|trace|ptrace|frida/],
    ['packer', /pack|unpack|oep|section/],
    ['JNI', /jni|java_|nativemethod/],
    ['UI', /activity|view|layout|ui/],
    ['dataflow', /dataflow|xref|taint/],
  ] as const) if (pattern.test(text)) return island
  return node.kind === 'Function' || node.kind === 'Segment' ? 'native' : 'general'
}

export function scoreRoute(node: ReverseNode, stat: ReverseRouteStat | undefined, totalAttempts: number): RouteScore {
  const attempts = stat?.attempts ?? 0
  const successes = stat?.successes ?? 0
  const exploration = Math.sqrt(2 * Math.log(totalAttempts + 2) / (attempts + 1))
  const value = numberAttr(node, 'goalProximity', 0.5)
    + numberAttr(node, 'evidenceValue', 0.5)
    + numberAttr(node, 'confidence', 0.25)
    + numberAttr(node, 'novelty', attempts === 0 ? 0.5 : 0)
    + successes * 0.1
    - numberAttr(node, 'cost', 0.1)
    - numberAttr(node, 'risk', 0)
    - numberAttr(node, 'duplication', 0)
  return { island: routeIsland(node), score: value + exploration, exploration }
}
