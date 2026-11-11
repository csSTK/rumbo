import { useDays } from "./hooks";
import { projectPoints, type LngLat } from "./routeProjection";
import "./route-preview.css";

const W = 320;
const H = 160;
const PAD = 24;

/** Pure drawing: a decorative SVG of the route, no map tiles, so it works offline. */
export function RoutePreviewView({ coordinates }: { coordinates: LngLat[] }) {
  if (coordinates.length < 2) {
    return (
      <div className="route-preview route-preview--empty" aria-hidden="true">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice" focusable="false">
          <rect className="route-preview__land" width={W} height={H} />
          <path className="route-preview__hint" d={`M${PAD} ${H - PAD} Q${W / 2} ${PAD} ${W - PAD} ${H - PAD}`} />
        </svg>
      </div>
    );
  }
  const pts = projectPoints(coordinates, { width: W, height: H, padding: PAD });
  const first = pts[0];
  const last = pts[pts.length - 1];
  return (
    <div className="route-preview" aria-hidden="true">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice" focusable="false">
        <rect className="route-preview__land" width={W} height={H} />
        <polyline className="route-preview__line" points={pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")} />
        <circle className="route-preview__start" cx={first[0]} cy={first[1]} r={5} />
        <circle className="route-preview__end" cx={last[0]} cy={last[1]} r={6} />
      </svg>
    </div>
  );
}

/** A trip's stops (day, then position) as a route sketch, read from the local store. */
export function RoutePreview({ tripId }: { tripId: string }) {
  const days = useDays(tripId);
  const coordinates: LngLat[] = (days ?? []).flatMap((d) =>
    d.stops.map((s): LngLat => [s.place.longitude, s.place.latitude]),
  );
  return <RoutePreviewView coordinates={coordinates} />;
}
