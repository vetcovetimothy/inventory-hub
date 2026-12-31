/**
 * Open PO lines + when each one is expected.
 *
 * Used by the Open PO Lines tab and by /api/bot, so both always give the same answer.
 * No fetching here, just matching: Acumatica's open lines on one side, and the ETAs people
 * type into the receiving trackers and the Hills & Pawtree tab on the other.
 */

const digits = (s) => String(s == null ? "" : s).replace(/\D/g, "");
const key = (s) => String(s == null ? "" : s).trim().toUpperCase();
const yes = (v) => String(v == null ? "" : v).trim().toUpperCase() === "TRUE";
const num = (v) => parseFloat(String(v == null ? "" : v).replace(/,/g, "")) || 0;

/** "2026-12-31", "12/31/2026" or "12/31/26" → midnight that day. Anything else → null. */
export function parseDay(v) {
  const s = String(v == null ? "" : v).trim().split("T")[0];
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) return new Date(+m[3] < 100 ? 2000 + +m[3] : +m[3], +m[1] - 1, +m[2]).getTime();
  return null;
}

const DAY = 86400000;
const NEAR_DAYS = 14;

/**
 * lines      rows of the "Open PO Lines" inquiry
 * trackers   [{ wh, rows }] receiving tracker sheets
 * hillsMeta  { "PO012474": { eta, notes } } from the Hills & Pawtree tab
 * crossRef   rows of the stock item cross reference (NDC → Inventory ID)
 * ndcLookup  rows of the generic NDC list
 */
export function buildOpenPos({ lines, trackers, hillsMeta, crossRef, ndcLookup, today }) {
  const idsByNdc = {};
  const addId = (ndc, id) => { const n = digits(ndc), i = key(id); if (n && i) (idsByNdc[n] = idsByNdc[n] || {})[i] = true; };
  (crossRef || []).forEach((r) => addId(r.NDC, r.InventoryID));
  (ndcLookup || []).forEach((r) => addId(r.AlternateID, r.InventoryID));

  // Tracker rows by "warehouse|vendor ref" (the tracker's PO number) and by "warehouse|item".
  const byRef = {}, byItem = {};
  (trackers || []).forEach(({ wh, rows }) => (rows || []).forEach((r) => {
    const ndc = digits(r["NDC"]);
    const ids = Object.assign({}, idsByNdc[ndc]);
    if (r["Inventory ID"]) ids[key(r["Inventory ID"])] = true;
    const t = {
      ids, eta: String(r["Expected Arrival"] || "").trim(), ordered: parseDay(r["Order Date"]), tracking: String(r["Tracking #"] || "").trim(),
      received: yes(r["Received?**"]) || yes(r["Received?"]), landed: yes(r["Landed Onsite?"]),
    };
    const ref = key(r["PO No."] || r["PO Number"]);
    if (ref) (byRef[wh + "|" + ref] = byRef[wh + "|" + ref] || []).push(t);
    Object.keys(ids).forEach((id) => (byItem[wh + "|" + id] = byItem[wh + "|" + id] || []).push(t));
  }));

  const now = new Date(today || Date.now()); now.setHours(0, 0, 0, 0);
  const start = now.getTime();
  const out = [];
  (lines || []).forEach((l) => {
    const wh = String(l.Warehouse || "").trim(), id = String(l.InventoryID || "").trim(), po = String(l.OrderNbr || "").trim();
    const ordered = num(l.OrderQty), received = num(l.QtyOnReceipts), open = ordered - received;
    if (!id || open <= 0 || wh.indexOf("EXP") === 0) return;   // EXP- warehouses aren't ours
    const orderMs = parseDay(l.OrderDate), ref = String(l.VendorRef || "").trim();

    // 1) ETA typed on the Hills & Pawtree tab for this exact PO
    // 2) the tracker row for the same vendor ref and item
    // 3) that PO's ETA, if the tracker has just one for the whole PO
    // 4) the tracker row for the same item and warehouse ordered closest to this PO
    let eta = "", etaFrom = "", hit = null;
    const hills = (hillsMeta || {})[po];
    const rows = ref ? byRef[wh + "|" + key(ref)] || [] : [];
    hit = rows.find((t) => t.ids[key(id)] && t.eta) || rows.find((t) => t.ids[key(id)]) || null;
    if (hills && hills.eta) { eta = String(hills.eta).trim(); etaFrom = "Hills & Pawtree tab"; }
    else if (hit) { eta = hit.eta; etaFrom = eta ? "Tracker" : ""; }
    if (!eta && rows.length) {
      const etas = Array.from(new Set(rows.map((t) => t.eta).filter(Boolean)));
      if (etas.length === 1) { eta = etas[0]; etaFrom = "Tracker, same PO"; }
    }
    if (!eta && !rows.length && orderMs) {
      let best = null, gap = Infinity;
      (byItem[wh + "|" + key(id)] || []).forEach((t) => {
        const g = t.ordered && t.eta ? Math.abs(t.ordered - orderMs) : Infinity;
        if (g < gap && g <= NEAR_DAYS * DAY) { gap = g; best = t; }
      });
      if (best) { hit = best; eta = best.eta; etaFrom = "Tracker, closest order date"; }
    }
    const etaMs = parseDay(eta);
    const age = orderMs ? Math.max(0, Math.round((start - orderMs) / DAY)) : null;
    out.push({
      po, ref, wh, id, description: String(l.Description || "").trim(), vendor: String(l.VendorName || "").trim(),
      ordered, received, open, orderDate: String(l.OrderDate || "").split("T")[0], orderMs, age,
      eta, etaMs, etaFrom, daysLate: etaMs && etaMs < start ? Math.round((start - etaMs) / DAY) : 0,
      tracking: hit ? hit.tracking : "", trackerReceived: !!(hit && hit.received), landed: !!(hit && hit.landed),
    });
  });
  return out;
}
