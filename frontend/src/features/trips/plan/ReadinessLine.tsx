import { useTranslation } from "react-i18next";
import type { TransportDefaults } from "../day/transportDefaults";
import type { Readiness } from "./readiness";
import "./readiness-line.css";

interface Props {
  readiness: Readiness;
  /** Editors get the actions; viewers see the line only. */
  canEdit: boolean;
  /** Opens the lodging picker for these nights (day ids). */
  onAddLodging?: (nights: { first: string; last: string }) => void;
  /** Opens Add transport for the first open gap. */
  onAddTransport?: (defaults: TransportDefaults) => void;
  /** Opens Quick setup from the 'Set up your route' line (editors only; viewers never get it). */
  onSetUp?: () => void;
}

const RADIUS = 9;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** Progress ring with 'N% planned', then what is still open; the open parts are buttons for editors. */
export function ReadinessLine({ readiness, canEdit, onAddLodging, onAddTransport, onSetUp }: Props) {
  const { t } = useTranslation("plan");
  const { percent, nightsOpen, transfersOpen, firstUncoveredNight, firstOpenGap } = readiness;

  if (!readiness.hasStays || percent === null) {
    return canEdit && onSetUp ? (
      <p className="readiness readiness__setup">
        <button type="button" className="readiness__action" onClick={onSetUp}>
          {t("setUp")}
        </button>
      </p>
    ) : (
      <p className="readiness readiness__setup">{t(canEdit ? "setUp" : "noRoute")}</p>
    );
  }

  const nightsText = t("nightsOpen", { count: nightsOpen });
  const transfersText = t("transfersOpen", { count: transfersOpen });
  const nightsAction = canEdit && onAddLodging && firstUncoveredNight ? () => onAddLodging(firstUncoveredNight) : null;
  const transfersAction = canEdit && onAddTransport && firstOpenGap ? () => onAddTransport(firstOpenGap.defaults) : null;
  const part = (text: string, action: (() => void) | null) =>
    action ? (
      <button type="button" className="readiness__action" onClick={action}>
        {text}
      </button>
    ) : (
      <span>{text}</span>
    );

  return (
    <div className="readiness">
      <svg className="readiness__ring" viewBox="0 0 24 24" aria-hidden="true">
        <circle className="readiness__track" cx="12" cy="12" r={RADIUS} />
        <circle
          className="readiness__progress"
          cx="12"
          cy="12"
          r={RADIUS}
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)}
        />
      </svg>
      <p className="readiness__text">
        <span className="readiness__percent">{t("percent", { percent })}</span>
        {(nightsOpen > 0 || transfersOpen > 0) && (
          <span className="readiness__open">
            {nightsOpen > 0 && part(nightsText, nightsAction)}
            {nightsOpen > 0 && transfersOpen > 0 && <span aria-hidden="true"> · </span>}
            {transfersOpen > 0 && part(transfersText, transfersAction)}
          </span>
        )}
      </p>
    </div>
  );
}
