import { expect, it } from "vitest";
import type { BankProfile } from "../src/core/catalog";
import { PROFILES } from "../src/core/catalogData";

// FORMATS.md is generated from the catalog (catalog/ read by src/core/catalog.ts): this test
// fails when it is out of date. Regenerate it with: npx vitest run test/formats.test.ts -u
// The output must only depend on the catalog, not on the runtime: hence a fixed country list
// instead of Intl.DisplayNames, and a code-point sort instead of localeCompare.

/** Country prefixes used in section names ("CH UBS…"). Add a missing one here. */
const COUNTRIES: Record<string, string> = {
  AT: "Austria", AU: "Australia", BE: "Belgium", BR: "Brazil", CA: "Canada", CH: "Switzerland",
  CO: "Colombia", CZ: "Czechia", DE: "Germany", DK: "Denmark", ES: "Spain", FI: "Finland",
  FR: "France", HU: "Hungary", IE: "Ireland", IT: "Italy", LT: "Lithuania", LV: "Latvia",
  MV: "Maldives", NL: "Netherlands", NO: "Norway", NZ: "New Zealand", PL: "Poland",
  PT: "Portugal", SE: "Sweden", SG: "Singapore", SK: "Slovakia", UK: "United Kingdom",
  US: "United States",
};

/** Two-letter prefix of a section name, or undefined for "Wise", "Revolut"… */
const prefix = (name: string) => /^([A-Z]{2}) /.exec(name)?.[1];

const byText = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** Plain-text table cell, with Markdown syntax characters escaped. */
const cell = (text: string) => text.replace(/[\\`*_<>[\]|]/g, "\\$&");
/** Code-span table cell: only the pipe needs escaping there (GitHub's table syntax). */
const code = (text: string) => (text ? `\`${text.replace(/`/g, "'").replace(/\|/g, "\\|")}\`` : "");

/**
 * File extension, from "Source Filename Extension", else from the end of a regex name pattern
 * (Yuh: "\.[cC][sS][vV]$" gives ".csv").
 */
function extension(p: BankProfile): string {
  if (p.extension) return p.extension.toLowerCase();
  if (!p.useRegex) return "";
  const end = /\\\.((?:\[[a-zA-Z]{2}\]|[a-zA-Z])+)\$?\)?$/.exec(p.filenamePattern)?.[1];
  return end ? `.${end.replace(/\[([a-zA-Z])[a-zA-Z]\]/g, "$1").toLowerCase()}` : "";
}

/** File extension, and whether the app recognizes the file from its content whatever its name. */
function fileKind(p: BankProfile): string {
  const fromContent = p.parser === "bcv" || p.detectHeader !== undefined;
  return [code(extension(p)), fromContent ? "recognized from its content" : ""].filter(Boolean).join(", ");
}

const source = (p: BankProfile) => (p.origin === "local" ? "Sideload" : "bank2ynab");

function formatsMarkdown(profiles: BankProfile[]): string {
  const byName = (a: BankProfile, b: BankProfile) => byText(a.name, b.name);
  const supported = profiles.filter((p) => !p.unsupported);
  const groups = new Map<string, BankProfile[]>();
  for (const p of supported) {
    const country = prefix(p.name);
    const key = country ? COUNTRIES[country] ?? country : "Other";
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const keys = [...groups.keys()].filter((k) => k !== "Other").sort(byText);
  if (groups.has("Other")) keys.push("Other");

  const lines = [
    "# Bank formats",
    "",
    "<!-- Generated from catalog/ by test/formats.test.ts. Do not edit by hand: run `npx vitest run test/formats.test.ts -u`. -->",
    "",
    `Sideload reads ${supported.length} bank export formats: those of the [bank2ynab](https://github.com/bank2ynab/bank2ynab) catalog (pinned copy in \`catalog/bank2ynab.conf\`) and Sideload's own (\`catalog/local.conf\`). The app proposes a format from the file's name (or content), and you can always pick one in the *Bank format* list.`,
    "",
    "Your bank is missing or its format has changed? See [CONTRIBUTING.md](CONTRIBUTING.md).",
    "",
  ];
  for (const key of keys) {
    lines.push(`## ${key}`, "", "| Format | Source | File |", "| --- | --- | --- |");
    for (const p of groups.get(key)!.sort(byName)) {
      lines.push(`| ${cell(p.name)} | ${source(p)} | ${fileKind(p)} |`);
    }
    lines.push("");
  }
  lines.push(
    "## Not supported",
    "",
    "Sideload cannot read these formats yet, most often because they need one of bank2ynab's Python plugins. They are not offered in the app.",
    "",
    "| Format | Source | Reason |",
    "| --- | --- | --- |",
  );
  for (const p of profiles.filter((p) => p.unsupported).sort(byName)) {
    lines.push(`| ${cell(p.name)} | ${source(p)} | ${code(p.unsupported!)} |`);
  }
  lines.push("");
  return lines.join("\n");
}

it("knows the country of every two-letter prefix", () => {
  const unknown = PROFILES.map((p) => prefix(p.name)).filter((c) => c && !(c in COUNTRIES));
  expect(unknown, "add these prefixes to COUNTRIES").toEqual([]);
});

it("reads the extension at the end of a regex file name pattern", () => {
  const yuh = PROFILES.find((p) => p.name === "CH Yuh")!;
  expect(extension(yuh)).toBe(".csv");
});

it("FORMATS.md lists the catalog's formats", async () => {
  await expect(formatsMarkdown(PROFILES)).toMatchFileSnapshot("../FORMATS.md");
});
