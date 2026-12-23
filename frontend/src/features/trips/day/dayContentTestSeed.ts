/** Test data for what hangs off a day: a journal row and the online-only photo and track answers. */
export const journalRow = (id: string, dayId: string) =>
  ({ id, version: 1, deleted_at: null, day_id: dayId, author_user_id: "u2", text: "Sunset at the harbour" }) as never;

/** The answer to a photos or track-days request (null for any other URL). `photos` maps day ids to counts. */
export function mediaResponse(url: string, photos: Record<string, number> = {}, trackDays: string[] = []): Response | null {
  const day = /\/days\/([^/]+)\/photos$/.exec(url)?.[1];
  if (day) return Response.json(Array.from({ length: photos[day] ?? 0 }, (_, i) => ({ id: `${day}-p${i}`, day_id: day })));
  if (url.endsWith("/track-days")) return Response.json({ day_ids: trackDays });
  return null;
}
