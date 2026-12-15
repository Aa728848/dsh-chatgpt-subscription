import React from 'react'

export interface ProtocolSelectOption { value: string; label: string }

export interface LineProtocolSectionProps {
  heading: string
  label: string
  hint: string
  autoLabel: string
  value: string
  options: readonly ProtocolSelectOption[]
  disabled?: boolean
  onChange(value: string): void
}

/** One line-level protocol row inside the shared settings card language. */
export function LineProtocolSection({ heading, label, hint, autoLabel, value, options, disabled = false, onChange }: LineProtocolSectionProps): React.JSX.Element {
  return <section className="dsha-group">
    <div className="dsha-grouphead"><h3>{heading}</h3></div>
    <div className="dsha-pref-row">
      <div><strong>{label}</strong><p className="dsha-muted">{hint}</p></div>
      <select className="dsha-select" aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
        <option value="auto">{autoLabel}</option>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </div>
  </section>
}

export interface AccountProtocolSelectProps {
  lineLabel: string
  accountLabel: string
  inheritLabel: string
  autoLabel: string
  value: string
  options: readonly ProtocolSelectOption[]
  disabled?: boolean
  onChange(value: string): void
}

/** Compact per-account override rendered inside AccountPoolSection's details row. */
export function AccountProtocolSelect({ lineLabel, accountLabel, inheritLabel, autoLabel, value, options, disabled = false, onChange }: AccountProtocolSelectProps): React.JSX.Element {
  return <label className="dsha-account-protocol">
    <span>{lineLabel}</span>
    <select className="dsha-select" aria-label={`${lineLabel} · ${accountLabel}`} value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
      <option value="inherit">{inheritLabel}</option>
      <option value="auto">{autoLabel}</option>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>
}
