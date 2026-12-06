// 策略描述符只含纯函数与键排序的规范化 JSON，保证同一内容跨进程得到同一 sha256。

import { createHash } from 'node:crypto'

export const DISPATCH_POLICY_ID = 'dsh-dispatch-ledger'

export const DISPATCH_POLICY_VERSION = 1

export const DISPATCH_POLICY_SHA_PREFIX_LENGTH = 12

export interface DispatchPolicyRoute {
  readonly provider: string
  readonly model: string
}

export interface DispatchPolicyInputs {
  readonly tools?: readonly string[]
  readonly routes?: readonly DispatchPolicyRoute[]
}

export interface DispatchPolicyDescriptor {
  readonly id: string
  readonly version: string
  readonly sha256: string
}

export interface DispatchPromptRefDescriptor {
  readonly ref: string
  readonly sha256: string
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function canonicalPolicyJson(inputs: DispatchPolicyInputs): string {
  const routes = [...(inputs.routes ?? [])]
    .map(route => ({ model: route.model, provider: route.provider }))
    .sort((left, right) => left.provider.localeCompare(right.provider)
      || left.model.localeCompare(right.model))
  const tools = [...(inputs.tools ?? [])].sort()
  return JSON.stringify({
    id: DISPATCH_POLICY_ID,
    routes,
    tools,
    version: DISPATCH_POLICY_VERSION,
  })
}

export function dispatchPolicyDescriptor(inputs: DispatchPolicyInputs): DispatchPolicyDescriptor {
  return {
    id: DISPATCH_POLICY_ID,
    version: String(DISPATCH_POLICY_VERSION),
    sha256: sha256Hex(canonicalPolicyJson(inputs)),
  }
}

export function policyDescriptorsMatch(
  left: DispatchPolicyDescriptor,
  right: DispatchPolicyDescriptor,
): boolean {
  if (left.id !== right.id) return false
  if (left.version !== right.version) return false
  const length = Math.min(
    DISPATCH_POLICY_SHA_PREFIX_LENGTH,
    left.sha256.length,
    right.sha256.length,
  )
  if (length < DISPATCH_POLICY_SHA_PREFIX_LENGTH) return false
  return left.sha256.slice(0, length) === right.sha256.slice(0, length)
}

export function promptRefDescriptor(promptText: string): DispatchPromptRefDescriptor {
  const digest = sha256Hex(promptText)
  return { ref: 'p-' + digest.slice(0, 16), sha256: digest }
}
