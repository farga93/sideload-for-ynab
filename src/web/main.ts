import { fetchRates, formatIn, todayIso, type RateTable } from "../core/fx";
import type { BankProfile } from "../core/catalog";
import { PROFILES } from "../core/catalogData";
import {
  accountFor,
  currencyRoutes,
  detectProfiles,
  foreignRange,
  parseExport,
  prepare,
  routeTransactions,
  suggestAccount,
  withAccountCurrency,
  type CurrencyRoutes,
  type Prepared,
  type ProfileMatch,
} from "../core/pipeline";
import {
  MAX_BATCH,
  type AccountInfo,
  type ConfigResponse,
  type ImportRequest,
  type ImportResponse,
  type ParseResult,
} from "../core/types";

const SECRET_KEY = "app-secret";
/** GET /api/config (budget currency, accounts without YNAB IDs), kept to review files offline. */
const CONFIG_KEY = "config";
/** Prefix of the account last chosen for a format: "account-for:CH BCV" → "bcv-savings". */
const ACCOUNT_FOR = "account-for:";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = {
  settings: $<HTMLElement>("settings"),
  settingsToggle: $<HTMLButtonElement>("settings-toggle"),
  settingsForm: $<HTMLFormElement>("settings-form"),
  secret: $<HTMLInputElement>("secret"),
  secretClear: $<HTMLButtonElement>("secret-clear"),
  file: $<HTMLInputElement>("file"),
  formatBox: $<HTMLDivElement>("format-box"),
  format: $<HTMLSelectElement>("format"),
  formatHint: $<HTMLParagraphElement>("format-hint"),
  accountBox: $<HTMLDivElement>("account-box"),
  account: $<HTMLSelectElement>("account"),
  accountHint: $<HTMLParagraphElement>("account-hint"),
  status: $<HTMLParagraphElement>("status"),
  review: $<HTMLElement>("review"),
  reviewTitle: $<HTMLHeadingElement>("review-title"),
  reviewTotal: $<HTMLParagraphElement>("review-total"),
  rows: $<HTMLTableSectionElement>("rows"),
  skippedBox: $<HTMLDetailsElement>("skipped-box"),
  skippedTitle: $<HTMLElement>("skipped-title"),
  skipped: $<HTMLUListElement>("skipped"),
  send: $<HTMLButtonElement>("send"),
  amountHeader: $<HTMLTableCellElement>("amount-header"),
  routeHeader: $<HTMLTableCellElement>("route-header"),
  cancel: $<HTMLButtonElement>("cancel"),
};

/** File being reviewed, kept so it can be read again with another format. */
let loaded: { name: string; bytes: Uint8Array } | undefined;
/** The file read with the chosen format, kept so another account does not read it again. */
let parsed: ParseResult | undefined;
/**
 * What the review screen shows: `parsed` prepared for the chosen account. `routes` is set
 * when the file is split by currency between the accounts of its format (`currencyRoutes`).
 */
let current:
  | {
      profile: string;
      account?: AccountInfo;
      routes?: CurrencyRoutes;
      currency?: string;
      prepared: Prepared;
    }
  | undefined;
/** Configured accounts and budget currency; undefined until the app secret has given access to them. */
let accounts: AccountInfo[] | undefined;
let budgetCurrency: string | undefined;
applyConfig(loadConfig());
/** Account most recently chosen for `parsed` (by the user or suggested), even while still being prepared. */
let chosenKey: string | undefined;
/** True while batches are being sent: the review must not change under the user. */
let sending = false;
const SUPPORTED = PROFILES.filter((p) => !p.unsupported).sort((a, b) => a.name.localeCompare(b.name));
/**
 * Incremented by every new file, format, account and reset, so a preparation still waiting
 * for ECB rates cannot show a review that is no longer wanted.
 */
let fileGeneration = 0;

// --- App secret (localStorage may be unavailable: private browsing, etc.)

