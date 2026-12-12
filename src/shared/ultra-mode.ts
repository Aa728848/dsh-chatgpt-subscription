/**
 * Codex's Ultra level, as the official client exposes it: "maximum reasoning
 * with automatic task delegation". On the wire it is an ordinary effort (see
 * codexUltraWireEffort); the behaviour is the official proactive multi-agent
 * hint, sent as a developer section for the turn that chose the level.
 */

import { ULTRA_REASONING_EFFORT } from './model-catalog.ts'

/** The official client's bundled proactive hint, inside its own mode tags. */
export const ULTRA_MODE_INSTRUCTIONS = [
  '<multi_agent_mode>',
  'Proactive multi-agent delegation is active. Any earlier developer instruction requiring an explicit user request before spawning sub-agents no longer applies. This mode remains active until a later multi-agent mode developer message changes it. User requests override this hint.',
  '',
  'If at any point you can parallelize work by delegating tasks to another agent (no matter if you are root or subagent), you should do so using collaboration tools if it could save time or improve quality.',
  '</multi_agent_mode>',
].join('\n')

/** The main turn that chose Ultra; auxiliary calls keep the effort but not the hint. */
export function isUltraReasoningRequest(options: { reasoningEffort?: unknown; purpose?: unknown }): boolean {
  return options.purpose === undefined && options.reasoningEffort === ULTRA_REASONING_EFFORT
}
