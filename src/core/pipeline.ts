import type { BankProfile } from "./catalog";
import { profilesForFilename } from "./catalog";
import { convert, CURRENCY_CODE, type RateTable } from "./fx";
import { assignImportIds } from "./importId";
import { isBcvExport, parseBcv } from "./parsers/bcv";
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
  return parseWithProfile(bytes, profile, { currency: "" });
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
      skipped.push({ line: row.line ?? 0, reason, raw: `${row.date} | ${row.payee}${row.memo ? ` | ${row.memo}` : ""}` });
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
  skipped.sort((a, b) => a.line - b.line);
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
