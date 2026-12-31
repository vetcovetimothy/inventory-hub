// /app/api/sheets/route.js — Fetch published Google Sheet CSVs
export const runtime = "edge";
export const dynamic = "force-dynamic";

const SHEET_URLS = {
  "TP-NY": process.env.TRACKER_SHEET_URL_NY,
  "TP-OH": process.env.TRACKER_SHEET_URL_OH,
  "TP-CA": process.env.TRACKER_SHEET_URL_CA,
  "TP-TX": process.env.TRACKER_SHEET_URL_TX,
  "TP-LI": process.env.TRACKER_SHEET_URL_LI,
  "TP-SD": process.env.TRACKER_SHEET_URL_SD,
  "TP-OTC": process.env.TRACKER_SHEET_URL_OTC,
  "GGM-KY": process.env.TRACKER_SHEET_URL_GGM_KY,
  "GGM-AZ": process.env.TRACKER_SHEET_URL_GGM_AZ,
  "CT-FL": process.env.TRACKER_SHEET_URL_CT_FL,
};

// Reads the whole text rather than line by line, so a cell with a line break or a
// quote inside it stays in one piece.
function splitCSV(text) {
  const rows = [];
  let row = [], cell = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(cell.trim()); cell = ""; }
    else if (ch === "\n") { row.push(cell.trim()); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows;
}

function parseCSV(text) {
  const all = splitCSV(text);
  if (all.length < 2) return [];
  let headerIdx = 0;
  for (let i = 0; i < Math.min(all.length, 10); i++) {
    const line = all[i].join(",");
    if ((line.includes("Supplier") || line.includes("Manufacturer")) && line.includes("NDC")) { headerIdx = i; break; }
  }
  const headers = all[headerIdx];
  return all.slice(headerIdx + 1).map((vals) => {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = vals[idx] || ""; });
    return obj;
  }).filter((obj) => obj["Supplier"] || obj["Manufacturer"] || obj["NDC"] || obj["Product Description"]);
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const wh = searchParams.get("wh");
    if (!wh || !SHEET_URLS[wh]) {
      return Response.json({ error: "Invalid warehouse. Use: " + Object.keys(SHEET_URLS).join(", ") }, { status: 400 });
    }

    const url = SHEET_URLS[wh];
    if (!url) {
      return Response.json({ error: "Sheet URL not configured for " + wh }, { status: 500 });
    }

    const resp = await fetch(url, { cache: "no-store" });
    if (!resp.ok) {
      return Response.json({ error: "Failed to fetch sheet: " + resp.status }, { status: 502 });
    }

    const text = await resp.text();
    const rows = parseCSV(text);

    return Response.json({ data: rows, count: rows.length }, {
      headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
    });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}
