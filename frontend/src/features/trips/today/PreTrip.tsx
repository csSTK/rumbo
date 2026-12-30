import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IndoorIdeasCard } from "../../indoor/IndoorIdeasCard";
import { formatPrice } from "../../bookings/api";
import { flowsFromExpenses } from "../../budget/balances";
import { useExpenses, useSettlements, useKnownCurrencyOf } from "../../budget/hooks";
import { useChecklist } from "../../checklist/hooks";
import { documentsQuery } from "../../documents/api";
import { formatDateRange, type Day, type Trip } from "../api";
import { useStays } from "../hooks";
import { useTransportByDay } from "../day/useTransport";
import { computeReadiness } from "../plan/readiness";
import { useMeId, useTripMembers } from "../members/storedMembers";
import { calendarDate } from "../../../shared/dates/calendar";
import { useNow } from "./useNow";
import { balanceSummary, expiringDocuments, packingProgress } from "./preTripData";

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="today__pretrip-card" aria-label={title}>
      <h2 className="today__pretrip-title">{title}</h2>
      {children}
    </section>
  );
}

/**
 * What is still open before the trip starts: packing, documents, nights without a place to sleep and balances.
 * Everything but the documents comes from the local store; a block with nothing open renders nothing.
 */
export function PreTrip({ trip, days }: { trip: Trip; days: Day[] }) {
  const { t } = useTranslation("today");
  const tripId = trip.id;
  const meId = useMeId();
  const items = useChecklist(tripId);
  const docs = useQuery(documentsQuery).data;
  const stays = useStays(tripId);
  const transport = useTransportByDay(tripId, trip, days);
  const currency = useKnownCurrencyOf(trip);
  const expenses = useExpenses(tripId, currency);
  const settlements = useSettlements(tripId, currency);
  const members = useTripMembers(tripId);

  const packing = useMemo(() => (items ? packingProgress(items, meId) : null), [items, meId]);
  const expiring = useMemo(() => (docs ? expiringDocuments(docs, tripId, trip.start_date, trip.end_date) : []), [docs, tripId, trip.start_date, trip.end_date]);
  const readiness = useMemo(
    () => (stays ? computeReadiness({ days, stays, transport, origin: trip.origin, startDate: trip.start_date }) : null),
    [days, stays, transport, trip.origin, trip.start_date],
  );
  const balance = useMemo(() => {
    if (!expenses || !settlements || !members) return null;
    const { flows } = flowsFromExpenses(expenses);
    return balanceSummary(
      members.map((m) => m.user_id),
      flows,
      settlements.map((s) => ({ from: s.from_user_id, to: s.to_user_id, amount: s.amount_minor })),
      meId,
    );
  }, [expenses, settlements, members, meId]);

  const now = useNow();
  const dayOne = days.find((d) => d.position === 0);
  const nightsOpen = readiness?.hasStays ? readiness.nightsOpen : 0;

  return (
    <div className="today__pretrip" data-testid="pretrip">
      {dayOne && trip.start_date && <IndoorIdeasCard tripId={tripId} day={dayOne} dayDate={trip.start_date} today={calendarDate(now)} />}
      {packing && packing.total > 0 && packing.checked < packing.total && (
        <Card title={t("pretrip.packing.title")}>
          <p className="today__pretrip-value">{t("pretrip.packing.progress", { checked: packing.checked, total: packing.total })}</p>
          {packing.mineTotal > 0 && (
            <p className="today__pretrip-value">{t("pretrip.packing.mine", { checked: packing.mineChecked, total: packing.mineTotal })}</p>
          )}
          <Link to="/trips/$tripId/checklist" params={{ tripId }} className="today__button">{t("pretrip.packing.open")}</Link>
        </Card>
      )}
      {expiring.length > 0 && (
        <Card title={t("pretrip.documents.title", { count: expiring.length })}>
          <ul className="today__pretrip-list">
            {expiring.map((d) => (
              <li key={d.id} className="today__pretrip-value">
                {t("pretrip.documents.row", { title: d.title, date: formatDateRange(d.expires_on as string, null) })}
              </li>
            ))}
          </ul>
          <Link to="/documents" className="today__button">{t("pretrip.documents.open")}</Link>
        </Card>
      )}
      {nightsOpen > 0 && (
        <Card title={t("pretrip.lodging.title")}>
          <p className="today__pretrip-value">{t("pretrip.lodging.count", { count: nightsOpen })}</p>
          {trip.role !== "viewer" && (
            <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="today__button">{t("pretrip.lodging.add")}</Link>
          )}
        </Card>
      )}
      {balance && currency && balance.open > 0 && (
        <Card title={t("pretrip.balance.title")}>
          <p className="today__pretrip-value">{t("pretrip.balance.open", { count: balance.open })}</p>
          {balance.mine !== 0 && (
            <p className="today__pretrip-value">
              {t(balance.mine > 0 ? "pretrip.balance.owedToMe" : "pretrip.balance.iOwe", { amount: formatPrice(Math.abs(balance.mine), currency) })}
            </p>
          )}
          <Link to="/trips/$tripId/budget" params={{ tripId }} className="today__button">{t("pretrip.balance.link")}</Link>
        </Card>
      )}
    </div>
  );
}
