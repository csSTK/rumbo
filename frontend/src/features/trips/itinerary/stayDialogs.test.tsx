import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { i18n } from "../../../shared/i18n";
import { db } from "../../../shared/offline/db";
import type { Stay } from "../api";
import { DeleteStayDialog } from "./stayDialogs";

afterEach(async () => {
  await i18n.changeLanguage("en");
  await db.clearAll();
});

const stay = (n: number) =>
  ({
    id: "s1", trip_id: "t1", place_id: "p1", place: { name: "Porto" }, position: 0, nights: n, notes: null, version: 1,
    days: Array.from({ length: n }, (_, i) => ({ id: `d${i}` })),
  }) as unknown as Stay;

const open = (n: number) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DeleteStayDialog stay={stay(n)} onCancel={() => {}} onDelete={() => {}} />
    </QueryClientProvider>,
  );

describe("DeleteStayDialog message", () => {
  it.each([
    ["en", "Keep its day, or delete it.", "Keep its 3 days, or delete them."],
    ["de", "Behalte den Tag oder lösche ihn.", "Behalte die 3 Tage oder lösche sie."],
    ["es", "Conserva su día o elimínalo.", "Conserva sus 3 días o elimínalos."],
    ["fr", "Garde son jour ou supprime-le.", "Garde ses 3 jours ou supprime-les."],
  ])("%s reads right for one day and for several", async (lng, one, many) => {
    await i18n.changeLanguage(lng);
    const first = open(1);
    expect(await screen.findByText(one)).toBeTruthy();
    first.unmount();
    open(3);
    expect(await screen.findByText(many)).toBeTruthy();
  });
});
