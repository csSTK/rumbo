import './segmented.css'

interface Props<V extends string> {
  /** Accessible name of the group. */
  label: string
  options: { value: V; label: string }[]
  value: V
  onChange: (value: V) => void
}

/** A pill switch between a few options (aria-pressed buttons): Everyone / Mine, Cities / Day by day. */
export function SegmentedToggle<V extends string>({ label, options, value, onChange }: Props<V>) {
  return (
    <div role="group" aria-label={label} className="segmented">
      {options.map((o) => (
        <button key={o.value} type="button" className="segmented__option" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}
