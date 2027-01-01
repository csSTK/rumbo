import { describe, expect, it } from "vitest";
import type { Bbox, PlaceBrief } from "../api";
import { inBbox, searchArea } from "./searchArea";

const place = (longitude: number, latitude: number, bbox?: Bbox): PlaceBrief =>
  ({ id: "p", name: "P", longitude, latitude, country_code: "CN", timezone: "Asia/Shanghai", ...(bbox ? { bbox } : {}) }) as PlaceBrief;

/** About 0.5 x 0.8 km. */
const DISTRICT: Bbox = [108.96, 34.215, 108.965, 34.222];
/** About 18 x 17 km around the district. */
const CITY: Bbox = [108.85, 34.18, 109.05, 34.33];
const stayPoint = [108.962, 34.218] as const;

const spanKm = ([w, s, e, n]: Bbox) => [((e < w ? e + 360 : e) - w) * 111.32 * Math.cos((((s + n) / 2) * Math.PI) / 180), (n - s) * 111.32];

describe("searchArea", () => {
  it("keeps a city-sized stay box", () => {
    expect(searchArea(place(...stayPoint, CITY), place(0, 0, [-1, -1, 1, 1]))).toEqual(CITY);
  });

  it("takes the destination box for a tiny stay box inside it", () => {
    expect(searchArea(place(...stayPoint, DISTRICT), place(108.94, 34.26, CITY))).toEqual(CITY);
  });

  it("grows a tiny stay box to about 20 km when the destination is another city", () => {
    const area = searchArea(place(...stayPoint, DISTRICT), place(116.4, 39.9, [116.2, 39.8, 116.6, 40.1]))!;
    for (const side of spanKm(area)) expect(side).toBeCloseTo(20, 0);
    expect(inBbox(area, [...stayPoint])).toBe(true);
  });

  it("grows a tiny destination box on a day without a stay", () => {
    const area = searchArea(undefined, place(...stayPoint, DISTRICT))!;
    for (const side of spanKm(area)) expect(side).toBeCloseTo(20, 0);
  });

  it("uses the destination box for a stay without one only when it contains the stay", () => {
    expect(searchArea(place(...stayPoint), place(108.94, 34.26, CITY))).toEqual(CITY);
    const elsewhere = searchArea(place(...stayPoint), place(116.4, 39.9, [116.2, 39.8, 116.6, 40.1]))!;
    expect(inBbox(elsewhere, [...stayPoint])).toBe(true);
    expect(inBbox(elsewhere, [116.4, 39.9])).toBe(false);
  });

  it("is null when no place has a box", () => {
    expect(searchArea(place(...stayPoint), place(0, 0))).toBeNull();
    expect(searchArea(undefined, place(0, 0))).toBeNull();
    expect(searchArea(undefined, null)).toBeNull();
  });

  it("wraps over the antimeridian", () => {
    const area = searchArea(place(179.99, -16.8, [179.985, -16.805, 179.995, -16.795]), null)!;
    expect(area[0]).toBeGreaterThan(area[2]);
    expect(inBbox(area, [-179.95, -16.8])).toBe(true);
    expect(inBbox(area, [0, -16.8])).toBe(false);
  });

  // Recorded MapTiler box of Hamburg (admin area incl. the North Sea, about 146 x 70 km).
  const HAMBURG: Bbox = [8.10449905693531, 53.39511185654728, 10.325280278921127, 54.02765001948981];

  it("replaces an admin-area box by an area of about 20 km around the place", () => {
    const area = searchArea(place(10.0013, 53.5502, HAMBURG), null)!;
    for (const side of spanKm(area)) expect(side).toBeCloseTo(20, 0);
    expect(inBbox(area, [10.0013, 53.5502])).toBe(true);
  });

  it("does not take an admin-area destination box for a tiny stay", () => {
    const area = searchArea(place(10.0, 53.55, [9.998, 53.548, 10.003, 53.553]), place(10.0013, 53.5502, HAMBURG))!;
    for (const side of spanKm(area)) expect(side).toBeCloseTo(20, 0);
  });

  it("keeps a normal city box", () => {
    const box: Bbox = [9.73, 53.4, 10.33, 53.74];
    expect(searchArea(place(10.0, 53.55, box), null)).toEqual(box);
  });
});
