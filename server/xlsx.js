// Reads the first sheet of an Excel (.xlsx) file as rows of cell values,
// with no dependencies. An .xlsx is a zip of XML files.

import { readZipEntry } from "./docx.js";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? m
  );
const text = (xml) => decode([...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));

function firstSheetPath(buffer) {
  const workbook = readZipEntry(buffer, "xl/workbook.xml")?.toString("utf8") || "";
  const rels = readZipEntry(buffer, "xl/_rels/workbook.xml.rels")?.toString("utf8") || "";
  const id = workbook.match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1];
  const rel = id && [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => r.includes(`Id="${id}"`));
  const target = rel?.match(/Target="([^"]+)"/)?.[1];
  if (!target) return "xl/worksheets/sheet1.xml";
  return target.startsWith("/") ? target.slice(1) : `xl/${target}`;
}

// "C12" → 2 (zero-based column).
function column(ref) {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function readXlsx(buffer) {
  const sheetXml = readZipEntry(buffer, firstSheetPath(buffer))?.toString("utf8");
  if (!sheetXml) throw new Error("Couldn't find a sheet in that Excel file.");
  const sstXml = readZipEntry(buffer, "xl/sharedStrings.xml")?.toString("utf8") || "";
  const shared = [...sstXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => text(m[1]));
  const rows = [];
  for (const [, rowXml] of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const m of rowXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = m[1];
      const inner = m[2] || "";
      const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/\bt="(\w+)"/)?.[1];
      const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value = "";
      if (type === "s") value = shared[Number(v)] ?? "";
      else if (type === "inlineStr") value = text(inner);
      else if (v != null) value = decode(v);
      row[ref ? column(ref) : row.length] = value;
    }
    rows.push(Array.from(row, (x) => x ?? ""));
  }
  return rows;
}
