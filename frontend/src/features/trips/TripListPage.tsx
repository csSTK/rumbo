import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { meQuery } from "../auth/api";
import { HomePage } from "../home/HomePage";
import { NewTripSheet } from "./NewTripSheet";
import { useTrips } from "./hooks";
import { InvitationsSection } from "./members/InvitationsSection";
import { useStackedHeader } from "../../shared/styles/layout";
import "./trips.css";

export function TripListPage() {
  const { data } = useTrips();
  const stackedHeader = useStackedHeader();
  const me = useQuery(meQuery);
  const navigate = useNavigate();
  const router = useRouter();
  // The sheet lives in the address (`?new`): opening pushes one entry, so Back closes it.
  const creating = useSearch({ strict: false }).new === true;
  // True while the open entry is the one this page pushed (not a reload or a shared link).
  const pushed = useRef(false);
  useEffect(() => {
    if (!creating) pushed.current = false;
  }, [creating]);

  function open() {
    pushed.current = true;
    void navigate({ to: "/", search: { new: true } });
  }

  /** Cancel, Escape, backdrop and swipe: pop our own entry, or replace one that arrived with the address. */
  function close() {
    if (pushed.current) {
      pushed.current = false;
      router.history.back();
    } else void navigate({ to: "/", search: {}, replace: true });
  }

  return (
    <div className="trips" data-header={stackedHeader ? "stacked" : undefined}>
      <InvitationsSection />
      <HomePage
        trips={data}
        displayName={me.data?.display_name ?? null}
        onPlanTrip={open}
      />
      {creating && (
        <NewTripSheet
          onClose={close}
          onCreated={(tripId, options) =>
            void navigate({
              to: "/trips/$tripId",
              params: { tripId },
              search: options?.importPlan ? { importPlan: true, overview: true } : { setup: true, overview: true },
              // Replace the sheet's entry so Back from the new trip does not reopen the sheet. When
              // Back already closed it while the create ran, the start screen entry stays.
              replace: router.state.location.search.new === true,
            })
          }
        />
      )}
    </div>
  );
}
