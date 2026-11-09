/** A draft in progress: announced to screen readers, with a bar that holds still under reduced motion. */
export function RunProgress({ prompt }: { prompt: string }) {
  return (
    <div className="planner__card" role="status" aria-label="Drafting your itinerary">
      <p className="planner__prompt">{prompt}</p>
      <p className="planner__state">Drafting your itinerary. This can take a minute.</p>
      <div className="planner__bar" aria-hidden="true">
        <span className="planner__bar-fill" />
      </div>
    </div>
  )
}
