import { unzipSync } from "fflate";
import { XMLParser } from "fast-xml-parser";

export type WorkbookSheet = { name: string; rows: Array<Array<string>> };

type XmlNode = {
  workbook?: unknown;
  Relationships?: unknown;
  Relationship?: unknown;
  sst?: unknown;
  si?: unknown;
  sheets?: unknown;
  sheet?: unknown;
  worksheet?: unknown;
  sheetData?: unknown;
  row?: unknown;
  c?: unknown;
  r?: unknown;
  t?: unknown;
  v?: unknown;
  is?: unknown;
  "@_Id"?: unknown;
  "@_Target"?: unknown;
  "@_name"?: unknown;
  "@_r:id"?: unknown;
  "@_r"?: unknown;
  "@_t"?: unknown;
};

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
});

function isXmlNode(value: unknown): value is XmlNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function xmlItems(value: unknown): Array<unknown> {
  if (Array.isArray(value)) {
    return value;
  }
  return value === undefined ? [] : [value];
}

function parseXml(text: string): XmlNode {
  const parsed: unknown = xml.parse(text);
  if (!isXmlNode(parsed)) {
    throw new Error("Workbook has an invalid XML part");
  }
  return parsed;
}

function textOf(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  if (typeof value === "object" && value !== null && "#text" in value) {
    return textOf(value["#text"]);
  }
  return "";
}

function sharedText(item: unknown): string {
  if (!isXmlNode(item)) {
    return "";
  }
  if (item.t !== undefined) {
    return textOf(item.t);
  }
  return xmlItems(item.r)
    .filter(isXmlNode)
    .map((run) => textOf(run.t))
    .join("");
}

function columnIndex(address: string): number {
  const letters = /^[A-Z]+/.exec(address)?.[0];
  if (!letters) {
    throw new Error("Workbook has a cell without a column address");
  }
  let index = 0;
  for (const letter of letters) {
    index = index * 26 + letter.charCodeAt(0) - 64;
  }
  return index - 1;
}

/** Read the values and tab names needed by the pool adapter from an XLSX workbook. */
export function parseXlsxWorkbook(bytes: Uint8Array): Array<WorkbookSheet> {
  const files = unzipSync(bytes);
  const read = (path: string, root: "workbook" | "Relationships" | "worksheet"): XmlNode => {
    const part = files[path];
    if (!part) {
      throw new Error(`Workbook is missing ${path}`);
    }
    const node: unknown = parseXml(new TextDecoder().decode(part))[root];
    if (!isXmlNode(node)) {
      throw new Error(`Workbook has an invalid XML root in ${path}`);
    }
    return node;
  };

  const workbook = read("xl/workbook.xml", "workbook");
  const relationships = read("xl/_rels/workbook.xml.rels", "Relationships");

  const targets = new Map<string, string>();
  for (const relationship of xmlItems(relationships.Relationship).filter(isXmlNode)) {
    const { "@_Id": id, "@_Target": target } = relationship;
    if (typeof id === "string" && typeof target === "string") {
      targets.set(id, target);
    }
  }
  const stringsPart = files["xl/sharedStrings.xml"];
  const sst = stringsPart ? parseXml(new TextDecoder().decode(stringsPart)).sst : undefined;
  const strings = isXmlNode(sst) ? xmlItems(sst.si).map(sharedText) : [];
  const sheets = isXmlNode(workbook.sheets) ? xmlItems(workbook.sheets.sheet) : [];
  if (!sheets.length || sheets.length > 30) {
    throw new Error("Workbook has an invalid number of tabs");
  }

  return sheets.map((sheet) => {
    if (!isXmlNode(sheet)) {
      throw new Error("Workbook has an invalid tab reference");
    }
    const { "@_name": name, "@_r:id": id } = sheet;
    const target = typeof id === "string" ? targets.get(id) : undefined;
    if (typeof name !== "string" || !name || !target) {
      throw new Error("Workbook has an invalid tab reference");
    }
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    if (!/^xl\/worksheets\/[^/]+\.xml$/.test(path)) {
      throw new Error("Workbook has an invalid worksheet path");
    }
    const worksheet = read(path, "worksheet");
    const data = worksheet.sheetData;
    const rows = (isXmlNode(data) ? xmlItems(data.row) : []).map((row) => {
      const values: Array<string> = [];
      for (const cell of isXmlNode(row) ? xmlItems(row.c) : []) {
        if (!isXmlNode(cell)) {
          throw new Error("Workbook has a cell without a column address");
        }
        const address = String(cell["@_r"] ?? "");
        const column = columnIndex(address);
        if (column > 100) {
          throw new Error("Workbook row has too many columns");
        }
        const type = cell["@_t"];
        const value =
          type === "s"
            ? strings[Number(cell.v)]
            : type === "inlineStr"
              ? sharedText(cell.is)
              : textOf(cell.v);
        values[column] = value ?? "";
      }
      return Array.from({ length: values.length }, (_, index) => values[index] ?? "");
    });
    return { name, rows };
  });
}
