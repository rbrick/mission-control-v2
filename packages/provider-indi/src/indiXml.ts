export type IndiPropertyState = "Idle" | "Ok" | "Busy" | "Alert";
export type IndiVectorKind = "Switch" | "Number" | "Text" | "Light";

export interface IndiSwitchItem {
  readonly name: string;
  readonly label?: string | undefined;
  readonly value: "On" | "Off";
}

export interface IndiNumberItem {
  readonly name: string;
  readonly label?: string | undefined;
  readonly value: number;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
}

export interface IndiTextItem {
  readonly name: string;
  readonly label?: string | undefined;
  readonly value: string;
}

export interface IndiLightItem {
  readonly name: string;
  readonly label?: string | undefined;
  readonly value: IndiPropertyState;
}

export type IndiVector =
  | {
      readonly kind: "Switch";
      readonly device: string;
      readonly name: string;
      readonly label?: string | undefined;
      readonly group?: string | undefined;
      readonly state: IndiPropertyState;
      readonly items: ReadonlyArray<IndiSwitchItem>;
    }
  | {
      readonly kind: "Number";
      readonly device: string;
      readonly name: string;
      readonly label?: string | undefined;
      readonly group?: string | undefined;
      readonly state: IndiPropertyState;
      readonly items: ReadonlyArray<IndiNumberItem>;
    }
  | {
      readonly kind: "Text";
      readonly device: string;
      readonly name: string;
      readonly label?: string | undefined;
      readonly group?: string | undefined;
      readonly state: IndiPropertyState;
      readonly items: ReadonlyArray<IndiTextItem>;
    }
  | {
      readonly kind: "Light";
      readonly device: string;
      readonly name: string;
      readonly label?: string | undefined;
      readonly group?: string | undefined;
      readonly state: IndiPropertyState;
      readonly items: ReadonlyArray<IndiLightItem>;
    };

export type IndiEvent =
  | { readonly _tag: "Vector"; readonly isDef: boolean; readonly vector: IndiVector }
  | { readonly _tag: "DeleteProperty"; readonly device: string; readonly name?: string | undefined };

interface OpenElement {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  text: string;
  readonly children: Array<ParsedNode>;
}

interface ParsedNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly text: string;
  readonly children: ReadonlyArray<ParsedNode>;
}

const decodeXmlEntities = (raw: string): string =>
  raw.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        if (entity.startsWith("#x")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : `&${entity};`;
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : `&${entity};`;
        }
        return `&${entity};`;
    }
  });

const escapeXmlAttr = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const parseAttributes = (raw: string): Record<string, string> => {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of raw.matchAll(attrRegex)) {
    const key = match[1];
    const value = match[2] ?? match[3] ?? "";
    if (key !== undefined) {
      attrs[key] = decodeXmlEntities(value);
    }
  }
  return attrs;
};

const normalizeState = (raw: string | undefined): IndiPropertyState => {
  switch (raw) {
    case "Ok":
    case "Busy":
    case "Alert":
    case "Idle":
      return raw;
    default:
      return "Idle";
  }
};

const optionalFloat = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
};

const toIndiEvent = (node: ParsedNode): IndiEvent | undefined => {
  if (node.tag === "delProperty") {
    const device = node.attrs["device"];
    if (!device) return undefined;
    return {
      _tag: "DeleteProperty",
      device,
      ...(node.attrs["name"] ? { name: node.attrs["name"] } : {}),
    };
  }

  const vectorMatch = /^(def|set)(Switch|Number|Text|Light)Vector$/.exec(node.tag);
  if (!vectorMatch) return undefined;

  const isDef = vectorMatch[1] === "def";
  const kind = vectorMatch[2] as IndiVectorKind;
  const device = node.attrs["device"];
  const name = node.attrs["name"];
  if (!device || !name) return undefined;

  const base = {
    device,
    name,
    ...(node.attrs["label"] ? { label: node.attrs["label"] } : {}),
    ...(node.attrs["group"] ? { group: node.attrs["group"] } : {}),
    state: normalizeState(node.attrs["state"]),
  };

  if (kind === "Switch") {
    const items: IndiSwitchItem[] = [];
    for (const child of node.children) {
      if (child.tag !== "defSwitch" && child.tag !== "oneSwitch") continue;
      const itemName = child.attrs["name"];
      if (!itemName) continue;
      const rawVal = decodeXmlEntities(child.text).trim();
      items.push({
        name: itemName,
        ...(child.attrs["label"] ? { label: child.attrs["label"] } : {}),
        value: rawVal === "On" ? "On" : "Off",
      });
    }
    return { _tag: "Vector", isDef, vector: { ...base, kind: "Switch", items } };
  }

  if (kind === "Number") {
    const items: IndiNumberItem[] = [];
    for (const child of node.children) {
      if (child.tag !== "defNumber" && child.tag !== "oneNumber") continue;
      const itemName = child.attrs["name"];
      if (!itemName) continue;
      const val = Number(decodeXmlEntities(child.text).trim());
      if (!Number.isFinite(val)) continue;
      const min = optionalFloat(child.attrs["min"]);
      const max = optionalFloat(child.attrs["max"]);
      const step = optionalFloat(child.attrs["step"]);
      items.push({
        name: itemName,
        ...(child.attrs["label"] ? { label: child.attrs["label"] } : {}),
        value: val,
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
        ...(step === undefined ? {} : { step }),
      });
    }
    return { _tag: "Vector", isDef, vector: { ...base, kind: "Number", items } };
  }

  if (kind === "Text") {
    const items: IndiTextItem[] = [];
    for (const child of node.children) {
      if (child.tag !== "defText" && child.tag !== "oneText") continue;
      const itemName = child.attrs["name"];
      if (!itemName) continue;
      items.push({
        name: itemName,
        ...(child.attrs["label"] ? { label: child.attrs["label"] } : {}),
        value: decodeXmlEntities(child.text).trim(),
      });
    }
    return { _tag: "Vector", isDef, vector: { ...base, kind: "Text", items } };
  }

  const items: IndiLightItem[] = [];
  for (const child of node.children) {
    if (child.tag !== "defLight" && child.tag !== "oneLight") continue;
    const itemName = child.attrs["name"];
    if (!itemName) continue;
    items.push({
      name: itemName,
      ...(child.attrs["label"] ? { label: child.attrs["label"] } : {}),
      value: normalizeState(decodeXmlEntities(child.text).trim()),
    });
  }
  return { _tag: "Vector", isDef, vector: { ...base, kind: "Light", items } };
};

