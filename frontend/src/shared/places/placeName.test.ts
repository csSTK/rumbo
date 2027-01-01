import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { i18n, setLanguage } from "../i18n";
import { placeName, placeNameOfRow, withPlaceName } from "./placeName";

beforeAll(async () => {
  await setLanguage("en");
});
afterEach(async () => {
  await setLanguage("en");
});

describe("placeName", () => {
  it("prefers the name stored in the reading language", async () => {
    await setLanguage("de");
    expect(placeName({ name: "Munich", names: { en: "Munich", de: "München" }, category: null })).toBe("München");
  });

  it("falls back to the default name when none is stored in the language", async () => {
    await setLanguage("fr");
    expect(placeName({ name: "Munich", names: { en: "Munich", de: "München" } })).toBe("Munich");
  });

  it("names an unnamed place by its category in the UI language", async () => {
    expect(placeName({ name: "", category: "dump_station" })).toBe("Dump station");
    await setLanguage("de");
    expect(placeName({ name: "", names: {}, category: "dump_station" })).toBe("Entsorgungsstation");
    expect(i18n.language).toBe("de");
  });

  it("is empty for an unnamed place of an unknown category", () => {
    expect(placeName({ name: "", category: "natural" })).toBe("");
    expect(placeName({ name: null, category: null })).toBe("");
  });

  it("withPlaceName keeps a named place and fills an unnamed one", () => {
    const named = { name: "Camping Sol", category: "campsite" };
    expect(withPlaceName(named)).toBe(named);
    expect(withPlaceName({ name: "", category: "campsite" }).name).toBe("Campsite");
  });
});

describe("placeNameOfRow and the mappers", () => {
  it("reads a stored row: the name stored in the language, else the default, else the category", async () => {
    await setLanguage("de");
    expect(placeNameOfRow({ name: "Munich", names: { de: "München" } })).toBe("München");
    expect(placeNameOfRow({ name: "Munich", names: { de: "München" } }, "en")).toBe("Munich");
    expect(placeNameOfRow({ name: "", category: "cinema" })).toBe("Kino");
    expect(placeNameOfRow({ id: "x" })).toBe("");
  });

  it("marks an unnamed API place so a cache keeps the raw empty name", () => {
    expect(withPlaceName({ name: "", category: "dump_station" })).toMatchObject({ name: "Dump station", unnamed: true });
    expect(withPlaceName({ name: "Hotel", category: "hotel" })).not.toHaveProperty("unnamed");
  });
});
