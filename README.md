# Sideload for YNAB

Import bank exports into [YNAB](https://www.ynab.com) from your phone or computer, for banks that YNAB cannot connect to. On Android, you share the export from your banking app to Sideload, check the list, and send it to YNAB through its API.

YNAB's own file import only works in the web app and on iPad, and converting files by hand (cleaning them up, running a CSV converter, converting foreign-currency spending) is tedious. Sideload replaces those steps: the file is read in the browser, foreign currencies are converted at the ECB rate of the day, and the transactions arrive in YNAB ready to approve.

Bank formats come from the [bank2ynab](https://github.com/bank2ynab/bank2ynab) catalog (over 100 formats from more than 20 countries), plus a few local formats that its catalog cannot describe yet (**Yuh** with its currency column, **BCV**'s xlsx export), and **camt.053** statements (ISO 20022), which most Swiss banks and many European ones provide. Each bank file is sent to one of the YNAB accounts you configure. See [FORMATS.md](FORMATS.md) for the list of formats.

Sideload for YNAB is an independent project. It is not affiliated with, sponsored or endorsed by YNAB.

## Why Sideload?

Other ways to get bank transactions into YNAB, at the time of writing:

| Option | What it does | Limits |
| --- | --- | --- |
| YNAB Direct Import | Links the bank account; transactions arrive by themselves. | The best option when your bank is supported, but many banks are not. |
| YNAB File-Based Import | Imports a file (CSV, OFX, QFX, QIF) downloaded from the bank. | Web app and iPad only; amounts are imported as they are in the file. |
| [ynab-csv](https://github.com/aniav/ynab-csv) | Converts a bank CSV into YNAB's CSV format in the browser, with your column mapping. | The converted file still goes through File-Based Import. |
| [bank2ynab](https://github.com/bank2ynab/bank2ynab) | Converts exports of over 100 banks, and can send them through the YNAB API. | A Python command-line tool, run on a computer. |

Sideload uses bank2ynab's catalog and adds what the others do not combine: it works from a phone (Android share menu) as from a computer, converts foreign currencies at the ECB rate, sends through the API without duplicates, and leaves out the rows that are not spending (currency exchanges, securities trades) when the format describes them. In return, you deploy it yourself on a free Cloudflare account.

## Features

- **Bank formats from bank2ynab**: reads the delimited-text exports described in bank2ynab's catalog (a pinned copy in `catalog/`), in the browser. The payee and memo keep the bank's text.
- **Format detection**: Yuh, BCV and camt.053 are recognized from the file's content; other banks from the file name, or chosen from the list.
- **Your accounts**: you list the YNAB accounts to feed, each with its currency and the bank formats that usually go to it. The app proposes the account and remembers your last choice for each format, e.g. a BCV savings account next to the private one.
- **Split by currency**: when a file holds several currencies and you configured an account per currency for its format, one send splits it: e.g. Yuh's CHF rows go to a *Yuh CHF* account and its EUR rows to a *Yuh EUR* account, so each YNAB account follows the movements of its currency in the bank's app. The review screen shows the account of every row. Currency exchanges made in the bank's app are still skipped (listed with the reason), so record them yourself between the two accounts.
- **Yuh**: reads the CSV export from the Yuh app (Account → Documents) as is.
- **BCV**: reads the "Liste des opérations" xlsx export from BCV e-banking.
- **camt.053 statements**: reads ISO 20022 bank statements (any version) of any bank, one or several at once, or a zip of them. Statements are grouped by account (IBAN), each with its YNAB account, and an operation listed by two overlapping statements (a day's and a week's) is imported once. A statement is never split by currency: all of it goes to the YNAB account chosen for its IBAN. Other files in a zip (a PDF copy…) are left aside. Transfers get the counterparty's full name and the payment's message; card payments keep the bank's text. The app remembers the YNAB account chosen for each IBAN on the device, under a short hash of the IBAN (it hides the IBAN from a glance, not from someone who knows the bank and tries numbers).
- **Currency conversion**: converts transactions in another currency than your YNAB budget's into it, at the official ECB rate of the transaction day, or of the previous business day for weekends and holidays. The original amount stays in the memo, e.g. `12.50 EUR @ 0.9312`, so a single-currency budget keeps a correct balance. Works for the about 30 currencies the ECB publishes (EUR, USD, GBP, CHF, JPY…), for the budget as for the transactions.
- **No duplicates**: each transaction gets an `import_id` in YNAB's own format. Re-importing a file, or exports with overlapping dates, does not create duplicates.
- **Review first**: the app shows every transaction before sending, and lists every row it leaves out (currency exchanges, securities trades, currencies without an ECB rate) with the reason.
- **Review in YNAB**: transactions arrive unapproved and without a category. YNAB's own payee matching suggests the categories.
- **Android share target**: once installed from Chrome, the app appears in the Android share menu.

## How it works

```
Phone or PC (browser)                           Cloudflare Worker            YNAB API
┌──────────────────────────────────┐           ┌──────────────────┐
│ bank file → detect format → parse│  JSON     │ POST /api/import │  POST
│ → convert (ECB rates) → review   │ ────────► │ check secret     │ ──────► transactions
│ → choose account → send          │           │ validate batch   │
└──────────────────────────────────┘           │ add YNAB token   │
                                               └──────────────────┘
```

A single Cloudflare Workers deployment serves both the static web app and a small API endpoint.

- **The bank file stays on your device.** Parsing and currency conversion run in the browser. Only the normalized list of transactions is sent. One exception: if you share a file to the app while its service worker is not active (the very first share right after installing, or after the browser cleared the site's storage), Android uploads the file to the Worker, which discards it unread and asks you to pick it again. The app asks the browser for persistent storage to make this rare.
- **The YNAB token never reaches the browser.** It is a Cloudflare secret. The page authenticates to the Worker with a separate app secret.
- **The Worker is deliberately narrow.** It can only create transactions in the accounts you configured, and the page only learns their names, never their YNAB IDs. It never reads from YNAB, and it does not log or store request content.
- **Exchange rates** come from the public [Frankfurter](https://frankfurter.dev) API (ECB reference rates). Only dates are sent.

Cloudflare is a trusted third party in this design: the normalized transactions pass through the Worker. If that is not acceptable for you, this project is not a good fit as is.

## Setup

You need a YNAB account, a free Cloudflare account and Node.js 22 (`.nvmrc` is provided for [nvm](https://github.com/nvm-sh/nvm)).

1. **Install dependencies**

   ```sh
   nvm use
   npm install
   ```

2. **Collect the YNAB IDs.** Create a personal access token in YNAB under *Account settings → Developer settings*. Open each target account in the YNAB web app: the URL looks like `https://app.ynab.com/<plan_id>/accounts/<account_id>`.

3. **Configure the Worker.** Put the URL of the public repository of the code you deploy in `SOURCE_URL` in `wrangler.jsonc` (see [License](#license)). Your personal settings are Cloudflare secrets, so they never end up in a file of the repository. Choose a long random string for `APP_SECRET`:

   ```sh
   npx wrangler login
   npx wrangler secret put YNAB_TOKEN
   npx wrangler secret put APP_SECRET
   npx wrangler secret put YNAB_PLAN_ID
   npx wrangler secret put BUDGET_CURRENCY
   npx wrangler secret put ACCOUNTS
   ```

   `BUDGET_CURRENCY` is the ISO code of your YNAB plan's currency, e.g. `CHF`: every amount is converted into it before sending.

   `ACCOUNTS` is a JSON list, typed on one line, of the YNAB accounts to feed:

   ```json
   [{"key":"yuh","label":"Yuh","currency":"CHF","ynabAccountId":"<account_id>","formats":["CH Yuh"]},
    {"key":"bcv","label":"BCV private","currency":"CHF","ynabAccountId":"<account_id>","formats":["CH BCV"]},
    {"key":"bcv-savings","label":"BCV savings","currency":"CHF","ynabAccountId":"<account_id>","formats":["CH BCV"]}]
   ```

   - `key`: short identifier (lowercase letters, digits and `-`), sent by the page.
   - `label`: name shown in the app.
   - `currency`: currency of the account, used for formats without a currency column. An account in another currency than the budget's is converted like any foreign transaction. When several accounts of a format have different currencies, each row goes to the first account of its currency in this list, and rows in a currency without an account go to the format's account in the budget currency; amounts are still converted into the budget currency. YNAB only detects duplicates within one account: if you add a currency account for a format you already imported, rows already sent to the other account are created again in the new one when an export overlaps those dates, so start with an export of new transactions only.
   - `formats`: names of the bank formats (as shown in the app's format list) that usually go to this account, so the app can propose it, e.g. `"CH BCV"` and `"ISO camt.053"`. Optional.

   To change an account later, run `npx wrangler secret put ACCOUNTS` again with the whole list.

   **Upgrading a Worker deployed before configurable accounts** (with `YNAB_PLAN_ID`, `YNAB_ACCOUNT_YUH` and `YNAB_ACCOUNT_BCV` in `wrangler.jsonc`): a secret cannot take the name of a variable that is still deployed, so run `npm run deploy` first, which removes those variables, then put the `YNAB_PLAN_ID`, `BUDGET_CURRENCY` and `ACCOUNTS` secrets. In between, imports fail with "ACCOUNTS is not set" and nothing is sent.

4. **Deploy**

   ```sh
   npm run deploy
   ```

5. **Open the app** at the URL Wrangler prints, open *Settings* and enter the app secret. On Android, install it from **Chrome** with *Install app*, so that it appears in the share menu. Other browsers may install it without the share menu: with Brave, for example, the app works but cannot receive shared files.

To try it first without touching your real budget, point the IDs at a test plan in YNAB.

## Usage

- **Yuh (Android):** export the CSV from the Yuh app and share it to *Sideload*. Don't open or re-save the CSV first: spreadsheet apps change its structure. With one Yuh account per currency in `ACCOUNTS`, a single send splits the export between them.
- **BCV (PC):** download the camt.053 statements from BCV-net (one, or several selected: they come as a zip; enable camt.053 under *Preferences → CAMT - ISO*) or "Liste des opérations" as xlsx, open the app in a desktop browser, and choose the files. Both give the same `import_id`s, so you can switch from one to the other without duplicates; with camt.053, transfers get the counterparty's full name, which can differ from the payee of earlier xlsx imports.
- **Other banks:** choose the export file; if the format is not recognized from its name, pick it in the *Bank format* list.
- Check the list, press *Send to YNAB*, then *Open YNAB* to approve the transactions there (on Android it opens the YNAB app when installed, else the web app).

## Development

```sh
npm test               # unit tests (Vitest)
npx vitest run test/parsers.test.ts -t "BCV"   # one file / one test
npm run typecheck      # TypeScript: web/core, Worker and tests
npm run dev            # web page only (Vite), no API
npm run worker:dev     # build + local Worker with API on http://127.0.0.1:8787
```

`npm run worker:dev` reads local secrets from `.dev.vars` (git-ignored), for example:

```sh
YNAB_TOKEN="..."
APP_SECRET="local-test-secret"
YNAB_PLAN_ID="..."
BUDGET_CURRENCY="CHF"
ACCOUNTS='[{"key":"yuh","label":"Yuh","currency":"CHF","ynabAccountId":"...","formats":["CH Yuh"]}]'
```

### Project layout

| Path | Contents |
| --- | --- |
| `catalog/` | `bank2ynab.conf` (pinned copy of bank2ynab's catalog, MIT, source in `source.json`) and `local.conf` (Sideload's own formats and extension keys). |
| `scripts/` | `update-catalog.mjs`, behind `npm run catalog:update`. |
| `src/core/` | Pure logic, runs in the browser: catalog reader, format detection, profile engine, BCV parser, minimal xlsx reader, amounts in milliunits, ECB rates, `import_id`. |
| `src/worker/` | Cloudflare Worker: app-secret check, batch validation, call to the YNAB API. |
| `src/web/` | The PWA: page, styles, manifest with share target, service worker. |
| `test/` | Unit tests and synthetic fixtures; `formats.test.ts` generates `FORMATS.md`. |

### Test data and privacy

Never commit real bank exports. Fixtures in `test/fixtures/` and `test/helpers/` are synthetic and only reproduce the file structure. You can drop your own exports in `private/` (git-ignored): `test/private.test.ts` then checks that they parse, without printing any amount or label.

### Bank format catalog

`npm run catalog:update` replaces `catalog/bank2ynab.conf` with the latest version from bank2ynab (or a given commit: `npm run catalog:update -- <sha>`) and records it in `catalog/source.json`. Review the diff and run the tests before committing. After an update (or a change to `src/core/catalog.ts`), regenerate the list of formats with `npx vitest run test/formats.test.ts -u` (`npm test` fails while [FORMATS.md](FORMATS.md) is out of date). To add a bank, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Limitations

- Only currencies with an ECB reference rate can be converted; rows in other currencies are listed as skipped. A row from today is only imported once the ECB has published the day's rate (around 16:00 CET).
- bank2ynab formats that need one of its Python plugins (PDF, xls, custom parsing) cannot be read in the browser; they are not offered.
- Bank export formats can change without notice; the formats rely on the current column layout.
- BCV truncates transaction labels to about 22 characters in the xlsx export, and card payment labels to about 27 in both formats.
- The YNAB API base path is configurable (`YNAB_API_BASE`) because the API is moving from `/budgets` to `/plans`.

## License

Copyright (C) 2026 farga

The bank format catalog in `catalog/bank2ynab.conf` comes from bank2ynab and is distributed under the MIT License; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

This program is free software: you can redistribute it and/or modify it under the terms of the [GNU Affero General Public License](LICENSE) as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more details.

In short: if you distribute this tool, or run a modified version of it as a service for other people, you must share your source code under the same license. The app's *Source code* link (`/source`, configured by `SOURCE_URL` in `wrangler.jsonc`) is there for that purpose: point it to your own repository if you deploy a modified version.
