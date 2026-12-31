/**
 * GET /api/bot — read-only answers for a chat bot (the Grok bot for CX and Inventory).
 *
 * The bot asks questions here instead of logging in to the hub, so it can look things up but
 * can never create, change or send anything: this file only reads.
 *
 *   ?view=item&q=GEN-10205     everything about one item (start here)
 *   ?view=open-pos             open PO lines + ETA   (q, warehouse, vendor, late=1, noeta=1)
 *   ?view=oos                  out of stock          (q, vendor)
 *   ?view=backorders           manufacturer backorders and expected recovery (q, vendor)
 *   ?view=short-dating         short-dated items     (q, vendor)
 *   ?view=stock                vendor-reported stock (q, warehouse, vendor)
 *   ?view=discontinued         discontinued items and their replacement (q)
 *   &limit=50                  rows to return, up to 200
 *
 * Off until HUB_BOT_KEY (24+ characters) is set. The bot sends it as
 *   Authorization: Bearer <key>
 * No prices or costs are ever returned.
 *
 * Env: HUB_BOT_KEY, ACUMATICA_CRON_USERNAME/PASSWORD (the read-only login the nightly jobs use),
 *      KV_REST_API_URL/TOKEN, plus whatever the routes it reads need.
 */
import crypto from "crypto";
import { buildOpenPos } from "../../lib/open-pos";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const KV_URL = process.env.KV_REST_API_URL || process.env.INVENTORY_HUB_KV_KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.INVENTORY_HUB_KV_KV_REST_API_TOKEN;
const TRACKERS = ["TP-NY", "TP-OH", "TP-CA", "TP-TX", "TP-LI", "TP-SD", "TP-OTC", "GGM-KY", "GGM-AZ", "CT-FL"];
const FOUR_HOURS = 4 * 60 * 60 * 1000;
const WH_NAMES = {
  "TP-NY": "Fuze Brooklyn, NY", "TP-OH": "Fuze Seven Hills, OH", "TP-CA": "Fuze Hayward, CA", "TP-TX": "Fuze Dallas, TX", "TP-LI": "Fuze Long Island, NY",
  "TP-SD": "Fuze San Diego, CA", "TP-OTC": "Fuze Firebird, OH", "GGM-KY": "GoGoMeds Southgate, KY", "GGM-AZ": "GoGoMeds Scottsdale, AZ", "CT-FL": "Caretria Lakeland, FL",
  "HILL-CP-CA": "Hills / Central Pet, CA", "PHIL-PA": "Phillips, PA", "PHIL-CO": "Phillips, CO", "PHIL-SC": "Phillips, SC",
};

const reply = (body, status) => Response.json(body, { status: status || 200, headers: { "Cache-Control": "no-store" } });
const hash = (s) => crypto.createHash("sha256").update(String(s)).digest();
const text = (v) => String(v == null ? "" : v).trim();
const iso = (t) => (t ? new Date(t).toISOString() : null);

async function kv(key) {
  if (!KV_URL || !KV_TOKEN) return null;
  const r = await fetch(KV_URL, { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(["GET", key]), cache: "no-store" });
  if (!r.ok) throw new Error("storage read failed");
  const j = await r.json();
  if (j.result == null) return null;
  let v = j.result;
  for (let i = 0; i < 2 && typeof v === "string"; i++) { try { v = JSON.parse(v); } catch { break; } }
  return v;
}

