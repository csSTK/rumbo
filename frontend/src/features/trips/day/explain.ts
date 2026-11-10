import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { aiSettingsQuery } from "../../settings/ai/api";
import type { Issue } from "../api";

/** A feasibility issue with optional AI wording (untrusted text: render as text only). */
export interface ExplainedIssue extends Issue {
  ai_message: string | null;
  suggestion: string | null;
}

export interface Explained {
  ai: boolean;
  fallback_reason: string | null;
  issues: ExplainedIssue[];
}

export const explainQuery = (tripId: string) => ({
  // Own key root on purpose: edits invalidate ["trips", id, ...], and that must not re-bill an AI call.
  queryKey: ["feasibility-explain", tripId],
  queryFn: () => apiFetch<Explained>(`/trips/${tripId}/feasibility/explain`, { method: "POST" }),
  staleTime: 10 * 60_000,
  retry: false,
  retryOnMount: false,
  refetchOnWindowFocus: false,
});

/** AI wording for the trip's issues; only asked with a valid key, online and at least one issue. */
export function useExplained(tripId: string | undefined, hasIssues: boolean): ExplainedIssue[] {
  const online = useOnlineStatus();
  const settings = useQuery({ ...aiSettingsQuery, enabled: online && hasIssues && !!tripId });
  const active = settings.data?.providers.find((p) => p.provider === settings.data.active_provider);
  const explain = useQuery({
    ...explainQuery(tripId ?? ""),
    enabled: online && hasIssues && !!tripId && active?.status === "valid",
  });
  return explain.data?.ai ? explain.data.issues : [];
}

const same = (a: Issue, b: Issue) =>
  a.code === b.code && a.day_id === b.day_id && a.stop_id === b.stop_id && a.message === b.message;

/** AI wording per issue, matched on code, day, stop and plain message (null where there is none). */
export function matchExplained(issues: Issue[], explained: ExplainedIssue[]): (ExplainedIssue | null)[] {
  const used = new Set<number>();
  return issues.map((issue) => {
    const n = explained.findIndex((e, i) => !used.has(i) && same(issue, e));
    if (n < 0) return null;
    used.add(n);
    return explained[n];
  });
}
