/**
 * Minimal XML reader for bank files (camt.053): elements, attributes, text, the five
 * predefined entities and numeric character references, CDATA, comments, processing
 * instructions and a doctype without an internal subset. Namespace prefixes are dropped
 * from names (`ns:Ntry` → `Ntry`); `xmlns` attributes are kept as attributes.
 * Deliberately small: no DTD, no validation. DOMParser is not used so the same code runs
 * in the browser and in Node tests.
 */
export interface XmlElement {
  /** Local name, without namespace prefix. */
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Text directly inside the element, entities decoded, trimmed. */
  text: string;
}

const NAME = /[^\s/>=]+/y;

export function parseXml(source: string): XmlElement {
  const root: XmlElement = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlElement[] = [root];
  const texts: string[][] = [[]];
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = (message: string): never => {
    throw new Error(`Invalid XML: ${message} (offset ${i})`);
  };

  while (i < source.length) {
    const lt = source.indexOf("<", i);
    const end = lt === -1 ? source.length : lt;
    if (end > i) texts[texts.length - 1]!.push(decode(source.slice(i, end)));
    if (lt === -1) break;
    i = lt;
    if (source.startsWith("<!--", i)) {
      const close = source.indexOf("-->", i + 4);
      if (close === -1) fail("unclosed comment");
      i = close + 3;
    } else if (source.startsWith("<![CDATA[", i)) {
      const close = source.indexOf("]]>", i + 9);
      if (close === -1) fail("unclosed CDATA section");
      texts[texts.length - 1]!.push(source.slice(i + 9, close));
      i = close + 3;
    } else if (source.startsWith("<?", i)) {
      const close = source.indexOf("?>", i + 2);
      if (close === -1) fail("unclosed processing instruction");
      i = close + 2;
    } else if (source.startsWith("<!", i)) {
      if (source.indexOf("[", i) !== -1 && source.indexOf("[", i) < source.indexOf(">", i)) {
        fail("internal DTD subsets are not supported");
      }
      const close = source.indexOf(">", i);
      if (close === -1) fail("unclosed declaration");
      i = close + 1;
    } else if (source.startsWith("</", i)) {
      const close = source.indexOf(">", i);
      if (close === -1) fail("unclosed end tag");
      const name = localName(source.slice(i + 2, close).trim());
      const open = stack.pop();
      const ownText = texts.pop();
      if (!open || open === root || open.name !== name) fail(`unexpected </${name}>`);
      open!.text = ownText!.join("").trim();
      i = close + 1;
    } else {
      i += 1;
      NAME.lastIndex = i;
      const nameMatch = NAME.exec(source);
      if (!nameMatch) fail("missing element name");
      const element: XmlElement = { name: localName(nameMatch![0]), attrs: {}, children: [], text: "" };
      i = NAME.lastIndex;
      // Attributes, then ">" or "/>".
      for (;;) {
        while (/\s/.test(source[i] ?? "")) i++;
        if (source.startsWith("/>", i)) {
          i += 2;
          stack[stack.length - 1]!.children.push(element);
          break;
        }
        if (source[i] === ">") {
          i += 1;
          stack[stack.length - 1]!.children.push(element);
          stack.push(element);
          texts.push([]);
          break;
        }
        NAME.lastIndex = i;
        const attr = NAME.exec(source);
        if (!attr) fail("malformed tag");
        i = NAME.lastIndex;
        while (/\s/.test(source[i] ?? "")) i++;
        if (source[i] !== "=") fail(`attribute "${attr![0]}" without a value`);
        i++;
        while (/\s/.test(source[i] ?? "")) i++;
        const quote = source[i];
        if (quote !== '"' && quote !== "'") fail("unquoted attribute value");
        const close = source.indexOf(quote!, i + 1);
        if (close === -1) fail("unclosed attribute value");
        element.attrs[attr![0]] = decode(source.slice(i + 1, close));
        i = close + 1;
      }
    }
  }
  if (stack.length !== 1) fail(`unclosed <${stack[stack.length - 1]!.name}>`);
  const documentElement = root.children[0];
  if (!documentElement || root.children.length !== 1) fail("expected one root element");
  return documentElement!;
}

function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon === -1 ? name : name.slice(colon + 1);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, ref: string) => {
    if (ref.startsWith("#x")) return String.fromCodePoint(parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return String.fromCodePoint(parseInt(ref.slice(1), 10));
    return ENTITIES[ref] ?? whole;
  });
}

/** First child element at a path of local names ("Acct/Id/IBAN"), or undefined. */
export function child(element: XmlElement | undefined, path: string): XmlElement | undefined {
  let current = element;
  for (const part of path.split("/")) {
    current = current?.children.find((c) => c.name === part);
    if (!current) return undefined;
  }
  return current;
}

/** All child elements with a local name. */
export function children(element: XmlElement | undefined, name: string): XmlElement[] {
  return element?.children.filter((c) => c.name === name) ?? [];
}

/** Trimmed text at a path, or "" when the element is missing. */
export function textAt(element: XmlElement | undefined, path: string): string {
  return child(element, path)?.text ?? "";
}
