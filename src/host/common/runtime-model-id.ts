/** Only RelayOne treats a trailing price multiplier as display metadata. */
export function withoutRelayOnePrice(id: string): string {
  const value = id.trim().toLowerCase()
  const at = value.lastIndexOf('(')
  return at > 0 && value.length - at <= 32 && /^[(]\s*\d+(?:[.]\d+)?\s*x\s*[)]$/.test(value.slice(at))
    ? value.slice(0, at).trimEnd() : value
}

/** Compare exact runtime IDs without modifying the id sent to an adapter. */
export function runtimeModelId(model: string, provider = ''): string {
  const trimmed = provider === 'relayone' ? withoutRelayOnePrice(model) : model.trim().toLowerCase()
  const bare = trimmed.slice(trimmed.lastIndexOf('/') + 1).trim()
  return bare.replace(/\[(?:1m|256k)\]$/i, '')
}
