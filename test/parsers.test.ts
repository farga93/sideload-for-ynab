import type { RateTable } from "../src/core/fx";
import type { ParseResult } from "../src/core/types";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCsv } from "../src/core/csv";
import { parseBcv, splitLabel } from "../src/core/parsers/bcv";
import { PROFILES } from "../src/core/catalogData";
import {
  currencyRoutes,
  detectProfiles,
  foreignRange,
  MAX_MEMO,
  parseExport,
  prepare,
  routeTransactions,
  suggestAccount,
  truncate,
  withAccountCurrency,
} from "../src/core/pipeline";
import { readFirstSheet } from "../src/core/xlsx";
import { buildBcvXlsx, buildXlsx } from "./helpers/bcvXlsx";

const yuhBytes = new Uint8Array(readFileSync(new URL("./fixtures/yuh.csv", import.meta.url)));
const yuhText = new TextDecoder().decode(yuhBytes);
const yuhProfile = PROFILES.find((p) => p.name === "CH Yuh")!;
const parseYuh = (text: string) => parseExport(new TextEncoder().encode(text), yuhProfile);

const bcvBytes = buildBcvXlsx([
  { date: "13.11.2026", label: "Caisse de pension Exe", debit: "154.43" },
  { date: "13.11.2026", label: "PMT TWINT PARKING EXEMPLE", debit: "16.300000000000001" },
  { date: "12.11.2026", label: "PMT CARTE LIBRAIRIE & CIE", debit: "5.0" },
  { date: "10.11.2026", label: "PMT E-COM Service Cloud", debit: "5.0" },
  { date: "10.11.2026", label: "EMPLOYEUR EXEMPLE SA", credit: "8000.0" },
  { date: "09.11.2026", label: "Assurance Exemple", credit: "57.55" },
  { date: "", label: "Solde final" },
  { date: "08/11/2026", label: "Malformed date", debit: "1.0" },
]);

describe("parseCsv", () => {
  it("handles BOM, doubled quotes, delimiter and CRLF", () => {
    expect(parseCsv('\ufeffa;"b;""c""";d\r\n1;2;3', ";")).toEqual([
      { line: 1, fields: ["a", 'b;"c"', "d"] },
      { line: 2, fields: ["1", "2", "3"] },
    ]);
  });

  it("keeps the starting line of records after a multi-line quoted field", () => {
    expect(parseCsv('h\n"a\r\nb"\nc\n', ";").map((r) => r.line)).toEqual([1, 2, 4]);
  });
});

