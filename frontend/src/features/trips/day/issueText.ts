import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { useFormatters } from "../../../shared/i18n";
import { countryName, stickersQuery } from "../../tolls/api";
import { fromMinor } from "../../../shared/money";

/** A zone in a low_emission_zone issue. */
export interface IssueZone {
  name: string | null;
  country_code: string;
}

type Params = Record<string, string | number | string[] | IssueZone[]>;

// For hosts without a QueryClientProvider (the hook stays callable everywhere); never fetches.
const NO_CLIENT = new QueryClient();

/** What the text needs: a feasibility issue or a draft issue (code is any string there). */
export interface IssueLike {
  code: string;
  message: string;
  params?: Params;
}

/**
 * Text for an issue in the user's language, built from its code and params (day numbers, hours,
 * names, ...). Unknown codes, missing params and unknown weather problems fall back to the
 * server's English `message`, so a newer backend never shows a blank.
 */
export function useIssueText(): (issue: IssueLike) => string {
  const { t, i18n } = useTranslation("day");
  const { formatDate, formatNumber, formatCurrency } = useFormatters();
  // The sticker table is only read from the cache here (whoever shows the warning loads it).
  const client = useContext(QueryClientContext);
  const stickers = useQuery({ ...stickersQuery, enabled: false }, client ?? NO_CLIENT).data;
  const hours = (n: unknown) => formatNumber(Math.round(Number(n) * 10) / 10);

  /** Zone names plus, per country, the sticker or registration it may need (else "check local rules"). */
  function lezText(p: Params | undefined, fallback: string): string {
    if (!p || p.day === undefined || !Array.isArray(p.zones)) return fallback;
    const zones = p.zones as IssueZone[];
    const names = zones.map((z) => z.name).filter(Boolean).join(", ");
    const countries = Array.isArray(p.countries) ? (p.countries as string[]) : [];
    const lead = t("issues.low_emission_zone", {
      day: p.day,
      zones: names ? ` ${t("issues.low_emission_zone_zones", { names })}` : "",
    });
    const parts = countries.map((code) => {
      const entry = stickers?.find((s) => s.country_code === code);
      const nameKey = `tolls:lez.stickers.${entry?.sticker}.name`;
      const country = countryName(code);
      if (!entry || !i18n.exists(nameKey)) return t("issues.lez_check", { country });
      const kind = entry.requirement === "registration" ? "lez_registration" : "lez_sticker";
      return t(`issues.${kind}`, { country, name: t(nameKey) });
    });
    return [lead, ...parts].join(" ");
  }

  return (issue) => {
    const key = (k: string) => `issues.${k}`;
    const p = issue.params;
    if (issue.code === "low_emission_zone") return lezText(p, issue.message);
    if (issue.code === "budget" && p && p.total_minor !== undefined && p.limit_minor !== undefined && p.currency) {
      const currency = String(p.currency);
      return t(key("budget"), {
        day: p.day,
        total: formatCurrency(fromMinor(Number(p.total_minor), currency), currency),
        limit: formatCurrency(fromMinor(Number(p.limit_minor), currency), currency),
      });
    }
    if (i18n.language === "en") return issue.message; // English is the server's own wording
    if (issue.code === "routing_unavailable") return t(key("routing_unavailable"));
    if (!p || Object.keys(p).length === 0) return issue.message;
    const known = (k: string) => i18n.exists(key(k), { ns: "day" });
    const kindWord = (kind: unknown) => (known(`transportKind.${String(kind)}`) ? t(key(`transportKind.${String(kind)}`)) : String(kind));
    switch (issue.code) {
      case "drive_time_exceeded":
        return t(key("drive_time_exceeded"), { day: p.day, hours: hours(p.hours), limit: hours(p.limit_hours) });
      case "day_overfull":
        if (p.transport_hours !== undefined) {
          return t(key("day_overfull_transport"), { day: p.day, hours: hours(p.hours), start: p.window_start, end: p.window_end, window: formatNumber(Number(p.window_hours)), transport: hours(p.transport_hours) });
        }
        return t(key("day_overfull"), { day: p.day, hours: hours(p.hours), start: p.window_start, end: p.window_end, window: formatNumber(Number(p.window_hours)) });
      case "stop_outside_presence": {
        const boundary = String(p.boundary);
        if (!known(`stop_outside_presence.${boundary}`)) return issue.message;
        const transport = p.number
          ? t(key("transport.named"), { kind: kindWord(p.kind), number: p.number })
          : t(key("transport.plain"), { kind: kindWord(p.kind) });
        return t(key(`stop_outside_presence.${boundary}`), { day: p.day, name: p.name || t(key("aStop")), time: p.time, transport, transport_time: p.transport_time });
      }
      case "closed":
        if (p.holiday) return t(key("closed_holiday"), { name: p.name || t(key("aStop")), date: formatDate(String(p.date)), holiday: p.holiday });
        return t(key("closed"), { name: p.name || t(key("aStop")), date: formatDate(String(p.date)), time: p.time });
      case "closes_during_visit":
        return t(key("closes_during_visit"), { name: p.name || t(key("aStop")), time: p.time, closes: p.closes });
      case "closed_all_day":
        if (p.holiday) return t(key("closed_all_day_holiday"), { name: p.name || t(key("aStop")), date: formatDate(String(p.date)), holiday: p.holiday });
        return t(key("closed_all_day"), { name: p.name || t(key("aStop")), date: formatDate(String(p.date)) });
      case "no_overnight":
        return t(key("no_overnight"), { day: p.day });
      case "ev_range":
        return t(key("ev_range"), { km: formatNumber(Number(p.km)), range: formatNumber(Number(p.range_km)) });
      case "toll":
        return t(key("toll"), {
          countries: String(p.countries).split(",").map(countryName).join(", "),
        });
      case "unpaved_road":
      case "ferry_on_leg": {
        // "" is the trip origin; an unnamed stop carries a `*_unnamed` flag (older servers sent the
        // English "A stop" instead, still accepted).
        const phrase = (kind: "legFrom" | "legTo", name: unknown, unnamed: unknown) =>
          unnamed || name === "A stop"
            ? t(key(`${kind}Unnamed`))
            : t(key(kind), { name: name === "" ? t("trips:origin.label") : String(name) });
        return t(key(issue.code), { day: p.day, from: phrase("legFrom", p.from, p.from_unnamed), to: phrase("legTo", p.to, p.to_unnamed), km: hours(p.km) });
      }
      case "driving_after_dark": {
        // The server sends "" for an unnamed stop (older ones the English "A stop", still accepted).
        const unnamed = !p.name || p.name === "A stop";
        const polar = p.polar_night !== undefined;
        if (!polar && p.minutes_after_sunset === undefined) return issue.message;
        const params = {
          day: p.day,
          name: unnamed ? "" : String(p.name),
          arrival: p.arrival,
          minutes: formatNumber(Number(p.minutes_after_sunset)),
        };
        const suffix = `${polar ? "_polar" : ""}${unnamed ? "_unnamed" : ""}`;
        return t(key(`driving_after_dark${suffix}`), params);
      }
      case "unresolved_place":
        if (p.stay) return t(key("stay_unresolved"), { name: p.name });
        return t(key("unresolved_place"), { name: p.name || t(key("aStop")) });
      case "weather": {
        const k = `weather.${String(p.problem)}`;
        if (!known(k)) return issue.message;
        return t(key(k), { day: p.day, mm: formatNumber(Number(p.mm)), chance: p.chance, kmh: formatNumber(Number(p.kmh)), temp: formatNumber(Number(p.temp)) });
      }
      default:
        return issue.message;
    }
  };
}
