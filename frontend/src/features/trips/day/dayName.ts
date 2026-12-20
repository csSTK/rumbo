import type { TFunction } from "i18next";

/** A day's name: its title (trimmed), else "Day N" (1-based). Use it wherever a day is named to the user. */
export function dayName(t: TFunction<"day">, title: string | null | undefined, number: number): string {
  return title?.trim() || t("sheet.day", { n: number });
}
