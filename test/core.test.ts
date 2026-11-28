import { describe, expect, it, vi } from "vitest";
import { formatAmount, parseBankAmount } from "../src/core/money";
import { assignImportIds } from "../src/core/importId";
import { convert, fetchRates, formatIn, rateFor, type RateTable } from "../src/core/fx";

describe("parseBankAmount without a known decimal separator", () => {
  it.each([
    ["-12.50", -12500],
    ["12,5", 12500],
    ["1'234.50", 1234500],
    ["1 234,50", 1234500],
    ["+3", 3000],
    ["−7.05", -7050],
    ["0.00", 0],
    ["-0.00", 0],
  ])("%s → %d", (text, expected) => {
    expect(parseBankAmount(text)).toBe(expected);
  });

  it.each(["abc", "12.5.3", "1.2345", "--3", "1,234", "-2.500"])("rejects \"%s\"", (text) => {
    expect(() => parseBankAmount(text)).toThrow(/Unreadable|Ambiguous/);
  });
});

describe("formatAmount", () => {
  it("formats milliunits as decimal text", () => {
    expect(formatAmount(-12500)).toBe("-12.50");
    expect(formatAmount(1234560)).toBe("1234.56");
    expect(formatAmount(50)).toBe("0.05");
  });
});

describe("assignImportIds", () => {
  it("numbers duplicates with the same amount and date", () => {
    const ids = assignImportIds([
      { date: "2026-11-02", amount: -4500 },
      { date: "2026-11-02", amount: -4500 },
      { date: "2026-11-03", amount: -4500 },
      { date: "2026-11-02", amount: -12000 },
    ]).map((t) => t.import_id);
    expect(ids).toEqual([
      "YNAB:-4500:2026-11-02:1",
      "YNAB:-4500:2026-11-02:2",
      "YNAB:-4500:2026-11-03:1",
      "YNAB:-12000:2026-11-02:1",
    ]);
  });

  it("gives a re-imported file the same IDs", () => {
    const rows = [
      { date: "2026-11-02", amount: -4500 },
      { date: "2026-11-02", amount: -4500 },
    ];
    expect(assignImportIds(rows)).toEqual(assignImportIds(rows));
  });
});

