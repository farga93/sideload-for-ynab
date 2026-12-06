import type { BankProfile } from "./catalog";
import { profilesForFilename } from "./catalog";
import { convert, CURRENCY_CODE, type RateTable } from "./fx";
import { assignImportIds } from "./importId";
import { unzipSync } from "fflate";
import { isBcvExport, parseBcv } from "./parsers/bcv";
import { isCamt053, parseCamt053, type CamtStatement, type StatementRow, type StatementSkip } from "./parsers/camt053";
import { decodeText, parseWithProfile } from "./profile";
import type { AccountInfo, ParsedRow, ParseResult, PreparedTransaction, SkippedRow, Transaction } from "./types";

export interface ProfileMatch {
  profile: BankProfile;
  /** "content": recognized from the file itself, reliable; "filename": name pattern only. */
  by: "content" | "filename";
}

/**
 * Formats that can read a file, most likely first: formats recognized from the content
 * (BCV xlsx sheet, `Sideload Detect Header`), then formats whose file name pattern
 * matches, supported ones before unsupported ones.
 */
export function detectProfiles(profiles: BankProfile[], filename: string, bytes: Uint8Array): ProfileMatch[] {
  const byContent: BankProfile[] = [];
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    // An xlsx file is a zip archive: "PK" signature.
    if (isBcvExport(bytes)) byContent.push(...profiles.filter((p) => p.parser === "bcv"));
  } else if (isCamt053(bytes)) {
    byContent.push(...profiles.filter((p) => p.parser === "camt053"));
  } else {
    const firstLine = decodeText(bytes.subarray(0, 4096)).replace(/^\ufeff/, "").split(/\r?\n/, 1)[0] ?? "";
    byContent.push(...profiles.filter((p) => p.detectHeader?.test(firstLine)));
  }
  return [
    ...byContent.map((profile) => ({ profile, by: "content" as const })),
    ...profilesForFilename(profiles, filename)
      .filter((p) => !byContent.includes(p))
      .map((profile) => ({ profile, by: "filename" as const })),
  ];
}

/**
 * Reads a bank export with the given format. Rows without a currency in the file keep
 * currency "" (the account's currency): see `withAccountCurrency`.
 */
export function parseExport(bytes: Uint8Array, profile: BankProfile): ParseResult {
  if (profile.unsupported) throw new Error(`The "${profile.name}" format is not supported: ${profile.unsupported}`);
  if (profile.parser === "bcv") return { ...parseBcv(bytes), profile: profile.name };
  if (profile.parser === "camt053") {
    const parts = readStatements([{ name: "", bytes }], profile.name);
    if (parts.length > 1) throw new Error("This file holds statements of several accounts");
    return parts[0]?.result ?? { profile: profile.name, rows: [], skipped: [] };
  }
  return parseWithProfile(bytes, profile, { currency: "" });
}

export interface InputFile {
  name: string;
  bytes: Uint8Array;
  /** Name of the zip archive the file was taken from, if any. */
  archive?: string;
}

/** What the review screen reads separately: one file, or the statements of one account. */
export interface SourcePart {
  /** Account identifier found in the file (IBAN of a camt.053 statement), if any. */
  source?: string;
  /** Short name of that account for the screen, e.g. "account •••• 1234". */
  label?: string;
  result: ParseResult;
  /** Entries dropped because an overlapping statement already listed them. */
  duplicates: number;
}

/**
 * Replaces each zip archive by the files it holds (a BCV zip of camt.053 statements). An xlsx
 * workbook is a zip too and is kept as is. Folders and hidden files are left out.
 */
export function expandFiles(files: InputFile[]): InputFile[] {
  return files.flatMap((file) => {
    const { bytes } = file;
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return [file];
    const entries = unzipSync(bytes, {
      filter: (f) => !f.name.endsWith("/") && !f.name.split("/").some((part) => part.startsWith(".")),
    });
    if ("xl/workbook.xml" in entries || "[Content_Types].xml" in entries) return [file];
    return Object.entries(entries)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, content]) => ({ name: name.split("/").pop()!, bytes: content, archive: file.name }));
  });
}

