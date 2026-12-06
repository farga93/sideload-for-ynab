import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROFILES } from "../src/core/catalogData";
import { detectProfiles, expandFiles, parseExport, prepare, readStatements, type InputFile } from "../src/core/pipeline";
import type { ParsedRow } from "../src/core/types";

/**
 * Regression check on real exports placed in private/ (git-ignored).
 * Skipped automatically when there are no files, e.g. on a public clone.
 * Assertions only check the shape: no real amount or label appears in test output.
 */
const dir = new URL("../private/", import.meta.url);
const all = existsSync(dir) ? readdirSync(dir) : [];
const exports = all.filter((f) => /\.(csv|xlsx)$/i.test(f));
const statements = all.filter((f) => /\.(xml|zip)$/i.test(f));
const read = (file: string): InputFile => ({ name: file, bytes: new Uint8Array(readFileSync(new URL(file, dir))) });
const camtProfile = PROFILES.find((p) => p.parser === "camt053")!;
const isCamt = (f: InputFile) => detectProfiles(PROFILES, f.name, f.bytes)[0]?.profile === camtProfile;
/** Statements of the files, as the page reads them: other files of an archive left aside. */
const statementFiles = (files: InputFile[]) => expandFiles(files).filter((f) => !f.archive || isCamt(f));

function checkRows(rows: ParsedRow[]): void {
  for (const row of rows) {
    expect(row.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isSafeInteger(row.amount) && row.amount !== 0 && row.amount % 10 === 0).toBe(true);
    expect(row.payee.length).toBeGreaterThan(0);
  }
}

describe.skipIf(exports.length === 0)("real exports (private/)", () => {
  it.each(exports.map((f, i) => [`file ${i + 1}`, f] as const))("%s parses without unreadable rows", (_, file) => {
    const { bytes } = read(file);
    const profile = detectProfiles(PROFILES, file, bytes)[0]?.profile;
    expect(profile?.unsupported).toBeUndefined();
    const result = parseExport(bytes, profile!);
    expect(result.rows.length).toBeGreaterThan(0);
    checkRows(result.rows);
    expect(result.skipped.filter((s) => /unreadable|missing/i.test(s.reason))).toHaveLength(0);
  });
});

describe.skipIf(statements.length === 0)("real camt.053 statements (private/)", () => {
  it.each(statements.map((f, i) => [`statement file ${i + 1}`, f] as const))("%s is read", (_, file) => {
    const files = statementFiles([read(file)]);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(isCamt(f)).toBe(true);
    const parts = readStatements(files, camtProfile.name);
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) {
      checkRows(part.result.rows);
      expect(part.result.skipped.filter((s) => /unreadable|missing/i.test(s.reason))).toHaveLength(0);
    }
  });

  const xlsxFiles = exports.filter((f) => /\.xlsx$/i.test(f));
  it.skipIf(xlsxFiles.length === 0)("gives the import_ids of the xlsx exports for the operations both list", () => {
    // Every xlsx and camt file of an account, read together; compared on the days both cover.
    const bcv = PROFILES.find((p) => p.name === "CH BCV")!;
    const options = { budgetCurrency: "CHF", rates: {} };
    const parts = readStatements(statementFiles(statements.map(read)), camtProfile.name);
    const xlsxIds = xlsxFiles.map((f) => prepare(parseExport(read(f).bytes, bcv), options).transactions);
    let compared = 0;
    for (const part of parts) {
      const camt = prepare(part.result, options).transactions;
      for (const xlsx of xlsxIds) {
        // Days both list, compared only when the amounts match (the xlsx may be another account).
        const xlsxDays = new Set(xlsx.map((t) => t.date));
        const both = camt.filter((t) => xlsxDays.has(t.date));
        const camtDays = new Set(both.map((t) => t.date));
        const other = xlsx.filter((t) => camtDays.has(t.date));
        const amounts = (list: typeof camt) => list.map((t) => `${t.date}:${t.amount}`).sort().join();
        if (!both.length || amounts(both) !== amounts(other)) continue;
        // Counts only: a failure must not print the IDs, which hold real dates and amounts.
        const ids = new Set(other.map((t) => t.import_id));
        expect(both.filter((t) => ids.has(t.import_id)).length).toBe(both.length);
        // Same-day, same-amount operations are numbered in file order: it must be the same in
        // both formats, or an operation would take another's import_id. Payees are compared
        // on their first letters (xlsx labels are truncated, transfers named differently).
        const initials = (t: { payee_name: string }) => t.payee_name.normalize("NFD").replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 4);
        const pairs = new Set(other.map((t) => `${t.import_id}>${initials(t)}`));
        const swapped = both.filter((t) => !pairs.has(`${t.import_id}>${initials(t)}`)).length;
        const comparable = [...new Set(both.map(initials))].sort().join() === [...new Set(other.map(initials))].sort().join();
        if (comparable) expect(swapped).toBe(0);
        compared += both.length;
      }
    }
    expect(compared).toBeGreaterThan(0);
  });
});
