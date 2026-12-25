import { useTranslation } from "react-i18next";
import { useNewTabLabel } from "../../shared/ui/NewTabHint";
import { safeUrl } from "../hints/api";
import { type Day, type Leg, type OriginLeg } from "../trips/api";
import { legsForDay } from "../trips/day/stats";
import { EmissionZones, lezRows } from "./EmissionZones";
import { countryName, TOLL_TYPE_LABEL, type TollInfo } from "./api";
import "./tolls.css";

interface Props {
  days: Day[];
  legs: Leg[];
  /** Origin legs (start and end), counted for the day of their stop. */
  originLegs?: OriginLeg[];
  tolls: TollInfo[] | undefined;
}

/**
 * Trip view card: every country the route passes that charges tolls or needs a vignette, with the days it applies to,
 * and the low-emission zones on the route (own section, shown even without toll countries).
 */
export function TollCard({ days, legs, originLegs, tolls }: Props) {
  const { t: tr } = useTranslation("tolls");
  const lez = lezRows(days, legs, originLegs);
  const toll = tolls ? <TollSection days={days} legs={legs} originLegs={originLegs} tolls={tolls} title={tr("title")} /> : null;
  if (!toll && lez.length === 0) return null;
  return (
    <>
      {toll}
      {lez.length > 0 && <EmissionZones rows={lez} />}
    </>
  );
}

function TollSection({ days, legs, originLegs, tolls, title }: Props & { tolls: TollInfo[]; title: string }) {
  const { t: tr } = useTranslation("tolls");
  const newTabLabel = useNewTabLabel();
  const info = new Map(tolls.map((t) => [t.country_code, t]));
  const daysByCountry = new Map<string, number[]>();
  days.forEach((d, i) => {
    const countries = new Set(legsForDay(days, d, legs, originLegs).flatMap((l) => l.toll_countries));
    for (const c of countries) daysByCountry.set(c, [...(daysByCountry.get(c) ?? []), i + 1]);
  });
  const rows = [...daysByCountry.entries()]
    .filter(([code]) => {
      const t = info.get(code)?.toll_type;
      return t !== undefined && t !== "none";
    })
    .sort(([a], [b]) => a.localeCompare(b));
  if (rows.length === 0) return null;
  return (
    <section className="toll-card" aria-label={title}>
      <h2 className="toll-card__title">{title}</h2>
      <ul className="toll-card__list">
        {rows.map(([code, dayNumbers]) => {
          const t = info.get(code)!;
          const name = countryName(code);
          const href = safeUrl(t.info_url);
          return (
            <li key={code} className="toll-card__row" aria-label={name}>
              <span className="toll-card__main">
                <span className="toll-card__country">{name}</span>
                <span className="toll-card__type">{TOLL_TYPE_LABEL[t.toll_type]}</span>
                {t.foreign_only && <span className="toll-card__note">{tr("foreignOnly")}</span>}
              </span>
              <span className="toll-card__days">
                {dayNumbers.length === 1
                  ? tr("day", { number: dayNumbers[0] })
                  : tr("days", { numbers: dayNumbers.join(", ") })}
              </span>
              {href && (
                <a
                  className="toll-card__link"
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={newTabLabel(tr("infoLabel", { name }))}
                >
                  {tr("info")}
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
