import { strToU8, zipSync } from "fflate";

/** Synthetic camt.053 entry: every name, IBAN and amount here is invented. */
export interface CamtEntry {
  date: string;
  /** Decimal text as in the file, e.g. "45.50". */
  amount: string;
  debit: boolean;
  currency?: string;
  status?: string;
  info?: string;
  /** Counterparty name: creditor of a debit, debtor of a credit. */
  party?: string;
  remittance?: string[];
  ref?: string;
  /** `NtryRef` given alone (banks that number entries within each statement). */
  entryRef?: string;
  /** Booking date as a date-time instead of a date. */
  dateTime?: boolean;
  /** Several transaction details (a batch booking): their counterparty names. */
  batch?: string[];
}

export interface CamtStatementSpec {
  iban: string;
  from: string;
  to: string;
  entries: CamtEntry[];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Builds a camt.053 document. `version` "08" uses the 2019 layout (`Sts/Cd`, `Pty/Nm`),
 * "04" the older one (`Sts` text, `Cdtr/Nm`). A namespace prefix can be used on every element.
 */
export function buildCamt(
  statements: CamtStatementSpec[],
  { version = "08", prefix = "" }: { version?: "04" | "08"; prefix?: string } = {},
): string {
  const t = (name: string, body: string, attrs = "") => `<${prefix}${name}${attrs}>${body}</${prefix}${name}>`;
  const v08 = version === "08";
  const party = (role: string, name: string) =>
    t(role, v08 ? t("Pty", t("Nm", esc(name))) : t("Nm", esc(name)));
  const stmt = (s: CamtStatementSpec, n: number) =>
    t(
      "Stmt",
      t("Id", `STMT-${n}`) +
        t("ElctrncSeqNb", String(n)) +
        t("CreDtTm", `${s.to}T20:00:00`) +
        t("FrToDt", t("FrDtTm", `${s.from}T00:00:00`) + t("ToDtTm", `${s.to}T23:59:59`)) +
        t("Acct", t("Id", t("IBAN", s.iban)) + t("Ccy", "CHF")) +
        s.entries
          .map((e) => {
            const role = e.debit ? "Cdtr" : "Dbtr";
            const names = e.batch ?? (e.party ? [e.party] : []);
            const details = (names.length ? names : [""])
              .map((name, i) =>
                t(
                  "TxDtls",
                  t("Refs", t("MsgId", `MSG-${i}`)) +
                    (name ? t("RltdPties", party(role, name)) : "") +
                    (i === 0 && e.remittance ? t("RmtInf", e.remittance.map((u) => t("Ustrd", esc(u))).join("")) : ""),
                ),
              )
              .join("");
            return t(
              "Ntry",
              (e.entryRef ?? e.ref ? t("NtryRef", e.entryRef ?? `N-${e.ref}`) : "") +
                t("Amt", e.amount, ` Ccy="${e.currency ?? "CHF"}"`) +
                t("CdtDbtInd", e.debit ? "DBIT" : "CRDT") +
                (v08 ? t("Sts", t("Cd", e.status ?? "BOOK")) : t("Sts", e.status ?? "BOOK")) +
                t("BookgDt", e.dateTime ? t("DtTm", `${e.date}T10:15:00`) : t("Dt", e.date)) +
                t("ValDt", t("Dt", e.date)) +
                (e.ref ? t("AcctSvcrRef", e.ref) : "") +
                t("BkTxCd", t("Domn", t("Cd", "PMNT"))) +
                t("NtryDtls", details) +
                (e.info ? t("AddtlNtryInf", esc(e.info)) : ""),
            );
          })
          .join(""),
    );
  const ns = `urn:iso:std:iso:20022:tech:xsd:camt.053.001.${version}`;
  const xmlns = prefix ? ` xmlns:${prefix.slice(0, -1)}="${ns}"` : ` xmlns="${ns}"`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    t("Document", t("BkToCstmrStmt", t("GrpHdr", t("MsgId", "MSG")) + statements.map((s, i) => stmt(s, i + 1)).join("")), xmlns)
  );
}

export const camtBytes = (...args: Parameters<typeof buildCamt>) => strToU8(buildCamt(...args));

/** Zip archive of named files, as BCV-net delivers several statements. */
export function buildZip(files: Record<string, string | Uint8Array>): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(files).map(([n, c]) => [n, typeof c === "string" ? strToU8(c) : c])));
}
