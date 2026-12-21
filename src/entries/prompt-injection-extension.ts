/** Retired optional-extension subpath: older installed extension bundles still import it. The main plugin now owns prompt injection, so these exports deliberately have no side effects and never return prompt text. */

export function registerPromptInjectionExtension(_legacyTexts?: unknown): () => void {
  return () => undefined
}

export function promptInjectionExtensionActive(): boolean {
  return false
}

export function setPromptInjectionSettingsReader(_reader?: unknown): () => void {
  return () => undefined
}

export function readPromptInjectionSettings(): { readonly enabled: false } {
  return { enabled: false }
}

export function promptInjectionSectionText(_context?: unknown): string {
  return ''
}

export function promptInjectionBoostSectionText(_context?: unknown): string {
  return ''
}
