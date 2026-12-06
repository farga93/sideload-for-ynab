/** Key of a YNAB account configured in the Worker (`ACCOUNTS`), e.g. "bcv-savings". */
export type AccountKey = string;

/** Allowed account keys: short, URL- and log-safe. */
export const ACCOUNT_KEY = /^[a-z0-9-]{1,32}$/;

/** Public part of a configured account, sent to the page by GET /api/config. */
export interface AccountInfo {
  key: AccountKey;
  /** Name shown in the page, e.g. "BCV savings". */
  label: string;
  /** ISO 4217 code: currency of rows whose format has no Currency column. */
  currency: string;
  /** Bank formats (catalog section names) that feed this account, to suggest it. */
  formats: string[];
}

/** Body of GET /api/config. */
export interface ConfigResponse {
  /** ISO 4217 currency of the YNAB budget: every amount sent is converted into it. */
  budgetCurrency: string;
  accounts: AccountInfo[];
}

/** Row read from a bank export, before currency conversion. */
export interface ParsedRow {
  /** ISO date YYYY-MM-DD. */
  date: string;
  /** Amount in milliunits of the original currency (spending is negative). */
  amount: number;
  currency: string;
  payee: string;
  memo?: string;
  /** Line or sheet row in the source file, to locate a row skipped later (e.g. no FX rate). */
  line?: number;
  /** File the row comes from, when several files are read together. */
  file?: string;
}

/** Row left out by a parser, shown on screen with the reason. */
export interface SkippedRow {
  line: number;
  /** File the row comes from, when several files are read together. */
  file?: string;
  reason: string;
  raw: string;
}

export interface ParseResult {
  /** Name of the bank format (catalog section) used to read the file. */
  profile: string;
  rows: ParsedRow[];
  skipped: SkippedRow[];
}

/** Transaction ready for YNAB: amount in milliunits of the budget currency. */
export interface Transaction {
  date: string;
  amount: number;
  payee_name: string;
  memo?: string;
  import_id: string;
}

/** Transaction prepared on the review screen, with the original currency of its row (for routing). */
export interface PreparedTransaction extends Transaction {
  /** Currency of the row in the file (after `withAccountCurrency`), before conversion. */
  currency: string;
}

/** Maximum transactions per POST /api/import; the page splits larger imports. */
export const MAX_BATCH = 500;

/** Body of POST /api/import, shared by the web page and the Worker. */
export interface ImportRequest {
  account: AccountKey;
  transactions: Transaction[];
}

export interface ImportResponse {
  created: number;
  duplicates: number;
}
