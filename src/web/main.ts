import { fetchRates, formatIn, todayIso, type RateTable } from "../core/fx";
import type { BankProfile } from "../core/catalog";
import { PROFILES } from "../core/catalogData";
import {
  accountFor,
  currencyRoutes,
  detectProfiles,
  expandFiles,
  foreignRange,
  parseExport,
  prepare,
  readStatements,
  routeTransactions,
  suggestAccount,
  withAccountCurrency,
  type CurrencyRoutes,
  type InputFile,
  type Prepared,
  type ProfileMatch,
  type SourcePart,
} from "../core/pipeline";
import { MAX_BATCH, type AccountInfo, type ConfigResponse, type ImportRequest, type ImportResponse } from "../core/types";

const SECRET_KEY = "app-secret";
/** GET /api/config (budget currency, accounts without YNAB IDs), kept to review files offline. */
const CONFIG_KEY = "config";
/** Prefix of the account last chosen for a format: "account-for:CH BCV" → "bcv-savings". */
const ACCOUNT_FOR = "account-for:";
/** Prefix of the account last chosen for a bank account of a statement, by a hash of its IBAN. */
const ACCOUNT_FOR_SOURCE = "account-for-source:";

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
  accountList: $<HTMLDivElement>("account-list"),
  accountHint: $<HTMLParagraphElement>("account-hint"),
  status: $<HTMLParagraphElement>("status"),
  openYnabBox: $<HTMLParagraphElement>("open-ynab-box"),
  openYnab: $<HTMLAnchorElement>("open-ynab"),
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

/** Files being reviewed (zip archives expanded), kept so they can be read again with another format. */
let loaded: InputFile[] | undefined;
/** Files of an archive that are not statements, left aside (named under the format list). */
let ignored: string[] = [];
/**
 * The files read with the chosen format: one part per file, or per bank account for camt.053
 * statements, each with the key of its chosen YNAB account (by the user or suggested), so
 * choosing another account does not read the files again.
 */
let reading: { profile: string; parts: SourcePart[]; chosen: (string | undefined)[] } | undefined;
/** What the review screen shows: each part prepared for its account, with its currency routes. */
let current:
  | {
      profile: string;
      currency?: string;
      views: { part: SourcePart; account?: AccountInfo; routes?: CurrencyRoutes; prepared: Prepared }[];
      /** Account keys this review was prepared for: Send waits until they match the lists. */
      chosen: (string | undefined)[];
    }
  | undefined;
/** Configured accounts and budget currency; undefined until the app secret has given access to them. */
let accounts: AccountInfo[] | undefined;
let budgetCurrency: string | undefined;
applyConfig(loadConfig());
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
  // A file under review gets the new list, keeping the chosen accounts if they still exist.
  // Not during a send: the review stays as sent, the list is used for the next file.
  if (reading && !sending) {
    reading.chosen = reading.parts.map((part, i) =>
      suggestFor(list ?? [], reading!.profile, part, reading!.chosen[i]),
    );
    void prepareAll({ quiet: true });
  }
}

/**
 * Account proposed for a part: the one chosen for this bank account (IBAN) or for the format
 * on this device if it still exists, else the first account configured for the format.
 */
function suggestFor(list: AccountInfo[], profile: string, part: SourcePart, keep?: string): string | undefined {
  const remembered = keep ?? (part.source ? stored(ACCOUNT_FOR_SOURCE + sourceKey(part.source)) : undefined);
  if (part.source && !list.some((a) => a.key === remembered)) {
    // A new bank account: the format's account in the currency of its statement, if any.
    const currency = part.result.rows[0]?.currency;
    const sameCurrency = list.find((a) => a.formats.includes(profile) && a.currency === currency);
    if (sameCurrency) return sameCurrency.key;
  }
  return suggestAccount(list, profile, remembered ?? stored(ACCOUNT_FOR + profile))?.key;
}

