import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  addStop,
  createDay,
  type Day,
  daysQuery,
  deleteStop,
  feasibilityQuery,
  legsQuery,
  patchStop,
  type StopPatch,
} from "../api";

/** Mutations for the day view. Reordering updates the cache first so list and map follow at once. */
export function useDayEdits(tripId: string) {
  const client = useQueryClient();
  const key = daysQuery(tripId).queryKey;
  // The server stores legs inside the write request, so refetching right after it returns is enough.
  const refresh = () => {
    client.invalidateQueries({ queryKey: legsQuery(tripId).queryKey });
    client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey });
    return client.invalidateQueries({ queryKey: key });
  };

  const newDay = useMutation({ mutationFn: () => createDay(tripId), onSuccess: refresh });
  const add = useMutation({
    mutationFn: (v: { dayId: string; placeId: string }) =>
      addStop(tripId, v.dayId, v.placeId),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (stopId: string) => deleteStop(tripId, stopId),
    onMutate: async (stopId) => {
      await client.cancelQueries({ queryKey: key });
      const before = client.getQueryData<Day[]>(key);
      client.setQueryData<Day[]>(key, (days) =>
        days?.map((d) => ({ ...d, stops: d.stops.filter((s) => s.id !== stopId) })),
      );
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) client.setQueryData(key, ctx.before);
    },
    onSettled: refresh,
  });
  const patch = useMutation({
    mutationFn: (v: { stopId: string; body: StopPatch }) =>
      patchStop(tripId, v.stopId, v.body),
    onMutate: async ({ stopId, body }) => {
      await client.cancelQueries({ queryKey: key });
      const before = client.getQueryData<Day[]>(key);
      client.setQueryData<Day[]>(key, (days) =>
        days?.map((d) => {
          const i = d.stops.findIndex((s) => s.id === stopId);
          if (i < 0) return d;
          const stops = [...d.stops];
          const [moved] = stops.splice(i, 1);
          const { position, ...fields } = body;
          stops.splice(position ?? i, 0, { ...moved, ...fields });
          return { ...d, stops: stops.map((s, k) => ({ ...s, position: k })) };
        }),
      );
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) client.setQueryData(key, ctx.before);
    },
    onSettled: refresh,
  });

  return {
    newDay,
    add,
    remove,
    patch,
    /** Optimistic edits that were rolled back. */
    rolledBack: remove.isError || patch.isError,
    /** Non-optimistic edits that did not go through. */
    failed: newDay.isError || add.isError,
  };
}
