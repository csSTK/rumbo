import { i18n } from "../i18n";

/** What the name of a place is read from: the server's default name, its names per language, its category. */
export interface NamedPlace {
  name?: string | null;
  /** Two-letter language to the name stored in it (synced places); absent on search results, which the server already names. */
  names?: Readonly<Record<string, string>> | null;
  category?: string | null;
}

/** Categories `pois:category.*` has a label for. */
export const unnamedCategory = (category: string | null | undefined): string | null => {
  if (!category) return null;
  const key = `pois:category.${category}`;
  return i18n.exists(key) ? key : null;
};

/**
 * The name to show: the one stored in `lang` (default: the UI language), else the default name,
 * else, for an unnamed place, its category in that language ('Dump station'). Empty when there is
 * nothing to show.
 */
export function placeName(place: NamedPlace, lang: string = i18n.language): string {
  const own = place.names?.[lang.slice(0, 2).toLowerCase()];
  if (own) return own;
  if (place.name) return place.name;
  const key = unnamedCategory(place.category);
  return key ? i18n.t(key, { lng: lang }) : "";
}

/**
 * Gives a place from the API its display name in place (a search result or POI; `names` are already
 * resolved by the server). An unnamed place is marked `unnamed`, so a cache of it keeps the raw empty name.
 */
export function withPlaceName<T extends NamedPlace & { name: string }>(place: T): T & { unnamed?: true } {
  return place.name ? place : { ...place, name: placeName(place), unnamed: true };
}

/** The display name of a stored `places` row (Dexie rows are untyped records). */
export function placeNameOfRow(row: Record<string, unknown>, lang?: string): string {
  return placeName(
    {
      name: typeof row.name === "string" ? row.name : "",
      names: row.names as Record<string, string> | null | undefined,
      category: typeof row.category === "string" ? row.category : null,
    },
    lang,
  );
}
