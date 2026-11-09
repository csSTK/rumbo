/** A draft in progress: announced to screen readers, with a bar that holds still under reduced motion. */
export function RunProgress({ prompt, label = 'Drafting your itinerary' }: { prompt: string; label?: string }) {
  return (
    <div className="planner__card" role="status" aria-label={label}>
      {prompt && <p className="planner__prompt">{prompt}</p>}
      <p className="planner__state">{label}. This can take a minute.</p>
      <div className="planner__bar" aria-hidden="true">
        <span className="planner__bar-fill" />
      </div>
    </div>
  )
}
