/**
 * ECB reference rates by ISO date, only for the business days published by the ECB.
 * Each day maps currency codes to the number of units for 1 EUR; EUR itself is implicit (1).
 */
export type RateTable = Record<string, Record<string, number>>;

const FRANKFURTER = "https://api.frankfurter.dev/v1";

/** ISO 4217 code shape. Anything else in a file is never sent to Frankfurter. */
export const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Fetches in one request the ECB rates of `currencies` (EUR may be included) covering
 * [from, to]. The request starts 7 days before `from` so that spending on a weekend or
 * holiday finds the last published rate. Pass today as `to`: later rates prove that a
 * missing weekday was a holiday. Currencies the ECB does not publish are simply absent
 * from the table (Frankfurter ignores them, or answers 404 when none is known).
 */
export async function fetchRates(
  currencies: string[],
  from: string,
  to: string,
  fetchFn: typeof fetch = fetch,
): Promise<RateTable> {
  const start = shiftDate(from, -7);
  const symbols = [...new Set(currencies.filter((c) => c !== "EUR" && CURRENCY_CODE.test(c)))].sort();
  if (!symbols.length) return {};
  const res = await fetchFn(`${FRANKFURTER}/${start}..${to}?base=EUR&symbols=${symbols.join(",")}`);
  // 404: none of the requested currencies is published by the ECB.
  if (res.status === 404) return {};
  if (!res.ok) throw new Error(`ECB rates unavailable (HTTP ${res.status})`);
  const body = (await res.json().catch(() => undefined)) as { rates?: unknown } | undefined;
  const rates = body?.rates;
  const isDay = (v: unknown) =>
    typeof v === "object" && v !== null && Object.values(v).every((r) => typeof r === "number" && r > 0);
  if (typeof rates !== "object" || rates === null || !Object.values(rates).every(isDay)) {
    throw new Error("ECB rates unavailable (invalid response)");
  }
  return rates as RateTable;
}

/**
 * Rate converting `from` into `to` on a date: the day's fixing, or that of the previous
 * business day (up to 7 days back). Cross rates go through EUR, as the ECB publishes them.
 *
 * The converted amount must never change between two imports of the same row, so a
 * fallback is only used when it is final: on a weekend (the Friday fixing), or when a
 * later fixing proves the day was a holiday. Otherwise the day's fixing is probably not
 * published yet (the ECB publishes around 16:00 CET) and the row must be imported later.
 */
export function rateFor(
  table: RateTable,
  date: string,
  from: string,
  to: string,
): { date: string; rate: number } {
  // A currency absent from the whole table is never published: say so now rather than
  // "not published yet", which would make the user retry in vain.
  for (const currency of [from, to]) {
    if (currency !== "EUR" && !Object.values(table).some((day) => currency in day)) {
      throw new Error(`No ECB rate for ${currency}${currency === to ? " (the budget currency)" : ""}`);
    }
  }
  const day = fixingDate(table, date, from, to);
  const units = (currency: string) => (currency === "EUR" ? 1 : table[day]![currency]);
  const fromUnits = units(from);
  const toUnits = units(to);
  for (const [currency, value] of [[from, fromUnits], [to, toUnits]] as const) {
    if (value === undefined) throw new Error(`No ECB rate for ${currency} on ${day}`);
  }
  return { date: day, rate: toUnits! / fromUnits! };
}

function fixingDate(table: RateTable, date: string, from: string, to: string): string {
  if (table[date]) return date;
  for (let back = 1; back <= 7; back++) {
    const day = shiftDate(date, -back);
    if (!table[day]) continue;
    if (!isFinalFallback(table, date, day)) {
      throw new Error(`ECB rate for ${date} not published yet: import this row again later`);
    }
    return day;
  }
  throw new Error(`No ${from}→${to} rate available for ${date}`);
}

function isFinalFallback(table: RateTable, date: string, fallback: string): boolean {
  if (Object.keys(table).some((d) => d > date)) return true;
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (weekday === 6) return fallback === shiftDate(date, -1);
  if (weekday === 0) return fallback === shiftDate(date, -2);
  return false;
}

/**
 * Converts milliunits of `from` into milliunits of `to`, rounded to the minor unit of
 * `to` (the centime for CHF, the yen for JPY), half away from zero so that a purchase
 * and its refund convert to opposite amounts.
 * The returned note records the original amount, e.g. "12.50 EUR @ 0.9312".
 */
export function convert(
  milli: number,
  from: string,
  to: string,
  table: RateTable,
  date: string,
): { amount: number; note: string } {
  const { rate } = rateFor(table, date, from, to);
  const step = 1000 / 10 ** minorDigits(to);
  const amount = Math.sign(milli) * Math.round(Math.abs(milli * rate) / step) * step;
  return {
    amount: amount === 0 ? 0 : amount,
    note: `${formatIn(Math.abs(milli), from)} ${from} @ ${formatRate(rate)}`,
  };
}

/** At least 4 decimals ("0.9312", as the ECB publishes CHF), more for small rates ("0.005679"). */
function formatRate(rate: number): string {
  return rate.toFixed(Math.min(10, Math.max(4, 3 - Math.floor(Math.log10(rate)))));
}

/** Decimal digits of a currency's minor unit (ISO 4217): 2 for CHF, 0 for JPY. */
export function minorDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Milliunits as plain decimal text with the currency's minor digits: "12.50", "1200". */
export function formatIn(milli: number, currency: string): string {
  const digits = minorDigits(currency);
  // Rounded to minor units first, so a carry reaches the whole part ("12.999" → "13.00").
  const minor = Math.round(Math.abs(milli) / 10 ** (3 - digits));
  const sign = milli < 0 && minor !== 0 ? "-" : "";
  if (digits === 0) return `${sign}${minor}`;
  const text = String(minor).padStart(digits + 1, "0");
  return `${sign}${text.slice(0, -digits)}.${text.slice(-digits)}`;
}

/** Today's date in the browser's time zone, as ISO YYYY-MM-DD. */
export function todayIso(now: Date = new Date()): string {
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
