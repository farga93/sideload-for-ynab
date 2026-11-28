# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Everything in the repository is in English: code comments, docs, `.md` files, test names, UI text and error messages. Exception: bank-specific labels the parsers must match (BCV headers such as "Date d'exécution", Yuh's "Twint à" / "Transfert à").

## License

AGPL-3.0-or-later (`LICENSE`, `package.json`), chosen so that anyone reusing the tool, including as a hosted service, must share their code. Keep the app's "Source code" footer link (`/source` → `SOURCE_URL` var) working. New dependencies must be AGPL-compatible (MIT, BSD, Apache-2.0, LGPL, GPL-3.0 are fine).

## Personal data

Bank exports contain personal data and must never be committed.
- Put real exports in `private/` (git-ignored). Never copy them into `test/` or quote their content in code, tests, commit messages or docs.
- Fixtures are synthetic: `test/fixtures/yuh.csv`, and `test/helpers/bcvXlsx.ts`, which builds a BCV-shaped xlsx in memory.
- `test/private.test.ts` runs only when `private/` has files, and asserts on shape only so no real value is printed.
- `.dev.vars` (local Worker secrets) and `CLAUDE.local.md` (personal instructions) are git-ignored.

## Commands

Node 22 via nvm (`.nvmrc`). In non-interactive shells run `. ~/.nvm/nvm.sh && nvm use 22` first.

- `npm test`: Vitest. Single file: `npx vitest run test/parsers.test.ts`; single test: add `-t "<name>"`.
- `npm run typecheck`: three `tsc` passes: browser/core (`tsconfig.json`), Worker (`src/worker/tsconfig.json`, Cloudflare types), tests (`test/tsconfig.json`, Node types).
- `npm run dev`: Vite dev server for the page only (no `/api`).
- `npm run worker:dev`: build, then `wrangler dev` on :8787 (page + API), secrets from `.dev.vars`.
- `npm run deploy`: build, then `wrangler deploy`. Secrets (`npx wrangler secret put`): `YNAB_TOKEN`, `APP_SECRET`, `YNAB_PLAN_ID`, `BUDGET_CURRENCY` (ISO code of the plan currency) and `ACCOUNTS` (JSON list of accounts, see README), so no personal setting is ever in a committed file; `YNAB_API_BASE` and `SOURCE_URL` are `vars` in `wrangler.jsonc`.

## Purpose

Project name: **Sideload for YNAB** (repo and Worker `sideload-for-ynab`). YNAB's API terms only allow "YNAB" in an app name or web address when preceded by "for". Positioning: import exports of banks without API access into YNAB from phone and PC; bank format descriptions come from the bank2ynab catalog, Sideload adds the mobile/browser UI, currency conversion and formats bank2ynab cannot describe.

Started as an importer for Yuh (CSV from the Android app) and BCV (xlsx "Liste des opérations" from web e-banking; camt.053 can also be enabled in BCV-net, evaluation pending) transactions into a single-currency CHF YNAB budget (now any ECB currency, `BUDGET_CURRENCY`), without an always-on machine. YNAB categorizes by payee (confirmed for API-created transactions on the first real import, which also confirmed the `/v1/plans` path) and the user reviews in YNAB, so transactions are sent with `approved: false` and no category.

## Architecture

One Cloudflare Workers deployment serves the static PWA (Vite build of `src/web/` into `dist/`), `GET /api/config` and `POST /api/import`.

