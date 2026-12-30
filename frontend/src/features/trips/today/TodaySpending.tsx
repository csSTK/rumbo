import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AddExpenseSheet } from "../../budget/AddExpenseSheet";
import { useBudgetPeople, useKnownCurrencyOf, useExpenses, useBudgetComparison } from "../../budget/hooks";
import { dailySpendLabel, spendOnDate } from "../../budget/summary";
import { useBookings } from "../../bookings/hooks";
import { useTrip } from "../hooks";
import type { TodaySectionProps } from "./TodaySections";

/**
 * Spent today vs the planned daily budget (per person, times the members joining today), from the local expenses. "Today" is `date` (the date in the Today zone),
 * matched against `spent_on`, which is also how the budget screen groups its days; the sums and wording come from
 * the same `spendOnDate` / `dailySpendLabel` it uses.
 */
export function TodaySpending({ tripId, date }: TodaySectionProps) {
  const { t } = useTranslation("today");
  const trip = useTrip(tripId);
  const currency = useKnownCurrencyOf(trip.data); // not a second read of the trip: see useCurrencyOf
  const expenses = useExpenses(tripId, currency);
  const bookings = useBookings(tripId);
  const peopleOn = useBudgetPeople(tripId);
  const comparison = useBudgetComparison(tripId, trip.data, currency);
  const [adding, setAdding] = useState(false);
  if (!trip.data || !currency || !expenses) return null;

  const canEdit = trip.data.role !== "viewer";
  const { spentMinor, unconverted } = spendOnDate(expenses, date, bookings ?? []);
  const spend = dailySpendLabel(spentMinor, comparison.minor, currency, peopleOn(date), comparison.approximate);
  return (
    <section className="today__spending" aria-labelledby="today-spending-title">
      <h2 id="today-spending-title" className="today__section-title">{t("spending.title")}</h2>
      <p className={spend.over ? "today__spend today__spend--over" : "today__spend"}>
        <span className="today__spend-amount">{spend.text}</span>
        {spend.over && <span className="today__spend-flag"> · {t("spending.over")}</span>}
      </p>
      {unconverted > 0 && <p className="today__done">{t("spending.converted")}</p>}
      {canEdit && (
        <button type="button" className="today__button today__button--primary" onClick={() => setAdding(true)}>
          {t("spending.add")}
        </button>
      )}
      {adding && <AddExpenseSheet tripId={tripId} tripCurrency={currency} date={date} onClose={() => setAdding(false)} />}
    </section>
  );
}
