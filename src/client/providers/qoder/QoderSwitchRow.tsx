/** 设置开关行：标题与说明在左、开关在右，整行是一个 label，点文字也能切换。 */
type Props = {
  title: string
  hint?: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}

export function QoderSwitchRow({ title, hint, checked, disabled = false, onChange }: Props): React.JSX.Element {
  return (
    <label className="dsha-pref-row dshq-switch-row" data-disabled={disabled || undefined}>
      <span className="dshq-switch-text">
        <strong>{title}</strong>
        {hint !== undefined && hint !== '' && <span className="dsha-muted">{hint}</span>}
      </span>
      <input
        type="checkbox"
        role="switch"
        className="dshq-switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => { onChange(event.target.checked) }}
      />
    </label>
  )
}
