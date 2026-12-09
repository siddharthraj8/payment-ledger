import { describe, expect, it } from "vitest";
import {
  formatMinorAmount,
  formatSignedMinorAmount,
  parseMajorToMinorString
} from "../src/lib/money.ts";

describe("money formatting and parsing", () => {
  it("parses major amounts to exact minor integer strings without float drift", () => {
    expect(parseMajorToMinorString("19.99")).toBe("1999");
    expect(parseMajorToMinorString("0.01")).toBe("1");
    expect(parseMajorToMinorString("100")).toBe("10000");
    expect(parseMajorToMinorString("100.5")).toBe("10050");
    expect(parseMajorToMinorString("90071992547409.95")).toBe("9007199254740995");
  });

  it("rejects zero, negative, invalid, or >2 decimal inputs", () => {
    for (const invalid of ["0", "0.00", "-10", "10.123", "1e4", "abc", ""]) {
      expect(parseMajorToMinorString(invalid)).toBeNull();
    }
  });

  it("formats minor integer strings including negatives and large bigints", () => {
    expect(formatMinorAmount("0", "INR")).toBe("₹0.00");
    expect(formatMinorAmount("1999", "USD")).toBe("$19.99");
    expect(formatMinorAmount("-500000", "EUR")).toBe("-€5,000.00");
    expect(formatMinorAmount("9007199254740995", "INR")).toBe("₹90,071,992,547,409.95");
    expect(formatSignedMinorAmount("250", "USD")).toBe("+$2.50");
    expect(formatSignedMinorAmount("-250", "USD")).toBe("-$2.50");
  });
});
