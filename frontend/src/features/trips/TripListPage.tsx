import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { meQuery } from "../auth/api";
import { HomePage } from "../home/HomePage";
import { NewTripSheet } from "./NewTripSheet";
import { useTrips } from "./hooks";
import { InvitationsSection } from "./members/InvitationsSection";
import "./trips.css";

export function TripListPage() {
  const { data } = useTrips();
  const me = useQuery(meQuery);
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();

  return (
    <div className="trips">
      <InvitationsSection />
      <HomePage
        trips={data}
        displayName={me.data?.display_name ?? null}
        onPlanTrip={() => setCreating(true)}
      />
      {creating && (
        <NewTripSheet
          onClose={() => setCreating(false)}
          onCreated={(tripId, options) =>
            void navigate({
              to: "/trips/$tripId",
              params: { tripId },
              search: options?.importPlan ? { importPlan: true, overview: true } : { setup: true, overview: true },
            })
          }
        />
      )}
    </div>
  );
}
