/**
 * POST /api/acumatica-inventory-adjustment
 *
 * Creates ONE Acumatica Inventory Adjustment (IN303000) from the Cycle Counting
 * tool and leaves it ON HOLD (created + saved, NOT released). This mirrors what
 * the user does by hand today: paste the cycle-count adjustment into Acumatica,
 * save it, and release it manually later after review.
 *
 * Entity: InventoryAdjustment (contract-based REST, Adjustments form IN303000).
 * We PUT the document with Hold:true and never call the Release action, so the
 * adjustment sits in Balanced/On Hold status for manual review + release.
 *
 * Scope: a single cycle-count run is always one warehouse (confirmed with the
 * user), so this creates exactly one adjustment per call.
 *
 * Body:
 *   {
 *     username, password,
 *     warehouse:   string,          // e.g. "GGM-KY" — used for the Description
 *     description: string,          // optional; defaults to "<warehouse> cc adjustment"
 *     reasonCode:  string,          // optional; if omitted, Acumatica applies the form default
 *     lines: [
 *       { inventoryId: string, warehouse: string, location: string, uom: string, quantity: number }
 *       // quantity is the SIGNED cycle-count adjustment (+ add stock, - remove).
 *       // Lines with quantity === 0 are dropped (an adjustment of 0 is a no-op).
 *     ]
 *   }
 *
 * Returns:
 *   { ok, stage, adjustment?: { refNbr, status, hold, lineCount, totalQty }, error? , errorDetails?, rawBody?, payloadSent? }
 */

const BASE = process.env.ACUMATICA_BASE_URL || "https://vetcove.acumatica.com";
const API_VERSION = "25.200.001";
const BRANCH = "VETCOVE";

// Strip ALL whitespace (incl. non-breaking space U+00A0 etc.) from a code before
// sending it to Acumatica — same guard used by the PO-create route, because
// Acumatica's exact-match lookups (Location/Warehouse) fail on a stray space.
function cleanCode(v) {
  return String(v == null ? "" : v).replace(/[\s ​﻿]+/g, "");
}