/** Short, non-reversible-at-a-glance key for a bank account identifier (FNV-1a). */
function sourceKey(source: string): string {
  let hash = 0x811c9dc5;
  for (const ch of source.replace(/\s/g, "")) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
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
  const files = [...(el.file.files ?? [])];
  if (files.length) void handleFiles(files);
  el.file.value = "";
});

const SEVERAL_FILES = "Several files can only be read together when they are camt.053 statements.";

async function handleFiles(files: File[]): Promise<void> {
  el.openYnabBox.hidden = true;
  resetReview();
  ignored = [];
  const generation = fileGeneration;
  el.formatBox.hidden = true;
  el.accountBox.hidden = true;
  const name = files.length === 1 ? `"${files[0]!.name}"` : `${files.length} files`;
  setStatus(`Reading ${name}…`);
  let matches: ProfileMatch[];
  try {
    const read = await Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
    if (generation !== fileGeneration) return;
    const expanded = expandFiles(read);
    const isCamt = (f: InputFile) =>
      detectProfiles(PROFILES, f.name, f.bytes).some((m) => m.by === "content" && m.profile.parser === "camt053");
    // In an archive holding statements, other files (a PDF copy, a readme…) are left aside.
    const archived = expanded.filter((f) => f.archive);
    const asideFromArchive = archived.some(isCamt) ? archived.filter((f) => !isCamt(f)) : [];
    loaded = expanded.filter((f) => !asideFromArchive.includes(f));
    ignored = asideFromArchive.map((f) => f.name);
    if (!loaded.length) throw new Error("the archive is empty");
    if (loaded.length > 1) {
      // Several statements (or a zip of them): all must be camt.053, read together.
      if (!loaded.every(isCamt)) throw new Error(SEVERAL_FILES);
      matches = detectProfiles(PROFILES, loaded[0]!.name, loaded[0]!.bytes).filter((m) => m.by === "content");
    } else {
      matches = detectProfiles(PROFILES, loaded[0]!.name, loaded[0]!.bytes);
    }
  } catch (e) {
    if (generation === fileGeneration) setStatus(`Cannot read ${name}: ${(e as Error).message}`, "error");
    loaded = undefined;
    return;
  }

  const supported = matches.filter((m) => !m.profile.unsupported);
  const candidates = supported.map((m) => m.profile);
  // A format recognized from the content is reliable; a name match only when it is the only one.
  const byContent = supported.find((m) => m.by === "content")?.profile;
  const chosen = byContent ?? (candidates.length === 1 ? candidates[0] : undefined);
  const unsupported = matches.find((m) => m.profile.unsupported)?.profile;
  showFormats(candidates, chosen, unsupported);
  if (ignored.length) {
    el.formatHint.textContent += `${el.formatHint.textContent ? " " : ""}Not statements, left aside: ${ignored.join(", ")}.`;
  }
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

/** Reads the loaded files with a format: one part, or one per bank account for camt.053. */
async function readWith(profile: BankProfile): Promise<void> {
  resetReview();
  el.accountBox.hidden = true;
  if (!loaded) return;
  let parts: SourcePart[];
  try {
    if (profile.parser === "camt053") {
      parts = readStatements(loaded, profile.name);
      if (!parts.length) throw new Error("No statement in these files");
    } else {
      if (loaded.length > 1) throw new Error(SEVERAL_FILES);
      parts = [{ result: parseExport(loaded[0]!.bytes, profile), duplicates: 0 }];
    }
  } catch (e) {
    setStatus((e as Error).message, "error");
    return;
  }
  reading = {
    profile: profile.name,
    parts,
    chosen: parts.map((part) => suggestFor(accounts ?? [], profile.name, part)),
  };
  await prepareAll();
}

/** Fills one account list per part: accounts configured for the format first, then the others. */
function showAccounts(): void {
  if (!reading) return;
  el.accountBox.hidden = false;
  const list = accounts ?? [];
  const { profile, parts, chosen } = reading;
  el.accountHint.textContent = accounts
    ? list.length
      ? ""
      : "No YNAB account is configured in the Worker (ACCOUNTS)."
    : "Save the app secret in the settings to choose the YNAB account.";
  if (!list.length) {
    el.accountList.replaceChildren();
    return;
  }
  const linked = list.filter((a) => a.formats.includes(profile));
  const others = list.filter((a) => !linked.includes(a));
  el.accountList.replaceChildren(
    ...parts.flatMap((part, i) => {
      // A bank account without operations in these statements needs no YNAB account.
      if (parts.length > 1 && part.result.rows.length === 0) return [];
      const id = `account-${i}`;
      const label = document.createElement("label");
      label.htmlFor = id;
      const count = part.result.rows.length;
      label.textContent =
        parts.length > 1 || part.label
          ? `YNAB account for ${part.label ?? `file ${i + 1}`} (${count} operation${count === 1 ? "" : "s"})`
          : "YNAB account";
      const select = document.createElement("select");
      select.id = id;
      select.className = "account";
      select.disabled = sending;
      const key = chosen[i];
      const option = (a: AccountInfo) => new Option(`${a.label} (${a.currency})`, a.key, false, a.key === key);
      const groups: HTMLElement[] = [new Option(key ? "" : "Choose…", "", false, !key)];
      for (const [title, items] of [
        ["For this format", linked],
        [linked.length ? "Other accounts" : "Accounts", others],
      ] as const) {
        if (!items.length) continue;
        const group = document.createElement("optgroup");
        group.label = title;
        group.append(...items.map(option));
        groups.push(group);
      }
      select.replaceChildren(...groups);
      select.addEventListener("change", () => chooseAccount(i, select.value || undefined));
      const row = document.createElement("div");
      row.className = "account-row";
      row.append(label, select);
      return row;
    }),
  );
}

function chooseAccount(index: number, key: string | undefined): void {
  if (!reading) return;
  reading.chosen[index] = key;
  // Remembered per bank account (IBAN) when the file names one, else per format: the next
  // export of this bank goes to the same account.
  const part = reading.parts[index]!;
  store(part.source ? ACCOUNT_FOR_SOURCE + sourceKey(part.source) : ACCOUNT_FOR + reading.profile, key ?? null);
  void prepareAll();
}

const FETCHING_RATES = "Fetching ECB exchange rates…";
const CHOOSE_ACCOUNT = "Choose the YNAB account for this file.";

/**
 * Prepares every part for its account (its currency, then ECB rates fetched once for all
 * parts) and shows them. `quiet` (account list refreshed in the background): only replaces
 * this function's own status messages, so a message such as "App secret rejected" stays visible.
 */
async function prepareAll({ quiet = false } = {}): Promise<void> {
  if (!reading) return;
  const generation = ++fileGeneration;
  const stale = () => generation !== fileGeneration;
  const status = (text: string, kind?: "error") => {
    if (!quiet || [FETCHING_RATES, CHOOSE_ACCOUNT, ""].includes(el.status.textContent ?? "")) setStatus(text, kind);
  };
  const { profile, parts } = reading;
  const chosen = [...reading.chosen];
  const chosenAccounts = chosen.map((key) => accounts?.find((a) => a.key === key));
  // The review on screen belongs to the previous choice until this one is ready.
  el.send.disabled = true;
  const results = parts.map((part, i) => withAccountCurrency(part.result, chosenAccounts[i]?.currency));
  showAccounts();
  // Read once here: a configuration refreshed meanwhile prepares the files again.
  const budget = budgetCurrency;
  try {
    const ranges = budget ? results.map((r) => foreignRange(r.rows, budget)).filter((r) => r !== undefined) : [];
    let rates: RateTable = {};
    let ratesError: string | undefined;
    if (ranges.length && budget) {
      status(FETCHING_RATES);
      const currencies = [...new Set(ranges.flatMap((r) => r.currencies))];
      const from = ranges.map((r) => r.from).sort()[0]!;
      try {
        // Rates up to today: a later fixing proves that a missing weekday was a holiday.
        rates = await fetchRates([...currencies, budget], from, todayIso());
      } catch (e) {
        // Only the rows in another currency depend on the rates: they are listed as skipped,
        // the rest stays importable.
        ratesError = e instanceof TypeError ? "ECB rates unavailable (network error)" : (e as Error).message;
      }
    }
    if (stale()) return;
    // Each part is numbered on its own, as a single file for its account would be.
    const views = parts.map((part, i) => ({
      part,
      account: chosenAccounts[i],
      // A statement is one bank account: all of it goes to the account chosen for its IBAN.
      // The format "ISO camt.053" is shared by every bank, so its currency routes would mix banks.
      routes: part.source ? undefined : currencyRoutes(accounts ?? [], profile, chosenAccounts[i], budget),
      prepared: prepare(results[i]!, { budgetCurrency: budget, rates, ratesError }),
    }));
    current = { profile, currency: budget, views, chosen };
    renderReview();
    // Without accounts, the hint under the list says why.
    const missing = parts.some((part, i) => part.result.rows.length > 0 && !chosenAccounts[i]);
    status(!missing || !accounts?.length ? "" : CHOOSE_ACCOUNT);
  } catch (e) {
    if (!stale()) status((e as Error).message, "error");
  }
}

/** Files received through Android sharing: stored in the cache by the service worker. */
async function handleSharedFile(): Promise<void> {
  history.replaceState(null, "", "/");
  const lost = "No file was received from the share. Pick it below.";
  if (!("caches" in window)) {
    setStatus(lost, "error");
    return;
  }
  const files: File[] = [];
  try {
    const cache = await caches.open("share");
    for (const request of await cache.keys()) {
      const response = await cache.match(request);
      await cache.delete(request);
      if (!response) continue;
      const name = decodeURIComponent(response.headers.get("X-Filename") ?? "shared file");
      files.push(new File([await response.blob()], name));
    }
  } catch {
    setStatus(lost, "error");
    return;
  }
  if (!files.length) {
    setStatus(lost, "error");
    return;
  }
  await handleFiles(files);
}

// --- Review screen

/** Groups to send, one per YNAB account, over all parts. */
function sendGroups(): ReturnType<typeof routeTransactions> {
  return (current?.views ?? []).flatMap((v) =>
    v.account ? routeTransactions(v.prepared.transactions, v.routes, v.account) : [],
  );
}

function renderReview(): void {
  if (!current) return;
  const { profile, views } = current;
  const unknownCurrency = views.some((v) => v.prepared.unknownCurrency);
  const budget = unknownCurrency ? undefined : current.currency;
  const formatAmount = (milli: number) => formatIn(milli, budget ?? "");
  const rows = views.flatMap((v) => v.prepared.transactions.map((t) => ({ t, v })));
  const transactions = rows.map((r) => r.t);
  const duplicates = views.reduce((n, v) => n + v.part.duplicates, 0);
  el.reviewTitle.textContent =
    `${profile} · ${transactions.length} transaction${transactions.length > 1 ? "s" : ""}` +
    (duplicates ? ` (${duplicates} listed by several statements, counted once)` : "");
  const out = transactions.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0);
  const inflow = transactions.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const currency = budget ? ` ${budget}` : "";
  el.reviewTotal.textContent = `Outflow ${formatAmount(-out)} · Inflow ${formatAmount(inflow)}${currency}`;
  el.amountHeader.textContent = budget ?? "Amount";
  const groups = sendGroups();
  // Only shown when the files really go to several accounts.
  const split = groups.length > 1;
  el.routeHeader.hidden = !split;
  // Two bank accounts sent to the same YNAB account would number their import_ids separately
  // and could take each other's IDs: YNAB would then drop real transactions as duplicates.
  const sameTarget = groups.length !== new Set(groups.map((g) => g.account.key)).size;
  if (sameTarget) {
    el.accountHint.textContent = "Two bank accounts go to the same YNAB account: choose a different one for each.";
  } else if (split) {
    // Which account each part of the files goes to, e.g. "YUH CHF: 30 (CHF, USD) · YUH EUR: 5 (EUR)".
    el.accountHint.textContent =
      "Sent to " +
      groups
        .map(({ account: target }) => {
          const sent = rows.filter(({ t, v }) => v.account && accountFor(t, v.routes, v.account).key === target.key);
          const currencies = [...new Set(sent.map(({ t }) => t.currency))].sort().join(", ");
          return `${target.label}: ${sent.length} (${currencies})`;
        })
        .join(" · ");
  }

  el.rows.replaceChildren(
    ...rows.map(({ t, v }) => {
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
      if (split && v.account) tr.append(cell(accountFor(t, v.routes, v.account).label, "route"));
      tr.append(amount);
      return tr;
    }),
  );

  const skipped = views.flatMap((v) =>
    v.prepared.skipped.map((s) => ({
      ...s,
      where: views.length > 1 ? v.part.label : undefined,
      // Statements number their entries, not lines.
      unit: v.part.source ? "entry" : "Line",
    })),
  );
  el.skippedBox.hidden = skipped.length === 0;
  el.skippedTitle.textContent = `${skipped.length} row${skipped.length > 1 ? "s" : ""} not imported`;
  el.skipped.replaceChildren(
    ...skipped.map((s) => {
      const li = document.createElement("li");
      const unit = s.where || s.file ? s.unit.toLowerCase() : s.unit === "entry" ? "Entry" : "Line";
      const where = [s.where, s.file, s.line ? `${unit} ${s.line}` : ""].filter(Boolean).join(", ");
      li.textContent = `${where ? `${where} · ` : ""}${s.reason} — ${s.raw}`;
      return li;
    }),
  );

  const labels = groups.map((g) => g.account.label);
  el.send.textContent = labels.length ? `Send to YNAB (${labels.join(", ")})` : "Send to YNAB";
  el.send.disabled =
    sending ||
    transactions.length === 0 ||
    views.some((v) => !v.account && v.prepared.transactions.length > 0) ||
    unknownCurrency ||
    sameTarget ||
    current.chosen.some((key, i) => key !== reading?.chosen[i]);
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
  reading = undefined;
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

function setControlsDisabled(disabled: boolean): void {
  el.send.disabled = disabled;
  el.file.disabled = disabled;
  el.format.disabled = disabled;
  for (const select of el.accountList.querySelectorAll("select")) select.disabled = disabled;
}

async function send(): Promise<void> {
  if (!current || el.send.disabled || current.chosen.some((key, i) => key !== reading?.chosen[i])) return;
  const secret = loadSecret();
  if (!secret) {
    setStatus("Enter the app secret first.", "error");
    showSettings(true);
    return;
  }
  const groups = sendGroups();
  /** Result per account, in sending order: "YUH CHF: 30 created, 2 already present". */
  const results: string[] = [];
  const summary = () => results.join(" · ");
  el.openYnabBox.hidden = true;
  sending = true;
  setControlsDisabled(true);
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
          el.openYnabBox.hidden = !results.length;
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
    el.openYnabBox.hidden = false;
  } catch (e) {
    setStatus(`Sending failed: ${(e as Error).message}`, "error");
    // Accounts sent before the error can be reviewed in YNAB already.
    el.openYnabBox.hidden = !results.length;
  } finally {
    sending = false;
    setControlsDisabled(false);
    if (current) renderReview();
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
// On Android, open the YNAB app when it is installed (Chrome intent link), else the web app.
// The app opens only if it handles app.ynab.com links; no target, or an empty tab stays behind.
if (/Android/i.test(navigator.userAgent)) {
  el.openYnab.removeAttribute("target");
  el.openYnab.href =
    "intent://app.ynab.com/#Intent;scheme=https;package=com.youneedabudget.evergreen.app;" +
    `S.browser_fallback_url=${encodeURIComponent("https://app.ynab.com/")};end`;
}
void fetchAccounts();
if (new URLSearchParams(location.search).has("shared")) void handleSharedFile();
