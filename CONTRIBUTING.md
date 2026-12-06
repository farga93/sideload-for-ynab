# Contributing

Thanks for helping more banks reach YNAB. The most useful contribution is a bank export format.

## Adding a bank

Sideload reads the bank format catalog of [bank2ynab](https://github.com/bank2ynab/bank2ynab). A format added there helps every bank2ynab user too, so it goes there first.

1. **Delimited text (CSV, TSV, …) that bank2ynab's format can describe**: add a section to [`bank2ynab/data/bank2ynab.conf`](https://github.com/bank2ynab/bank2ynab/blob/develop/bank2ynab/data/bank2ynab.conf) in a pull request to bank2ynab (see their contributing guide). Once it is merged, run `npm run catalog:update` here and open a pull request with the updated catalog.
2. **camt.053 statements** (ISO 20022) need nothing per bank: the `ISO camt.053` format reads them for any bank. Check yours with the steps below, and open an issue if something is read wrongly.
3. **Anything else**: add a section to [`catalog/local.conf`](catalog/local.conf). It uses the same format, plus extension keys documented at the top of the file:
   - a `Currency` column, for exports with several currencies (converted to the budget's currency at the ECB rate);
   - `Skip Rows Where` rules, for rows that must not become transactions (currency exchanges, securities trades);
   - `Sideload Detect Header`, to recognize the file from its first line;
   - `Sideload First Non-Empty`, to take the first non-empty of repeated columns (payee, else sender) instead of joining them;
   - `Sideload Parser`, for a file that is not delimited text, with a coded parser in `src/core/parsers/` (as for BCV's xlsx export).

   When bank2ynab's format gains an equivalent of an extension key, propose the format there as well. Yuh is an example: its plain format was proposed to bank2ynab ([pull request #532](https://github.com/bank2ynab/bank2ynab/pull/532)), while its currency columns and skip rules stay in `local.conf`.

[FORMATS.md](FORMATS.md) lists the formats Sideload reads. It is generated from the catalog: after changing `catalog/` or `src/core/catalog.ts`, run `npx vitest run test/formats.test.ts -u` (`npm test` fails while it is out of date).

### Trying a format

- **Without YNAB**: run `npm run dev` and choose your export in the page. Without a Worker, the page reads the file and shows the review list (dates, amounts, payees, skipped rows with their reason), but cannot send anything.
- **Up to the import**: run `npm run worker:dev` with a `.dev.vars` file (see the README) that points to a test plan in YNAB, never your real budget.
- **Your own exports**: put them in `private/` (git-ignored) and run `npm test`; `test/private.test.ts` reads them without printing any amount or label.

### Tests for a local format

A section in `catalog/local.conf` or a coded parser comes with a test on a **synthetic** file: a fixture in `test/fixtures/`, or a file built in memory like `test/helpers/bcvXlsx.ts` for xlsx. The test checks dates, amounts, payee and memo, skipped rows and `import_id`s; see the Yuh and BCV tests in `test/parsers.test.ts`.

### Updating the bank2ynab catalog

`npm run catalog:update` (or `npm run catalog:update -- <commit-sha>`), then review the diff of `catalog/bank2ynab.conf`, regenerate `FORMATS.md` and run `npm test`.

## Reporting a format that does not work

Open an issue with the *Bank format* template. Describe the file's structure, not its content: the header line, the delimiter, the date and amount formats, the encoding, and one example line **with invented values**. Never attach the export itself.

## Test data and privacy

Bank exports contain personal data: names, account numbers, card digits, salary, places.

- **Never commit a real export**, not even a few lines. `private/` is git-ignored for your own files.
- Tests use **synthetic** files only: invented payees, amounts and dates, with the real file's structure (columns, delimiter, encoding, header and footer lines). See `test/fixtures/yuh.csv` and `test/helpers/bcvXlsx.ts`.
- Do not quote real content in issues, pull requests or commit messages. Describe the structure instead (column names, date and amount formats).

## Code

- Everything in the repository is in English: code, comments, docs, UI text.
- Run `npm test` and `npm run typecheck` before opening a pull request.
- App icons: edit `src/web/public/icon.svg` and `icon-maskable.svg` (drawing inside the central 80% circle), then render the PNGs, e.g. with Inkscape:
  `inkscape icon.svg -w 512 -o icon-512.png`, `inkscape icon.svg -w 192 -o icon-192.png`, `inkscape icon-maskable.svg -w 512 -o icon-maskable-512.png` (in `src/web/public/`).
- By contributing, you agree that your contribution is licensed under the [AGPL-3.0-or-later](LICENSE), like the rest of the project.