export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, stage: "parse-body", error: "Invalid JSON body" });
  }

  const { username, password, warehouse, description, reasonCode, lines } = body || {};
  if (!username || !password) {
    return json({ ok: false, stage: "validate-input", error: "username and password required" });
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    return json({ ok: false, stage: "validate-input", error: "lines must be a non-empty array" });
  }

  // Drop zero-qty lines (an adjustment of 0 changes nothing) and validate the rest.
  const useLines = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] || {};
    const qty = Number(l.quantity);
    if (!isFinite(qty) || qty === 0) continue; // skip zero / non-numeric
    if (!l.inventoryId) return json({ ok: false, stage: "validate-input", error: `lines[${i}].inventoryId is required` });
    if (!l.warehouse)   return json({ ok: false, stage: "validate-input", error: `lines[${i}].warehouse is required` });
    const uom = (l.uom == null ? "" : String(l.uom)).trim();
    if (!uom) return json({ ok: false, stage: "validate-input", error: `lines[${i}].uom is empty — item ${l.inventoryId} has no UOM` });
    useLines.push({
      inventoryId: String(l.inventoryId).trim(),
      warehouse: cleanCode(l.warehouse),
      location: cleanCode(l.location),   // may be blank; Acumatica uses the item's default receipt location
      uom: uom,
      quantity: qty,
    });
  }
  if (useLines.length === 0) {
    return json({ ok: false, stage: "validate-input", error: "No non-zero adjustment lines to send." });
  }

  const whForDesc = cleanCode(warehouse) || useLines[0].warehouse;
  const desc = (description && String(description).trim()) || (whForDesc + " cc adjustment");

  // ── Login ───────────────────────────────────────────────────────────────
  let cookies = "";
  try {
    const loginRes = await fetch(`${BASE}/entity/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ name: username, password: password })
    });
    if (!loginRes.ok) {
      const text = await loginRes.text();
      return json({ ok: false, stage: "login", status: loginRes.status, body: text.slice(0, 500) });
    }
    const setCookie = loginRes.headers.get("set-cookie") || "";
    cookies = setCookie.split(",").map(c => c.split(";")[0].trim()).filter(Boolean).join("; ");
  } catch (err) {
    return json({ ok: false, stage: "login", error: String(err) });
  }

  // ── Create the adjustment (on hold), then stop ──────────────────────────
  let result;
  try {
    result = await createAdjustment(cookies, { desc, reasonCode, lines: useLines });
  } finally {
    await logout(cookies);
  }

  if (!result.ok) {
    return json({
      ok: false,
      // No clear answer from Acumatica = it may exist, so the hub must not say "nothing was created".
      stage: result.networkError || result.status >= 502 ? "connection-lost" : "create-adjustment",
      status: result.status,
      error: result.networkError,
      errorDetails: result.errorDetails,
      rawBody: result.rawBody,
      payloadSent: result.payloadSent,
    });
  }

  return json({
    ok: true,
    stage: "all-done",
    adjustment: {
      refNbr: result.refNbr,
      status: result.status,
      hold: result.hold,
      lineCount: useLines.length,
      totalQty: Math.round(useLines.reduce((s, l) => s + l.quantity, 0) * 100) / 100,
      description: desc,
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────
async function createAdjustment(cookies, p) {
  const url = `${BASE}/entity/Default/${API_VERSION}/InventoryAdjustment?$expand=Details`;

  // Document date = today in US Eastern time. The server runs on UTC, so its own
  // "today" is already tomorrow in the evening (wrong day, and wrong period at month end).
  // Acumatica defaults the post period from this date, so we don't set PostPeriod.
  const dateStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }) + "T00:00:00";

  const details = p.lines.map(l => {
    const d = {
      InventoryID: { value: l.inventoryId },
      WarehouseID: { value: l.warehouse },
      Qty:         { value: l.quantity },
      UOM:         { value: l.uom },
    };
    if (l.location) d.LocationID = { value: l.location };
    if (p.reasonCode && String(p.reasonCode).trim()) d.ReasonCode = { value: String(p.reasonCode).trim() };
    return d;
  });

  const payload = {
    Date: { value: dateStr },
    Description: { value: p.desc },
    Hold: { value: true },          // KEY: leave on hold — created + saved, NOT released
    Details: details,
  };

  let res, text;
  try {
    res = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "Accept": "application/json", "Cookie": cookies },
      body: JSON.stringify(payload),
    });
    text = await res.text();
  } catch (err) {
    return { ok: false, networkError: String(err), payloadSent: payload };
  }

  if (!res.ok) {
    let errorDetails = null;
    try { errorDetails = extractAllErrors(JSON.parse(text)); } catch {}
    return { ok: false, status: res.status, errorDetails, rawBody: text.slice(0, 2500), payloadSent: payload };
  }

  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return {
    ok: true,
    refNbr: parsed && parsed.ReferenceNbr ? parsed.ReferenceNbr.value : (parsed && parsed.RefNbr ? parsed.RefNbr.value : null),
    status: parsed && parsed.Status ? parsed.Status.value : null,
    hold: parsed && parsed.Hold ? parsed.Hold.value : null,
  };
}

// Pull every human-readable error string out of an Acumatica error response.
function extractAllErrors(obj) {
  const out = [];
  (function walk(o, path) {
    if (o == null) return;
    if (typeof o === "string") { if (o.trim()) out.push((path ? path + ": " : "") + o.trim()); return; }
    if (Array.isArray(o)) { o.forEach((v) => walk(v, path)); return; }
    if (typeof o === "object") {
      if (typeof o.error === "string" && o.error.trim()) out.push((path ? path + ": " : "") + o.error.trim());
      if (typeof o.exceptionMessage === "string" && o.exceptionMessage.trim()) out.push(o.exceptionMessage.trim());
      if (typeof o.message === "string" && o.message.trim() && !o.error) out.push(o.message.trim());
      for (const k in o) {
        if (k === "error" || k === "message" || k === "exceptionMessage") continue;
        if (Object.prototype.hasOwnProperty.call(o, k)) walk(o[k], k);
      }
    }
  })(obj, "");
  // de-dup
  return out.filter((v, i) => out.indexOf(v) === i);
}

async function logout(cookies) {
  try {
    await fetch(`${BASE}/entity/auth/logout`, {
      method: "POST",
      headers: { "Accept": "application/json", "Cookie": cookies },
    });
  } catch {}
}

function json(obj) {
  return new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });
}

export const maxDuration = 60;
