import { parseBankAmount } from "../money";
import type { ParsedRow, SkippedRow } from "../types";
import { child, children, parseXml, textAt, type XmlElement } from "../xml";
import { splitLabel } from "./bcv";

/** Namespace of an ISO 20022 bank-to-customer statement, any version (camt.053.001.02 to .13). */
const CAMT053 = /^urn:iso:std:iso:20022:tech:xsd:camt\.053\.001\.\d{2}$/;

/**
 * Row of a statement, with the bank's reference of the entry to drop duplicates across
 * statements: `AcctSvcrRef` only, unique per entry. `NtryRef` is not used: many banks number
 * it within one statement (1, 2, 3…), so two statements would share references.
 */
export interface StatementRow extends ParsedRow {
  ref?: string;
}

export interface StatementSkip extends SkippedRow {
  ref?: string;
}

/** One account statement (`Stmt`) of a camt.053 file. */
export interface CamtStatement {
  /** IBAN of the account, else its other identifier. */
  account: string;
  /** Statement period, ISO dates ("" when absent). */
  from: string;
  to: string;
  rows: StatementRow[];
  skipped: StatementSkip[];
}

/** True when the bytes are a camt.053 statement file (checked on the start of the file). */
export function isCamt053(data: Uint8Array): boolean {
  const head = new TextDecoder().decode(data.subarray(0, 2048));
  const ns = /xmlns(?::\w+)?\s*=\s*["'](urn:iso:std:iso:20022:tech:xsd:camt\.053\.001\.\d{2})["']/.exec(head);
  return ns !== null && CAMT053.test(ns[1]!);
}

/**
 * Reads a camt.053 file (ISO 20022 bank-to-customer statement, any version). Each booked
 * entry (`Ntry`) becomes one transaction, as on the statement and the balance, even when it
 * groups several payments: amount and currency from `Ntry/Amt`, sign from `CdtDbtInd`, date
 * from the booking date. The payee is the counterparty's name (creditor of a debit, debtor
 * of a credit), else the entry's additional information, whose "PMT <METHOD>" prefix (BCV)
 * goes to the memo as in the xlsx export, so card and Twint payees match those of xlsx
 * imports. Entries not booked yet (pending) are listed as skipped.
 */
export function parseCamt053(data: Uint8Array): CamtStatement[] {
  const document = parseXml(decodeXml(data));
  // Any declaration may carry the camt namespace: exporters often declare xmlns:xsi first.
  const declared = Object.entries(document.attrs).some(
    ([k, v]) => (k === "xmlns" || k.startsWith("xmlns:")) && CAMT053.test(v),
  );
  if (document.name !== "Document" || !declared) {
    throw new Error("Not a camt.053 statement (ISO 20022 BkToCstmrStmt)");
  }
  const report = child(document, "BkToCstmrStmt");
  const statements = children(report, "Stmt");
  if (!statements.length) throw new Error("camt.053 file without a statement");
  let entryNumber = 0;
  return statements.map((stmt) => {
    const account = textAt(stmt, "Acct/Id/IBAN") || textAt(stmt, "Acct/Id/Othr/Id");
    const rows: StatementRow[] = [];
    const skipped: StatementSkip[] = [];
    for (const entry of children(stmt, "Ntry")) {
      entryNumber += 1;
      const info = textAt(entry, "AddtlNtryInf");
      const date = (textAt(entry, "BookgDt/Dt") || textAt(entry, "BookgDt/DtTm")).slice(0, 10);
      const ref = textAt(entry, "AcctSvcrRef") || undefined;
      const skip = (reason: string) =>
        skipped.push({ line: entryNumber, reason, raw: [date, info].filter(Boolean).join(" | "), ref });

      // v08+: <Sts><Cd>BOOK</Cd></Sts>; earlier versions: <Sts>BOOK</Sts>.
      const status = textAt(entry, "Sts/Cd") || textAt(entry, "Sts") || textAt(entry, "Sts/Prtry");
      if (status && status !== "BOOK") {
        skip(`Entry not booked yet (${status})`);
        continue;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        skip("Missing booking date");
        continue;
      }
      const amountElement = child(entry, "Amt");
      const amountText = amountElement?.text ?? "";
      // ISO allows up to 5 decimals: zeros after the centimes are dropped, other digits refused.
      const amountMatch = /^(\d+)(?:\.(\d{1,2})0{0,3}|\.0{1,5})?$/.exec(amountText);
      if (!amountMatch) {
        skip(`Unreadable amount: "${amountText}"`);
        continue;
      }
      const indicator = textAt(entry, "CdtDbtInd");
      if (indicator !== "DBIT" && indicator !== "CRDT") {
        skip(`Unknown debit/credit indicator: "${indicator}"`);
        continue;
      }
      const amount = parseBankAmount(amountMatch[2] ? `${amountMatch[1]}.${amountMatch[2]}` : amountMatch[1]!, ".");
      const currency = amountElement?.attrs.Ccy ?? "";

      const { payee, memo } = describe(entry, indicator, info);
      if (!payee) {
        skip("Missing label");
        continue;
      }
      rows.push({
        date,
        amount: indicator === "DBIT" ? -amount : amount,
        currency,
        payee,
        memo,
        line: entryNumber,
        ref,
      });
    }
    return {
      account,
      from: (textAt(stmt, "FrToDt/FrDtTm") || textAt(stmt, "FrToDt/FrDt")).slice(0, 10),
      to: (textAt(stmt, "FrToDt/ToDtTm") || textAt(stmt, "FrToDt/ToDt")).slice(0, 10),
      rows,
      skipped,
    };
  });
}

/**
 * Decodes the file with the encoding of its XML declaration (UTF-8 when absent or unknown):
 * some banks write ISO-8859-1 statements.
 */
function decodeXml(data: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(data.subarray(0, 200));
  const declared = /^\ufeff?\s*<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/i.exec(head.replace(/^\xef\xbb\xbf/, ""))?.[1];
  try {
    return new TextDecoder(declared ?? "utf-8").decode(data);
  } catch {
    return new TextDecoder().decode(data);
  }
}

/** Payee and memo of an entry, from its transaction details or its additional information. */
function describe(entry: XmlElement, indicator: "DBIT" | "CRDT", info: string): { payee: string; memo?: string } {
  const details = children(child(entry, "NtryDtls"), "TxDtls");
  const party = indicator === "DBIT" ? "Cdtr" : "Dbtr";
  // v08+: RltdPties/Cdtr/Pty/Nm; earlier versions: RltdPties/Cdtr/Nm.
  const names = new Set(
    details.map((tx) => textAt(tx, `RltdPties/${party}/Pty/Nm`) || textAt(tx, `RltdPties/${party}/Nm`)).filter(Boolean),
  );
  // A batch booking paying several parties keeps the bank's description of the whole entry.
  const name = names.size === 1 || (names.size > 1 && !info) ? [...names][0]! : "";
  const remittance = details
    .flatMap((tx) => children(child(tx, "RmtInf"), "Ustrd").map((u) => u.text))
    .filter(Boolean)
    .join(" ");
  if (name) return { payee: name, memo: remittance || info || undefined };
  const { payee, method } = splitLabel(info);
  return { payee, memo: remittance || method };
}