/**
 * Reads camt.053 files together: their statements are grouped by account (IBAN), one part
 * each, and an entry listed by several statements of the same account (BCV gives a day's
 * statement and the week's statement) is kept once. Two entries are the same when they have
 * the same bank reference (`AcctSvcrRef`), or, without one, the same date, amount, currency
 * and text; within one statement, identical entries are distinct operations and all kept.
 * Statements are read oldest first, so rows keep the order of the bank.
 */
export function readStatements(files: InputFile[], profileName: string): SourcePart[] {
  const byAccount = new Map<string, CamtStatement[]>();
  for (const [index, file] of files.entries()) {
    let statements: CamtStatement[];
    try {
      statements = parseCamt053(file.bytes);
    } catch (e) {
      throw new Error(`${file.name ? `"${file.name}": ` : ""}${(e as Error).message}`);
    }
    // Entry numbers restart in each file: with several files, rows and skipped rows name theirs.
    const name = <T extends object>(item: T): T => (files.length > 1 ? { ...item, file: file.name } : item);
    for (const [n, st] of statements.entries()) {
      // A statement without an account identifier is never merged with another one.
      const key = st.account ? `account:${st.account}` : `file:${index}:${n}`;
      const named = { ...st, rows: st.rows.map(name), skipped: st.skipped.map(name) };
      byAccount.set(key, [...(byAccount.get(key) ?? []), named]);
    }
  }
  return [...byAccount.values()].map((list) => {
    const account = list[0]!.account;
    list.sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : a.from + a.to > b.from + b.to ? 1 : 0));
    const rows: ParsedRow[] = [];
    const skipped: StatementSkip[] = [];
    let duplicates = 0;
    // Keeps the first listing of each entry: same key in another statement is a duplicate,
    // the same key repeated within one statement is another operation.
    const keptRows = new Map<string, number>();
    const keptSkips = new Map<string, number>();
    const once = <T>(items: T[], keyOf: (item: T) => string, kept: Map<string, number>): T[] => {
      const seenHere = new Map<string, number>();
      const fresh = items.filter((item) => {
        const key = keyOf(item);
        const occurrence = (seenHere.get(key) ?? 0) + 1;
        seenHere.set(key, occurrence);
        return occurrence > (kept.get(key) ?? 0);
      });
      for (const [key, count] of seenHere) kept.set(key, Math.max(kept.get(key) ?? 0, count));
      return fresh;
    };
    // The bank's reference when every entry has one (with the data, in case a bank reuses
    // a reference), else the data of the entry, so a copy with a reference and one without match.
    const allRefs = list.every((s) => s.rows.every((r) => r.ref));
    const rowKey = ({ ref, date, amount, currency, payee, memo }: StatementRow) =>
      `${date}|${amount}|${currency}|` + (allRefs ? `ref:${ref}` : `${payee}|${memo ?? ""}`);
    for (const statement of list) {
      const fresh = once(statement.rows, rowKey, keptRows);
      duplicates += statement.rows.length - fresh.length;
      rows.push(...fresh.map(({ ref: _ref, ...row }) => row));
      skipped.push(...once(statement.skipped, (s) => (s.ref ? `ref:${s.ref}` : `skip:${s.reason}|${s.raw}`), keptSkips));
    }
    // An entry pending in one statement and booked in a later one is imported: not skipped.
    const bookedRefs = new Set(list.flatMap((s) => s.rows.map((r) => r.ref)).filter(Boolean));
    const stillSkipped = skipped
      .filter((s) => !(s.ref && bookedRefs.has(s.ref)))
      .map(({ ref: _ref, ...s }): SkippedRow => s);
    return {
      source: account || undefined,
      label: account ? `account •••• ${account.replace(/\s/g, "").slice(-4)}` : undefined,
      result: { profile: profileName, rows, skipped: stillSkipped },
      duplicates,
    };
  });
}