describe("currency conversion", () => {
  // 2026-11-06 is a Friday; the 7th and 8th are the weekend.
  const table = { "2026-11-05": { CHF: 0.93 }, "2026-11-06": { CHF: 0.9312, USD: 1.1, JPY: 160 } };

  it("uses the rate of the day", () => {
    expect(rateFor(table, "2026-11-06", "EUR", "CHF")).toEqual({ date: "2026-11-06", rate: 0.9312 });
  });

  it("computes cross rates through EUR", () => {
    expect(rateFor(table, "2026-11-06", "USD", "CHF").rate).toBeCloseTo(0.9312 / 1.1, 12);
    expect(rateFor(table, "2026-11-06", "CHF", "EUR").rate).toBeCloseTo(1 / 0.9312, 12);
  });

  it("fails for a currency missing on the fixing day", () => {
    expect(() => rateFor(table, "2026-11-05", "USD", "CHF")).toThrow("No ECB rate for USD on 2026-11-05");
  });

  it("says at once that a currency is never published, even for a recent row", () => {
    // Friday the 13th has no fixing yet, but CNH is in no day of the table.
    const recent = { "2026-11-12": { CHF: 0.93 } };
    expect(() => rateFor(recent, "2026-11-13", "CNH", "CHF")).toThrow("No ECB rate for CNH");
    expect(() => rateFor(recent, "2026-11-13", "EUR", "ARS")).toThrow("No ECB rate for ARS (the budget currency)");
  });

  it("falls back to the last business day on a weekend", () => {
    expect(rateFor(table, "2026-11-08", "EUR", "CHF").date).toBe("2026-11-06");
  });

  it("fails without a rate within 7 days", () => {
    expect(() => rateFor(table, "2026-11-20", "EUR", "CHF")).toThrow(/No EUR→CHF rate/);
  });

  it("refuses a fallback while the day's rate may not be published yet", () => {
    const rate = (t: RateTable, date: string) => rateFor(t, date, "EUR", "CHF");
    // Friday the 13th without its own rate and no later rate: probably not published yet.
    expect(() => rate({ "2026-11-12": { CHF: 0.93 } }, "2026-11-13")).toThrow(/not published yet/);
    // A later rate proves the 13th was a holiday: Thursday's rate is final.
    expect(rate({ "2026-11-12": { CHF: 0.93 }, "2026-11-16": { CHF: 0.94 } }, "2026-11-13").date).toBe("2026-11-12");
    // Saturday falls back to Thursday only because Friday's rate is missing: not final.
    expect(() => rate({ "2026-11-12": { CHF: 0.93 } }, "2026-11-14")).toThrow(/not published yet/);
  });

  it("rounds half-centimes away from zero, symmetrically for refunds", () => {
    // 10.00 EUR × 0.9375 = 9.375 CHF
    const table = { "2026-11-06": { CHF: 0.9375 } };
    expect(convert(-10000, "EUR", "CHF", table, "2026-11-06").amount).toBe(-9380);
    expect(convert(10000, "EUR", "CHF", table, "2026-11-06").amount).toBe(9380);
  });

  it("rounds to the centime and keeps the original amount in the memo", () => {
    // -12.50 EUR × 0.9312 = -11.64 CHF
    expect(convert(-12500, "EUR", "CHF", table, "2026-11-07")).toEqual({
      amount: -11640,
      note: "12.50 EUR @ 0.9312",
    });
  });

  it("rounds to the minor unit of the budget currency", () => {
    // 12.50 CHF × 160 / 0.9312 = 2147.766 JPY → 2148 JPY
    expect(convert(-12500, "CHF", "JPY", table, "2026-11-06")).toEqual({
      amount: -2148000,
      note: "12.50 CHF @ 171.8213",
    });
    // 1500 JPY × 0.9312 / 160 = 8.73 CHF, with a readable small rate
    expect(convert(-1500000, "JPY", "CHF", table, "2026-11-06")).toEqual({
      amount: -8730,
      note: "1500 JPY @ 0.005820",
    });
  });

  it("never sends a value that is not a currency code", async () => {
    const fetchFn = vi.fn(async () => Response.json({ rates: {} }));
    await fetchRates(["USD&base=GBP", "CHF", "€"], "2026-11-08", "2026-11-14", fetchFn as typeof fetch);
    expect(fetchFn).toHaveBeenCalledWith("https://api.frankfurter.dev/v1/2026-11-01..2026-11-14?base=EUR&symbols=CHF");
  });

  it("gives an empty table when the ECB publishes none of the currencies", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 404 }));
    expect(await fetchRates(["ARS"], "2026-11-08", "2026-11-14", fetchFn as typeof fetch)).toEqual({});
  });

  it.each([{ message: "x" }, { rates: { "2026-11-06": { CHF: "0.93" } } }, { rates: null }])(
    "rejects a malformed answer as a whole (%j)",
    async (body) => {
      const fetchFn = vi.fn(async () => Response.json(body));
      await expect(fetchRates(["CHF"], "2026-11-08", "2026-11-14", fetchFn as typeof fetch)).rejects.toThrow(
        "ECB rates unavailable (invalid response)",
      );
    },
  );

  it("formats amounts with the currency's minor digits, carrying over", () => {
    expect(formatIn(12999, "CHF")).toBe("13.00");
    expect(formatIn(-12500, "CHF")).toBe("-12.50");
    expect(formatIn(50, "CHF")).toBe("0.05");
    expect(formatIn(-1500000, "JPY")).toBe("-1500");
    expect(formatIn(-4, "CHF")).toBe("0.00");
  });

  it("queries Frankfurter once for all currencies, with a 7-day margin", async () => {
    const fetchFn = vi.fn(async () => Response.json({ rates: { "2026-11-06": { CHF: 0.9312, USD: 1.1 } } }));
    const rates = await fetchRates(["USD", "EUR", "CHF", "USD"], "2026-11-08", "2026-11-14", fetchFn as typeof fetch);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.frankfurter.dev/v1/2026-11-01..2026-11-14?base=EUR&symbols=CHF,USD",
    );
    expect(rates).toEqual({ "2026-11-06": { CHF: 0.9312, USD: 1.1 } });
  });
});
