import { useId } from "react";
import { useTranslation } from "react-i18next";

/**
 * Card above the days of a planned trip without stays: why there is no city view yet and the way to it.
 * Only dated trips fill their existing days (`planStayFill`), so the text says so. Opening saves nothing.
 */
export function RouteHint({ dated, onSetUp }: { dated: boolean; onSetUp: () => void }) {
  const { t } = useTranslation("day");
  const id = useId();
  return (
    <section className="route-hint" aria-labelledby={id}>
      <h3 id={id} className="route-hint__title">
        {t("routeHint.title")}
      </h3>
      <p className="route-hint__text">{t(dated ? "routeHint.text" : "routeHint.textUndated")}</p>
      <button type="button" className="day-sheet__primary" onClick={onSetUp}>
        {t("routeHint.action")}
      </button>
    </section>
  );
}