/**
 * Gives rows without a currency in the file the currency of the chosen account. Without
 * an account, they keep "" and `prepare` flags them as `unknownCurrency` (not sendable).
 */
export function withAccountCurrency(result: ParseResult, currency: string | undefined): ParseResult {
  if (!currency) return result;
  return { ...result, rows: result.rows.map((r) => (r.currency ? r : { ...r, currency })) };
}

/**
 * Account proposed for a format: the one last chosen for it on this device if it still
 * exists, else the first account configured for the format, else none.
 */
export function suggestAccount(
  accounts: AccountInfo[],
  profileName: string,
  remembered?: string,
): AccountInfo | undefined {
  return accounts.find((a) => a.key === remembered) ?? accounts.find((a) => a.formats.includes(profileName));
}

/** Split by currency: the account of each currency, and the one for currencies without an account. */
export interface CurrencyRoutes {
  byCurrency: Map<string, AccountInfo>;
  fallback: AccountInfo;
}

/**
 * Split by currency: when the chosen account is configured for the format and the accounts
 * configured for it have different currencies, rows go to the account of their original
 * currency (e.g. Yuh's CHF rows to a CHF account, its EUR rows to an EUR account). Undefined
 * when nothing is split: the whole file goes to the chosen account.
 *
 * The routes never depend on which of the format's accounts is chosen: YNAB only detects a
 * duplicate import_id within one account, so a row sent once must always go to the same
 * account. Each currency goes to the first account in `ACCOUNTS` order with that currency;
 * other currencies go to the format's account in the budget currency, else its first account.
 */
export function currencyRoutes(
  accounts: AccountInfo[],
  profileName: string,
  chosen: AccountInfo | undefined,
  budgetCurrency: string | undefined,
): CurrencyRoutes | undefined {
  if (!chosen?.formats.includes(profileName)) return undefined;
  const linked = accounts.filter((a) => a.formats.includes(profileName));
  const byCurrency = new Map<string, AccountInfo>();
  for (const account of linked) if (!byCurrency.has(account.currency)) byCurrency.set(account.currency, account);
  if (byCurrency.size < 2) return undefined;
  return { byCurrency, fallback: (budgetCurrency && byCurrency.get(budgetCurrency)) || linked[0]! };
}

/** Account a prepared transaction is sent to: by its currency when split, else the chosen one. */
export function accountFor(
  transaction: PreparedTransaction,
  routes: CurrencyRoutes | undefined,
  chosen: AccountInfo,
): AccountInfo {
  return routes ? (routes.byCurrency.get(transaction.currency) ?? routes.fallback) : chosen;
}

/**
 * Groups prepared transactions by the account they are sent to, in `ACCOUNTS` order, without
 * their routing currency. Groups without transactions are left out.
 *
 * Routing comes after `prepare`, which numbers the whole file, so splitting never changes an
 * import_id. It does not prevent duplicates on its own: see `currencyRoutes`.
 */
export function routeTransactions(
  transactions: PreparedTransaction[],
  routes: CurrencyRoutes | undefined,
  chosen: AccountInfo,
): { account: AccountInfo; transactions: Transaction[] }[] {
  const accounts = routes ? [...new Set(routes.byCurrency.values())] : [chosen];
  const groups = accounts.map((account) => ({ account, transactions: [] as Transaction[] }));
  for (const prepared of transactions) {
    const { currency: _currency, ...transaction } = prepared;
    const key = accountFor(prepared, routes, chosen).key;
    groups.find((g) => g.account.key === key)!.transactions.push(transaction);
  }
  return groups.filter((g) => g.transactions.length > 0);
}

/**
 * Currencies to convert into the budget currency and the date range [from, to] of their
 * rows, so only the needed rates are fetched. Undefined when there is nothing to convert.
 */
