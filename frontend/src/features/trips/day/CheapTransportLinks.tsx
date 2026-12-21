import { ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { NewTabHint } from "../../../shared/ui/NewTabHint";
import { cheapTransportLinks, type TravelPlace } from "../../assistant/travelLinks";
import "./cheap-links.css";

interface Props {
  from: TravelPlace;
  to: TravelPlace;
  /** YYYY-MM-DD; none without trip dates. */
  date?: string | null;
  /** Left out where the surrounding row already links it (the city-trip leg has its own 'Take transit'). */
  omit?: readonly string[];
  /** Visible label; the default is 'Find cheap transport'. */
  heading?: string;
}

/** Prefilled Rome2rio, Omio, FlixBus and Google Maps searches for one transfer. Built on the device, so it needs no network; the links open in a new tab. */
export function CheapTransportLinks({ from, to, date, omit = [], heading }: Props) {
  const { t } = useTranslation("day");
  const links = cheapTransportLinks({ from, to, date: date ?? undefined }).filter((l) => !omit.includes(l.site));
  if (links.length === 0) return null;
  const label = heading ?? t("cheap.title");
  return (
    <div className="cheap-links" role="group" aria-label={t("cheap.label", { from: from.name, to: to.name })}>
      <span className="cheap-links__title">{label}</span>
      <span className="cheap-links__list">
        {links.map((l) => (
          <a key={l.site} className="cheap-links__chip" href={l.url} target="_blank" rel="noopener noreferrer">
            {t(l.labelKey)}
            <ExternalLink size={14} strokeWidth={2} aria-hidden />
            <NewTabHint />
          </a>
        ))}
      </span>
    </div>
  );
}
