import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import "./itinerary-skeleton.css";

/** The local store answers within a few milliseconds: show nothing (but keep the height) before this. */
export const SKELETON_DELAY_MS = 150;
const ROWS = 3;

/** Placeholder rows while the itinerary's stays load from the device; one polite loading message for screen readers. */
export function ItinerarySkeleton() {
  const { t } = useTranslation("ui");
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="itinerary-skeleton" data-testid={visible ? "itinerary-skeleton-rows" : undefined}>
      <p className="itinerary-skeleton__label" role="status">{visible ? t("loading") : ""}</p>
      {visible && (
        <>
          <ul className="itinerary-skeleton__rows" aria-hidden="true">
            {Array.from({ length: ROWS }, (_, i) => (
              <li key={i} className="itinerary-skeleton__row" />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
