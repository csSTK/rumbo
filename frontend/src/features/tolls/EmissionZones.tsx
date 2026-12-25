import { useTranslation } from "react-i18next";
import { useNewTabLabel } from "../../shared/ui/NewTabHint";
import { useFormatters } from "../../shared/i18n";
import { safeUrl } from "../hints/api";
import { type Day, type Leg, type OriginLeg } from "../trips/api";
import { legsForDay } from "../trips/day/stats";
import { countryName, useEmissionStickers, type StickerInfo } from "./api";

export interface LezRow {
  code: string;
  zones: { key: string; name: string; website: string | null; days: number[] }[];
}

/** Low-emission zones the synced legs cross, per country and zone with the (1-based) trip days; null and empty snapshots add nothing. */
export function lezRows(days: Day[], legs: Leg[], originLegs: OriginLeg[] = []): LezRow[] {
  const byCountry = new Map<string, Map<string, LezRow["zones"][number]>>();
  days.forEach((d, i) => {
    for (const leg of legsForDay(days, d, legs, originLegs)) {
      for (const z of leg.low_emission_zones ?? []) {
        const zones = byCountry.get(z.country_code) ?? new Map();
        const name = z.name ?? "";
        const key = z.osm_ref || name;
        const zone = zones.get(key) ?? { key, name, website: z.website, days: [] };
        if (!zone.days.includes(i + 1)) zone.days.push(i + 1);
        zones.set(key, zone);
        byCountry.set(z.country_code, zones);
      }
    }
  });
  return [...byCountry.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, zones]) => ({ code, zones: [...zones.values()].sort((a, b) => a.name.localeCompare(b.name)) }));
}

/** Trip view section: the low-emission zones on the route per country, with the sticker or registration that may be needed. */
export function EmissionZones({ rows }: { rows: LezRow[] }) {
  const { t, i18n } = useTranslation("tolls");
  const newTabLabel = useNewTabLabel();
  const { formatDate } = useFormatters();
  const stickers = useEmissionStickers().data;
  const info = new Map<string, StickerInfo>((stickers ?? []).map((s) => [s.country_code, s]));
  return (
    <section className="toll-card" aria-label={t("lez.title")}>
      <h2 className="toll-card__title">{t("lez.title")}</h2>
      <ul className="toll-card__list">
        {rows.map(({ code, zones }) => {
          const name = countryName(code);
          const entry = info.get(code);
          const known = entry !== undefined && i18n.exists(`tolls:lez.stickers.${entry.sticker}.name`);
          // The official page of the entry; a country without an entry links the first zone website that is http(s).
          const href = known ? safeUrl(entry.info_url) : zones.map((z) => safeUrl(z.website)).find((u) => u !== null) ?? null;
          return (
            <li key={code} className="toll-card__row toll-card__row--lez" aria-label={name}>
              <span className="toll-card__main">
                <span className="toll-card__country">{name}</span>
                {known ? (
                  <>
                    <span className="toll-card__type">{t(`lez.stickers.${entry.sticker}.name`)}</span>
                    <span className="toll-card__note">{t(`lez.stickers.${entry.sticker}.howTo`)}</span>
                  </>
                ) : (
                  <span className="toll-card__type">{t("lez.fallback")}</span>
                )}
                {zones.map((z) => (
                  <span key={z.key} className="toll-card__days toll-card__zone">
                    {t("lez.zone", {
                      name: z.name || t("lez.unnamedZone"),
                      days: z.days.length === 1 ? t("lez.zoneDay", { number: z.days[0] }) : t("lez.zoneDays", { numbers: z.days.join(", ") }),
                    })}
                  </span>
                ))}
                {known && <span className="toll-card__days">{t("lez.asOf", { date: formatDate(entry.as_of) })}</span>}
              </span>
              {href && (
                <a className="toll-card__link" href={href} target="_blank" rel="noopener noreferrer" aria-label={newTabLabel(t("lez.infoLabel", { name }))}>
                  {t("lez.info")}
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
