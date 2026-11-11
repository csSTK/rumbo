import { queryOptions, useQuery } from "@tanstack/react-query";
import { apiFetch } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";

export type TollType = "vignette" | "distance" | "none";

export interface TollInfo {
  country_code: string;
  toll_type: TollType;
  info_url: string | null;
}

const META_KEY = "tolls";

/**
 * The static toll table. Every successful fetch is kept in the Dexie `meta` table; when the request
 * fails (offline) the stored copy answers, so the toll info works from cached data.
 */
export const tollsQuery = queryOptions({
  queryKey: ["tolls"],
  queryFn: async (): Promise<TollInfo[]> => {
    try {
      const table = await apiFetch<TollInfo[]>("/tolls");
      await db.setMeta(META_KEY, table);
      return table;
    } catch (error) {
      const stored = await db.getMeta<TollInfo[]>(META_KEY);
      if (stored) return stored;
      throw error;
    }
  },
  staleTime: 24 * 60 * 60 * 1000,
  networkMode: "always",
});

export function useTolls() {
  return useQuery(tollsQuery);
}

export const TOLL_TYPE_LABEL: Record<TollType, string> = {
  vignette: "Vignette required",
  distance: "Distance-based tolls",
  none: "No tolls",
};

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

/** "PT" -> "Portugal"; the code itself when the runtime does not know it. */
export function countryName(code: string): string {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** Day badge text, e.g. "Vignette: AT · Tolls: FR". Without the table: "Tolls: AT, FR". Empty when nothing is charged. */
export function tollBadgeText(countries: string[], table: TollInfo[] | undefined): string {
  if (countries.length === 0) return "";
  if (!table) return `Tolls: ${countries.join(", ")}`;
  const type = new Map(table.map((t) => [t.country_code, t.toll_type]));
  const pick = (t: TollType) => countries.filter((c) => type.get(c) === t);
  const parts: string[] = [];
  const vignette = pick("vignette");
  const distance = pick("distance");
  if (vignette.length > 0) parts.push(`Vignette: ${vignette.join(", ")}`);
  if (distance.length > 0) parts.push(`Tolls: ${distance.join(", ")}`);
  // Countries missing from the table keep the plain hint.
  const unknown = countries.filter((c) => !type.has(c));
  if (unknown.length > 0) parts.push(`Tolls: ${unknown.join(", ")}`);
  return parts.join(" · ");
}