export function foreignRange(
  rows: ParsedRow[],
  budgetCurrency: string,
): { currencies: string[]; from: string; to: string } | undefined {
  const foreign = rows.filter(
    (r) => r.currency !== "" && r.currency !== budgetCurrency && CURRENCY_CODE.test(r.currency),
  );
  if (!foreign.length) return undefined;
  const dates = foreign.map((r) => r.date).sort();
  return {
    currencies: [...new Set(foreign.map((r) => r.currency))].sort(),
    from: dates[0]!,
    to: dates[dates.length - 1]!,
  };
}

export interface Prepared {
  transactions: PreparedTransaction[];
  /** Rows skipped by the parser or for lack of an exchange rate. */
  skipped: SkippedRow[];
  /**
   * Amounts are not known in the budget currency (no account chosen yet, or the budget
   * currency is not known yet): shown as in the file, not sendable.
   */
  unknownCurrency: boolean;
}

export interface PrepareOptions {
  /** Currency of the YNAB budget (from `/api/config`); undefined until known. */
  budgetCurrency: string | undefined;
  /** ECB rates covering the rows in another currency (`fetchRates`). */
  rates: RateTable;
  /** Set when the rates could not be fetched. */
  ratesError?: string;
}

/** YNAB limits, also enforced by the Worker (UTF-16 length). */
export const MAX_PAYEE = 200;
export const MAX_MEMO = 500;

/**
 * Sorts by date (stable), assigns import_ids, then converts the rows in another currency
 * into the budget currency.
 *
 * import_ids are assigned to every row before any can be skipped, so a row skipped today
 * (rate not published yet) does not shift the occurrence numbers of the others when the
 * file is imported again. Rows in another currency are numbered in their own namespace
 * (`EUR:`, `USD:`…) from their original amount, so they can never take the ID of a row
 * in the budget currency and do not depend on the rate.
 *
 * When the rates could not be fetched (`ratesError`), only the rows in another currency
 * are skipped with that reason; the others can still be imported. Without a budget
 * currency, nothing is converted and the result is `unknownCurrency`.
 */
export function prepare(result: ParseResult, { budgetCurrency, rates, ratesError }: PrepareOptions): Prepared {
  const skipped = [...result.skipped];
  const sorted = [...result.rows].sort((a, b) => a.date.localeCompare(b.date));
  const rows = assignImportIds(sorted, (row) =>
    row.currency === budgetCurrency || row.currency === "" ? "YNAB" : row.currency,
  );
  const transactions: PreparedTransaction[] = [];
  for (const row of rows) {
    const skip = (reason: string) =>
      skipped.push({
        line: row.line ?? 0,
        ...(row.file ? { file: row.file } : {}),
        reason,
        raw: `${row.date} | ${row.payee}${row.memo ? ` | ${row.memo}` : ""}`,
      });
    let amount = row.amount;
    let memo = row.memo;
    if (budgetCurrency && row.currency !== "" && row.currency !== budgetCurrency) {
      if (!CURRENCY_CODE.test(row.currency)) {
        skip(`Unsupported currency: ${row.currency}`);
        continue;
      }
      if (ratesError) {
        skip(`${ratesError}: import this row again later`);
        continue;
      }
      try {
        const fx = convert(row.amount, row.currency, budgetCurrency, rates, row.date);
        amount = fx.amount;
        memo = memo ? `${truncate(memo, MAX_MEMO - fx.note.length - 3)} · ${fx.note}` : fx.note;
      } catch (e) {
        skip((e as Error).message);
        continue;
      }
    }
    transactions.push({
      date: row.date,
      amount,
      payee_name: truncate(row.payee, MAX_PAYEE),
      memo: memo === undefined ? undefined : truncate(memo, MAX_MEMO),
      import_id: row.import_id,
      currency: row.currency,
    });
  }
  skipped.sort((a, b) => (a.file ?? "").localeCompare(b.file ?? "") || a.line - b.line);
  return {
    transactions,
    skipped,
    unknownCurrency: !budgetCurrency || result.rows.some((r) => r.currency === ""),
  };
}

/** Shortens text to at most `max` UTF-16 units, without splitting a character, ending with "…". */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return `${out}\u2026`;
}