function loadSecret(): string {
  try {
    return localStorage.getItem(SECRET_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveSecret(value: string | null): void {
  store(SECRET_KEY, value);
}

/** localStorage write that never throws: without storage, settings are just not remembered. */
function store(key: string, value: string | null): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}

function stored(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

// --- Configuration (GET /api/config)

function loadConfig(): ConfigResponse | undefined {
  try {
    return toConfig(JSON.parse(stored(CONFIG_KEY) ?? "null"));
  } catch {
    return undefined;
  }
}

/** Configuration from storage or from the Worker, keeping only well-formed accounts. */
function toConfig(value: unknown): ConfigResponse | undefined {
  const data = value as Partial<ConfigResponse> | null;
  if (typeof data?.budgetCurrency !== "string" || !/^[A-Z]{3}$/.test(data.budgetCurrency)) return undefined;
  const list = toAccounts(data.accounts);
  return list && { budgetCurrency: data.budgetCurrency, accounts: list };
}

function toAccounts(value: unknown): AccountInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
  return value.flatMap((a: Partial<AccountInfo> | null) =>
    a && isText(a.key) && isText(a.label) && isText(a.currency)
      ? [
          {
            key: a.key,
            label: a.label,
            currency: a.currency,
            formats: Array.isArray(a.formats) ? a.formats.filter(isText) : [],
          },
        ]
      : [],
  );
}

/** Refreshes the configuration from the Worker. Offline, the one saved earlier is kept. */
async function fetchAccounts(): Promise<void> {
  const secret = loadSecret();
  if (!secret) return;
  let res: Response;
  try {
    res = await fetch("/api/config", { headers: { Authorization: `Bearer ${secret}` } });
  } catch {
    return; // offline: keep the saved list
  }
  if (res.status === 401) {
    setConfig(undefined);
    setStatus("App secret rejected. Check it in the settings.", "error");
    showSettings(true);
    return;
  }
  const data = (await res.json().catch(() => ({}))) as Partial<ConfigResponse> & { error?: string };
  const config = res.ok ? toConfig(data) : undefined;
  if (!config) {
    setStatus(`Cannot load the YNAB accounts: ${data.error ?? `HTTP error ${res.status}`}.`, "error");
    return;
  }
  setConfig(config);
}

function applyConfig(config: ConfigResponse | undefined): void {
  accounts = config?.accounts;
  budgetCurrency = config?.budgetCurrency;
}

function setConfig(config: ConfigResponse | undefined): void {
  applyConfig(config);
  store(CONFIG_KEY, config ? JSON.stringify(config) : null);
  const list = config?.accounts;
  // A file under review gets the new list, keeping the chosen account if it still exists.
  // Not during a send: the review stays as sent, the list is used for the next file.
  if (parsed && !sending) {
    const keep = chosenKey ?? rememberedAccount(parsed.profile);
    void chooseAccount(suggestAccount(list ?? [], parsed.profile, keep), { quiet: true });
  }
}

function rememberedAccount(profile: string): string | undefined {
  return stored(ACCOUNT_FOR + profile);
}

function showSettings(open: boolean): void {
  el.settings.hidden = !open;
  el.settingsToggle.setAttribute("aria-expanded", String(open));
  if (open) el.secret.focus();
}

el.settingsToggle.addEventListener("click", () => showSettings(el.settings.hidden !== false));
el.settingsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const secret = el.secret.value.trim();
  const changed = secret !== loadSecret();
  saveSecret(secret || null);
  el.secret.value = "";
  showSettings(false);
  // The accounts belong to the previous secret: they come back from the Worker with the new one.
  if (changed) setConfig(undefined);
  setStatus(secret ? "Secret saved on this device." : "Secret removed from this device.", secret ? "ok" : undefined);
  void fetchAccounts();
});
el.secretClear.addEventListener("click", () => {
  saveSecret(null);
  setConfig(undefined);
  el.secret.value = "";
  setStatus("Secret removed from this device.");
});

// --- File reading

el.file.addEventListener("change", () => {
  const file = el.file.files?.[0];
  if (file) void handleFile(file);
  el.file.value = "";
});

async function handleFile(file: File): Promise<void> {
  resetReview();
  const generation = fileGeneration;
  el.formatBox.hidden = true;
  el.accountBox.hidden = true;
  setStatus(`Reading "${file.name}"…`);
  let matches: ProfileMatch[];
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (generation !== fileGeneration) return;
    loaded = { name: file.name, bytes };
    matches = detectProfiles(PROFILES, file.name, bytes);
  } catch (e) {
    if (generation === fileGeneration) setStatus(`Cannot read "${file.name}": ${(e as Error).message}`, "error");
    return;
  }

  const supported = matches.filter((m) => !m.profile.unsupported);
  const candidates = supported.map((m) => m.profile);
  // A format recognized from the content is reliable; a name match only when it is the only one.
  const byContent = supported.find((m) => m.by === "content")?.profile;
  const chosen = byContent ?? (candidates.length === 1 ? candidates[0] : undefined);
  const unsupported = matches.find((m) => m.profile.unsupported)?.profile;
  showFormats(candidates, chosen, unsupported);
  if (chosen) {
    await readWith(chosen);
  } else {
    setStatus(
      candidates.length
        ? "Several bank formats match this file name: choose yours below."
        : "This file was not recognized: choose the bank format below.",
    );
  }
}

