import { useTranslation } from "react-i18next";
import { useFormatters } from "../../../shared/i18n";
import { countryName } from "../../tolls/api";
import { fromMinor } from "../../../shared/money";

type Params = Record<string, string | number>;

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
  const hours = (n: unknown) => formatNumber(Math.round(Number(n) * 10) / 10);

  return (issue) => {
    const key = (k: string) => `issues.${k}`;
    if (i18n.language === "en") return issue.message; // English is the server's own wording
    const p = issue.params;
    if (issue.code === "routing_unavailable") return t(key("routing_unavailable"));
    if (!p || Object.keys(p).length === 0) return issue.message;
    const known = (k: string) => i18n.exists(key(k), { ns: "day" });
    switch (issue.code) {
      case "drive_time_exceeded":
        return t(key("drive_time_exceeded"), { day: p.day, hours: hours(p.hours), limit: hours(p.limit_hours) });
      case "day_overfull":
        return t(key("day_overfull"), { day: p.day, hours: hours(p.hours), start: p.window_start, end: p.window_end, window: formatNumber(Number(p.window_hours)) });
      case "closed":
        return t(key("closed"), { name: p.name || t(key("aStop")), date: formatDate(String(p.date)), time: p.time });
      case "no_overnight":
        return t(key("no_overnight"), { day: p.day });
      case "ev_range":
        return t(key("ev_range"), { km: formatNumber(Number(p.km)), range: formatNumber(Number(p.range_km)) });
      case "budget": {
        const currency = String(p.currency);
        return t(key("budget"), {
          day: p.day,
          total: formatCurrency(fromMinor(Number(p.total_minor), currency), currency),
          limit: formatCurrency(fromMinor(Number(p.limit_minor), currency), currency),
        });
      }
      case "toll":
        return t(key("toll"), {
          countries: String(p.countries).split(",").map(countryName).join(", "),
        });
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
