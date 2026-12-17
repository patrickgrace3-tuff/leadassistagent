// The client list spreadsheet (.xlsx or .csv) → clients: a header row with
// "Lead Assist ID", "Name" and "Conversion Identity ID" (in any order, any
// case), then one client per row. "—" or blank means no Identity ID yet.

import { readXlsx } from "./xlsx.js";
import { parseCsv } from "./sheet.js";

const COLUMNS = {
  client_id: /lead\s*assist|^client\s*id$|^la\s*id$/i,
  identity_client_id: /identity|conversion/i,
  name: /name|client$|company/i,
};

export function clientsFromRows(rows) {
  const at = rows.findIndex((r) => r.some((c) => COLUMNS.client_id.test(String(c))) && r.some((c) => COLUMNS.identity_client_id.test(String(c))));
  if (at === -1) throw new Error('Couldn\'t find the header row: the sheet needs "Lead Assist ID", "Name" and "Conversion Identity ID" columns.');
  const header = rows[at].map((c) => String(c).trim());
  const col = {};
  // The ID columns first, so "Conversion Identity ID" isn't taken for the name.
  for (const key of ["client_id", "identity_client_id", "name"]) col[key] = header.findIndex((c, i) => c && COLUMNS[key].test(c) && !Object.values(col).includes(i));
  if (col.name === -1) throw new Error('Couldn\'t find the "Name" column.');
  return rows
    .slice(at + 1)
    .filter((r) => r.some((c) => String(c).trim()))
    .map((r) => ({ name: String(r[col.name] ?? "").trim(), client_id: String(r[col.client_id] ?? "").trim(), identity_client_id: String(r[col.identity_client_id] ?? "").trim() }));
}

export function clientsFromFile({ filename = "", data = "" }) {
  const buffer = Buffer.from(String(data), "base64");
  if (!buffer.length) throw new Error("Choose a file first.");
  const rows = /\.csv$/i.test(filename) || buffer[0] !== 0x50 ? parseCsv(buffer.toString("utf8")) : readXlsx(buffer);
  return clientsFromRows(rows);
}
