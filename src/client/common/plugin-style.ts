/** Tags injected stylesheets with this package so the client module system cannot attribute them to a sibling and delete them on reload. The document owns the tag: stale text is refreshed, never removed by a teardown. */
export const PLUGIN_ID = '@eddyskywalker/dsh-chatgpt-subscription'

export function installPluginStyle(name: string, css: string, legacyId?: string): () => void {
  if (typeof document === 'undefined') return () => undefined
  const pluginCss = `${PLUGIN_ID}/${name}`
  let element = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${pluginCss}"]`)
  // A bundle predating the ownership tags injected a plain tag; adopt that element instead of stacking a second copy of the CSS.
  element ??= legacyId === undefined ? null : document.getElementById(legacyId) as HTMLStyleElement | null
  if (element === null) {
    element = document.createElement('style')
    if (legacyId !== undefined) element.id = legacyId
    document.head.appendChild(element)
  }
  element.dataset.plugin = PLUGIN_ID
  element.dataset.pluginCss = pluginCss
  if (element.textContent !== css) element.textContent = css
  return () => undefined
}
