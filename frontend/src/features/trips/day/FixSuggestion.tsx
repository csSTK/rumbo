import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "../../../shared/api/apiFetch";
import { syncEngine } from "../../../shared/offline/instance";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { applyRun, discardRun, type FixProposal, type PlannerRun, suggestFix } from "../../planner/api";
import { aiSettingsQuery } from "../../settings/ai/api";
import { type Issue, feasibilityQuery, scheduleKeys } from "../api";

const describe = (op: FixProposal["ops"][number]) =>
  op.op === "move" ? `Move ${op.stop_name} to ${op.day_label ?? "another day"}` : `Remove ${op.stop_name}`;

function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "AI_DAILY_LIMIT") return "Daily AI limit reached.";
    return err.message;
  }
  return "Something went wrong. Try again.";
}

/**
 * "Suggest a fix" for one warning: the AI proposes moves/removals of existing stops, shown as
 * plain text. Nothing changes until the user taps "Apply fix" (the server re-validates).
 */
export function FixSuggestion({ tripId, issue }: { tripId: string; issue: Issue }) {
  const client = useQueryClient();
  const online = useOnlineStatus();
  const settings = useQuery({ ...aiSettingsQuery, enabled: online });
  const active = settings.data?.providers.find((p) => p.provider === settings.data.active_provider);
  const [run, setRun] = useState<PlannerRun | null>(null);
  const [done, setDone] = useState(false);

  const suggest = useMutation({ mutationFn: () => suggestFix(tripId, issue), onSuccess: setRun });
  const change = useMutation({
    mutationFn: (action: "apply" | "discard") =>
      action === "apply" ? applyRun(tripId, run!.id) : discardRun(tripId, run!.id),
    onSuccess: async (_updated, action) => {
      if (action === "discard") return setRun(null);
      setDone(true);
      setRun(null);
      // The server wrote the change: pull it and refresh the warnings.
      await syncEngine.syncNow();
      void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey });
      void client.invalidateQueries({ queryKey: scheduleKeys(tripId) });
    },
  });

  if (done) return <p className="fix-suggestion__state" role="status">Fix applied.</p>;
  const error = suggest.error ?? change.error;
  const proposal = run?.proposal as unknown as FixProposal | null | undefined;
  const busy = suggest.isPending || change.isPending;
  return (
    <div className="fix-suggestion">
      {proposal ? (
        <>
          <ul className="fix-suggestion__ops" aria-label="Suggested changes">
            {proposal.ops.map((op) => (
              <li key={op.stop_id}>{describe(op)}</li>
            ))}
          </ul>
          <div className="fix-suggestion__buttons">
            <button type="button" className="fix-suggestion__button fix-suggestion__button--primary" disabled={busy || !online} onClick={() => change.mutate("apply")}>
              Apply fix
            </button>
            <button type="button" className="fix-suggestion__button" disabled={busy} onClick={() => change.mutate("discard")}>
              Discard
            </button>
          </div>
        </>
      ) : (
        online &&
        active?.status === "valid" && (
          <button type="button" className="fix-suggestion__button" disabled={busy} onClick={() => suggest.mutate()}>
            Suggest a fix
          </button>
        )
      )}
      {error && <p className="fix-suggestion__error" role="alert">{errorText(error)}</p>}
    </div>
  );
}