describe("CH Yuh format", () => {
  const result = parseExport(yuhBytes, yuhProfile);

  it("reads every currency with RECIPIENT as payee and the activity name and locality as memo", () => {
    expect(result.profile).toBe("CH Yuh");
    expect(result.rows).toEqual([
      { date: "2026-11-06", amount: -6700, currency: "CHF", payee: "BOULANGERIEDUCOIN", memo: "Twint à BOULANGERIEDUCOIN", line: 2 },
      { date: "2026-11-06", amount: -1790, currency: "CHF", payee: "EPICERIEDUCOIN", memo: "Twint à EPICERIEDUCOIN", line: 3 },
      { date: "2026-11-06", amount: -1790, currency: "CHF", payee: "EPICERIEDUCOIN", memo: "Twint à EPICERIEDUCOIN", line: 4 },
      { date: "2026-11-07", amount: -12500, currency: "EUR", payee: "Librairie Exemple", memo: "Librairie Exemple LYON, FR", line: 5 },
      { date: "2026-11-08", amount: -36800, currency: "CHF", payee: "Opérateur Mobile SA", memo: "Transfert à Opérateur Mobile SA", line: 6 },
      { date: "2026-11-09", amount: 18490, currency: "EUR", payee: "Remboursement Exemple", memo: "Remboursement Exemple NICE, FR", line: 7 },
      { date: "2026-11-12", amount: -80000, currency: "USD", payee: "Hôtel Exemple", memo: "Hôtel Exemple NEW YORK, US", line: 10 },
    ]);
  });

  it("skips exchanges and securities with the reason from the format's skip rules", () => {
    expect(result.skipped.map(({ line, reason }) => ({ line, reason }))).toEqual([
      { line: 8, reason: "Currency exchange" },
      { line: 9, reason: "Securities trade" },
    ]);
  });

  it("reports real file lines when a field spans several lines", () => {
    const header = yuhText.split("\n")[0]!;
    const multiLine = `${header}\n06/11/2026;PAYMENT_TRANSACTION_OUT;"Twint\nà X";-1.00;CHF;;;;;"X";;0;;;;\n07/11/2026;X;"Y";;;;;;;"Y";;0;;;;\n`;
    expect(parseYuh(multiLine).skipped).toMatchObject([{ line: 4, reason: "Row without amount" }]);
  });

  it("falls back to SENDER when RECIPIENT is empty", () => {
    const header = yuhText.split("\n")[0]!;
    const row = `${header}\n09/11/2026;PAYMENT_TRANSACTION_IN;"""Transfert de X""";;;100.00;CHF;;;;"""Payer Exemple""";0;;;;\n`;
    expect(parseYuh(row).rows.map((r) => r.payee)).toEqual(["Payer Exemple"]);
  });

  it("rejects a file without the columns its skip rules need", () => {
    expect(() => parseYuh("DATE;ACTIVITY TYPE\n01/01/2026;X")).toThrow(/not found in the file's header/);
  });
});

describe("readFirstSheet", () => {
  it("returns cells as text with XML entities decoded", () => {
    const rows = readFirstSheet(bcvBytes);
    expect(rows.find((r) => r.row === 12)?.cells.slice(0, 3)).toEqual(["12.11.2026", "PMT CARTE LIBRAIRIE & CIE", "5.0"]);
  });

  it("keeps shared-string indexes with empty <si/> and <t/> entries", () => {
    const xlsx = buildXlsx(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>',
      '<si/><si><r><t/></r><r><t>CO</t></r><r><t xml:space="preserve">OP</t></r></si><si><t>LAST</t></si>',
    );
    expect(readFirstSheet(xlsx)[0]?.cells).toEqual(["", "COOP", "LAST"]);
  });
});

describe("parseBcv", () => {
  const result = parseBcv(bcvBytes);

  it("reads debits (negative) and credits oldest first, in the account's currency, moving the PMT prefix to the memo", () => {
    expect(result.profile).toBe("CH BCV");
    expect(result.rows.map(({ line: _line, ...row }) => row)).toEqual([
      { date: "2026-11-09", amount: 57550, currency: "", payee: "Assurance Exemple", memo: undefined },
      { date: "2026-11-10", amount: 8000000, currency: "", payee: "EMPLOYEUR EXEMPLE SA", memo: undefined },
      { date: "2026-11-10", amount: -5000, currency: "", payee: "Service Cloud", memo: "E-commerce" },
      { date: "2026-11-12", amount: -5000, currency: "", payee: "LIBRAIRIE & CIE", memo: "Card" },
      { date: "2026-11-13", amount: -16300, currency: "", payee: "PARKING EXEMPLE", memo: "Twint" },
      { date: "2026-11-13", amount: -154430, currency: "", payee: "Caisse de pension Exe", memo: undefined },
    ]);
  });

  it("keeps import_ids stable when a later export adds a same-day, same-amount operation", () => {
    const ids = (ops: Parameters<typeof buildBcvXlsx>[0]) =>
      prepare(parseBcv(buildBcvXlsx(ops)), { budgetCurrency: "CHF", rates: {} }).transactions.map((t) => `${t.payee_name} ${t.import_id}`);
    const a = { date: "11.11.2026", label: "PMT TWINT CAFE A", debit: "5.0" };
    const b = { date: "11.11.2026", label: "PMT TWINT CAFE B", debit: "5.0" };
    expect(ids([a])).toEqual(["CAFE A YNAB:-5000:2026-11-11:1"]);
    // B happened later that day, so the export lists it above A.
    expect(ids([b, a])).toEqual(["CAFE A YNAB:-5000:2026-11-11:1", "CAFE B YNAB:-5000:2026-11-11:2"]);
  });

  it("rejects an xlsx file that is not a BCV export", () => {
    expect(() => parseBcv(buildXlsx('<row r="1"><c r="A1" t="s"><v>0</v></c></row>', "<si><t>Other</t></si>"))).toThrow(
      /Unrecognized xlsx file/,
    );
  });

  it("reports rows without amount or unreadable", () => {
    expect(result.skipped.map(({ line, reason }) => ({ line, reason }))).toEqual([
      { line: 16, reason: "Row without amount" },
      { line: 17, reason: 'Unreadable date: "08/11/2026"' },
    ]);
  });

  it("keeps an unknown payment code as is", () => {
    expect(splitLabel("PMT LSV Assurance")).toEqual({ payee: "Assurance", method: "LSV" });
  });
});

describe("detectProfiles", () => {
  const names = (filename: string, bytes: Uint8Array) =>
    detectProfiles(PROFILES, filename, bytes).map((m) => `${m.profile.name} (${m.by})`);

  it("recognizes Yuh and BCV from the content, whatever the file name", () => {
    expect(names("download (3).csv", yuhBytes)).toEqual(["CH Yuh (content)"]);
    expect(names("download.xlsx", bcvBytes)).toEqual(["CH BCV (content)"]);
  });

  it("recognizes bank2ynab formats from the file name", () => {
    expect(names("SC-Transactions_2026-02-16_06-56-22.csv", new TextEncoder().encode("x"))).toEqual([
      "CH SwissCard (filename)",
    ]);
  });

  it("finds nothing for an unknown file", () => {
    expect(names("notes.csv", new TextEncoder().encode("a;b;c"))).toEqual([]);
  });
});

describe("prepare", () => {
  // 2026-11-07 is a Saturday: Friday the 6th's rate applies.
  const rates = { "2026-11-06": { CHF: 0.9312 }, "2026-11-09": { CHF: 0.93 } };
  const chf = (r: RateTable = {}, ratesError?: string) => ({ budgetCurrency: "CHF", rates: r, ratesError });
  const result = parseExport(yuhBytes, yuhProfile);

  it("only requests rates for the currencies and period of the rows to convert", () => {
    expect(foreignRange(result.rows, "CHF")).toEqual({ currencies: ["EUR", "USD"], from: "2026-11-07", to: "2026-11-12" });
    expect(foreignRange(result.rows, "EUR")).toEqual({ currencies: ["CHF", "USD"], from: "2026-11-06", to: "2026-11-12" });
    expect(foreignRange(parseBcv(bcvBytes).rows, "CHF")).toBeUndefined();
  });

  it("converts EUR to CHF and assigns stable import_ids", () => {
    const { transactions } = prepare(result, chf(rates));
    expect(transactions.map((t) => [t.import_id, t.payee_name, t.memo])).toEqual([
      ["YNAB:-6700:2026-11-06:1", "BOULANGERIEDUCOIN", "Twint à BOULANGERIEDUCOIN"],
      ["YNAB:-1790:2026-11-06:1", "EPICERIEDUCOIN", "Twint à EPICERIEDUCOIN"],
      ["YNAB:-1790:2026-11-06:2", "EPICERIEDUCOIN", "Twint à EPICERIEDUCOIN"],
      ["EUR:-12500:2026-11-07:1", "Librairie Exemple", "Librairie Exemple LYON, FR · 12.50 EUR @ 0.9312"],
      ["YNAB:-36800:2026-11-08:1", "Opérateur Mobile SA", "Transfert à Opérateur Mobile SA"],
      ["EUR:18490:2026-11-09:1", "Remboursement Exemple", "Remboursement Exemple NICE, FR · 18.49 EUR @ 0.9300"],
    ]);
  });

  it("sorts transactions by ascending date", () => {
    const dates = prepare(parseBcv(bcvBytes), chf()).transactions.map((t) => t.date);
    expect(dates).toEqual([...dates].sort());
  });

  it("skips an EUR row without an available rate instead of importing it in EUR", () => {
    const { transactions, skipped } = prepare(result, chf());
    expect(transactions).toHaveLength(4);
    expect(skipped.filter((s) => /No ECB rate for CHF/.test(s.reason))).toHaveLength(2);
  });

  it("flags rows in an unknown currency (no account chosen) without converting them", () => {
    const rows = [{ date: "2026-11-10", amount: -5000, currency: "", payee: "X" }];
    const prepared = prepare({ profile: "test", rows, skipped: [] }, chf());
    expect(prepared.unknownCurrency).toBe(true);
    expect(prepared.transactions.map((t) => t.amount)).toEqual([-5000]);
    expect(prepare(parseExport(yuhBytes, yuhProfile), chf()).unknownCurrency).toBe(false);
    expect(prepare(parseBcv(bcvBytes), chf()).unknownCurrency).toBe(true);
    expect(prepare(withAccountCurrency(parseBcv(bcvBytes), "CHF"), chf()).unknownCurrency).toBe(false);
  });

  it("gives the BCV rows of a CHF account the same import_ids as before accounts were configurable", () => {
    const ids = prepare(withAccountCurrency(parseBcv(bcvBytes), "CHF"), chf()).transactions.map((t) => t.import_id);
    expect(ids.every((id) => id.startsWith("YNAB:"))).toBe(true);
    expect(ids).toEqual(prepare(parseBcv(bcvBytes), chf()).transactions.map((t) => t.import_id));
  });

  it("converts the rows of an EUR account, numbered in the EUR namespace", () => {
    const { transactions } = prepare(withAccountCurrency(parseBcv(bcvBytes), "EUR"), chf({ "2026-11-09": { CHF: 0.93 } }));
    expect(transactions[0]).toMatchObject({ amount: 53520, import_id: "EUR:57550:2026-11-09:1" });
  });

  it("still imports the CHF rows when the rates could not be fetched", () => {
    const { transactions, skipped } = prepare(result, chf({}, "ECB rates unavailable (HTTP 503)"));
    expect(transactions).toHaveLength(4);
    // The two EUR rows and the USD row.
    expect(skipped.filter((s) => s.reason.startsWith("ECB rates unavailable (HTTP 503)"))).toHaveLength(3);
  });

  it("keeps CHF import_ids unchanged whether or not a same-day EUR row could be converted", () => {
    const parsed = (rows: ParseResult["rows"]): ParseResult => ({ profile: "test", rows, skipped: [] });
    const eur = { date: "2026-11-10", amount: -5380, currency: "EUR", payee: "EUR SHOP" };
    const chfRow = { date: "2026-11-10", amount: -5000, currency: "CHF", payee: "CHF SHOP" };
    const before = prepare(parsed([eur, chfRow]), chf()); // rate not published yet: EUR row skipped
    const after = prepare(parsed([eur, chfRow]), chf({ "2026-11-10": { CHF: 0.9294 } })); // converts to -5.00 CHF
    expect(before.transactions.map((t) => t.import_id)).toEqual(["YNAB:-5000:2026-11-10:1"]);
    expect(after.transactions.map((t) => [t.amount, t.import_id])).toEqual([
      [-5000, "EUR:-5380:2026-11-10:1"],
      [-5000, "YNAB:-5000:2026-11-10:1"],
    ]);
  });

  it("truncates long payees and memos to YNAB's limits, keeping the FX note", () => {
    const row = { date: "2026-11-09", amount: -1000, currency: "EUR", payee: "P".repeat(300), memo: "M".repeat(600) };
    const [t] = prepare({ profile: "test", rows: [row], skipped: [] }, chf({ "2026-11-09": { CHF: 0.93 } })).transactions;
    expect(t!.payee_name).toHaveLength(200);
    expect(t!.memo!.length).toBeLessThanOrEqual(MAX_MEMO);
    expect(t!.memo).toMatch(/· 1\.00 EUR @ 0\.9300$/);
  });

  it("converts any ECB currency, numbered in its own namespace", () => {
    // 2026-11-12: 1 EUR = 0.93 CHF = 1.10 USD, so -80.00 USD = -67.64 CHF.
    const table = { ...rates, "2026-11-12": { CHF: 0.93, USD: 1.1 } };
    const usd = prepare(result, chf(table)).transactions.find((t) => t.import_id.startsWith("USD:"));
    expect(usd).toMatchObject({
      import_id: "USD:-80000:2026-11-12:1",
      amount: -67640,
      memo: "Hôtel Exemple NEW YORK, US · 80.00 USD @ 0.8455",
    });
  });

  it("skips a currency the ECB does not publish", () => {
    const row = { date: "2026-11-12", amount: -1000, currency: "XYZ", payee: "X" };
    const { skipped } = prepare({ profile: "test", rows: [row], skipped: [] }, chf({ "2026-11-12": { CHF: 0.93 } }));
    expect(skipped.map((s) => s.reason)).toEqual(["No ECB rate for XYZ"]);
  });

  it("skips a currency that is not an ISO code without asking for its rate", () => {
    const rows = [
      { date: "2026-11-12", amount: -1000, currency: "USD&base=GBP", payee: "X" },
      { date: "2026-11-12", amount: -2000, currency: "€", payee: "Y" },
    ];
    expect(foreignRange(rows, "CHF")).toBeUndefined();
    const { skipped } = prepare({ profile: "test", rows, skipped: [] }, chf({}, "ECB rates unavailable (HTTP 503)"));
    expect(skipped.map((s) => s.reason)).toEqual(["Unsupported currency: USD&base=GBP", "Unsupported currency: €"]);
  });

  it("converts into an EUR budget, the budget's rows keeping the YNAB namespace", () => {
    const table = { "2026-11-09": { CHF: 0.93 } };
    const prepared = prepare(withAccountCurrency(parseBcv(bcvBytes), "CHF"), { budgetCurrency: "EUR", rates: table });
    // 57.55 CHF / 0.93 = 61.88 EUR
    expect(prepared.transactions[0]).toMatchObject({ amount: 61880, import_id: "CHF:57550:2026-11-09:1" });
    const eur = prepare(withAccountCurrency(parseBcv(bcvBytes), "EUR"), { budgetCurrency: "EUR", rates: {} });
    expect(eur.transactions[0]).toMatchObject({ amount: 57550, import_id: "YNAB:57550:2026-11-09:1" });
  });

  it("converts nothing and sends nothing while the budget currency is unknown", () => {
    const prepared = prepare(result, { budgetCurrency: undefined, rates: {} });
    expect(prepared.unknownCurrency).toBe(true);
    expect(prepared.skipped).toHaveLength(result.skipped.length);
  });
});

describe("truncate", () => {
  it("does not split a character made of two UTF-16 units", () => {
    expect(truncate("ab\u{1F600}cd", 4)).toBe("ab\u2026");
    expect(truncate("abc", 3)).toBe("abc");
  });
});

describe("withAccountCurrency", () => {
  const result: ParseResult = {
    profile: "test",
    rows: [
      { date: "2026-11-10", amount: -5000, currency: "", payee: "A" },
      { date: "2026-11-10", amount: -5000, currency: "EUR", payee: "B" },
    ],
    skipped: [],
  };

  it("gives rows without a currency the account's, and keeps a currency read from the file", () => {
    expect(withAccountCurrency(result, "CHF").rows.map((r) => r.currency)).toEqual(["CHF", "EUR"]);
  });

  it("leaves the rows as read without an account", () => {
    expect(withAccountCurrency(result, undefined)).toBe(result);
  });
});

describe("suggestAccount", () => {
  const accounts = [
    { key: "yuh", label: "Yuh", currency: "CHF", formats: ["CH Yuh"] },
    { key: "bcv", label: "BCV private", currency: "CHF", formats: ["CH BCV"] },
    { key: "bcv-savings", label: "BCV savings", currency: "CHF", formats: ["CH BCV"] },
  ];

  it("prefers the account last chosen for the format", () => {
    expect(suggestAccount(accounts, "CH BCV", "bcv-savings")?.key).toBe("bcv-savings");
  });

  it("falls back to the first account configured for the format", () => {
    expect(suggestAccount(accounts, "CH BCV")?.key).toBe("bcv");
    expect(suggestAccount(accounts, "CH BCV", "removed-account")?.key).toBe("bcv");
  });

  it("proposes nothing for a format no account is configured for", () => {
    expect(suggestAccount(accounts, "CH UBS Checking account")).toBeUndefined();
  });
});

describe("split by currency", () => {
  const account = (key: string, currency: string, formats: string[]) => ({ key, label: key, currency, formats });
  const yuhChf = account("yuh-chf", "CHF", ["CH Yuh"]);
  const yuhEur = account("yuh-eur", "EUR", ["CH Yuh"]);
  const bcv = account("bcv", "CHF", ["CH BCV"]);
  const bcvSavings = account("bcv-savings", "CHF", ["CH BCV"]);
  const accounts = [bcv, bcvSavings, yuhEur, yuhChf];

  // Business days 2026-11-06 → 12; the weekend falls back to Friday's fixing.
  const rates: RateTable = Object.fromEntries(
    ["2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12"].map((d) => [d, { CHF: 0.93, USD: 1.1 }]),
  );
  const prepared = prepare(withAccountCurrency(parseExport(yuhBytes, yuhProfile), "CHF"), {
    budgetCurrency: "CHF",
    rates,
  });
  const ids = (currencies: string[]) =>
    prepared.transactions.filter((t) => currencies.includes(t.currency)).map((t) => t.import_id);

  it("routes each currency to the format's account in that currency", () => {
    const routes = currencyRoutes(accounts, "CH Yuh", yuhChf, "CHF")!;
    expect([...routes.byCurrency].map(([c, a]) => [c, a.key])).toEqual([
      ["EUR", "yuh-eur"],
      ["CHF", "yuh-chf"],
    ]);
    expect(routes.fallback.key).toBe("yuh-chf");
  });

  it("does not split when the format's accounts share one currency, or the chosen account is not the format's", () => {
    expect(currencyRoutes(accounts, "CH BCV", bcvSavings, "CHF")).toBeUndefined();
    expect(currencyRoutes(accounts, "CH Yuh", bcv, "CHF")).toBeUndefined();
    expect(currencyRoutes(accounts, "CH Yuh", undefined, "CHF")).toBeUndefined();
  });

  it("routes the same way whichever of the format's accounts is chosen, so YNAB can detect duplicates", () => {
    const yuhChf2 = account("yuh-chf-2", "CHF", ["CH Yuh"]);
    const list = [yuhChf, yuhEur, yuhChf2];
    const keys = (chosen: typeof yuhChf) =>
      routeTransactions(prepared.transactions, currencyRoutes(list, "CH Yuh", chosen, "CHF"), chosen).map((g) => [
        g.account.key,
        g.transactions.map((t) => t.import_id),
      ]);
    expect(keys(yuhEur)).toEqual(keys(yuhChf));
    expect(keys(yuhChf2)).toEqual(keys(yuhChf));
  });

  it("sends EUR rows to the EUR account, and CHF and other currencies to the budget-currency account", () => {
    const groups = routeTransactions(prepared.transactions, currencyRoutes(accounts, "CH Yuh", yuhEur, "CHF"), yuhEur);
    expect(groups.map((g) => g.account.key)).toEqual(["yuh-eur", "yuh-chf"]);
    const [eur, chf] = groups;
    expect(eur!.transactions.map((t) => t.import_id)).toEqual(ids(["EUR"]));
    expect(chf!.transactions.map((t) => t.import_id)).toEqual(ids(["CHF", "USD"]));
    expect(ids(["USD"])).toHaveLength(1);
    // Nothing lost or sent twice, and the routing currency is not sent.
    const sent = groups.flatMap((g) => g.transactions);
    expect(sent.map((t) => t.import_id).sort()).toEqual(prepared.transactions.map((t) => t.import_id).sort());
    expect(sent.every((t) => !("currency" in t))).toBe(true);
  });

  it("falls back to the format's first account without one in the budget currency", () => {
    const routes = currencyRoutes([yuhEur, account("yuh-gbp", "GBP", ["CH Yuh"])], "CH Yuh", yuhEur, "CHF");
    expect(routes?.fallback.key).toBe("yuh-eur");
  });

  it("keeps the same import_ids whether the file is split or not", () => {
    const whole = routeTransactions(prepared.transactions, undefined, yuhChf);
    expect(whole).toHaveLength(1);
    const split = routeTransactions(prepared.transactions, currencyRoutes(accounts, "CH Yuh", yuhChf, "CHF"), yuhChf);
    expect(split.flatMap((g) => g.transactions).map((t) => t.import_id).sort()).toEqual(
      whole[0]!.transactions.map((t) => t.import_id).sort(),
    );
  });
});
