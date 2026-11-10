import { describe, expect, it } from "vitest";
import { currencyExponent, fromMinor, toMinor } from "./money";

describe("money", () => {
  it("uses ISO 4217 exponents", () => {
    expect(currencyExponent("EUR")).toBe(2);
    expect(currencyExponent("jpy")).toBe(0);
    expect(currencyExponent("KWD")).toBe(3);
  });
  it("converts EUR with two decimals", () => {
    expect(toMinor(45.5, "EUR")).toBe(4550);
    expect(fromMinor(4550, "EUR")).toBe(45.5);
  });
  it("converts JPY without decimals", () => {
    expect(toMinor(5000, "JPY")).toBe(5000);
    expect(fromMinor(5000, "JPY")).toBe(5000);
  });
  it("covers other zero- and four-decimal currencies", () => {
    expect(toMinor(50000, "VND")).toBe(50000);
    expect(currencyExponent("CLP")).toBe(0);
    expect(currencyExponent("CLF")).toBe(4);
  });
  it("converts KWD with three decimals", () => {
    expect(toMinor(1.234, "KWD")).toBe(1234);
  });
});