/** Fills the format list: likely formats first, then every supported one. */
function showFormats(candidates: BankProfile[], chosen?: BankProfile, unsupported?: BankProfile): void {
  const option = (p: BankProfile) => new Option(p.name, p.name, false, p === chosen);
  const groups: HTMLElement[] = [new Option(chosen ? "" : "Choose…", "", false, !chosen)];
  if (candidates.length > 1) {
    const likely = document.createElement("optgroup");
    likely.label = "Matching this file name";
    likely.append(...candidates.map(option));
    groups.push(likely);
  }
  const all = document.createElement("optgroup");
  all.label = "All formats";
  all.append(...SUPPORTED.filter((p) => !(candidates.length > 1 && candidates.includes(p))).map(option));
  groups.push(all);
  el.format.replaceChildren(...groups);
  el.formatHint.textContent = unsupported
    ? `"${unsupported.name}" matches this file name but cannot be read here: ${unsupported.unsupported}.`
    : "";
  el.formatBox.hidden = false;
}

el.format.addEventListener("change", () => {
  const profile = SUPPORTED.find((p) => p.name === el.format.value);
  if (!loaded) return;
  if (profile) {
    void readWith(profile);
  } else {
    resetReview();
    el.accountBox.hidden = true;
    setStatus("Choose the bank format of this file.");
  }
});

/** Fills the account list: accounts configured for the format first, then the others. */
function showAccounts(profile: string, chosen?: AccountInfo): void {
  el.accountBox.hidden = false;
  const list = accounts ?? [];
  el.account.hidden = list.length === 0;
  el.accountHint.textContent = accounts
    ? list.length
      ? ""
      : "No YNAB account is configured in the Worker (ACCOUNTS)."
    : "Save the app secret in the settings to choose the YNAB account.";
  if (!list.length) return;
  const option = (a: AccountInfo) => new Option(`${a.label} (${a.currency})`, a.key, false, a === chosen);
  const linked = list.filter((a) => a.formats.includes(profile));
  const others = list.filter((a) => !linked.includes(a));
  const groups: HTMLElement[] = [new Option(chosen ? "" : "Choose…", "", false, !chosen)];
  for (const [label, items] of [
    ["For this format", linked],
    [linked.length ? "Other accounts" : "Accounts", others],
  ] as const) {
    if (!items.length) continue;
    const group = document.createElement("optgroup");
    group.label = label;
    group.append(...items.map(option));
    groups.push(group);
  }
  el.account.replaceChildren(...groups);
}

el.account.addEventListener("change", () => {
  if (!parsed) return;
  const account = accounts?.find((a) => a.key === el.account.value);
  // Remembered per format: the next export of this bank goes to the same account.
  store(ACCOUNT_FOR + parsed.profile, account?.key ?? null);
  void chooseAccount(account);
});

const FETCHING_RATES = "Fetching ECB exchange rates…";
const CHOOSE_ACCOUNT = "Choose the YNAB account for this file.";

/**
 * Prepares the file read for the given account (its currency, then ECB rates) and shows it.
 * `quiet` (account list refreshed in the background): only replaces this function's own
 * status messages, so a message such as "App secret rejected" stays visible.
 */
async function chooseAccount(account: AccountInfo | undefined, { quiet = false } = {}): Promise<void> {
  if (!parsed) return;
  const generation = ++fileGeneration;
  const stale = () => generation !== fileGeneration;
  chosenKey = account?.key;
  const status = (text: string, kind?: "error") => {
    if (!quiet || [FETCHING_RATES, CHOOSE_ACCOUNT, ""].includes(el.status.textContent ?? "")) setStatus(text, kind);
  };
  const result = withAccountCurrency(parsed, account?.currency);
  showAccounts(result.profile, account);
  // Read once here: a configuration refreshed meanwhile prepares the file again.
  const budget = budgetCurrency;
  try {
    const range = budget ? foreignRange(result.rows, budget) : undefined;
    let rates: RateTable = {};
    let ratesError: string | undefined;
    if (range && budget) {
      status(FETCHING_RATES);
      try {
        // Rates up to today: a later fixing proves that a missing weekday was a holiday.
        rates = await fetchRates([...range.currencies, budget], range.from, todayIso());
      } catch (e) {
        // Only the rows in another currency depend on the rates: they are listed as skipped,
        // the rest stays importable.
        ratesError = e instanceof TypeError ? "ECB rates unavailable (network error)" : (e as Error).message;
      }
    }
    if (stale()) return;
    const prepared = prepare(result, { budgetCurrency: budget, rates, ratesError });
    const routes = currencyRoutes(accounts ?? [], result.profile, account, budget);
    current = { profile: result.profile, account, routes, currency: budget, prepared };
    renderReview();
    // Without accounts, the hint under the list says why.
    status(account || !accounts?.length ? "" : CHOOSE_ACCOUNT);
  } catch (e) {
    if (!stale()) status((e as Error).message, "error");
  }
}