- **`catalog/`**: `bank2ynab.conf` is a pinned copy of bank2ynab's format catalog (MIT, commit in `source.json`, updated with `npm run catalog:update`; never edit it by hand). `local.conf` holds Sideload's own formats in the same INI format plus extension keys (`Currency` column role, `Skip Rows Where`, `Sideload Parser`, `Sideload Detect Header`, `Sideload First Non-Empty`); a local section replaces a bank2ynab one of the same name. Both are bundled with `?raw` imports (`src/core/catalogData.ts`). `FORMATS.md` (list of formats, linked from the README) is generated from them by `test/formats.test.ts`: after any change to `catalog/` or `src/core/catalog.ts` (checks, reasons, detection), regenerate it with `npx vitest run test/formats.test.ts -u`, or `npm test` fails.
- **`src/core/`**: pure logic, runs in the browser. `catalog.ts` turns INI sections (`ini.ts`, Python `RawConfigParser` dialect) into `BankProfile`s, marking those this engine cannot read (`unsupported`: bank2ynab Python plugins, no date or amount column…). `detectProfiles` finds the format from the content (BCV xlsx sheet, `Sideload Detect Header`) then from the file name (bank2ynab's `get_files` rules). `parseExport` runs the BCV coded parser or `profile.ts`, which follows bank2ynab's semantics (header/footer rows, repeated roles merged, inflow/outflow indicator, conversion factor, payee falling back to memo) but keeps the bank's text, parses amounts without floats (`parseBankAmount`, decimal separator inferred per file), infers a missing date format (`inferDateFormat`, refuses day/month ambiguity), lists every unusable row as skipped and returns newest-first files oldest first. Both return `ParsedRow`s in original currency plus `SkippedRow`s with a reason. `prepare` sorts by date, `assignImportIds` builds `YNAB:[milliunits]:[date]:[occurrence]`, then rows in another currency than the budget's are converted at the ECB rate of the day (`fx.ts`: one Frankfurter request in base EUR for all currencies, cross rates through EUR, weekends and holidays fall back to the previous business day, rounded to the budget currency's minor unit, original amount appended to the memo). `foreignRange` tells the page which rates to fetch.
- **`src/core/xlsx.ts`**: minimal first-sheet reader on top of `fflate` (shared strings, numbers, inline strings). Deliberately no full xlsx library.
- **`src/worker/`**: deliberately narrow. Checks `Authorization: Bearer <APP_SECRET>` (constant-time), strictly validates and re-builds the batch, maps the account key to its YNAB account ID through the `ACCOUNTS` secret (`parseAccounts`), adds the YNAB token, forwards to `{YNAB_API_BASE}/{YNAB_PLAN_ID}/transactions`. It never reads from YNAB. Logic in `handler.ts` (injectable `fetch`); `index.ts` only routes (`/api/import`, `/api/config`, `/share`, `/source`, then static assets). `GET /api/config` returns `BUDGET_CURRENCY` and the accounts (key, label, currency, formats) without their YNAB IDs, behind the app secret.
- **`src/web/`**: `main.ts` drives a single screen (file input → format → account → review table → send). The file is parsed once per format; choosing another account only re-runs `withAccountCurrency` and `prepare`. Split by currency: when the chosen account is configured for the format and the format's accounts have different currencies, `currencyRoutes` maps each currency to the format's first account in that currency (unmatched currencies: its account in the budget currency), independently of the chosen account, and `routeTransactions` groups the prepared transactions; `send` posts each group to `/api/import` in turn. The app secret, the configuration (`config`: budget currency and accounts from `/api/config`, for offline review) and the last account per format (`account-for:<format>`, used by `suggestAccount`) are kept in `localStorage`. Android Web Share Target: `public/manifest.webmanifest` posts the shared file to `/share`, `public/sw.js` stores it in Cache Storage and redirects to `/?shared=1`, where `main.ts` reads and deletes it. If the service worker is not active yet, the Worker answers `/share` with that redirect and drops the file. Security headers (CSP) are in `public/_headers`.

## Bank format details

- **Yuh** (`[CH Yuh]` in `catalog/local.conf`; bank2ynab PR #532 adds the same format without the extensions): UTF-8 with BOM, `;`-separated, dates `DD/MM/YYYY`, text fields wrapped in literal quotes (`"""Example Shop"""`). Debits are already negative, so DEBIT and CREDIT are both `Inflow`. Payee = `RECIPIENT`, else `SENDER` (`Sideload First Non-Empty = Payee`), else the memo. Currency columns pair with DEBIT and CREDIT. Memo = ACTIVITY NAME + LOCALITY. Skip rules: securities rows, rows with both debit and credit (currency exchange); currencies without an ECB rate are skipped by `prepare`.
- **BCV** (`[CH BCV]`, `Sideload Parser = bcv`, coded in `src/core/parsers/bcv.ts`): header row "Date d'exécution / Opérations / Débit / Crédit / Date valeur / Solde" after an account info block; newest first (reversed by the parser); dates as text `DD.MM.YYYY`; amounts are positive numeric cells, sometimes with float artifacts (rounded to the centime). Labels are truncated by the bank to ~22 chars. A `PMT <METHOD> ` prefix is stripped from the payee and mapped to the memo (`Twint`, `Card`, `E-commerce`; unknown codes kept as is).

## Invariants

- **Confidentiality**: the raw bank file stays on the device; only the normalized batch reaches the Worker. Known exception, documented in the README: an Android share while no service worker is active uploads the file to `/share`, where the Worker discards it unread (the page requests persistent storage to make this rare). The Worker must not log or store request bodies (`observability` disabled; no KV/D1).
- **Stable `import_id`s**: re-importing the same row must always give the same ID, or YNAB creates a duplicate. Hence:
  - `prepare` assigns import_ids to all rows *before* any can be skipped (e.g. "rate not published yet"), so a skipped row does not shift the others' occurrences on the next import;
  - rows in another currency than the budget's use their own namespace and original amount (`EUR:-12500:2026-11-07:1`, `USD:…`), so they never collide with budget-currency rows and do not depend on the rate; rows in the budget currency or "" use `YNAB:`;
  - rows are numbered oldest first (the BCV parser and the profile engine reverse newest-first exports), so a newer same-day, same-amount operation gets the next occurrence instead of shifting existing ones;
  - the converted amount must not change between imports: `rateFor` only falls back to an earlier fixing when it is final (weekend → Friday, or a later fixing proves a holiday). Otherwise the row is skipped as "not published yet". The page fetches rates up to today for that reason.
- **Amounts** are integer milliunits, parsed from text without floats by `parseBankAmount` (`money.ts`): at most 2 decimals; the decimal separator is inferred over the whole file (`inferDecimalSeparator`), so "1,234" is 1234 in a file whose decimals use "." and rejected as ambiguous when the file gives no evidence. Only FX conversion, the conversion factor and xlsx numeric cells go through a float, rounded half away from zero: to the minor unit of the budget currency for FX (the centime for CHF, the unit for JPY), to the centime otherwise.
- **Currency**: parsers give rows without a currency in the file currency "" (the BCV xlsx too); `withAccountCurrency` fills in the chosen account's currency. Until an account is chosen and the budget currency is known (from `/api/config`), `Prepared.unknownCurrency` is set: amounts are shown as in the file and nothing can be sent. Account keys never enter import_ids, so moving a format to another key keeps its IDs. Routing to accounts happens after `prepare` numbers the whole file, so splitting by currency never changes an import_id. YNAB only detects duplicate import_ids within one account, so a row must always go to the same account: routes depend on `ACCOUNTS` only, not on the account chosen in the page (adding a currency account to a format already imported re-creates overlapping rows there; documented in the README).
- **No row disappears silently**: every unimported row is listed on the review screen with its reason. If the ECB rates cannot be fetched, only the rows in another currency are skipped.
- **YNAB limits**: payee ≤ 200, memo ≤ 500 UTF-16 units; `prepare` truncates (keeping the FX note) and the Worker rejects anything longer.
- **Batch limit**: `MAX_BATCH` (500, `src/core/types.ts`) is enforced by the Worker; the page sends larger imports in several requests.
- `POST .../transactions/import` only triggers linked-account sync; it does not upload a file.

## Open points

- Android share sheet: works for the Yuh CSV when the PWA is installed from Chrome (confirmed 2026-11-28); a PWA installed from Brave does not appear in the share menu.
- Frankfurter advertises a v2 API; v1 still works.