/** Find the closing `>` outside of single or double quotes, or -1 if incomplete. */
const findTagClose = (buffer: string, start: number): number => {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < buffer.length; i++) {
    const ch = buffer[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
};

/** Streaming INDI XML chunk parser supporting arbitrary TCP frame fragmentation. */
export const createIndiParser = () => {
  let buffer = "";
  const stack: Array<OpenElement> = [];

  return {
    push: (chunk: string): ReadonlyArray<IndiEvent> => {
      buffer += chunk;
      const events: IndiEvent[] = [];
      let pos = 0;

      const finishNode = (node: ParsedNode) => {
        const parent = stack.at(-1);
        if (parent !== undefined) {
          parent.children.push(node);
          return;
        }
        const event = toIndiEvent(node);
        if (event !== undefined) events.push(event);
      };

      while (pos < buffer.length) {
        const lt = buffer.indexOf("<", pos);
        if (lt === -1) {
          if (stack.length > 0) {
            stack.at(-1)!.text += buffer.slice(pos);
          }
          pos = buffer.length;
          break;
        }
        if (lt > pos && stack.length > 0) {
          stack.at(-1)!.text += buffer.slice(pos, lt);
        }

        if (buffer.startsWith("<!--", lt)) {
          const endComment = buffer.indexOf("-->", lt + 4);
          if (endComment === -1) {
            pos = lt;
            break;
          }
          pos = endComment + 3;
          continue;
        }

        if (buffer.startsWith("<?", lt)) {
          const endPi = buffer.indexOf("?>", lt + 2);
          if (endPi === -1) {
            pos = lt;
            break;
          }
          pos = endPi + 2;
          continue;
        }

        const gt = findTagClose(buffer, lt + 1);
        if (gt === -1) {
          pos = lt;
          break;
        }

        const inner = buffer.slice(lt + 1, gt).trim();
        pos = gt + 1;

        if (inner === "") continue;

        if (inner.startsWith("/")) {
          const closingTag = inner.slice(1).trim();
          while (stack.length > 0) {
            const popped = stack.pop()!;
            finishNode({
              tag: popped.tag,
              attrs: popped.attrs,
              text: popped.text,
              children: popped.children,
            });
            if (popped.tag === closingTag) break;
          }
          continue;
        }

        const selfClosing = inner.endsWith("/");
        const body = selfClosing ? inner.slice(0, -1).trim() : inner;
        const spaceIdx = body.search(/\s/);
        const tag = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
        const attrRaw = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1);
        const attrs = parseAttributes(attrRaw);

        if (selfClosing) {
          finishNode({ tag, attrs, text: "", children: [] });
        } else {
          stack.push({ tag, attrs, text: "", children: [] });
        }
      }

      buffer = buffer.slice(pos);
      return events;
    },
  };
};

export const encodeGetProperties = (device?: string): string =>
  device
    ? `<getProperties version="1.7" device="${escapeXmlAttr(device)}"/>\n`
    : `<getProperties version="1.7"/>\n`;

export const encodeEnableBlobNever = (): string => `<enableBLOB>Never</enableBLOB>\n`;

export const encodeNewSwitchVector = (
  device: string,
  name: string,
  switches: Readonly<Record<string, "On" | "Off">>,
): string => {
  const items = Object.entries(switches)
    .map(([k, v]) => `  <oneSwitch name="${escapeXmlAttr(k)}">${v}</oneSwitch>`)
    .join("\n");
  return `<newSwitchVector device="${escapeXmlAttr(device)}" name="${escapeXmlAttr(name)}">\n${items}\n</newSwitchVector>\n`;
};

export const encodeNewNumberVector = (
  device: string,
  name: string,
  numbers: Readonly<Record<string, number>>,
): string => {
  const items = Object.entries(numbers)
    .map(([k, v]) => `  <oneNumber name="${escapeXmlAttr(k)}">${v}</oneNumber>`)
    .join("\n");
  return `<newNumberVector device="${escapeXmlAttr(device)}" name="${escapeXmlAttr(name)}">\n${items}\n</newNumberVector>\n`;
};

export const encodeNewTextVector = (
  device: string,
  name: string,
  texts: Readonly<Record<string, string>>,
): string => {
  const items = Object.entries(texts)
    .map(([k, v]) => `  <oneText name="${escapeXmlAttr(k)}">${escapeXmlAttr(v)}</oneText>`)
    .join("\n");
  return `<newTextVector device="${escapeXmlAttr(device)}" name="${escapeXmlAttr(name)}">\n${items}\n</newTextVector>\n`;
};