async function readWith(profile: BankProfile): Promise<void> {
  resetReview();
  el.accountBox.hidden = true;
  if (!loaded) return;
  try {
    parsed = parseExport(loaded.bytes, profile);
  } catch (e) {
    setStatus((e as Error).message, "error");
    return;
  }
  await chooseAccount(suggestAccount(accounts ?? [], profile.name, rememberedAccount(profile.name)));
}

/** File received through Android sharing: stored in the cache by the service worker. */
async function handleSharedFile(): Promise<void> {
  history.replaceState(null, "", "/");
  const lost = "No file was received from the share. Pick it below.";
  if (!("caches" in window)) {
    setStatus(lost, "error");
    return;
  }
  let file: File;
  try {
    const cache = await caches.open("share");
    const response = await cache.match("/shared-file");
    await cache.delete("/shared-file");
    if (!response) {
      setStatus(lost, "error");
      return;
    }
    const name = decodeURIComponent(response.headers.get("X-Filename") ?? "shared file");
    file = new File([await response.blob()], name);
  } catch {
    setStatus(lost, "error");
    return;
  }
  await handleFile(file);
}

// --- Review screen

function renderReview(): void {
  if (!current) return;
  const { profile, account, routes, prepared } = current;
  const budget = prepared.unknownCurrency ? undefined : current.currency;
  const formatAmount = (milli: number) => formatIn(milli, budget ?? "");
  const { transactions, skipped } = prepared;
  el.reviewTitle.textContent = `${profile} · ${transactions.length} transaction${transactions.length > 1 ? "s" : ""}`;
  const out = transactions.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0);
  const inflow = transactions.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const currency = budget ? ` ${budget}` : "";
  el.reviewTotal.textContent = `Outflow ${formatAmount(-out)} · Inflow ${formatAmount(inflow)}${currency}`;
  el.amountHeader.textContent = budget ?? "Amount";
  const groups = account ? routeTransactions(transactions, routes, account) : [];
  // Only shown when this file really goes to several accounts.
  const split = groups.length > 1;
  el.routeHeader.hidden = !split;
  if (split && account) {
    // Which account each currency of the file goes to, e.g. "YUH CHF: 30 (CHF, USD) · YUH EUR: 5 (EUR)".
    el.accountHint.textContent =
      "Split by currency: " +
      groups
        .map(({ account: target }) => {
          const sent = transactions.filter((t) => accountFor(t, routes, account).key === target.key);
          const currencies = [...new Set(sent.map((t) => t.currency))].sort().join(", ");
          return `${target.label}: ${sent.length} (${currencies})`;
        })
        .join(" · ");
  }

  el.rows.replaceChildren(
    ...transactions.map((t) => {
      const tr = document.createElement("tr");
      const date = cell(t.date, "date");
      const payee = cell(t.payee_name);
      if (t.memo) {
        const memo = document.createElement("span");
        memo.className = "memo";
        memo.textContent = t.memo;
        payee.append(memo);
      }
      const amount = cell(formatAmount(t.amount), `num ${t.amount < 0 ? "neg" : "pos"}`);
      tr.append(date, payee);
      if (split && account) tr.append(cell(accountFor(t, routes, account).label, "route"));
      tr.append(amount);
      return tr;
    }),
  );

  el.skippedBox.hidden = skipped.length === 0;
  el.skippedTitle.textContent = `${skipped.length} row${skipped.length > 1 ? "s" : ""} not imported`;
  el.skipped.replaceChildren(
    ...skipped.map((s) => {
      const li = document.createElement("li");
      li.textContent = `${s.line ? `Line ${s.line} · ` : ""}${s.reason} — ${s.raw}`;
      return li;
    }),
  );

  const labels = groups.length ? groups.map((g) => g.account.label) : account ? [account.label] : [];
  el.send.textContent = labels.length ? `Send to YNAB (${labels.join(", ")})` : "Send to YNAB";
  el.send.disabled = transactions.length === 0 || !account || prepared.unknownCurrency;
  el.review.hidden = false;
  el.review.scrollIntoView({ behavior: "smooth", block: "start" });
}