export async function GET(request) {
  const want = process.env.HUB_BOT_KEY || "";
  if (want.length < 24) return reply({ error: "The bot connection isn't switched on. Set HUB_BOT_KEY (24+ characters) first." }, 503);
  const got = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!got || !crypto.timingSafeEqual(hash(got), hash(want))) return reply({ error: "Not allowed" }, 401);

  const url = new URL(request.url), p = url.searchParams, origin = url.origin;
  const view = text(p.get("view")) || "help";
  const q = text(p.get("q")).toLowerCase(), warehouse = text(p.get("warehouse")).toLowerCase(), vendor = text(p.get("vendor")).toLowerCase();
  const limit = Math.min(200, Math.max(1, parseInt(p.get("limit"), 10) || 50));

  const user = process.env.ACUMATICA_CRON_USERNAME, pass = process.env.ACUMATICA_CRON_PASSWORD;
  async function acu(type) {
    if (!user || !pass) throw new Error("The server's Acumatica login isn't set up");
    const r = await fetch(origin + "/api/acumatica", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, username: user, password: pass }), cache: "no-store" });
    const j = await r.json();
    if (!r.ok || !Array.isArray(j.data)) throw new Error("Acumatica: " + (j.error || r.status));
    return { rows: j.data, at: j._cachedAt || Date.now() };
  }
  const has = (...f) => !q || f.map(text).join(" ").toLowerCase().includes(q);
  const vend = (v) => !vendor || text(v).toLowerCase().includes(vendor);
  const whName = (c) => WH_NAMES[c] || c;
  const whOk = (c) => !warehouse || (c + " " + whName(c)).toLowerCase().includes(warehouse);
  const pack = (rows, at, extra) => Object.assign({ asOf: iso(at), total: rows.length, returned: Math.min(rows.length, limit), rows: rows.slice(0, limit) }, extra);

  const VIEWS = {
    async "open-pos"() {
      const trackers = Promise.all(TRACKERS.map(async (wh) => {
        try { const j = await (await fetch(origin + "/api/sheets?wh=" + wh, { cache: "no-store" })).json(); return { wh, rows: j.data || [], bad: !!j.error }; }
        catch { return { wh, rows: [], bad: true }; }
      }));
      const none = () => ({ rows: [] });
      const [lines, sheets, hills, cross, ndc] = await Promise.all([acu("open-po-lines"), trackers, kv("hills-pawtree-meta").catch(() => null), acu("stock-cross-ref").catch(none), acu("ndc-lookup").catch(none)]);
      let rows = buildOpenPos({ lines: lines.rows, trackers: sheets, hillsMeta: hills || {}, crossRef: cross.rows, ndcLookup: ndc.rows })
        .filter((r) => has(r.po, r.ref, r.id, r.description, r.vendor) && whOk(r.wh) && vend(r.vendor));
      if (p.get("late") === "1") rows = rows.filter((r) => r.daysLate > 0);
      if (p.get("noeta") === "1") rows = rows.filter((r) => !r.eta);
      rows.sort((a, b) => (a.etaMs || Infinity) - (b.etaMs || Infinity) || (a.orderMs || 0) - (b.orderMs || 0));
      const bad = sheets.filter((s) => s.bad).map((s) => whName(s.wh));
      return pack(rows.map((r) => ({
        po: r.po, vendorRef: r.ref, itemId: r.id, description: r.description, vendor: r.vendor, warehouse: whName(r.wh),
        ordered: r.ordered, received: r.received, stillOpen: r.open, orderDate: r.orderDate, eta: r.eta || null, daysPastEta: r.daysLate || 0,
        etaSource: r.etaFrom || null, trackingNumber: r.tracking || null, trackerSaysReceived: r.trackerReceived || undefined,
      })), lines.at, bad.length ? { warning: "ETAs may be missing. Couldn't read the tracker for: " + bad.join(", ") } : null);
    },
    async oos() {
      // The hub's shared list if it's recent, otherwise straight from Snowflake.
      const saved = await kv("oos-data-shared").catch(() => null);
      let rows, at;
      const keep = saved && saved._savedAt && Date.now() - saved._savedAt < FOUR_HOURS ? ["fuze", "ggm", "cgp", "ct", "ph"].flatMap((k) => saved[k] || []) : [];
      if (keep.length) {
        const seen = new Set();
        rows = keep.filter((r) => { const k = text(r.MANUFACTURER_NO) + "|" + text(r.PRODUCT_LINE_NAME); if (seen.has(k)) return false; seen.add(k); return true; });
        at = saved._savedAt;
      } else {
        const j = await (await fetch(origin + "/api/oos-vendor-report", { cache: "no-store" })).json();
        if (!j.ok) throw new Error("Out-of-stock list didn't load");
        rows = j.rows || []; at = Date.now();
      }
      return pack(rows.filter((r) => has(r.MANUFACTURER_NO, r.MANUFACTURER_NAME, r.PRODUCT_LINE_NAME, r.PRODUCT_NAME) && vend(r.OOS_VENDOR_NAMES)).map((r) => ({
        itemId: text(r.MANUFACTURER_NO), manufacturer: text(r.MANUFACTURER_NAME), product: text(r.PRODUCT_LINE_NAME || r.PRODUCT_NAME), outOfStockAt: text(r.OOS_VENDOR_NAMES), warehouses: text(r.WAREHOUSE_SLUGS),
      })), at);
    },
    async backorders() {
      const d = await acu("backorder");
      return pack(d.rows.filter((r) => has(r.InventoryID, r.Description, r.VendorName, r.SKUNDC) && vend(r.VendorName)).map((r) => ({
        itemId: text(r.InventoryID), ndc: text(r.SKUNDC), description: text(r.Description), vendor: text(r.VendorName), type: text(r.MovementClass), expectedRecovery: text(r.RecoveryDate).split("T")[0] || null,
      })), d.at);
    },
    async "short-dating"() {
      const d = await acu("short-dating");
      return pack(d.rows.filter((r) => has(r.InventoryID, r.Description, r.VendorName, r.SKUNDC) && vend(r.VendorName)).map((r) => ({
        itemId: text(r.InventoryID), ndc: text(r.SKUNDC), description: text(r.Description), vendor: text(r.VendorName), bestKnownDating: text(r.BestKnownDating).split("T")[0] || null,
      })), d.at);
    },
    async stock() {
      const j = await (await fetch(origin + "/api/vendor-inventory?cached=1", { cache: "no-store" })).json();
      if (!j.ok || j.cacheEmpty) throw new Error("Vendor stock isn't loaded yet. Open the hub's Vendor Inventory tab to refresh it.");
      const n = (v) => parseFloat(v) || 0;
      return pack(j.rows.filter((r) => text(r.WAREHOUSE_SLUG).toUpperCase().indexOf("EXP_") !== 0 && has(r.VENDOR_INVENTORY_SKU, r.MANUFACTURER_NO, r.PRODUCT_LINE_NAME, r.MANUFACTURER_NAME)
        && (!warehouse || text(r.WAREHOUSE_SLUG).toLowerCase().includes(warehouse.replace(/\s+/g, "_"))) && vend(r.VENDOR_NAME)).map((r) => ({
        itemId: text(r.MANUFACTURER_NO), sku: text(r.VENDOR_INVENTORY_SKU), product: text(r.PRODUCT_LINE_NAME), vendor: text(r.VENDOR_NAME), warehouse: text(r.WAREHOUSE_SLUG),
        onHand: n(r.STOCK_QUANTITY) - n(r.ALLOCATED_QUANTITY), backordered: text(r.IS_BACKORDERED).toUpperCase() === "TRUE", backorderEstimate: text(r.BACKORDER_ESTIMATED_AVAILABILITY) || null,
      })), j.cachedAt);
    },
    async discontinued() {
      const [lists, sup] = await Promise.all([Promise.all(["disc-fuze", "disc-ggm", "disc-cgp", "disc-ct"].map((t) => acu(t))), acu("supersessions").catch(() => ({ rows: [] }))]);
      const swap = {}; sup.rows.forEach((r) => { if (text(r.OldItem)) swap[text(r.OldItem)] = { itemId: text(r.NewItemID), description: text(r.NewItemDesc) }; });
      const names = ["FuzeRx", "GoGoMeds", "Central Garden & Pet", "Caretria"], items = {};
      lists.forEach((l, i) => l.rows.forEach((r) => {
        const id = text(r.InventoryID); if (!id || !has(id, r.NDC, r.Description)) return;
        if (!items[id]) items[id] = { itemId: id, ndc: text(r.NDC), description: text(r.Description), discontinuedAt: [], replacedBy: swap[id] || null };
        items[id].discontinuedAt.push(names[i]);
      }));
      return pack(Object.values(items), Math.min(...lists.map((l) => l.at)));
    },
  };

  try {
    if (view === "help") return reply({ ok: true, views: Object.keys(VIEWS).concat("item"), use: "?view=item&q=<item ID, NDC, PO number or name>. Dates are as typed by the purchasing team." });
    if (view === "item") {
      if (q.length < 3) return reply({ error: "Add q= with at least 3 characters: an item ID, NDC or product name" }, 400);
      const out = { ok: true, query: q };
      await Promise.all(Object.keys(VIEWS).map(async (v) => { try { out[v] = await VIEWS[v](); } catch (e) { out[v] = { error: String((e && e.message) || e) }; } }));
      return reply(out);
    }
    if (!VIEWS[view]) return reply({ error: "Unknown view. Use one of: item, " + Object.keys(VIEWS).join(", ") }, 400);
    return reply(Object.assign({ ok: true, view }, await VIEWS[view]()));
  } catch (e) {
    return reply({ ok: false, view, error: String((e && e.message) || e) }, 502);
  }
}
