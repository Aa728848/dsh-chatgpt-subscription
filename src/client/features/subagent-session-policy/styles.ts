const CSS = `.dshsmp-stack{display:grid;gap:2px;width:100%}.dshsmp-details{display:block;width:100%}.dshsmp-summary{display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none}.dshsmp-summary::-webkit-details-marker{display:none}.dshsmp-editor{display:grid;gap:8px;padding:8px 0 4px}.dshsmp-field{display:grid;gap:4px;font-size:12px}.dshsmp-field select{width:100%;background:var(--ds-color-bg-elevated,#222);color:inherit;border:1px solid var(--ds-color-border,#444);border-radius:6px;padding:5px 8px}.dshsmp-route{display:flex;align-items:center;gap:7px;font-size:12px}.dshsmp-hint{font-size:11px;opacity:.72;line-height:1.45}`

export function installSubagentSessionPolicyStyles(): void {
  const id = 'dsh-subagent-session-policy-styles'
  if (document.getElementById(id) !== null) return
  const style = document.createElement('style')
  style.id = id
  style.textContent = CSS
  document.head.appendChild(style)
}
