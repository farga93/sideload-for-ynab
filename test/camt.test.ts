import { strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { PROFILES } from "../src/core/catalogData";
import { isCamt053, parseCamt053 } from "../src/core/parsers/camt053";
import { detectProfiles, expandFiles, parseExport, prepare, readStatements } from "../src/core/pipeline";
import { parseXml, textAt } from "../src/core/xml";
import { buildBcvXlsx } from "./helpers/bcvXlsx";
import { buildCamt, buildZip, camtBytes, type CamtEntry } from "./helpers/camt";

// Invented IBANs and counterparties.
const IBAN_A = "CH9300762011623852957";
const IBAN_B = "CH5604835012345678009";
const camtProfile = PROFILES.find((p) => p.parser === "camt053")!;
const week = (iban: string, entries: CamtEntry[], from = "2026-11-16", to = "2026-11-20") => ({ iban, from, to, entries });

describe("parseXml", () => {
  it("reads elements, attributes, entities, CDATA and drops namespace prefixes", () => {
    const doc = parseXml(
      `﻿<?xml version="1.0"?><!-- c --><a:Root xmlns:a="urn:x"><a:Name lang='fr'>Caf&#233; &amp; Th&eacute;&#x21;</a:Name>` +
        `<Empty/><Data><![CDATA[<raw> & text]]></Data></a:Root>`,
    );
    expect(doc.name).toBe("Root");
    expect(doc.attrs["xmlns:a"]).toBe("urn:x");
    expect(textAt(doc, "Name")).toBe("Café & Th&eacute;!");
    expect(doc.children[0]!.attrs.lang).toBe("fr");
    expect(textAt(doc, "Empty")).toBe("");
    expect(textAt(doc, "Data")).toBe("<raw> & text");
  });

  it.each([
    ["<a><b></a>", /unexpected/],
    ["<a>", /unclosed <a>/],
    ["<a/><b/>", /one root/],
    ['<!DOCTYPE a [<!ENTITY x "y">]><a/>', /DTD/],
  ])("rejects %s", (xml, message) => {
    expect(() => parseXml(xml)).toThrow(message);
  });
});

describe("parseCamt053", () => {
  const entries: CamtEntry[] = [
    { date: "2026-11-16", amount: "45.50", debit: true, party: "Société Exemple de Distribution Électrique SA", remittance: ["Facture 2026-11", "Client 42"], ref: "R1", info: "ORDRE PERMANENT SOCIETE EXEMPLE" },
    { date: "2026-11-17", amount: "1200", debit: false, party: "Employeur Fictif Sàrl", ref: "R2" },
    { date: "2026-11-18", amount: "12.80", debit: true, info: "PMT CARTE LIBRAIRIE EXEMPLE", ref: "R3" },
    { date: "2026-11-18", amount: "7.00", debit: true, info: "PMT TWINT CAFE DU COIN", ref: "R4", dateTime: true },
    { date: "2026-11-19", amount: "60.00", debit: true, info: "RETRAIT BANCOMAT EXEMPLE", ref: "R5" },
    { date: "2026-11-19", amount: "99.00", debit: true, info: "EN ATTENTE", status: "PDNG", ref: "R6" },
    { date: "2026-11-20", amount: "1.234", debit: true, info: "TROIS DECIMALES", ref: "R7" },
    { date: "2026-11-20", amount: "300.00", debit: true, batch: ["", "Bénéficiaire Deux"], info: "ORDRE GROUPE", ref: "R8" },
    { date: "2026-11-20", amount: "25.00", debit: true, currency: "EUR", info: "PMT CARTE BOUTIQUE PARIS", ref: "R9" },
  ];

  it.each(["08", "04"] as const)("reads booked entries of a camt.053.001.%s statement", (version) => {
    const [statement, ...others] = parseCamt053(camtBytes([week(IBAN_A, entries)], { version }));
    expect(others).toHaveLength(0);
    expect(statement!.account).toBe(IBAN_A);
    expect([statement!.from, statement!.to]).toEqual(["2026-11-16", "2026-11-20"]);
    expect(statement!.rows.map(({ date, amount, currency, payee, memo, ref }) => [date, amount, currency, payee, memo, ref])).toEqual([
      // Counterparty name in full; remittance information as memo.
      ["2026-11-16", -45500, "CHF", "Société Exemple de Distribution Électrique SA", "Facture 2026-11 Client 42", "R1"],
      ["2026-11-17", 1200000, "CHF", "Employeur Fictif Sàrl", undefined, "R2"],
      // Without a counterparty, the additional information as BCV's xlsx gives it.
      ["2026-11-18", -12800, "CHF", "LIBRAIRIE EXEMPLE", "Card", "R3"],
      ["2026-11-18", -7000, "CHF", "CAFE DU COIN", "Twint", "R4"],
      ["2026-11-19", -60000, "CHF", "RETRAIT BANCOMAT EXEMPLE", undefined, "R5"],
      // A batch booking stays one transaction; the first named counterparty is the payee.
      ["2026-11-20", -300000, "CHF", "Bénéficiaire Deux", "ORDRE GROUPE", "R8"],
      ["2026-11-20", -25000, "EUR", "BOUTIQUE PARIS", "Card", "R9"],
    ]);
    expect(statement!.skipped.map((s) => s.reason)).toEqual([
      "Entry not booked yet (PDNG)",
      'Unreadable amount: "1.234"',
    ]);
  });

  it("reads namespace prefixes and several statements in one file", () => {
    const bytes = camtBytes(
      [week(IBAN_A, [entries[0]!]), week(IBAN_B, [entries[1]!])],
      { prefix: "camt:" },
    );
    expect(isCamt053(bytes)).toBe(true);
    expect(parseCamt053(bytes).map((s) => [s.account, s.rows.length])).toEqual([
      [IBAN_A, 1],
      [IBAN_B, 1],
    ]);
  });

  it("reads a prefixed document whose first namespace declaration is not camt's", () => {
    const xml = buildCamt([week(IBAN_A, [entries[0]!])], { prefix: "ns2:" }).replace(
      "<ns2:Document xmlns:ns2=",
      '<ns2:Document xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ns2=',
    );
    const bytes = strToU8(xml);
    expect(isCamt053(bytes)).toBe(true);
    expect(parseCamt053(bytes)[0]!.rows).toHaveLength(1);
  });

  it("decodes the file with the encoding of its XML declaration", () => {
    const xml = buildCamt([week(IBAN_A, [{ ...entries[1]!, party: "Café Müller" }])]).replace(
      'encoding="UTF-8"',
      'encoding="ISO-8859-1"',
    );
    const latin1 = Uint8Array.from(xml, (c) => c.charCodeAt(0));
    expect(parseCamt053(latin1)[0]!.rows[0]!.payee).toBe("Café Müller");
  });

  it("reads amounts with zeros past the centimes and pays a batch to several parties as the bank describes it", () => {
    const [statement] = parseCamt053(
      camtBytes([
        week(IBAN_A, [
          { date: "2026-11-16", amount: "12.500", debit: true, info: "PMT CARTE KIOSQUE", ref: "A1" },
          { date: "2026-11-16", amount: "10.00000", debit: true, info: "PMT CARTE KIOSQUE", ref: "A2" },
          { date: "2026-11-17", amount: "900.00", debit: true, batch: ["Gérance Fictive SA", "Assurance Fictive"], info: "ORDRE GROUPE 2 PAIEMENTS", ref: "A3" },
        ]),
      ]),
    );
    expect(statement!.rows.map((r) => [r.amount, r.payee])).toEqual([
      [-12500, "KIOSQUE"],
      [-10000, "KIOSQUE"],
      [-900000, "ORDRE GROUPE 2 PAIEMENTS"],
    ]);
  });

  it("refuses other XML files", () => {
    const other = strToU8('<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09"/>');
    expect(isCamt053(other)).toBe(false);
    expect(() => parseCamt053(other)).toThrow(/Not a camt.053/);
  });
});

describe("camt.053 files together", () => {
  const day = (iban: string, date: string, list: CamtEntry[]) => week(iban, list, date, date);
  const e = (ref: string | undefined, date: string, amount: string, info = "PMT TWINT CAFE"): CamtEntry => ({
    date,
    amount,
    debit: true,
    info,
    ref,
  });

  it("is recognized from its content, whatever its name", () => {
    const bytes = camtBytes([day(IBAN_A, "2026-11-16", [e("R1", "2026-11-16", "5.00")])]);
    expect(detectProfiles(PROFILES, "statement.XML", bytes)[0]).toMatchObject({ profile: camtProfile, by: "content" });
  });

  it("groups statements by account and keeps an entry once when overlapping statements list it", () => {
    // BCV gives the day's statement and the week's statement: the same entry, same reference.
    const files = [
      { name: "day-a.xml", bytes: camtBytes([day(IBAN_A, "2026-11-16", [e("R1", "2026-11-16", "5.00")])]) },
      {
        name: "week-a.xml",
        bytes: camtBytes([week(IBAN_A, [e("R1", "2026-11-16", "5.00"), e("R2", "2026-11-18", "8.00")])]),
      },
      { name: "week-b.xml", bytes: camtBytes([week(IBAN_B, [e("R9", "2026-11-17", "3.00")])]) },
      { name: "empty-b.xml", bytes: camtBytes([day(IBAN_B, "2026-11-23", [])]) },
    ];
    const parts = readStatements(files, camtProfile.name);
    expect(parts.map((p) => [p.source, p.label, p.result.rows.length, p.duplicates])).toEqual([
      [IBAN_A, "account •••• 2957", 2, 1],
      [IBAN_B, "account •••• 8009", 1, 0],
    ]);
  });

  it("keeps identical entries of one statement, and drops them from another without a reference", () => {
    const twice = [e(undefined, "2026-11-16", "4.20"), e(undefined, "2026-11-16", "4.20")];
    const [part] = readStatements(
      [
        { name: "day.xml", bytes: camtBytes([day(IBAN_A, "2026-11-16", twice)]) },
        { name: "week.xml", bytes: camtBytes([week(IBAN_A, [...twice, e(undefined, "2026-11-16", "4.20")])]) },
      ],
      camtProfile.name,
    );
    // Two in the day's statement, three in the week's: three operations, two duplicates.
    expect([part!.result.rows.length, part!.duplicates]).toEqual([3, 2]);
  });

  it("does not take entries numbered per statement (NtryRef only) for duplicates", () => {
    const numbered = (date: string, amount: string): CamtEntry => ({ date, amount, debit: true, info: "PMT TWINT CAFE", entryRef: "1" });
    const [part] = readStatements(
      [
        { name: "d16.xml", bytes: camtBytes([day(IBAN_A, "2026-11-16", [numbered("2026-11-16", "5.00")])]) },
        { name: "d17.xml", bytes: camtBytes([day(IBAN_A, "2026-11-17", [numbered("2026-11-17", "9.00")])]) },
      ],
      camtProfile.name,
    );
    expect([part!.result.rows.length, part!.duplicates]).toEqual([2, 0]);
  });

  it("keeps two operations that share a reference but not their data", () => {
    const [part] = readStatements(
      [
        { name: "d16.xml", bytes: camtBytes([day(IBAN_A, "2026-11-16", [e("SAME", "2026-11-16", "10.00")])]) },
        { name: "d18.xml", bytes: camtBytes([day(IBAN_A, "2026-11-18", [e("SAME", "2026-11-18", "25.00")])]) },
      ],
      camtProfile.name,
    );
    expect([part!.result.rows.length, part!.duplicates]).toEqual([2, 0]);
  });

  it("matches a copy with a reference and one without", () => {
    const [part] = readStatements(
      [
        { name: "day.xml", bytes: camtBytes([day(IBAN_A, "2026-11-16", [e(undefined, "2026-11-16", "10.00")])]) },
        { name: "week.xml", bytes: camtBytes([week(IBAN_A, [e("R1", "2026-11-16", "10.00"), e("R2", "2026-11-17", "3.00")])]) },
      ],
      camtProfile.name,
    );
    expect([part!.result.rows.length, part!.duplicates]).toEqual([2, 1]);
  });

  it("never merges statements without an account identifier", () => {
    const anonymous = (date: string) => buildCamt([day("", date, [e(undefined, date, "5.00")])]).replace(/<Acct>.*?<\/Acct>/, "");
    const parts = readStatements(
      [
        { name: "x.xml", bytes: strToU8(anonymous("2026-11-16")) },
        { name: "y.xml", bytes: strToU8(anonymous("2026-11-16")) },
      ],
      camtProfile.name,
    );
    expect(parts.map((p) => [p.source, p.result.rows.length, p.duplicates])).toEqual([
      [undefined, 1, 0],
      [undefined, 1, 0],
    ]);
  });

  it("names the file of a row skipped later, e.g. without an exchange rate", () => {
    const eur = (date: string): CamtEntry => ({ ...e(`E${date}`, date, "4.00"), currency: "EUR" });
    const [part] = readStatements(
      [
        { name: "a.xml", bytes: camtBytes([day(IBAN_A, "2026-11-16", [eur("2026-11-16")])]) },
        { name: "b.xml", bytes: camtBytes([day(IBAN_A, "2026-11-17", [eur("2026-11-17")])]) },
      ],
      camtProfile.name,
    );
    const prepared = prepare(part!.result, { budgetCurrency: "CHF", rates: {}, ratesError: "offline" });
    expect(prepared.skipped.map((s) => [s.file, s.line])).toEqual([
      ["a.xml", 1],
      ["b.xml", 1],
    ]);
  });

  it("lists a skipped entry once, names its file, and not when a later statement booked it", () => {
    const pending: CamtEntry = { ...e("P1", "2026-11-16", "6.00"), status: "PDNG" };
    const bad: CamtEntry = e("B1", "2026-11-16", "1.234");
    const [part] = readStatements(
      [
        { name: "day.xml", bytes: camtBytes([day(IBAN_A, "2026-11-16", [pending, bad])]) },
        { name: "week.xml", bytes: camtBytes([week(IBAN_A, [{ ...pending, status: "BOOK" }, bad])]) },
      ],
      camtProfile.name,
    );
    expect(part!.result.rows).toHaveLength(1);
    expect(part!.result.skipped.map((s) => [s.file, s.line, s.reason])).toEqual([
      ["day.xml", 2, 'Unreadable amount: "1.234"'],
    ]);
  });

  it("expands a zip of statements, but not an xlsx workbook", () => {
    const zip = buildZip({
      "CAMT.053_A_2026-11-16.xml": buildCamt([day(IBAN_A, "2026-11-16", [e("R1", "2026-11-16", "5.00")])]),
      "CAMT.053_B_2026-11-16.xml": buildCamt([day(IBAN_B, "2026-11-16", [])]),
      "__MACOSX/._CAMT.053_A_2026-11-16.xml": "junk",
      "folder/": "",
    });
    const files = expandFiles([{ name: "e-documents.zip", bytes: zip }]);
    expect(files.map((f) => [f.name, f.archive])).toEqual([
      ["CAMT.053_A_2026-11-16.xml", "e-documents.zip"],
      ["CAMT.053_B_2026-11-16.xml", "e-documents.zip"],
    ]);
    const xlsx = buildBcvXlsx([{ date: "16.11.2026", label: "X", debit: "1.0" }]);
    expect(expandFiles([{ name: "liste.xlsx", bytes: xlsx }])).toEqual([{ name: "liste.xlsx", bytes: xlsx }]);
  });

  it("refuses a file that holds several accounts when read alone as one export", () => {
    const bytes = camtBytes([week(IBAN_A, []), week(IBAN_B, [])]);
    expect(() => parseExport(bytes, camtProfile)).toThrow(/several accounts/);
  });

  it("gives the same import_ids as BCV's xlsx export of the same operations", () => {
    const xlsx = buildBcvXlsx([
      { date: "18.11.2026", label: "PMT TWINT CAFE DU COIN", debit: "7.0" },
      { date: "18.11.2026", label: "PMT TWINT CAFE DU COIN", debit: "7.0" },
      { date: "17.11.2026", label: "EMPLOYEUR FICTIF SARL", credit: "1200.0" },
      { date: "16.11.2026", label: "SOCIETE EXEMPLE DE DIS", debit: "45.5" },
    ]);
    const camt = camtBytes([
      week(IBAN_A, [
        { date: "2026-11-16", amount: "45.50", debit: true, party: "Société Exemple de Distribution SA", ref: "R1" },
        { date: "2026-11-17", amount: "1200.00", debit: false, party: "Employeur Fictif Sàrl", ref: "R2" },
        { date: "2026-11-18", amount: "7.00", debit: true, info: "PMT TWINT CAFE DU COIN", ref: "R3" },
        { date: "2026-11-18", amount: "7.00", debit: true, info: "PMT TWINT CAFE DU COIN", ref: "R4" },
      ]),
    ]);
    const options = { budgetCurrency: "CHF", rates: {} };
    const fromXlsx = prepare(parseExport(xlsx, PROFILES.find((p) => p.name === "CH BCV")!), options);
    const [part] = readStatements([{ name: "s.xml", bytes: camt }], camtProfile.name);
    const fromCamt = prepare(part!.result, options);
    expect(fromCamt.transactions.map((t) => t.import_id)).toEqual(fromXlsx.transactions.map((t) => t.import_id));
    // Card and Twint payees are those of the xlsx import, so YNAB's payee rules keep working.
    expect(fromCamt.transactions.slice(2).map((t) => [t.payee_name, t.memo])).toEqual(
      fromXlsx.transactions.slice(2).map((t) => [t.payee_name, t.memo]),
    );
  });
});
