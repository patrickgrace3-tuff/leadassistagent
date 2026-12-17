// Reads the text and tables out of a Word (.docx) file with no dependencies.
// A .docx is a zip archive; the content is word/document.xml.

import zlib from "node:zlib";

// ---------- zip ----------

export function readZipEntry(buffer, wanted) {
  // The End Of Central Directory record sits at the end of the file.
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("This isn't a .docx or .xlsx file (it isn't a zip archive).");
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);

  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);

    if (name === wanted) {
      const localName = buffer.readUInt16LE(localOffset + 26);
      const localExtra = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localName + localExtra;
      const data = buffer.subarray(start, start + compressedSize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error(`Unsupported compression in ${wanted}.`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

// ---------- document.xml ----------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? m
  );

// Wingdings check-box symbols Word uses for ticked / empty boxes.
const SYMBOLS = { F0FE: "☒", F078: "☒", F0FD: "☒", F0A8: "☐", F06F: "☐", F071: "☐" };

/**
 * Returns the document as an ordered list of blocks:
 *   { type: "p", text }                       a paragraph outside tables
 *   { type: "table", rows: [[cellText, …], …] }
 * Cell text keeps line breaks between paragraphs. Wingdings check boxes
 * become ☒ (ticked) or ☐ (empty); content-control check boxes already show
 * as those characters in the text.
 */
export function readDocx(buffer) {
  const xmlBuffer = readZipEntry(buffer, "word/document.xml");
  if (!xmlBuffer) throw new Error("This .docx has no document content.");
  const xml = xmlBuffer.toString("utf8");

  const blocks = [];
  const tables = []; // stack, for nested tables
  let para = null;
  let inText = false;

  const tokens = /<(\/?)([\w:]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokens.exec(xml))) {
    const [, closing, tag, attrs, selfClosing, text] = m;
    if (text !== undefined) {
      if (inText && para !== null) para += decode(text);
      continue;
    }
    const open = !closing;
    const table = tables[tables.length - 1];
    switch (tag) {
      case "w:tbl":
        if (open) tables.push({ rows: [] });
        else {
          const done = tables.pop();
          if (tables.length) {
            // A nested table: flatten its text into the enclosing cell.
            const outer = tables[tables.length - 1];
            const row = outer.rows[outer.rows.length - 1];
            if (row) row[row.length - 1] += done.rows.map((r) => r.join(" | ")).join("\n");
          } else blocks.push({ type: "table", rows: done.rows });
        }
        break;
      case "w:tr":
        if (open && table) table.rows.push([]);
        break;
      case "w:tc":
        if (open && table && !selfClosing) table.rows[table.rows.length - 1]?.push("");
        break;
      case "w:p":
        if (open && !selfClosing) para = "";
        else if (!open || selfClosing) {
          const text = (para ?? "").replace(/[ \t]+$/g, "");
          if (table) {
            const row = table.rows[table.rows.length - 1];
            if (row && row.length) {
              const i = row.length - 1;
              row[i] = row[i] ? `${row[i]}\n${text}` : text;
            }
          } else if (text.trim()) {
            blocks.push({ type: "p", text });
          }
          para = null;
        }
        break;
      case "w:t":
        inText = open && !selfClosing;
        break;
      case "w:tab":
        if (para !== null && open) para += "\t";
        break;
      case "w:br":
      case "w:cr":
        if (para !== null && open) para += "\n";
        break;
      case "w:sym": {
        const char = /w:char="([0-9A-Fa-f]+)"/.exec(attrs)?.[1]?.toUpperCase();
        if (para !== null && SYMBOLS[char]) para += SYMBOLS[char];
        break;
      }
      default:
        break;
    }
  }

  // Tidy cells: trim, and drop the empty lines Word leaves at the ends.
  for (const block of blocks) {
    if (block.type === "table") {
      block.rows = block.rows.map((row) => row.map((cell) => cell.replace(/^\s+|\s+$/g, "")));
    }
  }
  return blocks;
}