function cell(text: string, className?: string): HTMLTableCellElement {
  const td = document.createElement("td");
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

/** Clears the review; a preparation still waiting for rates becomes stale and shows nothing. */
function resetReview(): void {
  ++fileGeneration;
  current = undefined;
  parsed = undefined;
  chosenKey = undefined;
  el.review.hidden = true;
  el.rows.replaceChildren();
}

el.cancel.addEventListener("click", () => {
  resetReview();
  loaded = undefined;
  el.formatBox.hidden = true;
  el.accountBox.hidden = true;
  setStatus("");
});

// --- Sending

el.send.addEventListener("click", () => void send());

async function send(): Promise<void> {
  if (!current?.account || current.prepared.unknownCurrency) return;
  const secret = loadSecret();
  if (!secret) {
    setStatus("Enter the app secret first.", "error");
    showSettings(true);
    return;
  }
  const { account, routes, prepared } = current;
  const groups = routeTransactions(prepared.transactions, routes, account);
  /** Result per account, in sending order: "YUH CHF: 30 created, 2 already present". */
  const results: string[] = [];
  const summary = () => results.join(" · ");
  sending = true;
  el.send.disabled = true;
  el.file.disabled = true;
  el.format.disabled = true;
  el.account.disabled = true;
  try {
    // Accounts, then batches, are sent one after the other. If one fails, sending everything
    // again is safe: the import_ids make YNAB skip the transactions already created.
    for (const { account: target, transactions: all } of groups) {
      const totals: ImportResponse = { created: 0, duplicates: 0 };
      const to = groups.length > 1 ? ` (${target.label})` : "";
      for (let start = 0; start < all.length; start += MAX_BATCH) {
        setStatus(
          all.length > MAX_BATCH ? `Sending to YNAB${to} (${start} / ${all.length})…` : `Sending to YNAB${to}…`,
        );
        const body: ImportRequest = { account: target.key, transactions: all.slice(start, start + MAX_BATCH) };
        const res = await fetch("/api/import", {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = (await res.json().catch(() => ({}))) as Partial<ImportResponse> & { error?: string };
        if (res.status === 401) {
          const done = results.length ? ` Already sent: ${summary()}.` : "";
          setStatus(`App secret rejected${to}. Check it in the settings.${done}`, "error");
          showSettings(true);
          return;
        }
        if (!res.ok) {
          if (start) results.push(`${target.label}: ${totals.created} created before the error`);
          const done = results.length ? ` Already sent: ${summary()}. Sending again is safe.` : "";
          throw new Error(`${data.error ?? `HTTP error ${res.status}`}${to}.${done}`);
        }
        totals.created += data.created ?? 0;
        totals.duplicates += data.duplicates ?? 0;
      }
      results.push(
        `${groups.length > 1 ? `${target.label}: ` : ""}${totals.created} transaction(s) created, ` +
          `${totals.duplicates} already present`,
      );
    }
    resetReview();
    loaded = undefined;
    el.formatBox.hidden = true;
    el.accountBox.hidden = true;
    setStatus(`${summary()}. Review and approve them in YNAB.`, "ok");
  } catch (e) {
    setStatus(`Sending failed: ${(e as Error).message}`, "error");
  } finally {
    sending = false;
    el.send.disabled = false;
    el.file.disabled = false;
    el.format.disabled = false;
    el.account.disabled = false;
  }
}

function setStatus(text: string, kind?: "error" | "ok"): void {
  el.status.textContent = text;
  el.status.className = kind ?? "";
}

// --- Startup

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {
    /* without a service worker, only Android sharing is unavailable */
  });
}
// Ask the browser not to evict this site's storage, service worker included: without an
// active service worker, a shared file is sent to the Worker (see src/worker/index.ts).
navigator.storage?.persist?.().catch(() => {
  /* best effort */
});
void fetchAccounts();
if (new URLSearchParams(location.search).has("shared")) void handleSharedFile();
