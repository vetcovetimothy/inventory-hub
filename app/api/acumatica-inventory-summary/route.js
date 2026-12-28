/**
 * POST /api/acumatica-inventory-summary   READ-ONLY. Writes nothing.
 *
 * On-hand quantity by location from the Inventory Summary page (IN401000), for
 * the Cycle Counting tool. Generics use the NDC as their location, so this shows
 * what Acumatica holds for each NDC of an item.
 *
 * Acumatica has no GET for inquiry pages: a PUT to an inquiry entity only passes
 * the filters (item + warehouse) and returns the rows. It does not save anything.
 *
 * Body:    { username, password, warehouse, inventoryIds: [string] }  (max 40)
 * Returns: { ok, items: { [inventoryId]: { [location]: onHand } }, failed: [{ id, error }] }
 *          On-hand is in the item's BASE unit, as on the page.
 */

const BASE = process.env.ACUMATICA_BASE_URL || "https://vetcove.acumatica.com";
const API_VERSION = "25.200.001";
const MAX_ITEMS = 40;
const PARALLEL = 3;   // stay well under Acumatica's concurrent request limit

export const maxDuration = 60;

function json(obj) {
  return new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });
}
function val(row, name) {
  const f = row ? row[name] : null;
  return f && typeof f === "object" && "value" in f ? f.value : f;
}

async function readItem(cookies, id, warehouse) {
  const res = await fetch(`${BASE}/entity/Default/${API_VERSION}/InventorySummaryInquiry?$expand=Results`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "Cookie": cookies },
    body: JSON.stringify({ InventoryID: { value: id }, WarehouseID: { value: warehouse } }),
  });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + (await res.text()).slice(0, 200));
  const data = await res.json();
  if (!data || !Array.isArray(data.Results)) throw new Error("No Results in the response");
  const byLocation = {};
  data.Results.forEach((r) => {
    const loc = String(val(r, "LocationID") || "").trim();
    const wh = String(val(r, "WarehouseID") || "").trim();
    if (!loc || (wh && wh.toUpperCase() !== warehouse.toUpperCase())) return;   // skips the Total row
    const raw = val(r, "QtyOnHand"), qty = Number(raw);
    if (raw == null || !isFinite(qty)) throw new Error("QtyOnHand missing. Fields returned: " + Object.keys(r).join(", "));
    byLocation[loc] = (byLocation[loc] || 0) + qty;
  });
  return byLocation;
}

export async function POST(req) {
  let body;
  try { body = await req.json(); } catch { return json({ ok: false, stage: "parse-body", error: "Invalid JSON body" }); }
  const { username, password } = body || {};
  const warehouse = String((body && body.warehouse) || "").trim();
  const ids = Array.from(new Set((Array.isArray(body && body.inventoryIds) ? body.inventoryIds : []).map((v) => String(v || "").trim()).filter(Boolean)));
  if (!username || !password) return json({ ok: false, stage: "validate-input", error: "username and password required" });
  if (!warehouse || !ids.length) return json({ ok: false, stage: "validate-input", error: "warehouse and inventoryIds required" });

  let cookies = "";
  try {
    const loginRes = await fetch(`${BASE}/entity/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ name: username, password: password }),
    });
    if (!loginRes.ok) return json({ ok: false, stage: "login", status: loginRes.status, error: "Acumatica login failed" });
    const setCookie = loginRes.headers.get("set-cookie") || "";
    cookies = setCookie.split(",").map((c) => c.split(";")[0].trim()).filter(Boolean).join("; ");
  } catch (err) {
    return json({ ok: false, stage: "login", error: String(err) });
  }

  const items = {};
  const failed = ids.slice(MAX_ITEMS).map((id) => ({ id, error: "Over the " + MAX_ITEMS + "-item limit" }));
  try {
    const queue = ids.slice(0, MAX_ITEMS);
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (queue.length) {
        const id = queue.shift();
        try { items[id] = await readItem(cookies, id, warehouse); }
        catch (err) { failed.push({ id, error: String((err && err.message) || err) }); }
      }
    }));
  } finally {
    try { await fetch(`${BASE}/entity/auth/logout`, { method: "POST", headers: { "Accept": "application/json", "Cookie": cookies } }); } catch {}
  }
  return json({ ok: Object.keys(items).length > 0, items, failed });
}
