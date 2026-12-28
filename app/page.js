"use client";
import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { flushSync } from "react-dom";

/* ═══════ ROW REMOVAL — rows below slide up to close the gap ═══════ */
function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
// The table row (or data-row="1" block) a clicked control belongs to.
function closestRow(e) {
  var el = e && e.currentTarget;
  return el && el.closest ? el.closest('tr, [data-row="1"]') : null;
}
// Remove rows, then slide the survivors from where they were to where they are now.
// Survivors are matched by ORDER, not DOM node: index-keyed lists reuse nodes for
// different data, so the node itself says nothing about which row it shows.
function slideRemove(rows, removeFn) {
  var parent = rows && rows[0] && rows[0].parentElement;
  if (!parent || prefersReducedMotion()) { removeFn(); return; }
  var before = Array.prototype.filter.call(parent.children, function(c) { return rows.indexOf(c) < 0; })
    .map(function(c) { return c.getBoundingClientRect().top; });
  flushSync(removeFn);   // new layout is in place before the browser paints
  var after = Array.prototype.slice.call(parent.children);
  if (!parent.isConnected || after.length !== before.length) return;
  var deltas = after.map(function(c, i) { return before[i] - c.getBoundingClientRect().top; });
  // Offset rows briefly count as overflow; keep that from flashing a scrollbar.
  var held = [];
  for (var p = parent.parentElement; p && p !== document.body; p = p.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(p).overflowY) && p.scrollHeight <= p.clientHeight) held.push([p, p.style.overflowY]);
  }
  held.forEach(function(h) { h[0].style.overflowY = "hidden"; });
  var dur = 380;
  after.forEach(function(c, i) {
    if (Math.abs(deltas[i]) < 1 || !c.animate) return;
    c.animate([{ transform: "translateY(" + deltas[i] + "px)" }, { transform: "none" }], { duration: dur, easing: "cubic-bezier(.22,1,.36,1)" });
  });
  setTimeout(function() { held.forEach(function(h) { h[0].style.overflowY = h[1]; }); }, dur + 20);
}
function collapseThenRemove(e, fn) {
  var row = closestRow(e);
  if (row) slideRemove([row], fn); else fn();
}

/* ═══════ STORAGE (localStorage) ═══════ */
function sGet(k) {
  try {
    const raw = localStorage.getItem("vh-" + k);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function sSet(k, v) {
  try { localStorage.setItem("vh-" + k, JSON.stringify(v)); } catch {}
}
function sDel(k) {
  try { localStorage.removeItem("vh-" + k); } catch {}
}

/* ═══════ INDEXEDDB (large per-browser values that exceed the localStorage quota,
   e.g. a parsed Vendor Inventory CSV). Same per-browser scope as localStorage. ═══════ */
function idbOpen() {
  return new Promise(function(resolve, reject) {
    try {
      var req = indexedDB.open("vh-store", 1);
      req.onupgradeneeded = function() { req.result.createObjectStore("kv"); };
      req.onsuccess = function() { resolve(req.result); };
      req.onerror = function() { reject(req.error); };
    } catch (e) { reject(e); }
  });
}
function idbSet(key, value) {
  return idbOpen().then(function(db) {
    return new Promise(function(resolve, reject) {
      var tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      tx.oncomplete = function() { resolve(true); };
      tx.onerror = function() { reject(tx.error); };
    });
  }).catch(function() { return false; });
}
function idbGet(key) {
  return idbOpen().then(function(db) {
    return new Promise(function(resolve, reject) {
      var tx = db.transaction("kv", "readonly");
      var r = tx.objectStore("kv").get(key);
      r.onsuccess = function() { resolve(r.result != null ? r.result : null); };
      r.onerror = function() { reject(r.error); };
    });
  }).catch(function() { return null; });
}
function idbDel(key) {
  return idbOpen().then(function(db) {
    return new Promise(function(resolve) {
      var tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").delete(key);
      tx.oncomplete = function() { resolve(true); };
      tx.onerror = function() { resolve(false); };
    });
  }).catch(function() { return false; });
}

/* ═══════ KV HELPERS ═══════ */
var KV_SECRET = typeof process !== "undefined" && process.env && process.env.NEXT_PUBLIC_KV_SECRET || "";
function kvHeaders(extra) {
  var h = Object.assign({ "x-kv-secret": KV_SECRET }, extra || {});
  return h;
}
// Format a stored "YYYY-MM-DD" date as "M/D/YYYY" for display. Storage stays ISO
// (sortable); this only changes what's shown. Leaves anything non-ISO untouched.
function fmtMDY(v) {
  var s = String(v == null ? "" : v).trim();
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return s;
  return parseInt(m[2], 10) + "/" + parseInt(m[3], 10) + "/" + m[1];
}
function kvGet(key) {
  return fetch("/api/kv?key=" + encodeURIComponent(key) + "&_t=" + Date.now(), { cache: "no-store", headers: kvHeaders() });
}
function kvPost(key, value) {
  return fetch("/api/kv", { method: "POST", headers: kvHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ key: key, value: value }) });
}

/* ═══════ API HELPERS ═══════ */
async function fetchAcumatica(type, warehouse, username, password) {
  // Reads are safe to retry (no double-write risk). Many 401s are transient — a
  // momentary auth blip or session collision — so on a 401 we wait briefly and retry
  // up to 2 more times before surfacing the error. Non-401 errors (and success) are
  // returned immediately; a genuinely-bad credential will just fail all 3 attempts.
  var MAX_ATTEMPTS = 3;
  var json, resp, lastStatus;
  for (var attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    resp = await fetch("/api/acumatica", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, warehouse, username, password }),
    });
    json = await resp.json();
    if (resp.ok) return json.data || [];
    lastStatus = resp.status;
    // Only retry on 401 (transient auth/session). Anything else won't self-resolve.
    if (resp.status === 401 && attempt < MAX_ATTEMPTS) {
      console.warn("[fetchAcumatica] 401 on attempt " + attempt + " for " + type + " — retrying…");
      await new Promise(function (r) { setTimeout(r, 1500); });
      continue;
    }
    break;
  }
  // All attempts failed — surface Acumatica's actual reason (detail + hint).
  var parts = [json.error || "Acumatica request failed"];
  if (lastStatus === 401) parts[0] = (json.error || "Acumatica returned 401") + " (after " + MAX_ATTEMPTS + " attempts)";
  if (json.hint) parts.push(json.hint);
  else if (json.detail) parts.push(String(json.detail).slice(0, 200));
  console.error("[fetchAcumatica] error:", json);
  throw new Error(parts.join(" — "));
}

async function postGmailDrafts(drafts, refreshToken) {
  const resp = await fetch("/api/gmail-drafts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ drafts, refreshToken: refreshToken || undefined }),
  });
  const json = await resp.json();
  if (!resp.ok) throw new Error(json.error || "Gmail draft creation failed");
  return json;
}

function getGmailToken() {
  try {
    var g = localStorage.getItem("vh-gmail");
    return g ? JSON.parse(g) : null;
  } catch { return null; }
}

function setGmailToken(token, email) {
  try { localStorage.setItem("vh-gmail", JSON.stringify({ token: token, email: email })); } catch {}
}

function clearGmailToken() {
  try { localStorage.removeItem("vh-gmail"); } catch {}
}

/* ═══════ SHIPPING RULES ═══════ */
const DEFAULT_SHIP_RULES = {
  "American Regent Animal Health": "message:Free Shipping",
  "Boehringer Ingelheim Animal Health": "message:Free Shipping",
  "Ceva Animal Health": "message:Free Shipping",
  "Clipper Distributing Co., LLC": "min:10000; message:Free Shipping; else:Not Free Shipping",
  "Creative Science": "message:Free Shipping",
  "Elanco US Inc.": "message:Free Shipping",
  "Hill's": "message:Free Shipping",
  "Merck Animal Health": "min:5000; message:Free Shipping; else:Not Free Shipping",
  "Neogen Corporation": "range:0-99.99=15%; range:100-1499.99=8%; min:1500; message:Free Shipping",
  "Nipro Medical Corporation": "message:Free Shipping",
  "Nextmune US LLC": "message:Free Shipping",
  "Pet Honesty": "min:1500; message:Free Shipping; else:Will not ship",
  "Phibro": "message:Free Shipping",
  "RX Vitamins": "min:300; message:Free Shipping; else:Not Free Shipping",
  "Trudell": "message:Free Shipping",
  "UltiMed, Inc.": "min:2500; message:Free Shipping; else:Not Free Shipping",
  "Vet Brands International, Inc.": "min:1500; message:Free Shipping; else:Not Free Shipping",
  "Vetoquinol USA": "message:Free Shipping",
  "Vetnique": "min:500; message:Free Shipping; else:Not Free Shipping",
  "Food Science LLC": "message:Free Shipping",
  "VetriScience": "message:Free Shipping",
  "VetriMax": "min:2200; message:Free Shipping; else:Not Free Shipping",
  "Virbac Corporation": "min:10000; message:Free Shipping; else:Not Free Shipping",
  "Zoetis US LLC": "min:400; message:Free Shipping; else: $12 Shipping Fee",
};

// ── Pack size resolution ──────────────────────────────────────────────────
// Two ways to get an item's pack size (units per purchase UOM):
//   packSizeFromString(uom)         : trailing-number heuristic, e.g. "BT500" -> 500.
//                                     Falls back to 1 when the code has no number.
//   packSizeFromMap(map, invId, uom): the REAL conversion factor from GI649963
//                                     (the uom-conversions map), falling back to
//                                     the string heuristic when the map has no
//                                     entry for that item/UOM. This is accurate
//                                     even when the pack size isn't in the code
//                                     (e.g. "BAG", "BOTTLE").
// Trailing-number heuristic. Returns null (NOT 1) when the UOM carries no number
// (e.g. "BOTTLE", "BAG", "CASE") so callers can tell "unknown pack size" apart
// from a real pack size of 1 and flag it, instead of silently writing 1.
function packSizeFromString(uom) {
  var m = String(uom == null ? "" : uom).match(/(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}
function packSizeFromMap(convMap, invId, uom) {
  var u = String(uom == null ? "" : uom).trim().toUpperCase();
  var id = String(invId == null ? "" : invId).trim();
  var entry = convMap && convMap[id] && convMap[id][u];
  if (entry && entry.factor > 0) {
    return entry.op === "Divide" ? (1 / entry.factor) : entry.factor;
  }
  return packSizeFromString(uom);
}

// Resolve a pack size for a tracker row, preferring the Pack Size Reference GI
// (BOHPKSIZE), then falling back to the real UOM conversion factor, then the
// trailing-number UOM heuristic. Strictly >= the old behavior: if the reference
// has no row for this NDC, we degrade to exactly what ran before. Top-level so
// it's in scope for processAllPOs. NDC matching mirrors lookupNdc, reusing the
// hoisted normalizeNdc / ndcVariants helpers.
function lookupPackSizeInRef(ndc, refMap) {
  if (!refMap) return null;
  var norm = normalizeNdc(ndc);
  if (refMap[norm]) return refMap[norm];
  if (refMap[ndc]) return refMap[ndc];
  var vars = ndcVariants(ndc);
  for (var k = 0; k < vars.length; k++) { if (refMap[vars[k]]) return refMap[vars[k]]; }
  return null;
}
function resolvePackSize(ndc, invId, uom, refMap, convMap) {
  var hit = lookupPackSizeInRef(ndc, refMap);
  if (hit && hit.packSize) return hit.packSize;
  return packSizeFromMap(convMap, invId, uom);
}


function evalShip(rule, total) {
  if (!rule || !rule.trim()) return "Free Shipping";
  const parts = rule.split(";").map(p => p.trim());
  let result = "", meetsMin = true, matchedRange = false, fb = "Free Shipping", minVal = null;
  for (const p of parts) {
    if (p.startsWith("min:")) {
      minVal = parseFloat(p.replace("min:", ""));
      if (total < minVal) meetsMin = false;
    } else if (p.startsWith("range:")) {
      const [rp, cp] = p.replace("range:", "").split("=");
      const [mn, mx] = rp.split("-").map(x => parseFloat(x));
      if (total >= mn && total <= mx) {
        result = cp.includes("%") ? "$" + ((parseFloat(cp) * total) / 100).toFixed(2) + " Shipping Fee" : cp;
        matchedRange = true;
      }
    } else if (p.startsWith("message:")) {
      fb = p.replace("message:", "").trim();
    } else if (p.startsWith("else:")) {
      if (!meetsMin && !matchedRange && !result) result = p.replace("else:", "").trim();
    }
  }
  var status = result || (meetsMin ? fb : "Will not ship");
  if (status !== "Free Shipping" && minVal != null) {
    var minStr = "$" + minVal.toLocaleString();
    if (status === "Will not ship" || status.toLowerCase().includes("not ship")) return "Not Shipping: " + minStr + " minimum";
    if (status === "Not Free Shipping" || status.toLowerCase().includes("not free")) return "Not Free Shipping: " + minStr + " minimum";
    return status + ": " + minStr + " minimum";
  }
  return status;
}

/* ═══════ CONSTANTS ═══════ */
const EXCLUDED = ["truepill", "vetcove generics", "bloodworth"];
const VENDOR_LABELS = {
  "Boehringer Ingelheim Animal Health": "Truecommerce",
  "Ceva Animal Health": "Truecommerce",
  "Clipper Distributing Co., LLC": "Truecommerce",
  "Elanco US Inc.": "Truecommerce",
  "Zoetis US LLC": "Truecommerce",
  "ExeGi Pharma LLC": "Website Ordering",
  "Patterson Veterinary": "Website Ordering",
};
function getVendorLabel(v) { return VENDOR_LABELS[v] || null; }
const BKO_SKIP = ["Bloodworth Wholesale Drugs", "Elanco US Inc."];
const WH = {
  "TP-NY": { label: "Brooklyn", full: "Brooklyn, NY", color: "#3B82F6", emailTo: "nigel.white@fuzehealth.com, anna.wilson@fuzehealth.com, trudie.selby@fuzehealth.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Brooklyn " + d; } },
  "TP-OH": { label: "Seven Hills", full: "Seven Hills, OH", color: "#059669", emailTo: "nigel.white@fuzehealth.com, anna.wilson@fuzehealth.com, trudie.selby@fuzehealth.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Ohio " + d; } },
  "TP-CA": { label: "Hayward", full: "Hayward, CA", color: "#D97706", emailTo: "nigel.white@fuzehealth.com, anna.wilson@fuzehealth.com, trudie.selby@fuzehealth.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Hayward " + d; } },
  "TP-TX": { label: "Dallas", full: "Dallas, TX", color: "#0891B2", emailTo: "nigel.white@fuzehealth.com, anna.wilson@fuzehealth.com, trudie.selby@fuzehealth.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Dallas " + d; } },
  "TP-LI": { label: "Long Island", full: "Long Island, NY", color: "#14B8A6", emailTo: "nigel.white@fuzehealth.com, anna.wilson@fuzehealth.com, trudie.selby@fuzehealth.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Long Island " + d; } },
  "TP-SD": { label: "San Diego", full: "San Diego, CA", color: "#F97316", emailTo: "nigel.white@fuzehealth.com, anna.wilson@fuzehealth.com, trudie.selby@fuzehealth.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "San Diego " + d; } },
  "TP-OTC": { label: "Firebird", full: "Firebird, OH", color: "#7C3AED", emailTo: "nigel.white@fuzehealth.com, anna.wilson@fuzehealth.com, trudie.selby@fuzehealth.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Firebird " + d; } },
  "GGM-KY": { label: "[GGM] Southgate", full: "[GGM] Southgate, KY", color: "#8B5CF6", emailTo: "p.pocsatko@gogomeds.com, m.shull@gogomeds.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Weekly Replenishment Orders " + d; } },
  "GGM-AZ": { label: "[GGM] Scottsdale", full: "[GGM] Scottsdale, AZ", color: "#EC4899", emailTo: "r.aldrich@gogomeds.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Weekly Replenishment Orders " + d; } },
  "CT-FL": { label: "[CT] Lakeland", full: "[CT] Lakeland, FL", color: "#0D9488", emailTo: "kourtni.westberry@caretria.com, hd-purchaseorders@vetcove.com", subjectFn: function(d) { return "Weekly Replenishment Orders " + d; } },
};

/* ═══════ VENDOR CONTACTS ═══════ */
const CONTACTS = {
  "American Regent Animal Health": "cs@americanregent.com, BTumolo@americanregent.com",
  "Boehringer Ingelheim Animal Health": "CustomerCare@Boehringer-Ingelheim.com",
  "Ceva Animal Health": "codie.zwicky@ceva.com",
  "Clipper Distributing Co., LLC": "customerservice@clipperdist.net",
  "Creative Science": "khauf@creativesciencellc.com",
  "Comfurt Collar LLC": "brittany@comfurtcollar.com",
  "Elanco US Inc.": "KARA.HIATT@elancoah.com, ElancoCustServ@elancoah.com",
  "Merck Animal Health": "distributorsupport@merck.com, distpoultrycs@merck.com",
  "Neogen Corporation": "EPerez2@neogen.com",
  "Nextmune US LLC": "derm@nextmune.com",
  "Pet Honesty": "amanda@pethonesty.com, eliza@pethonesty.com",
  "RX Vitamins": "info@rxvitamins.com, msyku@rxvitamins.com",
  "UltiMed, Inc.": "customerservice@ultimedinc.com",
  "Vet Brands International, Inc.": "jennifer@vetbrands.com",
  "Vetoquinol USA": "customerserviceusa@vetoquinol.com, heather.larson@vetoquinol.com, johnny.soto@vetoquinol.com",
  "Vetnique": "Orders@Vetnique.com, lsteadman@vetnique.com, aidan.campbell@yumove.com",
  "Food Science LLC": "ksturtevant@foodsciencecorp.com",
  "VetriMax": "patrick@vetrimaxproducts.com",
  "Virbac Corporation": "purchaseordersonly@virbacus.com, pamela.mouser@virbacus.com, crissy.powell@virbacus.com",
  "Zoetis US LLC": "majoraccountsgroup@zoetis.com",
  "Nipro Medical Corporation": "USNiproRMA@nipromed.com",
  "ExeGi Pharma LLC": "info@visbiomevet.com",
};

/* ═══════ DEMO DATA ═══════ */
const PO_DEMO = {
  "TP-NY": [
    { SKUNDC: "10017-1990-01", Description: "Zylkene Capsules: [225mg] Bottle of 30", OrderQty: 48, VendorName: "Vetoquinol USA", OrderNbr: "PO007171", Warehouse: "TP-NY", ReorderPoint: 11, MaxQty: 36, LeadTime: 7, MinOrderQty: 12, QtyAvailable: -3, Price: 38.04, MovementClass: "" },
    { SKUNDC: "50383-0286-04", Description: "Adequan Canine Injectable: [100mg/mL] 5mL Vial", OrderQty: 24, VendorName: "American Regent Animal Health", OrderNbr: "PO007165", Warehouse: "TP-NY", ReorderPoint: 8, MaxQty: 24, LeadTime: 5, MinOrderQty: 6, QtyAvailable: 2, Price: 65.50, MovementClass: "" },
    { SKUNDC: "00061-4110-01", Description: "Heartgard Plus Chewable: [Brown 51-100lbs] 6ct", OrderQty: 36, VendorName: "Boehringer Ingelheim Animal Health", OrderNbr: "PO007168", Warehouse: "TP-NY", ReorderPoint: 15, MaxQty: 48, LeadTime: 3, MinOrderQty: 12, QtyAvailable: 5, Price: 32.99, MovementClass: "" },
    { SKUNDC: "10668-1000-01", Description: "Galliprant Tablets: [20mg] 30ct Bottle", OrderQty: 12, VendorName: "Elanco US Inc.", OrderNbr: "PO007170", Warehouse: "TP-NY", ReorderPoint: 5, MaxQty: 18, LeadTime: 4, MinOrderQty: 6, QtyAvailable: 0, Price: 78.40, MovementClass: "" },
    { SKUNDC: "54771-2320-01", Description: "Apoquel Tablets: [16mg] 100ct Bottle", OrderQty: 6, VendorName: "Zoetis US LLC", OrderNbr: "PO007172", Warehouse: "TP-NY", ReorderPoint: 3, MaxQty: 10, LeadTime: 5, MinOrderQty: 2, QtyAvailable: 1, Price: 245.00, MovementClass: "" },
    { SKUNDC: "54771-6355-01", Description: "Simparica Trio Chewable: [Gold 44.1-88lbs] 6ct", OrderQty: 12, VendorName: "Zoetis US LLC", OrderNbr: "PO007172", Warehouse: "TP-NY", ReorderPoint: 5, MaxQty: 16, LeadTime: 5, MinOrderQty: 6, QtyAvailable: 2, Price: 135.50, MovementClass: "" },
    { SKUNDC: "54771-2318-01", Description: "Apoquel Tablets: [3.6mg] 100ct Bottle", OrderQty: 4, VendorName: "Zoetis US LLC", OrderNbr: "PO007201", Warehouse: "TP-NY", ReorderPoint: 2, MaxQty: 6, LeadTime: 5, MinOrderQty: 2, QtyAvailable: 0, Price: 185.00, MovementClass: "" },
  ],
  "TP-OH": [
    { SKUNDC: "00061-4110-01", Description: "Heartgard Plus Chewable: [Brown 51-100lbs] 6ct", OrderQty: 48, VendorName: "Boehringer Ingelheim Animal Health", OrderNbr: "PO007200", Warehouse: "TP-OH", ReorderPoint: 20, MaxQty: 60, LeadTime: 3, MinOrderQty: 12, QtyAvailable: 8, Price: 32.99, MovementClass: "" },
    { SKUNDC: "54771-2320-01", Description: "Apoquel Tablets: [16mg] 100ct Bottle", OrderQty: 12, VendorName: "Zoetis US LLC", OrderNbr: "PO007201", Warehouse: "TP-OH", ReorderPoint: 5, MaxQty: 18, LeadTime: 5, MinOrderQty: 2, QtyAvailable: 0, Price: 245.00, MovementClass: "" },
    { SKUNDC: "10668-1000-01", Description: "Galliprant Tablets: [20mg] 30ct Bottle", OrderQty: 18, VendorName: "Elanco US Inc.", OrderNbr: "PO007202", Warehouse: "TP-OH", ReorderPoint: 6, MaxQty: 24, LeadTime: 4, MinOrderQty: 6, QtyAvailable: 2, Price: 78.40, MovementClass: "" },
    { SKUNDC: "86078-0110-02", Description: "Bravecto Chewable: [1000mg] 44-88lbs 1ct", OrderQty: 30, VendorName: "Merck Animal Health", OrderNbr: "PO007203", Warehouse: "TP-OH", ReorderPoint: 10, MaxQty: 36, LeadTime: 6, MinOrderQty: 10, QtyAvailable: 4, Price: 52.75, MovementClass: "" },
    { SKUNDC: "10017-1990-01", Description: "Zylkene Capsules: [225mg] Bottle of 30", OrderQty: 36, VendorName: "Vetoquinol USA", OrderNbr: "PO007204", Warehouse: "TP-OH", ReorderPoint: 8, MaxQty: 30, LeadTime: 7, MinOrderQty: 12, QtyAvailable: -2, Price: 38.04, MovementClass: "" },
  ],
  "TP-CA": [
    { SKUNDC: "54771-2320-01", Description: "Apoquel Tablets: [16mg] 100ct Bottle", OrderQty: 8, VendorName: "Zoetis US LLC", OrderNbr: "PO007210", Warehouse: "TP-CA", ReorderPoint: 4, MaxQty: 12, LeadTime: 5, MinOrderQty: 2, QtyAvailable: 1, Price: 245.00, MovementClass: "" },
    { SKUNDC: "00061-4110-01", Description: "Heartgard Plus Chewable: [Brown 51-100lbs] 6ct", OrderQty: 24, VendorName: "Boehringer Ingelheim Animal Health", OrderNbr: "PO007211", Warehouse: "TP-CA", ReorderPoint: 10, MaxQty: 36, LeadTime: 3, MinOrderQty: 12, QtyAvailable: 4, Price: 32.99, MovementClass: "" },
    { SKUNDC: "10668-1001-01", Description: "Galliprant Tablets: [60mg] 30ct Bottle", OrderQty: 6, VendorName: "Elanco US Inc.", OrderNbr: "PO007212", Warehouse: "TP-CA", ReorderPoint: 3, MaxQty: 10, LeadTime: 4, MinOrderQty: 6, QtyAvailable: 0, Price: 115.20, MovementClass: "" },
    { SKUNDC: "50383-0286-04", Description: "Adequan Canine Injectable: [100mg/mL] 5mL Vial", OrderQty: 12, VendorName: "American Regent Animal Health", OrderNbr: "PO007213", Warehouse: "TP-CA", ReorderPoint: 4, MaxQty: 12, LeadTime: 5, MinOrderQty: 6, QtyAvailable: -1, Price: 65.50, MovementClass: "sell-off item" },
  ],
  "GGM-KY": [
    { SKUNDC: "54771-2320-01", Description: "Apoquel Tablets: [16mg] 100ct Bottle", OrderQty: 10, VendorName: "Zoetis US LLC", OrderNbr: "PO007220", Warehouse: "GGM-KY", ReorderPoint: 4, MaxQty: 14, LeadTime: 5, MinOrderQty: 2, QtyAvailable: 2, Price: 245.00, MovementClass: "" },
    { SKUNDC: "00061-4110-01", Description: "Heartgard Plus Chewable: [Brown 51-100lbs] 6ct", OrderQty: 18, VendorName: "Boehringer Ingelheim Animal Health", OrderNbr: "PO007221", Warehouse: "GGM-KY", ReorderPoint: 8, MaxQty: 24, LeadTime: 3, MinOrderQty: 6, QtyAvailable: 3, Price: 32.99, MovementClass: "" },
    { SKUNDC: "86078-0110-02", Description: "Bravecto Chewable: [1000mg] 44-88lbs 1ct", OrderQty: 20, VendorName: "Merck Animal Health", OrderNbr: "PO007222", Warehouse: "GGM-KY", ReorderPoint: 8, MaxQty: 24, LeadTime: 6, MinOrderQty: 10, QtyAvailable: 5, Price: 52.75, MovementClass: "" },
  ],
  "GGM-AZ": [
    { SKUNDC: "54771-2320-01", Description: "Apoquel Tablets: [16mg] 100ct Bottle", OrderQty: 6, VendorName: "Zoetis US LLC", OrderNbr: "PO007230", Warehouse: "GGM-AZ", ReorderPoint: 3, MaxQty: 10, LeadTime: 5, MinOrderQty: 2, QtyAvailable: 1, Price: 245.00, MovementClass: "" },
    { SKUNDC: "00061-4110-01", Description: "Heartgard Plus Chewable: [Brown 51-100lbs] 6ct", OrderQty: 12, VendorName: "Boehringer Ingelheim Animal Health", OrderNbr: "PO007231", Warehouse: "GGM-AZ", ReorderPoint: 5, MaxQty: 16, LeadTime: 3, MinOrderQty: 6, QtyAvailable: 2, Price: 32.99, MovementClass: "" },
  ],
};

const SD_DEMO = [
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "Healthy Gut & Digestion Capsule: Bottle of 120", VendorName: "Food Science LLC", InventoryID: "900374.12", SKUNDC: "26664-0137-41", BestKnownDating: "7/31/2026", NoteText: "", QtyOnHand: 0, BaseUnit: "BOTTLE", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "GastroGard Oral Paste for Horses: [6.15g] 72pk", VendorName: "Boehringer Ingelheim Animal Health", InventoryID: "126631", SKUNDC: "00010-3704-02", BestKnownDating: "7/31/2026", NoteText: "going to order this item", QtyOnHand: 72, BaseUnit: "SYRING", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "Marquis Oral Paste for Horses: [127g] Syringe", VendorName: "Boehringer Ingelheim Animal Health", InventoryID: "126672", SKUNDC: "00010-7314-02", BestKnownDating: "9/30/2026", NoteText: "", QtyOnHand: 21, BaseUnit: "SYRING", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "Previcox Chewable Tablets: [57mg] 60ct", VendorName: "Boehringer Ingelheim Animal Health", InventoryID: "126898", SKUNDC: "00010-9150-03", BestKnownDating: "9/30/2026", NoteText: "", QtyOnHand: 60, BaseUnit: "TABLET", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "Interceptor Plus Chewable: [Blue 2-8lbs] 6ct", VendorName: "Elanco US Inc.", InventoryID: "127049", SKUNDC: "58198-7648-01", BestKnownDating: "11/30/2026", NoteText: "", QtyOnHand: 18, BaseUnit: "PKG", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "Bravecto Chewable: [1000mg] 44-88lbs 1ct", VendorName: "Merck Animal Health", InventoryID: "127003", SKUNDC: "86078-0110-02", BestKnownDating: "2/28/2027", NoteText: "", QtyOnHand: 60, BaseUnit: "TABLET", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "Pet Honesty Allergy Support Chew: Duck [90ct]", VendorName: "Pet Honesty", InventoryID: "900288", SKUNDC: "85270-9008-03", BestKnownDating: "11/30/2026", NoteText: "", QtyOnHand: 7, BaseUnit: "PKG", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "VetriScience Composure Calming Chews Cats: [30ct]", VendorName: "Vet Brands International, Inc.", InventoryID: "900093", SKUNDC: "20726-0021-05", BestKnownDating: "1/31/2027", NoteText: "", QtyOnHand: 12, BaseUnit: "PKG", OpenQty: 0 },
  { ItemStatus: "Active", MovementClass: "Short-Dating", Description: "Vet-Kem Siphotrol Plus II Spray: [16oz]", VendorName: "Clipper Distributing Co., LLC", InventoryID: "126963", SKUNDC: "93486-0002-16", BestKnownDating: "6/30/2027", NoteText: "", QtyOnHand: 3, BaseUnit: "CAN", OpenQty: 0 },
];

const BKO_DEMO = [
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Metacam Oral Suspension: [0.5mg/mL] 15mL", VendorName: "Boehringer Ingelheim Animal Health", InventoryID: "138776", SKUNDC: "00010-6014-01", BaseUnit: "BOTTLE", QtyOnHand: 0, OpenQty: 57, RecoveryDate: "Mid March" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Metacam Oral Suspension: [1.5mg/mL] 100mL", VendorName: "Boehringer Ingelheim Animal Health", InventoryID: "140354", SKUNDC: "00010-6015-03", BaseUnit: "BOTTLE", QtyOnHand: 0, OpenQty: 0, RecoveryDate: "late February" },
  { ItemStatus: "Active", MovementClass: "Long-Term Backorder", Description: "Equidone Gel for Horses: [25mL] Syringe", VendorName: "Clipper Distributing Co., LLC", InventoryID: "EQU-025S", SKUNDC: "17033-0326-01", BaseUnit: "SYRING", QtyOnHand: 0, OpenQty: 0, RecoveryDate: "no eta" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Vetradent Toothpaste: [2.3oz] Tube", VendorName: "Clipper Distributing Co., LLC", InventoryID: "533-65", SKUNDC: "10007-6710-99", BaseUnit: "TUBE", QtyOnHand: 0, OpenQty: 12, RecoveryDate: "2/16/2026" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Advantage II for Dogs: [Purple XL 55+lbs] 6pk", VendorName: "Elanco US Inc.", InventoryID: "86336669", SKUNDC: "24089-0203-21", BaseUnit: "PACK", QtyOnHand: 0, OpenQty: 0, RecoveryDate: "late Feb" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Advantage Multi for Cats: [Turquoise 2-5lbs] 3pk", VendorName: "Elanco US Inc.", InventoryID: "90209680", SKUNDC: "00859-2344-01", BaseUnit: "TUBE", QtyOnHand: 0, OpenQty: 12, RecoveryDate: "Week of 3/2" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "VetriScience Canine Plus Senior Multivitamin: [30ct]", VendorName: "Vet Brands International, Inc.", InventoryID: "900084", SKUNDC: "20726-0000-03", BaseUnit: "PKG", QtyOnHand: 0, OpenQty: 0, RecoveryDate: "March" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "VetriScience Composure Pro Calming Chews: [60ct]", VendorName: "Vet Brands International, Inc.", InventoryID: "900092", SKUNDC: "20726-0021-04", BaseUnit: "PKG", QtyOnHand: 0, OpenQty: 12, RecoveryDate: "Mid March" },
  { ItemStatus: "Active", MovementClass: "Long-Term Backorder", Description: "Healthy Gut & Digestion Capsule: Bottle of 60", VendorName: "Food Science LLC", InventoryID: "900374.6", SKUNDC: "26664-0137-31", BaseUnit: "BOTTLE", QtyOnHand: 0, OpenQty: 0, RecoveryDate: "no eta" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Apoquel Tablets: [3.6mg] 100ct Bottle", VendorName: "Zoetis US LLC", InventoryID: "127035", SKUNDC: "54771-2318-01", BaseUnit: "TABLET", QtyOnHand: 0, OpenQty: 18, RecoveryDate: "Mid March" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Revolution Plus Topical Cats: [Gold 11.1-22lbs] 6ct", VendorName: "Zoetis US LLC", InventoryID: "127098", SKUNDC: "10086-0627-06", BaseUnit: "PKG", QtyOnHand: 0, OpenQty: 24, RecoveryDate: "Week of 3/9" },
  { ItemStatus: "Active", MovementClass: "Manufacturer Backorder", Description: "Knockout Area Treatment Spray: [16oz]", VendorName: "Virbac Corporation", InventoryID: "126967", SKUNDC: "10043-0917-16", BaseUnit: "CAN", QtyOnHand: 12, OpenQty: 0, RecoveryDate: "March" },
];

/* ═══════ ICONS ═══════ */
function IconWH() { return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 21V8l9-5 9 5v13"/><path d="M9 21V12h6v9"/></svg>; }
function IconTruck() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="1" y="3" width="15" height="13"/><path d="M16 8h4l3 3v5h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>; }
function IconMail() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M22 7l-10 7L2 7"/></svg>; }
function IconAlert() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>; }
function IconCheck() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>; }
function IconDL() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>; }
function IconFilter() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>; }
function IconKey() { return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 11-7.778 7.778 5.5 5.5 0 017.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>; }
function IconGear() { return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>; }
function IconRefresh() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>; }
function IconTrash() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>; }
function IconLock() { return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>; }
function IconClock() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>; }
function IconGmail() { return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M22 4L12 13 2 4"/></svg>; }
function IconBox() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 16V8l-9-5-9 5v8l9 5 9-5z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>; }
function IconUpload() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="16 16 12 12 8 16"/><line x1="12" y1="12" x2="12" y2="21"/><path d="M20.39 18.39A5 5 0 0018 9h-1.26A8 8 0 103 16.3"/></svg>; }
function IconCSV() { return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>; }
function Dot({ color }) { return <div style={{ width: 8, height: 8, borderRadius: "50%", background: color, flexShrink: 0 }} />; }
function Spinner({ color, size }) { return <span style={{ width: size || 14, height: size || 14, border: "2px solid rgba(255,255,255,0.3)", borderTop: "2px solid " + (color || "#fff"), borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />; }

function InfoTip({ text }) {
  var _show = useState(false), show = _show[0], setShow = _show[1];
  return <span style={{ position: "relative", display: "inline-flex" }} onMouseEnter={function() { setShow(true); }} onMouseLeave={function() { setShow(false); }}>
    <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 18, height: 18, borderRadius: "50%", border: "1.5px solid #9CA3AF", color: "var(--text-faint,#9CA3AF)", fontSize: 11, fontWeight: 700, cursor: "help", flexShrink: 0, lineHeight: 1 }}>i</span>
    {show && <span style={{ position: "absolute", bottom: "calc(100% + 8px)", left: "50%", transform: "translateX(-50%)", background: "#1F2937", color: "#fff", fontSize: 12, lineHeight: 1.4, padding: "8px 12px", borderRadius: 8, whiteSpace: "normal", width: 240, zIndex: 100, boxShadow: "0 4px 12px rgba(0,0,0,0.15)", pointerEvents: "none" }}>{text}<span style={{ position: "absolute", top: "100%", left: "50%", transform: "translateX(-50%)", borderLeft: "6px solid transparent", borderRight: "6px solid transparent", borderTop: "6px solid #1F2937" }} /></span>}
  </span>;
}

/* ═══════ CACHE STATUS HELPERS ═══════ */
function formatRelativeTime(ms) {
  if (!ms) return null;
  var sec = Math.floor((Date.now() - ms) / 1000);
  if (sec < 5) return "just now";
  if (sec < 60) return sec + "s ago";
  var min = Math.floor(sec / 60);
  if (min < 60) return min + " min ago";
  var hr = Math.floor(min / 60);
  if (hr < 24) return hr + "h ago";
  var day = Math.floor(hr / 24);
  return day + "d ago";
}
function CacheStatus(props) {
  var lastFetchedAt = props.lastFetchedAt, cacheHit = props.cacheHit, onRefresh = props.onRefresh, refreshing = props.refreshing, color = props.color || "#6B7280";
  var _tick = useState(0), tick = _tick[0], setTick = _tick[1];
  useEffect(function() { var id = setInterval(function() { setTick(function(t) { return t + 1; }); }, 30000); return function() { clearInterval(id); }; }, []);
  if (!lastFetchedAt && !refreshing) return null;
  var label = refreshing ? "Refreshing…" : (cacheHit === true ? "Cached " : "Updated ") + (formatRelativeTime(lastFetchedAt) || "");
  return <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-faint,#9CA3AF)" }} title={lastFetchedAt ? new Date(lastFetchedAt).toLocaleString() : ""}>
    <span>{label}</span>
    {onRefresh && <button onClick={onRefresh} disabled={refreshing} title="Force fresh data" style={{ background: "transparent", border: "0.5px solid var(--border,#E5E7EB)", borderRadius: 6, padding: "2px 8px", cursor: refreshing ? "not-allowed" : "pointer", fontSize: 11, color: color, fontFamily: "'Varela Round', sans-serif", display: "inline-flex", alignItems: "center", gap: 4 }}>{refreshing ? "↻" : "↻ Refresh (live)"}</button>}
  </span>;
}

/* ═══════ STYLES ═══════ */
function makeStyles(accent) {
  return {
    card: { background: "var(--panel,#FFFFFF)", border: "0.5px solid var(--border,#E5E7EB)", borderRadius: 14, padding: 24, marginBottom: 20 },
    statCard: { borderRadius: 14, padding: "20px 24px", flex: 1, minWidth: 160, position: "relative", overflow: "hidden" },
    btn: function(v) {
      var base = { display: "inline-flex", alignItems: "center", gap: 6, padding: "10px 18px", borderRadius: 10, border: "none", fontSize: 13, fontWeight: 600, cursor: "pointer", transition: "all 0.15s" };
      if (v === "danger") return Object.assign({}, base, { background: "#DC2626", color: "#fff" });
      if (v === "ghost") return Object.assign({}, base, { background: "transparent", color: "var(--text-muted,#6B7280)", border: "1px solid var(--border,#E5E7EB)" });
      return Object.assign({}, base, { background: accent, color: "#fff" });
    },
    inp: { background: "var(--input,#F9FAFB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "9px 14px", color: "var(--text,#1F2937)", fontSize: 13, outline: "none", width: "100%" },
    sel: { background: "var(--input,#F9FAFB) url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%236B7280' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>\") no-repeat right 10px center", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "9px 30px 9px 14px", color: "var(--text,#1F2937)", fontSize: 13, outline: "none", cursor: "pointer", appearance: "none", WebkitAppearance: "none", MozAppearance: "none", transition: "border-color 0.18s ease, box-shadow 0.18s ease" },
    th: { padding: "min(10px,var(--row-y,99px)) 16px", textAlign: "left", background: "var(--th-bg,#F9FAFB)", color: "var(--text-faint,#9CA3AF)", fontWeight: 500, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.5px", borderBottom: "1px solid var(--border,#E5E7EB)", position: "sticky", top: 0, zIndex: 2 },
    td: { padding: "min(14px,var(--row-y,99px)) 16px", borderBottom: "1px solid var(--border-soft,#F3F4F6)", color: "var(--text-2,#374151)", fontSize: 13 },
    badge: function(t) {
      var base = { display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 10px", borderRadius: 20, fontSize: 12, fontWeight: 500 };
      // [light-bg, text/dark-fg, rgb] — in dark mode we use a translucent tint of
      // the accent so the pill reads on dark panels without glowing.
      var colors = { success: ["var(--tint-green,#ECFDF5)", "#059669", "16,185,129"], danger: ["var(--tint-red,#FEF2F2)", "#DC2626", "239,68,68"], warning: ["var(--tint-amber,#FFFBEB)", "#D97706", "217,119,6"], purple: ["var(--tint-purple,#F5F3FF)", "#7C3AED", "124,58,237"], blue: ["var(--tint-blue,#EFF6FF)", "#2563EB", "37,99,235"], exempt: ["#EEF2FF", "#6366F1", "99,102,241"] };
      var c = colors[t] || ["var(--border-soft,#F3F4F6)", "#6B7280", "107,114,128"];
      return Object.assign({}, base, { background: "var(--badge-" + (t || "default") + "-bg," + c[0] + ")", color: "var(--badge-" + (t || "default") + "-fg," + c[1] + ")" });
    },
    pill: function(active, col) {
      return { padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 500, border: "none", cursor: "pointer", transition: "all 0.15s", display: "flex", alignItems: "center", gap: 6, background: active ? (col || accent) : "transparent", color: active ? "#fff" : "var(--text-faint,#9CA3AF)" };
    },
  };
}

function Gate({ ok, prompt, children, style, onClick, disabled }) {
  if (ok) return <button style={style} onClick={onClick} disabled={disabled}>{children}</button>;
  return <button style={Object.assign({}, style, { opacity: 0.6 })} onClick={prompt}><IconLock /> Login Required</button>;
}

function CopyCell({ text, toast, color, accentColor }) {
  var _copied = useState(false), copied = _copied[0], setCopied = _copied[1];
  return (
    <div className="copycell" title={"Click to copy: " + text} onClick={function() { navigator.clipboard.writeText(text); setCopied(true); toast("Copied: " + text.slice(0, 40)); setTimeout(function() { setCopied(false); }, 1500); }}
      style={{ cursor: "pointer", padding: "6px 10px", borderRadius: 8, wordBreak: "break-word", lineHeight: 1.4, color: color || "var(--text-2,#374151)", display: "flex", alignItems: "flex-start", gap: 6, background: copied ? "var(--tint-green,#ECFDF5)" : "var(--panel-2,#F9FAFB)", border: "1px solid " + (copied ? "#059669" : "var(--border,#E5E7EB)"), transition: "all 0.2s" }}>
      <span style={{ flex: 1, fontSize: 12 }}>{text}</span>
      <span style={{ flexShrink: 0, marginTop: 2, color: copied ? "#059669" : "#B5AEA5", transition: "all 0.2s" }}>{copied ? <IconCheck /> : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>}</span>
    </div>
  );
}

/* ═══════ TRACKER TOOL (Short-Dating + Backorder) ═══════ */
function TrackerTool(props) {
  var toolKey = props.toolKey, toolLabel = props.toolLabel, toolColor = props.toolColor;
  var demoData = props.demoData, columns = props.columns, emailConfig = props.emailConfig;
  var skipVendors = props.skipVendors || [];
  var toast = props.toast, ok = props.ok, lp = props.lp, cred = props.cred, gmail = props.gmail;
  var contacts = props.contacts || CONTACTS;

  var _sp = useState("data"), subPage = _sp[0], setSubPage = _sp[1];
  var _d = useState([]), data = _d[0], setData = _d[1];
  var _ld = useState(false), loading = _ld[0], setLoading = _ld[1];
  var _q = useState(""), search = _q[0], setSearch = _q[1];
  var _vf = useState("all"), vendorFilter = _vf[0], setVendorFilter = _vf[1];
  var _il = useState(true), initLoading = _il[0], setInitLoading = _il[1];
  var _rb = useState(null), runBy = _rb[0], setRunBy = _rb[1];
  var _rt = useState(null), runTime = _rt[0], setRunTime = _rt[1];
  var _dr = useState(0), drafts = _dr[0], setDrafts = _dr[1];
  var _cc = useState(false), confirmClear = _cc[0], setConfirmClear = _cc[1];

  var S = useMemo(function() { return makeStyles(toolColor); }, [toolColor]);
  var storageKey = "tracker-" + toolKey;
  var kvTrackerKey = "tracker-shared-" + toolKey;

  // First-seen tracking: a running KV map { InventoryID: "YYYY-MM-DD" } recording the
  // first date an item appeared on this list. Stamped once and NEVER overwritten (same
  // pattern as discontinued-dates). Works for two tools:
  //   - backorder:    stamps every row (the whole list is backordered items)
  //   - short-dating: stamps only rows with MovementClass "short-dating"
  async function stampFirstSeen(rows) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    var cfg = toolKey === "backorder" ? { kvKey: "backorder-first-seen", field: "BackorderedSince", filter: function() { return true; } }
            : toolKey === "short-dating" ? { kvKey: "short-dating-first-seen", field: "ShortDatingSince", filter: function(row) { return (row.MovementClass || "").toLowerCase().trim() === "short-dating"; } }
            : null;
    if (!cfg) return rows;
    try {
      var r = await kvGet(cfg.kvKey);
      var map = {};
      if (r.ok) { var d = await r.json(); if (d && d.data) map = d.data; }
      var today = new Date().toISOString().slice(0, 10);
      var changed = false;
      rows.forEach(function(row) {
        if (!cfg.filter(row)) return;
        var id = String(row.InventoryID || "").trim();
        if (!id) return;
        if (!map[id]) { map[id] = today; changed = true; }
        row[cfg.field] = map[id];
      });
      if (changed) kvPost(cfg.kvKey, map).catch(function() {});
    } catch (e) { /* non-blocking — show rows without the date if KV fails */ }
    return rows;
  }

  useEffect(function() {
    var mounted = true;
    (async function() {
      // Try KV first (shared with team)
      try {
        var resp = await kvGet(kvTrackerKey);
        var json = await resp.json();
        if (mounted && json.data && json.data.data && json.data.data.length > 0) {
          var shared = json.data;
          var stampedRows = await stampFirstSeen(shared.data);
          if (mounted) { setData(stampedRows); setRunBy(shared.runBy || null); setRunTime(shared.runTime || null); setDrafts(shared.drafts || 0); }
          sSet(storageKey, shared);
          // Auto-fetch if stale (older than today)
          if (cred && cred.username && cred.password && shared.fetchedAt) {
            var today = new Date().toISOString().slice(0, 10);
            var fetchedDay = new Date(shared.fetchedAt).toISOString().slice(0, 10);
            if (fetchedDay < today) {
              // Stale - auto-refresh in background
              try {
                var rows = await fetchAcumatica(toolKey, null, cred.username, cred.password);
                rows = await stampFirstSeen(rows);
                var now = new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
                if (mounted) { setData(rows); setRunBy("Auto"); setRunTime(now); setDrafts(0); }
                var payload = { data: rows, runBy: "Auto", runTime: now, drafts: 0, fetchedAt: Date.now() };
                sSet(storageKey, payload); kvPost(kvTrackerKey, payload);
              } catch (e) { /* keep stale data */ }
            }
          }
          if (mounted) setInitLoading(false);
          return;
        }
      } catch (e) { /* fall through to localStorage */ }
      // Fallback to localStorage
      var saved = sGet(storageKey);
      if (mounted && saved && saved.data && saved.data.length > 0) {
        var savedStamped = await stampFirstSeen(saved.data);
        if (mounted) { setData(savedStamped); setRunBy(saved.runBy || null); setRunTime(saved.runTime || null); setDrafts(saved.drafts || 0); }
      }
      if (mounted) setInitLoading(false);
    })();
    return function() { mounted = false; };
  }, [storageKey]);

  var persist = useCallback(async function(d, by, time, dr) {
    var payload = { data: d, runBy: by, runTime: time, drafts: dr, fetchedAt: Date.now() };
    sSet(storageKey, payload);
    kvPost(kvTrackerKey, payload).catch(function() {});
  }, [storageKey, kvTrackerKey]);

  var syncData = useCallback(async function() {
    setLoading(true);
    try {
      var rows;
      if (cred && cred.username && cred.password) {
        rows = await fetchAcumatica(toolKey, null, cred.username, cred.password);
      } else {
        // Fallback to demo data when no credentials (dev mode)
        rows = demoData.filter(function(r) { return r.SKUNDC && (r.ItemStatus || "").toLowerCase() !== "inactive"; });
      }
      rows = await stampFirstSeen(rows);
      var now = new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
      setData(rows); setRunBy("You"); setRunTime(now); setDrafts(0);
      persist(rows, "You", now, 0);
      toast(toolLabel + ": Synced " + rows.length + " items");
    } catch (err) {
      toast("Error: " + err.message, "error");
    } finally {
      setLoading(false);
    }
  }, [cred, toast, persist, demoData, toolLabel, toolKey]);

  var clearAll = useCallback(async function() {
    setData([]); setRunBy(null); setRunTime(null); setDrafts(0); setConfirmClear(false); setSubPage("data");
    sDel(storageKey);
    kvPost(kvTrackerKey, {}).catch(function() {});
    toast(toolLabel + ": Cleared");
  }, [toast, storageKey, kvTrackerKey, toolLabel]);

  var vendorGroups = useMemo(function() {
    var g = {};
    data.forEach(function(r) { var v = r.VendorName || "Unknown"; if (!g[v]) g[v] = []; g[v].push(r); });
    return g;
  }, [data]);

  var uniqueVendors = useMemo(function() { return Array.from(new Set(data.map(function(r) { return r.VendorName; }))).sort(); }, [data]);

  var filtered = useMemo(function() {
    var d = data.slice();
    if (search) {
      var s = search.toLowerCase();
      d = d.filter(function(r) {
        return columns.some(function(c) { return String(r[c.key] || "").toLowerCase().indexOf(s) >= 0; });
      });
    }
    if (vendorFilter !== "all") d = d.filter(function(r) { return r.VendorName === vendorFilter; });
    return d;
  }, [data, search, vendorFilter, columns]);

  var emailVendors = useMemo(function() {
    return Object.entries(vendorGroups).filter(function(e) { return skipVendors.indexOf(e[0]) < 0; }).sort(function(a, b) { return a[0].localeCompare(b[0]); });
  }, [vendorGroups, skipVendors]);

  // Build one draft payload for a vendor. Returns { payload } or { error } with a
  // specific reason, so callers can report exactly what went wrong.
  function buildDraftFor(vendor, items) {
    var vendorEmail = contacts[vendor] || "";
    var toLine = emailConfig.buildTo(vendorEmail);
    if (!toLine) return { error: "no email on file for " + vendor + " (add one in Vendor Contacts)" };
    // Clipper (VID0004) wants the vendor's Alternate ID in their email so they can
    // match to their own part numbers. Only add the column for Clipper's draft.
    var isClipper = String(vendor || "").toLowerCase().indexOf("clipper") >= 0;
    var emailCols = (isClipper && emailConfig.tableCols.every(function(c) { return c.key !== "AlternateID"; }))
      ? emailConfig.tableCols.concat([{ key: "AlternateID", label: "Vendor Alt ID" }])
      : emailConfig.tableCols;
    var tableRows = items.map(function(r, i) {
      return "<tr>" + emailCols.map(function(c) {
        return "<td style=\"padding:6px;border:1px solid #ddd;\">" + (c.key === "#" ? (i+1) : String(r[c.key] != null ? r[c.key] : "")) + "</td>";
      }).join("") + "</tr>";
    }).join("");
    var tableHead = "<tr style=\"background:#e6e6fa;font-weight:bold;\">" + emailCols.map(function(c) {
      return "<th style=\"padding:6px;border:1px solid #ddd;\">" + c.label + "</th>";
    }).join("") + "</tr>";
    var htmlBody = emailConfig.buildHtmlBody ? emailConfig.buildHtmlBody(items) :
      "<p>Hi,</p><p>Could you please provide an update on the items listed below?</p>" +
      "<table border=\"1\" cellpadding=\"6\" cellspacing=\"0\" style=\"border-collapse:collapse;\">" +
      "<thead>" + tableHead + "</thead><tbody>" + tableRows + "</tbody></table>" +
      "<p>Thank you!</p>";
    // Lead the subject with the vendor/company name, e.g.
    // "Virbac Backorder Item Status – 12/16/2026". Each draft is per-vendor so
    // `vendor` is the right company for this email.
    var subject = (vendor ? vendor + " " : "") + emailConfig.subjectPrefix + new Date().toLocaleDateString("en-US");
    return { payload: { to: toLine, cc: "hd-purchaseorders@vetcove.com", subject: subject, htmlBody: htmlBody } };
  }

  // Generate a draft for ONE vendor (the per-vendor button).
  var genDraftForVendor = useCallback(async function(vendor, items) {
    if (!ok) { lp(); return; }
    if (!gmail || !gmail.token) { toast("Please connect your Gmail account first (bottom-left)", "error"); return; }
    var built = buildDraftFor(vendor, items);
    if (built.error) { toast("Can't create draft — " + built.error, "error"); return; }
    try {
      var result = await postGmailDrafts([built.payload], gmail.token);
      if (result.created > 0) {
        toast(vendor + ": draft created in Gmail");
        var count = (drafts || 0) + result.created;
        setDrafts(count);
        persist(data, runBy, runTime, count);
      } else {
        // Surface the specific per-draft reason if the API returned one.
        var why = (result.errors && result.errors[0]) || result.error || "Gmail rejected the draft";
        toast(vendor + ": draft failed — " + why, "error");
      }
    } catch (err) {
      toast(vendor + ": Gmail error — " + err.message, "error");
    }
  }, [ok, lp, gmail, emailConfig, toast, data, runBy, runTime, persist, contacts, drafts]);

  var genDrafts = useCallback(async function() {
    if (!ok) { lp(); return; }
    if (!gmail || !gmail.token) { toast("Please connect your Gmail account first (bottom-left)", "error"); return; }
    // Build all drafts; collect which vendors were skipped for no email so we can
    // name them specifically rather than silently dropping them.
    var payloads = [], skippedNoEmail = [];
    emailVendors.forEach(function(entry) {
      var built = buildDraftFor(entry[0], entry[1]);
      if (built.error) { skippedNoEmail.push(entry[0]); }
      else { payloads.push(built.payload); }
    });
    try {
      var result = await postGmailDrafts(payloads, gmail.token);
      var msgs = [];
      if (result.created > 0) msgs.push(result.created + " created");
      if (result.failed > 0) msgs.push(result.failed + " failed" + (result.errors && result.errors.length ? " (" + result.errors.slice(0, 2).join("; ") + (result.errors.length > 2 ? "; …" : "") + ")" : ""));
      if (skippedNoEmail.length) msgs.push(skippedNoEmail.length + " skipped — no email: " + skippedNoEmail.join(", "));
      toast(toolLabel + ": " + msgs.join(" · "), (result.failed > 0 || skippedNoEmail.length) ? "error" : "success");
      var count = result.created || 0;
      setDrafts(count);
      persist(data, runBy, runTime, count);
    } catch (err) {
      toast("Gmail error: " + err.message, "error");
    }
  }, [ok, lp, gmail, emailVendors, emailConfig, toast, data, runBy, runTime, persist, toolLabel, contacts]);

  if (initLoading) return <div style={Object.assign({}, S.card, { textAlign: "center", padding: 48, color: "var(--text-muted,#6B7280)" })}><Spinner color={toolColor} size={20} /></div>;

  var ToolIcon = toolKey === "backorder" ? IconBox : IconClock;
  var dataLabel = toolKey === "backorder" ? "Backorder Data" : "Short Data";

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 24, flexWrap: "wrap" }}>
        <div style={{ display: "flex", gap: 4, background: "var(--panel-2,#F8F9FB)", borderRadius: 10, padding: 3 }}>
          <button onClick={function() { setSubPage("data"); }} style={S.pill(subPage === "data", toolColor)}>{dataLabel}{data.length > 0 && <span style={{ fontSize: 10, background: subPage === "data" ? "rgba(255,255,255,0.2)" : "rgba(100,116,139,0.2)", padding: "1px 6px", borderRadius: 4 }}>{data.length}</span>}</button>
          <button onClick={function() { if (!ok) { lp(); return; } setSubPage("emails"); }} style={Object.assign({}, S.pill(subPage === "emails", toolColor), !ok ? { opacity: 0.5 } : {})}>{!ok && <IconLock />} Email Drafts</button>
          <button onClick={function() { if (!ok) { lp(); return; } setSubPage("contacts"); }} style={Object.assign({}, S.pill(subPage === "contacts", toolColor), !ok ? { opacity: 0.5 } : {})}>{!ok && <IconLock />} Vendor Contacts</button>
        </div>
        <div style={{ flex: 1 }} />
        {runTime && <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>Last: {runTime}{runBy ? " by " + runBy : ""}</span>}
        {data.length > 0 && <span style={S.badge(drafts > 0 ? "success" : "default")}>{drafts > 0 ? <><IconCheck /> {drafts} drafts</> : data.length + " items"}</span>}
        {data.length > 0 && (confirmClear
          ? <div style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ fontSize: 12, color: "#DC2626" }}>Clear?</span><button onClick={clearAll} style={Object.assign({}, S.btn("danger"), { padding: "6px 14px", fontSize: 12 })}>Yes</button><button onClick={function() { setConfirmClear(false); }} style={Object.assign({}, S.btn("ghost"), { padding: "6px 14px", fontSize: 12 })}>No</button></div>
          : <button onClick={function() { setConfirmClear(true); }} style={Object.assign({}, S.btn("ghost"), { padding: "6px 14px", fontSize: 12, color: "var(--text-muted,#6B7280)" })}><IconTrash /> Clear</button>
        )}
      </div>

      {subPage === "data" && <div>
        <div style={Object.assign({}, S.card, { display: "flex", alignItems: "center", gap: 16, padding: "16px 24px" })}>
          <div style={{ width: 40, height: 40, borderRadius: 10, background: toolColor + "20", display: "flex", alignItems: "center", justifyContent: "center", color: toolColor }}><ToolIcon /></div>
          <div style={{ flex: 1 }}><div style={{ fontSize: 16, fontWeight: 700, color: "var(--text,#1F2937)" }}>{toolLabel}</div><div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{data.length > 0 ? data.length + " items across " + uniqueVendors.length + " vendors" : "No data synced"}</div></div>
          <button style={Object.assign({}, S.btn(), { padding: "10px 24px" })} onClick={syncData} disabled={loading}>{loading ? <><Spinner /> Syncing...</> : <><IconRefresh /> {data.length > 0 ? "Re-sync" : "Sync Data"}</>}</button>
        </div>
        {data.length > 0 && <>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
            <input style={Object.assign({}, S.inp, { maxWidth: 260 })} placeholder="Search..." value={search} onChange={function(e) { setSearch(e.target.value); }} />
            <select style={S.sel} value={vendorFilter} onChange={function(e) { setVendorFilter(e.target.value); }}><option value="all">All Vendors</option>{uniqueVendors.map(function(v) { return <option key={v} value={v}>{v}</option>; })}</select>
            <div style={{ flex: 1 }} /><span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{filtered.length}/{data.length}</span>
          </div>
          <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto" })}>
            <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
              <thead><tr>{columns.map(function(c) { return <th key={c.key} style={Object.assign({}, S.th, c.align === "right" ? { textAlign: "right" } : {})}>{c.label}</th>; })}</tr></thead>
              <tbody>{filtered.map(function(row, idx) {
                var mc = (row.MovementClass || "").toLowerCase();
                var isLT = mc.indexOf("long-term") >= 0;
                return <tr key={idx} style={{ background: isLT ? "rgba(239,68,68,0.04)" : "transparent" }}>{columns.map(function(col) {
                  var val = row[col.key] != null ? row[col.key] : "";
                  var vs = col.fmtFn ? col.fmtFn(val) : String(val);
                  if (col.copyable) return <td key={col.key} style={Object.assign({}, S.td, { maxWidth: 280 })}><CopyCell text={vs} toast={toast} accentColor={toolColor} /></td>;
                  if (col.badgeFn) return <td key={col.key} style={S.td}><span style={S.badge(col.badgeFn(vs))}>{vs}</span></td>;
                  return <td key={col.key} style={Object.assign({}, S.td, col.align === "right" ? { textAlign: "right" } : {}, col.highlightColor ? { color: col.highlightColor } : {})}>{vs}</td>;
                })}</tr>;
              })}</tbody>
            </table>
          </div>
        </>}
        {data.length === 0 && !loading && <div style={Object.assign({}, S.card, { textAlign: "center", padding: 60, color: "var(--text-faint,#9CA3AF)" })}><ToolIcon /><p style={{ marginTop: 12, fontSize: 14 }}>Click <strong>Sync Data</strong> to pull {toolLabel.toLowerCase()} from Acumatica.</p></div>}
      </div>}

      {subPage === "emails" && <div>
        <h3 style={{ fontSize: 16, fontWeight: 700, color: "var(--text,#1F2937)", margin: "0 0 4px" }}>{emailConfig.title}</h3>
        <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 12, margin: "0 0 16px" }}>{emailConfig.subtitle}</p>
        {skipVendors.length > 0 && <div style={{ background: "rgba(100,116,139,0.06)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "10px 16px", marginBottom: 16, fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Skipped: {skipVendors.join(", ")}</div>}
        {drafts > 0 && <div style={{ background: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.3)", borderRadius: 10, padding: "14px 20px", marginBottom: 16, display: "flex", alignItems: "center", gap: 10 }}><IconCheck /><span style={{ fontSize: 13, color: "#059669" }}><strong>{drafts} draft(s) created!</strong></span></div>}
        {data.length > 0 ? <>
          {emailVendors.map(function(entry) {
            var vendor = entry[0], items = entry[1];
            var email = contacts[vendor] || "";
            var toLine = emailConfig.buildTo(email);
            var isClipperPrev = String(vendor || "").toLowerCase().indexOf("clipper") >= 0;
            var previewCols = (isClipperPrev && emailConfig.tableCols.every(function(c) { return c.key !== "AlternateID"; }))
              ? emailConfig.tableCols.concat([{ key: "AlternateID", label: "Vendor Alt ID" }])
              : emailConfig.tableCols;
            return <div key={vendor} style={S.card}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12, gap: 12 }}>
                <div><div style={{ fontSize: 14, fontWeight: 600, color: "var(--text,#1F2937)" }}>{vendor}</div><div style={{ fontSize: 11, color: toLine ? "#6B7280" : "#DC2626", marginTop: 2 }}>{items.length} items &middot; To: {toLine || "No email on file — add one in Vendor Contacts"}</div></div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                  <span style={S.badge("purple")}>{items.length}</span>
                  <button onClick={function() { genDraftForVendor(vendor, items); }} disabled={!toLine} title={toLine ? "Create a Gmail draft for this vendor" : "No email on file"} style={Object.assign({}, S.btn("ghost"), { padding: "5px 12px", fontSize: 12, opacity: toLine ? 1 : 0.4, cursor: toLine ? "pointer" : "default" })}><IconMail /> Create draft</button>
                </div>
              </div>
              <div style={{ overflow: "auto", maxHeight: 200 }}>
                <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 11 }}>
                  <thead><tr>{previewCols.map(function(c) { return <th key={c.key} style={Object.assign({}, S.th, { fontSize: 10 })}>{c.label}</th>; })}</tr></thead>
                  <tbody>{items.map(function(r, i) { return <tr key={i}>{previewCols.map(function(c) { return <td key={c.key} style={Object.assign({}, S.td, c.highlightColor ? { color: c.highlightColor, fontWeight: 600 } : {}, { maxWidth: 240, wordBreak: "break-word" })}>{c.key === "#" ? i + 1 : String(r[c.key] != null ? r[c.key] : "")}</td>; })}</tr>; })}</tbody>
                </table>
              </div>
            </div>;
          })}
          <Gate ok={ok} prompt={lp} style={Object.assign({}, S.btn(), { padding: "10px 24px", opacity: drafts > 0 ? 0.5 : 1 })} onClick={genDrafts} disabled={drafts > 0}><IconMail /> {drafts > 0 ? drafts + " Drafts Created" : "Generate " + emailVendors.length + " Email Drafts"}</Gate>
        </> : <div style={Object.assign({}, S.card, { textAlign: "center", padding: 48, color: "var(--text-faint,#9CA3AF)" })}>Sync data first.</div>}
      </div>}

      {subPage === "contacts" && <div>
        <h3 style={{ fontSize: 16, fontWeight: 700, color: "var(--text,#1F2937)", margin: "0 0 16px" }}>Vendor Contacts</h3>
        <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto" })}>
          <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
            <thead><tr><th style={S.th}>Vendor</th><th style={S.th}>Email(s)</th></tr></thead>
            <tbody>{Object.entries(contacts).filter(function(e) { return e[1]; }).sort(function(a, b) { return a[0].localeCompare(b[0]); }).map(function(e) { return <tr key={e[0]}><td style={Object.assign({}, S.td, { fontWeight: 500, color: "var(--text-2,#374151)" })}>{e[0]}</td><td style={Object.assign({}, S.td, { fontSize: 14, color: "var(--text-muted,#6B7280)" })}>{e[1]}</td></tr>; })}</tbody>
          </table>
        </div>
      </div>}
    </div>
  );
}

/* ═══════ PO WAREHOUSE TOOL ═══════ */
function WHT(props) {
  var whKey = props.whKey, cfg = props.cfg, toast = props.toast, ok = props.ok, lp = props.lp, cred = props.cred, gmail = props.gmail, SHIP_RULES = props.shipRules || {};
  var vendorChannels = props.vendorChannels || {};
  var updateVendorChannels = props.updateVendorChannels;
  var vendorContacts = props.vendorContacts || {};
  var isGGM = whKey.indexOf("GGM") === 0;

  // Per-warehouse Acumatica lock. Prevents two people on the SAME warehouse's PO
  // Tool page from running Acumatica operations simultaneously (which collides into
  // a 401 at Acumatica's session limit). Returns a token on success, or null if
  // someone else holds the lock (and toasts who). Auto-expires server-side so a
  // crash can't block forever. Different warehouses are independent.
  async function acquireLock(operation) {
    try {
      var resp = await fetch("/api/acumatica-lock", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "acquire", warehouse: whKey, heldBy: (cred && cred.username) || "someone", operation: operation }),
      });
      var j = await resp.json();
      if (j && j.ok && j.token) return j.token;
      if (j && j.busy) { toast((j.heldBy || "Someone") + " is running " + (j.operation || "an Acumatica operation") + " for this warehouse — try again in a moment.", "error"); }
      else { toast("Couldn't start — another operation may be in progress. Try again.", "error"); }
      return null;
    } catch (e) { toast("Lock check failed — try again.", "error"); return null; }
  }
  function releaseLock(token) {
    if (!token) return;
    fetch("/api/acumatica-lock", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "release", warehouse: whKey, token: token }),
    }).catch(function() {});
  }

  // Receiving tracker destinations by warehouse (same sheets/tabs as the PO Translator).
  var TRACKER_MAP = {
    "TP-NY": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - BROOKLYN" },
    "TP-OH": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - SEVEN HILLS" },
    "TP-CA": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - HAYWARD" },
    "TP-TX": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - DALLAS" },
    "TP-LI": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - LONG ISLAND" },
    "TP-SD": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - SAN DIEGO" },
    "TP-OTC": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - FIREBIRD" },
    "GGM-KY": { sheetId: "1dMZ_8VC6zaqLLWXQHFfuTXgxMfm0T4ip7To1CbXLfMk", tab: "RECEIVING - KY" },
    "GGM-AZ": { sheetId: "1dMZ_8VC6zaqLLWXQHFfuTXgxMfm0T4ip7To1CbXLfMk", tab: "RECEIVING - AZ" },
    "CT-FL": { sheetId: "1atyDm4yT39_z-fl01qS4TrDHaJTonF9hJIi0Q003Jc8", tab: "RECEIVING - FL" },
  };
  function uomToPkgSize(uom) { var m = String(uom == null ? "" : uom).match(/(\d+)\s*$/); return m ? Number(m[1]) : 1; }
  function fmtTrackerDate(v) {
    if (!v) return "";
    var s = String(v).trim();
    var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return Number(m[2]) + "/" + Number(m[3]) + "/" + m[1];
    return s.slice(0, 10);
  }
  var _sp = useState("overview"), subPage = _sp[0], setSubPage = _sp[1];
  var _d = useState([]), data = _d[0], setData = _d[1];
  var _ucm = useState({}), uomConvMap = _ucm[0], setUomConvMap = _ucm[1];
  var _psr = useState(null), pkgSizeRefMap = _psr[0], setPkgSizeRefMap = _psr[1];
  var _ld = useState(false), loading = _ld[0], setLoading = _ld[1];
  var _q = useState(""), search = _q[0], setSearch = _q[1];
  var _vf = useState("all"), vendorFilter = _vf[0], setVendorFilter = _vf[1];
  var _fo = useState(false), flagsOnly = _fo[0], setFlagsOnly = _fo[1];
  var _cc = useState(false), confirmClear = _cc[0], setConfirmClear = _cc[1];
  var _es = useState(false), emailSent = _es[0], setEmailSent = _es[1];
  var _el = useState(false), emailLoading = _el[0], setEmailLoading = _el[1];
  var _sn = useState({}), shipNotes = _sn[0], setShipNotes = _sn[1];
  var _rb = useState(null), runBy = _rb[0], setRunBy = _rb[1];
  var _rt = useState(null), runTime = _rt[0], setRunTime = _rt[1];
  var _pck = useState(null), priceCheckKey = _pck[0], setPriceCheckKey = _pck[1];
  var _pcc = useState({}), priceChecked = _pcc[0], setPriceChecked = _pcc[1];
  var _dismissed = useState({}), dismissed = _dismissed[0], setDismissed = _dismissed[1];
  var sdExemptGroup = isGGM ? "ggm" : "fuze";
  var sdExempt = props.sdExempt || {}; // lifted to parent (Hub) so all warehouse views stay in sync instantly
  var _showExempt = useState(false), showExempt = _showExempt[0], setShowExempt = _showExempt[1];
  var _poSort = useState({ col: null, dir: "asc" }), poSort = _poSort[0], setPoSort = _poSort[1];
  var _shipSort = useState({ col: null, dir: "asc" }), shipSort = _shipSort[0], setShipSort = _shipSort[1];
  var _pcr = useState({}), pcReported = _pcr[0], setPcReported = _pcr[1];
  var _pcs = useState(null), pcSort = _pcs[0], setPcSort = _pcs[1];
  var _esel = useState(null), emailSelected = _esel[0], setEmailSelected = _esel[1];
  var _il = useState(true), initLoading = _il[0], setInitLoading = _il[1];
  var _emailTo = useState(cfg.emailTo), emailTo = _emailTo[0], setEmailTo = _emailTo[1];
  var _emailCc = useState(""), emailCc = _emailCc[0], setEmailCc = _emailCc[1];
  var _emailSubject = useState(""), emailSubject = _emailSubject[0], setEmailSubject = _emailSubject[1];
  var DEFAULT_BODY = "Good morning,\n\nAttached are today's POs.\n\nThanks in advance,";
  var _emailBody = useState(DEFAULT_BODY), emailBody = _emailBody[0], setEmailBody = _emailBody[1];
  var EMAIL_OVERRIDE_KEY = "po-email-overrides:" + whKey;
  var _editingField = useState(null), editingField = _editingField[0], setEditingField = _editingField[1];
  useEffect(function() {
    var m = true;
    kvGet(EMAIL_OVERRIDE_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var ov = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      if (ov.to != null) setEmailTo(ov.to);
      if (ov.cc != null) setEmailCc(ov.cc);
      if (ov.subject != null) setEmailSubject(ov.subject);
      if (ov.body != null) setEmailBody(ov.body);
    }).catch(function() {});
    return function() { m = false; };
  }, [whKey]);
  function persistEmailOverride(patch) {
    var current = { to: emailTo, cc: emailCc, subject: emailSubject, body: emailBody };
    var merged = Object.assign({}, current, patch);
    kvPost(EMAIL_OVERRIDE_KEY, merged).catch(function() {});
  }
  // Exempt an Inventory ID from short-dating for this vendor group (Fuze or GGM).
  // State lives in the parent (Hub) so every warehouse view updates instantly.
  function toggleSdExempt(invId, meta) {
    invId = String(invId || "").trim();
    if (!invId) { toast("No Inventory ID on this line, can't exempt", "error"); return; }
    props.onToggleExempt(sdExemptGroup, invId, meta);
  }
  var S = useMemo(function() { return makeStyles(cfg.color); }, [cfg.color]);
  var kvKey = "po:" + whKey;
  // Tiny change-marker written alongside po:<wh> so idle tabs can poll a few bytes
  // instead of the whole dataset. Encodes everything the poll reacts to.
  function markerFor(p) {
    if (!p || !p.data || p.data.length === 0) return "empty";
    return (p.runTime || "") + "|" + (p.emailSent ? "1" : "0") + "|" + (p.shipNotes ? JSON.stringify(p.shipNotes).length : 0);
  }

  // Load from KV on mount, fall back to localStorage
  useEffect(function() {
    var m = true;
    (async function() {
      var loaded = false;
      var kvResponded = false; // true if KV fetch succeeded (even if it returned empty)
      // Try KV first
      try {
        var resp = await kvGet(kvKey);
        var json = await resp.json();
        kvResponded = true;
        if (m && json.data && json.data.data && json.data.data.length > 0) {
          setData(json.data.data); setEmailSent(json.data.emailSent || false); setRunBy(json.data.runBy || null); setRunTime(json.data.runTime || null); setSubPage("data");
          // Load shipNotes: prefer separate storage, fall back to KV bundled notes
          var savedNotes = sGet("ship-notes-" + whKey);
          setShipNotes(savedNotes || json.data.shipNotes || {});
          if (m) setKvStatus("loaded-kv:" + json.data.data.length);
          loaded = true;
        } else {
          // Show what KV returned for debugging
          var dbg = json.data === null ? "null" : json.data === undefined ? "undef" : typeof json.data === "object" ? (json.data.data ? "data:" + (json.data.data.length || 0) : "no-data-key") : typeof json.data;
          if (m) setKvStatus("kv-empty(" + dbg + ")");
        }
      } catch (e) { if (m) setKvStatus("kv-error:" + e.message); }
      // KV is the source of truth. If KV RESPONDED but had no data (e.g. the
      // nightly clear emptied it), purge the stale localStorage copy instead of
      // falling back to it — otherwise a cleared warehouse would still show old
      // POs from this browser's cache. Only fall back to localStorage when KV
      // could NOT be reached (network error), so a transient hiccup doesn't wipe
      // a user's local data.
      if (!loaded && m && kvResponded) {
        sDel("wh-data-" + whKey);
        sDel("ship-notes-" + whKey);
        setData([]); setShipNotes({}); setRunBy(null); setRunTime(null); setEmailSent(false); setSubPage("overview");
        if (m) setKvStatus("no-data");
      } else if (!loaded && m) {
        // KV unreachable — fall back to localStorage as a last resort.
        var s = sGet("wh-data-" + whKey);
        if (s && s.data && s.data.length > 0) {
          setData(s.data); setEmailSent(s.emailSent || false); setRunBy(s.runBy || null); setRunTime(s.runTime || null); setSubPage("data");
          var savedNotes = sGet("ship-notes-" + whKey);
          setShipNotes(savedNotes || s.shipNotes || {});
          if (m) setKvStatus("loaded-ls:" + s.data.length);
        } else {
          if (m) setKvStatus("no-data");
        }
      }
      if (m) setInitLoading(false);
    })();
    return function() { m = false; };
  }, [kvKey]);

  // Poll KV every 8 seconds for changes from other users
  useEffect(function() {
    var m = true;
    // Bandwidth-friendly poll: read a TINY version marker (po:<wh>:v, a few bytes)
    // every 8s instead of the full PO dataset. Only when the marker changes do we
    // fetch the full po:<wh> value. The marker encodes everything the poll reacts to
    // (runTime, shipNotes, emailSent, empty-state), so cross-tab sync still works —
    // but idle tabs now transfer bytes, not the whole dataset, every tick.
    var lastMarker = null;
    var poll = setInterval(async function() {
      try {
        var vr = await kvGet(kvKey + ":v");
        var vj = await vr.json();
        if (!m) return;
        var marker = (vj && vj.data != null) ? String(vj.data) : "";
        if (marker === lastMarker) return;   // nothing changed → no full read
        lastMarker = marker;
        // Marker changed (or first run) → fetch the full dataset once.
        var resp = await kvGet(kvKey);
        var json = await resp.json();
        if (!m) return;
        var remote = json.data;
        var remoteEmpty = !remote || !remote.data || remote.data.length === 0;
        if (remoteEmpty) {
          if (data && data.length > 0) {
            sDel("wh-data-" + whKey); sDel("ship-notes-" + whKey);
            setData([]); setShipNotes({}); setRunBy(null); setRunTime(null); setEmailSent(false); setSubPage("overview");
            setKvStatus("no-data");
          }
          return;
        }
        if (remote.runTime && remote.runTime !== runTime) {
          setData(remote.data || []); setEmailSent(remote.emailSent || false); setRunBy(remote.runBy || null); setRunTime(remote.runTime || null); setShipNotes(remote.shipNotes || {});
        } else if (remote.shipNotes && JSON.stringify(remote.shipNotes) !== JSON.stringify(shipNotes)) {
          setShipNotes(remote.shipNotes);
        } else if (remote.emailSent !== emailSent) {
          setEmailSent(remote.emailSent || false);
        }
      } catch (e) {}
    }, 8000);
    return function() { m = false; clearInterval(poll); };
  }, [kvKey, runTime, shipNotes, emailSent, data]);

  var _kvSt = useState(""), kvStatus = _kvSt[0], setKvStatus = _kvSt[1];

  var persist = useCallback(async function(d, es, by, time, sn) {
    var payload = { data: d, emailSent: es, runBy: by, runTime: time, shipNotes: sn || {} };
    // Save shipNotes separately so they survive re-fetch
    sSet("ship-notes-" + whKey, sn || {});
    // Save to localStorage as cache
    sSet("wh-data-" + whKey, payload);
    // Save to KV for sharing with other users
    try {
      var sizeKB = Math.round(JSON.stringify(payload).length / 1024);
      var resp = await kvPost(kvKey, payload);
      kvPost(kvKey + ":v", markerFor(payload)).catch(function() {});   // bump tiny marker for pollers
      var json = await resp.json();
      if (!resp.ok || json.error) { setKvStatus("save-fail:" + sizeKB + "KB " + (json.error || resp.status)); return; }
      // Verify: read it back immediately
      var vResp = await kvGet(kvKey);
      var vJson = await vResp.json();
      if (vJson.data && vJson.data.data && vJson.data.data.length > 0) {
        setKvStatus("verified:" + sizeKB + "KB," + vJson.data.data.length + "rows");
      } else {
        setKvStatus("save-lost:" + sizeKB + "KB,readback-empty");
      }
    } catch (e) { setKvStatus("save-error:" + e.message); }
  }, [kvKey, whKey]);

  // Pack Size Reference (PURCH - Pack Size Reference GI). Keyed by NDC (TPSKU),
  // value is the BOHPKSIZE attribute. Preferred source for the receiving-tracker
  // Pkg Size column; resolvePackSize falls back to the UOM factor if a row is
  // missing. Non-blocking — a failure just leaves the map null.
  var fetchPackSizeRefMap = useCallback(async function(force) {
    if (!cred || !cred.username || !cred.password) return null;
    try {
      var resp = await fetch("/api/acumatica" + (force ? "?refresh=1" : ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "pack-size-ref", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok) return null;
      var rows = json.data || [];
      var map = {};
      rows.forEach(function(row) {
        var ndc = (row.NDC || "").trim();
        var invId = (row.InventoryID || "").trim();
        var ps  = row.PackSize;
        if (ps == null || ps === "") return;
        // Include rows that have an InventoryID even if they have no NDC — those
        // are exactly the vendor-coded items (e.g. CA0813..HAM) that NDC-only
        // keying missed. Only skip a row with neither key.
        if (!ndc && !invId) return;
        var packNum = parseFloat(String(ps).replace(/[^0-9.]/g, ""));
        if (isNaN(packNum) || packNum <= 0) return;
        var entry = { packSize: packNum, inventoryId: invId, description: row.Description || "" };
        // Key by InventoryID (uppercased) — unique per item, so two items that
        // share one NDC (same drug, different pack size) stay distinct.
        if (invId) map["ID::" + invId.toUpperCase()] = entry;
        if (ndc) {
          ndcVariants(ndc).forEach(function(v) { map[v] = entry; });
          map[normalizeNdc(ndc)] = entry;
        }
      });
      setPkgSizeRefMap(map);
      return map;
    } catch (err) { return null; }
  }, [cred]);

  var fetchData = useCallback(function() {
    if (!ok) { lp(); return; } setLoading(true); setEmailSent(false); setConfirmClear(false);
    (async function() {
      var _lockToken = null;
      try {
        var raw;
        if (cred && cred.username && cred.password) {
          _lockToken = await acquireLock("PO Fetch");
          if (!_lockToken) { setLoading(false); return; }
          var poType = whKey.indexOf("CT") === 0 ? "po-ct" : whKey.indexOf("GGM") === 0 ? "po-ggm" : "po";
          raw = await fetchAcumatica(poType, whKey, cred.username, cred.password);
          // Also pull the UOM conversion map (GI649963) so the receiving-tracker
          // pack size uses the real conversion factor, not a guess off the UOM
          // code. Non-blocking: if it fails, the tracker falls back to the string
          // heuristic. Built into the same load so it's fresh with the data.
          try {
            var convRaw = await fetchAcumatica("uom-conversions", null, cred.username, cred.password);
            var cmap = {};
            (convRaw || []).forEach(function(cr) {
              var cid = String(cr.InventoryID || cr.InventoryCD || "").trim();
              if (!cid) return;
              var tu = String(cr.ToUnit || "").trim().toUpperCase();
              var fac = parseFloat(cr.ConversionFactor);
              if (!tu || isNaN(fac) || fac <= 0) return;
              var mdv = String(cr.MultiplyDivide || "Multiply");
              var cop = mdv.toLowerCase().indexOf("div") >= 0 ? "Divide" : "Multiply";
              if (!cmap[cid]) cmap[cid] = {};
              cmap[cid][tu] = { factor: fac, op: cop };
            });
            setUomConvMap(cmap);
          } catch (e) { /* fall back to string heuristic in tracker builder */ }
          // Also pull the Pack Size Reference (BOHPKSIZE) so the tracker's Pkg
          // Size column prefers the maintained attribute over the conversion
          // factor. Non-blocking: if it fails, resolvePackSize falls back to the
          // UOM conversion factor, then the string heuristic.
          try { await fetchPackSizeRefMap(); } catch (e) { /* fall back handled downstream */ }
        } else {
          raw = PO_DEMO[whKey] || [];
        }
        var excluded = isGGM ? EXCLUDED.filter(function(ex) { return ex !== "vetcove generics"; }) : EXCLUDED;
        var rows = raw.filter(function(r) { return r.SKUNDC && (r.Warehouse || "").trim() === whKey && !excluded.some(function(ex) { return (r.VendorName || "").toLowerCase().indexOf(ex) >= 0; }); }).map(function(r) { return Object.assign({}, r, { Price: Number(r.Price) || 0, OrderQty: Number(r.OrderQty) || 0, TotalPrice: +((Number(r.Price) || 0) * (Number(r.OrderQty) || 0)).toFixed(2) }); });

        // Fetch default prices from cross reference for items with $0 price
        var zeroRows = rows.filter(function(r) { return !r.Price || r.Price === 0; });
        if (zeroRows.length > 0 && cred && cred.username && cred.password) {
          try {
            var xref = await fetchAcumatica("item-xref", null, cred.username, cred.password);
            var priceMap = {};
            xref.forEach(function(x) {
              var id = String(x.InventoryID || "").trim();
              var price = parseFloat(x.DefaultPrice);
              if (id && !isNaN(price) && price > 0) priceMap[id] = price;
            });
            rows = rows.map(function(r) {
              if ((!r.Price || r.Price === 0) && priceMap[r.SKUNDC]) {
                var p = priceMap[r.SKUNDC];
                return Object.assign({}, r, { Price: p, TotalPrice: +(p * (r.OrderQty || 0)).toFixed(2) });
              }
              return r;
            });
          } catch (xrefErr) {
            console.warn("Cross reference fetch failed:", xrefErr.message);
          }
        }

        var now = new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        var who = cred && cred.username ? cred.username : "You";
        // Carry over existing shipNotes to new data.
        // 1) Exact (Vendor || PO) matches keep their full note as-is.
        // 2) For a new key whose exact match is gone (PO number changed on
        //    re-fetch), we still carry the Vendor Reference (notes) and PO field
        //    forward from the SAME VENDOR's most-recent prior note, so a ref the
        //    user already entered isn't lost just because the PO number changed.
        //    We deliberately do NOT carry the `done`/`addedToTracker` flags across
        //    a PO change — only the human-entered reference text — so a changed
        //    PO still gets re-processed, but the ref the user typed survives.
        var prevNotes = Object.assign({}, sGet("ship-notes-" + whKey) || {}, shipNotes);
        // Index prior notes per vendor. Only carry a reference forward when the
        // vendor had exactly ONE prior PO — if a vendor had multiple concurrent
        // POs we can't know which ref belongs to which new PO, so we don't guess
        // (avoids mis-assigning one PO's ref to another).
        var prevByVendor = {};
        Object.keys(prevNotes).forEach(function(oldKey) {
          var vend = oldKey.split(" || ")[0];
          var n = prevNotes[oldKey] || {};
          var ref = (typeof n.notes === "string" && n.notes.trim() !== "") ? n.notes : (n.po || "");
          if (!prevByVendor[vend]) prevByVendor[vend] = { count: 0, notes: "", po: "" };
          prevByVendor[vend].count++;
          if (ref) { prevByVendor[vend].notes = n.notes || ""; prevByVendor[vend].po = n.po || ""; }
        });
        var newGroups = {};
        rows.forEach(function(r) { var k = r.VendorName + " || " + (r.OrderNbr || ""); newGroups[k] = 1; });
        // Count POs per vendor in the NEW data. Only carry a ref forward by vendor
        // when the vendor has exactly ONE PO in BOTH the old and new data — otherwise
        // we could copy one PO's ref onto a sibling PO that was intentionally left
        // blank (the bug: typing a ref on one of two same-vendor POs, then a refresh
        // filling both). With multiple POs, require an exact Vendor||PO match.
        var newCountByVendor = {};
        Object.keys(newGroups).forEach(function(k) { var vend = k.split(" || ")[0]; newCountByVendor[vend] = (newCountByVendor[vend] || 0) + 1; });
        var carried = {};
        Object.keys(newGroups).forEach(function(newKey) {
          if (prevNotes[newKey]) { carried[newKey] = prevNotes[newKey]; return; }
          var vend = newKey.split(" || ")[0];
          var pv = prevByVendor[vend];
          if (pv && pv.count === 1 && newCountByVendor[vend] === 1 && (pv.notes || pv.po)) { carried[newKey] = { notes: pv.notes || "", po: pv.po || "" }; }
        });
        setData(rows); setRunBy(who); setRunTime(now); setLoading(false); setSubPage("data"); setShipNotes(carried); setDismissed({}); persist(rows, false, who, now, carried); toast(cfg.label + ": Fetched " + rows.length + " lines");
      } catch (err) {
        setLoading(false);
        toast("Error: " + err.message, "error");
      } finally {
        releaseLock(_lockToken);
      }
    })();
  }, [whKey, cred, cfg.label, toast, ok, lp, persist]);
  var clearAll = useCallback(async function() { if (!ok) { lp(); return; } setData([]); setSearch(""); setVendorFilter("all"); setFlagsOnly(false); setEmailSent(false); setConfirmClear(false); setRunBy(null); setRunTime(null); setSubPage("overview"); setShipNotes({}); sDel("wh-data-" + whKey); sDel("ship-notes-" + whKey); try { await kvPost(kvKey, {}); kvPost(kvKey + ":v", "empty").catch(function() {}); } catch (e) {} toast(cfg.label + ": Cleared"); }, [cfg.label, toast, ok, lp, kvKey, whKey]);

  // ─── Acumatica: remove flagged lines from existing POs ───
  var _acuRemove = useState(false), acuRemoveLoading = _acuRemove[0], setAcuRemoveLoading = _acuRemove[1];
  async function removeFromAcumatica(pairs) {
    if (!pairs || pairs.length === 0) return;
    if (!cred || !cred.username || !cred.password) { toast("Acumatica credentials required", "error"); lp && lp(); return; }
    var validPairs = pairs.filter(function(p) { return p && p.orderNbr && p.inventoryID; });
    var missingCount = pairs.length - validPairs.length;
    if (validPairs.length === 0) {
      toast(missingCount > 0 ? "No Inventory IDs available for the selected lines — try Re-fetch" : "Nothing to remove", "error");
      return;
    }
    var byPO = {};
    validPairs.forEach(function(p) {
      if (!byPO[p.orderNbr]) byPO[p.orderNbr] = [];
      if (byPO[p.orderNbr].indexOf(p.inventoryID) < 0) byPO[p.orderNbr].push(p.inventoryID);
    });
    var removals = Object.keys(byPO).map(function(po) { return { orderNbr: po, skus: byPO[po] }; });
    setAcuRemoveLoading(true);
    var _remLockToken = await acquireLock("Remove Short-Dating");
    if (!_remLockToken) { setAcuRemoveLoading(false); return; }
    try {
      var res = await fetch("/api/acumatica-remove-po-lines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: cred.username, password: cred.password, removals: removals })
      });
      var resp = await res.json();
      if (!resp || !Array.isArray(resp.results)) {
        // Not the expected { results: [...] } shape — this is a top-level failure
        // (most often a login/auth 401). Surface Acumatica's ACTUAL reason instead
        // of a generic message, so a 401 tells us WHY (expired session, session
        // limit, insufficient rights, bad creds, etc.).
        var parts = [];
        if (resp && resp.stage) parts.push("step: " + resp.stage);
        if (resp && resp.status) parts.push("HTTP " + resp.status);
        var detail = (resp && (resp.error || resp.body || resp.message)) ? String(resp.error || resp.body || resp.message).slice(0, 300) : "";
        if (detail) parts.push(detail);
        if (resp && resp.hint) parts.push(resp.hint);
        var msg = parts.length ? parts.join(" — ") : "Unexpected response from Acumatica";
        toast("Remove failed: " + msg, "error");
        console.error("[Remove Short-Dating] Acumatica error:", resp);
        return;
      }
      var removedKeys = new Set();
      var deletedPOs = new Set();
      var removedCount = 0;
      var failedSummaries = [];
      resp.results.forEach(function(r) {
        if (r.ok && r.deletedEntirePO) {
          deletedPOs.add(r.orderNbr);
        } else if (r.ok && Array.isArray(r.removedLines)) {
          r.removedLines.forEach(function(rl) {
            removedCount++;
            if (rl.inventoryID) removedKeys.add(r.orderNbr + "::" + String(rl.inventoryID).trim().toUpperCase());
          });
        } else if (!r.ok) {
          var why;
          if (r.stage === "status-check") {
            why = r.orderNbr + " (status: " + (r.currentStatus || "unknown") + ", must be On Hold)";
          } else {
            var bits = [];
            if (r.status) bits.push("HTTP " + r.status);
            if (r.stage) bits.push(r.stage);
            var det = r.error || "";
            if (Array.isArray(r.errorDetails) && r.errorDetails.length) det = r.errorDetails.join("; ");
            else if (r.rawBody) det = String(r.rawBody).slice(0, 200);
            if (det) bits.push(det);
            why = r.orderNbr + " (" + (bits.join(" — ") || "failed") + ")";
          }
          failedSummaries.push(why);
          console.error("[Remove Short-Dating] PO failure:", r);
        }
      });
      if (removedKeys.size > 0 || deletedPOs.size > 0) {
        var nextData = data.filter(function(row) {
          if (deletedPOs.has(row.OrderNbr || "")) return false;
          var inv = String(row.InventoryID || "").trim().toUpperCase();
          if (!inv) return true;
          var k = (row.OrderNbr || "") + "::" + inv;
          return !removedKeys.has(k);
        });
        var commit = function() { setData(nextData); try { persist(nextData, emailSent, runBy, runTime, shipNotes); } catch (e) {} };
        // Drop the removed rows and slide the survivors up.
        var animated = false;
        try {
          if (typeof document !== "undefined") {
            var rowsEls = document.querySelectorAll("tr[data-rowkey]");
            var fallen = [];
            rowsEls.forEach(function(tr) {
              var rk = tr.getAttribute("data-rowkey"), po = tr.getAttribute("data-po");
              if ((rk && removedKeys.has(rk)) || (po && deletedPOs.has(po))) fallen.push(tr);
            });
            if (fallen.length) { animated = true; slideRemove(fallen, commit); }
          }
        } catch (e2) {}
        if (!animated) commit();
      }
      var okParts = [];
      if (removedCount > 0) okParts.push("Removed " + removedCount + " line" + (removedCount > 1 ? "s" : ""));
      if (deletedPOs.size > 0) okParts.push("deleted " + deletedPOs.size + " empty PO" + (deletedPOs.size > 1 ? "s" : "") + " (" + Array.from(deletedPOs).join(", ") + ")");
      if (okParts.length > 0 && failedSummaries.length === 0) {
        toast(okParts.join(", "), "success");
      } else if (okParts.length > 0 && failedSummaries.length > 0) {
        toast(okParts.join(", ") + ". Skipped: " + failedSummaries.join("; "), "error");
      } else if (failedSummaries.length > 0) {
        toast("No changes. " + failedSummaries.join("; "), "error");
      } else {
        toast("No matching lines found to remove", "error");
      }
    } catch (err) {
      toast("Network error: " + err.message, "error");
    } finally {
      setAcuRemoveLoading(false);
      releaseLock(_remLockToken);
    }
  }

  // ─── Acumatica: Process All POs ───
  var _acuProc = useState(false), acuProcLoading = _acuProc[0], setAcuProcLoading = _acuProc[1];
  var _acuProcConfirm = useState(false), acuProcConfirm = _acuProcConfirm[0], setAcuProcConfirm = _acuProcConfirm[1];
  var _acuSkipConfirm = useState(null), acuSkipConfirm = _acuSkipConfirm[0], setAcuSkipConfirm = _acuSkipConfirm[1];
  var _acuProcResult = useState(null), acuProcResult = _acuProcResult[0], setAcuProcResult = _acuProcResult[1];
  // For categorize modal: { unlabeledVendors: [...], pendingChannels: { vendor: "Email"|... } }
  var _acuCat = useState(null), acuCategorize = _acuCat[0], setAcuCategorize = _acuCat[1];

  // Resolve a vendor's channel from vendorChannels first, then fall back to legacy VENDOR_LABELS.
  // Legacy labels: "Truecommerce" -> "TrueCommerce EDI"; "Website Ordering" -> "Website Ordering".
  // Returns "Email" | "TrueCommerce EDI" | "Website Ordering" | null (unset).
  function getEffectiveChannel(vendorName) {
    var c = vendorChannels[vendorName];
    if (c === "Email" || c === "TrueCommerce EDI" || c === "Website Ordering") return c;
    var legacy = getVendorLabel(vendorName);
    if (legacy === "Truecommerce") return "TrueCommerce EDI";
    if (legacy === "Website Ordering") return "Website Ordering";
    return null;
  }

  // Build the list of POs ready to be processed. Reports:
  //   processable:    ready to fire (all info present)
  //   missingRef:     vendor exists, channel set, but no Vendor Ref entered
  //   missingVendor:  vendor not in Vendor Contacts at all
  //   unlabeled:      vendor in Vendor Contacts but no channel set
  function buildProcessablePOs() {
    var processable = [];
    var missingRef = [];
    var missingVendor = [];
    var unlabeledSet = {};
    Object.keys(vendorGroups).forEach(function(key) {
      var parts = key.split(" || ");
      var vendorName = parts[0], orderNbr = parts[1] || "";
      var sn = shipNotes[key] || {};
      if (sn.done) return;
      if (!orderNbr) return;
      var vendorRef = (sn.notes || "").trim();
      // Check vendor existence in Vendor Contacts
      var inContacts = vendorContacts.hasOwnProperty(vendorName);
      if (!inContacts) {
        missingVendor.push({ key: key, vendorName: vendorName, orderNbr: orderNbr });
        return;
      }
      var channel = getEffectiveChannel(vendorName);
      if (!channel) {
        unlabeledSet[vendorName] = true;
        // Still record so we know which keys are blocked
        return;
      }
      if (!vendorRef) {
        missingRef.push({ key: key, vendorName: vendorName, orderNbr: orderNbr });
        return;
      }
      processable.push({
        key: key,
        vendorName: vendorName,
        orderNbr: orderNbr,
        vendorRef: vendorRef,
        channel: channel
      });
    });
    return { processable: processable, missingRef: missingRef, missingVendor: missingVendor, unlabeledVendors: Object.keys(unlabeledSet) };
  }

  function onProcessAllPOsClick() {
    if (!cred || !cred.username || !cred.password) { toast("Acumatica credentials required", "error"); lp && lp(); return; }
    var built = buildProcessablePOs();
    // (1) Vendors missing from Vendor Contacts entirely
    if (built.missingVendor.length > 0) {
      var miss = built.missingVendor.slice(0, 3).map(function(m) { return m.vendorName; });
      var unique = Array.from(new Set(miss));
      var more = built.missingVendor.length > 3 ? " (+" + (built.missingVendor.length - 3) + " more)" : "";
      toast("Add these vendors first in Settings > Vendor Settings: " + unique.join(", ") + more, "error");
      return;
    }
    // (2) Vendors that exist but have no channel set → open categorize modal
    if (built.unlabeledVendors.length > 0) {
      var pending = {};
      built.unlabeledVendors.forEach(function(v) { pending[v] = ""; });
      setAcuCategorize({ vendors: built.unlabeledVendors, pending: pending });
      return;
    }
    // (3) Missing Vendor Ref on some rows — confirm-and-skip instead of blocking the whole batch
    if (built.missingRef.length > 0) {
      if (built.processable.length === 0) {
        // No rows ready at all — there's nothing to confirm. Just toast.
        toast("Enter at least one Vendor Ref before processing", "error");
        return;
      }
      // Some rows ready, some missing VR. Ask the user to confirm we should process the ready ones
      // and skip the missing-VR rows (so they can fill them in later and re-run).
      setAcuSkipConfirm({ processable: built.processable, missingRef: built.missingRef });
      return;
    }
    if (built.processable.length === 0) {
      toast("Nothing to process — all rows are done or missing data", "error");
      return;
    }
    if (built.processable.length >= 5) {
      setAcuProcConfirm(true);
    } else {
      processAllPOs(built.processable);
    }
  }

  // Called when user confirms the categorize modal.
  // Saves the picked channels to KV, then auto-continues the Process All POs flow.
  function onCategorizeConfirm() {
    if (!acuCategorize) return;
    var pending = acuCategorize.pending || {};
    // Validate: every unlabeled vendor must have a non-empty channel pick
    var unfilled = acuCategorize.vendors.filter(function(v) { return !pending[v]; });
    if (unfilled.length > 0) {
      toast("Pick a channel for: " + unfilled.slice(0, 3).join(", ") + (unfilled.length > 3 ? "..." : ""), "error");
      return;
    }
    // Save all picks at once
    var newChannels = Object.assign({}, vendorChannels);
    acuCategorize.vendors.forEach(function(v) { newChannels[v] = pending[v]; });
    updateVendorChannels && updateVendorChannels(newChannels);
    setAcuCategorize(null);
    // Auto-continue: re-trigger the Process All POs flow.
    // The dropdown writes update synchronously to React state; small timeout
    // ensures the next render sees vendorChannels updated.
    setTimeout(function() {
      // Build a fresh list using the new channels. Since vendorChannels prop
      // may not have updated by the time this runs, we re-derive locally.
      onProcessAllPOsClick();
    }, 0);
  }

  // Called when user cancels the categorize modal.
  // Saves whatever they DID pick (partial), then aborts without continuing.
  function onCategorizeCancel() {
    if (!acuCategorize) { setAcuCategorize(null); return; }
    var pending = acuCategorize.pending || {};
    var newChannels = Object.assign({}, vendorChannels);
    var saved = 0;
    acuCategorize.vendors.forEach(function(v) { if (pending[v]) { newChannels[v] = pending[v]; saved++; } });
    if (saved > 0) {
      updateVendorChannels && updateVendorChannels(newChannels);
      toast("Saved " + saved + " channel" + (saved > 1 ? "s" : "") + ". Click Process All POs again to continue.", "success");
    }
    setAcuCategorize(null);
  }

  async function processAllPOs(processable) {
    setAcuProcConfirm(false);
    if (!processable) {
      var built = buildProcessablePOs();
      if (built.processable.length === 0) { toast("Nothing to process", "error"); return; }
      processable = built.processable;
    }
    setAcuProcLoading(true);
    setAcuProcResult(null);
    var _procLockToken = await acquireLock("Process All POs");
    if (!_procLockToken) { setAcuProcLoading(false); return; }
    try {
      var posPayload = processable.map(function(p) {
        return { orderNbr: p.orderNbr, vendorRef: p.vendorRef, channel: p.channel };
      });
      var res = await fetch("/api/acumatica-process-pos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: cred.username, password: cred.password, pos: posPayload })
      });
      var resp = await res.json();
      setAcuProcResult({ resp: resp, requested: processable });
      if (!resp || !Array.isArray(resp.results)) {
        toast("Unexpected response from Acumatica", "error");
        return;
      }
      var updatedNotes = Object.assign({}, shipNotes);
      var changed = false;
      resp.results.forEach(function(r, i) {
        if (!r.ok) return;
        var p = processable[i];
        if (!p || !p.key) return;
        // Auto-checkmark Email channel POs (email sent) AND TrueCommerce EDI POs whose
        // EDI send succeeded. Website Ordering POs still need a manual follow-up (vendor
        // website submission), so leave them unchecked.
        if (p.channel === "Email") {
          updatedNotes[p.key] = Object.assign({}, updatedNotes[p.key] || {}, { done: true });
          changed = true;
        } else if (p.channel === "TrueCommerce EDI" && r.ediSent) {
          updatedNotes[p.key] = Object.assign({}, updatedNotes[p.key] || {}, { done: true });
          changed = true;
        }
      });

      // ─── Add successfully-processed POs to the receiving tracker ───
      // Two reliability fixes here:
      //  1. Pack size: fetch the Pack Size Reference GI FRESH inline (like PO
      //     Recon), rather than relying on state that may be null/stale on a
      //     re-run. Build a digits-only NDC index so format quirks can't miss.
      //  2. Dedup: read existing PO+NDC pairs from the tab and skip any exact
      //     PO+line already present, so re-processing never double-adds. Genuinely
      //     new lines for a PO still get added.
      var dest = TRACKER_MAP[whKey];

      // (1) Fresh pack-size map, inline. Keyed by NDC (all variants + digits) AND
      // by InventoryID ("ID::<UPPER>"). InventoryID is the reliable key for
      // vendor-coded items (e.g. CA0813..HAM) that carry no usable NDC and for
      // two items that share one NDC but have different pack sizes.
      var freshPkgMap = {}, freshPkgDigits = {}, freshPkgById = {};
      try {
        var pkgRows = await fetchAcumatica("pack-size-ref", null, cred.username, cred.password);
        (pkgRows || []).forEach(function(row) {
          var ndc = (row.NDC || "").trim();
          var invId = (row.InventoryID || "").trim();
          var psv = row.PackSize;
          if (psv == null || psv === "") return;
          if (!ndc && !invId) return;          // need at least one key
          var packNum = parseFloat(String(psv).replace(/[^0-9.]/g, ""));
          if (isNaN(packNum) || packNum <= 0) return;
          var entry = { packSize: packNum };
          if (invId) freshPkgById["ID::" + invId.toUpperCase()] = entry;
          if (ndc) {
            ndcVariants(ndc).forEach(function(v) { freshPkgMap[v] = entry; });
            freshPkgMap[normalizeNdc(ndc)] = entry;
            var dg = ndc.replace(/\D/g, ""); if (dg) freshPkgDigits[dg] = entry;
          }
        });
        setPkgSizeRefMap(freshPkgMap); // keep state in sync for other readers
      } catch (e) { freshPkgMap = pkgSizeRefMap || {}; freshPkgDigits = {}; freshPkgById = {}; }
      // Resolve a pack size for one PO line. Returns a positive number, or null
      // when no source has it (so the caller can flag it instead of writing a
      // misleading 1). Order:
      //   GEN-    : UOM trailing number (per-line, disambiguates shared IDs)
      //   non-GEN : Pack Size Ref by InventoryID -> by NDC -> UOM conversion/trailing
      function resolvePkgFresh(ndc, invId, uom) {
        var id = String(invId || "").trim().toUpperCase();
        if (id.indexOf("GEN-") === 0) {
          var m = String(uom == null ? "" : uom).match(/(\d+)\s*$/);
          return m ? Number(m[1]) : null;
        }
        // Non-GEN: InventoryID first — exact, and distinguishes same-NDC items.
        if (id && freshPkgById["ID::" + id] && freshPkgById["ID::" + id].packSize) return freshPkgById["ID::" + id].packSize;
        // Then NDC (all variants, then digits-only).
        var hit = lookupPackSizeInRef(ndc, freshPkgMap);
        if (!hit) { var dg = String(ndc || "").replace(/\D/g, ""); if (dg && freshPkgDigits[dg]) hit = freshPkgDigits[dg]; }
        if (hit && hit.packSize) return hit.packSize;
        // Then the state map by InventoryID (in case the fresh pull failed).
        if (id && pkgSizeRefMap && pkgSizeRefMap["ID::" + id] && pkgSizeRefMap["ID::" + id].packSize) return pkgSizeRefMap["ID::" + id].packSize;
        // Finally the UOM conversion factor / trailing number — may be null now.
        return resolvePackSize(ndc, invId, uom, pkgSizeRefMap, uomConvMap);
      }

      // (2) Existing PO+line pairs on the tab, for line-level dedup. Fail-closed:
      // if the read fails, skip the whole append rather than risk duplicates.
      var existingPairs = {};   // key: PO||ndcDigits -> true
      var dedupReadFailed = false;
      if (dest) {
        try {
          var rr = await fetch("/api/tracker-read", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sheetId: dest.sheetId, tab: dest.tab, withLines: true }),
          });
          if (!rr.ok) { dedupReadFailed = true; }
          else {
            var rd = await rr.json();
            if (rd && rd.ok && Array.isArray(rd.pairs)) {
              rd.pairs.forEach(function(pr) {
                var po = String(pr.po || "").trim();
                var dg = String(pr.ndcDigits || "").trim();
                if (po && dg) existingPairs[po + "||" + dg] = true;
              });
            } else if (rd && rd.ok && !rd.ndcFound) {
              // Tab has no NDC column — fall back to PO-level dedup on refs.
              (rd.refs || []).forEach(function(x) { existingPairs["POONLY||" + String(x).trim()] = true; });
            }
          }
        } catch (e) { dedupReadFailed = true; }
      }

      var trackerRows = [], trackerArrival = [], trackerNdcUnf = [], trackerInvId = [], addedKeys = [], skippedLines = 0;
      var trackerStatus = {}; // orderNbr -> { added, skipped }
      var pkgWarnings = []; // lines where pack size couldn't be resolved (wrote 1)
      resp.results.forEach(function(r, i) {
        if (!r.ok) return;
        var p = processable[i];
        if (!p || !p.key) return;
        var lines = vendorGroups[p.key] || [];
        var poRef = String(p.vendorRef || "").trim();
        var onbr = String(p.orderNbr || r.orderNbr || "").trim();
        if (onbr && !trackerStatus[onbr]) trackerStatus[onbr] = { added: 0, skipped: 0 };
        lines.forEach(function(ln) {
          var ndcDigits = String(ln.SKUNDC || "").replace(/\D/g, "");
          var poForRow = poRef || String(ln.OrderNbr || "").trim();
          // Skip if this exact PO+line is already on the tab (or PO-level match on
          // tabs without an NDC column).
          if (poForRow && ndcDigits && existingPairs[poForRow + "||" + ndcDigits]) { skippedLines++; if (onbr) trackerStatus[onbr].skipped++; return; }
          if (poForRow && existingPairs["POONLY||" + poForRow]) { skippedLines++; if (onbr) trackerStatus[onbr].skipped++; return; }
          // Resolve pack size. null = no source had it: write 1 so the sheet's
          // D*E math stays valid, but record a warning so it surfaces IN THE HUB.
          var pkg = resolvePkgFresh(ln.SKUNDC, ln.InventoryID, ln.UOM);
          var pkgUnknown = (pkg == null || !(pkg > 0));
          if (pkgUnknown) {
            pkg = 1;
            pkgWarnings.push({
              orderNbr: onbr,
              po: poForRow,
              inventoryId: String(ln.InventoryID || "").trim(),
              ndc: String(ln.SKUNDC || "").trim(),
              description: String(ln.Description || "").trim(),
              uom: String(ln.UOM || "").trim(),
            });
          }
          trackerRows.push([
            ln.VendorName || "",
            ln.SKUNDC || "",
            ln.Description || "",
            pkg,
            ln.OrderQty != null ? ln.OrderQty : "",
            "=INDEX(D:D,ROW())*INDEX(E:E,ROW())",
            poForRow,
            fmtTrackerDate(ln.OrderDate),
          ]);
          trackerArrival.push(fmtTrackerDate(ln.PromisedDate));
          trackerNdcUnf.push(ndcDigits);                              // Column P: NDC unformatted
          trackerInvId.push(String(ln.InventoryID || "").trim());     // Column Q: Inventory ID
          if (onbr && pkgUnknown) { trackerStatus[onbr].pkgUnknown = (trackerStatus[onbr].pkgUnknown || 0) + 1; }
          if (onbr) trackerStatus[onbr].added++;
        });
        addedKeys.push(p.key);
      });

      var trackerOutcome = "none"; // none | ok | failed | read-failed
      if (dedupReadFailed) { trackerOutcome = "read-failed"; toast("Tracker not updated — couldn't read existing rows to avoid duplicates. Try again.", "error"); }
      else if (trackerRows.length) {
        if (dest) {
          try {
            var tResp = await fetch("/api/tracker-append", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sheetId: dest.sheetId, tab: dest.tab, rows: trackerRows, extraColumns: [{ header: "Expected Arrival", values: trackerArrival }, { header: "NDC unformatted", values: trackerNdcUnf }, { header: "Inventory ID", values: trackerInvId }] }),
            });
            var tData = await tResp.json();
            if (tData && tData.ok) {
              trackerOutcome = "ok";
              toast("Added " + tData.appended + " row" + (tData.appended === 1 ? "" : "s") + " to " + dest.tab + (skippedLines ? " (" + skippedLines + " already there, skipped)" : ""), "success");
              addedKeys.forEach(function(k) { updatedNotes[k] = Object.assign({}, updatedNotes[k] || {}, { addedToTracker: true }); });
              changed = true;
            } else {
              trackerOutcome = "failed";
              toast("Tracker add failed: " + ((tData && tData.error) || "unknown"), "error");
            }
          } catch (e) { trackerOutcome = "failed"; toast("Tracker add error: " + (e && e.message ? e.message : e), "error"); }
        }
      } else if (skippedLines > 0) {
        trackerOutcome = "ok"; // everything already present counts as "on the tracker"
        toast("All " + skippedLines + " line(s) already on " + (dest ? dest.tab : "the tracker") + " — nothing to add", "success");
        addedKeys.forEach(function(k) { updatedNotes[k] = Object.assign({}, updatedNotes[k] || {}, { addedToTracker: true }); });
        changed = true;
      }

      // Attach per-PO tracker status to the results so the popup can show, for each
      // PO, whether its lines were added, already present, or not written.
      setAcuProcResult(function(prev) {
        if (!prev) return prev;
        return Object.assign({}, prev, { trackerStatus: trackerStatus, trackerOutcome: trackerOutcome, trackerTab: dest ? dest.tab : null, pkgWarnings: pkgWarnings });
      });

      if (changed) {
        setShipNotes(updatedNotes);
        try { persist(data, emailSent, runBy, runTime, updatedNotes); } catch (e) {}
      }
      var s = resp.summary || {};
      if (resp.ok) {
        var bits = [];
        if (s.emailedCount) bits.push(s.emailedCount + " emailed");
        if (s.ediSentCount) bits.push(s.ediSentCount + " sent to EDI");
        if (s.vendorRefOnlyCount) bits.push(s.vendorRefOnlyCount + " vendor-ref only");
        toast("Processed " + s.successCount + " POs: " + (bits.join(", ") || "all done"), "success");
      } else {
        var failBits = [];
        if (s.failedCount) failBits.push(s.failedCount + " failed");
        if (s.ediFailedCount) failBits.push(s.ediFailedCount + " EDI failed");
        toast(s.successCount + " succeeded, " + failBits.join(", ") + " — see results", "error");
      }
    } catch (err) {
      toast("Network error: " + err.message, "error");
    } finally {
      setAcuProcLoading(false);
      releaseLock(_procLockToken);
    }
  }


  var vendorGroups = useMemo(function() { var g = {}; data.forEach(function(r) { var key = r.VendorName + " || " + (r.OrderNbr || ""); if (!g[key]) g[key] = []; g[key].push(r); }); return g; }, [data]);
  var vendorTotals = useMemo(function() { var t = {}; Object.entries(vendorGroups).forEach(function(e) { t[e[0]] = e[1].reduce(function(s, r) { return s + r.TotalPrice; }, 0); }); return t; }, [vendorGroups]);
  var uniqueVendors = useMemo(function() { return Array.from(new Set(data.map(function(r) { return r.VendorName; }))).sort(); }, [data]);
  // Per-PO attachment groups for the email: one attachment per vendor+OrderNbr, so
  // a vendor with two POs produces two separate files. key is the selection id;
  // label is what shows in the UI; filename distinguishes same-vendor POs by PO #.
  var poGroups = useMemo(function() {
    var seen = {}, groups = [];
    data.forEach(function(r) {
      var vname = r.VendorName || "";
      var onbr = String(r.OrderNbr || "").trim();
      var key = vname + "||" + onbr;
      if (!seen[key]) { seen[key] = true; groups.push({ key: key, vendor: vname, orderNbr: onbr }); }
    });
    var vendorCount = {};
    groups.forEach(function(g) { vendorCount[g.vendor] = (vendorCount[g.vendor] || 0) + 1; });
    groups.forEach(function(g) {
      var multi = vendorCount[g.vendor] > 1 && g.orderNbr;
      g.filename = g.vendor + (multi ? " " + g.orderNbr : "") + " PO Data - " + whKey + ".xlsx";
      g.label = g.vendor + (multi ? " (" + g.orderNbr + ")" : "");
    });
    groups.sort(function(a, b) { return a.label.localeCompare(b.label); });
    return groups;
  }, [data, whKey]);
  var totalVal = useMemo(function() { return data.reduce(function(s, r) { return s + r.TotalPrice; }, 0); }, [data]);
  var flags = useMemo(function() { var f = { s: [], so: [] }; data.forEach(function(r, i) { var mc = (r.MovementClass || "").toLowerCase().trim(); if (mc === "short-dating" && !sdExempt[String(r.InventoryID || "").trim()]) f.s.push(i); if (mc === "sell-off item") f.so.push(i); }); return f; }, [data, sdExempt]);
  var flagCount = flags.s.length + flags.so.length;
  // Build the full exempt-items list for this group (visible even when not on a PO).
  var sdExemptDescByInv = {};
  data.forEach(function(r) { var id = String(r.InventoryID || "").trim(); if (id && !sdExemptDescByInv[id]) sdExemptDescByInv[id] = r.Description; });
  var sdExemptEntries = Object.keys(sdExempt).map(function(id) { var v = sdExempt[id]; var desc = (v && typeof v === "object" && v.desc) ? v.desc : (sdExemptDescByInv[id] || ""); return { invId: id, desc: desc, onPO: !!sdExemptDescByInv[id] }; }).sort(function(a, b) { return a.invId.localeCompare(b.invId); });
  var emailBlocked = !isGGM && (flags.s.length > 0 || flags.so.length > 0);
  var getFlag = function(r) { var mc = (r.MovementClass || "").toLowerCase().trim(); if (mc === "short-dating") return sdExempt[String(r.InventoryID || "").trim()] ? null : "short"; if (mc === "sell-off item") return "selloff"; return null; };
  // Auto-reset exempt items that are no longer short-dated, and backfill missing
  // descriptions for exempt items once we can see them on a PO (so off-PO views
  // in the same group can display them too).
  useEffect(function() {
    var present = {}, shortSet = {}, descByInv = {};
    data.forEach(function(r) {
      var invId = String(r.InventoryID || "").trim();
      if (!invId) return;
      present[invId] = true;
      if (r.Description && !descByInv[invId]) descByInv[invId] = r.Description;
      if ((r.MovementClass || "").toLowerCase().trim() === "short-dating") shortSet[invId] = true;
    });
    if (props.onClearExempt) {
      var toClear = Object.keys(sdExempt).filter(function(invId) { return present[invId] && !shortSet[invId]; });
      if (toClear.length > 0) props.onClearExempt(sdExemptGroup, toClear);
    }
    if (props.onBackfillExempt) {
      var metaByInv = {};
      Object.keys(sdExempt).forEach(function(invId) {
        var v = sdExempt[invId];
        var hasDesc = v && typeof v === "object" && v.desc;
        if (!hasDesc && shortSet[invId] && descByInv[invId]) metaByInv[invId] = { desc: descByInv[invId] };
      });
      if (Object.keys(metaByInv).length > 0) props.onBackfillExempt(sdExemptGroup, metaByInv);
    }
  }, [data, sdExempt]);
  var filtered = useMemo(function() { var d = data.slice(); if (search) { var s = search.toLowerCase(); d = d.filter(function(r) { return r.SKUNDC.toLowerCase().indexOf(s) >= 0 || (r.InventoryID || "").toLowerCase().indexOf(s) >= 0 || r.Description.toLowerCase().indexOf(s) >= 0 || r.VendorName.toLowerCase().indexOf(s) >= 0; }); } if (vendorFilter !== "all") d = d.filter(function(r) { return r.VendorName === vendorFilter; }); if (flagsOnly) { var fi = new Set(flags.s.concat(flags.so)); d = d.filter(function(r) { return fi.has(data.indexOf(r)); }); } if (poSort.col) { var col = poSort.col; var dir = poSort.dir; d.sort(function(a, b) { var va, vb; if (col === "Qty") { va = parseFloat(a.OrderQty) || 0; vb = parseFloat(b.OrderQty) || 0; } else if (col === "Vendor") { va = a.VendorName || ""; vb = b.VendorName || ""; return dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb); } else if (col === "PO #") { va = a.OrderNbr || ""; vb = b.OrderNbr || ""; return dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb); } else if (col === "SKU") { va = a.SKUNDC || ""; vb = b.SKUNDC || ""; return dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb); } else if (col === "InventoryID") { va = a.InventoryID || ""; vb = b.InventoryID || ""; return dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb); } else if (col === "Description") { va = a.Description || ""; vb = b.Description || ""; return dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb); } else if (col === "Reorder") { va = parseFloat(a.ReorderPoint) || 0; vb = parseFloat(b.ReorderPoint) || 0; } else if (col === "Max") { va = parseFloat(a.MaxQty) || 0; vb = parseFloat(b.MaxQty) || 0; } else if (col === "Lead") { va = parseFloat(a.LeadTime) || 0; vb = parseFloat(b.LeadTime) || 0; } else if (col === "Min") { va = parseFloat(a.MinOrderQty) || 0; vb = parseFloat(b.MinOrderQty) || 0; } else if (col === "Avail") { va = parseFloat(a.QtyAvailable) || 0; vb = parseFloat(b.QtyAvailable) || 0; } else if (col === "OnHand") { va = parseFloat(a.OnHandQty) || 0; vb = parseFloat(b.OnHandQty) || 0; } else if (col === "Price") { va = a.Price || 0; vb = b.Price || 0; } else if (col === "Total") { va = a.TotalPrice || 0; vb = b.TotalPrice || 0; } else if (col === "Flag") { va = getFlag(a) ? 0 : 1; vb = getFlag(b) ? 0 : 1; } else { return 0; } return dir === "desc" ? vb - va : va - vb; }); } else { d.sort(function(a, b) { var fa = getFlag(a) ? 0 : 1; var fb = getFlag(b) ? 0 : 1; return fa - fb; }); } return d; }, [data, search, vendorFilter, flagsOnly, flags, poSort]);
  var todayStr = new Date().toLocaleDateString("en-US", { month: "numeric", day: "numeric" });
  function fillTemplate(text) {
    if (!text) return text;
    var now = new Date();
    var weekday = now.toLocaleDateString("en-US", { weekday: "long" });
    var fullDate = now.toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "numeric" });
    return text
      .replace(/\{date\}/gi, todayStr)
      .replace(/\{fulldate\}/gi, fullDate)
      .replace(/\{weekday\}/gi, weekday);
  }

  if (initLoading) return <div style={Object.assign({}, S.card, { textAlign: "center", padding: 48, color: "var(--text-muted,#6B7280)" })}><Spinner color={cfg.color} size={20} /></div>;

  return (<div>
    <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 24, flexWrap: "wrap" }}>
      <div style={{ display: "flex", gap: 4, background: "var(--panel-2,#F8F9FB)", borderRadius: 10, padding: 3 }}>
        {[{ id: "overview", lb: "Overview" }, { id: "data", lb: "PO Data", ct: data.length || null }, { id: "shipping", lb: "Shipping" }, { id: "email", lb: "Email" }].map(function(n) { return <button key={n.id} onClick={function() { setSubPage(n.id); }} style={S.pill(subPage === n.id, cfg.color)}>{n.lb}{n.ct ? <span style={{ fontSize: 10, background: subPage === n.id ? "rgba(255,255,255,0.2)" : "rgba(100,116,139,0.2)", padding: "1px 6px", borderRadius: 4 }}>{n.ct}</span> : null}</button>; })}
      </div>
      <div style={{ flex: 1 }} />
      {runTime && <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>Last: {runTime}{runBy ? " by " + runBy : ""}</span>}
      {kvStatus && <span style={{ fontSize: 9, padding: "2px 6px", borderRadius: 4, background: kvStatus.startsWith("verified") || kvStatus.startsWith("loaded-kv") ? "rgba(5,150,105,0.1)" : kvStatus.startsWith("loaded-ls") ? "rgba(245,158,11,0.1)" : "rgba(239,68,68,0.1)", color: kvStatus.startsWith("verified") || kvStatus.startsWith("loaded-kv") ? "#059669" : kvStatus.startsWith("loaded-ls") ? "#D97706" : "#DC2626" }}>{kvStatus}</span>}
      {data.length > 0 && <span style={S.badge(emailSent ? "success" : "default")}>{emailSent ? <><IconCheck /> Sent</> : data.length + " lines"}</span>}
      {data.length > 0 && (confirmClear ? <div style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ fontSize: 12, color: "#DC2626" }}>Clear?</span><button onClick={clearAll} style={Object.assign({}, S.btn("danger"), { padding: "6px 14px", fontSize: 12 })}>Yes</button><button onClick={function() { setConfirmClear(false); }} style={Object.assign({}, S.btn("ghost"), { padding: "6px 14px", fontSize: 12 })}>No</button></div> : <Gate ok={ok} prompt={lp} onClick={function() { setConfirmClear(true); }} style={Object.assign({}, S.btn("ghost"), { padding: "6px 14px", fontSize: 12, color: "var(--text-muted,#6B7280)" })}><IconTrash /> Clear</Gate>)}
    </div>

    {subPage === "overview" && <div>
      <div style={Object.assign({}, S.card, { display: "flex", alignItems: "center", gap: 16, padding: "16px 24px" })}>
        <div style={{ width: 40, height: 40, borderRadius: 10, background: cfg.color + "20", display: "flex", alignItems: "center", justifyContent: "center", color: cfg.color }}><IconWH /></div>
        <div style={{ flex: 1 }}><div style={{ fontSize: 16, fontWeight: 700, color: "var(--text,#1F2937)" }}>{cfg.full}</div><div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{data.length > 0 ? data.length + " lines · " + uniqueVendors.length + " vendors · $" + totalVal.toLocaleString(undefined, { minimumFractionDigits: 2 }) : "No data loaded"}</div></div>
        <Gate ok={ok} prompt={lp} style={Object.assign({}, S.btn(), { padding: "10px 24px" })} onClick={fetchData} disabled={loading}>{loading ? <><Spinner /> Fetching...</> : <><IconRefresh /> {data.length > 0 ? "Re-fetch" : "Run PO Fetch"}</>}</Gate>
      </div>
      {data.length > 0 && <>
        <div style={{ display: "flex", gap: 16, marginBottom: 20, flexWrap: "wrap" }}>
          {[{ l: "Lines", v: data.length, c: cfg.color, bg: "var(--tint-blue,#EEF4FF)", lc: "#6B8ABF" }, { l: "Vendors", v: uniqueVendors.length, c: "#059669", bg: "var(--tint-green,#ECFDF5)", lc: "#6B9E8A" }, { l: "Value", v: "$" + totalVal.toLocaleString(undefined, { minimumFractionDigits: 2 }), c: "#D97706", bg: "var(--tint-amber,#FEF7EC)", lc: "#B08A4A" }, { l: "Flags", v: flagCount || "Clear", c: flagCount ? "#DC2626" : "#059669", bg: flagCount ? "var(--tint-red,#FEF2F2)" : "var(--tint-green,#ECFDF5)", lc: flagCount ? "#C47070" : "#6B9E8A" }].map(function(s) { return <div key={s.l} style={Object.assign({}, S.statCard, { background: s.bg })}><div style={{ fontSize: 11, color: s.lc, fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>{s.l}</div><div style={{ fontSize: 28, fontWeight: 500, color: s.c, marginTop: 6 }}>{s.v}</div></div>; })}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(280px,1fr))", gap: 12 }}>
          {Object.entries(vendorGroups).sort(function(a, b) { return a[0].localeCompare(b[0]); }).map(function(e) { var key = e[0], rs = e[1], parts = key.split(" || "), v = parts[0], po = parts[1] || "", t = vendorTotals[key], rl = SHIP_RULES[v], st = rl ? evalShip(rl, t) : "No Rule", isFree = st === "Free Shipping", vl = getVendorLabel(v); return <div key={key} style={Object.assign({}, S.card, { padding: "16px 20px", marginBottom: 0 })}><div style={{ display: "flex", justifyContent: "space-between" }}><div><div style={{ display: "flex", alignItems: "center", gap: 8 }}><div style={{ fontSize: 13, fontWeight: 600, color: "var(--text,#1F2937)" }}>{v}</div>{vl && <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 10, background: vl === "Truecommerce" ? "var(--tint-blue,#EFF6FF)" : "var(--tint-amber,#FFF7ED)", color: vl === "Truecommerce" ? "#2563EB" : "#C2410C", fontWeight: 600 }}>{vl}</span>}</div><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", marginTop: 2 }}>{rs.length} lines · {po}</div></div><div style={{ fontSize: 15, fontWeight: 700, color: "var(--text,#1F2937)" }}>${t.toLocaleString(undefined, { minimumFractionDigits: 2 })}</div></div><div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 6 }}><IconTruck /><span style={S.badge(isFree ? "success" : "danger")}>{isFree ? <IconCheck /> : <IconAlert />}{st}</span></div></div>; })}
        </div>
      </>}
      {data.length === 0 && !loading && <div style={Object.assign({}, S.card, { textAlign: "center", padding: 60, color: "var(--text-faint,#9CA3AF)" })}><IconWH /><p style={{ marginTop: 12, fontSize: 14 }}>Click <strong>Run PO Fetch</strong> to load data for {cfg.full}.</p></div>}
    </div>}

    {subPage === "data" && <div>
      {flagCount > 0 && <div style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 10, padding: "14px 20px", marginBottom: 16, display: "flex", alignItems: "center", gap: 10 }}><IconAlert /><span style={{ fontSize: 13, color: "#DC2626", flex: 1 }}><strong>Flagged:</strong>{flags.s.length > 0 && " " + flags.s.length + " Short-Dating"}{flags.so.length > 0 && " " + flags.so.length + " Sell-Off"}</span>{flags.s.length > 0 && <button disabled={!ok || acuRemoveLoading} onClick={function() { var shortPairs = flags.s.map(function(idx) { var r = data[idx]; return { orderNbr: r.OrderNbr, inventoryID: String(r.InventoryID || "").trim(), skuNDC: r.SKUNDC }; }); removeFromAcumatica(shortPairs); }} title={!ok ? "Acumatica credentials required" : "Remove all short-dating lines from their POs in Acumatica. POs must be On Hold."} style={Object.assign({}, S.btn(), { padding: "6px 12px", fontSize: 12, background: (!ok || acuRemoveLoading) ? "#9CA3AF" : "#DC2626", borderColor: (!ok || acuRemoveLoading) ? "#9CA3AF" : "#DC2626", opacity: (!ok || acuRemoveLoading) ? 0.7 : 1, cursor: (!ok || acuRemoveLoading) ? "not-allowed" : "pointer" })}>{acuRemoveLoading ? <><Spinner /> Removing...</> : "Remove all short-dated SKUs"}</button>}</div>}
      {sdExemptEntries.length > 0 && <div style={{ background: "rgba(99,102,241,0.06)", border: "1px solid rgba(99,102,241,0.25)", borderRadius: 10, padding: "10px 16px", marginBottom: 16 }}>
        <div onClick={function() { setShowExempt(!showExempt); }} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13, color: "#4F46E5", fontWeight: 600 }}><span>{showExempt ? "▾" : "▸"}</span><span>Short-dating exemptions {"·"} {isGGM ? "GoGoMeds" : "Fuze"} ({sdExemptEntries.length})</span></div>
        {showExempt && <div style={{ marginTop: 8 }}>{sdExemptEntries.map(function(it) { return <div key={it.invId} data-row="1" style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, padding: "5px 0", borderTop: "1px solid rgba(99,102,241,0.12)" }}><span style={{ fontFamily: "monospace", minWidth: 90, color: "#4F46E5" }}>{it.invId}</span><span style={{ flex: 1, color: "var(--text-2,#374151)" }}>{it.desc || "—"}</span>{!it.onPO && <span style={{ fontSize: 10, color: "var(--text-faint,#9CA3AF)", fontStyle: "italic" }}>not on a current PO</span>}<button onClick={function(e) { collapseThenRemove(e, function() { toggleSdExempt(it.invId); }); }} title="Remove this exemption" style={{ background: "transparent", border: "1px solid #D1D5DB", color: "var(--text-muted,#6B7280)", borderRadius: 4, padding: "2px 8px", fontSize: 11, fontWeight: 600, cursor: "pointer" }}>Remove</button></div>; })}</div>}
      </div>}
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
        <input style={Object.assign({}, S.inp, { maxWidth: 260 })} placeholder="Search..." value={search} onChange={function(e) { setSearch(e.target.value); }} />
        <select style={S.sel} value={vendorFilter} onChange={function(e) { setVendorFilter(e.target.value); }}><option value="all">All Vendors</option>{uniqueVendors.map(function(v) { return <option key={v} value={v}>{v}</option>; })}</select>
        <button style={S.btn(flagsOnly ? "danger" : "ghost")} onClick={function() { setFlagsOnly(!flagsOnly); }}><IconFilter /> {flagsOnly ? "Flags" : "Filter Flags"}</button>
        <div style={{ flex: 1 }} /><Gate ok={ok} prompt={lp} style={Object.assign({}, S.btn(), { padding: "8px 16px", fontSize: 12 })} onClick={fetchData} disabled={loading}>{loading ? <><Spinner /> Fetching...</> : <><IconRefresh /> Re-fetch</>}</Gate><span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{filtered.length}/{data.length}</span>
      </div>
      {data.length > 0 ? <div>
        {Object.keys(dismissed).length > 0 && <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8, padding: "8px 14px", background: "rgba(100,116,139,0.06)", borderRadius: 8 }}>
          <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{Object.keys(dismissed).length} item{Object.keys(dismissed).length > 1 ? "s" : ""} handled</span>
          <button onClick={function() { setDismissed({}); }} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: "#3B82F6", fontWeight: 500 }}>Clear all</button>
        </div>}
        <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto", maxHeight: "calc(100vh - 260px)" })}>
        <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
          <thead><tr><th style={Object.assign({}, S.th, { width: 20, padding: "min(10px,var(--row-y,99px)) 0 min(10px,var(--row-y,99px)) 16px" })}></th>{["InventoryID", "SKU", "Description", "Qty", "Vendor", "PO #"].concat(!isGGM ? ["Reorder", "Max", "Lead", "Min", "OnHand", "Avail"] : []).concat(["Price", "Total", "Flag"]).map(function(h) { var isSorted = poSort.col === h; return <th key={h} onClick={function() { setPoSort(isSorted ? { col: h, dir: poSort.dir === "asc" ? "desc" : "asc" } : { col: h, dir: h === "Qty" || h === "Price" || h === "Total" || h === "Avail" || h === "OnHand" || h === "Reorder" || h === "Max" || h === "Lead" || h === "Min" ? "desc" : "asc" }); }} style={Object.assign({}, S.th, { cursor: "pointer", userSelect: "none" })}>{h === "InventoryID" ? "Inv ID" : h}{isSorted ? (poSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>; })}<th style={Object.assign({}, S.th, { width: 175 })}></th></tr></thead>
          <tbody>{filtered.map(function(r, i) { var f = getFlag(r); var isShortRaw = (r.MovementClass || "").toLowerCase().trim() === "short-dating"; var invId = String(r.InventoryID || "").trim(); var isExempt = isShortRaw && !!sdExempt[invId]; var bg = f === "short" ? "rgba(220,38,38,0.04)" : f === "selloff" ? "rgba(217,119,6,0.04)" : "transparent"; var tc = f === "short" ? "#DC2626" : f === "selloff" ? "#D97706" : "var(--text-2,#374151)"; var fmt = function(v) { var n = parseFloat(v); if (isNaN(n)) return v; return n % 1 === 0 ? String(Math.round(n)) : n.toFixed(2); }; var dismissKey = r.SKUNDC + ":" + r.OrderNbr; var isDone = dismissed[dismissKey]; var rowKey = (r.OrderNbr || "") + "::" + String(r.InventoryID || "").trim().toUpperCase(); return <tr key={i} data-rowkey={rowKey} data-po={r.OrderNbr || ""} style={{ background: bg, opacity: isDone ? 0.4 : 1, transition: "opacity 0.15s" }}><td style={Object.assign({}, S.td, { width: 20, padding: "min(8px,var(--row-y,99px)) 0 min(8px,var(--row-y,99px)) 16px" })}>{f ? <button onClick={function() { var u = Object.assign({}, dismissed); if (isDone) { delete u[dismissKey]; } else { u[dismissKey] = true; } setDismissed(u); }} style={{ width: 20, height: 20, borderRadius: 4, border: isDone ? "2px solid #059669" : "2px solid #D1D5DB", background: isDone ? "#059669" : "var(--panel,#FFFFFF)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", transition: "all 0.15s", flexShrink: 0 }}>{isDone && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}</button> : null}</td><td style={Object.assign({}, S.td, { color: tc, minWidth: 90, whiteSpace: "nowrap", fontFamily: "monospace", fontSize: 11 })}>{r.InventoryID || "—"}</td><td style={Object.assign({}, S.td, { color: tc, minWidth: 120, whiteSpace: "nowrap" })}>{r.SKUNDC}</td><td style={Object.assign({}, S.td, { color: tc, minWidth: 180, maxWidth: 350 })}><CopyCell text={r.Description} toast={toast} color={tc} accentColor={cfg.color} /></td><td style={Object.assign({}, S.td, { color: tc })}>{fmt(r.OrderQty)}</td><td style={Object.assign({}, S.td, { color: tc })}>{r.VendorName}</td><td style={Object.assign({}, S.td, { color: tc })}>{r.OrderNbr}</td>{!isGGM && <><td style={Object.assign({}, S.td, { color: tc, textAlign: "right" })}>{fmt(r.ReorderPoint)}</td><td style={Object.assign({}, S.td, { color: tc, textAlign: "right" })}>{fmt(r.MaxQty)}</td><td style={Object.assign({}, S.td, { color: tc, textAlign: "right" })}>{fmt(r.LeadTime)}d</td><td style={Object.assign({}, S.td, { color: tc, textAlign: "right" })}>{fmt(r.MinOrderQty)}</td><td style={Object.assign({}, S.td, { color: tc, textAlign: "right" })}>{fmt(r.OnHandQty)}</td><td style={Object.assign({}, S.td, { color: r.QtyAvailable < 0 ? "#DC2626" : tc, textAlign: "right" })}>{fmt(r.QtyAvailable)}</td></>}<td style={Object.assign({}, S.td, { color: tc, textAlign: "right" })}>${r.Price.toFixed(2)}</td><td style={Object.assign({}, S.td, { color: tc, textAlign: "right" })}>${r.TotalPrice.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td><td style={S.td}>{isExempt ? <span style={S.badge("exempt")}>Exempt</span> : f ? <span style={S.badge(f === "short" ? "danger" : "warning")}>{f === "short" ? "Short" : "Sell-Off"}</span> : "—"}</td><td style={Object.assign({}, S.td, { textAlign: "center", padding: "min(8px,var(--row-y,99px)) 4px" })}><div style={{ display: "flex", gap: 6, justifyContent: "center", alignItems: "center" }}>{isShortRaw ? <button onClick={function() { toggleSdExempt(invId, { desc: r.Description, sku: r.SKUNDC }); }} title={isExempt ? ("Remove short-dating exemption for " + invId + " (" + (isGGM ? "GGM" : "Fuze") + ")") : ("Exempt " + invId + " from short-dating across all " + (isGGM ? "GGM" : "Fuze") + " warehouses")} style={{ background: isExempt ? "#6366F1" : "transparent", border: "1px solid " + (isExempt ? "#6366F1" : "var(--text-faint,#D1D5DB)"), color: isExempt ? "#FFFFFF" : "var(--text-muted,#6B7280)", padding: "2px 8px", borderRadius: 4, fontSize: 10, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" }}>{isExempt ? "SD Exempt ✓" : "SD Exempt"}</button> : null}{f ? <button disabled={!ok || acuRemoveLoading || !r.InventoryID} onClick={function() { removeFromAcumatica([{ orderNbr: r.OrderNbr, inventoryID: String(r.InventoryID || "").trim(), skuNDC: r.SKUNDC }]); }} title={!ok ? "Acumatica credentials required" : !r.InventoryID ? "No Inventory ID for this line — try Re-fetch" : "Remove this line from " + r.OrderNbr + " in Acumatica (PO must be On Hold)"} style={{ background: "transparent", border: "1px solid " + ((!ok || acuRemoveLoading || !r.InventoryID) ? "var(--text-faint,#D1D5DB)" : "#DC2626"), color: (!ok || acuRemoveLoading || !r.InventoryID) ? "#9CA3AF" : "#DC2626", padding: "2px 8px", borderRadius: 4, fontSize: 10, fontWeight: 600, cursor: (!ok || acuRemoveLoading || !r.InventoryID) ? "not-allowed" : "pointer" }}>Remove</button> : null}</div></td></tr>; })}</tbody>
        </table>
      </div></div> : <div style={Object.assign({}, S.card, { textAlign: "center", padding: 48, color: "var(--text-faint,#9CA3AF)" })}>Run fetch first.</div>}
    </div>}

    {subPage === "shipping" && <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{(function() { var keys = Object.keys(vendorGroups); var doneCount = keys.filter(function(k) { return (shipNotes[k] || {}).done; }).length; return doneCount > 0 ? <span style={{ display: "flex", alignItems: "center", gap: 6 }}><span style={{ color: "#059669", fontWeight: 600 }}>{doneCount}/{keys.length} completed</span><span style={{ color: "var(--text-faint,#D1D5DB)" }}>{"·"}</span><span>{keys.length - doneCount} remaining</span></span> : keys.length + " vendors"; })()}</div>
        <Gate ok={ok} prompt={lp} title="Re-fetch" style={Object.assign({}, S.btn(), { padding: 0, width: 36, height: 36, minWidth: 36, display: "inline-flex", alignItems: "center", justifyContent: "center" })} onClick={fetchData} disabled={loading}>{loading ? <Spinner /> : <IconRefresh />}</Gate>
      </div>
      {data.length > 0 && (function() {
        var built = buildProcessablePOs();
        var p = built.processable || [];
        var emailCount = p.filter(function(x) { return x.channel === "Email"; }).length;
        var ediCount = p.filter(function(x) { return x.channel === "TrueCommerce EDI"; }).length;
        var webCount = p.filter(function(x) { return x.channel === "Website Ordering"; }).length;
        var blockedMsgs = [];
        if (built.missingVendor && built.missingVendor.length > 0) blockedMsgs.push(built.missingVendor.length + " missing from Vendor Settings");
        if (built.unlabeledVendors && built.unlabeledVendors.length > 0) blockedMsgs.push(built.unlabeledVendors.length + " unlabeled");
        if (built.missingRef && built.missingRef.length > 0) blockedMsgs.push(built.missingRef.length + " missing Vendor Ref");
        var hasReady = p.length > 0;
        var title = hasReady
          ? "Ready to process " + p.length + " PO" + (p.length === 1 ? "" : "s")
          : (blockedMsgs.length > 0 ? "Nothing ready to process" : "All done");
        var subBits = [];
        if (emailCount > 0) subBits.push(emailCount + " Email");
        if (ediCount > 0) subBits.push(ediCount + " TrueCommerce EDI");
        if (webCount > 0) subBits.push(webCount + " Website Ordering");
        var sub = subBits.join(" · ");
        if (!sub && blockedMsgs.length > 0) sub = blockedMsgs.join(" · ");
        else if (sub && blockedMsgs.length > 0) sub = sub + " · " + blockedMsgs.join(" · ");
        var btnDisabled = !ok || acuProcLoading || !hasReady;
        return <div style={{ background: "var(--panel-2,#F9FAFB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 12, padding: "16px 20px", marginBottom: 16, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 20, flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 200 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 4 }}>{title}</div>
            {sub && <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{sub}</div>}
          </div>
          <button disabled={btnDisabled} onClick={onProcessAllPOsClick} title={!ok ? "Acumatica credentials required" : !hasReady ? "Nothing ready to process" : "Per PO: write Vendor Ref, then for Email vendors release Hold + email; for TrueCommerce EDI / Website Ordering vendors leave on Hold."} style={{ background: btnDisabled ? "var(--text-faint,#D1D5DB)" : "#047857", color: "#FFFFFF", border: "none", padding: "10px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: btnDisabled ? "not-allowed" : "pointer", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 6 }}>{acuProcLoading ? <><Spinner /> Processing...</> : <>{"→"} Process All POs</>}</button>
        </div>;
      })()}
      {data.length > 0 ? <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto" })}>
        <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
          <thead><tr><th style={Object.assign({}, S.th, { width: 24, padding: "min(10px,var(--row-y,99px)) 0 min(10px,var(--row-y,99px)) 16px" })}></th>{[{ k: "vendor", l: "Vendor" }, { k: "po", l: "PO #" }, { k: "total", l: "Total", right: true }, { k: "shipping", l: "Shipping" }, { k: null, l: "Vendor Reference", w: 200 }, { k: null, l: "Price Check", w: 100 }].map(function(h) { var isSorted = shipSort.col === h.k; return <th key={h.l} onClick={h.k ? function() { setShipSort(isSorted ? { col: h.k, dir: shipSort.dir === "asc" ? "desc" : "asc" } : { col: h.k, dir: h.k === "total" ? "desc" : "asc" }); } : undefined} style={Object.assign({}, S.th, h.right ? { textAlign: "right" } : {}, h.w ? { width: h.w } : {}, h.k ? { cursor: "pointer", userSelect: "none" } : {})}>{h.l}{isSorted ? (shipSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>; })}</tr></thead>
          <tbody>{Object.keys(vendorGroups).sort(function(a, b) { var aDone = (shipNotes[a] || {}).done ? 1 : 0; var bDone = (shipNotes[b] || {}).done ? 1 : 0; if (aDone !== bDone) return aDone - bDone; if (shipSort.col) { var pa = a.split(" || "), pb = b.split(" || "); var va, vb; if (shipSort.col === "vendor") { va = pa[0] || ""; vb = pb[0] || ""; return shipSort.dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb); } else if (shipSort.col === "po") { va = pa[1] || ""; vb = pb[1] || ""; return shipSort.dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb); } else if (shipSort.col === "total") { va = vendorTotals[a] || 0; vb = vendorTotals[b] || 0; return shipSort.dir === "desc" ? vb - va : va - vb; } else if (shipSort.col === "shipping") { var ra = SHIP_RULES[pa[0]] || ""; var rb = SHIP_RULES[pb[0]] || ""; var sa = ra ? (evalShip(ra, vendorTotals[a]) === "Free Shipping" ? 1 : 0) : -1; var sb = rb ? (evalShip(rb, vendorTotals[b]) === "Free Shipping" ? 1 : 0) : -1; return shipSort.dir === "desc" ? sb - sa : sa - sb; } } return a.localeCompare(b); }).map(function(key) { var parts = key.split(" || "), v = parts[0], po = parts[1] || ""; var t = vendorTotals[key], rl = SHIP_RULES[v] || "", st = rl ? evalShip(rl, t) : "No Rule", isFree = st === "Free Shipping"; var sn = shipNotes[key] || {}; var vl = getVendorLabel(v); var rows = vendorGroups[key] || []; var checkedCount = rows.filter(function(r) { return priceChecked[key + ":" + r.SKUNDC]; }).length; var isDone = sn.done; return <tr key={key} style={{ opacity: isDone ? 0.5 : 1, background: isDone ? "transparent" : "var(--row-active,rgba(99,102,241,0.045))", transition: "opacity 0.2s, background 0.2s" }}><td style={Object.assign({}, S.td, { width: 24, padding: "min(8px,var(--row-y,99px)) 0 min(8px,var(--row-y,99px)) 16px" })}><button onClick={function() { var updated = Object.assign({}, shipNotes); var willBeDone = !isDone; var next = Object.assign({}, sn, { done: willBeDone }); if (!willBeDone) { next.addedToTracker = false; } updated[key] = next; setShipNotes(updated); persist(data, emailSent, runBy, runTime, updated); }} style={{ width: 24, height: 24, borderRadius: 6, border: isDone ? "2px solid #059669" : "2px solid var(--text-faint,#D1D5DB)", background: isDone ? "#059669" : "var(--panel,#FFFFFF)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", transition: "all 0.15s", flexShrink: 0 }}>{isDone && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}</button></td><td style={Object.assign({}, S.td, { color: "var(--text,#1F2937)", textDecoration: isDone ? "line-through" : "none" })}><div>{v}</div>{vl && <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 10, background: vl === "Truecommerce" ? "var(--tint-blue,#EFF6FF)" : "var(--tint-amber,#FFF7ED)", color: vl === "Truecommerce" ? "#2563EB" : "#C2410C", fontWeight: 600, display: "inline-block", marginTop: 4 }}>{vl}</span>}</td><td style={Object.assign({}, S.td, { color: "var(--text-2,#374151)" })}>{po || <input style={Object.assign({}, S.inp, { padding: "6px 10px" })} placeholder="Paste PO #" value={sn.po || ""} onChange={function(e) { var updated = Object.assign({}, shipNotes); updated[key] = Object.assign({}, sn, { po: e.target.value }); setShipNotes(updated); persist(data, emailSent, runBy, runTime, updated); }} />}</td><td style={Object.assign({}, S.td, { textAlign: "right" })}>${t.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td><td style={S.td}><span style={S.badge(isFree ? "success" : "danger")}>{isFree ? <IconCheck /> : <IconAlert />}{st}</span></td><td style={S.td}><input style={Object.assign({}, S.inp, { padding: "6px 10px" })} placeholder="Paste PO #..." value={sn.notes || ""} onChange={function(e) { var updated = Object.assign({}, shipNotes); updated[key] = Object.assign({}, sn, { notes: e.target.value }); setShipNotes(updated); persist(data, emailSent, runBy, runTime, updated); }} /></td><td style={Object.assign({}, S.td, { textAlign: "center" })}><button onClick={function() { setPriceCheckKey(key); }} style={Object.assign({}, S.btn("ghost"), { padding: "4px 10px", fontSize: 11 })}>{checkedCount === rows.length && rows.length > 0 ? <><IconCheck /> All</> : checkedCount > 0 ? checkedCount + "/" + rows.length : "Review"}</button></td></tr>; })}</tbody>
        </table>
      </div> : <div style={Object.assign({}, S.card, { textAlign: "center", padding: 48, color: "var(--text-faint,#9CA3AF)" })}>Run fetch first.</div>}

      {/* Categorize Vendors Modal — shown when some vendors have no channel set */}
      {acuCategorize && <div onClick={onCategorizeCancel} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
        <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 12, padding: 24, maxWidth: 620, width: "92%", maxHeight: "80vh", overflow: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 8 }}>Set Channel for {acuCategorize.vendors.length} Vendor{acuCategorize.vendors.length > 1 ? "s" : ""}</div>
          <div style={{ fontSize: 13, color: "var(--text-2,#374151)", marginBottom: 16, lineHeight: 1.5 }}>
            These vendors don't have a channel set yet. Pick how Acumatica should handle their POs. Your choices save to Vendor Contacts and will be remembered for future runs.
          </div>
          <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, overflow: "auto", maxHeight: 360, marginBottom: 16 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead><tr style={{ background: "var(--panel-2,#F9FAFB)", position: "sticky", top: 0 }}><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Vendor</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600, width: 220 }}>Channel</th></tr></thead>
              <tbody>{acuCategorize.vendors.map(function(vname) {
                return <tr key={vname} style={{ borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>
                  <td style={{ padding: "min(8px,var(--row-y,99px)) 12px", color: "var(--text,#1F2937)" }}>{vname}</td>
                  <td style={{ padding: "min(8px,var(--row-y,99px)) 12px" }}>
                    <select className="morph-select" value={acuCategorize.pending[vname] || ""} onChange={function(ev) { var p = Object.assign({}, acuCategorize.pending); p[vname] = ev.target.value; setAcuCategorize(Object.assign({}, acuCategorize, { pending: p })); }} style={{ padding: "5px 8px", fontSize: 12, width: "100%", borderRadius: 6, border: "1px solid #D1D5DB" }}>
                      <option value="">— select —</option>
                      <option value="Email">Email</option>
                      <option value="TrueCommerce EDI">TrueCommerce EDI</option>
                      <option value="Website Ordering">Website Ordering</option>
                    </select>
                  </td>
                </tr>;
              })}</tbody>
            </table>
          </div>
          <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
            <button onClick={onCategorizeCancel} style={S.btn("ghost")}>Cancel</button>
            <button onClick={onCategorizeConfirm} style={Object.assign({}, S.btn(), { background: "#047857", borderColor: "#047857" })}>Save &amp; Continue</button>
          </div>
        </div>
      </div>}

      {/* Process All POs — Skip Missing-VR Confirmation Modal */}
      {acuSkipConfirm && (function() {
        var ready = acuSkipConfirm.processable || [];
        var missing = acuSkipConfirm.missingRef || [];
        var missPreview = missing.slice(0, 5).map(function(m) { return m.vendorName + " (" + m.orderNbr + ")"; });
        var missMore = missing.length > 5 ? missing.length - 5 : 0;
        return <div onClick={function() { setAcuSkipConfirm(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
          <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 12, padding: 24, maxWidth: 520, width: "94%", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 12 }}>Process {ready.length} of {ready.length + missing.length} POs?</div>
            <div style={{ fontSize: 13, color: "var(--text-2,#374151)", marginBottom: 16, lineHeight: 1.55 }}>
              <strong style={{ color: "#047857" }}>{ready.length}</strong> {ready.length === 1 ? "PO has" : "POs have"} a Vendor Ref and will be processed now.
              <br /><strong style={{ color: "var(--text-muted,#6B7280)" }}>{missing.length}</strong> {missing.length === 1 ? "PO is" : "POs are"} missing a Vendor Ref and will be skipped {"—"} you can fill them in and re-run later.
            </div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 16, padding: "8px 12px", background: "var(--panel-2,#F9FAFB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>Skipping:</div>
              {missPreview.map(function(s, i) { return <div key={i} style={{ fontFamily: "monospace" }}>{"· " + s}</div>; })}
              {missMore > 0 && <div style={{ marginTop: 4, fontStyle: "italic" }}>+ {missMore} more</div>}
            </div>
            <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
              <button onClick={function() { setAcuSkipConfirm(null); }} style={S.btn("ghost")}>Cancel</button>
              <button onClick={function() {
                var p = ready;
                setAcuSkipConfirm(null);
                if (p.length >= 5) setAcuProcConfirm(true);
                else processAllPOs(p);
              }} style={Object.assign({}, S.btn(), { background: "#047857", borderColor: "#047857" })}>Process {ready.length} {ready.length === 1 ? "PO" : "POs"}</button>
            </div>
          </div>
        </div>;
      })()}

      {/* Process All POs — Confirmation Modal (only shown for 5+ POs) */}
      {acuProcConfirm && (function() {
        var built = buildProcessablePOs();
        var p = built.processable;
        var emailCount = p.filter(function(x) { return x.channel === "Email"; }).length;
        var holdCount = p.length - emailCount;
        return <div onClick={function() { setAcuProcConfirm(false); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
          <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 12, padding: 24, maxWidth: 720, width: "94%", maxHeight: "80vh", overflow: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 8 }}>Confirm Process All POs</div>
            <div style={{ fontSize: 13, color: "var(--text-2,#374151)", marginBottom: 16, lineHeight: 1.5 }}>
              About to process <strong>{p.length} POs</strong>: {emailCount} will be released and emailed; {holdCount} will get Vendor Ref written but stay On Hold (TrueCommerce EDI / Website Ordering). <strong>Email is irreversible</strong> — sent emails cannot be unsent.
            </div>
            <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, maxHeight: 320, overflow: "auto", marginBottom: 16 }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead><tr style={{ background: "var(--panel-2,#F9FAFB)", position: "sticky", top: 0 }}><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Vendor</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>PO #</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Vendor Ref</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "center", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Channel</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "center", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Action</th></tr></thead>
                <tbody>{p.map(function(row, i) {
                  var actionText, actionColor;
                  if (row.channel === "Email") { actionText = "Release + Email"; actionColor = "#059669"; }
                  else if (row.channel === "TrueCommerce EDI") { actionText = "Release + Send to EDI"; actionColor = "#2563EB"; }
                  else { actionText = "Vendor Ref only"; actionColor = "#C2410C"; }
                  return <tr key={i} style={{ borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: "var(--text,#1F2937)" }}>{row.vendorName}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{row.orderNbr}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{row.vendorRef}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", textAlign: "center", color: "var(--text-muted,#6B7280)", fontSize: 11 }}>{row.channel}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", textAlign: "center", color: actionColor, fontWeight: 600 }}>{actionText}</td></tr>;
                })}</tbody>
              </table>
            </div>
            <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
              <button onClick={function() { setAcuProcConfirm(false); }} style={S.btn("ghost")}>Cancel</button>
              <button onClick={function() { processAllPOs(p); }} style={Object.assign({}, S.btn(), { background: "#047857", borderColor: "#047857" })}>Yes, Process {p.length} POs</button>
            </div>
          </div>
        </div>;
      })()}

      {/* Process All POs — Results Modal */}
      {acuProcResult && (function() {
        var r = acuProcResult.resp || {};
        var s = r.summary || {};
        var rs = Array.isArray(r.results) ? r.results : [];
        return <div onClick={function() { setAcuProcResult(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
          <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 12, padding: 24, maxWidth: 760, width: "94%", maxHeight: "85vh", overflow: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)" }}>Process Results</div>
              <button onClick={function() { setAcuProcResult(null); }} style={{ background: "none", border: "none", fontSize: 22, cursor: "pointer", color: "var(--text-muted,#6B7280)" }}>{"×"}</button>
            </div>
            <div style={{ display: "flex", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
              <div style={{ padding: "8px 14px", background: "var(--tint-green,#ECFDF5)", color: "#059669", borderRadius: 8, fontSize: 12, fontWeight: 600 }}>{s.successCount || 0} succeeded</div>
              {s.emailedCount > 0 && <div style={{ padding: "8px 14px", background: "var(--tint-blue,#EFF6FF)", color: "#2563EB", borderRadius: 8, fontSize: 12, fontWeight: 600 }}>{s.emailedCount} emailed</div>}
              {s.ediSentCount > 0 && <div style={{ padding: "8px 14px", background: "var(--tint-blue,#EFF6FF)", color: "#2563EB", borderRadius: 8, fontSize: 12, fontWeight: 600 }}>{s.ediSentCount} sent to EDI</div>}
              {s.vendorRefOnlyCount > 0 && <div style={{ padding: "8px 14px", background: "var(--tint-amber,#FFF7ED)", color: "#C2410C", borderRadius: 8, fontSize: 12, fontWeight: 600 }}>{s.vendorRefOnlyCount} vendor-ref only</div>}
              {s.ediFailedCount > 0 && <div style={{ padding: "8px 14px", background: "var(--tint-red,#FEF2F2)", color: "#DC2626", borderRadius: 8, fontSize: 12, fontWeight: 600 }}>{s.ediFailedCount} EDI failed</div>}
              {s.failedCount > 0 && <div style={{ padding: "8px 14px", background: "var(--tint-red,#FEF2F2)", color: "#DC2626", borderRadius: 8, fontSize: 12, fontWeight: 600 }}>{s.failedCount} failed</div>}
              {(r.pkgWarnings && r.pkgWarnings.length > 0) && <div style={{ padding: "8px 14px", background: "var(--tint-amber,#FFFBEB)", color: "var(--warn-text,#B45309)", border: "1px solid #FCD34D", borderRadius: 8, fontSize: 12, fontWeight: 700 }}>{"⚠ " + r.pkgWarnings.length + " pack size unknown"}</div>}
            </div>
            {(r.pkgWarnings && r.pkgWarnings.length > 0) && <div style={{ background: "var(--tint-amber,#FFFBEB)", border: "1px solid #FCD34D", borderRadius: 8, padding: "12px 14px", marginBottom: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "var(--warn-text,#92400E)", marginBottom: 6 }}>{"⚠ Pack size couldn't be determined — wrote 1 as a placeholder"}</div>
              <div style={{ fontSize: 12, color: "var(--warn-text,#92400E)", marginBottom: 8 }}>These lines went to the tracker with a pack size of <strong>1</strong> because no pack size was found in <em>PURCH - Pack Size Reference</em> by Inventory ID or NDC, and the UOM has no number. Set BOHPKSIZE on these items in Acumatica, then fix the tracker row(s).</div>
              <div style={{ overflow: "auto", maxHeight: "22vh", border: "1px solid #FDE68A", borderRadius: 6 }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
                  <thead><tr style={{ background: "var(--tint-amber,#FEF3C7)", position: "sticky", top: 0 }}>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "left", color: "var(--warn-text,#92400E)", fontWeight: 700 }}>PO #</th>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "left", color: "var(--warn-text,#92400E)", fontWeight: 700 }}>Inventory ID</th>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "left", color: "var(--warn-text,#92400E)", fontWeight: 700 }}>Description</th>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "left", color: "var(--warn-text,#92400E)", fontWeight: 700 }}>UOM</th>
                  </tr></thead>
                  <tbody>{r.pkgWarnings.map(function(w, wi) {
                    return <tr key={wi} style={{ borderTop: "1px solid #FDE68A" }}>
                      <td style={{ padding: "5px 10px", color: "var(--warn-text,#78350F)", fontFamily: "monospace" }}>{w.po || w.orderNbr || "—"}</td>
                      <td style={{ padding: "5px 10px", color: "var(--warn-text,#78350F)", fontFamily: "monospace" }}>{w.inventoryId || "—"}</td>
                      <td style={{ padding: "5px 10px", color: "var(--warn-text,#78350F)" }}>{w.description || "—"}</td>
                      <td style={{ padding: "5px 10px", color: "var(--warn-text,#78350F)" }}>{w.uom || "—"}</td>
                    </tr>;
                  })}</tbody>
                </table>
              </div>
            </div>}
            <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, overflow: "auto", maxHeight: "55vh" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead><tr style={{ background: "var(--panel-2,#F9FAFB)", position: "sticky", top: 0 }}><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>PO #</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Vendor Ref</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Channel</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Result</th><th style={{ padding: "min(8px,var(--row-y,99px)) 12px", textAlign: "left", borderBottom: "1px solid var(--border,#E5E7EB)", color: "var(--text-muted,#6B7280)", fontWeight: 600 }}>Tracker</th></tr></thead>
                <tbody>{rs.map(function(row, i) {
                  var resultText, resultColor;
                  if (row.ok && row.emailed) { resultText = "✓ Released + Emailed"; resultColor = "#059669"; }
                  else if (row.ok && row.ediSent) { resultText = "✓ Released + Sent to EDI"; resultColor = "#059669"; }
                  else if (row.ok && row.pendingEdiSend && !row.ediSent) { resultText = "⚠ Released but EDI failed: " + (row.ediError || "unknown"); resultColor = "#DC2626"; }
                  else if (row.ok && row.emailSkipped && row.channel === "Website Ordering") { resultText = "✓ Vendor Ref written (still On Hold)"; resultColor = "#059669"; }
                  else if (row.ok && row.emailError) { resultText = "⚠ Released but email failed"; resultColor = "#D97706"; }
                  else if (row.stage === "status-check") { resultText = "✗ Skipped: " + (row.currentStatus || "not on hold"); resultColor = "#DC2626"; }
                  else if (row.stage === "read-po") { resultText = "✗ PO not found"; resultColor = "#DC2626"; }
                  else { resultText = "✗ " + (row.error || row.stage || "unknown error"); resultColor = "#DC2626"; }
                  var ts = (acuProcResult.trackerStatus || {})[String(row.orderNbr || "").trim()];
                  var tOutcome = acuProcResult.trackerOutcome;
                  var trackerText = "", trackerColor = "#9CA3AF", trackerLoading = false;
                  if (!row.ok) { trackerText = "—"; }
                  else if (tOutcome === "read-failed") { trackerText = "⚠ not written (read failed)"; trackerColor = "#DC2626"; }
                  else if (!ts) { trackerLoading = true; }  // released OK, tracker add still in progress → spinner
                  else if (tOutcome === "failed") { trackerText = "⚠ add failed"; trackerColor = "#DC2626"; }
                  else if (ts.added > 0 && ts.skipped > 0) { trackerText = "✓ " + ts.added + " added, " + ts.skipped + " already there"; trackerColor = "#059669"; }
                  else if (ts.added > 0) { trackerText = "✓ " + ts.added + " added"; trackerColor = "#059669"; }
                  else if (ts.skipped > 0) { trackerText = "✓ already on tracker"; trackerColor = "#059669"; }
                  else { trackerText = "—"; }
                  var pkgUnknownN = ts && ts.pkgUnknown ? ts.pkgUnknown : 0;
                  return <tr key={i} style={{ borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: "var(--text,#1F2937)", fontFamily: "monospace" }}>{row.orderNbr}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{row.requestedVendorRef || ""}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: "var(--text-muted,#6B7280)", fontSize: 11 }}>{row.channel || ""}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: resultColor, fontWeight: 600 }}>{resultText}{row.emailError && row.emailError.errorDetails ? <div style={{ fontSize: 10, color: "var(--text-faint,#9CA3AF)", fontWeight: 400, marginTop: 2 }}>{row.emailError.errorDetails.map(function(e) { return e.message; }).join("; ")}</div> : null}</td><td style={{ padding: "min(6px,var(--row-y,99px)) 12px", color: trackerColor, fontWeight: 600, fontSize: 11 }}>{trackerLoading ? <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text-muted,#6B7280)", fontWeight: 400 }}><span style={{ width: 12, height: 12, border: "2px solid #0891B2", borderTopColor: "transparent", borderRadius: "50%", display: "inline-block", animation: "spin 0.7s linear infinite" }} /> adding…</span> : trackerText}{pkgUnknownN > 0 ? <div style={{ fontSize: 10, color: "var(--warn-text,#B45309)", fontWeight: 700, marginTop: 2 }}>{"⚠ " + pkgUnknownN + " pack size unknown (wrote 1)"}</div> : null}</td></tr>;
                })}</tbody>
              </table>
            </div>
            {(s.ediSentCount > 0 || s.ediFailedCount > 0) && <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap", padding: "12px 14px", background: "var(--tint-blue,#EFF6FF)", border: "1px solid #BFDBFE", borderRadius: 8, marginTop: 16 }}>
              <div style={{ fontSize: 12.5, color: "#1E3A8A" }}>{s.ediSentCount > 0 ? (s.ediSentCount + " PO" + (s.ediSentCount === 1 ? "" : "s") + " sent to TrueCommerce EDI.") : "EDI send was attempted."} Open the portal to confirm the transmission.</div>
              <a href="https://foundry.truecommerce.com/core/Default.html" target="_blank" rel="noopener noreferrer" style={{ textDecoration: "none", background: "#2563EB", color: "#fff", padding: "8px 14px", borderRadius: 8, fontSize: 12.5, fontWeight: 600, whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 6 }}>Open TrueCommerce EDI {"↗"}</a>
            </div>}
            <div style={{ marginTop: 16, textAlign: "right" }}>
              <button onClick={function() { setAcuProcResult(null); }} style={S.btn()}>Close</button>
            </div>
          </div>
        </div>;
      })()}
    </div>}

    {/* Price Check Modal */}
    {priceCheckKey && (function() {
      var parts = priceCheckKey.split(" || ");
      var vendorName = parts[0], poNum = parts[1] || "";
      var rows = vendorGroups[priceCheckKey] || [];
      var sortedRows = rows;
      if (pcSort) {
        var withIdx = rows.map(function(r, i) { return { r: r, i: i }; });
        withIdx.sort(function(a, b) {
          var ra = a.r, rb = b.r;
          var av, bv;
          if (pcSort.col === "sku") { av = String(ra.SKUNDC || ""); bv = String(rb.SKUNDC || ""); return pcSort.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv); }
          if (pcSort.col === "desc") { av = String(ra.Description || ""); bv = String(rb.Description || ""); return pcSort.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv); }
          if (pcSort.col === "qty") { av = ra.OrderQty || 0; bv = rb.OrderQty || 0; return pcSort.dir === "desc" ? bv - av : av - bv; }
          if (pcSort.col === "unit") { av = ra.Price || 0; bv = rb.Price || 0; return pcSort.dir === "desc" ? bv - av : av - bv; }
          if (pcSort.col === "total") { av = ra.TotalPrice || 0; bv = rb.TotalPrice || 0; return pcSort.dir === "desc" ? bv - av : av - bv; }
          if (pcSort.col === "reported") {
            var ka = priceCheckKey + ":" + ra.SKUNDC, kb = priceCheckKey + ":" + rb.SKUNDC;
            av = parseFloat(String(pcReported[ka] || "").replace(/[$,]/g, "")); bv = parseFloat(String(pcReported[kb] || "").replace(/[$,]/g, ""));
            if (isNaN(av) && isNaN(bv)) return a.i - b.i;
            if (isNaN(av)) return 1;
            if (isNaN(bv)) return -1;
            return pcSort.dir === "desc" ? bv - av : av - bv;
          }
          if (pcSort.col === "reportedUnit") {
            var ka2 = priceCheckKey + ":" + ra.SKUNDC, kb2 = priceCheckKey + ":" + rb.SKUNDC;
            var rn_a = parseFloat(String(pcReported[ka2] || "").replace(/[$,]/g, "")), rn_b = parseFloat(String(pcReported[kb2] || "").replace(/[$,]/g, ""));
            av = !isNaN(rn_a) && ra.OrderQty > 0 ? rn_a / ra.OrderQty : null;
            bv = !isNaN(rn_b) && rb.OrderQty > 0 ? rn_b / rb.OrderQty : null;
            if (av == null && bv == null) return a.i - b.i;
            if (av == null) return 1;
            if (bv == null) return -1;
            return pcSort.dir === "desc" ? bv - av : av - bv;
          }
          return a.i - b.i;
        });
        sortedRows = withIdx.map(function(x) { return x.r; });
      }
      var total = rows.reduce(function(s, r) { return s + (r.TotalPrice || 0); }, 0);
      var allChecked = rows.length > 0 && rows.every(function(r) { return priceChecked[priceCheckKey + ":" + r.SKUNDC]; });
      var checkedCount = rows.filter(function(r) { return priceChecked[priceCheckKey + ":" + r.SKUNDC]; }).length;
      var uncheckedItems = rows.filter(function(r) { return !priceChecked[priceCheckKey + ":" + r.SKUNDC]; });
      return <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.35)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }} onClick={function(e) { if (e.target === e.currentTarget) setPriceCheckKey(null); }}>
        <div style={{ background: "var(--panel,#FFFFFF)", borderRadius: 20, maxWidth: 1100, width: "100%", maxHeight: "85vh", display: "flex", flexDirection: "column", boxShadow: "0 25px 60px rgba(0,0,0,0.12), 0 0 0 1px rgba(0,0,0,0.04)" }}>
          {/* Header */}
          <div style={{ padding: "24px 32px 20px", borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between" }}>
              <div>
                <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", letterSpacing: "-0.01em" }}>Price Check</div>
                <div style={{ fontSize: 14, color: "var(--text-2,#4B5563)", marginTop: 4 }}>{vendorName}{poNum && <span style={{ color: "var(--text-faint,#9CA3AF)" }}> · {poNum}</span>}</div>
              </div>
              <button onClick={function() { setPriceCheckKey(null); }} style={{ background: "var(--panel-2,#F9FAFB)", border: "none", cursor: "pointer", fontSize: 16, color: "var(--text-muted,#6B7280)", width: 32, height: 32, borderRadius: 8, display: "flex", alignItems: "center", justifyContent: "center" }}>{"×"}</button>
            </div>
            <div style={{ display: "flex", gap: 16, marginTop: 16, alignItems: "center" }}>
              <div style={{ display: "flex", gap: 24, fontSize: 13 }}>
                <div><span style={{ color: "var(--text-muted,#6B7280)" }}>Items</span> <span style={{ fontWeight: 600, color: "var(--text,#1F2937)" }}>{rows.length}</span></div>
                <div><span style={{ color: "var(--text-muted,#6B7280)" }}>Total</span> <span style={{ fontWeight: 600, color: "var(--text,#1F2937)" }}>${total.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span></div>
                <div><span style={{ color: "var(--text-muted,#6B7280)" }}>Verified</span> <span style={{ fontWeight: 600, color: allChecked ? "#059669" : checkedCount > 0 ? "#D97706" : "var(--text-muted,#6B7280)" }}>{checkedCount}/{rows.length}</span></div>
              </div>
              <div style={{ flex: 1 }} />
              <button onClick={function() { var updated = Object.assign({}, priceChecked); rows.forEach(function(r) { updated[priceCheckKey + ":" + r.SKUNDC] = !allChecked; }); setPriceChecked(updated); }} style={Object.assign({}, S.btn(allChecked ? "ghost" : "default"), { padding: "8px 16px", fontSize: 12 })}>{allChecked ? "Uncheck All" : "Check All"}</button>
            </div>
            {/* Progress bar */}
            <div style={{ marginTop: 12, height: 3, background: "var(--chip,#F3F4F6)", borderRadius: 2, overflow: "hidden" }}>
              <div style={{ height: "100%", width: rows.length > 0 ? (checkedCount / rows.length * 100) + "%" : "0%", background: allChecked ? "#059669" : "#D97706", borderRadius: 2, transition: "width 0.3s ease" }} />
            </div>
          </div>
          {/* Column headers */}
          {(function() {
            function hdr(col, label, opts) {
              opts = opts || {};
              var isSorted = pcSort && pcSort.col === col;
              var arrow = isSorted ? (pcSort.dir === "desc" ? " ▾" : " ▴") : "";
              return <div onClick={function() { setPcSort(isSorted ? (pcSort.dir === "desc" ? { col: col, dir: "asc" } : null) : { col: col, dir: "desc" }); }} style={Object.assign({ cursor: "pointer", userSelect: "none", color: isSorted ? "var(--text-2,#374151)" : "#9CA3AF" }, opts)}>{label}{arrow}</div>;
            }
            return <div style={{ display: "flex", alignItems: "center", gap: 14, padding: "10px 32px", background: "var(--panel-2,#F9FAFB)", borderBottom: "1px solid var(--border-soft,#F3F4F6)", fontSize: 10, fontWeight: 500, color: "var(--text-faint,#9CA3AF)", textTransform: "uppercase", letterSpacing: "0.5px" }}>
              <div style={{ width: 22 }}></div>
              {hdr("sku", "SKU", { minWidth: 110 })}
              {hdr("desc", "Description", { flex: 1 })}
              {hdr("qty", "Qty", { textAlign: "right", minWidth: 40 })}
              {hdr("unit", "Unit Price", { textAlign: "right", minWidth: 75 })}
              {hdr("total", "Total", { textAlign: "right", minWidth: 95 })}
              <div style={{ width: 1, height: 14, background: "var(--border,#E5E7EB)", margin: "0 4px" }}></div>
              {hdr("reported", "Reported", { textAlign: "right", minWidth: 90 })}
              {hdr("reportedUnit", "Unit Cost", { textAlign: "right", minWidth: 75 })}
            </div>;
          })()}
          {/* Item list */}
          <div style={{ overflow: "auto", flex: 1, padding: "4px 16px" }}>
            {sortedRows.map(function(r, i) {
              var ck = priceChecked[priceCheckKey + ":" + r.SKUNDC] || false;
              var rKey = priceCheckKey + ":" + r.SKUNDC;
              var reported = pcReported[rKey] || "";
              var reportedNum = parseFloat(String(reported).replace(/[$,]/g, ""));
              var reportedUnit = !isNaN(reportedNum) && r.OrderQty > 0 ? reportedNum / r.OrderQty : null;
              return <div key={i} style={{ display: "flex", alignItems: "center", gap: 14, padding: "12px 16px", margin: "2px 0", borderRadius: 10, cursor: "pointer", transition: "all 0.15s", background: ck ? "rgba(5,150,105,0.04)" : "transparent", border: ck ? "1px solid rgba(5,150,105,0.12)" : "1px solid transparent" }}>
                <div onClick={function() { var updated = Object.assign({}, priceChecked); updated[rKey] = !ck; setPriceChecked(updated); }} style={{ width: 22, height: 22, borderRadius: 6, border: ck ? "2px solid #059669" : "2px solid #D1D5DB", background: ck ? "#059669" : "var(--panel,#FFFFFF)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, transition: "all 0.15s", cursor: "pointer" }}>
                  {ck && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}
                </div>
                <div style={{ minWidth: 110, fontFamily: "monospace", fontSize: 12, color: ck ? "#059669" : "var(--text-2,#374151)", fontWeight: 500 }}>{r.SKUNDC}</div>
                <div onClick={function() { var updated = Object.assign({}, priceChecked); updated[rKey] = !ck; setPriceChecked(updated); }} style={{ flex: 1, fontSize: 13, color: ck ? "#059669" : "var(--text-2,#374151)", lineHeight: 1.4, cursor: "pointer" }}>{r.Description}</div>
                <div style={{ textAlign: "right", minWidth: 40, fontSize: 13, color: ck ? "#059669" : "var(--text-muted,#6B7280)" }}>{r.OrderQty}</div>
                <div style={{ textAlign: "right", minWidth: 75, fontSize: 13, color: ck ? "#059669" : "var(--text-2,#374151)" }}>${r.Price.toFixed(2)}</div>
                <div style={{ textAlign: "right", minWidth: 95, fontSize: 13, fontWeight: 600, color: ck ? "#059669" : "var(--text,#1F2937)" }}>${r.TotalPrice.toLocaleString(undefined, { minimumFractionDigits: 2 })}</div>
                <div style={{ width: 1, height: 28, background: "var(--chip,#F3F4F6)", margin: "0 4px", flexShrink: 0 }}></div>
                <div style={{ minWidth: 90 }} onClick={function(e) { e.stopPropagation(); }}>
                  <input value={reported} onChange={function(e) { var u = Object.assign({}, pcReported); u[rKey] = e.target.value; setPcReported(u); }} placeholder="$0.00" style={{ width: 85, padding: "5px 8px", borderRadius: 6, border: "1px solid var(--border,#E5E7EB)", fontSize: 12, textAlign: "right", outline: "none", background: reported ? "var(--panel,#FFFFFF)" : "var(--panel-2,#F9FAFB)", color: "var(--text-2,#374151)" }} />
                </div>
                <div style={{ textAlign: "right", minWidth: 85, fontSize: 12, fontWeight: 600, color: reportedUnit !== null ? (Math.abs(reportedUnit - r.Price) < 0.01 ? "#059669" : "#DC2626") : "#9CA3AF", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 4 }}>
                  {reportedUnit !== null ? <>{Math.abs(reportedUnit - r.Price) < 0.01 ? <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#059669" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg> : <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#DC2626" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>}{"$" + reportedUnit.toFixed(4)}</> : "—"}
                </div>
              </div>;
            })}
          </div>
          {/* Footer */}
          {uncheckedItems.length > 0 && uncheckedItems.length < rows.length && <div style={{ padding: "14px 32px", borderTop: "1px solid var(--border-soft,#F3F4F6)", background: "rgba(245,158,11,0.04)", fontSize: 12, color: "#D97706", lineHeight: 1.5 }}>
            <strong>{uncheckedItems.length} item{uncheckedItems.length > 1 ? "s" : ""} remaining:</strong> {uncheckedItems.map(function(r) { return r.SKUNDC; }).join(", ")}
          </div>}
          {allChecked && <div style={{ padding: "16px 32px", borderTop: "1px solid var(--border-soft,#F3F4F6)", background: "rgba(5,150,105,0.04)", fontSize: 14, color: "#059669", fontWeight: 600, display: "flex", alignItems: "center", gap: 8 }}>
            <IconCheck /> All prices verified
          </div>}
        </div>
      </div>;
    })()}

    {subPage === "email" && <div>
      {emailBlocked && <div style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 10, padding: "14px 20px", marginBottom: 16, display: "flex", alignItems: "center", gap: 10 }}><IconAlert /><span style={{ fontSize: 13, color: "#DC2626" }}><strong>{flagCount} flagged item{flagCount > 1 ? "s" : ""}</strong>{flags.s.length > 0 ? " (" + flags.s.length + " short-dating)" : ""}{flags.so.length > 0 ? " (" + flags.so.length + " sell-off)" : ""} must be removed from the PO before sending.</span></div>}
      {emailSent && <div style={{ background: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.3)", borderRadius: 10, padding: "14px 20px", marginBottom: 16, display: "flex", alignItems: "center", gap: 10 }}><IconCheck /><span style={{ fontSize: 13, color: "#059669" }}><strong>Draft created!</strong></span></div>}
      <div style={S.card}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, width: 60, paddingTop: 8 }}>To:</span>
            {editingField === "to" ? <>
              <input value={emailTo} onChange={function(e) { setEmailTo(e.target.value); }} autoFocus onBlur={function() { persistEmailOverride({ to: emailTo }); setEditingField(null); }} onKeyDown={function(e) { if (e.key === "Enter") { persistEmailOverride({ to: emailTo }); setEditingField(null); } if (e.key === "Escape") setEditingField(null); }} placeholder="recipient@example.com, recipient2@example.com" style={Object.assign({}, S.inp, { padding: "6px 10px", fontSize: 13, flex: 1 })} />
            </> : <>
              <span style={{ fontSize: 13, color: "var(--text-2,#374151)", flex: 1, paddingTop: 7, wordBreak: "break-all" }}>{emailTo || <span style={{ color: "var(--text-faint,#9CA3AF)" }}>No recipients set</span>}</span>
              <button onClick={function() { setEditingField("to"); }} title="Edit recipients" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 14, padding: 4, alignSelf: "center" }}>{"✎"}</button>
            </>}
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, width: 60, paddingTop: 8 }}>Cc:</span>
            {editingField === "cc" ? <>
              <input value={emailCc} onChange={function(e) { setEmailCc(e.target.value); }} autoFocus onBlur={function() { persistEmailOverride({ cc: emailCc }); setEditingField(null); }} onKeyDown={function(e) { if (e.key === "Enter") { persistEmailOverride({ cc: emailCc }); setEditingField(null); } if (e.key === "Escape") setEditingField(null); }} placeholder="cc@example.com, cc2@example.com" style={Object.assign({}, S.inp, { padding: "6px 10px", fontSize: 13, flex: 1 })} />
            </> : <>
              <span style={{ fontSize: 13, color: "var(--text-2,#374151)", flex: 1, paddingTop: 7, wordBreak: "break-all" }}>{emailCc || <span style={{ color: "var(--text-faint,#9CA3AF)" }}>No Cc</span>}</span>
              <button onClick={function() { setEditingField("cc"); }} title="Edit Cc" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 14, padding: 4, alignSelf: "center" }}>{"✎"}</button>
            </>}
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, width: 60, paddingTop: 8 }}>Subject:</span>
            {editingField === "subject" ? <>
              <input value={emailSubject || cfg.subjectFn(todayStr)} onChange={function(e) { setEmailSubject(e.target.value); }} autoFocus onBlur={function() { persistEmailOverride({ subject: emailSubject }); setEditingField(null); }} onKeyDown={function(e) { if (e.key === "Enter") { persistEmailOverride({ subject: emailSubject }); setEditingField(null); } if (e.key === "Escape") setEditingField(null); }} placeholder={cfg.subjectFn(todayStr)} style={Object.assign({}, S.inp, { padding: "6px 10px", fontSize: 13, flex: 1, fontWeight: 600 })} />
            </> : <>
              <span style={{ fontSize: 13, color: "var(--text,#1F2937)", fontWeight: 600, flex: 1, paddingTop: 7 }}>{fillTemplate(emailSubject) || cfg.subjectFn(todayStr)}</span>
              <button onClick={function() { setEditingField("subject"); }} title="Edit subject" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 14, padding: 4, alignSelf: "center" }}>{"✎"}</button>
            </>}
          </div>
          <div style={{ borderTop: "1px solid var(--border,#E5E7EB)", paddingTop: 16, marginTop: 4 }}>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
              {editingField === "body" ? <button onClick={function() { persistEmailOverride({ body: emailBody }); setEditingField(null); }} style={Object.assign({}, S.btn(), { padding: "4px 12px", fontSize: 11 })}>Save</button> : <button onClick={function() { setEditingField("body"); }} title="Edit body" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 14, padding: 4 }}>{"✎"}</button>}
            </div>
            {editingField === "body" ? <textarea value={emailBody} onChange={function(e) { setEmailBody(e.target.value); }} autoFocus rows={6} style={Object.assign({}, S.inp, { padding: "10px 12px", fontSize: 13, lineHeight: 1.6, color: "var(--text-2,#374151)", width: "100%", resize: "vertical", fontFamily: "'Varela Round', sans-serif" })} /> : <div style={{ fontSize: 13, color: "var(--text-2,#374151)", lineHeight: 1.7, whiteSpace: "pre-wrap", padding: "8px 0" }}>{fillTemplate(emailBody)}</div>}
            <div style={{ color: "var(--text-faint,#9CA3AF)", fontSize: 11, fontStyle: "italic", marginTop: 6 }}>{"Your Vetcove Gmail signature will be appended automatically · Use {date}, {weekday}, or {fulldate} as placeholders"}</div>
          </div>
        </div>
        <div style={{ marginTop: 20, borderTop: "1px solid var(--border,#E5E7EB)", paddingTop: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, textTransform: "uppercase" }}>Attachments ({(function() { var sel = emailSelected || {}; var count = poGroups.filter(function(g) { return emailSelected === null || sel[g.key] !== false; }).length; return count; })()}/{poGroups.length})</div>
            <button onClick={function() { var allSelected = emailSelected === null || poGroups.every(function(g) { return emailSelected[g.key] !== false; }); var updated = {}; poGroups.forEach(function(g) { updated[g.key] = allSelected ? false : true; }); setEmailSelected(allSelected ? updated : null); }} style={Object.assign({}, S.btn("ghost"), { padding: "4px 12px", fontSize: 11 })}>{emailSelected === null || poGroups.every(function(g) { return emailSelected[g.key] !== false; }) ? "Deselect All" : "Select All"}</button>
          </div>
          {poGroups.map(function(g) { var count = data.filter(function(r) { return r.VendorName === g.vendor && String(r.OrderNbr || "").trim() === g.orderNbr; }).length; var isChecked = emailSelected === null || emailSelected[g.key] !== false; return <div key={g.key} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", background: isChecked ? "var(--panel-2,#F8F9FB)" : "transparent", borderRadius: 8, marginBottom: 4, border: isChecked ? "1px solid var(--border,#E5E7EB)" : "1px solid transparent", transition: "all 0.15s", opacity: isChecked ? 1 : 0.5 }}>
            <div onClick={function() { var updated = Object.assign({}, emailSelected || {}); if (emailSelected === null) { poGroups.forEach(function(gg) { updated[gg.key] = true; }); } updated[g.key] = !isChecked; setEmailSelected(updated); }} style={{ width: 18, height: 18, borderRadius: 4, border: isChecked ? "2px solid " + cfg.color : "2px solid var(--text-faint,#D1D5DB)", background: isChecked ? cfg.color : "var(--input,#FFFFFF)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, transition: "all 0.15s", cursor: "pointer" }}>
              {isChecked && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}
            </div>
            <span onClick={function(e) { e.stopPropagation(); try { var XLSX = require("xlsx"); var xlsCols = isGGM ? ["Inventory ID", "SKU", "Description", "Qty", "Vendor", "UOM", "Price", "Total"] : ["Inventory ID", "SKU", "Description", "Qty", "Vendor", "PO #", "Reorder", "Max", "Lead", "Min", "On Hand", "Avail", "UOM", "Price", "Total"]; var rows = data.filter(function(r) { return r.VendorName === g.vendor && String(r.OrderNbr || "").trim() === g.orderNbr; }).map(function(r) { return isGGM ? [r.InventoryID, r.SKUNDC, r.Description, r.OrderQty, r.VendorName, r.UOM, r.Price, r.TotalPrice] : [r.InventoryID, r.SKUNDC, r.Description, r.OrderQty, r.VendorName, r.OrderNbr, r.ReorderPoint, r.MaxQty, r.LeadTime, r.MinOrderQty, r.OnHandQty, r.QtyAvailable, r.UOM, r.Price, r.TotalPrice]; }); var ws = XLSX.utils.aoa_to_sheet([xlsCols].concat(rows)); var wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "PO Data"); XLSX.writeFile(wb, g.filename); toast("Downloaded " + g.label + " (" + rows.length + " rows)"); } catch (err) { toast("Download error: " + err.message, "error"); } }} style={{ cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "#3B82F6", background: "rgba(59,130,246,0.1)", borderRadius: 6, padding: 4 }} title="Download this file"><IconDL /></span><span onClick={function() { var updated = Object.assign({}, emailSelected || {}); if (emailSelected === null) { poGroups.forEach(function(gg) { updated[gg.key] = true; }); } updated[g.key] = !isChecked; setEmailSelected(updated); }} style={{ fontSize: 12, color: isChecked ? "var(--text-2,#4B5563)" : "var(--text-faint,#9CA3AF)", cursor: "pointer", flex: 1 }}>{g.filename}</span>
            <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", minWidth: 50, textAlign: "right" }}>{count} rows</span>
          </div>; })}
        </div>
        <div style={{ marginTop: 20, display: "flex", gap: 10 }}>
          <div title={emailBlocked ? "Short-dated/Sell-Off Items Detected" : undefined}>
          <Gate ok={ok} prompt={lp} style={Object.assign({}, S.btn(), { padding: "10px 24px", opacity: (emailSent || emailLoading || emailBlocked) ? 0.5 : 1, cursor: emailBlocked ? "not-allowed" : undefined })} onClick={async function() {
            if (emailBlocked) { toast("Remove all flagged items (short-dating / sell-off) before sending email", "error"); return; }
            if (!gmail || !gmail.token) { toast("Please connect your Gmail account first (bottom-left)", "error"); return; }
            var selectedGroups = poGroups.filter(function(g) { return emailSelected === null || emailSelected[g.key] !== false; });
            if (selectedGroups.length === 0) { toast("Select at least one attachment", "error"); return; }
            setEmailLoading(true);
            try {
              var toLine = emailTo;
              var subject = fillTemplate(emailSubject) || cfg.subjectFn(todayStr);
              var safeBody = fillTemplate(emailBody || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
              var htmlBody = "<p>" + safeBody.replace(/\n\n+/g, "</p><p>").replace(/\n/g, "<br>") + "</p>";
              var xlsCols = ["Inventory ID", "SKU", "Description", "Qty", "Vendor", "PO #", "Reorder", "Max", "Lead", "Min", "On Hand", "Avail", "UOM", "Price", "Total"];
              var attachments = selectedGroups.map(function(g) {
                var rows = data.filter(function(r) { return r.VendorName === g.vendor && String(r.OrderNbr || "").trim() === g.orderNbr; }).map(function(r) {
                  return [r.InventoryID, r.SKUNDC, r.Description, r.OrderQty, r.VendorName, r.OrderNbr, r.ReorderPoint, r.MaxQty, r.LeadTime, r.MinOrderQty, r.OnHandQty, r.QtyAvailable, r.UOM, r.Price, r.TotalPrice];
                });
                return { filename: g.filename, columns: xlsCols, rows: rows };
              });
              var draftPayloads = [{ to: toLine, cc: emailCc, subject: subject, htmlBody: htmlBody, attachments: attachments }];
              var result = await postGmailDrafts(draftPayloads, gmail.token);
              if (result.failed > 0) throw new Error("Some drafts failed to create");
              setEmailSent(true); persist(data, true, runBy, runTime, shipNotes); toast(cfg.label + ": Draft created with " + selectedGroups.length + " attachment" + (selectedGroups.length > 1 ? "s" : ""));
            } catch (err) {
              toast("Gmail error: " + err.message, "error");
            } finally { setEmailLoading(false); }
          }} disabled={emailSent || emailLoading || emailBlocked || data.length === 0}>{emailBlocked ? <span style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--text-faint,#9CA3AF)" }}><IconLock /> Create Gmail Draft</span> : emailLoading ? <><Spinner /> Creating...</> : emailSent ? "Draft Created" : <><IconMail /> Create Gmail Draft</>}</Gate>
          </div>
          {emailSent && <Gate ok={ok} prompt={lp} style={Object.assign({}, S.btn("danger"), { marginLeft: "auto" })} onClick={clearAll}><IconTrash /> Clear</Gate>}
        </div>
      </div>
    </div>}
  </div>);
}

/* ═══════ PO IMPORT TOOL ═══════ */
function normalizeNdc(ndc) {
  var parts = (ndc || "").replace(/[^0-9-]/g, "").split("-");
  if (parts.length !== 3) return ndc;
  return parts[0].padStart(5, "0") + "-" + parts[1].padStart(4, "0") + "-" + parts[2].padStart(2, "0");
}
function ndcVariants(ndc) {
  var parts = (ndc || "").split("-");
  if (parts.length !== 3) return [ndc];
  var a = parts[0], b = parts[1], c = parts[2], v = {};
  v[ndc] = 1;
  v[a.padStart(5, "0") + "-" + b.padStart(4, "0") + "-" + c.padStart(2, "0")] = 1;
  v[(a.replace(/^0+/, "") || "0") + "-" + (b.replace(/^0+/, "") || "0") + "-" + (c.replace(/^0+/, "") || "0")] = 1;
  return Object.keys(v);
}

/* ═══════ DROP ZONE COMPONENT ═══════ */
function DropZone(props) {
  var onFiles = props.onFiles, accept = props.accept, multiple = props.multiple, label = props.label, sublabel = props.sublabel, icon = props.icon, disabled = props.disabled, color = props.color;
  var _drag = useState(false), dragging = _drag[0], setDragging = _drag[1];
  var inputRef = useRef(null);
  var accent = color || "#14B8A6";

  function handleDrop(e) {
    e.preventDefault(); e.stopPropagation(); setDragging(false);
    if (disabled) return;
    var files = Array.from(e.dataTransfer.files);
    if (accept) {
      var exts = accept.split(",").map(function(a) { return a.trim().toLowerCase(); });
      files = files.filter(function(f) {
        var name = f.name.toLowerCase();
        var type = f.type.toLowerCase();
        return exts.some(function(ext) { return ext.startsWith(".") ? name.endsWith(ext) : type.match(ext.replace("*", ".*")); });
      });
    }
    if (files.length > 0) onFiles(multiple ? files : [files[0]]);
  }
  function handleDragOver(e) { e.preventDefault(); e.stopPropagation(); if (!disabled) setDragging(true); }
  function handleDragLeave(e) { e.preventDefault(); e.stopPropagation(); setDragging(false); }
  function handleClick() { if (!disabled && inputRef.current) inputRef.current.click(); }
  function handleInput(e) { var files = Array.from(e.target.files || []); if (files.length > 0) onFiles(files); e.target.value = ""; }

  var boxStyle = {
    border: "2px dashed " + (dragging ? accent : "#D5D0C8"),
    borderRadius: 12,
    padding: "20px 16px",
    textAlign: "center",
    cursor: disabled ? "default" : "pointer",
    background: dragging ? accent + "08" : "transparent",
    transition: "all 0.15s ease",
    opacity: disabled ? 0.5 : 1,
  };

  var iconSvg = icon === "pdf" ?
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={dragging ? accent : "#9CA3AF"} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
    : icon === "image" ?
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={dragging ? accent : "#9CA3AF"} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
    : icon === "spreadsheet" ?
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={dragging ? accent : "#9CA3AF"} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/><line x1="12" y1="9" x2="12" y2="21"/></svg>
    :
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={dragging ? accent : "#9CA3AF"} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>;

  return <div style={boxStyle} onDrop={handleDrop} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onClick={handleClick}>
    <input ref={inputRef} type="file" accept={accept || ""} multiple={!!multiple} onChange={handleInput} style={{ display: "none" }} />
    <div style={{ marginBottom: 6 }}>{iconSvg}</div>
    <div style={{ fontSize: 13, color: "var(--text-2,#374151)", fontWeight: 600 }}>{label || "Drop file here"}</div>
    {sublabel && <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", marginTop: 2 }}>{sublabel}</div>}
  </div>;
}

/* ═══════ CYCLE COUNTING TOOL ═══════ */
function HillsMasterTool(props) {
  var toast = props.toast;
  var TOOL_COLOR = "#D97706";
  var _items = useState([]), items = _items[0], setItems = _items[1];
  var _meta = useState({ uploadedAt: null, fileName: null }), meta = _meta[0], setMeta = _meta[1];
  var _loading = useState(true), loading = _loading[0], setLoading = _loading[1];
  var _dirty = useState(false), dirty = _dirty[0], setDirty = _dirty[1];
  var _saving = useState(false), saving = _saving[0], setSaving = _saving[1];
  var _q = useState(""), search = _q[0], setSearch = _q[1];
  var _edit = useState(null), editingIdx = _edit[0], setEditingIdx = _edit[1];

  // Load from the same KV key the Truckloader reads, so edits here feed it directly.
  useEffect(function() {
    var mt = true;
    kvGet("hills-master").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!mt) return;
      if (d && d.data && Array.isArray(d.data.items)) {
        setItems(d.data.items.map(function(it) { return { id: it.id || "", description: it.description || "", unitsPerPallet: it.unitsPerPallet || 0, palletWeight: it.palletWeight || 0 }; }));
        setMeta({ uploadedAt: d.data.uploadedAt || null, fileName: d.data.fileName || null });
      }
      setLoading(false);
    }).catch(function() { setLoading(false); });
    return function() { mt = false; };
  }, []);

  function updateCell(idx, field, value) {
    setItems(function(prev) {
      var next = prev.slice();
      var v = (field === "unitsPerPallet" || field === "palletWeight") ? (value === "" ? "" : parseFloat(value)) : value;
      next[idx] = Object.assign({}, prev[idx]); next[idx][field] = v;
      return next;
    });
    setDirty(true);
  }
  function addRow() { setItems(function(prev) { return prev.concat([{ id: "", description: "", unitsPerPallet: 0, palletWeight: 0 }]); }); setDirty(true); }
  function removeRow(idx) { setItems(function(prev) { return prev.filter(function(_, i) { return i !== idx; }); }); setDirty(true); }
  // Download the current data as xlsx (same column headers the upload parser reads,
  // so a downloaded + edited file re-uploads cleanly).
  function downloadXlsx() {
    try {
      var XLSX = require("xlsx");
      var aoa = [["Inventory ID", "Description", "Units to Pallet", "Pallet Gross Weight"]].concat(items.map(function(it) {
        return [it.id || "", it.description || "", it.unitsPerPallet || 0, it.palletWeight || 0];
      }));
      var ws = XLSX.utils.aoa_to_sheet(aoa);
      var wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Hills Master");
      var d = new Date().toISOString().slice(0, 10);
      XLSX.writeFile(wb, "hills-master-" + d + ".xlsx");
      toast("Downloaded " + items.length + " items", "success");
    } catch (err) { toast("Download error: " + err.message, "error"); }
  }

  function save() {
    // Clean: keep rows with an id and a positive pallet weight (same rule as the upload parser).
    var clean = items.map(function(it) {
      return { id: String(it.id || "").trim(), description: it.description || "", unitsPerPallet: parseFloat(it.unitsPerPallet) || 0, palletWeight: parseFloat(it.palletWeight) || 0 };
    }).filter(function(x) { return x.id && x.palletWeight > 0; });
    var data = { items: clean, uploadedAt: Date.now(), fileName: (meta.fileName || "edited-in-hub") };
    setSaving(true);
    kvPost("hills-master", data).then(function() {
      setItems(clean); setMeta({ uploadedAt: data.uploadedAt, fileName: data.fileName }); setDirty(false); setSaving(false);
      toast("Hills Master saved (" + clean.length + " items)", "success");
    }).catch(function() { setSaving(false); toast("Save failed", "error"); });
  }

  function onUpload(e) {
    var file = e.target.files && e.target.files[0]; if (!file) return;
    var reader = new FileReader();
    reader.onload = function(ev) {
      try {
        var XLSX = require("xlsx");
        var wb = XLSX.read(ev.target.result, { type: "array" });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
        var parsed = rows.map(function(r) {
          return { id: String(r["Inventory ID"] || r["InventoryID"] || r["inventory id"] || "").trim(), unitsPerPallet: parseFloat(r["Units to Pallet"] || r["UnitsToPallet"] || 0), palletWeight: parseFloat(r["Pallet Gross Weight"] || r["PalletGrossWeight"] || 0), description: r["Description"] || r["Descr"] || "" };
        }).filter(function(x) { return x.id && x.palletWeight > 0; });
        setItems(parsed); setMeta({ uploadedAt: Date.now(), fileName: file.name }); setDirty(true);
        toast("Loaded " + parsed.length + " items from " + file.name + " — review and Save", "success");
      } catch (err) { toast("Error parsing file: " + err.message, "error"); }
    };
    reader.readAsArrayBuffer(file);
    e.target.value = "";
  }

  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);
  var filtered = search ? items.filter(function(it) { var s = search.toLowerCase(); return (it.id || "").toLowerCase().indexOf(s) >= 0 || (it.description || "").toLowerCase().indexOf(s) >= 0; }) : items;
  var th = { textAlign: "left", padding: "min(8px,var(--row-y,99px)) 10px", fontSize: 11, fontWeight: 700, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", letterSpacing: "0.03em", borderBottom: "1px solid var(--border,#E5E7EB)", whiteSpace: "nowrap", background: "var(--panel-2,#F9FAFB)" };
  var td = { padding: "4px 6px", borderBottom: "1px solid var(--border-soft,#F3F4F6)", verticalAlign: "middle" };
  var inp = { width: "100%", maxWidth: 220, border: "1px solid #D1D5DB", borderRadius: 5, padding: "3px 6px", fontSize: 12, fontFamily: "inherit", background: "var(--panel,#fff)", outline: "none" };
  var inpNum = Object.assign({}, inp, { textAlign: "right", fontFamily: "monospace", maxWidth: 90 });

  return <div>
    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
      <div style={{ width: 10, height: 10, borderRadius: "50%", background: TOOL_COLOR, flexShrink: 0 }} />
      <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: "var(--text,#1F2937)" }}>Hills Master</h2>
    </div>
    <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 14 }}>Pallet weights and units-per-pallet for every Hill's item. The Hills Truckloader reads this data directly — edits you save here take effect in the Truckloader immediately. Edit cells inline, add or remove rows, then <strong>Save</strong>. You can still re-upload a fresh sheet from Hill's.</p>

    <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14, flexWrap: "wrap" }}>
      <button onClick={save} disabled={!dirty || saving} style={Object.assign({}, S.btn(), { padding: "8px 18px", opacity: (!dirty || saving) ? 0.5 : 1, cursor: (!dirty || saving) ? "default" : "pointer" })}>{saving ? "Saving…" : dirty ? "Save changes" : "Saved"}</button>
      <button onClick={addRow} style={Object.assign({}, S.btn("ghost"), { padding: "8px 14px" })}>+ Add row</button>
      <label style={Object.assign({}, S.btn("ghost"), { padding: "8px 14px", cursor: "pointer" })}>Re-upload sheet<input type="file" accept=".xlsx,.xls" onChange={onUpload} style={{ display: "none" }} /></label>
      <button onClick={downloadXlsx} disabled={items.length === 0} style={Object.assign({}, S.btn("ghost"), { padding: "8px 14px", opacity: items.length === 0 ? 0.5 : 1, cursor: items.length === 0 ? "default" : "pointer" })}>Download</button>
      <input value={search} onChange={function(e) { setSearch(e.target.value); }} placeholder="Search ID or description…" style={Object.assign({}, S.inp, { flex: "1 1 240px", maxWidth: 360, padding: "8px 12px" })} />
      <span style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)" }}>{items.length} items{meta.uploadedAt ? " · updated " + new Date(meta.uploadedAt).toLocaleDateString() : ""}{dirty ? " · unsaved changes" : ""}</span>
    </div>

    {loading ? <div style={{ padding: 40, textAlign: "center", color: "var(--text-faint,#9CA3AF)" }}>Loading…</div>
      : items.length === 0 ? <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 14, border: "1px dashed var(--border,#E5E7EB)", borderRadius: 10 }}>No Hills Master data yet. Re-upload a sheet from Hill's, or add rows manually.</div>
      : <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, overflow: "auto", maxHeight: "68vh" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", background: "var(--panel,#fff)" }}>
          <thead><tr>
            <th style={th}>Inventory ID</th>
            <th style={th}>Description</th>
            <th style={Object.assign({}, th, { textAlign: "right" })}>Units/Pallet</th>
            <th style={Object.assign({}, th, { textAlign: "right" })}>Pallet Weight</th>
            <th style={Object.assign({}, th, { textAlign: "right", width: 90 })}></th>
          </tr></thead>
          <tbody>
            {filtered.map(function(it) {
              var idx = items.indexOf(it);
              var editing = editingIdx === idx;
              var cellTxt = { padding: "min(8px,var(--row-y,99px)) 10px", fontSize: 13, color: "var(--text,#1F2937)", borderBottom: "1px solid var(--border-soft,#F3F4F6)" };
              if (editing) {
                return <tr key={idx} style={{ background: "var(--tint-amber,#FFFBEB)" }}>
                  <td style={td}><input value={it.id} onChange={function(e) { updateCell(idx, "id", e.target.value); }} style={Object.assign({}, inp, { fontFamily: "monospace", fontWeight: 600 })} /></td>
                  <td style={td}><input value={it.description} onChange={function(e) { updateCell(idx, "description", e.target.value); }} style={inp} /></td>
                  <td style={Object.assign({}, td, { textAlign: "right" })}><input value={it.unitsPerPallet} onChange={function(e) { updateCell(idx, "unitsPerPallet", e.target.value); }} style={inpNum} /></td>
                  <td style={Object.assign({}, td, { textAlign: "right" })}><input value={it.palletWeight} onChange={function(e) { updateCell(idx, "palletWeight", e.target.value); }} style={inpNum} /></td>
                  <td style={Object.assign({}, td, { textAlign: "right", whiteSpace: "nowrap" })}>
                    <button onClick={function(e) { if (window.confirm("Remove " + (it.id || "this row") + "?")) { collapseThenRemove(e, function() { removeRow(idx); setEditingIdx(null); }); } }} title="Delete row" style={{ border: "1px solid #FCA5A5", background: "var(--panel,#fff)", color: "#DC2626", cursor: "pointer", fontSize: 11, fontWeight: 600, padding: "3px 9px", borderRadius: 5, marginRight: 6 }}>Delete</button>
                    <button onClick={function() { setEditingIdx(null); }} title="Done editing" style={{ border: "1px solid #059669", background: "#059669", color: "#fff", cursor: "pointer", fontSize: 11, fontWeight: 600, padding: "3px 9px", borderRadius: 5 }}>Done</button>
                  </td>
                </tr>;
              }
              return <tr key={idx}>
                <td style={Object.assign({}, cellTxt, { fontFamily: "monospace", fontWeight: 600 })}>{it.id || "—"}</td>
                <td style={cellTxt}>{it.description || "—"}</td>
                <td style={Object.assign({}, cellTxt, { textAlign: "right", fontFamily: "monospace" })}>{it.unitsPerPallet}</td>
                <td style={Object.assign({}, cellTxt, { textAlign: "right", fontFamily: "monospace" })}>{it.palletWeight}</td>
                <td style={Object.assign({}, cellTxt, { textAlign: "right" })}><button onClick={function() { setEditingIdx(idx); }} title="Edit row" style={{ border: "1px solid var(--border,#E5E7EB)", background: "var(--panel,#fff)", color: "var(--text-muted,#6B7280)", cursor: "pointer", fontSize: 13, padding: "3px 9px", borderRadius: 5 }}>✎</button></td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
  </div>;
}

// "Active" from Vendor Inventory: TRUE/FALSE live, Yes/No in the hub's CSV, blank = unknown.
function ccIsInactive(r) { return /^(false|no|0)$/i.test(String((r && r["Active"]) || "").trim()); }

function CycleCountTool(props) {
  var toast = props.toast;
  var cred = props.cred;
  var TOOL_COLOR = props.toolColor || "#14B8A6";
  var isSftp = props.sftp || false;
  // Daily auto-wipe. Runs synchronously BEFORE the useState initializers below so
  // they come up empty on a new day — the user never has to hit Clear in the
  // morning. A stored day stamp (cc-day) decides: if it's from a previous day,
  // purge all the tool's stored keys now and record today. A module-scoped guard
  // (keyed by day) makes this run once per day, not on every render/remount.
  try {
    var _ccToday = new Date().toDateString();
    if (CycleCountTool._ccDayWiped !== _ccToday) {
      CycleCountTool._ccDayWiped = _ccToday;
      var _ccLast = sGet("cc-day");
      if (_ccLast && _ccLast !== _ccToday) {
        sDel("cc-ndc-text"); sDel("cc-warehouse"); sDel("cc-results"); sDel("cc-errors"); sDel("cc-approvals"); sDel("cc-includes"); idbDel("cc-vendor-rows"); sDel("cc-vendor-warehouses"); sDel("cc-vendor-wh-selected"); sDel("cc-vendor-wh-counts"); sDel("cc-vendor-name"); sDel("cc-vendor-fetched");
      }
      sSet("cc-day", _ccToday);
    }
  } catch (e) { /* storage unavailable, skip */ }
  var _ndcText = useState(function() { return sGet("cc-ndc-text") || ""; }), ndcText = _ndcText[0], setNdcText = _ndcText[1];
  var _vendorFile = useState(null), vendorFile = _vendorFile[0], setVendorFile = _vendorFile[1];
  var _vendorRows = useState(null), vendorRows = _vendorRows[0], setVendorRows = _vendorRows[1];
  var _csvWarehouses = useState(function() { return sGet("cc-vendor-warehouses") || []; }), csvWarehouses = _csvWarehouses[0], setCsvWarehouses = _csvWarehouses[1];
  var _csvWhSelected = useState(function() { return sGet("cc-vendor-wh-selected") || ""; }), csvWhSelected = _csvWhSelected[0], setCsvWhSelected = _csvWhSelected[1];
  var _csvWhCounts = useState(function() { return sGet("cc-vendor-wh-counts") || {}; }), csvWhCounts = _csvWhCounts[0], setCsvWhCounts = _csvWhCounts[1];
  var _vendorName = useState(function() { return sGet("cc-vendor-name") || ""; }), vendorName = _vendorName[0], setVendorName = _vendorName[1];
  var _stockFile = useState(null), stockFile = _stockFile[0], setStockFile = _stockFile[1];
  var _sftpFile = useState(null), sftpFile = _sftpFile[0], setSftpFile = _sftpFile[1];
  var _sftpRows = useState(null), sftpRows = _sftpRows[0], setSftpRows = _sftpRows[1];
  var _stockRows = useState(null), stockRows = _stockRows[0], setStockRows = _stockRows[1];
  var _stockMeta = useState(null), stockMeta = _stockMeta[0], setStockMeta = _stockMeta[1];
  var _stockLoading = useState(false), stockLoading = _stockLoading[0], setStockLoading = _stockLoading[1];
  var _dohFile = useState(null), dohFile = _dohFile[0], setDohFile = _dohFile[1];
  var _dohRows = useState(null), dohRows = _dohRows[0], setDohRows = _dohRows[1];
  var _dohMeta = useState(null), dohMeta = _dohMeta[0], setDohMeta = _dohMeta[1];
  var _dohLoading = useState(false), dohLoading = _dohLoading[0], setDohLoading = _dohLoading[1];
  var _uomMap = useState(null), uomMap = _uomMap[0], setUomMap = _uomMap[1];
  var _uomMapStatus = useState("idle"), uomMapStatus = _uomMapStatus[0], setUomMapStatus = _uomMapStatus[1];
  var _warehouse = useState(function() { return sGet("cc-warehouse") || ""; }), warehouse = _warehouse[0], setWarehouse = _warehouse[1];
  var _results = useState(function() { return sGet("cc-results") || []; }), results = _results[0], setResults = _results[1];
  var _errors = useState(function() { return sGet("cc-errors") || []; }), errors = _errors[0], setErrors = _errors[1];
  var _loading = useState(false), loading = _loading[0], setLoading = _loading[1];
  // approvals: { inventoryId: true } — flagged rows the user has approved for CC upload.
  // Persisted so checked-off rows survive navigation; reset on regenerate / Clear.
  var _approvals = useState(function() { return sGet("cc-approvals") || {}; }), approvals = _approvals[0], setApprovals = _approvals[1];
  useEffect(function() { sSet("cc-approvals", approvals); }, [approvals]);
  // Acumatica adjustment: confirm modal + in-flight + result (created-on-hold).
  var _adjConfirm = useState(null), adjConfirm = _adjConfirm[0], setAdjConfirm = _adjConfirm[1];
  var _adjSubmitting = useState(false), adjSubmitting = _adjSubmitting[0], setAdjSubmitting = _adjSubmitting[1];
  var _adjResult = useState(null), adjResult = _adjResult[0], setAdjResult = _adjResult[1];
  // When the Vendor Inventory was last pulled live from Snowflake (epoch ms).
  // Used to auto-refresh once per day before a cycle-count run.
  var _vendorFetchedAt = useState(function() { return sGet("cc-vendor-fetched") || 0; }), vendorFetchedAt = _vendorFetchedAt[0], setVendorFetchedAt = _vendorFetchedAt[1];
  // True while a manual Vendor Inventory rebuild is in flight (for the button spinner).
  var _vendorRefreshing = useState(false), vendorRefreshing = _vendorRefreshing[0], setVendorRefreshing = _vendorRefreshing[1];
  // Key approvals by Inventory ID + NDC so generic items that share an Inventory ID
  // but differ by NDC are tracked as separate check rows (checking one won't check both).
  function ccApprKey(r) { return String(r.inventoryId) + "|" + String(r.ndc || ""); }
  // Include/hold choices for rows with a warning: { key: true|false }. Unset = default:
  // inactive items and shared-stock groups are held out, open-PO items stay in.
  var _includes = useState(function() { return sGet("cc-includes") || {}; }), includes = _includes[0], setIncludes = _includes[1];
  useEffect(function() { sSet("cc-includes", includes); }, [includes]);
  function ccHasWarn(r) { return !!(r.inactive || r.openPos || r.shared); }
  function ccIncluded(r) { var v = includes[ccApprKey(r)]; return v === undefined ? !(r.inactive || r.shared) : v; }
  // Clear everything the tool holds (same as the Clear button). Also used by the
  // daily auto-wipe so the tool starts empty each new day. Pass reloadVendor=true
  // (the Clear button does) to immediately re-pull Vendor Inventory from the cache
  // afterward, so the warehouse picker repopulates instead of sitting on "Loading…".
  // NOTE: the day-refresh stamp (cc-vendor-fetched / vendorFetchedAt) is preserved
  // across a manual Clear — if Snowflake already rebuilt today, a Clear shouldn't
  // force another rebuild on the next Generate; the cached data is still today's.
  // (The daily auto-wipe clears that stamp separately when the date rolls over.)
  function clearAll(reloadVendor) {
    setNdcText(""); setVendorFile(null); setVendorRows(null); setCsvWarehouses([]); setCsvWhSelected(""); setCsvWhCounts({}); setWarehouse(""); setResults([]); setErrors([]); setSftpFile(null); setSftpRows(null); setApprovals({}); setIncludes({}); setVendorName("");
    sDel("cc-ndc-text"); sDel("cc-warehouse"); sDel("cc-results"); sDel("cc-errors"); sDel("cc-approvals"); sDel("cc-includes"); idbDel("cc-vendor-rows"); sDel("cc-vendor-warehouses"); sDel("cc-vendor-wh-selected"); sDel("cc-vendor-wh-counts"); sDel("cc-vendor-name");
    if (reloadVendor) { fetchVendorInventory(); }
  }
  // Vendor Inventory rows are large, so they live in IndexedDB (localStorage's ~5MB cap
  // is shared with the results, and an oversized vendor file was silently pushing the
  // results save out). Load them on mount, and purge any legacy localStorage copy that
  // an earlier build wrote, so it stops eating the quota.
  useEffect(function() {
    var mt = true;
    sDel("cc-vendor-rows");
    idbGet("cc-vendor-rows").then(function(rows) {
      if (!mt) return;
      if (Array.isArray(rows) && rows.length > 0) {
        setVendorRows(rows);
        // Restore the warehouse picker from the cached rows so the dropdown repopulates.
        var whCounts = {};
        rows.forEach(function(r) { var w = (r.Warehouse || "").trim(); if (w) { whCounts[w] = (whCounts[w] || 0) + 1; } });
        var whList = Object.keys(whCounts).sort();
        setCsvWarehouses(whList);
        setCsvWhCounts(whCounts);
      } else {
        // No cached vendor data → auto-fetch from Snowflake so the warehouse picker fills in.
        fetchVendorInventory();
      }
    });
    return function() { mt = false; };
  }, []);

  // Load cached stock items from localStorage on mount, but ONLY if the cache is
  // from today. A stale cache is cleared so the tool auto-fetches fresh from OData
  // (matches the TP-DOH daily-expiry pattern). This prevents an old cache from
  // sticking around forever.
  useEffect(function() {
    var hadTodayCache = false;
    try {
      var saved = localStorage.getItem("stock-items-cache");
      if (saved) {
        var parsed = JSON.parse(saved);
        var today = new Date().toLocaleDateString();
        if (parsed && parsed.savedDate === today && parsed.rows && parsed.rows.length > 0) {
          setStockRows(parsed.rows);
          setStockMeta({ date: parsed.date || "unknown", count: parsed.rows.length, name: parsed.name || "Stock Items" });
          hadTodayCache = true;
        } else {
          // Stale (not from today) or legacy cache with no savedDate — clear it.
          localStorage.removeItem("stock-items-cache");
        }
      }
    } catch (e) { /* localStorage unavailable, ignore */ }
    // No valid (today) cache → auto-fetch fresh from OData on mount so the status
    // shows "last fetched today" immediately, rather than waiting for Process.
    if (!hadTodayCache && cred && cred.username && cred.password) {
      fetchStockItems();
    }
  }, [cred]);

  // Upload and cache stock items to localStorage
  function handleStockUpload(file) {
    if (!file) return;
    setStockFile(file);
    setStockLoading(true);
    var formData = new FormData();
    formData.append("file", file);
    fetch("/api/parse-xlsx", { method: "POST", body: formData }).then(function(resp) {
      return resp.json();
    }).then(function(json) {
      if (json.error) { toast("Stock Items parse error: " + json.error, "error"); setStockLoading(false); return; }
      // Only keep the two columns we need to minimize storage
      var trimmed = json.rows.map(function(r) { return { "Inventory ID": r["Inventory ID"] || "", "Sales Unit": r["Sales Unit"] || "", "Base Unit": r["Base Unit"] || "" }; }).filter(function(r) { return r["Inventory ID"]; });
      setStockRows(trimmed);
      var meta = { date: new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }), count: trimmed.length, name: file.name };
      setStockMeta(meta);
      // Save to localStorage
      try {
        localStorage.setItem("stock-items-cache", JSON.stringify({ rows: trimmed, date: meta.date, name: meta.name, savedDate: new Date().toLocaleDateString() }));
        toast("Stock Items saved (" + trimmed.length + " items)", "success");
      } catch (e) {
        toast("Stock Items loaded but failed to cache locally", "error");
      }
      setStockLoading(false);
      setStockFile(null);
    }).catch(function(err) {
      toast("Failed to parse Stock Items: " + err.message, "error");
      setStockLoading(false);
    });
  }
  // Fetch Stock Items (Inventory ID / Sales Unit / Base Unit) from Acumatica's
  // IN-StockItem OData entity, trim to the 3 needed fields, and cache exactly like
  // the manual upload. Returns the trimmed rows (or null on failure). Used as the
  // automatic source; the manual upload remains a fallback.
  // Fetch Vendor Inventory from Snowflake and remap its columns to the names the
  // Cycle Counting tool expects (Warehouse, SKU, Manufacturer Number, Reported Qty,
  // Stock Qty, Package Size). Returns the remapped rows (or null on failure), and
  // sets up the warehouse picker exactly like the manual CSV upload does.
  // mode:
  //   "refresh" — CALL the stored proc to REBUILD the shared Snowflake table,
  //               then read it. This is the same rebuild the Vendor Inventory tab
  //               does, so one refresh here freshens both: the tab reads the same
  //               rebuilt table on its next load. Used by the Refresh button and
  //               the daily auto-refresh on Generate.
  //   true/"live" — read the table live without rebuilding.
  //   (falsy)   — read the fast KV cache.
  async function fetchVendorInventory(mode) {
    try {
      var qs = (mode === "refresh") ? "?refresh=1" : (mode === true || mode === "live") ? "" : "?cached=1";
      var resp = await fetch("/api/vendor-inventory" + qs, { cache: "no-store" });
      var json = await resp.json();
      if (!resp.ok || !json.ok || !json.rows) return null;
      var rows = json.rows.map(function(r) {
        return {
          "Warehouse": String(r.WAREHOUSE_SLUG == null ? "" : r.WAREHOUSE_SLUG),
          "SKU": String(r.VENDOR_INVENTORY_SKU == null ? "" : r.VENDOR_INVENTORY_SKU),
          "Manufacturer Number": String(r.MANUFACTURER_NO == null ? "" : r.MANUFACTURER_NO),
          "Reported Qty": r.REPORTED_QUANTITY,
          "Stock Qty": r.STOCK_QUANTITY,
          "Package Size": r.PACKAGE_SIZE,
          "Active": r.IS_ACTIVE == null ? "" : String(r.IS_ACTIVE),
        };
      }).filter(function(r) { return r.SKU; });
      if (!rows.length) return null;
      setVendorRows(rows);
      idbSet("cc-vendor-rows", rows);
      setVendorName("Snowflake (Vendor Inventory)");
      sSet("cc-vendor-name", "Snowflake (Vendor Inventory)");
      // Detect warehouses + counts, same as the upload path.
      var whCounts = {};
      rows.forEach(function(r) { var w = (r.Warehouse || "").trim(); if (w) { whCounts[w] = (whCounts[w] || 0) + 1; } });
      var whList = Object.keys(whCounts).sort();
      setCsvWarehouses(whList);
      setCsvWhCounts(whCounts);
      sSet("cc-vendor-warehouses", whList);
      sSet("cc-vendor-wh-counts", whCounts);
      // Stamp the pull time so the daily auto-refresh knows it's current. A
      // rebuild ("refresh") or a plain live read both count as fresh for the day.
      if (mode === "refresh" || mode === true || mode === "live") { var now = Date.now(); setVendorFetchedAt(now); sSet("cc-vendor-fetched", now); }
      return rows;
    } catch (e) { return null; }
  }

  async function fetchOpenPoLines() {
    if (!cred || !cred.username || !cred.password) return null;
    try {
      var resp = await fetch("/api/acumatica", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "open-po-lines", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      return resp.ok && json.data && json.data.length ? json.data : null;
    } catch (e) { return null; }
  }

  async function fetchStockItems() {
    if (!cred || !cred.username || !cred.password) return null;
    try {
      var resp = await fetch("/api/acumatica", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "stock-items", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok || !json.data) return null;
      var trimmed = json.data.map(function(r) { return { "Inventory ID": r.InventoryID || "", "Sales Unit": r.SalesUnit || "", "Base Unit": r.BaseUnit || "" }; }).filter(function(r) { return r["Inventory ID"]; });
      if (!trimmed.length) return null;
      setStockRows(trimmed);
      var meta = { date: new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }), count: trimmed.length, name: "Acumatica (IN-StockItem)" };
      setStockMeta(meta);
      try { localStorage.setItem("stock-items-cache", JSON.stringify({ rows: trimmed, date: meta.date, name: meta.name, savedDate: new Date().toLocaleDateString() })); } catch (e) {}
      return trimmed;
    } catch (e) { return null; }
  }

  // Load TP-DOH from localStorage on mount, but only if saved date == today.
  // Cache key bumped to v2 in May 2026 when we switched from On Hand → Final FC units
  // for the DRR calculation. Old v1 caches are cleared automatically.
  useEffect(function() {
    try {
      // Drop any legacy v1 cache once, no matter what
      localStorage.removeItem("tpdoh-cache");
      var saved = localStorage.getItem("tpdoh-cache-v2");
      if (saved) {
        var parsed = JSON.parse(saved);
        var today = new Date().toLocaleDateString();
        if (parsed && parsed.savedDate === today && parsed.rows && parsed.rows.length > 0) {
          setDohRows(parsed.rows);
          setDohMeta({ date: parsed.savedDate, count: parsed.rows.length, name: parsed.name || "TP-DOH" });
        } else {
          localStorage.removeItem("tpdoh-cache-v2");
        }
      }
    } catch (e) { /* localStorage unavailable, ignore */ }
  }, []);

  // Fetch UOM conversion map eagerly when cred is available. Forces server-side
  // refresh on first load to bypass the 24h KV cache (which may be stale).
  useEffect(function() {
    if (!cred || !cred.username || !cred.password) return;
    if (uomMap) return;
    var cancelled = false;
    setUomMapStatus("loading");
    fetch("/api/acumatica", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "uom-conversions", username: cred.username, password: cred.password, refresh: true }),
    }).then(function(r) { return r.ok ? r.json() : null; }).then(function(json) {
      if (cancelled) return;
      if (!json || !json.data) { setUomMapStatus("failed"); return; }
      // Build nested map: { invId: { TO_UOM: { factor, op, fromUnit, baseUnit } } }
      var map = {};
      json.data.forEach(function(row) {
        var invId = (row.InventoryID || "").trim();
        if (!invId) return;
        var toUnit = (row.ToUnit || "").trim().toUpperCase();
        var fromUnit = (row.FromUnit || "").trim().toUpperCase();
        var baseUnit = (row.BaseUnit || "").trim().toUpperCase();
        var factor = parseFloat(row.ConversionFactor);
        if (!toUnit || isNaN(factor) || factor <= 0) return;
        var op = (row.MultiplyDivide || "Multiply").toLowerCase().indexOf("div") >= 0 ? "Divide" : "Multiply";
        if (!map[invId]) map[invId] = {};
        map[invId][toUnit] = { factor: factor, op: op, fromUnit: fromUnit, baseUnit: baseUnit };
      });
      setUomMap(map);
      setUomMapStatus("loaded:" + Object.keys(map).length);
    }).catch(function() { if (!cancelled) setUomMapStatus("failed"); });
    return function() { cancelled = true; };
  }, [cred]);

  function handleDohUpload(file) {
    if (!file) return;
    setDohFile(file);
    setDohLoading(true);
    var formData = new FormData();
    formData.append("file", file);
    fetch("/api/parse-xlsx", { method: "POST", body: formData }).then(function(resp) {
      return resp.json();
    }).then(function(json) {
      if (json.error) { toast("TP-DOH parse error: " + json.error, "error"); setDohLoading(false); setDohFile(null); return; }
      // Keep only the columns we need — strip Meta data tab values if they leaked in.
      // "Final FC units" header includes the current month (e.g. "Final FC units May 2026"),
      // so we match by prefix instead of exact name so the parser keeps working when the month rolls over.
      var rawRows = json.rows || [];
      var finalFcKey = null;
      if (rawRows.length > 0) {
        var keys = Object.keys(rawRows[0]);
        for (var ki = 0; ki < keys.length; ki++) {
          if (keys[ki].toLowerCase().indexOf("final fc units") === 0) { finalFcKey = keys[ki]; break; }
        }
      }
      var trimmed = rawRows.map(function(r) {
        return {
          productCode: String(r["Product code"] || "").trim(),
          description: String(r["Product description"] || "").trim(),
          locationCode: String(r["Location code"] || "").trim(),
          mainUom: String(r["Main unit of measure"] || "").trim(),
          finalFcUnits: finalFcKey ? (parseFloat(r[finalFcKey]) || 0) : 0,
          daysOnHand: parseFloat(r["Days on hand"]) || 0,
        };
      }).filter(function(r) { return r.productCode; });
      if (trimmed.length === 0) {
        toast("TP-DOH file has no valid rows — make sure 'Report data' is the first sheet", "error");
        setDohLoading(false); setDohFile(null); return;
      }
      if (!finalFcKey) {
        toast("TP-DOH parsed but no 'Final FC units' column found — Daily Run Rate will be 0", "error");
      }
      setDohRows(trimmed);
      var today = new Date().toLocaleDateString();
      var meta = { date: today, count: trimmed.length, name: file.name };
      setDohMeta(meta);
      try {
        localStorage.setItem("tpdoh-cache-v2", JSON.stringify({ rows: trimmed, savedDate: today, name: file.name }));
        toast("TP-DOH loaded — " + trimmed.length + " items (today only)", "success");
      } catch (e) {
        toast("TP-DOH loaded but failed to cache locally", "error");
      }
      setDohLoading(false);
      setDohFile(null);
    }).catch(function(err) {
      toast("Failed to parse TP-DOH: " + err.message, "error");
      setDohLoading(false); setDohFile(null);
    });
  }
  // SFTP BOH report handler
  function handleSftpUpload(file) {
    if (!file) return;
    setSftpFile(file);
    var reader = new FileReader();
    reader.onload = function(e) {
      var text = e.target.result;
      var lines = text.split("\n").map(function(l) { return l.trim(); }).filter(function(l) { return l.length > 0; });
      if (lines.length < 2) { toast("SFTP file appears empty", "error"); return; }
      var headers = lines[0].split(",").map(function(h) { return h.trim(); });
      var rows = [];
      for (var i = 1; i < lines.length; i++) {
        var vals = lines[i].split(",");
        var obj = {};
        headers.forEach(function(h, idx) { obj[h] = (vals[idx] || "").trim(); });
        rows.push(obj);
      }
      setSftpRows(rows);
      toast("SFTP BOH loaded: " + rows.length + " items", "success");
    };
    reader.readAsText(file);
  }
  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);

  function parseCSV(text) {
    var lines = text.split("\n").map(function(l) { return l.trim(); }).filter(function(l) { return l.length > 0; });
    if (lines.length === 0) return [];
    var headers = lines[0].split(",").map(function(h) { return h.replace(/"/g, "").trim(); });
    return lines.slice(1).map(function(line) {
      var vals = [];
      var inQuote = false, cur = "";
      for (var i = 0; i < line.length; i++) {
        if (line[i] === '"') { inQuote = !inQuote; }
        else if (line[i] === ',' && !inQuote) { vals.push(cur.trim()); cur = ""; }
        else { cur += line[i]; }
      }
      vals.push(cur.trim());
      var obj = {};
      headers.forEach(function(h, idx) { obj[h] = vals[idx] || ""; });
      return obj;
    });
  }

  function readFileAsText(file) {
    return new Promise(function(resolve, reject) {
      var reader = new FileReader();
      reader.onload = function() { resolve(reader.result); };
      reader.onerror = function() { reject(new Error("Failed to read file")); };
      reader.readAsText(file);
    });
  }

  function handleVendorUpload(file) {
    if (!file) return;
    setVendorFile(file);
    setVendorName(file.name);
    sSet("cc-vendor-name", file.name);
    readFileAsText(file).then(function(text) {
      var rows = parseCSV(text);
      setVendorRows(rows);
      idbSet("cc-vendor-rows", rows);
      // Detect unique warehouse names and count rows per warehouse
      var whCounts = {};
      rows.forEach(function(r) { var w = (r.Warehouse || "").trim(); if (w) { whCounts[w] = (whCounts[w] || 0) + 1; } });
      var whList = Object.keys(whCounts).sort();
      setCsvWarehouses(whList);
      setCsvWhCounts(whCounts);
      sSet("cc-vendor-warehouses", whList);
      sSet("cc-vendor-wh-counts", whCounts);
      // Auto-select if only one warehouse
      if (whList.length === 1) { setCsvWhSelected(whList[0]); sSet("cc-vendor-wh-selected", whList[0]); }
      else { setCsvWhSelected(""); sSet("cc-vendor-wh-selected", ""); }
    }).catch(function() { toast("Failed to read CSV", "error"); });
  }

  function readXlsxFile(file) {
    return new Promise(function(resolve, reject) {
      var reader = new FileReader();
      reader.onload = function() {
        try {
          // Send to server for parsing since CDN may be blocked
          var formData = new FormData();
          formData.append("file", file);
          fetch("/api/parse-xlsx", { method: "POST", body: formData }).then(function(resp) {
            return resp.json();
          }).then(function(json) {
            if (json.error) reject(new Error(json.error));
            else resolve(json.rows);
          }).catch(reject);
        } catch (err) { reject(err); }
      };
      reader.onerror = function() { reject(new Error("Failed to read file")); };
      reader.readAsArrayBuffer(file);
    });
  }

  async function processData() {
    if (!ndcText.trim()) { toast("Paste the NDC list first", "error"); return; }
    if (!csvWhSelected) { toast("Select a warehouse", "error"); return; }
    if (isSftp && (!sftpRows || sftpRows.length === 0)) { toast("Upload the SFTP BOH Report CSV", "error"); return; }
    if (!warehouse.trim()) { toast("Enter a warehouse code for output", "error"); return; }

    setLoading(true); setResults([]); setErrors([]); setApprovals({}); setIncludes({});

    // Vendor Inventory handling for the day:
    //   - Already rebuilt from Snowflake today → use what's in memory, or re-read
    //     the CACHE if memory's empty (e.g. after a Clear). No Snowflake hit.
    //   - Not yet rebuilt today → rebuild from Snowflake once, then use it.
    var effVendorRows = vendorRows;
    var fetchedDay = vendorFetchedAt ? new Date(vendorFetchedAt).toDateString() : "";
    var isToday = fetchedDay === new Date().toDateString();
    if (isToday) {
      // Refreshed already today — don't touch Snowflake. Load from cache only if
      // rows aren't currently in memory.
      // Also re-read if the saved copy predates the Active column.
      if (!effVendorRows || effVendorRows.length === 0 || (vendorName.indexOf("Snowflake") === 0 && !("Active" in effVendorRows[0]))) {
        toast("Loading Vendor Inventory from cache…");
        var vrc = await fetchVendorInventory();   // cached, no Snowflake
        if (vrc && vrc.length) { effVendorRows = vrc; }
        else { toast("Vendor Inventory cache is empty — hit Refresh (rebuild).", "error"); setLoading(false); return; }
      }
    } else {
      // Not refreshed today → rebuild from Snowflake once.
      toast("Refreshing Vendor Inventory from Snowflake…");
      var vr = await fetchVendorInventory("refresh");
      if (vr && vr.length) { effVendorRows = vr; }
      else { toast("Couldn't refresh Vendor Inventory from Snowflake — try the Refresh button.", "error"); setLoading(false); return; }
    }
    // Stock Items: auto-fetch from Acumatica (IN-StockItem) if not already loaded.
    // Falls back to whatever was manually uploaded. Use a local var so the fetched
    // rows are usable immediately within this run (state update is async).
    var effStockRows = stockRows;
    if (!effStockRows || effStockRows.length === 0) {
      toast("Fetching Stock Items from Acumatica…");
      var fetched = await fetchStockItems();
      if (fetched && fetched.length) { effStockRows = fetched; }
      else { toast("Couldn't fetch Stock Items from Acumatica — check your connection and try again.", "error"); setLoading(false); return; }
    }
    // Open PO lines: used to warn about stock the pharmacy may have counted before we
    // receive it. null = couldn't check, which is reported rather than hidden.
    var openPoLines = await fetchOpenPoLines();
    try {
      // Parse NDCs from pasted text — extract NDCs with dashes, skip blanks
      var ndcLines = ndcText.split("\n").map(function(l) { return l.trim(); }).filter(function(l) { return l.length > 0 && /\d/.test(l); });
      var ndcs = [];
      ndcLines.forEach(function(line) {
        // Try dashed format first (5-4-2 or 4-4-2)
        var match = line.match(/(\d{4,5}-\d{3,4}-\d{1,2})/);
        if (match) { ndcs.push(match[1]); return; }
        // Try 11-digit no-dash format
        var m2 = line.match(/(\d{11})/);
        if (m2) { ndcs.push(m2[1]); return; }
        // Fallback: clean and use whatever digits+dashes are there
        var cleaned = line.replace(/[^\d-]/g, "").trim();
        if (cleaned.length >= 8) ndcs.push(cleaned);
      });

      // Deduplicate NDCs
      var seen = {};
      ndcs = ndcs.filter(function(ndc) { if (seen[ndc]) return false; seen[ndc] = true; return true; });

      // Filter pre-parsed vendor rows by selected CSV warehouse (use the rows
      // resolved above — may be a just-completed live refresh, state is async).
      var filteredVendor = effVendorRows.filter(function(r) {
        return (r.Warehouse || "").trim() === csvWhSelected;
      });

      // Build SKU → vendor row map (SKU = NDC without dashes)
      var skuMap = {};
      filteredVendor.forEach(function(r) {
        var sku = (r.SKU || "").trim();
        // If an NDC is listed twice, don't let an inactive line replace an active one.
        if (sku && !(skuMap[sku] && ccIsInactive(r) && !ccIsInactive(skuMap[sku]))) skuMap[sku] = r;
      });

      // Open POs for this warehouse, by Inventory ID → { PO: { left, received } }
      var openPoMap = {};
      (openPoLines || []).forEach(function(l) {
        if (String(l.Warehouse || "").trim().toUpperCase() !== warehouse.trim().toUpperCase()) return;
        var id = String(l.InventoryID || "").trim(), po = String(l.OrderNbr || "").trim();
        var got = parseFloat(l.QtyOnReceipts) || 0, left = (parseFloat(l.OrderQty) || 0) - got;
        if (!id || !po || left <= 0) return;
        if (!openPoMap[id]) openPoMap[id] = {};
        if (!openPoMap[id][po]) openPoMap[id][po] = { left: 0, received: 0 };
        openPoMap[id][po].left += left; openPoMap[id][po].received += got;
      });

      // Build SFTP NDC → reported qty map (if SFTP mode)
      var sftpMap = {};
      if (isSftp && sftpRows) {
        // Inbound SFTP "Warehouse Code" values per hub warehouse.
        // TP-LI (Long Island) = NY02, TP-SD (San Diego) = CA02.
        var sftpWhMap = { "TP-CA": "CA01", "TP-NY": "NY01", "TP-OH": "OH01", "TP-TX": "TX01", "TP-LI": "NY02", "TP-SD": "CA02", "TRUEPILL_BROOKLYN": "NY01", "TRUEPILL_SEVEN_HILLS": "OH01", "TRUEPILL_HAYWARD": "CA01" };
        var sftpWhCode = sftpWhMap[csvWhSelected] || sftpWhMap[wh] || "";
        if (!sftpWhCode) {
          // Try partial match
          var csvLower = (csvWhSelected || "").toLowerCase();
          if (csvLower.indexOf("long island") >= 0) sftpWhCode = "NY02";
          else if (csvLower.indexOf("san diego") >= 0) sftpWhCode = "CA02";
          else if (csvLower.indexOf("brooklyn") >= 0 || csvLower.indexOf("ny") >= 0) sftpWhCode = "NY01";
          else if (csvLower.indexOf("seven") >= 0 || csvLower.indexOf("oh") >= 0) sftpWhCode = "OH01";
          else if (csvLower.indexOf("hayward") >= 0 || csvLower.indexOf("ca") >= 0) sftpWhCode = "CA01";
        }
        sftpRows.forEach(function(r) {
          // Filter by warehouse if we have a mapping
          if (sftpWhCode && (r["Warehouse Code"] || "").trim() !== sftpWhCode) return;
          var ndc = (r["NDC_SKU"] || "").replace(/-/g, "").trim();
          if (ndc) {
            var initialQty = parseFloat(r["Initial Sales Quantity On Hand"]) || 0;
            var holdQty = parseFloat(r["Sales Quantity On Hold"]) || 0;
            sftpMap[ndc] = Math.round((initialQty - holdQty) * 10) / 10;
          }
        });
      }

      function ccReported(sku, row) { return isSftp && sftpMap.hasOwnProperty(sku) ? sftpMap[sku] : (parseFloat(row["Reported Qty"]) || 0); }
      // NDCs of the same item where at least one is switched off but still has stock.
      // Pharmacy Admin books an off NDC's stock under a sister NDC, so each line looks
      // wrong by itself (one far over, one far under) and only the total means anything.
      // Adjusting just one of them would create a real error, so they are held together.
      var byItem = {}, sharedMap = {};
      Object.keys(skuMap).forEach(function(sku) {
        var id = String(skuMap[sku]["Manufacturer Number"] || "").trim();
        if (id) (byItem[id] = byItem[id] || []).push(sku);
      });
      Object.keys(byItem).forEach(function(id) {
        var lines = byItem[id].map(function(sku) {
          return { sku: sku, off: ccIsInactive(skuMap[sku]), reported: ccReported(sku, skuMap[sku]), stock: parseFloat(skuMap[sku]["Stock Qty"]) || 0 };
        });
        var offWithStock = lines.some(function(l) { return l.off && (l.reported > 0 || l.stock !== 0); });
        if (!offWithStock || !lines.some(function(l) { return !l.off; })) return;
        var used = lines.filter(function(l) { return l.reported !== 0 || l.stock !== 0; });
        var sum = function(k) { return Math.round(used.reduce(function(t, l) { return t + l[k]; }, 0) * 10) / 10; };
        sharedMap[id] = { lines: used, reported: sum("reported"), stock: sum("stock") };
      });

      // Build Inventory ID → Sales Unit + Base Unit maps from cached stock items
      var salesUnitMap = {};
      var baseUnitMap = {};
      effStockRows.forEach(function(r) {
        var invId = String(r["Inventory ID"] || "").trim();
        var salesUnit = String(r["Sales Unit"] || "").trim();
        var baseUnit = String(r["Base Unit"] || "").trim();
        if (invId) {
          salesUnitMap[invId] = salesUnit;
          baseUnitMap[invId] = baseUnit;
        }
      });

      // Process each NDC
      var output = [];
      var errs = [];
      var wh = warehouse.trim();

      ndcs.forEach(function(ndc) {
        var ndcClean = ndc.replace(/-/g, "");
        var vendorRow = skuMap[ndcClean];

        if (!vendorRow) {
          errs.push("NDC " + ndc + " (" + ndcClean + ") not found in Vendor Inventory for " + csvWhSelected);
          return;
        }

        var invId = (vendorRow["Manufacturer Number"] || "").trim();
        var reportedQty = Math.round((isSftp && sftpMap.hasOwnProperty(ndcClean) ? sftpMap[ndcClean] : (parseFloat(vendorRow["Reported Qty"]) || 0)) * 10) / 10;
        var stockQty = Math.round((parseFloat(vendorRow["Stock Qty"]) || 0) * 10) / 10;
        var quantity = Math.round((reportedQty - stockQty) * 10) / 10;
        var pkgSize = parseFloat(vendorRow["Package Size"]) || 0;

        // Location: GEN- or UNV- items use NDC without dashes, others use warehouse code
        var location = (invId.startsWith("GEN-") || invId.startsWith("UNV-")) ? ndcClean : wh;

        // UOM from stock items. If missing, DO NOT add the row to the output — a
        // blank UOM defaults to Base Unit in Acumatica, which could cause a badly
        // wrong adjustment if the warning is missed. Report it and skip the item so
        // it can never reach the upload template.
        var uom = salesUnitMap[invId] || "";
        if (!uom) {
          errs.push("Inventory ID " + invId + " (NDC " + ndc + ") not found in Stock Items for UOM — excluded from the adjustment sheet");
          return;
        }

        // Only an INCREASE can double-count a PO we haven't received yet.
        var pos = quantity > 0 ? openPoMap[invId] : null;
        output.push({
          inactive: ccIsInactive(vendorRow),
          shared: sharedMap[invId] || null,
          openPos: pos ? Object.keys(pos).map(function(po) { return { po: po, left: pos[po].left, received: pos[po].received }; }) : null,
          inventoryId: invId,
          warehouse: wh,
          location: location,
          quantity: quantity,
          uom: uom,
          ndc: ndc,
          ndcClean: ndcClean,
          reportedQty: reportedQty,
          stockQty: stockQty,
          pkgSize: pkgSize,
        });
      });

      // Say so when a check couldn't run, so "no warning" is never mistaken for "checked".
      if (!openPoLines) errs.push("Couldn't load open POs from Acumatica, so rows were NOT checked for stock still on an open PO");
      if (output.length > 0 && !filteredVendor.some(function(r) { return String(r["Active"] || "").trim() !== ""; })) errs.push("Vendor Inventory has no active/inactive info for this warehouse, so rows were NOT checked for inactive items");

      // If TP-DOH file is loaded, enrich each result with Daily Run Rate.
      // Recipe (changed June 2026: divisor is now days in the current month, not Days on Hand):
      //   1. drrInBase = TP-DOH Final FC units ÷ days in the CURRENT calendar month
      //      (dynamic: 28/29/30/31), expressed in TP-DOH's Main Unit of Measure
      //   2. Get TP-DOH's Main UOM for the item (from the TP-DOH row)
      //   3. Get Sales Unit for the item (from Stock Items)
      //   4. In Stock Item UOM Conversions GI, find the row where
      //      InventoryID matches AND FromUnit == TP-DOH Main UOM AND ToUnit == Sales Unit
      //   5. Multiply DRR by that row's Conversion Factor (factor is 1 for same-unit rows
      //      like PACK→PACK, which still applies as a no-op)
      // Days of Supply = Adjustment ÷ Converted DRR
      if (dohRows && dohRows.length > 0) {
        var dohMap = {};
        dohRows.forEach(function(r) {
          if (r.productCode && r.locationCode) {
            dohMap[r.productCode + "|" + r.locationCode] = r;
          }
        });
        // Days in the CURRENT calendar month (dynamic): 30 for June, 31 for July,
        // 28/29 for February. The 0th day of next month = last day of this month.
        var _now = new Date();
        var daysInCurrentMonth = new Date(_now.getFullYear(), _now.getMonth() + 1, 0).getDate();
        output.forEach(function(row) {
          var dohRow = dohMap[row.inventoryId + "|" + wh];
          if (!dohRow) { row.dailyRunRate = null; row.convertedDailyRunRate = null; return; }
          row.dohDescription = dohRow.description;
          row.dohFinalFcUnits = dohRow.finalFcUnits;
          row.dohDaysOnHand = dohRow.daysOnHand;
          // Divide Final FC units by the number of days in the current month
          // (dynamic), rather than Days on Hand.
          var finalFc = dohRow.finalFcUnits;
          if (finalFc == null || isNaN(finalFc) || daysInCurrentMonth <= 0) { row.dailyRunRate = null; row.convertedDailyRunRate = null; return; }

          // Step 1: DRR in TP-DOH's native unit = Final FC units ÷ days in current month
          var drrInBase = finalFc / daysInCurrentMonth;

          // Step 2 & 3: get the FROM unit (TP-DOH Main UOM) and TO unit (Stock Items Sales Unit)
          var mainUom = (dohRow.mainUom || "").toUpperCase();
          var salesUnit = (row.uom || "").toUpperCase();

          // Step 4: find GI row matching FromUnit=mainUom AND ToUnit=salesUnit
          var drrInSales = drrInBase;
          var convSource = "none";
          var conv = (salesUnit && uomMap && uomMap[row.inventoryId]) ? uomMap[row.inventoryId][salesUnit] : null;
          if (conv && conv.factor) {
            // Match FromUnit to TP-DOH's Main UOM when available; if Main UOM is missing
            // from the TP-DOH file (older cache), trust the GI's FromUnit (which is the
            // base unit by Acumatica convention).
            if (!mainUom || conv.fromUnit === mainUom) {
              // Step 5: multiply DRR by the GI's Conversion Factor (1 for same-unit, N otherwise)
              drrInSales = drrInBase * conv.factor;
              convSource = mainUom ? "gi" : "gi-no-mainUom";
            } else {
              convSource = "gi-uom-mismatch:" + conv.fromUnit + "≠" + mainUom;
            }
          } else if (salesUnit && row.pkgSize > 0) {
            // Fallback: Package Size from vendor CSV when GI has no matching row.
            // Only apply if Stock Items confirms Base ≠ Sales.
            var baseUnitFromStock = (baseUnitMap[row.inventoryId] || "").toUpperCase();
            if (baseUnitFromStock && baseUnitFromStock !== salesUnit) {
              drrInSales = drrInBase * row.pkgSize;
              convSource = "pkg";
            }
          }

          row.dailyRunRate = Math.round(drrInBase * 100) / 100;
          row.convertedDailyRunRate = Math.round(drrInSales * 100) / 100;
          row.drrConvSource = convSource;
        });

        // Compute Days of Supply change + flag status for each row.
        // Rules:
        //   - DoS = Adjustment / Converted DRR (positive = supply added, negative = supply removed)
        //   - Flag when |DoS| > 14 days
        //   - Also flag when Adjustment is non-zero but DRR is missing/zero (impact unknown — needs approval)
        //   - Adjustment of 0 is never flagged (no supply change either way)
        output.forEach(function(row) {
          var adj = row.quantity;
          var crr = row.convertedDailyRunRate;
          if (adj === 0) {
            row.daysOfSupply = 0;
            row.isFlagged = false;
            row.flagReason = "";
          } else if (crr == null || crr <= 0) {
            row.daysOfSupply = null;
            row.isFlagged = true;
            row.flagReason = "no DRR";
          } else {
            row.daysOfSupply = Math.round((adj / crr) * 10) / 10;
            if (Math.abs(row.daysOfSupply) > 14) {
              row.isFlagged = true;
              row.flagReason = "|DoS| > 14";
            } else {
              row.isFlagged = false;
              row.flagReason = "";
            }
          }
        });
      } else {
        // No DOH file → no flags at all
        output.forEach(function(row) {
          row.daysOfSupply = null;
          row.isFlagged = false;
          row.flagReason = "";
        });
      }

      setResults(output);
      setErrors(errs);
      sSet("cc-results", output);
      sSet("cc-errors", errs);
      toast("Processed " + output.length + " items" + (errs.length > 0 ? ", " + errs.length + " warnings" : ""));
    } catch (err) {
      toast("Error: " + err.message, "error");
    } finally {
      setLoading(false);
    }
  }

  // CC upload routing:
  //   - If no DOH file: include everything (today's behavior, no flag UI shown)
  //   - If DOH file loaded: include unflagged rows + flagged rows that have been approved
  function getUploadRows() {
    var hasDoh = dohRows && dohRows.length > 0;
    return results.filter(function(r) {
      if (!ccIncluded(r)) return false;
      if (!hasDoh) return true;
      if (!r.isFlagged) return true;
      return !!approvals[ccApprKey(r)];
    });
  }

  // CC check routing: flagged rows that have NOT been approved (only meaningful when DOH is loaded)
  function getCheckRows() {
    return results.filter(function(r) { return r.isFlagged && !approvals[ccApprKey(r)]; });
  }

  function downloadCSV() {
    var rows = getUploadRows();
    var header = "Inventory ID,Warehouse,Location,Quantity,UOM\r\n";
    var lines = rows.map(function(r) {
      return [r.inventoryId, r.warehouse, r.location, r.quantity, r.uom]
        .map(function(v) { return "\"" + String(v == null ? "" : v).replace(/"/g, '""') + "\""; }).join(",");
    });
    var csv = header + lines.join("\r\n");
    var blob = new Blob([csv], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = "CC_" + warehouse.trim() + "_" + new Date().toISOString().slice(5, 10).replace("-", "_") + ".csv"; a.click();
    URL.revokeObjectURL(url);
  }

  // ── Create an Acumatica Inventory Adjustment (on hold) from the same rows
  // the CC-upload CSV uses. Opens a confirmation modal first so the user sees
  // exactly what will be written before it fires. Zero-qty rows are excluded
  // (the server drops them too). The adjustment is left ON HOLD — created and
  // saved, never released — matching the manual paste-then-release-later flow.
  function openAdjustmentConfirm() {
    if (!cred || !cred.username || !cred.password) { toast("Acumatica credentials required", "error"); return; }
    var rows = getUploadRows().filter(function(r) { return Number(r.quantity) !== 0; });
    if (rows.length === 0) { toast("No non-zero adjustment lines to send.", "error"); return; }
    // A single CC run is one warehouse; surface any mix so the user notices.
    var whs = {};
    rows.forEach(function(r) { whs[String(r.warehouse || "").trim()] = 1; });
    var whList = Object.keys(whs);
    var wh = (warehouse && warehouse.trim()) || whList[0] || "";
    var totalQty = rows.reduce(function(s, r) { return s + Number(r.quantity); }, 0);
    var adds = rows.filter(function(r) { return Number(r.quantity) > 0; }).length;
    var removes = rows.filter(function(r) { return Number(r.quantity) < 0; }).length;
    setAdjResult(null);
    setAdjConfirm({
      rows: rows,
      warehouse: wh,
      warehouses: whList,
      description: wh + " cc adjustment",
      totalQty: Math.round(totalQty * 100) / 100,
      adds: adds,
      removes: removes,
      nInactive: rows.filter(function(r) { return r.inactive; }).length,
      nOpenPo: rows.filter(function(r) { return r.openPos; }).length,
      nShared: rows.filter(function(r) { return r.shared; }).length,
      nHeld: results.filter(function(r) { return !ccIncluded(r); }).length,
    });
  }

  async function submitAdjustment() {
    if (!adjConfirm) return;
    if (!cred || !cred.username || !cred.password) { toast("Acumatica credentials required", "error"); return; }
    setAdjSubmitting(true);
    try {
      var payload = {
        username: cred.username,
        password: cred.password,
        warehouse: adjConfirm.warehouse,
        description: adjConfirm.description,
        lines: adjConfirm.rows.map(function(r) {
          return { inventoryId: r.inventoryId, warehouse: r.warehouse, location: r.location, uom: r.uom, quantity: Number(r.quantity) };
        }),
      };
      var res = await fetch("/api/acumatica-inventory-adjustment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      var data = await res.json();
      setAdjResult(data);
      if (data && data.ok) {
        toast("Adjustment " + (data.adjustment && data.adjustment.refNbr ? data.adjustment.refNbr + " " : "") + "created (on hold)", "success");
        setAdjConfirm(null);
      } else {
        toast("Adjustment failed — see details", "error");
      }
    } catch (err) {
      setAdjResult({ ok: false, stage: "network", error: String(err) });
      toast("Adjustment failed: " + String(err), "error");
    } finally {
      setAdjSubmitting(false);
    }
  }

  function downloadDrrCSV() {
    var rows = getCheckRows();
    var header = "Inventory ID,NDC,Location Code,Description,Fuze's Counts,Our Counts,Adjustment,Daily Run Rate,Converted Daily Run Rate,Days of Supply\r\n";
    var lines = rows.map(function(r) {
      var daysOfSupply = r.daysOfSupply != null ? r.daysOfSupply : "";
      return [
        r.inventoryId,
        r.ndc,
        r.warehouse,
        r.dohDescription || "",
        r.reportedQty,
        r.stockQty,
        r.quantity,
        r.dailyRunRate != null ? r.dailyRunRate : "",
        r.convertedDailyRunRate != null ? r.convertedDailyRunRate : "",
        daysOfSupply,
      ].map(function(v) { return "\"" + String(v == null ? "" : v).replace(/"/g, '""') + "\""; }).join(",");
    });
    var csv = header + lines.join("\r\n");
    var blob = new Blob([csv], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = "CC_Check_" + warehouse.trim() + "_" + new Date().toISOString().slice(5, 10).replace("-", "_") + ".csv"; a.click();
    URL.revokeObjectURL(url);
  }

  return <div>
    <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 14, marginBottom: 20 }}>Generate cycle count adjustment CSVs from Pharm Admin data and Stock Items.</p>

    <div style={S.card}>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
        <div>
          <div style={{ fontSize: 14, color: "var(--text-2,#374151)", fontWeight: 600, marginBottom: 8 }}>1. Paste NDC List</div>
          <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 6 }}>Copy the NDC column from your Google Sheet and paste below</div>
          <textarea value={ndcText} onChange={function(e) { setNdcText(e.target.value); sSet("cc-ndc-text", e.target.value); }} placeholder={"68462-0128-01\n68462-0129-01\n43547-0336-10\n..."} rows={8} style={Object.assign({}, S.inp, { resize: "vertical", fontFamily: "monospace", fontSize: 12 })} />
          {ndcText.trim() && (function() { var lines = ndcText.trim().split("\n").filter(function(l) { return l.trim(); }); var u = {}; lines.forEach(function(l) { u[l.trim()] = 1; }); var total = lines.length, unique = Object.keys(u).length; return <p style={{ color: "#059669", fontSize: 12, marginTop: 6 }}>{"✓"} {unique} NDCs pasted{total > unique ? " (" + (total - unique) + " duplicate" + (total - unique > 1 ? "s" : "") + " removed)" : ""}</p>; })()}
        </div>
        <div>
          <div style={{ fontSize: 14, color: "var(--text-2,#374151)", fontWeight: 600, marginBottom: 8 }}>2. Warehouse Code</div>
          <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 6 }}>Type the warehouse code for the output (e.g. TP-NY, TP-OH)</div>
          <input value={warehouse} onChange={function(e) { setWarehouse(e.target.value); sSet("cc-warehouse", e.target.value); }} placeholder="TP-NY" style={Object.assign({}, S.inp, { maxWidth: 200 })} />

          <div style={{ fontSize: 14, color: "var(--text-2,#374151)", fontWeight: 600, marginBottom: 10, marginTop: 20, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            3. Vendor Inventory
            <button onClick={async function() {
              if (vendorRefreshing) return;
              setVendorRefreshing(true);
              toast("Rebuilding Vendor Inventory from Snowflake…");
              try {
                var vr = await fetchVendorInventory("refresh");
                if (vr && vr.length) toast("Vendor Inventory refreshed — " + vr.length.toLocaleString() + " rows", "success");
                else toast("Refresh failed — try again in a moment.", "error");
              } finally { setVendorRefreshing(false); }
            }} disabled={vendorRefreshing} title="Rebuilds the shared Vendor Inventory from Snowflake — also freshens the Vendor Inventory tab" style={{ background: vendorRefreshing ? "rgba(20,184,166,0.08)" : "transparent", border: "1px solid " + TOOL_COLOR, color: TOOL_COLOR, cursor: vendorRefreshing ? "wait" : "pointer", fontSize: 11, fontWeight: 600, padding: "3px 10px", borderRadius: 6, fontFamily: "'Varela Round', sans-serif", display: "inline-flex", alignItems: "center", gap: 6, opacity: vendorRefreshing ? 0.85 : 1 }}>{vendorRefreshing ? <><Spinner color={TOOL_COLOR} size={11} /> Rebuilding…</> : <>{"↻"} Refresh (rebuild)</>}</button>
            {(function() {
              if (!vendorFetchedAt) return <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-faint,#9CA3AF)" }}>not refreshed yet today</span>;
              var d = new Date(vendorFetchedAt);
              var isToday = d.toDateString() === new Date().toDateString();
              var when = isToday
                ? "today " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
                : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
              return <span style={{ fontSize: 11, fontWeight: 400, color: isToday ? "#059669" : "#D97706" }}>Last refreshed: {when}{isToday ? "" : " (stale — will refresh on Generate)"}</span>;
            })()}
          </div>
          {vendorRows ? <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", background: "rgba(5,150,105,0.06)", border: "1px solid rgba(5,150,105,0.2)", borderRadius: 10, fontSize: 12.5, color: "#059669", marginBottom: 8 }}>
            <span>{"✓"} {vendorName || "Vendor Inventory"} — {vendorRows.length.toLocaleString()} rows loaded{vendorFetchedAt && new Date(vendorFetchedAt).toDateString() === new Date().toDateString() ? " · refreshed today" : ""}</span>
          </div> : <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", background: "rgba(107,114,128,0.06)", border: "1px solid rgba(107,114,128,0.2)", borderRadius: 10, fontSize: 12.5, color: "var(--text-muted,#6B7280)", marginBottom: 8 }}>
            <span>No Vendor Inventory loaded yet. Hit <strong>Refresh (rebuild)</strong> above — or it'll refresh automatically when you Generate.</span>
          </div>}
          <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 4 }}>Select warehouse:</div>
          <select className="morph-select" value={csvWhSelected} onChange={function(e) { setCsvWhSelected(e.target.value); sSet("cc-vendor-wh-selected", e.target.value); }} disabled={!csvWarehouses.length} style={Object.assign({}, S.inp, { maxWidth: 280, cursor: csvWarehouses.length ? "pointer" : "not-allowed" })}>
            <option value="">{csvWarehouses.length ? "— Select —" : "Loading…"}</option>
            {csvWarehouses.filter(function(w) { return String(w).toUpperCase().indexOf("EXP_") !== 0; }).map(function(w) { return <option key={w} value={w}>{w} ({(csvWhCounts[w] || 0).toLocaleString()} rows)</option>; })}
          </select>

          {isSftp && <div>
            <div style={{ fontSize: 14, color: "var(--text-2,#374151)", fontWeight: 600, marginBottom: 8, marginTop: 20 }}>4. SFTP BOH Report CSV</div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 6 }}>Upload the Fuze SFTP BOH report. Reported Qty = Initial Sales Qty On Hand − Sales Qty On Hold</div>
            {sftpFile && sftpRows ? <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "rgba(5,150,105,0.06)", border: "1px solid rgba(5,150,105,0.2)", borderRadius: 10 }}>
                <span style={{ color: "#059669", fontSize: 13 }}>{"✓"} {sftpFile.name} — {sftpRows.length.toLocaleString()} items</span>
                <button onClick={function() { setSftpFile(null); setSftpRows(null); }} style={{ background: "transparent", border: "none", color: "var(--text-faint,#9CA3AF)", cursor: "pointer", fontSize: 16, lineHeight: 1, padding: "0 4px" }}>{"×"}</button>
              </div>
            </div> : <DropZone accept=".csv" label="SFTP BOH Report" sublabel="Drop CSV or click to browse" icon="spreadsheet" color={TOOL_COLOR} onFiles={function(files) { handleSftpUpload(files[0]); }} />}
          </div>}

          <div style={{ fontSize: 14, color: "var(--text-2,#374151)", fontWeight: 600, marginBottom: 8, marginTop: 20, display: "flex", alignItems: "center", gap: 6 }}>{isSftp ? "5" : "4"}. TP-DOH Netstock File <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-faint,#9CA3AF)" }}>(optional, resets daily)</span></div>
          <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 6 }}>Provides Daily Run Rate (Final FC units ÷ days in current month) for a second export. Reupload each day.</div>
          {dohRows && dohMeta ? <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "rgba(20,184,166,0.08)", border: "1px solid rgba(20,184,166,0.25)", borderRadius: 10 }}>
              <span style={{ color: TOOL_COLOR, fontSize: 13 }}>{"✓"} {dohMeta.name} — {dohMeta.count.toLocaleString()} items (loaded {dohMeta.date})</span>
              <button onClick={function() { setDohRows(null); setDohMeta(null); try { localStorage.removeItem("tpdoh-cache-v2"); } catch (e) {} }} style={{ background: "transparent", border: "none", color: "var(--text-faint,#9CA3AF)", cursor: "pointer", fontSize: 16, lineHeight: 1, padding: "0 4px", marginLeft: "auto" }}>{"×"}</button>
            </div>
            <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", marginTop: 6, paddingLeft: 4 }}>
              UOM conversions: {
                uomMapStatus === "idle" ? "not loaded (set Acumatica creds)" :
                uomMapStatus === "loading" ? "loading..." :
                uomMapStatus === "failed" ? "failed to load" :
                uomMapStatus.indexOf("loaded:") === 0 ? (uomMapStatus.split(":")[1] + " items from Acumatica GI") :
                uomMapStatus
              }
            </div>
            <label style={{ display: "inline-block", marginTop: 8, fontSize: 12, color: TOOL_COLOR, cursor: "pointer", textDecoration: "underline" }}>
              {dohLoading ? "Uploading..." : "Replace with new file"}
              <input type="file" accept=".xlsx,.xls" onChange={function(e) { if (e.target.files[0]) handleDohUpload(e.target.files[0]); }} style={{ display: "none" }} disabled={dohLoading} />
            </label>
          </div> : <div>
            <DropZone accept=".xlsx,.xls" label="TP-DOH Netstock File" sublabel="Drop XLSX or click to browse" icon="spreadsheet" color={TOOL_COLOR} disabled={dohLoading} onFiles={function(files) { handleDohUpload(files[0]); }} />
            {dohLoading && <p style={{ color: TOOL_COLOR, fontSize: 12, marginTop: 6 }}>Parsing...</p>}
          </div>}

          <div style={{ fontSize: 14, color: "var(--text-2,#374151)", fontWeight: 600, marginBottom: 8, marginTop: 20, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {isSftp ? "6" : "5"}. Stock Items <span style={{ fontSize: 11, fontWeight: 500, color: "#059669", background: "rgba(5,150,105,0.1)", padding: "2px 8px", borderRadius: 10 }}>auto-fetched</span>
            {stockMeta && <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted,#6B7280)" }}>{"— " + stockMeta.count.toLocaleString() + " items, last fetched " + stockMeta.date}</span>}
          </div>
        </div>
      </div>

      <div style={{ marginTop: 20, display: "flex", gap: 10, alignItems: "center" }}>
        <button onClick={processData} disabled={loading} style={Object.assign({}, S.btn(), { padding: "10px 20px", opacity: loading ? 0.5 : 1 })}>
          {loading ? "Processing..." : "Generate Cycle Count"}
        </button>
        {results.length > 0 && <button onClick={openAdjustmentConfirm} title="Create the adjustment directly in Acumatica, on hold (not released) for your review" style={{ background: "#047857", color: "#FFFFFF", border: "none", padding: "10px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6 }}>→ Create adjustment in Acumatica</button>}
        {results.length > 0 && <button onClick={downloadCSV} style={Object.assign({}, S.btn("ghost"), { padding: "10px 16px" })}><IconDL /> CC upload{getUploadRows().length !== results.length || (dohRows && dohRows.length > 0) ? " (" + getUploadRows().length + ")" : ""}</button>}
        {results.length > 0 && dohRows && dohRows.length > 0 && getCheckRows().length > 0 && <button onClick={downloadDrrCSV} style={Object.assign({}, S.btn("ghost"), { padding: "10px 16px" })}><IconDL /> CC check ({getCheckRows().length})</button>}
        {results.length > 0 && <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{results.length} items</span>}
        {(ndcText.trim() || vendorFile || results.length > 0) && <button onClick={function() { clearAll(true); }} style={Object.assign({}, S.btn("ghost"), { padding: "10px 16px", marginLeft: "auto" })}><IconTrash /> Clear</button>}
      </div>
    </div>

    {errors.length > 0 && <div style={{ marginBottom: 16 }}>
      {errors.map(function(err, i) {
        return <div key={i} style={{ background: "rgba(217,119,6,0.08)", border: "1px solid rgba(217,119,6,0.2)", borderRadius: 10, padding: "8px 14px", marginBottom: 6, fontSize: 13, color: "#D97706" }}>{"⚠"} {err}</div>;
      })}
    </div>}

    {results.length > 0 && (function() {
      var hasDoh = dohRows && dohRows.length > 0;
      // Order: rows still "to be checked" (flagged AND not yet approved) float to the top.
      // Everything else — unflagged rows AND flagged rows already checked off — drops below
      // in the SAME order as the pasted NDC list / export, so a row you check off moves out
      // of the top section and slots back into export order (where it stays highlighted).
      var sortedResults = results.slice();
      if (hasDoh) {
        var withIdx = sortedResults.map(function(r, idx) { return { r: r, idx: idx }; });
        withIdx.sort(function(a, b) {
          var aNeeds = a.r.isFlagged && !approvals[ccApprKey(a.r)];
          var bNeeds = b.r.isFlagged && !approvals[ccApprKey(b.r)];
          if (aNeeds !== bNeeds) return aNeeds ? -1 : 1;
          return a.idx - b.idx;
        });
        sortedResults = withIdx.map(function(x) { return x.r; });
      }
      var flaggedCount = sortedResults.filter(function(r) { return r.isFlagged; }).length;
      function toggleApproval(invId) {
        var u = Object.assign({}, approvals);
        if (u[invId]) { delete u[invId]; } else { u[invId] = true; }
        setApprovals(u);
      }
      // Header checkbox: if currently all flagged rows are approved → unapprove all;
      // otherwise (none or some approved) → approve all. Mirrors standard inbox UX.
      var flaggedRows = sortedResults.filter(function(r) { return r.isFlagged; });
      var approvedFlaggedCount = flaggedRows.filter(function(r) { return !!approvals[ccApprKey(r)]; }).length;
      var allApproved = flaggedRows.length > 0 && approvedFlaggedCount === flaggedRows.length;
      var someApproved = approvedFlaggedCount > 0 && !allApproved;
      function toggleApproveAll() {
        var u = Object.assign({}, approvals);
        if (allApproved) {
          // Currently checked → uncheck → clear all flagged approvals
          flaggedRows.forEach(function(r) { delete u[ccApprKey(r)]; });
        } else {
          // Unchecked or mixed → check → approve all flagged
          flaggedRows.forEach(function(r) { u[ccApprKey(r)] = true; });
        }
        setApprovals(u);
      }
      var inactiveCount = results.filter(function(r) { return r.inactive; }).length;
      var openPoCount = results.filter(function(r) { return r.openPos; }).length;
      var sharedItems = {}; results.forEach(function(r) { if (r.shared) sharedItems[r.inventoryId] = 1; });
      var sharedCount = Object.keys(sharedItems).length;
      var hasWarn = inactiveCount > 0 || openPoCount > 0 || sharedCount > 0;
      return <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto", maxHeight: "calc(100vh - 300px)" })}>
        {hasDoh && flaggedCount > 0 && <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px", background: "rgba(220,38,38,0.04)", borderBottom: "1px solid rgba(220,38,38,0.15)", fontSize: 12, color: "var(--text-muted,#6B7280)" }}>
          <span style={{ color: "#DC2626", fontWeight: 600 }}>{"⚠"} {flaggedCount} flagged ({"|"}DoS{"|"} {">"} 14 days or unknown DRR)</span>
          <span style={{ color: "var(--text-faint,#9CA3AF)" }}>{"·"}</span>
          <span>Check to approve for CC upload; leave unchecked to route to CC check.</span>
        </div>}
        {hasWarn && <div style={{ padding: "10px 14px", background: "rgba(217,119,6,0.06)", borderBottom: "1px solid rgba(217,119,6,0.2)", fontSize: 12, color: "var(--text-muted,#6B7280)", lineHeight: 1.6 }}>
          {inactiveCount > 0 && <div><strong style={{ color: "#D97706" }}>{"⚠"} {inactiveCount} inactive in Pharmacy Admin</strong> {"·"} counts may be stale, so {inactiveCount === 1 ? "it is" : "they are"} left out of the adjustment unless you tick Include.</div>}
          {sharedCount > 0 && <div><strong style={{ color: "#D97706" }}>{"⚠"} {sharedCount} {sharedCount === 1 ? "item" : "items"} with stock split across NDCs</strong> {"·"} one NDC is off, so its stock may be sitting under a sister NDC. All of its rows are left out together. Turn the vendor supply on, wait, then Refresh and Generate again.</div>}
          {openPoCount > 0 && <div><strong style={{ color: "#D97706" }}>{"⚠"} {openPoCount} with an open PO here</strong> {"·"} if the pharmacy already counted that stock, adjusting now and receiving later counts it twice. Untick Include to hold {openPoCount === 1 ? "it" : "one"} back.</div>}
        </div>}
        <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0 }}>
          <thead><tr>
            {hasWarn && <th style={Object.assign({}, S.th, { width: 60, textAlign: "center" })}>Include</th>}
            {hasWarn && <th style={S.th}>Warning</th>}
            {hasDoh && <th style={Object.assign({}, S.th, { width: 60, textAlign: "center" })}>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
                <span>Approve</span>
                {flaggedRows.length > 0 && <input type="checkbox" className="hub-native" checked={allApproved} ref={function(el) { if (el) el.indeterminate = someApproved; }} onChange={toggleApproveAll} title={allApproved ? "Uncheck all" : "Approve all flagged"} style={{ cursor: "pointer", width: 14, height: 14 }} />}
              </div>
            </th>}
            {["Inventory ID", "Warehouse", "Location", "UOM", "NDC", "Reported Qty", "Stock Qty", "Adjustment Quantity"].map(function(h) { return <th key={h} style={S.th}>{h}</th>; })}
            {hasDoh && <th style={S.th}>DRR</th>}
            {hasDoh && <th style={S.th}>Days of Supply</th>}
          </tr></thead>
          <tbody>{sortedResults.map(function(r, i) {
            var approved = !!approvals[ccApprKey(r)];
            var needsCheck = r.isFlagged && !approved;
            var rowBg, borderLeft;
            if (needsCheck) { rowBg = "rgba(220,38,38,0.06)"; borderLeft = "3px solid #DC2626"; }
            else if (r.isFlagged && approved) { rowBg = "rgba(5,150,105,0.10)"; borderLeft = "3px solid #059669"; }
            else { rowBg = "transparent"; borderLeft = "3px solid transparent"; }
            // Divider after the last "to be checked" (unapproved flagged) row, separating
            // the to-check section from the rest (which is in pasted-NDC / export order).
            var nextNeedsCheck = (i + 1 < sortedResults.length) && sortedResults[i + 1].isFlagged && !approvals[ccApprKey(sortedResults[i + 1])];
            var isLastNeedsCheck = hasDoh && needsCheck && (i + 1 < sortedResults.length) && !nextNeedsCheck;
            var borderBottom = isLastNeedsCheck ? "2px solid rgba(220,38,38,0.2)" : undefined;
            var dosDisplay = r.daysOfSupply == null ? "—" : (r.daysOfSupply > 0 ? "+" : "") + r.daysOfSupply.toFixed(1);
            var dosColor = r.daysOfSupply == null ? "#DC2626" : (Math.abs(r.daysOfSupply) > 14 ? "#DC2626" : "var(--text-2,#374151)");
            var warned = ccHasWarn(r), included = ccIncluded(r);
            return <tr key={i} style={{ background: rowBg, borderBottom: borderBottom, borderLeft: borderLeft, opacity: included ? 1 : 0.55 }}>
              {hasWarn && <td style={Object.assign({}, S.td, { textAlign: "center" })}>{warned ? <input type="checkbox" className="hub-native" checked={included} title={included ? "Untick to leave this row out" : "Tick to include this row anyway"} onChange={function() { var u = Object.assign({}, includes); (r.shared ? results.filter(function(x) { return x.shared && x.inventoryId === r.inventoryId; }) : [r]).forEach(function(x) { u[ccApprKey(x)] = !included; }); setIncludes(u); }} style={{ cursor: "pointer", width: 16, height: 16 }} /> : <span style={{ color: "var(--text-faint,#D1D5DB)" }}>{"—"}</span>}</td>}
              {hasWarn && <td style={Object.assign({}, S.td, { fontSize: 12, color: "var(--warn-text,#B45309)", minWidth: 150 })}>
                {r.inactive && <div style={{ fontWeight: 600 }}>Inactive</div>}
                {r.shared && <div title={r.shared.lines.map(function(l) { return l.sku + (l.off ? " (off)" : "") + ": reported " + l.reported + ", stock " + l.stock; }).join("\n")} style={{ cursor: "help" }}>
                  <strong>Shared stock</strong>: {r.shared.reported.toLocaleString()} reported vs {r.shared.stock.toLocaleString()} in stock across {r.shared.lines.length} NDCs
                  {r.shared.lines.filter(function(l) { return !results.some(function(x) { return x.ndcClean === l.sku; }); }).map(function(l) { return <div key={l.sku}>Not in your list: {l.sku}{l.off ? " (off)" : ""}</div>; })}
                </div>}
                {r.openPos && r.openPos.map(function(p) { return <div key={p.po}><strong>{p.po}</strong>: {p.left} not received{p.received > 0 ? " (" + p.received + " received)" : ""}</div>; })}
              </td>}
              {hasDoh && <td style={Object.assign({}, S.td, { textAlign: "center" })}>{r.isFlagged ? <input type="checkbox" className="hub-native" checked={approved} onChange={function() { toggleApproval(ccApprKey(r)); }} style={{ cursor: "pointer", width: 16, height: 16 }} /> : <span style={{ color: "var(--text-faint,#D1D5DB)" }}>{"—"}</span>}</td>}
              <td style={Object.assign({}, S.td, { color: r.inventoryId.startsWith("GEN-") ? "#059669" : r.inventoryId.startsWith("UNV-") ? "#2563EB" : "var(--text-2,#374151)" })}>{r.inventoryId}</td>
              <td style={S.td}>{r.warehouse}</td>
              <td style={S.td}>{r.location}</td>
              <td style={S.td}>{r.uom}</td>
              <td style={Object.assign({}, S.td, { color: "var(--text-muted,#6B7280)" })}>{r.ndc}</td>
              <td style={Object.assign({}, S.td, { color: "var(--text-muted,#6B7280)" })}>{r.reportedQty.toFixed(1)}</td>
              <td style={Object.assign({}, S.td, { color: "var(--text-muted,#6B7280)" })}>{r.stockQty.toFixed(1)}</td>
              <td style={Object.assign({}, S.td, { color: r.quantity < 0 ? "#DC2626" : "var(--text-2,#374151)" })}>{r.quantity.toFixed(1)}</td>
              {hasDoh && <td style={Object.assign({}, S.td, { color: "var(--text-muted,#6B7280)", fontSize: 12 })}>{r.convertedDailyRunRate != null ? r.convertedDailyRunRate : "—"}</td>}
              {hasDoh && <td style={Object.assign({}, S.td, { color: dosColor, fontWeight: r.isFlagged ? 600 : 400, fontSize: 12 })}>{dosDisplay}{r.flagReason === "no DRR" ? " (no DRR)" : ""}</td>}
            </tr>;
          })}</tbody>
        </table>
      </div>;
    })()}

    {adjConfirm && <div onClick={function() { if (!adjSubmitting) setAdjConfirm(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
      <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 12, padding: 24, width: 520, maxWidth: "92vw", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
        <div style={{ fontSize: 17, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 4 }}>Create inventory adjustment in Acumatica</div>
        <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)", marginBottom: 16 }}>This creates one adjustment <strong>on hold</strong> — saved in Acumatica but <strong>not released</strong>. Review and release it yourself.</div>
        <div style={{ background: "var(--panel-2,#F9FAFB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "12px 14px", fontSize: 13, color: "var(--text-2,#374151)", marginBottom: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}><span style={{ color: "var(--text-muted,#6B7280)" }}>Warehouse</span><span style={{ fontWeight: 600 }}>{adjConfirm.warehouse || "—"}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}><span style={{ color: "var(--text-muted,#6B7280)" }}>Description</span><span style={{ fontWeight: 600 }}>{adjConfirm.description}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}><span style={{ color: "var(--text-muted,#6B7280)" }}>Lines</span><span style={{ fontWeight: 600 }}>{adjConfirm.rows.length} ({adjConfirm.adds} add, {adjConfirm.removes} remove)</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}><span style={{ color: "var(--text-muted,#6B7280)" }}>Net qty change</span><span style={{ fontWeight: 600, color: adjConfirm.totalQty < 0 ? "#DC2626" : "#059669" }}>{adjConfirm.totalQty > 0 ? "+" : ""}{adjConfirm.totalQty}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}><span style={{ color: "var(--text-muted,#6B7280)" }}>Status on create</span><span style={{ fontWeight: 600, color: "#D97706" }}>On Hold (not released)</span></div>
        </div>
        {(adjConfirm.nInactive > 0 || adjConfirm.nShared > 0 || adjConfirm.nOpenPo > 0 || adjConfirm.nHeld > 0) && <div style={{ background: "rgba(217,119,6,0.08)", border: "1px solid rgba(217,119,6,0.25)", borderRadius: 8, padding: "8px 12px", fontSize: 12, color: "var(--warn-text,#B45309)", marginBottom: 14, lineHeight: 1.6 }}>
          {adjConfirm.nInactive > 0 && <div>{"⚠"} Includes {adjConfirm.nInactive} inactive {adjConfirm.nInactive === 1 ? "item" : "items"}. Counts may be stale.</div>}
          {adjConfirm.nShared > 0 && <div>{"⚠"} Includes {adjConfirm.nShared} {adjConfirm.nShared === 1 ? "row" : "rows"} whose stock is shared with an NDC that is off. Check the item total in Acumatica first.</div>}
          {adjConfirm.nOpenPo > 0 && <div>{"⚠"} Includes {adjConfirm.nOpenPo} {adjConfirm.nOpenPo === 1 ? "item" : "items"} with an open PO at this warehouse. Check for double-counting.</div>}
          {adjConfirm.nHeld > 0 && <div>{adjConfirm.nHeld} warned {adjConfirm.nHeld === 1 ? "row is" : "rows are"} left out.</div>}
        </div>}
        {adjConfirm.warehouses && adjConfirm.warehouses.length > 1 && <div style={{ background: "rgba(220,38,38,0.06)", border: "1px solid rgba(220,38,38,0.25)", borderRadius: 8, padding: "8px 12px", fontSize: 12, color: "var(--err-text,#B91C1C)", marginBottom: 14 }}>{"⚠"} These rows span {adjConfirm.warehouses.length} warehouses ({adjConfirm.warehouses.join(", ")}). An adjustment is single-warehouse — all lines will post under <strong>{adjConfirm.warehouse}</strong>. Fix the data if that's wrong.</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
          <button onClick={function() { if (!adjSubmitting) setAdjConfirm(null); }} disabled={adjSubmitting} style={{ background: "transparent", color: "var(--text-muted,#6B7280)", border: "1px solid var(--border,#E5E7EB)", padding: "9px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: adjSubmitting ? "not-allowed" : "pointer" }}>Cancel</button>
          <button onClick={submitAdjustment} disabled={adjSubmitting} style={{ background: adjSubmitting ? "#9CA3AF" : "#047857", color: "#FFFFFF", border: "none", padding: "9px 18px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: adjSubmitting ? "not-allowed" : "pointer" }}>{adjSubmitting ? "Creating…" : "Create on hold"}</button>
        </div>
      </div>
    </div>}

    {adjResult && <div onClick={function() { setAdjResult(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
      <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 12, padding: 24, width: 520, maxWidth: "92vw", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
        {adjResult.ok ? <>
          <div style={{ fontSize: 17, fontWeight: 700, color: "#047857", marginBottom: 8 }}>✓ Adjustment created</div>
          <div style={{ fontSize: 13, color: "var(--text-2,#374151)", lineHeight: 1.7 }}>
            <div><strong>{adjResult.adjustment && adjResult.adjustment.refNbr ? adjResult.adjustment.refNbr : "(reference pending)"}</strong> — {adjResult.adjustment && adjResult.adjustment.description}</div>
            <div>{adjResult.adjustment && adjResult.adjustment.lineCount} lines, net qty {adjResult.adjustment && adjResult.adjustment.totalQty}</div>
            <div style={{ color: "#D97706", fontWeight: 600 }}>Status: On Hold — open it in Acumatica (Adjustments, IN303000) to review and release.</div>
          </div>
        </> : <>
          <div style={{ fontSize: 17, fontWeight: 700, color: "#DC2626", marginBottom: 8 }}>⚠ Adjustment failed</div>
          <div style={{ fontSize: 13, color: "var(--text-2,#374151)", marginBottom: 8 }}>Stage: {adjResult.stage}{adjResult.status ? " · HTTP " + adjResult.status : ""}. Nothing was created.</div>
          {adjResult.errorDetails && adjResult.errorDetails.length > 0 && <div style={{ background: "var(--tint-red,#FEF2F2)", border: "1px solid #FECACA", borderRadius: 8, padding: "10px 12px", fontSize: 12, color: "var(--err-text,#991B1B)", fontFamily: "monospace", whiteSpace: "pre-wrap", maxHeight: 220, overflow: "auto" }}>{adjResult.errorDetails.join("\n")}</div>}
          {!adjResult.errorDetails && (adjResult.error || adjResult.rawBody) && <div style={{ background: "var(--tint-red,#FEF2F2)", border: "1px solid #FECACA", borderRadius: 8, padding: "10px 12px", fontSize: 12, color: "var(--err-text,#991B1B)", fontFamily: "monospace", whiteSpace: "pre-wrap", maxHeight: 220, overflow: "auto" }}>{adjResult.error || adjResult.rawBody}</div>}
        </>}
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
          <button onClick={function() { setAdjResult(null); }} style={{ background: "#047857", color: "#FFFFFF", border: "none", padding: "9px 18px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Close</button>
        </div>
      </div>
    </div>}
  </div>;
}

function POImportTool(props) {
  var toast = props.toast, cred = props.cred, ok = props.ok, lp = props.lp;
  var TOOL_COLOR = "#06B6D4";

  var _vendor = useState("other"), vendor = _vendor[0], setVendor = _vendor[1];
  var _pdfs = useState([]), pdfs = _pdfs[0], setPdfs = _pdfs[1];
  var _mckPaste = useState(""), mckPaste = _mckPaste[0], setMckPaste = _mckPaste[1];
  var _mckParsed = useState(null), mckParsed = _mckParsed[0], setMckParsed = _mckParsed[1];
  var _mckFile = useState(null), mckFile = _mckFile[0], setMckFile = _mckFile[1];
  var _mckFileLoading = useState(false), mckFileLoading = _mckFileLoading[0], setMckFileLoading = _mckFileLoading[1];
  var _mckPortalPrices = useState({}), mckPortalPrices = _mckPortalPrices[0], setMckPortalPrices = _mckPortalPrices[1];
  var _loading = useState(false), loading = _loading[0], setLoading = _loading[1];
  var _results = useState([]), results = _results[0], setResults = _results[1];
  var _screenshotQtys = useState({}), screenshotQtys = _screenshotQtys[0], setScreenshotQtys = _screenshotQtys[1];
  var _editedPrices = useState({}), editedPrices = _editedPrices[0], setEditedPrices = _editedPrices[1];
  var _mckWarnings = useState([]), mckWarnings = _mckWarnings[0], setMckWarnings = _mckWarnings[1];
  var _error = useState(null), error = _error[0], setError = _error[1];
  var _statedAmts = useState({}), statedAmounts = _statedAmts[0], setStatedAmounts = _statedAmts[1];
  var _ndcMap = useState(null), ndcMap = _ndcMap[0], setNdcMap = _ndcMap[1];
  var _ndcLoading = useState(false), ndcLoading = _ndcLoading[0], setNdcLoading = _ndcLoading[1];
  var _pkgSizeRefMap = useState(null), pkgSizeRefMap = _pkgSizeRefMap[0], setPkgSizeRefMap = _pkgSizeRefMap[1];
  var _activeFileTab = useState(null), activeFileTab = _activeFileTab[0], setActiveFileTab = _activeFileTab[1];
  var _flagThreshold = useState(40), flagThreshold = _flagThreshold[0], setFlagThreshold = _flagThreshold[1];
  // Acumatica auto-create state
  var _acuCreateLoading = useState(false), acuCreateLoading = _acuCreateLoading[0], setAcuCreateLoading = _acuCreateLoading[1];
  // Live progress tracker for the Create PO + add to tracker flow. Shape:
  // { steps: [{ id, label, status: "pending"|"active"|"done"|"failed"|"skipped", detail }], items: [...], itemsOpen: bool }
  var _createProgress = useState(null), createProgress = _createProgress[0], setCreateProgress = _createProgress[1];
  var _ndcSecOpen = useState(false), ndcSecOpen = _ndcSecOpen[0], setNdcSecOpen = _ndcSecOpen[1];
  function progStep(id, status, detail) {
    setCreateProgress(function(prev) {
      if (!prev) return prev;
      var steps = prev.steps.map(function(s) { return s.id === id ? Object.assign({}, s, { status: status, detail: detail != null ? detail : s.detail }) : s; });
      return Object.assign({}, prev, { steps: steps });
    });
  }
  // Renders the live step tracker (used inside the create results modal). Shows each
  // step with a spinner (active) / checkmark (done) / x (failed) / dash (skipped).
  function renderProgressSteps(TOOL_COLOR) {
    if (!createProgress) return null;
    var steps = createProgress.steps || [];
    var allDone = steps.every(function(s) { return s.status === "done" || s.status === "skipped" || s.status === "failed"; });
    var anyFailed = steps.some(function(s) { return s.status === "failed"; });
    return <div style={{ marginBottom: 16, border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "14px 16px", background: "#FbFcFd" }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 10 }}>{allDone ? (anyFailed ? "Finished with issues" : "All steps complete") : "Working…"}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
        {steps.map(function(s) {
          var icon, iconColor;
          if (s.status === "done") { icon = "✓"; iconColor = "#059669"; }
          else if (s.status === "failed") { icon = "✕"; iconColor = "#DC2626"; }
          else if (s.status === "skipped") { icon = "–"; iconColor = "#9CA3AF"; }
          else if (s.status === "active") { icon = "spin"; iconColor = TOOL_COLOR; }
          else { icon = "○"; iconColor = "var(--text-faint,#D1D5DB)"; }
          return <div key={s.id} style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
            <div style={{ width: 18, height: 18, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", marginTop: 1 }}>
              {icon === "spin"
                ? <div style={{ width: 14, height: 14, border: "2px solid " + TOOL_COLOR, borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                : <span style={{ color: iconColor, fontSize: 14, fontWeight: 700, lineHeight: 1 }}>{icon}</span>}
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 12.5, fontWeight: s.status === "active" ? 700 : 500, color: s.status === "pending" ? "#9CA3AF" : "var(--text,#1F2937)" }}>{s.label}</div>
              {s.detail && <div style={{ fontSize: 11, color: s.status === "failed" ? "#DC2626" : "var(--text-muted,#6B7280)", marginTop: 1 }}>{s.detail}</div>}
            </div>
          </div>;
        })}
      </div>
    </div>;
  }
  var _acuCreateConfirm = useState(null), acuCreateConfirm = _acuCreateConfirm[0], setAcuCreateConfirm = _acuCreateConfirm[1];
  var _acuCreateResult = useState(null), acuCreateResult = _acuCreateResult[0], setAcuCreateResult = _acuCreateResult[1];
  // Tracks what has completed for the current parsed batch, so the primary button
  // locks after its action runs (whether that was a create, a tracker-add, or
  // both) and the result popup can report tracker outcome + errors. Reset on a
  // fresh parse or Clear.
  var _batchDone = useState(null), batchDone = _batchDone[0], setBatchDone = _batchDone[1];
  var _trackerPreview = useState(null), trackerPreview = _trackerPreview[0], setTrackerPreview = _trackerPreview[1];
  var _trackerBusy = useState(false), trackerBusy = _trackerBusy[0], setTrackerBusy = _trackerBusy[1];
  var _trackerAdded = useState(null), trackerAdded = _trackerAdded[0], setTrackerAdded = _trackerAdded[1];
  // Unified post-parse status: where each parsed PO already lives (tracker /
  // Acumatica / both / neither). Drives the single adaptive action button.
  var _poStatus = useState(null), poStatus = _poStatus[0], setPoStatus = _poStatus[1];
  var _poStatusBusy = useState(false), poStatusBusy = _poStatusBusy[0], setPoStatusBusy = _poStatusBusy[1];
  var _showAdvanced = useState(false), showAdvanced = _showAdvanced[0], setShowAdvanced = _showAdvanced[1];

  // ── Sub-tabs: the PO Translator vs. a one-off Price Check tool ──
  var _subTab = useState("translator"), subTab = _subTab[0], setSubTab = _subTab[1];
  // ── Net New items list: GEN- items found on PURCH - Net New Item List at parse
  // time. Persisted in KV so the running list survives reloads and is shared. Each
  // entry: { inventoryId, ndc, description, addedAt }. User copies a Slack message
  // then clicks Done to remove it.
  var _netNew = useState([]), netNewList = _netNew[0], setNetNewList = _netNew[1];
  var _netNewFlash = useState(null), netNewFlash = _netNewFlash[0], setNetNewFlash = _netNewFlash[1];
  var NETNEW_KV = "netnew-flagged-items";
  // Price Check copy-message list: compiled from parsed POs so you can copy a Slack
  // message. Each entry: { inventoryId, ndc, description, deltaPct, addedAt }. Same
  // structure as Net New — copy the message, then click Done to clear a row.
  var _pcMsg = useState([]), pcMsgList = _pcMsg[0], setPcMsgList = _pcMsg[1];
  var PCMSG_KV = "pricecheck-message-items";
  var _pcMode = useState("ndc"), pcMode = _pcMode[0], setPcMode = _pcMode[1];   // "ndc" | "mfr"
  var _pcQuery = useState(""), pcQuery = _pcQuery[0], setPcQuery = _pcQuery[1];
  var _pcBusy = useState(false), pcBusy = _pcBusy[0], setPcBusy = _pcBusy[1];
  var _pcErr = useState(""), pcErr = _pcErr[0], setPcErr = _pcErr[1];
  var _pcResult = useState(null), pcResult = _pcResult[0], setPcResult = _pcResult[1];
  var _pcPrice = useState(""), pcPrice = _pcPrice[0], setPcPrice = _pcPrice[1];   // your quoted price per unit
  // Which pricing the Price Check compares against: "default" = company-wide
  // PRICING - Generics - Avg Cost; "tp" / "ggm" = the per-company GIs.
  var _pcSrc = useState("default"), pcSource = _pcSrc[0], setPcSource = _pcSrc[1];

  async function pcLookup() {
    var q = (pcQuery || "").trim();
    if (!q) return;
    if (!ok) { lp(); return; }
    setPcBusy(true); setPcErr(""); setPcResult(null);
    try {
      // Always fetch the company-wide avg (fallback + the "default" source). When
      // a per-company source (TP/GGM) is selected, fetch that GI too.
      var needCompany = pcSource === "tp" || pcSource === "ggm" || pcSource === "ct";
      var maps = await Promise.all([
        fetchNdcMap(),
        fetchAvgCostMap(),
        fetchUomConversionMap(),
        needCompany ? fetchCompanyCostMap(pcSource) : Promise.resolve(null),
      ]);
      var map = maps[0], avgMap = maps[1] || {}, uomMap = maps[2] || {}, companyMap = maps[3] || {};
      if (!map) throw new Error("Could not fetch NDC data from Acumatica. Check your login.");
      var entry = null, invId = null, shownNdc = "";
      // One search bar: auto-detect. A query containing letters (e.g. GEN-10192)
      // is an Inventory ID; an all-digits/dashes query is treated as an NDC first,
      // then falls back to an ID match if no NDC hits.
      var looksLikeId = /[A-Za-z]/.test(q);
      if (!looksLikeId) {
        entry = lookupNdc(q, map);
        if (entry) { invId = entry.inventoryId; shownNdc = q; }
      }
      if (!entry) {
        var target = q.toUpperCase();
        for (var k in map) {
          if (map[k] && String(map[k].inventoryId || "").toUpperCase() === target) { entry = map[k]; invId = map[k].inventoryId; shownNdc = k; break; }
        }
      }
      if (!entry || !invId) throw new Error("No match for \"" + q + "\" (NDC or GEN- Inventory ID) in the Generic NDCs map.");
      var uom = (entry.uom || "").toUpperCase();
      var conv = (invId && uom && uomMap[invId] && uomMap[invId][uom]) ? uomMap[invId][uom] : null;
      var convFactor = conv ? (conv.op === "Divide" ? (1 / conv.factor) : conv.factor) : null;
      // Resolve avg cost from the chosen source. For TP/GGM use the per-company
      // GI, falling back to company-wide when that GI has no value for the item.
      var pricing = avgMap[invId] || null;
      var companyAvg = (pricing && pricing.avgCost != null) ? pricing.avgCost : null;
      var avgCost = companyAvg, avgSource = "default";
      if (needCompany) {
        var ck = invId ? invId.toUpperCase() : null;
        if (ck && companyMap[ck] != null) { avgCost = companyMap[ck]; avgSource = pcSource; }
        else { avgCost = companyAvg; avgSource = companyAvg != null ? "default-fallback" : pcSource; }
      }
      setPcResult({ inventoryId: invId, ndc: shownNdc, description: entry.description || "", uom: entry.uom || "", avgCost: avgCost, convFactor: convFactor, avgSource: avgSource });
    } catch (e) { setPcErr(e && e.message ? e.message : String(e)); }
    finally { setPcBusy(false); }
  }

  // Warehouse -> receiving tracker sheet + tab.
  var TRACKER_MAP = {
    "TP-NY": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - BROOKLYN" },
    "TP-OH": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - SEVEN HILLS" },
    "TP-CA": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - HAYWARD" },
    "TP-TX": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - DALLAS" },
    "TP-LI": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - LONG ISLAND" },
    "TP-SD": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - SAN DIEGO" },
    "TP-OTC": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - FIREBIRD" },
    "GGM-KY": { sheetId: "1dMZ_8VC6zaqLLWXQHFfuTXgxMfm0T4ip7To1CbXLfMk", tab: "RECEIVING - KY" },
    "GGM-AZ": { sheetId: "1dMZ_8VC6zaqLLWXQHFfuTXgxMfm0T4ip7To1CbXLfMk", tab: "RECEIVING - AZ" },
    "CT-FL": { sheetId: "1atyDm4yT39_z-fl01qS4TrDHaJTonF9hJIi0Q003Jc8", tab: "RECEIVING - FL" },
  };
  function uomToPkgSize(uom) { var m = String(uom == null ? "" : uom).match(/(\d+)\s*$/); return m ? Number(m[1]) : 1; }
  // ── Unified post-parse status ────────────────────────────────────────────
  // After a parse, determine where each PO already lives: on its receiving
  // tracker, in Acumatica (by VendorRef), both, or neither. This single check
  // replaces the old separate tracker-dup banner and the create-time Acumatica
  // pre-check, so the whole picture is known upfront and one button can do the
  // right thing. Fail-open per system: if a read fails we treat that system as
  // "unknown/absent" rather than blocking, and note it.
  async function computeBatchStatus(rows) {
    setPoStatus(null);
    var list = rows || [];
    if (!list.length) return;

    // Distinct PO numbers in this batch + their destination tab.
    var poSet = {};
    var tabsByKey = {};
    list.forEach(function (r) {
      var po = String(r.poNumber || "").trim();
      var wh = String(r.warehouse || "").trim();
      var dest = TRACKER_MAP[wh];
      if (po) poSet[po] = true;
      if (dest && po) {
        var key = dest.sheetId + "||" + dest.tab;
        if (!tabsByKey[key]) tabsByKey[key] = { sheetId: dest.sheetId, tab: dest.tab };
      }
    });
    var pos = Object.keys(poSet);
    if (!pos.length) return;

    setPoStatusBusy(true);
    var onTracker = {};   // po -> tab
    var inAcumatica = {}; // po -> {orderNbr,status}
    var trackerReadFailed = false, acuCheckFailed = false;

    try {
      // 1) Tracker: read each destination tab's refs once.
      var tabKeys = Object.keys(tabsByKey);
      for (var i = 0; i < tabKeys.length; i++) {
        var t = tabsByKey[tabKeys[i]];
        try {
          var rr = await fetch("/api/tracker-read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheetId: t.sheetId, tab: t.tab }) });
          if (rr.ok) {
            var rd = await rr.json();
            var refSet = {};
            ((rd && rd.refs) || []).forEach(function (x) { refSet[String(x).trim()] = true; });
            pos.forEach(function (po) { if (refSet[po]) onTracker[po] = t.tab; });
          } else { trackerReadFailed = true; }
        } catch (e) { trackerReadFailed = true; }
      }

      // 2) Acumatica: one call checks all PO refs by VendorRef.
      if (ok && cred && cred.username) {
        try {
          var chkResp = await fetch("/api/acumatica-check-po", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: cred.username, password: cred.password, vendorRefs: pos }) });
          var chk = await chkResp.json();
          if (chk && chk.ok) {
            (chk.existing || []).forEach(function (e) { if (e.vendorRef) inAcumatica[e.vendorRef] = { orderNbr: e.orderNbr, status: e.status }; });
          } else { acuCheckFailed = true; }
        } catch (e) { acuCheckFailed = true; }
      } else {
        acuCheckFailed = true; // not logged in -> can't verify Acumatica
      }
    } finally {
      setPoStatusBusy(false);
    }

    // Classify each PO and roll up an overall batch state.
    var perPo = pos.map(function (po) {
      var tr = !!onTracker[po];
      var ac = !!inAcumatica[po];
      var state = tr && ac ? "synced" : ac ? "acu-only" : tr ? "tracker-only" : "new";
      return { po: po, onTracker: tr, tab: onTracker[po] || null, inAcumatica: ac, acu: inAcumatica[po] || null, state: state };
    });
    // Overall: worst-case simple rule — if all synced -> synced; if any is new
    // and none conflict, allow create+track; mixed states are reported per-PO.
    var states = {};
    perPo.forEach(function (p) { states[p.state] = (states[p.state] || 0) + 1; });
    var overall;
    if (states.synced === perPo.length) overall = "synced";
    else if (states.new === perPo.length) overall = "new";
    else if (states["acu-only"] === perPo.length) overall = "acu-only";
    else if (states["tracker-only"] === perPo.length) overall = "tracker-only";
    else overall = "mixed";

    setPoStatus({ overall: overall, perPo: perPo, trackerReadFailed: trackerReadFailed, acuCheckFailed: acuCheckFailed, at: Date.now() });
  }

  // Build tracker targets from parsed results, grouped by destination tab.
  // allowRefs (optional): a Set/object of PO numbers that are known to exist in
  // Acumatica (created this batch or already present). When provided, any result
  // row whose PO number is NOT in the set is held back — this is what prevents a
  // phantom tracker row for a PO that failed to create. Held-back PO numbers are
  // returned in .heldRefs so the caller can report them. When allowRefs is null
  // (pure tracker-only / preview use before any create), nothing is held back.
  function buildTrackerTargets(allowRefs) {
    var byTab = {};
    var held = {};
    var skipped = { noWarehouse: {}, unmappedWarehouse: {}, heldByGate: {} }; // diagnostics
    (results || []).forEach(function(r) {
      var wh = String(r.warehouse || "").trim();
      var poN = String(r.poNumber || "").trim() || "(no PO#)";
      if (!wh) { skipped.noWarehouse[poN] = true; return; }
      var dest = TRACKER_MAP[wh];
      if (!dest) { skipped.unmappedWarehouse[poN + " → " + wh] = true; return; }
      var poNum = String(r.poNumber || "").trim();
      if (allowRefs && poNum && !allowRefs[poNum]) { held[poNum] = true; skipped.heldByGate[poNum] = true; return; }
      var supplier = vendor === "ggm-crossovers" ? "Bloodworth" : (r.vendorSource || "");
      // GEN- items may share one InventoryID across several NDCs with different pack
      // sizes; for GEN- the per-line UOM trailing number is the reliable pack size.
      var genId = String(r.inventoryId || "").trim().toUpperCase().indexOf("GEN-") === 0;
      var genUomM = genId ? String(r.uom == null ? "" : r.uom).match(/(\d+)\s*$/) : null;
      // packSizeFromString can now return null (unknown); keep the sheet math safe
      // by defaulting to 1 here. (PO Tools surfaces unknowns in the hub; this
      // Translator path keeps prior behavior.)
      var pkgSizeVal = genUomM ? Number(genUomM[1]) : ((r.uomConvFactor && r.uomConvFactor > 0) ? r.uomConvFactor : (packSizeFromString(r.uom) || 1));
      var row = [
        supplier,
        r.ndc || "",
        r.acumaticaDesc || r.drugName || "",
        pkgSizeVal,
        r.qty != null ? r.qty : "",
        "=INDEX(D:D,ROW())*INDEX(E:E,ROW())",
        r.poNumber || "",
        r.orderDate || "",
      ];
      var key = dest.sheetId + "||" + dest.tab;
      if (!byTab[key]) byTab[key] = { sheetId: dest.sheetId, tab: dest.tab, warehouse: wh, rows: [], ndcUnf: [], invId: [] };
      byTab[key].rows.push(row);
      byTab[key].ndcUnf.push(String(r.ndc || "").replace(/\D/g, ""));   // Column P: NDC unformatted
      byTab[key].invId.push(String(r.inventoryId || "").trim());         // Column Q: Inventory ID
    });
    var targets = Object.keys(byTab).map(function(k) { return byTab[k]; });
    targets.heldRefs = Object.keys(held);
    targets.skipped = skipped;
    return targets;
  }

  // ── Single tracker-add path ────────────────────────────────────────────────
  // Always dedups against what's already on each tab (PO number at row index 6).
  // Returns { okCount, skipped, failMsg, tabs } and updates trackerAdded on success.
  // Used by the adaptive button and the Advanced menu alike — no other add path.
  // Compute the set of PO numbers confirmed to exist in Acumatica right now,
  // for gating tracker writes so a failed-to-create PO never gets a phantom row.
  // Sources: the last status check (poStatus.perPo[].inAcumatica) and the PO just
  // created this batch (batchDone.createdPO / succeeded refs on acuCreateResult).
  // Returns null when we have NO create/status context at all — in that case the
  // caller writes everything (old behavior), since there's nothing to gate against.
  function allowRefsFromState() {
    var allow = {};
    var have = false;
    if (poStatus && Array.isArray(poStatus.perPo)) {
      poStatus.perPo.forEach(function (p) { if (p.inAcumatica && p.po) { allow[String(p.po).trim()] = true; have = true; } });
      // A completed status check is itself context: even if nothing is in Acumatica,
      // we know that, so gate on it (holds back everything, correctly).
      if (poStatus.perPo.length) have = true;
    }
    var acr = acuCreateResult && acuCreateResult.data;
    if (acr) {
      (acr.succeeded || []).forEach(function (s) { if (s.vendorRef) { allow[String(s.vendorRef).trim()] = true; have = true; } });
      (acr.alreadyExists || []).forEach(function (e) { if (e.vendorRef) { allow[String(e.vendorRef).trim()] = true; have = true; } });
    }
    return have ? allow : null;
  }

  async function addToTracker(allowRefs) {
    var targets = buildTrackerTargets(allowRefs || null);
    var heldRefs = targets.heldRefs || [];
    var sk = targets.skipped || {};
    // Log full skip diagnostics so any silent miss is traceable.
    console.log("[addToTracker] targets:", targets.length, "| skip reasons:", JSON.stringify(sk), "| heldRefs:", heldRefs);
    if (!targets.length) {
      var noWh = Object.keys(sk.noWarehouse || {});
      var unmapped = Object.keys(sk.unmappedWarehouse || {});
      if (heldRefs.length) { toast(heldRefs.length + " PO(s) not written — not in Acumatica: " + heldRefs.join(", "), "error"); return { okCount: 0, skipped: 0, failMsg: "", heldRefs: heldRefs }; }
      if (unmapped.length) { toast("Not added — unmapped warehouse(s): " + unmapped.join(", ") + ". Check the warehouse code.", "error"); return { okCount: 0, skipped: 0, failMsg: "unmapped warehouse", heldRefs: heldRefs }; }
      if (noWh.length) { toast("Not added — " + noWh.length + " PO(s) had no detected warehouse: " + noWh.join(", ") + ". The store name may not be recognized.", "error"); return { okCount: 0, skipped: 0, failMsg: "no warehouse", heldRefs: heldRefs }; }
      toast("No lines map to a tracker tab (check the warehouse).", "error"); return { okCount: 0, skipped: 0, failMsg: "no targets", heldRefs: heldRefs };
    }
    var okCount = 0, skipped = 0, failMsg = "", tabsUsed = {}, tabErrors = [];
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i];
      // Fail-CLOSED dedup at the LINE level (PO# + NDC), so a PO that's only
      // PARTIALLY on the tab (e.g. PO Recon added some lines) still gets its
      // genuinely-new lines added. Falls back to PO-level if the tab has no NDC
      // column. If the read fails, skip THIS tab (report it) but keep going to the
      // others — one tab's failure shouldn't block another warehouse.
      var pairSet = {}, poOnlySet = {}, lineLevel = false;
      try {
        var rr = await fetch("/api/tracker-read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheetId: t.sheetId, tab: t.tab, withLines: true }) });
        if (!rr.ok) { tabErrors.push(t.tab + ": couldn't read existing rows (dedup unsafe) — not appended"); continue; }
        var rd = await rr.json();
        if (rd && Array.isArray(rd.pairs)) {
          lineLevel = true;
          rd.pairs.forEach(function (pr) { var po = String(pr.po || "").trim(); var dg = String(pr.ndcDigits || "").trim(); if (po && dg) pairSet[po + "||" + dg] = true; });
        } else {
          ((rd && rd.refs) || []).forEach(function (x) { poOnlySet[String(x).trim()] = true; });
        }
      } catch (e) { tabErrors.push(t.tab + ": couldn't read existing rows (" + String(e) + ") — not appended"); continue; }
      var keepRows = [], keepNdcUnf = [], keepInvId = [];
      t.rows.forEach(function (row, ri) {
        var ref = Array.isArray(row) ? String(row[6] || "").trim() : "";
        var ndcDigits = String((t.ndcUnf || [])[ri] || "").replace(/\D/g, "");
        if (lineLevel) {
          if (ref && ndcDigits && pairSet[ref + "||" + ndcDigits]) { skipped++; return; }
        } else {
          if (ref && poOnlySet[ref]) { skipped++; return; }  // no NDC column — PO-level fallback
        }
        keepRows.push(row);
        keepNdcUnf.push((t.ndcUnf || [])[ri] || "");
        keepInvId.push((t.invId || [])[ri] || "");
      });
      if (!keepRows.length) continue;
      try {
        var resp = await fetch("/api/tracker-append", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheetId: t.sheetId, tab: t.tab, rows: keepRows, extraColumns: [{ header: "NDC unformatted", values: keepNdcUnf }, { header: "Inventory ID", values: keepInvId }] }) });
        var data = await resp.json();
        if (data && data.ok) { okCount += (data.appended || keepRows.length); tabsUsed[t.tab] = true; }
        else { tabErrors.push(t.tab + ": " + ((data && data.error) || "failed")); continue; }
      } catch (e) { tabErrors.push(t.tab + ": " + String(e)); continue; }
    }
    if (tabErrors.length) failMsg = tabErrors.join("; ");
    var heldNote = heldRefs.length ? " — " + heldRefs.length + " PO(s) skipped (not in Acumatica: " + heldRefs.join(", ") + ")" : "";
    if (failMsg) { toast("Tracker add failed — " + failMsg, "error"); }
    else if (okCount > 0) { setTrackerAdded({ count: okCount, tabs: Object.keys(tabsUsed).join(", "), at: Date.now() }); toast("Added " + okCount + " row" + (okCount === 1 ? "" : "s") + " to the tracker" + (skipped ? " (" + skipped + " already there, skipped)" : "") + heldNote + "."); }
    else if (skipped > 0) { toast("All rows were already on the tracker — nothing to add" + heldNote + "."); }
    else if (heldRefs.length) { toast(heldRefs.length + " PO(s) not written — not in Acumatica: " + heldRefs.join(", "), "error"); }
    var outcome = { okCount: okCount, skipped: skipped, failMsg: failMsg, tabs: Object.keys(tabsUsed).join(", "), heldRefs: heldRefs };
    // Record tracker outcome on the batch (merging with any create info already set)
    // so the primary button locks and the result popup can report it.
    setBatchDone(function (prev) {
      var b = prev || {};
      return Object.assign({}, b, { tracker: { ok: !failMsg, count: okCount, skipped: skipped, fail: failMsg || null, tabs: outcome.tabs, held: heldRefs } });
    });
    return outcome;
  }

  function openTrackerPreview() {
    // Same phantom-row gating as the direct add: only preview rows for POs known
    // in Acumatica (when we have that context). heldRefs are surfaced in the modal.
    var allow = allowRefsFromState();
    var targets = buildTrackerTargets(allow);
    var unmapped = (results || []).filter(function(r) { return !TRACKER_MAP[String(r.warehouse || "").trim()]; }).length;
    var heldRefs = targets.heldRefs || [];
    if (!targets.length) {
      if (heldRefs.length) { toast(heldRefs.length + " PO(s) not shown — not in Acumatica: " + heldRefs.join(", "), "error"); return; }
      toast("No lines map to a tracker tab (check the warehouse).", "error"); return;
    }
    setTrackerPreview({ targets: targets, unmapped: unmapped, heldRefs: heldRefs });
  }
  async function confirmTrackerAppend() {
    if (!trackerPreview) return;
    setTrackerBusy(true);
    var okCount = 0, skipped = 0, failMsg = "", tabErrors = [];
    try {
      for (var i = 0; i < trackerPreview.targets.length; i++) {
        var t = trackerPreview.targets[i];
        // Fail-CLOSED, LINE-level dedup (PO# + NDC), same as addToTracker, so a
        // partially-present PO still gets its new lines. Falls back to PO-level if
        // the tab has no NDC column. One tab's read/append failure skips that tab
        // but continues to the others.
        var pairSet = {}, poOnlySet = {}, lineLevel = false;
        try {
          var rr = await fetch("/api/tracker-read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheetId: t.sheetId, tab: t.tab, withLines: true }) });
          if (!rr.ok) { tabErrors.push(t.tab + ": couldn't read existing rows (dedup unsafe) — not appended"); continue; }
          var rd = await rr.json();
          if (rd && Array.isArray(rd.pairs)) {
            lineLevel = true;
            rd.pairs.forEach(function (pr) { var po = String(pr.po || "").trim(); var dg = String(pr.ndcDigits || "").trim(); if (po && dg) pairSet[po + "||" + dg] = true; });
          } else {
            ((rd && rd.refs) || []).forEach(function (x) { poOnlySet[String(x).trim()] = true; });
          }
        } catch (e) { tabErrors.push(t.tab + ": couldn't read existing rows (" + String(e) + ") — not appended"); continue; }
        var keepRows = [], keepNdcUnf = [], keepInvId = [];
        t.rows.forEach(function (row, ri) {
          var ref = Array.isArray(row) ? String(row[6] || "").trim() : "";
          var ndcDigits = String((t.ndcUnf || [])[ri] || "").replace(/\D/g, "");
          if (lineLevel) {
            if (ref && ndcDigits && pairSet[ref + "||" + ndcDigits]) { skipped++; return; }
          } else {
            if (ref && poOnlySet[ref]) { skipped++; return; }
          }
          keepRows.push(row);
          keepNdcUnf.push((t.ndcUnf || [])[ri] || "");
          keepInvId.push((t.invId || [])[ri] || "");
        });
        if (!keepRows.length) continue;
        var resp = await fetch("/api/tracker-append", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheetId: t.sheetId, tab: t.tab, rows: keepRows, extraColumns: [{ header: "NDC unformatted", values: keepNdcUnf }, { header: "Inventory ID", values: keepInvId }] }) });
        var data = await resp.json();
        if (data && data.ok) okCount += (data.appended || keepRows.length);
        else { tabErrors.push(t.tab + ": " + ((data && data.error) || "failed")); continue; }
      }
      if (tabErrors.length) failMsg = tabErrors.join("; ");
      var held = (trackerPreview.heldRefs || []);
      var heldNote = held.length ? " — " + held.length + " PO(s) skipped (not in Acumatica: " + held.join(", ") + ")" : "";
      if (failMsg) toast("Tracker add failed — " + failMsg, "error");
      else {
        var tabNames = trackerPreview.targets.map(function(t) { return t.tab; }).join(", ");
        if (okCount > 0) toast("Added " + okCount + " row" + (okCount === 1 ? "" : "s") + " to the tracker" + (skipped ? " (" + skipped + " already there, skipped)" : "") + heldNote + ".");
        else toast("All rows were already on the tracker — nothing to add" + heldNote + ".");
        setTrackerAdded({ count: okCount, tabs: tabNames, at: Date.now() });
        setTrackerPreview(null);
        setAcuCreateResult(null);
        setDummyDelete(null);
      }
    } catch (e) { toast("Tracker add failed: " + (e && e.message ? e.message : e), "error"); }
    finally { setTrackerBusy(false); }
  }
  var _dummyDelete = useState(null), dummyDelete = _dummyDelete[0], setDummyDelete = _dummyDelete[1];
  useEffect(function() {
    var mt = true;
    kvGet("po-translator-flag-threshold").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (mt && d && d.data != null) {
        var n = parseFloat(d.data);
        if (!isNaN(n) && n > 0) setFlagThreshold(n);
      }
    }).catch(function() {});
    return function() { mt = false; };
  }, []);
  // Load the persisted Net New flagged-items list on mount.
  useEffect(function() {
    var mt = true;
    kvGet(NETNEW_KV).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (mt && d && Array.isArray(d.data)) setNetNewList(d.data);
    }).catch(function() {});
    return function() { mt = false; };
  }, []);
  // Load the persisted Price Check message list on mount.
  useEffect(function() {
    var mt = true;
    kvGet(PCMSG_KV).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (mt && d && Array.isArray(d.data)) setPcMsgList(d.data);
    }).catch(function() {});
    return function() { mt = false; };
  }, []);
  function saveNetNew(list) { setNetNewList(list); kvPost(NETNEW_KV, list).catch(function() {}); }
  function removeNetNew(invId) {
    var next = (netNewList || []).filter(function(x) { return x.inventoryId !== invId; });
    saveNetNew(next);
  }
  // Price Check message list helpers (mirror Net New).
  function savePcMsg(list) { setPcMsgList(list); kvPost(PCMSG_KV, list).catch(function() {}); }
  function removePcMsg(key) {
    var next = (pcMsgList || []).filter(function(x) { return ((x.poNumber||"") + "|" + x.inventoryId + "|" + x.ndc) !== key; });
    savePcMsg(next);
  }
  function updateFlagThreshold(v) {
    var n = parseFloat(v);
    if (isNaN(n) || n <= 0) return;
    setFlagThreshold(n);
    kvPost("po-translator-flag-threshold", n).catch(function() {});
  }
  // Persist results separately per vendor type so switching doesn't lose data
  var otherCache = useRef({ pdfs: [], results: [], editedPrices: {}, screenshotQtys: {}, error: null, trackerAdded: null, poStatus: null });
  var mckCache = useRef({ pdfs: [], results: [], mckPaste: "", mckParsed: null, mckFile: null, mckPortalPrices: {}, editedPrices: {}, screenshotQtys: {}, mckWarnings: [], error: null, trackerAdded: null, poStatus: null });
  var ggmCache = useRef({ pdfs: [], results: [], editedPrices: {}, screenshotQtys: {}, error: null, trackerAdded: null, poStatus: null });
  var caretriaCache = useRef({ pdfs: [], results: [], editedPrices: {}, screenshotQtys: {}, error: null, trackerAdded: null, poStatus: null });

  function switchVendor(newVendor) {
    if (newVendor === vendor) return;
    // Save current state to cache — INCLUDING the per-vendor tracker status.
    // trackerAdded (the "✓ Added N rows" banner) and poStatus (the per-PO
    // created/on-tracker badges) are otherwise global, so without caching them
    // they bleed across Vendor Types (a McKesson "added" would show on a
    // non-McKesson PO after switching back).
    if (vendor === "other") {
      otherCache.current = { pdfs: pdfs, results: results, editedPrices: editedPrices, screenshotQtys: screenshotQtys, error: error, trackerAdded: trackerAdded, poStatus: poStatus };
    } else if (vendor === "mckesson") {
      mckCache.current = { pdfs: pdfs, results: results, mckPaste: mckPaste, mckParsed: mckParsed, mckFile: mckFile, mckPortalPrices: mckPortalPrices, editedPrices: editedPrices, screenshotQtys: screenshotQtys, mckWarnings: mckWarnings, error: error, trackerAdded: trackerAdded, poStatus: poStatus };
    } else if (vendor === "ggm-crossovers") {
      ggmCache.current = { pdfs: pdfs, results: results, editedPrices: editedPrices, screenshotQtys: screenshotQtys, error: error, trackerAdded: trackerAdded, poStatus: poStatus };
    } else if (vendor === "caretria") {
      caretriaCache.current = { pdfs: pdfs, results: results, editedPrices: editedPrices, screenshotQtys: screenshotQtys, error: error, trackerAdded: trackerAdded, poStatus: poStatus };
    }
    // Restore from cache (default tracker status to null so a vendor with no
    // cached status shows a clean slate, not the previous vendor's).
    if (newVendor === "other") {
      var c = otherCache.current;
      setPdfs(c.pdfs); setResults(c.results); setEditedPrices(c.editedPrices); setScreenshotQtys(c.screenshotQtys); setError(c.error);
      setTrackerAdded(c.trackerAdded || null); setPoStatus(c.poStatus || null);
      setMckWarnings([]);
    } else if (newVendor === "mckesson") {
      var m = mckCache.current;
      setPdfs(m.pdfs); setResults(m.results); setMckPaste(m.mckPaste); setMckParsed(m.mckParsed); setMckFile(m.mckFile); setMckPortalPrices(m.mckPortalPrices); setEditedPrices(m.editedPrices); setScreenshotQtys(m.screenshotQtys); setMckWarnings(m.mckWarnings); setError(m.error);
      setTrackerAdded(m.trackerAdded || null); setPoStatus(m.poStatus || null);
    } else if (newVendor === "ggm-crossovers") {
      var g = ggmCache.current;
      setPdfs(g.pdfs); setResults(g.results); setEditedPrices(g.editedPrices); setScreenshotQtys(g.screenshotQtys); setError(g.error);
      setTrackerAdded(g.trackerAdded || null); setPoStatus(g.poStatus || null);
      setMckWarnings([]);
    } else if (newVendor === "caretria") {
      var ct = caretriaCache.current;
      setPdfs(ct.pdfs); setResults(ct.results); setEditedPrices(ct.editedPrices); setScreenshotQtys(ct.screenshotQtys); setError(ct.error);
      setTrackerAdded(ct.trackerAdded || null); setPoStatus(ct.poStatus || null);
      setMckWarnings([]);
    }
    setVendor(newVendor);
  }

  function fileToBase64(file) {
    return new Promise(function(resolve, reject) {
      var r = new FileReader();
      r.onload = function() { resolve(r.result.split(",")[1]); };
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  async function handlePdfChange(files) {
    var converted = await Promise.all(files.map(async function(f) { return { data: await fileToBase64(f), name: f.name }; }));
    setPdfs(converted);
  }

  function normalizeNdcForCompare(ndc) {
    return (ndc || "").replace(/-/g, "").replace(/\s/g, "");
  }

  // Parse McKesson export CSV
  // Key columns: FilledNdcUpc (NDC), OrderQty (quantity), Est. Net Price (unit cost)
  // First row may be metadata ("Export Date = ..."), headers on row 2
  function parseMckCsv(text) {
    var lines = text.split("\n").map(function(l) { return l.replace(/\r/g, "").trim(); }).filter(function(l) { return l.length > 0; });
    if (lines.length < 2) return { items: [], prices: {} };

    // Detect if first line is metadata (not headers)
    var headerIdx = 0;
    if (lines[0].indexOf("Export Date") >= 0 || lines[0].indexOf("Number of records") >= 0) headerIdx = 1;

    var headers = [];
    var inQ = false, cur = "";
    for (var ci = 0; ci < lines[headerIdx].length; ci++) {
      var ch = lines[headerIdx][ci];
      if (ch === '"') { inQ = !inQ; }
      else if (ch === "," && !inQ) { headers.push(cur.trim()); cur = ""; }
      else { cur += ch; }
    }
    headers.push(cur.trim());

    var items = [];
    var prices = {};

    for (var li = headerIdx + 1; li < lines.length; li++) {
      var vals = [];
      var inQuote = false, cell = "";
      for (var vi = 0; vi < lines[li].length; vi++) {
        var c = lines[li][vi];
        if (c === '"') { inQuote = !inQuote; }
        else if (c === "," && !inQuote) { vals.push(cell.trim()); cell = ""; }
        else { cell += c; }
      }
      vals.push(cell.trim());

      var row = {};
      headers.forEach(function(h, idx) { row[h] = vals[idx] || ""; });

      // Find NDC — pad to 11 digits
      var rawNdc = (row["FilledNdcUpc"] || row["NDC"] || "").replace(/[^0-9]/g, "");
      if (rawNdc.length < 8) continue;
      while (rawNdc.length < 11) rawNdc = "0" + rawNdc;

      var qty = parseInt(row["OrderQty"]) || null;
      var estNet = parseFloat((row["Est. Net Price"] || "").replace(/[$,]/g, ""));

      items.push({ ndc: rawNdc, description: row["SellDescription"] || row["FirstDatabankDescription"] || "", qty: qty, mckItemNum: row["FilledItemNumber"] || "" });
      if (!isNaN(estNet) && estNet > 0) prices[rawNdc] = estNet;
    }

    return { items: items, prices: prices };
  }

  async function handleMckFileUpload(files) {
    var file = files[0];
    if (!file) return;
    setMckFile(file);
    setMckFileLoading(true);
    try {
      var text = await new Promise(function(resolve, reject) {
        var reader = new FileReader();
        reader.onload = function() { resolve(reader.result); };
        reader.onerror = function() { reject(new Error("Failed to read file")); };
        reader.readAsText(file);
      });
      var result = parseMckCsv(text);
      if (result.items.length === 0) throw new Error("No items found in CSV. Check that FilledNdcUpc column exists.");
      setMckParsed(result.items);
      setMckPortalPrices(result.prices);
      var priceCount = Object.keys(result.prices).length;
      toast("Loaded " + result.items.length + " items with " + priceCount + " prices from " + file.name);
    } catch (err) {
      toast("McKesson CSV error: " + err.message, "error");
      setMckFile(null);
    } finally {
      setMckFileLoading(false);
    }
  }

  // Extract NDCs from text (manual paste)
  function extractNdcsFromText(text) {
    var ndcs = [], seen = {};
    var re11 = /\b(\d{11})\b/g, m;
    while ((m = re11.exec(text)) !== null) { if (!seen[m[1]]) { seen[m[1]] = true; ndcs.push(m[1]); } }
    var reDash = /\b(\d{4,5}-\d{3,4}-\d{1,2})\b/g;
    while ((m = reDash.exec(text)) !== null) { var n = m[1].replace(/-/g, ""); if (!seen[n]) { seen[n] = true; ndcs.push(n); } }
    return ndcs;
  }

  function handleMckManualPaste(e) {
    var text = e.target.value;
    setMckPaste(text);
    var manualNdcs = extractNdcsFromText(text);
    // Merge with file NDCs
    var fileItems = (mckFile && mckParsed) ? mckParsed.slice() : [];
    var allNdcs = {};
    fileItems.forEach(function(item) { allNdcs[item.ndc] = item; });
    manualNdcs.forEach(function(ndc) {
      if (!allNdcs[ndc]) allNdcs[ndc] = { ndc: ndc, description: "", qty: null, mckItemNum: "" };
    });
    var combined = Object.values(allNdcs);
    if (combined.length > 0) {
      setMckParsed(combined);
    } else {
      setMckParsed(null);
    }
  }


  // Fetch NDC → GEN- map from Acumatica
  // Per-company avg cost. source: "tp" | "ggm" | "ct" -> the matching GI.
  // Returns a flat { InventoryID(UPPER): avgCost } map (base unit).
  var PRICING_SOURCE_TYPE = { tp: "gen-pricing-tp", ggm: "gen-pricing-ggm", ct: "gen-pricing-ct" };
  var fetchCompanyCostMap = useCallback(async function(source) {
    if (!cred || !cred.username || !cred.password) return null;
    var type = PRICING_SOURCE_TYPE[source];
    if (!type) return null;
    try {
      var resp = await fetch("/api/acumatica", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: type, username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok) return null;
      var data = json.data || [];
      var map = {};
      data.forEach(function(row) {
        var invId = (row.InventoryID || "").trim();
        if (!invId) return;
        var val = parseFloat(row.AvgCost);
        if (!isNaN(val) && val > 0) map[invId.toUpperCase()] = val;
      });
      return map;
    } catch (err) { return null; }
  }, [cred]);

  // Which per-company pricing GI a Vendor Type compares against.
  //   other (Keysource/Anda/Bloodworth/TopRX) + mckesson -> TP
  //   ggm-crossovers                                       -> GGM
  //   caretria                                             -> CT (gen-pricing-ct)
  // If the CT pricing GI is empty, fetchCompanyCostMap falls back to the
  // company-wide avg cost, so Caretria still validates — just with fallback Δ%.
  function pricingSourceForVendor(v) {
    if (v === "ggm-crossovers") return "ggm";
    if (v === "caretria") return "ct";
    return "tp"; // "other" and "mckesson"
  }

  var fetchUomConversionMap = useCallback(async function(force) {
    if (!cred || !cred.username || !cred.password) return null;
    try {
      var resp = await fetch("/api/acumatica" + (force ? "?refresh=1" : ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "uom-conversions", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok) return null;
      var data = json.data || [];
      function pick(row, keys) {
        for (var i = 0; i < keys.length; i++) {
          var v = row[keys[i]];
          if (v != null && v !== "") return v;
        }
        return "";
      }
      // Build nested map: { invId: { TO_UOM: { factor, op, fromUnit, baseUnit } } }
      var map = {};
      var kept = 0, dropped = 0;
      data.forEach(function(row) {
        var invId = String(pick(row, ["InventoryID", "Inventory ID", "InventoryCD", "InventoryId"])).trim();
        if (!invId) { dropped++; return; }
        var toUnit   = String(pick(row, ["ToUnit", "To Unit", "ToUOM"])).trim().toUpperCase();
        var fromUnit = String(pick(row, ["FromUnit", "From Unit", "FromUOM"])).trim().toUpperCase();
        var baseUnit = String(pick(row, ["BaseUnit", "Base Unit", "BaseUOM"])).trim().toUpperCase();
        var factor   = parseFloat(pick(row, ["ConversionFactor", "Conversion Factor", "ConvFactor"]));
        if (!toUnit || isNaN(factor) || factor <= 0) { dropped++; return; }
        var mdRaw = String(pick(row, ["MultiplyDivide", "Multiply/Divide", "MultDiv"]) || "Multiply");
        var op = mdRaw.toLowerCase().indexOf("div") >= 0 ? "Divide" : "Multiply";
        if (!map[invId]) map[invId] = {};
        map[invId][toUnit] = { factor: factor, op: op, fromUnit: fromUnit, baseUnit: baseUnit };
        kept++;
      });
      console.log("[uom-conversions] rows kept:", kept, "dropped:", dropped, "items:", Object.keys(map).length);
      return map;
    } catch (err) { return null; }
  }, [cred]);

  var fetchAvgCostMap = useCallback(async function() {
    if (!cred || !cred.username || !cred.password) return null;
    try {
      var resp = await fetch("/api/acumatica", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "gen-pricing", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok) return null;
      var data = json.data || [];
      var map = {};
      data.forEach(function(row) {
        var invId = (row.InventoryID || "").trim();
        if (!invId) return;
        var avgCost = parseFloat(row.AverageCost);
        var multiplier = parseFloat(row.Multiplier);
        var defaultPrice = parseFloat(row.DefaultPrice);
        map[invId] = {
          avgCost: isNaN(avgCost) ? null : avgCost,
          multiplier: isNaN(multiplier) ? 1 : multiplier,
          defaultPrice: isNaN(defaultPrice) ? null : defaultPrice,
        };
      });
      return map;
    } catch (err) { return null; }
  }, [cred]);

  var fetchNdcMap = useCallback(async function(forceFresh) {
    if (!cred || !cred.username || !cred.password) { toast("Please log in first", "error"); return null; }
    setNdcLoading(true);
    try {
      var resp = await fetch("/api/acumatica" + (forceFresh ? "?refresh=1" : ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "ndc-lookup", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok) throw new Error(json.error || "Acumatica lookup failed");
      var data = json.data || [];
      var map = {};
      data.forEach(function(row) {
        var altId = (row.AlternateID || "").trim();
        var invId = (row.InventoryID || "").trim();
        var desc = row.Description || "";
        var uom = row.UOM || "";
        if (!altId) return;
        var variants = ndcVariants(altId);
        variants.forEach(function(v) { map[v] = { inventoryId: invId, description: desc, uom: uom }; });
        map[normalizeNdc(altId)] = { inventoryId: invId, description: desc, uom: uom };
      });
      setNdcMap(map);
      toast("Loaded " + data.length + " NDC records from Acumatica");
      return map;
    } catch (err) {
      toast("NDC Lookup error: " + err.message, "error");
      return null;
    } finally { setNdcLoading(false); }
  }, [cred, toast]);

  function lookupNdc(ndc, map) {
    if (!map) return null;
    var norm = normalizeNdc(ndc);
    if (map[norm]) return map[norm];
    if (map[ndc]) return map[ndc];
    var vars = ndcVariants(ndc);
    for (var k = 0; k < vars.length; k++) { if (map[vars[k]]) return map[vars[k]]; }
    return null;
  }

  // Pack Size Reference map (PURCH - Pack Size Reference GI). Keyed by NDC using
  // the same variant/normalize logic as the NDC map, so a PO line's NDC resolves
  // the same way. Value is the BOHPKSIZE attribute — the "units per pack" the
  // receiving tracker's Pkg Size column (col D) expects.
  var fetchPackSizeRefMap = useCallback(async function(force) {
    if (!cred || !cred.username || !cred.password) return null;
    try {
      var resp = await fetch("/api/acumatica" + (force ? "?refresh=1" : ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "pack-size-ref", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok) return null;
      var data = json.data || [];
      var map = {};
      data.forEach(function(row) {
        var ndc = (row.NDC || "").trim();
        var invId = (row.InventoryID || "").trim();
        var ps  = row.PackSize;
        if (ps == null || ps === "") return;
        if (!ndc && !invId) return;          // need at least one key
        var packNum = parseFloat(String(ps).replace(/[^0-9.]/g, ""));
        if (isNaN(packNum) || packNum <= 0) return;
        var entry = { packSize: packNum, inventoryId: invId, description: row.Description || "" };
        // Key by InventoryID (uppercased) so vendor-coded items with no NDC, and
        // two items sharing one NDC with different pack sizes, resolve correctly.
        if (invId) map["ID::" + invId.toUpperCase()] = entry;
        if (ndc) {
          ndcVariants(ndc).forEach(function(v) { map[v] = entry; });
          map[normalizeNdc(ndc)] = entry;
        }
      });
      setPkgSizeRefMap(map);
      return map;
    } catch (err) { return null; }
  }, [cred]);

  async function handleValidate() {
    if (pdfs.length === 0) { toast("Upload at least one PDF", "error"); return; }
    if (!ok) { lp(); return; }
    setLoading(true); setError(null); setResults([]); setMckWarnings([]); setTrackerAdded(null); setPoStatus(null); setShowAdvanced(false); setBatchDone(null);
    try {
      // Step 1: Parse each PDF separately to avoid text extraction state issues
      var pdfItems = [];
      var newStatedAmounts = {};
      for (var pi = 0; pi < pdfs.length; pi++) {
        var parseResp = await fetch("/api/po-import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pdfs: [pdfs[pi]], vendorHint: vendor }),
        });
        var parseJson = await parseResp.json();
        if (!parseResp.ok) throw new Error(parseJson.error || "Parse failed for " + pdfs[pi].name);
        if (parseJson.error) throw new Error(parseJson.error);
        var items = parseJson.items || [];
        items.forEach(function(item) { item.sourceFile = pdfs[pi].name; });
        pdfItems = pdfItems.concat(items);
        if (parseJson.statedAmount != null) { newStatedAmounts[pdfs[pi].name] = Math.round(parseJson.statedAmount * 100) / 100; }
      }
      if (pdfItems.length === 0) throw new Error("No items found. The PDF parser returned 0 NDCs. Check that your PDFs have the standard PO format.");

      // Step 2: Fetch fresh NDC map, company-wide avg cost (fallback), UOM
      // conversions, and the per-company avg cost GI chosen by Vendor Type.
      //   other / mckesson -> TP GI ; ggm-crossovers -> GGM GI
      var pricingSource = pricingSourceForVendor(vendor);
      var mapResults = await Promise.all([fetchNdcMap(), fetchAvgCostMap(), fetchUomConversionMap(), fetchCompanyCostMap(pricingSource)]);
      var map = mapResults[0];
      var avgCostMap = mapResults[1] || {};
      var uomMap = mapResults[2] || {};
      var companyCostMap = mapResults[3] || {};
      if (!map) throw new Error("Could not fetch NDC data from Acumatica. Check your login.");

      // Step 3: Match each item's NDC against OData
      var matched = pdfItems.map(function(item) {
        var match = lookupNdc(item.ndc, map);
        var invId = match ? match.inventoryId : null;
        var pricing = invId && avgCostMap[invId] ? avgCostMap[invId] : null;
        var uom = match ? (match.uom || "").toUpperCase() : "";
        // Look up conversion: how many base units (e.g., tablets) per 1 PO unit (e.g., BT100)
        var conv = (invId && uom && uomMap[invId] && uomMap[invId][uom]) ? uomMap[invId][uom] : null;
        var convFactor = null;
        if (conv) {
          convFactor = conv.op === "Divide" ? (1 / conv.factor) : conv.factor;
        }
        // Resolve avg cost: prefer the per-company GI (TP or GGM, chosen by Vendor
        // Type), else fall back to the company-wide PRICING - Generics - Avg Cost.
        var resolvedAvgCost = null;
        var avgCostSource = null;
        var invKey = invId ? invId.toUpperCase() : null;
        if (invKey && companyCostMap[invKey] != null) {
          resolvedAvgCost = companyCostMap[invKey];
          avgCostSource = pricingSource; // "tp" | "ggm"
        } else if (pricing && pricing.avgCost != null) {
          resolvedAvgCost = pricing.avgCost;
          avgCostSource = "general";
        }
        return {
          ndc: item.ndc,
          drugName: item.drugName,
          qty: item.qty,
          totalPrice: item.totalPrice != null ? Math.round(item.totalPrice * 100) / 100 : null,
          unitPrice: item.unitPrice != null ? Math.round(item.unitPrice * 100) / 100 : null,
          warehouse: item.warehouse,
          vendorSource: item.vendorSource,
          vendorItemNum: item.vendorItemNum,
          poNumber: item.poNumber,
          sourceFile: item.sourceFile,
          orderDate: item.createDate || "",
          inventoryId: invId,
          acumaticaDesc: match ? match.description : null,
          uom: match ? match.uom : null,
          ndcFound: !!match,
          avgCost: resolvedAvgCost,
          avgCostSource: avgCostSource,
          multiplier: pricing ? pricing.multiplier : null,
          defaultPrice: pricing ? pricing.defaultPrice : null,
          uomConvFactor: convFactor,
        };
      });

      // Step 4: McKesson portal cross-reference (using NDCs from pasted table)
      var warnings = [];
      var qtyOverrides = {};
      if (vendor === "mckesson" && mckParsed && mckParsed.length > 0) {
        var portalNdcs = mckParsed.map(function(item) { return item.ndc; }); // already normalized (no dashes)
        var mckItems = matched.filter(function(r) { return r.vendorSource === "McKesson"; });
        var pdfNdcs = mckItems.map(function(r) { return normalizeNdcForCompare(r.ndc); }).filter(Boolean);

        // Items in PDF but NOT in portal
        var inPdfOnly = mckItems.filter(function(r) {
          var ndcNorm = normalizeNdcForCompare(r.ndc);
          return ndcNorm && portalNdcs.indexOf(ndcNorm) < 0;
        });
        inPdfOnly.forEach(function(item) {
          warnings.push({ type: "pdf-only", msg: item.drugName + " (NDC " + item.ndc + ") is in the PDF but NOT on the McKesson portal", item: item });
        });

        // Items in portal but NOT in PDF
        var inPortalOnly = mckParsed.filter(function(pi) {
          return pi.ndc && pdfNdcs.indexOf(pi.ndc) < 0;
        });
        inPortalOnly.forEach(function(pi) {
          var desc = pi.description ? " — " + pi.description : "";
          warnings.push({ type: "screenshot-only", msg: "NDC " + pi.ndc + desc + " is on the McKesson portal but NOT in the PDF", item: null });
        });

        // Quantity mismatches — push warning AND auto-fill the portal qty
        // into screenshotQtys so the result row shows the portal value with
        // an orange highlight (the "edited" visual treatment). Portal always
        // wins per Tim's spec — we trust the McKesson portal over the PDF.
        // The warning banner still surfaces so the discrepancy is visible.
        mckItems.forEach(function(pdfItem) {
          var ndcNorm = normalizeNdcForCompare(pdfItem.ndc);
          var portalMatch = mckParsed.find(function(pi) { return pi.ndc === ndcNorm; });
          if (portalMatch && portalMatch.qty && pdfItem.qty && portalMatch.qty !== pdfItem.qty) {
            warnings.push({ type: "qty-mismatch", msg: pdfItem.drugName + " (NDC " + pdfItem.ndc + "): PDF says qty " + pdfItem.qty + " but portal shows " + portalMatch.qty, item: pdfItem });
            qtyOverrides[pdfItem.ndc] = String(portalMatch.qty);
          }
        });

        // McKesson: price comes ONLY from the CSV Est. Net Price. If a line is in
        // the PDF but not in the CSV, leave its price blank rather than falling back
        // to the PDF price.
        if (Object.keys(mckPortalPrices).length > 0) {
          matched.forEach(function(r) {
            var ndcNorm = normalizeNdcForCompare(r.ndc);
            if (mckPortalPrices[ndcNorm] != null) {
              r.unitPrice = Math.round(mckPortalPrices[ndcNorm] * 100) / 100;
              r.totalPrice = r.qty ? +(r.qty * r.unitPrice).toFixed(2) : r.totalPrice;
            } else {
              r.unitPrice = null;
              r.totalPrice = null;
            }
          });
        }
      }

      setResults(matched);
      // Compile parsed items into the Price Check copy-message list — ONLY items whose
      // Δ% unit cost is at/above the threshold (same flag the Translator table uses).
      // Δ% is computed exactly like the table: avg cost is per base unit, so scale it
      // up to the PO's UOM (avgPerPkg = avgCost × uomConvFactor) and compare to the
      // parsed unit price. Merge + dedup by inventoryId|ndc.
      (function() {
        var existing = (pcMsgList || []).slice();
        var seen = {}; existing.forEach(function(x) { seen[(x.poNumber||"") + "|" + x.inventoryId + "|" + x.ndc] = true; });
        var now = Date.now(), added = false;
        matched.forEach(function(r) {
          if (!r.inventoryId || !r.ndc) return;
          var hasAvg = r.avgCost != null && r.avgCost > 0;
          // Require a real UOM conversion factor — no guessing. Items missing it in
          // Acumatica are skipped here (they're flagged in the table instead).
          if (!hasAvg || !(r.uomConvFactor && r.uomConvFactor > 0)) return;
          var avgPerPkg = r.avgCost * r.uomConvFactor;
          var price = r.unitPrice;
          var pct = (avgPerPkg > 0 && price) ? ((price - avgPerPkg) / avgPerPkg) * 100 : null;
          if (pct == null || pct < flagThreshold) return;   // only over-threshold items
          var key = (r.poNumber||"") + "|" + r.inventoryId + "|" + r.ndc;
          if (seen[key]) return;
          // Per-unit (base unit) costs: avg per unit = avgCost; PO per unit = pkg price ÷ conv factor.
          var avgPerUnit = hasAvg ? r.avgCost : null;
          var poPerUnit = (price && r.uomConvFactor && r.uomConvFactor > 0) ? (price / r.uomConvFactor) : price;
          existing.push({ inventoryId: r.inventoryId, ndc: r.ndc, description: r.acumaticaDesc || r.drugName || "", avgPerUnit: avgPerUnit, poPerUnit: poPerUnit, deltaPct: Math.round(pct * 10) / 10, poNumber: r.poNumber || "", warehouse: r.warehouse || "", addedAt: now });
          seen[key] = true; added = true;
        });
        if (added) savePcMsg(existing);
      })();
      computeBatchStatus(matched);
      // Net New check: flag any GEN- item that appears on PURCH - Net New Item List.
      // Adds new matches to the persisted running list and pops a notice. Non-blocking.
      (async function() {
        try {
          if (!cred || !cred.username || !cred.password) return;
          var genItems = (matched || []).filter(function(r) { return String(r.inventoryId || "").trim().toUpperCase().indexOf("GEN-") === 0; });
          if (!genItems.length) return;
          var nnRows = await fetchAcumatica("net-new", null, cred.username, cred.password);
          var nnSet = {};
          (nnRows || []).forEach(function(row) { var id = String(row.InventoryID || "").trim().toUpperCase(); if (id) nnSet[id] = true; });
          var existing = {};
          (netNewList || []).forEach(function(x) { existing[String(x.inventoryId || "").trim().toUpperCase()] = true; });
          var added = [];
          genItems.forEach(function(r) {
            var idU = String(r.inventoryId || "").trim().toUpperCase();
            if (nnSet[idU] && !existing[idU]) {
              existing[idU] = true; // guard against dupes within this same parse
              added.push({ inventoryId: String(r.inventoryId).trim(), ndc: r.ndc || "", description: r.acumaticaDesc || r.drugName || "", addedAt: Date.now() });
            }
          });
          if (added.length) {
            var next = (netNewList || []).concat(added);
            saveNetNew(next);
            setNetNewFlash({ items: added, at: Date.now() });
            toast(added.length + " net-new item" + (added.length === 1 ? "" : "s") + " flagged — see the Net New tab", "success");
          }
        } catch (e) { /* non-blocking: net-new check failure never breaks parsing */ }
      })();
      setStatedAmounts(function(prev) { return Object.assign({}, prev, newStatedAmounts); });
      // Auto-select first file tab for multi-PO vendors (other + GGM crossovers + Caretria)
      if ((vendor === "other" || vendor === "ggm-crossovers" || vendor === "caretria") && matched.length > 0) {
        var files = {}; matched.forEach(function(r) { if (r.sourceFile) files[r.sourceFile] = 1; });
        var fileList = Object.keys(files);
        if (fileList.length > 0) setActiveFileTab(fileList[0]);
      }
      setMckWarnings(warnings);
      // McKesson only: apply portal qty overrides (computed in the qty-mismatch
      // loop above). Replaces any prior screenshotQtys since we're doing a
      // fresh parse. Other modes leave screenshotQtys alone.
      if (vendor === "mckesson") {
        setScreenshotQtys(qtyOverrides);
      }
      var foundCount = matched.filter(function(r) { return r.ndcFound; }).length;
      toast("Validated " + matched.length + " items: " + foundCount + " matched in OData, " + (matched.length - foundCount) + " not found");
    } catch (err) {
      setError(err.message);
      toast("Validation failed: " + err.message, "error");
    } finally { setLoading(false); }
  }

  function downloadCSV(rows) {
    var csvRows = rows || results;
    var header = "Status,Inventory ID,Warehouse,Description (Acumatica),UOM,Drug Name (PO),Alternate ID,Vendor,Order Qty.,Unit Cost,Ext. Cost,PO#,Source File\r\n";
    var lines = csvRows.map(function(r) {
      var editedQty = screenshotQtys[r.ndc] != null ? parseInt(screenshotQtys[r.ndc]) : r.qty;
      var editedPrice = editedPrices[r.ndc] != null ? parseFloat(editedPrices[r.ndc]) : r.unitPrice;
      var extCost = (editedQty && editedPrice) ? (editedQty * editedPrice).toFixed(2) : (r.totalPrice || "");
      return [r.ndcFound ? "MATCHED" : "NOT FOUND", r.inventoryId || "", r.warehouse, r.acumaticaDesc || "", r.uom || "", r.drugName, r.ndc, r.vendorSource, editedQty || "", editedPrice ? editedPrice.toFixed(4) : "", extCost, r.poNumber, r.sourceFile || ""]
        .map(function(v) { return "\"" + String(v == null ? "" : v).replace(/"/g, "\"\"") + "\""; }).join(",");
    });
    var csv = header + lines.join("\r\n");
    var blob = new Blob([csv], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    var d = new Date();
    var dateStr = (d.getMonth() + 1) + "." + d.getDate() + "." + String(d.getFullYear()).slice(2);
    var vendors = {}; var pos = {}; var whs = {};
    csvRows.forEach(function(r) { if (r.vendorSource) vendors[r.vendorSource] = 1; if (r.poNumber) pos[r.poNumber] = 1; if (r.warehouse) whs[r.warehouse] = 1; });
    var vendorStr = Object.keys(vendors).join(" ") || "Unknown";
    var poStr = Object.keys(pos).map(function(p) { return "#" + p; }).join(" ") || "";
    var whStr = Object.keys(whs).join(" ");
    a.download = dateStr + " " + vendorStr + " " + (whStr ? whStr + " " : "") + "PO " + poStr + ".csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  function reset() {
    setPdfs([]); setMckPaste(""); setMckParsed(null); setMckFile(null); setMckPortalPrices({}); setScreenshotQtys({}); setEditedPrices({}); setResults([]); setMckWarnings([]); setError(null); setActiveFileTab(null); setStatedAmounts({}); setTrackerAdded(null);
  }

  // ── Acumatica auto-create: group results into POs, then validate each ─────
  // Returns { pos: [...], blocked: [...] } where pos is ready-to-create and blocked
  // is per-file/group reasons we can't proceed (e.g. unmatched NDC, missing vendor ref).
  function buildAcumaticaPOs() {
    if (results.length === 0) return { pos: [], blocked: [] };
    // Group by sourceFile: McKesson is always 1 PDF so this collapses to 1 group;
    // other / GGM may have multiple PDFs => multiple POs.
    var groupsByFile = {};
    results.forEach(function(r) {
      var key = r.sourceFile || "(unknown)";
      if (!groupsByFile[key]) groupsByFile[key] = [];
      groupsByFile[key].push(r);
    });

    // Section-driven config
    var sectionConfig;
    if (vendor === "mckesson") {
      sectionConfig = { vendorId: "VID0041", descriptionMode: "fixed", description: "McKesson" };
    } else if (vendor === "ggm-crossovers") {
      sectionConfig = { vendorId: "VID0016", descriptionMode: "blank" };
    } else if (vendor === "caretria") {
      // Caretria POs post under VID0041 (Vetcove Generics) with Location CT-FL —
      // confirmed working by a hand-made PO (PO012528: VID0041 + Location CT-FL +
      // CT-FL warehouse lines). The PO header "Location" in Acumatica is a
      // vendor-scoped location, so CT-FL only resolves under the vendor it's set
      // up for; VID0016 (Bloodworth) has no CT-FL location and was rejected.
      // Description fixed to "Caretria" to distinguish these POs.
      sectionConfig = { vendorId: "VID0041", descriptionMode: "fixed", description: "Caretria" };
    } else {
      // "other" — Keysource/Anda/Bloodworth. Description comes from each item's vendorSource.
      sectionConfig = { vendorId: "VID0041", descriptionMode: "perFile" };
    }

    var pos = [];
    var blocked = [];
    Object.keys(groupsByFile).forEach(function(fileKey) {
      var items = groupsByFile[fileKey];
      // Pull metadata that should be consistent across items in one PDF:
      // vendorRef (poNumber), warehouse, vendorSource.
      var vendorRefs = {};
      var warehouses = {};
      var vendorSources = {};
      items.forEach(function(r) {
        if (r.poNumber) vendorRefs[r.poNumber] = 1;
        if (r.warehouse) warehouses[r.warehouse] = 1;
        if (r.vendorSource) vendorSources[r.vendorSource] = 1;
      });
      var vendorRefList = Object.keys(vendorRefs);
      var warehouseList = Object.keys(warehouses);
      var vendorSourceList = Object.keys(vendorSources);

      // Validation: must have exactly one of each (PDF integrity check)
      if (vendorRefList.length === 0) {
        blocked.push({ file: fileKey, reason: "No vendor reference (poNumber) parsed from PDF" });
        return;
      }
      if (vendorRefList.length > 1) {
        blocked.push({ file: fileKey, reason: "Multiple vendor references in one PDF: " + vendorRefList.join(", ") });
        return;
      }
      if (warehouseList.length === 0) {
        blocked.push({ file: fileKey, reason: "No warehouse parsed from PDF" });
        return;
      }
      if (warehouseList.length > 1) {
        blocked.push({ file: fileKey, reason: "Multiple warehouses in one PDF: " + warehouseList.join(", ") });
        return;
      }

      // Strict matching: refuse the PO if ANY item didn't find its inventory ID
      var unmatched = items.filter(function(r) { return !r.ndcFound || !r.inventoryId; });
      if (unmatched.length > 0) {
        blocked.push({
          file: fileKey,
          reason: unmatched.length + " item(s) not matched in Acumatica: " + unmatched.slice(0, 3).map(function(r) { return r.ndc; }).join(", ") + (unmatched.length > 3 ? " +" + (unmatched.length - 3) + " more" : "")
        });
        return;
      }

      // Description per section
      var description;
      if (sectionConfig.descriptionMode === "fixed") {
        description = sectionConfig.description;
      } else if (sectionConfig.descriptionMode === "blank") {
        description = "";
      } else {
        // perFile: use the (unique) vendorSource from the PDF; if absent or multi, error
        if (vendorSourceList.length === 0) {
          blocked.push({ file: fileKey, reason: "PDF parser did not detect sub-vendor (Keysource/Anda/Bloodworth/TopRX)" });
          return;
        }
        if (vendorSourceList.length > 1) {
          blocked.push({ file: fileKey, reason: "Multiple sub-vendors detected in one PDF: " + vendorSourceList.join(", ") });
          return;
        }
        description = vendorSourceList[0];
      }

      // Trim the warehouse code: a stray trailing space (seen on CT-FL) makes
      // Acumatica's exact-match Location/Warehouse lookup fail ("Location
      // 'CT-FL ' cannot be found"). This feeds both the header Location (below)
      // and every line's WarehouseID, so trimming here fixes both for all vendors.
      var warehouse = String(warehouseList[0] || "").replace(/[\s ​﻿]+/g, "");
      // Build line items with edited prices / edited qtys taking precedence
      var lines = items.map(function(r) {
        var qty = screenshotQtys[r.ndc] != null ? parseInt(screenshotQtys[r.ndc]) : r.qty;
        var price = editedPrices[r.ndc] != null ? parseFloat(editedPrices[r.ndc]) : r.unitPrice;
        return {
          inventoryId: r.inventoryId,
          warehouse: warehouse,
          orderQty: qty,
          unitCost: price || 0,
          uom: (r.uom || "").trim(),
          alternateId: r.ndc || ""
        };
      });
      // Sanity: positive qty + non-empty uom for every line (the route will also enforce).
      // A blank/whitespace UOM comes from the matched Acumatica item having no purchasing
      // UOM set — name those items so they can be fixed in Acumatica, then re-run.
      var noUom = lines.filter(function(l) { return !l.uom; });
      var badQty = lines.find(function(l) { return !(Number(l.orderQty) > 0); });
      if (noUom.length) {
        blocked.push({ file: fileKey, reason: "Missing UOM in Acumatica for: " + noUom.map(function(l) { return l.inventoryId || l.alternateId || "?"; }).join(", ") + " — set the item's purchasing UOM in Acumatica, then re-run." });
        return;
      }
      if (badQty) {
        blocked.push({ file: fileKey, reason: "Some line(s) have zero/blank quantity." });
        return;
      }

      pos.push({
        file: fileKey,
        vendorId: sectionConfig.vendorId,
        location: warehouse,           // Location matches warehouse (TP-OH, GGM-KY, etc.)
        description: description,
        vendorRef: vendorRefList[0],
        lines: lines,
        lineCount: lines.length,
        orderTotal: lines.reduce(function(s, l) { return s + (Number(l.orderQty) * Number(l.unitCost)); }, 0)
      });
    });

    return { pos: pos, blocked: blocked };
  }

  function onCreatePOsClick() {
    if (!ok) { lp(); return; }
    var built = buildAcumaticaPOs();
    if (built.pos.length === 0) {
      if (built.blocked.length > 0) {
        toast("Cannot create any POs. " + built.blocked.length + " blocked — see below", "error");
        setAcuCreateConfirm({ pos: [], blocked: built.blocked });
      } else {
        toast("Nothing to create — no parsed results", "error");
      }
      return;
    }
    setAcuCreateConfirm({ pos: built.pos, blocked: built.blocked });
  }

  async function executeCreatePOs(posToCreate) {
    setAcuCreateConfirm(null);
    setAcuCreateLoading(true);
    setDummyDelete(null);
    // Build the live step list. The dummy-cleanup step only applies to GGM crossovers.
    var isGGMx = vendor === "ggm-crossovers";
    var progItems = [];
    posToCreate.forEach(function(p) { (p.lines || []).forEach(function(ln) { progItems.push({ inventoryId: ln.inventoryID || ln.InventoryID || ln.inventoryId || "", ndc: ln.ndc || ln.NDC || "", qty: ln.orderQty != null ? ln.orderQty : (ln.OrderQty != null ? ln.OrderQty : ""), vendorRef: p.vendorRef || "" }); }); });
    var steps = [
      { id: "verify", label: "Verify against Acumatica (no duplicates)", status: "active", detail: "" },
      { id: "create", label: "Create PO" + (posToCreate.length === 1 ? "" : "s") + " in Acumatica", status: "pending", detail: "" },
    ];
    if (isGGMx) steps.push({ id: "dummy", label: "Clean up placeholder PO(s)", status: "pending", detail: "" });
    steps.push({ id: "tracker", label: "Add to receiving tracker", status: "pending", detail: "" });
    setCreateProgress({ steps: steps, items: progItems, itemsOpen: false });

    // Pre-create guard: check whether any of these POs already exist in
    // Acumatica (matched by VendorRef). If ANY do, block the whole batch and
    // create nothing. If the check itself can't complete, we also block (fail
    // closed) rather than risk creating a duplicate.
    try {
      var refsToCheck = posToCreate.map(function (p) { return p.vendorRef; }).filter(Boolean);
      if (refsToCheck.length) {
        var chkResp = await fetch("/api/acumatica-check-po", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: cred.username, password: cred.password, vendorRefs: refsToCheck })
        });
        var chk = await chkResp.json();
        if (!chk.ok) {
          progStep("verify", "failed", "Couldn't verify against Acumatica");
          setAcuCreateResult({ data: { ok: false, stage: "precheck-failed", failure: { stage: "precheck", errorDetails: [{ message: "Could not verify against Acumatica before creating (" + (chk.stage || "unknown") + "). Nothing was created — try again." }] }, succeeded: [] }, requested: posToCreate });
          toast("Couldn't verify against Acumatica — nothing created", "error");
          setAcuCreateLoading(false);
          return;
        }
        if (chk.existing && chk.existing.length) {
          progStep("verify", "failed", chk.existingRefs.length + " already in Acumatica — batch blocked");
          setAcuCreateResult({ data: { ok: false, stage: "already-exists", alreadyExists: chk.existing, succeeded: [] }, requested: posToCreate });
          toast(chk.existingRefs.length + " PO(s) already in Acumatica — batch blocked, nothing created", "error");
          setAcuCreateLoading(false);
          return;
        }
      }
    } catch (err) {
      progStep("verify", "failed", "Pre-create check errored");
      setAcuCreateResult({ data: { ok: false, stage: "precheck-error", failure: { stage: "precheck", errorDetails: [{ message: "Pre-create check errored: " + String(err) + ". Nothing was created." }] }, succeeded: [] }, requested: posToCreate });
      toast("Pre-create check failed — nothing created", "error");
      setAcuCreateLoading(false);
      return;
    }
    // Verify passed; move to create.
    progStep("verify", "done", "No duplicates found");
    progStep("create", "active");

    try {
      var resp = await fetch("/api/acumatica-po-import-create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: cred.username,
          password: cred.password,
          pos: posToCreate.map(function(p) {
            return {
              vendorId: p.vendorId,
              location: p.location,
              description: p.description,
              vendorRef: p.vendorRef,
              lines: p.lines
            };
          })
        })
      });
      var data = await resp.json();
      // Always open the result dialog and leave it open until the user closes it.
      // It carries the new Acumatica PO number, the line-by-line NDC confirmation,
      // and (for GGM) the dummy-cleanup result — worth keeping visible.
      setAcuCreateResult({ data: data, requested: posToCreate });
      if (data.ok) {
        progStep("create", "done", (data.succeeded ? data.succeeded.length : 0) + " PO(s) created");
        setBatchDone(function (prev) {
          var po = (data.succeeded && data.succeeded[0] && data.succeeded[0].orderNbr) ? data.succeeded[0].orderNbr : null;
          return Object.assign({}, prev || {}, { created: true, createdCount: data.succeeded ? data.succeeded.length : 0, createdPO: po });
        });
        toast("Created " + (data.succeeded ? data.succeeded.length : 0) + " PO(s) in Acumatica", "success");
      } else {
        var succ = data.succeeded ? data.succeeded.length : 0;
        progStep("create", "failed", succ + "/" + posToCreate.length + " created — stopped on failure");
        toast(succ + "/" + posToCreate.length + " created — stopped on failure (see results)", "error");
      }
    } catch (err) {
      progStep("create", "failed", "Network error");
      setAcuCreateResult({ data: { ok: false, stage: "fetch-error", failure: { stage: "fetch", errorDetails: [{ message: String(err) }] }, succeeded: [] }, requested: posToCreate });
      toast("Network error — see results", "error");
    } finally {
      setAcuCreateLoading(false);
    }
    // GoGoMeds crossovers only: after a fully successful create, find and delete
    // the placeholder dummy PO(s). Gated on data.ok so a partial/failed batch never
    // triggers deletes. The dummy result renders into the already-open dialog.
    if (vendor === "ggm-crossovers" && data && data.ok) {
      progStep("dummy", "active");
      await deleteDummyPOs(posToCreate);
      progStep("dummy", "done");
    } else if (isGGMx) {
      progStep("dummy", "skipped", "Skipped (create did not fully succeed)");
    }
    // After a fully successful create, auto-add the created POs to their receiving
    // tracker tabs (skipping any already present). Non-blocking: tracker issues are
    // toasted but never undo the successful Acumatica create. The dialog stays open
    // until the user closes it.
    if (data && data.ok) {
      progStep("tracker", "active");
      // Gate the tracker write to exactly the POs Acumatica confirmed created, so
      // a partial success can never write a phantom row for a PO that didn't post.
      var createdAllow = {};
      (data.succeeded || []).forEach(function (s) { if (s.vendorRef) createdAllow[String(s.vendorRef).trim()] = true; });
      var trackerOutcome = await addToTracker(Object.keys(createdAllow).length ? createdAllow : null);
      if (trackerOutcome && trackerOutcome.failMsg) progStep("tracker", "failed", trackerOutcome.failMsg);
      else { var addedN = trackerOutcome ? trackerOutcome.okCount : 0; var skipN = trackerOutcome ? trackerOutcome.skipped : 0; progStep("tracker", "done", addedN + " added" + (skipN ? ", " + skipN + " already there" : "")); }
    } else {
      progStep("tracker", "skipped", "Skipped (create did not fully succeed)");
    }
  }

  // Find + delete the dummy PO for each GoGoMeds crossover just created. The dummy
  // is Vetcove Generics (VID0041) with description "GOGOMEDS KY"/"GOGOMEDS AZ",
  // On Hold. The server route enforces an exactly-one-match guard, so 0 or >1
  // matches are reported and left untouched rather than risking the wrong delete.
  async function deleteDummyPOs(posToCreate) {
    var seen = {};
    var targets = [];
    var whRef = {};
    posToCreate.forEach(function(p) {
      var wh = String(p.location || "");
      if (!/^GGM-/i.test(wh)) return;
      if (p.vendorRef) { if (!whRef[wh]) whRef[wh] = []; if (whRef[wh].indexOf(String(p.vendorRef)) === -1) whRef[wh].push(String(p.vendorRef)); }
      if (seen[wh]) return;
      seen[wh] = 1;
      targets.push({ vendorId: "VID0041", warehouse: wh });
    });
    if (targets.length === 0) return;
    setDummyDelete({ loading: true });
    try {
      var resp = await fetch("/api/acumatica-find-delete-po", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: cred.username, password: cred.password, targets: targets })
      });
      var ddata = await resp.json();
      setDummyDelete({ loading: false, data: ddata });
      var rs = (ddata && ddata.results) || [];
      var del = rs.filter(function(r) { return r.deleted; }).length;
      var prob = rs.length - del;
      // "not-found" means there was simply no dummy to delete (e.g. a re-run) —
      // that's benign and shouldn't be treated as a problem that keeps the dialog
      // open. A real problem is a found-but-failed or ambiguous delete.
      var realProblem = rs.some(function(r) { return !r.deleted && r.reason !== "not-found"; });
      if (del > 0 && prob === 0) toast("Deleted " + del + " dummy PO(s)", "success");
      else if (del > 0) toast("Deleted " + del + " dummy PO(s), " + prob + " need attention", "error");
      else if (realProblem) toast("Dummy PO not deleted — see results", "error");
      // (no toast when simply nothing to delete; the create toast already covers success)
      // Best-effort: check off the deleted dummy in the PO Tool's Shipping tab
      // for that warehouse. Non-fatal if it can't (the delete already succeeded).
      for (var mi = 0; mi < rs.length; mi++) {
        if (rs[mi].deleted && rs[mi].orderNbr && rs[mi].warehouse) {
          await markDummyShippingDone(rs[mi].warehouse, rs[mi].orderNbr, (whRef[rs[mi].warehouse] || []).join(", "));
        }
      }
      return { problem: realProblem };
    } catch (err) {
      setDummyDelete({ loading: false, data: { ok: false, results: [], error: String(err) } });
      toast("Dummy delete network error", "error");
      return { problem: true };
    }
  }

  // Mark a just-deleted dummy PO as "done" (checkbox) in the PO Tool's Shipping
  // tab for its warehouse. The PO Tool stores shipping state in the KV bundle
  // "po:<warehouse>" under shipNotes, keyed by "<VendorName> || <OrderNbr>". We
  // read that bundle, flip the matching group's done=true, and write it back —
  // the PO Tool's 8s poll then reflects it. We also update the per-browser
  // ship-notes cache so it shows immediately when the tab is next opened here.
  async function markDummyShippingDone(warehouse, orderNbr, vendorRef) {
    try {
      var kvKey = "po:" + warehouse;
      var resp = await kvGet(kvKey);
      var j = await resp.json();
      var bundle = j && j.data;
      if (!bundle || typeof bundle !== "object") return; // nothing cached for this warehouse
      var rows = Array.isArray(bundle.data) ? bundle.data : [];
      var target = String(orderNbr);
      // Resolve the group key from the cached PO rows (VendorName + " || " + OrderNbr).
      var vendorName = null;
      for (var i = 0; i < rows.length; i++) {
        if (String(rows[i].OrderNbr || "") === target) { vendorName = rows[i].VendorName; break; }
      }
      var notes = Object.assign({}, bundle.shipNotes || {});
      var key = null;
      if (vendorName != null) {
        key = vendorName + " || " + target;
      } else {
        // Fallback: match an existing shipNotes key ending with this PO#.
        var suffix = " || " + target;
        Object.keys(notes).forEach(function(k) { if (k.length >= suffix.length && k.slice(-suffix.length) === suffix) key = k; });
      }
      if (!key) return; // can't resolve which row — leave untouched
      // Check the box and, if the Vendor Reference is still blank, fill it with the
      // GoGoMeds source PO number(s). Never overwrite a ref someone already entered.
      var existing = notes[key] || {};
      var haveRef = existing.notes != null && String(existing.notes).trim() !== "";
      notes[key] = Object.assign({}, existing, { done: true }, (!haveRef && vendorRef) ? { notes: vendorRef } : {});
      bundle.shipNotes = notes;
      sSet("ship-notes-" + warehouse, notes); // immediate for same-browser mount
      await kvPost(kvKey, bundle);             // shared + picked up by the PO Tool poll
      // Bump the tiny marker so PO Tool tabs (which poll po:<wh>:v) notice this change.
      var mk = (!bundle || !bundle.data || bundle.data.length === 0) ? "empty" : ((bundle.runTime || "") + "|" + (bundle.emailSent ? "1" : "0") + "|" + (bundle.shipNotes ? JSON.stringify(bundle.shipNotes).length : 0));
      kvPost(kvKey + ":v", mk).catch(function() {});
    } catch (e) { /* best-effort cleanup marking; ignore */ }
  }


  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);
  // "other" and GoGoMeds crossovers can carry multiple PDFs => one PO per file,
  // shown in separate tabs. (McKesson is always a single PO.)
  var perFileTabs = vendor === "other" || vendor === "ggm-crossovers" || vendor === "caretria";
  var fileList = useMemo(function() { if (!perFileTabs || results.length === 0) return []; var f = {}; results.forEach(function(r) { if (r.sourceFile) f[r.sourceFile] = (f[r.sourceFile] || 0) + 1; }); return Object.keys(f).map(function(name) { return { name: name, count: f[name] }; }); }, [results, perFileTabs]);
  var activeResults = useMemo(function() { if (!perFileTabs || !activeFileTab || fileList.length <= 1) return results; return results.filter(function(r) { return r.sourceFile === activeFileTab; }); }, [results, perFileTabs, activeFileTab, fileList]);
  var _deltaSort = useState(null), deltaSort = _deltaSort[0], setDeltaSort = _deltaSort[1];
  function computeDeltaPct(r) {
    if (r.avgCost == null || r.avgCost <= 0) return null;
    // If Acumatica has no UOM conversion factor for this item, we CANNOT compute a
    // valid per-unit comparison (comparing a bottle price to a per-tablet cost gives
    // a garbage %). Rather than guess, flag it so the missing conversion gets fixed
    // in Acumatica. The sentinel "NO_CONV" is rendered as a clear warning.
    if (!(r.uomConvFactor && r.uomConvFactor > 0)) return "NO_CONV";
    var avgPerPkg = r.avgCost * r.uomConvFactor;
    if (avgPerPkg <= 0) return null;
    var unitCost = editedPrices[r.ndc] != null ? parseFloat(editedPrices[r.ndc]) : r.unitPrice;
    if (!unitCost) return null;
    return ((unitCost - avgPerPkg) / avgPerPkg) * 100;
  }
  // Does the PO's drug name disagree with the Acumatica description for a MATCHED
  // row? The two are never character-identical (PO "Amantadine Tablet [100mg]" vs
  // Acumatica "AMANTADINE TAB 100MG"), so a plain inequality would flag everything.
  // Instead, check the two things that actually matter: (1) the PO's first drug
  // word appears in the Acumatica description, and (2) the strength number (the
  // mg/number in the PO name) appears too. If either is missing, it's a real
  // mismatch worth highlighting — e.g. a wrong NDC-to-item match. Only applies to
  // matched rows (unmatched rows are already shown as "Missing"). Returns true =
  // mismatch. If the PO name has no usable drug word, don't flag (avoid noise).
  function descMismatch(r) {
    if (!r.ndcFound) return false;              // unmatched rows handled separately
    var po = String(r.drugName || "");
    var ac = String(r.acumaticaDesc || "");
    if (!po || !ac) return false;              // nothing to compare → don't flag
    var normPo = po.toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
    var normAc = ac.toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
    if (!normPo) return false;
    // (1) first alphabetic drug word (len >= 4 to skip "HCL", "ER", etc.)
    var drugWord = (normPo.split(" ").filter(function(w) { return /^[A-Z]{4,}$/.test(w); })[0]) || "";
    var drugOk = drugWord ? normAc.indexOf(drugWord) !== -1 : true;  // no usable word → treat as ok
    // (2) strength number from the PO name (e.g. 100, 2.5) must appear in Acumatica
    var poNums = normPo.match(/\d+(?:\.\d+)?/g) || [];
    var strength = poNums.length ? poNums[poNums.length - 1] : "";   // strength is usually last number
    var acNums = normAc.match(/\d+(?:\.\d+)?/g) || [];
    var strengthOk = strength ? acNums.indexOf(strength) !== -1 : true;
    // (3) dosage FORM — tablet vs capsule. Same drug + same strength can still be
    // the wrong item if the form differs (PO "Fluoxetine Capsule 40mg" matched to
    // "FLUOXETINE TAB 40MG"). Detect the form on each side (TAB/TABLET → "TAB",
    // CAP/CAPSULE → "CAP"); flag only when BOTH sides state a form and they
    // conflict. If either side has no clear form word, don't judge it (stay quiet).
    function formOf(s) {
      var tab = /\bTAB/.test(s);   // TAB, TABS, TABLET
      var cap = /\bCAP/.test(s);   // CAP, CAPS, CAPSULE
      if (tab && !cap) return "TAB";
      if (cap && !tab) return "CAP";
      return "";                   // unknown, or both present → can't judge
    }
    var poForm = formOf(normPo), acForm = formOf(normAc);
    var formOk = (poForm && acForm) ? (poForm === acForm) : true;
    return !(drugOk && strengthOk && formOk);
  }
  var sortedActiveResults = useMemo(function() {
    if (!deltaSort) return activeResults;
    var withPct = activeResults.map(function(r, i) { return { r: r, i: i, pct: computeDeltaPct(r) }; });
    var isNum = function(p) { return typeof p === "number"; };
    withPct.sort(function(a, b) {
      // Rows without a numeric Δ% (null or NO_CONV) go to bottom regardless of direction
      if (!isNum(a.pct) && !isNum(b.pct)) return a.i - b.i;
      if (!isNum(a.pct)) return 1;
      if (!isNum(b.pct)) return -1;
      return deltaSort === "desc" ? b.pct - a.pct : a.pct - b.pct;
    });
    return withPct.map(function(x) { return x.r; });
  }, [activeResults, deltaSort, editedPrices]);
  var foundCount = activeResults.filter(function(r) { return r.ndcFound; }).length;
  var notFoundCount = activeResults.length - foundCount;
  var qtyMismatchCount = activeResults.filter(function(r) { return screenshotQtys[r.ndc] != null && parseInt(screenshotQtys[r.ndc]) !== r.qty; }).length;

  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 20 }}>
        {[["translator", "PO Translator"], ["check", "Price Check/Message"], ["netnew", "Net New" + ((netNewList && netNewList.length) ? " (" + netNewList.length + ")" : "")]].map(function(t) { var on = subTab === t[0]; return <button key={t[0]} onClick={function() { setSubTab(t[0]); }} style={{ padding: "8px 18px", borderRadius: 8, border: "1px solid " + (on ? TOOL_COLOR : "var(--border,#E5E7EB)"), background: on ? TOOL_COLOR : "#fff", color: on ? "#fff" : "#6B7280", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>{t[1]}</button>; })}
      </div>

      {subTab === "check" && <div>
        <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 20 }}>Look up a single generic by NDC or Mfr No (GEN- Inventory ID), see our average cost, and compare a quoted price per unit.</p>
        <div style={S.card}>
          <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, marginBottom: 6 }}>Compare against</div>
          <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            {[["default", "Company-wide (default)"], ["tp", "TP"], ["ggm", "GGM"], ["ct", "CareTria"]].map(function(s) {
              var on = pcSource === s[0];
              return <button key={s[0]} onClick={function() { setPcSource(s[0]); if (pcResult && pcQuery.trim()) pcLookup(); }} style={{ padding: "7px 14px", borderRadius: 8, border: "1px solid " + (on ? TOOL_COLOR : "var(--border,#E5E7EB)"), background: on ? TOOL_COLOR : "#fff", color: on ? "#fff" : "#6B7280", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>{s[1]}</button>;
            })}
          </div>
          <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, marginBottom: 8 }}>Search by NDC or Mfr No (GEN- Inventory ID)</div>
          <div style={{ display: "flex", gap: 10 }}>
            <input value={pcQuery} onChange={function(e) { setPcQuery(e.target.value); }} onKeyDown={function(e) { if (e.key === "Enter") pcLookup(); }} placeholder="e.g. 27808-0266-01 or GEN-10192" style={Object.assign({}, S.inp, { flex: "1 1 320px", maxWidth: 420, padding: "10px 12px" })} />
            <button onClick={pcLookup} disabled={pcBusy} style={Object.assign({}, S.btn(), { padding: "10px 20px", opacity: pcBusy ? 0.7 : 1 })}>{pcBusy ? "Looking up…" : "Look up"}</button>
            <button onClick={function() { setPcQuery(""); setPcResult(null); setPcErr(""); setPcPrice(""); }} style={Object.assign({}, S.btn("ghost"), { padding: "10px 16px" })}>Clear</button>
          </div>
          {pcErr && <div style={{ marginTop: 12, fontSize: 13, color: "#DC2626" }}>{pcErr}</div>}
        </div>

        {pcResult && <div style={S.card}>
          <div style={{ marginBottom: 16 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 2 }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: TOOL_COLOR }}>{pcResult.inventoryId}</div>
              {(function() {
                var lbl = { "default": "Company-wide", "tp": "TP pricing", "ggm": "GGM pricing", "ct": "CareTria pricing", "default-fallback": "Company-wide (fallback)" }[pcResult.avgSource] || "Company-wide";
                var fb = pcResult.avgSource === "default-fallback";
                return <span style={{ fontSize: 10.5, padding: "2px 8px", borderRadius: 10, background: fb ? "var(--tint-amber,#FFFBEB)" : "var(--tint-blue,#EFF6FF)", color: fb ? "#B45309" : "#2563EB", border: "1px solid " + (fb ? "#FCD34D" : "#DBEAFE"), fontWeight: 700 }}>{lbl}</span>;
              })()}
            </div>
            <div style={{ fontSize: 14, color: "var(--text,#1F2937)", marginTop: 2 }}>{pcResult.description || "—"}</div>
            <div style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)", marginTop: 2 }}>{"NDC " + pcResult.ndc + "  ·  UOM " + (pcResult.uom || "—") + (pcResult.convFactor ? "  ·  " + pcResult.convFactor + " per pkg" : "")}</div>
          </div>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
            <div style={{ flex: 1, minWidth: 180, background: "var(--panel-2,#F8F9FB)", borderRadius: 8, padding: "12px 16px" }}>
              <div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Our avg cost / unit</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "var(--text,#1F2937)", marginTop: 4 }}>{pcResult.avgCost != null ? "$" + pcResult.avgCost.toFixed(4) : "—"}</div>
            </div>
            {pcResult.avgCost != null && pcResult.convFactor && <div style={{ flex: 1, minWidth: 180, background: "var(--panel-2,#F8F9FB)", borderRadius: 8, padding: "12px 16px" }}>
              <div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>{"Our avg cost / " + (pcResult.uom || "pkg")}</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "var(--text,#1F2937)", marginTop: 4 }}>{"$" + (pcResult.avgCost * pcResult.convFactor).toFixed(2)}</div>
            </div>}
          </div>
          <div style={{ borderTop: "1px solid var(--border-soft,#F3F4F6)", paddingTop: 16 }}>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, marginBottom: 6 }}>Your price per unit (tablet)</div>
            <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
              <input type="number" step="0.0001" value={pcPrice} onChange={function(e) { setPcPrice(e.target.value); }} placeholder="0.0000" style={Object.assign({}, S.inp, { width: 160, padding: "10px 12px" })} />
              {(function() {
                var yp = parseFloat(pcPrice);
                if (!(yp > 0) || pcResult.avgCost == null || pcResult.avgCost <= 0) return null;
                var pct = ((yp - pcResult.avgCost) / pcResult.avgCost) * 100;
                var diff = yp - pcResult.avgCost;
                var same = Math.abs(pct) < 0.05;
                var color = same ? "#6B7280" : (pct > 0 ? "#DC2626" : "#059669");
                var label = same ? "same as our cost" : (pct > 0 ? "more expensive" : "cheaper");
                return <div style={{ fontSize: 14, color: color, fontWeight: 600 }}>{(pct > 0 ? "+" : "") + pct.toFixed(1) + "% " + label}<span style={{ color: "var(--text-faint,#9CA3AF)", fontWeight: 400 }}>{"  (" + (diff >= 0 ? "+" : "") + "$" + diff.toFixed(4) + "/unit)"}</span></div>;
              })()}
            </div>
          </div>
        </div>}

        {/* Parsed-PO copy message: Inventory ID / NDC / Description / % Unit Cost */}
        <div style={{ marginTop: 24 }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 6 }}>Parsed PO message</div>
          <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 16 }}>Auto-compiled from parsed POs — only items <strong>at or above the Δ% Unit Cost Threshold</strong>. Copy the whole message, paste it where you need it, then click <strong>Done</strong> on each row once it's handled.</p>
          {(!pcMsgList || pcMsgList.length === 0) ? (
            <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 14, border: "1px dashed var(--border,#E5E7EB)", borderRadius: 10 }}>No parsed items yet. Parse a PO in the PO Translator and the lines show up here.</div>
          ) : (function() {
            function fmtPct(d) { return d == null ? "" : (d > 0 ? "+" : "") + d + "%"; }
            var th = { textAlign: "left", padding: "min(10px,var(--row-y,99px)) 14px", fontSize: 11, fontWeight: 700, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", letterSpacing: "0.03em", borderBottom: "1px solid var(--border,#E5E7EB)", whiteSpace: "nowrap" };
            var td = { padding: "min(10px,var(--row-y,99px)) 14px", fontSize: 13, color: "var(--text,#1F2937)", borderBottom: "1px solid var(--border-soft,#F3F4F6)", verticalAlign: "top" };
            // Group the message items by warehouse.
            var groups = {};
            pcMsgList.forEach(function(it) { var w = (it.warehouse || "Unspecified").trim() || "Unspecified"; if (!groups[w]) groups[w] = []; groups[w].push(it); });
            var whKeys = Object.keys(groups).sort();
            return <div>
              {whKeys.map(function(wh) {
                var items = groups[wh].slice().sort(function(a, b) { return (b.addedAt || 0) - (a.addedAt || 0); });
                // Per-warehouse copy message (Warehouse is the header, so omit that column here).
                var fmtMoney = function(v) { return (v == null || isNaN(v)) ? "" : "$" + Number(v).toFixed(4); };
                var combinedMsg = ["Inventory ID\tPO #\tNDC\tDrug Description\tAvg Per Unit\tPO Unit Cost\t% Unit Cost"].concat(items.map(function(it) {
                  return it.inventoryId + "\t" + (it.poNumber || "") + "\t" + (it.ndc || "") + "\t" + (it.description || "") + "\t" + fmtMoney(it.avgPerUnit) + "\t" + fmtMoney(it.poPerUnit) + "\t" + fmtPct(it.deltaPct);
                })).join("\n");
                return <div key={wh} style={{ marginBottom: 22 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, padding: "10px 14px", background: "var(--tint-sky,#F0F9FF)", border: "1px solid #BAE6FD", borderRadius: 10 }}>
                    <span style={{ fontSize: 14, color: "#0C4A6E", fontWeight: 700 }}>{wh} <span style={{ fontWeight: 500, fontSize: 12 }}>· {items.length} item{items.length === 1 ? "" : "s"}</span></span>
                    <button onClick={function() { if (navigator.clipboard) { navigator.clipboard.writeText(combinedMsg).then(function() { toast("Copied " + wh + " message", "success"); }).catch(function() { toast("Copy failed", "error"); }); } }} style={{ padding: "8px 20px", borderRadius: 6, border: "1px solid " + TOOL_COLOR, background: TOOL_COLOR, color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Copy message</button>
                  </div>
                  <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, overflow: "hidden" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", background: "var(--panel,#fff)" }}>
                      <thead><tr style={{ background: "var(--panel-2,#F9FAFB)" }}>
                        <th style={th}>Inventory ID</th>
                        <th style={th}>PO #</th>
                        <th style={th}>NDC</th>
                        <th style={th}>Drug Description</th>
                        <th style={Object.assign({}, th, { textAlign: "right" })}>Avg Per Unit</th>
                        <th style={Object.assign({}, th, { textAlign: "right" })}>PO Unit Cost</th>
                        <th style={Object.assign({}, th, { textAlign: "right" })}>% Unit Cost</th>
                        <th style={Object.assign({}, th, { textAlign: "right" })}>Action</th>
                      </tr></thead>
                      <tbody>
                        {items.map(function(it) {
                          var dColor = it.deltaPct == null ? "#9CA3AF" : (it.deltaPct > 0 ? "#DC2626" : (it.deltaPct < 0 ? "#059669" : "#6B7280"));
                          return <tr key={(it.poNumber||"") + "|" + it.inventoryId + "|" + it.ndc}>
                            <td style={Object.assign({}, td, { fontWeight: 600, whiteSpace: "nowrap" })}>{it.inventoryId}</td>
                            <td style={Object.assign({}, td, { whiteSpace: "nowrap" })}>{it.poNumber || "—"}</td>
                            <td style={Object.assign({}, td, { fontFamily: "monospace", whiteSpace: "nowrap" })}>{it.ndc || "—"}</td>
                            <td style={td}>{it.description || "—"}</td>
                            <td style={Object.assign({}, td, { textAlign: "right", whiteSpace: "nowrap" })}>{it.avgPerUnit == null ? "—" : "$" + Number(it.avgPerUnit).toFixed(4)}</td>
                            <td style={Object.assign({}, td, { textAlign: "right", whiteSpace: "nowrap" })}>{it.poPerUnit == null ? "—" : "$" + Number(it.poPerUnit).toFixed(4)}</td>
                            <td style={Object.assign({}, td, { textAlign: "right", whiteSpace: "nowrap", color: dColor, fontWeight: 600 })}>{it.deltaPct == null ? "—" : (it.deltaPct > 0 ? "+" : "") + it.deltaPct + "%"}</td>
                            <td style={Object.assign({}, td, { textAlign: "right", whiteSpace: "nowrap" })}>
                              <button onClick={function(e) { collapseThenRemove(e, function() { removePcMsg((it.poNumber||"") + "|" + it.inventoryId + "|" + it.ndc); }); toast("Cleared " + it.inventoryId, "success"); }} style={{ padding: "5px 14px", borderRadius: 6, border: "1px solid #059669", background: "#059669", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>Done</button>
                            </td>
                          </tr>;
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>;
              })}
              <div style={{ textAlign: "right" }}>
                <button onClick={function() { savePcMsg([]); toast("Cleared all", "success"); }} style={{ padding: "8px 14px", borderRadius: 6, border: "1px solid var(--border,#E5E7EB)", background: "var(--panel,#fff)", color: "var(--text-muted,#6B7280)", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Clear all</button>
              </div>
            </div>;
          })()}
        </div>
      </div>}

      {subTab === "netnew" && <div>
        <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 16 }}>GEN- items found on the Acumatica <strong>Net New Item List</strong> when you parsed a PO. Copy the whole message, send it in Slack, then click <strong>Done</strong> on each row once it's handled.</p>
        {(!netNewList || netNewList.length === 0) ? (
          <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 14, border: "1px dashed var(--border,#E5E7EB)", borderRadius: 10 }}>No net-new items flagged. Parse a PO with a brand-new GEN- item and it'll show up here.</div>
        ) : (() => {
          var sorted = netNewList.slice().sort(function(a, b) { return (b.addedAt || 0) - (a.addedAt || 0); });
          // Tab-separated rows (a header row + one row per item). Slack detects
          // tab-delimited text with newlines on paste and offers to render it as a
          // table attachment — the same behavior as pasting from Google Sheets.
          var combinedMsg = ["Inventory ID\tNDC\tDescription"].concat(sorted.map(function(it) {
            return it.inventoryId + "\t" + (it.ndc || "") + "\t" + (it.description || "");
          })).join("\n");
          var th = { textAlign: "left", padding: "min(10px,var(--row-y,99px)) 14px", fontSize: 11, fontWeight: 700, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", letterSpacing: "0.03em", borderBottom: "1px solid var(--border,#E5E7EB)", whiteSpace: "nowrap" };
          var td = { padding: "min(10px,var(--row-y,99px)) 14px", fontSize: 13, color: "var(--text,#1F2937)", borderBottom: "1px solid var(--border-soft,#F3F4F6)", verticalAlign: "top" };
          return <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, padding: "10px 14px", background: "var(--tint-sky,#F0F9FF)", border: "1px solid #BAE6FD", borderRadius: 10 }}>
              <span style={{ fontSize: 13, color: "#0C4A6E", fontWeight: 600 }}>{sorted.length} item{sorted.length === 1 ? "" : "s"} in this message</span>
              <button onClick={function() { if (navigator.clipboard) { navigator.clipboard.writeText(combinedMsg).then(function() { toast("Message copied — paste into Slack", "success"); }).catch(function() { toast("Copy failed", "error"); }); } }} style={{ padding: "8px 20px", borderRadius: 6, border: "1px solid " + TOOL_COLOR, background: TOOL_COLOR, color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Copy message</button>
            </div>
            <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, overflow: "hidden" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", background: "var(--panel,#fff)" }}>
                <thead><tr style={{ background: "var(--panel-2,#F9FAFB)" }}>
                  <th style={th}>Inventory ID</th>
                  <th style={th}>NDC</th>
                  <th style={th}>Description</th>
                  <th style={Object.assign({}, th, { textAlign: "right" })}>Action</th>
                </tr></thead>
                <tbody>
                  {sorted.map(function(it) {
                    return <tr key={it.inventoryId}>
                      <td style={Object.assign({}, td, { fontWeight: 600, whiteSpace: "nowrap" })}>{it.inventoryId}</td>
                      <td style={Object.assign({}, td, { fontFamily: "monospace", whiteSpace: "nowrap" })}>{it.ndc || "—"}</td>
                      <td style={td}>{it.description || "—"}</td>
                      <td style={Object.assign({}, td, { textAlign: "right", whiteSpace: "nowrap" })}>
                        <button onClick={function(e) { collapseThenRemove(e, function() { removeNetNew(it.inventoryId); }); toast("Cleared " + it.inventoryId, "success"); }} style={{ padding: "5px 14px", borderRadius: 6, border: "1px solid #059669", background: "#059669", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>Done</button>
                      </td>
                    </tr>;
                  })}
                </tbody>
              </table>
            </div>
          </div>;
        })()}
      </div>}

      {subTab === "translator" && <>
      <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 20 }}>Upload vendor PO PDFs to extract NDCs, then validate against Acumatica <strong>Generic Current NDCs</strong> OData to find GEN- Inventory IDs.</p>

      <div style={S.card}>
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500 }}>Vendor Type</div>
            <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 12, color: "var(--text-muted,#6B7280)" }}>
              <button onClick={function() { Promise.all([fetchNdcMap(true), fetchUomConversionMap(true), fetchPackSizeRefMap(true)]).then(function(r) { if (r && r[0]) toast("NDC + UOM + Pack Size maps refreshed from Acumatica"); }); }} disabled={ndcLoading} title="Force re-fetch the Generic NDCs, UOM conversion, and Pack Size Reference maps from Acumatica, bypassing cache. Use this after you've just added or changed a generic or its pack sizes in Acumatica." style={{ background: "transparent", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, padding: "5px 10px", fontSize: 11, color: TOOL_COLOR, cursor: ndcLoading ? "not-allowed" : "pointer", fontFamily: "'Varela Round', sans-serif", display: "inline-flex", alignItems: "center", gap: 5 }}>{ndcLoading ? "Refreshing…" : "↻ Refresh NDC map"}</button>
              <span style={{ fontWeight: 500 }}>{"Δ% Unit Cost Threshold"}</span>
              <input type="number" min="1" step="1" value={flagThreshold} onChange={function(e) { updateFlagThreshold(e.target.value); }} style={{ width: 64, padding: "5px 8px", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, fontSize: 12, color: "var(--text-2,#374151)", outline: "none", textAlign: "center", fontFamily: "'Varela Round', sans-serif", background: "var(--panel-2,#F9FAFB)" }} />
              <span>%</span>
            </div>
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            {[["other", "Keysource / Anda / Bloodworth / TopRX"], ["mckesson", "McKesson"], ["ggm-crossovers", "GoGoMeds Crossovers"], ["caretria", "Caretria"]].map(function(v) {
              return <button key={v[0]} onClick={function() { switchVendor(v[0]); }}
                style={{ padding: "8px 18px", borderRadius: 8, border: "1px solid " + (vendor === v[0] ? TOOL_COLOR : "var(--border,#E5E7EB)"), background: vendor === v[0] ? TOOL_COLOR + "20" : "transparent", color: vendor === v[0] ? TOOL_COLOR : "#6B7280", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>{v[1]}</button>;
            })}
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: vendor === "mckesson" ? "1fr 1fr" : "1fr", gap: 16 }}>
          <div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, marginBottom: 6 }}>{vendor === "mckesson" ? "PO PDF" : "PO PDF(s)"}</div>
            {pdfs.length > 0 ? <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "rgba(5,150,105,0.06)", border: "1px solid rgba(5,150,105,0.2)", borderRadius: 10 }}>
                <span style={{ color: "#059669", fontSize: 12 }}>{"✓"} {pdfs.length} PDF{pdfs.length > 1 ? "s" : ""}: {pdfs.map(function(p) { return p.name; }).join(", ")}</span>
                <button onClick={function() { setPdfs([]); }} style={{ background: "transparent", border: "none", color: "var(--text-faint,#9CA3AF)", cursor: "pointer", fontSize: 16, lineHeight: 1, padding: "0 4px" }}>{"×"}</button>
              </div>
            </div> : vendor === "mckesson" ? <DropZone accept=".pdf" label="PO PDF" sublabel="Drop 1 PDF" icon="pdf" color={TOOL_COLOR} onFiles={function(files) { handlePdfChange([files[0]]); }} /> : <DropZone accept=".pdf" multiple label="PO PDF(s)" sublabel="Drop PDFs or click to browse" icon="pdf" color={TOOL_COLOR} onFiles={handlePdfChange} />}
          </div>
          {vendor === "mckesson" && <div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, marginBottom: 6 }}>McKesson Export CSV <InfoTip text="Have the WM download the order from the McKesson portal as CSV. Key columns: FilledNdcUpc, OrderQty, Est. Net Price." /></div>
            {mckFile && mckParsed ? <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "rgba(5,150,105,0.06)", border: "1px solid rgba(5,150,105,0.2)", borderRadius: 10 }}>
                <span style={{ color: "#059669", fontSize: 12 }}>{"✓"} {mckFile.name} — {mckParsed.length} items, {Object.keys(mckPortalPrices).length} prices</span>
                <button onClick={function() { setMckFile(null); setMckParsed(null); setMckPortalPrices({}); }} style={{ background: "transparent", border: "none", color: "var(--text-faint,#9CA3AF)", cursor: "pointer", fontSize: 16, lineHeight: 1, padding: "0 4px" }}>{"×"}</button>
              </div>
            </div> : <DropZone accept=".csv" label="McKesson Export CSV" sublabel="Drop CSV from McKesson portal" icon="spreadsheet" color={TOOL_COLOR} disabled={mckFileLoading} onFiles={handleMckFileUpload} />}
            {mckFileLoading && <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}><Spinner color={TOOL_COLOR} size={14} /><span style={{ fontSize: 12, color: TOOL_COLOR }}>Parsing CSV...</span></div>}
            <div style={{ marginTop: 10, fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>Or paste NDCs manually (one per line):</div>
            <textarea value={mckPaste} onChange={handleMckManualPaste} placeholder={"67877019710\n29300041001\n53746075101\n..."} rows={3} style={Object.assign({}, S.inp, { resize: "vertical", fontFamily: "monospace", fontSize: 12, marginTop: 4 })} />
          </div>}
        </div>

        {vendor === "mckesson" && mckParsed && mckParsed.length > 0 && <div style={{ marginTop: 16, background: "var(--panel-2,#F8F9FB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "10px 14px" }}>
          <div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", fontWeight: 600, textTransform: "uppercase", marginBottom: 6 }}>McKesson Items ({mckParsed.length}){Object.keys(mckPortalPrices).length > 0 && <span style={{ color: "#059669", fontWeight: 600, marginLeft: 8 }}>{"✓"} {Object.keys(mckPortalPrices).length} prices loaded</span>}</div>
          <div style={{ maxHeight: 100, overflow: "auto", fontSize: 12, fontFamily: "monospace", color: "var(--text-muted,#6B7280)" }}>
            {mckParsed.map(function(pi, idx) { return <div key={idx} style={{ display: "flex", gap: 16 }}><span>{pi.ndc}</span>{mckPortalPrices[pi.ndc] != null && <span style={{ color: "#059669" }}>{"$" + mckPortalPrices[pi.ndc].toFixed(2)}</span>}{pi.qty && <span style={{ color: "var(--text-faint,#9CA3AF)" }}>qty: {pi.qty}</span>}</div>; })}
          </div>
        </div>}

        <div style={{ marginTop: 16, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button onClick={handleValidate} disabled={loading || pdfs.length === 0}
            style={Object.assign({}, S.btn(), { padding: "10px 20px", opacity: (loading || pdfs.length === 0) ? 0.5 : 1 })}>
            {loading ? <><Spinner /> Parsing & Validating...</> : <><IconUpload /> Parse & Validate NDCs</>}
          </button>
          {(pdfs.length > 0 || mckParsed || results.length > 0) && <button onClick={reset} style={Object.assign({}, S.btn("ghost"), { padding: "10px 16px", marginLeft: "auto" })}><IconTrash /> Clear</button>}
        </div>
      </div>

      {error && <div style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 10, padding: "12px 16px", marginBottom: 16, color: "#DC2626", fontSize: 13 }}>Error: {error}</div>}

      {mckWarnings.length > 0 && <div style={{ marginBottom: 16 }}>
        {mckWarnings.map(function(w, i) {
          var isPdfOnly = w.type === "pdf-only";
          var isQtyMismatch = w.type === "qty-mismatch";
          var bgColor = isPdfOnly ? "rgba(245,158,11,0.08)" : isQtyMismatch ? "rgba(239,68,68,0.08)" : "rgba(139,92,246,0.08)";
          var borderColor = isPdfOnly ? "rgba(245,158,11,0.3)" : isQtyMismatch ? "rgba(239,68,68,0.3)" : "rgba(139,92,246,0.3)";
          var textColor = isPdfOnly ? "#D97706" : isQtyMismatch ? "#DC2626" : "#7C3AED";
          return <div key={i} data-row="1" style={{ background: bgColor, border: "1px solid " + borderColor, borderRadius: 10, padding: "10px 16px", marginBottom: 8, display: "flex", alignItems: "center", gap: 10 }}>
            <IconAlert />
            <span style={{ fontSize: 13, color: textColor, flex: 1 }}>{w.msg}</span>
            <button onClick={function(e) { collapseThenRemove(e, function() { setMckWarnings(function(prev) { return prev.filter(function(_, idx) { return idx !== i; }); }); }); }} style={{ background: "transparent", border: "1px solid " + borderColor, borderRadius: 6, padding: "3px 8px", fontSize: 11, color: textColor, cursor: "pointer", flexShrink: 0 }}>Dismiss</button>
          </div>;
        })}
      </div>}

      {results.length > 0 && <div>
        {/* File tabs for "other" vendor with multiple files */}
        {perFileTabs && fileList.length > 1 && <div style={{ display: "flex", gap: 4, marginBottom: 16, background: "var(--panel,#FFFFFF)", borderRadius: 10, padding: 3, border: "0.5px solid var(--border,#E5E7EB)", overflowX: "auto" }}>
          {fileList.map(function(f) { var isActive = activeFileTab === f.name; return <button key={f.name} onClick={function() { setActiveFileTab(f.name); }} style={{ padding: "8px 16px", borderRadius: 8, fontSize: 12, fontWeight: 500, border: "none", cursor: "pointer", transition: "all 0.15s", whiteSpace: "nowrap", display: "flex", alignItems: "center", gap: 6, background: isActive ? TOOL_COLOR : "transparent", color: isActive ? "#fff" : "#6B7280" }}>{f.name.replace(".pdf", "")}<span style={{ fontSize: 10, background: isActive ? "rgba(255,255,255,0.25)" : "rgba(100,116,139,0.15)", padding: "1px 6px", borderRadius: 4 }}>{f.count}</span></button>; })}
        </div>}
        <div style={{ display: "flex", gap: 12, marginBottom: 16 }}>
          {(function() { var pos = {}; var vendors = {}; var whs = {}; activeResults.forEach(function(r) { if (r.poNumber) pos[r.poNumber] = 1; if (r.vendorSource) vendors[r.vendorSource] = 1; if (r.warehouse) whs[r.warehouse] = 1; }); var poList = Object.keys(pos); var vendorList = Object.keys(vendors); var whList = Object.keys(whs); function copyVal(val) { navigator.clipboard.writeText(val).then(function() { toast("Copied: " + val); }).catch(function() {}); } return <>{poList.length > 0 && <div onClick={function() { copyVal(poList.join(", ")); }} style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0, cursor: "pointer", transition: "all 0.15s" })} title="Click to copy"><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>PO #</div><div style={{ fontSize: 20, fontWeight: 700, color: TOOL_COLOR, marginTop: 4 }}>{poList.join(", ")}</div></div>}{vendorList.length > 0 && <div onClick={function() { copyVal(vendorList.join(", ")); }} style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0, cursor: "pointer", transition: "all 0.15s" })} title="Click to copy"><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Vendor</div><div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", marginTop: 4 }}>{vendorList.join(", ")}</div></div>}{whList.length > 0 && <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Warehouse</div><div style={{ fontSize: 20, fontWeight: 700, color: "var(--text,#1F2937)", marginTop: 4 }}>{whList.join(", ")}</div></div>}</>; })()}
          {(function() { var totalExt = 0; activeResults.forEach(function(r) { var eq = screenshotQtys[r.ndc] != null ? parseInt(screenshotQtys[r.ndc]) : r.qty; var ep = editedPrices[r.ndc] != null ? parseFloat(editedPrices[r.ndc]) : r.unitPrice; if (eq && ep) totalExt += Math.round(eq * ep * 100) / 100; else if (r.totalPrice) totalExt += r.totalPrice; }); var activeStated = null; if ((vendor === "other" || vendor === "caretria") && activeFileTab && statedAmounts[activeFileTab] != null) { var currentFiles = {}; results.forEach(function(r) { if (r.sourceFile) currentFiles[r.sourceFile] = 1; }); if (currentFiles[activeFileTab]) { activeStated = statedAmounts[activeFileTab]; } } var matches = activeStated != null ? Math.abs(totalExt - activeStated) < 0.02 : null; return <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Total Price</div><div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}><span style={{ fontSize: 20, fontWeight: 700, color: "var(--text,#1F2937)" }}>{"$" + totalExt.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>{matches === true && <span style={{ color: "#059669", fontSize: 16 }}>{"✓"}</span>}{matches === false && <span style={{ color: "#DC2626", fontSize: 11, fontWeight: 500 }}>{"✗ off $" + Math.abs(totalExt - activeStated).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>}</div></div>; })()}
          <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Total Items</div><div style={{ fontSize: 24, fontWeight: 700, color: "var(--text,#1F2937)", marginTop: 4 }}>{activeResults.length}</div></div>
          <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>In OData</div><div style={{ fontSize: 24, fontWeight: 700, color: "#059669", marginTop: 4 }}>{foundCount}</div></div>
          <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Not in OData</div><div style={{ fontSize: 24, fontWeight: 700, color: notFoundCount > 0 ? "#DC2626" : "#059669", marginTop: 4 }}>{notFoundCount}</div></div>
          {vendor === "mckesson" && <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Qty Edited</div><div style={{ fontSize: 24, fontWeight: 700, color: qtyMismatchCount > 0 ? "#D97706" : "#059669", marginTop: 4 }}>{qtyMismatchCount}</div></div>}
          {mckWarnings.length > 0 && <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>MCK Warnings</div><div style={{ fontSize: 24, fontWeight: 700, color: "#D97706", marginTop: 4 }}>{mckWarnings.length}</div></div>}
        </div>

        {trackerAdded && <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "var(--tint-green,#ECFDF5)", border: "1px solid #A7F3D0", borderRadius: 8, padding: "10px 16px", marginBottom: 16 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: "#047857" }}>{"✓ Added " + trackerAdded.count + " row" + (trackerAdded.count === 1 ? "" : "s") + " to " + trackerAdded.tabs}</span>
          <button onClick={function() { setTrackerAdded(null); }} style={{ background: "transparent", border: "none", color: "#047857", fontSize: 16, cursor: "pointer", lineHeight: 1 }}>{"×"}</button>
        </div>}
        {(poStatusBusy || poStatus) && (function() {
          if (poStatusBusy) return <div style={{ display: "flex", alignItems: "center", gap: 8, background: "var(--panel-2,#F9FAFB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "10px 16px", marginBottom: 16, fontSize: 13, color: "var(--text-muted,#6B7280)" }}><Spinner size={14} /> Checking tracker and Acumatica…</div>;
          var ov = poStatus.overall;
          var meta = {
            "new":          { bg: "var(--tint-blue,#EFF6FF)", bd: "#BFDBFE", fg: "#1D4ED8", icon: "✅", text: "New — not in Acumatica or on the tracker. Ready to create." },
            "acu-only":     { bg: "var(--tint-amber,#FFFBEB)", bd: "#FDE68A", fg: "#B45309", icon: "📋", text: "Already in Acumatica, not on the tracker. Add to tracker only — create is skipped." },
            "tracker-only": { bg: "var(--tint-amber,#FFFBEB)", bd: "#FDE68A", fg: "#B45309", icon: "📁", text: "On the tracker, not in Acumatica. Create in Acumatica only — tracker add is skipped." },
            "synced":       { bg: "var(--tint-green,#ECFDF5)", bd: "#A7F3D0", fg: "#047857", icon: "✔️", text: "Fully synced — already in Acumatica and on the tracker. Nothing to do." },
            "mixed":        { bg: "var(--tint-amber,#FFFBEB)", bd: "#FDE68A", fg: "#B45309", icon: "⚠", text: "Mixed — these POs are in different states. See per-PO detail below; use Advanced to act selectively." }
          }[ov] || { bg: "var(--panel-2,#F9FAFB)", bd: "var(--border,#E5E7EB)", fg: "var(--text-2,#374151)", icon: "", text: "" };
          return <div style={{ background: meta.bg, border: "1px solid " + meta.bd, borderRadius: 8, padding: "10px 16px", marginBottom: 16 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: meta.fg }}>{meta.icon + " " + meta.text}</span>
              <button onClick={function() { setPoStatus(null); }} title="Dismiss" style={{ background: "transparent", border: "none", color: meta.fg, fontSize: 16, cursor: "pointer", lineHeight: 1 }}>{"×"}</button>
            </div>
            {(ov === "mixed") && <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 3 }}>
              {poStatus.perPo.map(function(p, i) {
                var label = p.state === "synced" ? "in Acumatica " + (p.acu && p.acu.orderNbr ? "(" + p.acu.orderNbr + ") " : "") + "+ on tracker" : p.state === "acu-only" ? "in Acumatica " + (p.acu && p.acu.orderNbr ? "(" + p.acu.orderNbr + ") " : "") + "only" : p.state === "tracker-only" ? "on tracker only" : "new";
                return <div key={i} style={{ fontSize: 11, color: "var(--warn-text,#78350F)" }}><span style={{ fontFamily: "monospace", fontWeight: 600 }}>{p.po}</span>{" — " + label}</div>;
              })}
            </div>}
            {(poStatus.acuCheckFailed || poStatus.trackerReadFailed) && <div style={{ marginTop: 6, fontSize: 11, color: "var(--warn-text,#92400E)" }}>{"Note: could not fully verify " + [poStatus.acuCheckFailed ? "Acumatica" : null, poStatus.trackerReadFailed ? "tracker" : null].filter(Boolean).join(" and ") + " — status may be incomplete."}</div>}
          </div>;
        })()}

        <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto" })}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 16px", borderBottom: "1px solid var(--border,#E5E7EB)" }}>
            <span style={{ fontSize: 14, fontWeight: 600, color: "var(--text,#1F2937)" }}>Translation Results</span>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={reset} style={Object.assign({}, S.btn("ghost"), { padding: "6px 14px", fontSize: 12 })}><IconTrash /> Clear</button>
              {perFileTabs && fileList.length > 1 && <button onClick={function() { downloadCSV(activeResults); }} style={Object.assign({}, S.btn("ghost"), { padding: "6px 14px", fontSize: 12 })}><IconCSV /> Download Tab</button>}
              {perFileTabs && fileList.length > 1 && <button onClick={function() { fileList.forEach(function(f, idx) { setTimeout(function() { downloadCSV(results.filter(function(r) { return r.sourceFile === f.name; })); }, idx * 300); }); }} style={Object.assign({}, S.btn(), { padding: "6px 14px", fontSize: 12 })}><IconCSV /> Download All ({fileList.length} files)</button>}
              {!(perFileTabs && fileList.length > 1) && <button onClick={function() { downloadCSV(results); }} style={Object.assign({}, S.btn(), { padding: "6px 14px", fontSize: 12 })}><IconCSV /> Download CSV</button>}
              {(function() {
                var ov = poStatus ? poStatus.overall : null;
                var busy = poStatusBusy || acuCreateLoading;
                var bd = batchDone || {};
                var didCreate = !!bd.created;
                var didTracker = !!(bd.tracker && bd.tracker.ok);
                // Primary action label + handler by status.
                var primary = null;
                if (busy) {
                  primary = { label: acuCreateLoading ? "Creating…" : "Checking…", disabled: true, spin: true, fn: function(){} };
                } else if (!poStatus) {
                  primary = didCreate
                    ? { label: "✓ Done", disabled: true, fn: function(){}, title: "Completed this batch — Clear or re-parse to run again" }
                    : { label: "→ Create PO + add to tracker", disabled: !ok, fn: onCreatePOsClick, title: !ok ? "Acumatica credentials required" : "" };
                } else if (ov === "new") {
                  // Needs create (+ auto tracker). Locks once created.
                  primary = didCreate
                    ? { label: "✓ Created + added", disabled: true, fn: function(){}, title: "Created in Acumatica and added to tracker — Clear or re-parse to run again" }
                    : { label: "→ Create PO + add to tracker", disabled: !ok, fn: onCreatePOsClick, title: !ok ? "Acumatica credentials required" : "Create in Acumatica, then add to the tracker" };
                } else if (ov === "acu-only") {
                  // Already in Acumatica; action is tracker-add only. Locks once tracked.
                  primary = didTracker
                    ? { label: "✓ Added to tracker", disabled: true, fn: function(){}, title: "Added to the receiving tracker — Clear or re-parse to run again" }
                    : { label: "→ Add to tracker", disabled: false, fn: function() { addToTracker(allowRefsFromState()).then(function() { setAcuCreateResult({ data: { ok: true, succeeded: [], trackerOnly: true }, requested: [] }); }); }, title: "Already in Acumatica — just add to the receiving tracker" };
                } else if (ov === "tracker-only") {
                  // Already on tracker; action is create only. Locks once created.
                  primary = didCreate
                    ? { label: "✓ Created", disabled: true, fn: function(){}, title: "Created in Acumatica — Clear or re-parse to run again" }
                    : { label: "→ Create PO in Acumatica", disabled: !ok, fn: onCreatePOsClick, title: !ok ? "Acumatica credentials required" : "Already on the tracker — just create in Acumatica" };
                } else if (ov === "synced") {
                  primary = { label: "✓ Already complete", disabled: true, fn: function(){}, title: "This PO is already in Acumatica and on the tracker" };
                } else { // mixed
                  primary = (didCreate || didTracker)
                    ? { label: "✓ Done", disabled: true, fn: function(){}, title: "Completed this batch — Clear or re-parse to run again" }
                    : { label: "→ Create + add where needed", disabled: !ok, fn: onCreatePOsClick, title: "Acts per-PO; already-existing ones are skipped" };
                }
                var lockCreate = didCreate; // for the Advanced "create only" item
                return <>
                  <button onClick={primary.fn} disabled={primary.disabled} title={primary.title || ""} style={{ background: primary.disabled ? "var(--text-faint,#D1D5DB)" : "#047857", color: "#FFFFFF", border: "none", padding: "6px 14px", borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: primary.disabled ? "not-allowed" : "pointer", display: "inline-flex", alignItems: "center", gap: 6 }}>{primary.spin ? <><Spinner /> {primary.label}</> : primary.label}</button>
                  <div style={{ position: "relative", display: "inline-block" }}>
                    <button onClick={function() { setShowAdvanced(!showAdvanced); }} title="Individual actions" style={{ background: "transparent", color: "var(--text-muted,#6B7280)", border: "1px solid var(--border,#E5E7EB)", padding: "6px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>Advanced {showAdvanced ? "▴" : "▾"}</button>
                    {showAdvanced && <div style={{ position: "absolute", right: 0, top: "calc(100% + 4px)", background: "var(--panel,#FFFFFF)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, boxShadow: "0 6px 20px rgba(0,0,0,0.12)", padding: 6, zIndex: 50, minWidth: 220 }}>
                      <button onClick={function() { setShowAdvanced(false); openTrackerPreview(); }} style={{ display: "block", width: "100%", textAlign: "left", background: "transparent", border: "none", padding: "8px 10px", fontSize: 12, color: "var(--text-2,#374151)", cursor: "pointer", borderRadius: 6, fontFamily: "'Varela Round', sans-serif" }}>Add to tracker (preview first)</button>
                      <button onClick={function() { setShowAdvanced(false); addToTracker(allowRefsFromState()); }} style={{ display: "block", width: "100%", textAlign: "left", background: "transparent", border: "none", padding: "8px 10px", fontSize: 12, color: "var(--text-2,#374151)", cursor: "pointer", borderRadius: 6, fontFamily: "'Varela Round', sans-serif" }}>Add to tracker (skip duplicates)</button>
                      <button onClick={function() { if (lockCreate) return; setShowAdvanced(false); onCreatePOsClick(); }} disabled={!ok || lockCreate} title={lockCreate ? "Already created this batch" : ""} style={{ display: "block", width: "100%", textAlign: "left", background: "transparent", border: "none", padding: "8px 10px", fontSize: 12, color: (ok && !lockCreate) ? "var(--text-2,#374151)" : "#9CA3AF", cursor: (ok && !lockCreate) ? "pointer" : "not-allowed", borderRadius: 6, fontFamily: "'Varela Round', sans-serif" }}>Create in Acumatica only</button>
                    </div>}
                  </div>
                </>;
              })()}
            </div>
          </div>
          <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12, tableLayout: "auto" }}>
            <thead><tr>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", whiteSpace: "nowrap" })}>OData Status</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", minWidth: 108, whiteSpace: "nowrap" })}>NDC</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", minWidth: 92, whiteSpace: "nowrap" })}>GEN- Inventory ID</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", minWidth: 150 })}>Description (Acumatica)</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", whiteSpace: "nowrap" })}>UOM</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", minWidth: 150 })}>Drug Name (PO)</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", textAlign: "center" })}>Qty</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", textAlign: "right", whiteSpace: "nowrap" })}>Unit Cost</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", textAlign: "right", whiteSpace: "nowrap" })}>Line Total</th>
              <th style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", textAlign: "right", whiteSpace: "nowrap" })}>Avg Unit Cost</th>
              <th onClick={function() { setDeltaSort(deltaSort === "desc" ? "asc" : deltaSort === "asc" ? null : "desc"); }} style={Object.assign({}, S.th, { padding: "min(9px,var(--row-y,99px)) 10px", textAlign: "right", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" })}>{"Δ% Unit Cost"}{deltaSort === "desc" ? " ▾" : deltaSort === "asc" ? " ▴" : ""}</th>
            </tr></thead>
            <tbody>{sortedActiveResults.map(function(r, i) {
              var editedQty = screenshotQtys[r.ndc] != null ? parseInt(screenshotQtys[r.ndc]) : r.qty;
              var qtyChanged = screenshotQtys[r.ndc] != null && parseInt(screenshotQtys[r.ndc]) !== r.qty;
              var editedPrice = editedPrices[r.ndc] != null ? parseFloat(editedPrices[r.ndc]) : r.unitPrice;
              var priceChanged = editedPrices[r.ndc] != null && parseFloat(editedPrices[r.ndc]) !== r.unitPrice;
              var extCost = (editedQty && editedPrice) ? Math.round(editedQty * editedPrice * 100) / 100 : r.totalPrice;
              var descMM = descMismatch(r);
              // Row background: edited (amber) wins, then a description mismatch
              // (purple tint — distinct from the red "Missing" and amber "edited"),
              // then missing (red), else clean.
              var rowBg = (qtyChanged || priceChanged) ? "rgba(245,158,11,0.06)"
                : descMM ? "rgba(147,51,234,0.08)"
                : (r.ndcFound ? "transparent" : "rgba(239,68,68,0.04)");
              return <tr key={i} style={{ background: rowBg }}>
                <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px" })}><span style={S.badge(r.ndcFound ? "success" : "danger")}>{r.ndcFound ? <><IconCheck /> Match</> : <><IconAlert /> Missing</>}</span>{descMM ? <span title="PO drug name doesn't match the Acumatica description — verify the NDC mapped to the right item" style={{ display: "inline-block", marginLeft: 6, fontSize: 10, fontWeight: 700, color: "#7E22CE", background: "rgba(147,51,234,0.12)", border: "1px solid rgba(147,51,234,0.3)", borderRadius: 4, padding: "1px 5px", whiteSpace: "nowrap" }}>⚠ Desc?</span> : null}</td>
                <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px", whiteSpace: "nowrap", fontFamily: "monospace", fontSize: 12 })}>{r.ndc}</td>
                <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px", whiteSpace: "nowrap", fontFamily: "monospace", fontSize: 12, color: r.inventoryId ? "#059669" : "#9CA3AF" })}>{r.inventoryId || "—"}</td>
                <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px", minWidth: 150, wordBreak: "normal", overflowWrap: "break-word", color: descMM ? "#7E22CE" : undefined, fontWeight: descMM ? 600 : undefined })}>{r.acumaticaDesc || "—"}</td>
                <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px", whiteSpace: "nowrap", color: r.uom ? "#06B6D4" : "#9CA3AF" })}>{r.uom || "—"}</td>
                <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px", color: descMM ? "#7E22CE" : "var(--text-muted,#6B7280)", fontWeight: descMM ? 600 : undefined, minWidth: 150, wordBreak: "normal", overflowWrap: "break-word" })}>{r.drugName || "—"}</td>
                <td style={Object.assign({}, S.td, { padding: "min(8px,var(--row-y,99px)) 8px", textAlign: "center" })}><input style={Object.assign({}, S.inp, { width: 64, padding: "6px 8px", textAlign: "center", color: qtyChanged ? "#D97706" : "var(--text,#374151)", background: qtyChanged ? "rgba(245,158,11,0.1)" : "var(--panel-2,#F8F9FB)" })} type="number" value={screenshotQtys[r.ndc] != null ? screenshotQtys[r.ndc] : (r.qty || "")} onChange={function(e) { var updated = Object.assign({}, screenshotQtys); updated[r.ndc] = e.target.value; setScreenshotQtys(updated); }} /></td>
                <td style={Object.assign({}, S.td, { padding: "min(8px,var(--row-y,99px)) 8px", textAlign: "right" })}><input style={Object.assign({}, S.inp, { width: 82, padding: "6px 8px", textAlign: "right", color: priceChanged ? "#D97706" : "#059669", background: priceChanged ? "rgba(245,158,11,0.1)" : "var(--panel-2,#F8F9FB)" })} type="number" step="0.01" value={editedPrices[r.ndc] != null ? editedPrices[r.ndc] : (r.unitPrice || "")} onChange={function(e) { var updated = Object.assign({}, editedPrices); updated[r.ndc] = e.target.value; setEditedPrices(updated); }} /></td>
                <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px", textAlign: "right", whiteSpace: "nowrap" })}>{extCost ? "$" + extCost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—"}</td>
                {(function() {
                  var hasAvg = r.avgCost != null && r.avgCost > 0;
                  // Need a real UOM conversion factor from Acumatica to compare per-unit.
                  // If it's missing, DON'T guess — flag it so it gets fixed in Acumatica.
                  var noConv = hasAvg && !(r.uomConvFactor && r.uomConvFactor > 0);
                  var avgPerPkg = (hasAvg && r.uomConvFactor && r.uomConvFactor > 0) ? r.avgCost * r.uomConvFactor : null;
                  var pct = (avgPerPkg != null && avgPerPkg > 0 && editedPrice) ? ((editedPrice - avgPerPkg) / avgPerPkg) * 100 : null;
                  var isFlag = pct != null && pct >= flagThreshold;
                  var pctColor = pct == null ? "#9CA3AF" : isFlag ? "#FFFFFF" : pct >= 20 ? "#DC2626" : pct >= 10 ? "#D97706" : pct <= -10 ? "#059669" : "#6B7280";
                  var pctTdStyle = isFlag
                    ? Object.assign({}, S.td, { textAlign: "center", padding: "8px 10px" })
                    : Object.assign({}, S.td, { padding: "11px 10px", textAlign: "right", color: pctColor, fontWeight: pct != null && pct >= 20 ? 600 : 400 });
                  return <>
                    <td style={Object.assign({}, S.td, { padding: "min(11px,var(--row-y,99px)) 10px", textAlign: "right", whiteSpace: "nowrap", color: hasAvg ? "var(--text-2,#374151)" : "#9CA3AF" })}>{avgPerPkg != null ? "$" + avgPerPkg.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : (noConv ? "—" : "—")}</td>
                    <td style={pctTdStyle}>
                      {noConv ? <span title="No UOM conversion in Acumatica for this item — add it so unit cost can be compared" style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "var(--tint-amber,#FEF3C7)", color: "var(--warn-text,#92400E)", padding: "4px 10px", borderRadius: 999, fontSize: 11, fontWeight: 700, letterSpacing: 0.2, border: "1px solid #FCD34D" }}>{"⚠ No UOM conv"}</span>
                        : pct == null ? <span style={{ color: "var(--text-faint,#9CA3AF)" }}>{"—"}</span>
                        : isFlag ? <span style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "#DC2626", color: "#FFFFFF", padding: "4px 10px", borderRadius: 999, fontSize: 12, fontWeight: 700, letterSpacing: 0.3, boxShadow: "0 1px 2px rgba(220,38,38,0.3)" }}>{"⚠ +" + pct.toFixed(1) + "%"}</span>
                        : <span style={{ color: pctColor, fontWeight: pct >= 20 ? 600 : 400 }}>{(pct > 0 ? "+" : "") + pct.toFixed(1) + "%"}</span>}
                    </td>
                  </>;
                })()}
              </tr>;
            })}</tbody>
          </table>
        </div>
      </div>}

      {/* ── Acumatica auto-create: confirmation modal ──────────────────── */}
      {acuCreateConfirm && (function() {
        var posList = acuCreateConfirm.pos || [];
        var blockedList = acuCreateConfirm.blocked || [];
        var grandTotal = posList.reduce(function(s, p) { return s + (p.orderTotal || 0); }, 0);
        return <div onClick={function() { setAcuCreateConfirm(null); }} style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
          <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 8, padding: 24, width: "min(720px, 92vw)", maxHeight: "85vh", overflow: "auto", boxShadow: "0 10px 40px rgba(0,0,0,0.2)" }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 8 }}>Create {posList.length} PO{posList.length === 1 ? "" : "s"} in Acumatica?</div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 16 }}>One PO per PDF will be created with Hold:false (Open) and the values shown below. Stops on first failure.</div>
            {vendor === "ggm-crossovers" && <div style={{ fontSize: 12, color: "#6D28D9", background: "rgba(124,58,237,0.06)", border: "1px solid rgba(124,58,237,0.18)", borderRadius: 6, padding: "8px 10px", marginBottom: 16 }}>{"→"} After each Bloodworth PO is created, the matching dummy PO (Vetcove Generics {"·"} On Hold {"·"} same GGM warehouse) is found and deleted. If zero or more than one dummy matches, it's left untouched and flagged.</div>}

            {posList.length > 0 && <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, overflow: "hidden", marginBottom: blockedList.length > 0 ? 12 : 16 }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead><tr style={{ background: "var(--panel-2,#F9FAFB)", borderBottom: "1px solid var(--border,#E5E7EB)" }}>
                  <th style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>File</th>
                  <th style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Vendor</th>
                  <th style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Description</th>
                  <th style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Vendor Ref</th>
                  <th style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Warehouse</th>
                  <th style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "right", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Lines</th>
                  <th style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "right", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Total</th>
                </tr></thead>
                <tbody>{posList.map(function(p, i) {
                  return <tr key={i} style={{ borderBottom: i < posList.length - 1 ? "1px solid #F3F4F6" : "none" }}>
                    <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)", fontSize: 11 }}>{(p.file || "").split("/").pop()}</td>
                    <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)" }}>{p.vendorId}</td>
                    <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", color: p.description ? "var(--text-2,#374151)" : "#9CA3AF", fontStyle: p.description ? "normal" : "italic" }}>{p.description || "(blank)"}</td>
                    <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{p.vendorRef}</td>
                    <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)" }}>{p.location}</td>
                    <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)", textAlign: "right" }}>{p.lineCount}</td>
                    <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)", textAlign: "right" }}>${(p.orderTotal || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                  </tr>;
                })}</tbody>
                <tfoot><tr style={{ background: "var(--panel-2,#F9FAFB)", borderTop: "1px solid var(--border,#E5E7EB)" }}>
                  <td colSpan={6} style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "right", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Grand total:</td>
                  <td style={{ padding: "min(8px,var(--row-y,99px)) 10px", textAlign: "right", fontWeight: 700, color: "var(--text,#1F2937)" }}>${grandTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                </tr></tfoot>
              </table>
            </div>}

            {blockedList.length > 0 && <div style={{ background: "rgba(220,38,38,0.04)", border: "1px solid rgba(220,38,38,0.15)", borderRadius: 6, padding: 12, marginBottom: 16 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "#DC2626", marginBottom: 6 }}>{"⚠"} {blockedList.length} file{blockedList.length === 1 ? "" : "s"} blocked (will not be created):</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>{blockedList.map(function(b, i) {
                return <div key={i} style={{ fontSize: 11, color: "var(--text-muted,#6B7280)" }}><span style={{ fontFamily: "monospace", color: "var(--text-2,#374151)" }}>{(b.file || "").split("/").pop()}</span>: {b.reason}</div>;
              })}</div>
            </div>}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button onClick={function() { setAcuCreateConfirm(null); }} style={Object.assign({}, S.btn("ghost"), { padding: "8px 16px" })}>Cancel</button>
              {posList.length > 0 && <button onClick={function() { executeCreatePOs(posList); }} style={{ background: "#047857", color: "#FFFFFF", border: "none", padding: "8px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Create {posList.length} PO{posList.length === 1 ? "" : "s"}</button>}
            </div>
          </div>
        </div>;
      })()}

      {/* Live step progress now renders INSIDE the results modal (see renderProgressSteps) */}

      {/* ── Acumatica auto-create: results modal ───────────────────────── */}
      {acuCreateResult && (function() {
        var data = acuCreateResult.data || {};
        var requested = acuCreateResult.requested || [];
        var succeeded = data.succeeded || [];
        var failure = data.failure || null;
        var alreadyExists = data.alreadyExists || null;
        var allOk = data.ok === true && !failure;
        var failureRequested = failure ? requested[failure.poIndex] : null;
        var notAttempted = failure ? requested.slice(failure.poIndex + 1) : [];
        var trackerOnly = data.trackerOnly === true;
        return <div onClick={function() { setAcuCreateResult(null); setDummyDelete(null); setCreateProgress(null); }} style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
          <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 8, padding: 24, width: "min(720px, 92vw)", maxHeight: "85vh", overflow: "auto", boxShadow: "0 10px 40px rgba(0,0,0,0.2)" }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: (allOk || trackerOnly) ? "#047857" : "#DC2626", marginBottom: 8 }}>{trackerOnly ? "✓ Tracker updated" : allOk ? "✓ All POs created" : alreadyExists ? "⚠ Already in Acumatica — nothing created" : "⚠ Stopped on failure"}</div>
            {!alreadyExists && !trackerOnly && <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 16 }}>{succeeded.length} created, {failure ? "1 failed" : "0 failed"}{notAttempted.length > 0 ? ", " + notAttempted.length + " not attempted" : ""}</div>}

            {renderProgressSteps(TOOL_COLOR)}

            {alreadyExists && <div style={{ background: "rgba(180,83,9,0.06)", border: "1px solid rgba(180,83,9,0.25)", borderRadius: 6, padding: 12, marginBottom: 16 }}>
              <div style={{ fontSize: 13, color: "var(--text-2,#374151)", marginBottom: 10 }}>These POs already exist in Acumatica, so nothing was created. You can still add them to the receiving tracker below (any already on the tracker are skipped).</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {alreadyExists.map(function(e, i) {
                  return <div key={i} style={{ fontSize: 12, background: "var(--panel,#FFFFFF)", border: "1px solid #FED7AA", borderRadius: 6, padding: "8px 10px" }}>
                    <span style={{ fontFamily: "monospace", fontWeight: 600, color: "var(--text,#1F2937)" }}>{e.vendorRef}</span>
                    <span style={{ color: "var(--text-muted,#6B7280)" }}>{" → exists as "}</span>
                    <span style={{ fontFamily: "monospace", fontWeight: 600, color: "var(--warn-text,#B45309)" }}>{e.orderNbr || "PO"}</span>
                    {e.status ? <span style={{ color: "var(--text-muted,#6B7280)" }}>{" (" + e.status + ")"}</span> : null}
                  </div>;
                })}
              </div>
            </div>}

            {succeeded.length > 0 && <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "#047857", marginBottom: 8 }}>Created in Acumatica:</div>
              <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, overflow: "hidden" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                  <thead><tr style={{ background: "var(--panel-2,#F9FAFB)", borderBottom: "1px solid var(--border,#E5E7EB)" }}>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Order Nbr</th>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Vendor Ref</th>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Description</th>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "right", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Lines</th>
                    <th style={{ padding: "min(6px,var(--row-y,99px)) 10px", textAlign: "right", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Total</th>
                  </tr></thead>
                  <tbody>{succeeded.map(function(s, i) {
                    return <tr key={i} style={{ borderBottom: i < succeeded.length - 1 ? "1px solid #F3F4F6" : "none" }}>
                      <td style={{ padding: "min(6px,var(--row-y,99px)) 10px", color: "var(--text,#1F2937)", fontWeight: 600, fontFamily: "monospace" }}>{s.orderNbr || "?"}</td>
                      <td style={{ padding: "min(6px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{s.vendorRef}</td>
                      <td style={{ padding: "min(6px,var(--row-y,99px)) 10px", color: s.description ? "var(--text-2,#374151)" : "#9CA3AF", fontStyle: s.description ? "normal" : "italic" }}>{s.description || "(blank)"}</td>
                      <td style={{ padding: "min(6px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)", textAlign: "right" }}>{s.lineCount}</td>
                      <td style={{ padding: "min(6px,var(--row-y,99px)) 10px", color: "var(--text-2,#374151)", textAlign: "right" }}>${(s.orderTotal || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    </tr>;
                  })}</tbody>
                </table>
              </div>
            </div>}

            {dummyDelete && <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-2,#374151)", marginBottom: 8 }}>Dummy PO cleanup:</div>
              {dummyDelete.loading ? <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", display: "flex", alignItems: "center", gap: 6 }}><Spinner /> Finding and deleting dummy PO(s)...</div> :
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {(((dummyDelete.data || {}).results) || []).map(function(r, i) {
                    var good = r.deleted;
                    return <div key={i} style={{ fontSize: 12, border: "1px solid " + (good ? "rgba(4,120,87,0.25)" : "rgba(220,38,38,0.25)"), background: good ? "rgba(4,120,87,0.05)" : "rgba(220,38,38,0.04)", borderRadius: 6, padding: "8px 10px" }}>
                      <div><span style={{ fontWeight: 600, color: good ? "#047857" : "#DC2626" }}>{good ? "✓ Deleted" : "⚠ Not deleted"}</span><span style={{ color: "var(--text-muted,#6B7280)" }}>{" · "}{r.vendorId} {"·"} {r.warehouse}{r.orderNbr ? " · " : ""}</span>{r.orderNbr ? <span style={{ fontFamily: "monospace", color: "var(--text,#1F2937)", fontWeight: 600 }}>{r.orderNbr}</span> : null}</div>
                      {r.error ? <div style={{ color: "var(--text-muted,#6B7280)", marginTop: 3 }}>{r.error}</div> : null}
                      {r.hint ? <div style={{ color: "var(--warn-text,#B45309)", marginTop: 2 }}>{r.hint}</div> : null}
                      {r.candidates ? <div style={{ color: "var(--text-muted,#6B7280)", marginTop: 2 }}>Candidates: {r.candidates.map(function(c) { return c.orderNbr; }).join(", ")}</div> : null}
                    </div>;
                  })}
                  {(((dummyDelete.data || {}).results) || []).length === 0 && <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{(dummyDelete.data && dummyDelete.data.error) || "No dummy targets."}</div>}
                </div>}
            </div>}

            {succeeded.length > 0 && <div style={{ marginBottom: 16 }}>
              <button onClick={function() { setNdcSecOpen(!ndcSecOpen); }} style={{ background: "transparent", border: "none", padding: 0, cursor: "pointer", display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 600, color: "var(--text-2,#374151)", marginBottom: 8, fontFamily: "'Varela Round', sans-serif" }}>
                <span style={{ fontSize: 10, transform: ndcSecOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>{"▶"}</span>
                Line NDCs (Alternate ID) as created
              </button>
              {ndcSecOpen && succeeded.map(function(s, si) {
                var lr = s.lineResults || [];
                return <div key={si} style={{ marginBottom: 10, border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, overflow: "hidden" }}>
                  <div style={{ background: "var(--panel-2,#F9FAFB)", borderBottom: "1px solid var(--border,#E5E7EB)", padding: "6px 10px", fontSize: 11, color: "var(--text-muted,#6B7280)" }}>
                    <span style={{ fontFamily: "monospace", color: "var(--text,#1F2937)", fontWeight: 600 }}>{s.orderNbr}</span>
                    {" · keyed by "}<span style={{ color: s.method === "both" ? "#047857" : "#B45309", fontWeight: 600 }}>{s.method === "both" ? "Inventory ID + NDC" : "Inventory ID"}</span>
                    {s.createAltError ? <span style={{ color: "var(--warn-text,#B45309)" }}>{" · NDC-in-create rejected, used Inventory ID only"}</span> : null}
                  </div>
                  {s.createAltError && (s.createAltError.errorDetails || s.createAltError.rawBody || s.createAltError.reason) && <div style={{ background: "var(--tint-amber,#FFF7ED)", borderBottom: "1px solid #FED7AA", padding: "6px 10px", fontSize: 10, color: "#9A3412", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                    {s.createAltError.errorDetails && s.createAltError.errorDetails.length > 0
                      ? s.createAltError.errorDetails.map(function(e, ei) { return <div key={ei}>{e.field ? <span style={{ fontFamily: "monospace", marginRight: 6 }}>{e.field}:</span> : null}{e.message}</div>; })
                      : (s.createAltError.rawBody || s.createAltError.reason || "")}
                  </div>}
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                    <thead><tr style={{ background: "var(--panel,#FFFFFF)", borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>
                      <th style={{ padding: "4px 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Inventory ID</th>
                      <th style={{ padding: "4px 10px", textAlign: "left", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Alternate ID (NDC)</th>
                      <th style={{ padding: "4px 10px", textAlign: "right", fontWeight: 600, color: "var(--text-muted,#6B7280)" }}>Qty</th>
                    </tr></thead>
                    <tbody>{lr.map(function(l, li) {
                      return <tr key={li} style={{ borderBottom: li < lr.length - 1 ? "1px solid #F9FAFB" : "none" }}>
                        <td style={{ padding: "4px 10px", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{l.inventoryID || "—"}</td>
                        <td style={{ padding: "4px 10px", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{l.alternateID || "—"}</td>
                        <td style={{ padding: "4px 10px", color: "var(--text-2,#374151)", textAlign: "right" }}>{l.orderQty}</td>
                      </tr>;
                    })}</tbody>
                  </table>
                </div>;
              })}
            </div>}

            {failure && <div style={{ background: "rgba(220,38,38,0.04)", border: "1px solid rgba(220,38,38,0.2)", borderRadius: 6, padding: 12, marginBottom: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "#DC2626", marginBottom: 6 }}>Failed PO #{failure.poIndex + 1}:</div>
              <div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", marginBottom: 8 }}>
                <div>Vendor Ref: <span style={{ fontFamily: "monospace", color: "var(--text-2,#374151)" }}>{failure.vendorRef}</span>{failureRequested ? <> {"·"} File: <span style={{ fontFamily: "monospace", color: "var(--text-2,#374151)" }}>{(failureRequested.file || "").split("/").pop()}</span></> : null}</div>
                <div>Stage: <span style={{ color: "var(--text-2,#374151)" }}>{failure.stage}</span>{failure.status ? <> {"·"} HTTP {failure.status}</> : null}</div>
              </div>
              {failure.errorDetails && failure.errorDetails.length > 0 && <div style={{ background: "var(--panel,#FFFFFF)", border: "1px solid #FECACA", borderRadius: 4, padding: 8, fontSize: 11, color: "var(--err-text,#7F1D1D)" }}>
                {failure.errorDetails.map(function(e, i) {
                  return <div key={i} style={{ marginBottom: i < failure.errorDetails.length - 1 ? 4 : 0 }}>{e.field ? <span style={{ fontFamily: "monospace", marginRight: 6 }}>{e.field}:</span> : null}{e.message}</div>;
                })}
              </div>}
              {(!failure.errorDetails || failure.errorDetails.length === 0) && failure.rawBody && <pre style={{ background: "var(--panel,#FFFFFF)", border: "1px solid #FECACA", borderRadius: 4, padding: 8, fontSize: 10, color: "var(--err-text,#7F1D1D)", maxHeight: 200, overflow: "auto", margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{failure.rawBody}</pre>}
            </div>}

            {notAttempted.length > 0 && <div style={{ background: "var(--panel-2,#F9FAFB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, padding: 12, marginBottom: 16 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted,#6B7280)", marginBottom: 6 }}>Not attempted ({notAttempted.length}):</div>
              <div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)" }}>{notAttempted.map(function(p, i) { return <span key={i} style={{ fontFamily: "monospace", marginRight: 12 }}>{p.vendorRef}</span>; })}</div>
            </div>}

            {batchDone && batchDone.tracker && <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-2,#374151)", marginBottom: 8 }}>Tracker:</div>
              {batchDone.tracker.ok
                ? <div style={{ background: "var(--tint-green,#ECFDF5)", border: "1px solid #A7F3D0", borderRadius: 6, padding: "8px 12px", fontSize: 12, color: "#047857" }}>
                    {batchDone.tracker.count > 0
                      ? "✓ Added " + batchDone.tracker.count + " row" + (batchDone.tracker.count === 1 ? "" : "s") + (batchDone.tracker.tabs ? " to " + batchDone.tracker.tabs : "") + (batchDone.tracker.skipped ? " (" + batchDone.tracker.skipped + " already on tracker, skipped)" : "")
                      : "✓ Nothing to add — all rows were already on the tracker" + (batchDone.tracker.skipped ? " (" + batchDone.tracker.skipped + " skipped)" : "")}
                  </div>
                : <div style={{ background: "rgba(220,38,38,0.04)", border: "1px solid rgba(220,38,38,0.2)", borderRadius: 6, padding: "8px 12px", fontSize: 12, color: "#DC2626" }}>
                    {"⚠ Tracker add failed — " + (batchDone.tracker.fail || "unknown error") + ". The Acumatica PO was still created; use Advanced → Add to tracker to retry."}
                  </div>}
              {batchDone.tracker.held && batchDone.tracker.held.length > 0 && <div style={{ marginTop: 8, background: "rgba(180,83,9,0.06)", border: "1px solid rgba(180,83,9,0.25)", borderRadius: 6, padding: "8px 12px", fontSize: 12, color: "var(--warn-text,#B45309)" }}>
                {"⚠ " + batchDone.tracker.held.length + " PO(s) not written to the tracker — not created in Acumatica: " + batchDone.tracker.held.join(", ") + ". Re-parse and create these before adding them."}
              </div>}
            </div>}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button onClick={function() { setAcuCreateResult(null); setDummyDelete(null); setCreateProgress(null); }} style={Object.assign({}, S.btn(), { padding: "8px 16px" })}>Close</button>
              {alreadyExists && <button onClick={function() { var a = allowRefsFromState(); setAcuCreateResult(null); addToTracker(a); }} style={Object.assign({}, S.btn(), { padding: "8px 16px", background: "#8B5CF6", border: "1px solid #8B5CF6", color: "#fff" })}>{"→"} Add to tracker (skip duplicates)</button>}
            </div>
          </div>
        </div>;
      })()}

      {trackerPreview && <div onClick={function() { if (!trackerBusy) setTrackerPreview(null); }} style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1100 }}>
        <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#FFFFFF)", borderRadius: 8, padding: 24, width: "min(860px, 94vw)", maxHeight: "85vh", overflow: "auto", boxShadow: "0 10px 40px rgba(0,0,0,0.2)" }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 4 }}>Add to tracker</div>
          <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 16 }}>Review the rows, then confirm to append them to the bottom of each tab. Nothing existing is overwritten, and it lands correctly even if the sheet is filtered.{trackerPreview.unmapped ? "  ·  " + trackerPreview.unmapped + " line(s) skipped — warehouse not mapped to a tracker tab." : ""}</div>
          {trackerPreview.targets.map(function(t, ti) {
            return <div key={ti} style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-2,#374151)", marginBottom: 6 }}>{t.tab} <span style={{ color: "var(--text-faint,#9CA3AF)", fontWeight: 400 }}>{"· " + t.rows.length + " row" + (t.rows.length === 1 ? "" : "s")}</span></div>
              <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, overflow: "auto", maxHeight: 240 }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                  <thead><tr style={{ background: "var(--panel-2,#F9FAFB)" }}>{["Supplier", "NDC", "Product Description", "Pkg Size", "Pkg Qty", "Expected BOH", "PO No.", "Order Date"].map(function(h) { return <th key={h} style={{ padding: "5px 8px", textAlign: "left", color: "var(--text-muted,#6B7280)", fontWeight: 600, whiteSpace: "nowrap", position: "sticky", top: 0, background: "var(--panel-2,#F9FAFB)" }}>{h}</th>; })}</tr></thead>
                  <tbody>{t.rows.map(function(row, ri) {
                    return <tr key={ri} style={{ borderTop: "1px solid var(--border-soft,#F3F4F6)" }}>{row.map(function(cell, ci) {
                      return <td key={ci} style={{ padding: "5px 8px", color: "var(--text-2,#374151)", whiteSpace: "nowrap", maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", fontStyle: ci === 5 ? "italic" : "normal", color: ci === 5 ? "#9CA3AF" : "var(--text-2,#374151)" }}>{ci === 5 ? "= Pkg Size × Pkg Qty" : String(cell)}</td>;
                    })}</tr>;
                  })}</tbody>
                </table>
              </div>
            </div>;
          })}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
            <button onClick={function() { if (!trackerBusy) setTrackerPreview(null); }} disabled={trackerBusy} style={Object.assign({}, S.btn("ghost"), { padding: "8px 16px" })}>Cancel</button>
            <button onClick={confirmTrackerAppend} disabled={trackerBusy} style={Object.assign({}, S.btn(), { padding: "8px 16px", opacity: trackerBusy ? 0.7 : 1, cursor: trackerBusy ? "default" : "pointer" })}>{trackerBusy ? "Adding…" : "Confirm & append"}</button>
          </div>
        </div>
      </div>}
      </>}
    </div>
  );
}

/* ═══════ HILLS & PAWTREE TRACKER ═══════ */
function HillsTracker(props) {
  var toast = props.toast, ok = props.ok, lp = props.lp, cred = props.cred, gmail = props.gmail;
  var TOOL_COLOR = "#10B981";
  // Warehouse -> vendor + default recipients, mirrored from the Truckloader. The
  // live recipients come from the shared "truckloader-email-overrides" KV
  // (edited in the Truckloader Email tab); these are the fallback defaults.
  var HP_WH_META = {
    "HILL-CP-CA": { vendor: "Central Pet", label: "California", short: "CA", cpTo: "ap.petd.santafesprings@central.com, jcanter@centralpet.com, jspengler@central.com, hd-purchaseorders@vetcove.com" },
    "PHIL-PA":    { vendor: "Phillips", label: "Pennsylvania", short: "PA", cpTo: "james.hencken@phillipspet.com, Zach.Monroe@phillipspet.com, luis.rodriguez@phillipspet.com, hd-purchaseorders@vetcove.com" },
    "PHIL-CO":    { vendor: "Phillips", label: "Colorado", short: "CO", cpTo: "Ysidro.Lucero@phillipspet.com, hd-purchaseorders@vetcove.com" },
    "PHIL-SC":    { vendor: "Phillips", label: "South Carolina", short: "SC", cpTo: "hd-purchaseorders@vetcove.com" },
  };
  // Shared email overrides from the Truckloader Email tab (keyed by warehouse).
  var _emailOv = useState({}), emailOverrides = _emailOv[0], setEmailOverrides = _emailOv[1];
  useEffect(function() {
    var m = true;
    kvGet("truckloader-email-overrides").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (m && d && d.data && typeof d.data === "object") setEmailOverrides(d.data);
    }).catch(function() {});
    return function() { m = false; };
  }, []);
  // Resolve a raw warehouse code to its vendor + live recipients.
  function hpVendorInfo(rawWh) {
    var wh = (rawWh || "").trim();
    var metaDef = HP_WH_META[wh];
    if (!metaDef) return null; // not a Hills warehouse we email (e.g. Pawtree)
    var ov = emailOverrides[wh] || {};
    // Use the Truckloader Email tab's Central Pet / Phillips recipients (cpTo/cpCc)
    // when set, else the built-in default. Trim first so a blank or whitespace-only
    // override can never produce an empty To header. To is GUARANTEED non-empty.
    var ovTo = (ov.cpTo == null ? "" : String(ov.cpTo)).trim();
    var to = ovTo !== "" ? ovTo : metaDef.cpTo;
    if (!to || !to.trim()) to = metaDef.cpTo; // final safety net
    var cc = (ov.cpCc == null ? "" : String(ov.cpCc)).trim();
    return { vendor: metaDef.vendor, label: metaDef.label, short: metaDef.short, to: to, cc: cc, usedOverride: ovTo !== "" };
  }
  var _hpDraft = useState(null), hpDraftMsg = _hpDraft[0], setHpDraftMsg = _hpDraft[1];
  var _hpConfirm = useState(null), hpConfirm = _hpConfirm[0], setHpConfirm = _hpConfirm[1];
  var _d = useState([]), data = _d[0], setData = _d[1];
  var _ld = useState(false), loading = _ld[0], setLoading = _ld[1];
  var _meta = useState({}), meta = _meta[0], setMeta = _meta[1];
  var _hpSort = useState({ col: "date", dir: "asc" }), hpSort = _hpSort[0], setHpSort = _hpSort[1];
  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);

  // Persist ETA and Notes in KV (shared) + localStorage (cache)
  var storageKey = "hills-pawtree-meta";
  var kvMetaKey = "hills-pawtree-meta";
  var metaRef = useRef(meta);
  metaRef.current = meta;

  useEffect(function() {
    var m = true;
    (async function() {
      // Try KV first
      try {
        var resp = await kvGet(kvMetaKey);
        var json = await resp.json();
        if (m && json.data && typeof json.data === "object" && Object.keys(json.data).length > 0) {
          setMeta(json.data);
          sSet(storageKey, json.data);
          return;
        }
      } catch (e) {}
      // Fall back to localStorage
      if (m) { var saved = sGet(storageKey); if (saved) setMeta(saved); }
    })();
    return function() { m = false; };
  }, []);

  // Poll KV every 10 seconds for changes from other users
  useEffect(function() {
    var m = true;
    var poll = setInterval(async function() {
      try {
        var resp = await kvGet(kvMetaKey);
        var json = await resp.json();
        if (!m || !json.data || typeof json.data !== "object") return;
        var remote = json.data;
        if (JSON.stringify(remote) !== JSON.stringify(metaRef.current)) {
          // Merge: remote wins for fields the local user hasn't touched recently
          var merged = Object.assign({}, remote);
          setMeta(merged);
          sSet(storageKey, merged);
        }
      } catch (e) {}
    }, 30000);
    return function() { m = false; clearInterval(poll); };
  }, []);

  function updateMeta(po, field, value) {
    var updated = Object.assign({}, meta);
    if (!updated[po]) updated[po] = {};
    updated[po][field] = value;
    setMeta(updated);
    sSet(storageKey, updated);
    // Save to KV for sharing
    kvPost(kvMetaKey, updated).catch(function() {});
  }

  // Arrow up/down move focus between rows within the same editable column (ETA / Notes).
  function hpNav(e, col, i) {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    var target = i + (e.key === "ArrowDown" ? 1 : -1);
    var el = document.querySelector('[data-navcol="' + col + '"][data-navrow="' + target + '"]');
    if (el) { el.focus(); if (el.select) el.select(); }
  }

  var fetchData = useCallback(async function() {
    if (!ok) { lp(); return; }
    setLoading(true);
    try {
      var rows = await fetchAcumatica("hills-pawtree", null, cred.username, cred.password);
      setData(rows);
      sSet("hills-pawtree-data", { rows: rows, fetchedAt: Date.now() });
      toast("Hills & Pawtree: Loaded " + rows.length + " POs");
    } catch (err) { toast("Error: " + err.message, "error"); }
    finally { setLoading(false); }
  }, [ok, lp, cred, toast]);

  useEffect(function() {
    if (!ok || !cred || !cred.username) return;
    var cached = sGet("hills-pawtree-data");
    if (cached && cached.rows && cached.rows.length > 0) {
      setData(cached.rows);
      // Check if last fetch was more than 24 hours ago
      var age = Date.now() - (cached.fetchedAt || 0);
      if (age > 24 * 60 * 60 * 1000) fetchData();
    } else {
      fetchData();
    }
  }, [ok]);

  function simplifyWarehouse(wh, vendor) {
    var w = (wh || "").trim();
    var v = (vendor || "").trim();
    if (v === "VID0040" || v.toLowerCase().indexOf("pawtree") >= 0) return "CA - Pawtree";
    if (w.indexOf("CP-CA") >= 0) return "CA";
    if (w.indexOf("CP-NJ") >= 0) return "NJ";
    if (w.indexOf("CP-FL") >= 0) return "FL";
    if (w.indexOf("CP-TX") >= 0) return "TX";
    return w.replace("HILL-", "");
  }

  function parseDate(d) {
    if (!d) return null;
    var s = String(d);
    if (s.indexOf("T") >= 0) s = s.split("T")[0];
    var parts = s.split(/[-\/]/);
    if (parts.length === 3) {
      var yr = parts[0].length === 4 ? parseInt(parts[0]) : parseInt(parts[2]);
      var mo = parts[0].length === 4 ? parseInt(parts[1]) - 1 : parseInt(parts[0]) - 1;
      var dy = parts[0].length === 4 ? parseInt(parts[2]) : parseInt(parts[1]);
      var dt = new Date(yr, mo, dy);
      if (!isNaN(dt.getTime())) return dt;
    }
    var fallback = new Date(d);
    return isNaN(fallback.getTime()) ? null : fallback;
  }

  function businessDaysSince(date) {
    if (!date) return 0;
    var now = new Date(); now.setHours(0,0,0,0);
    var d = new Date(date); d.setHours(0,0,0,0);
    if (d >= now) return 0;
    var count = 0;
    var cur = new Date(d);
    while (cur < now) {
      cur.setDate(cur.getDate() + 1);
      var day = cur.getDay();
      if (day !== 0 && day !== 6) count++;
    }
    return count;
  }

  function isDatePast(dateStr) {
    var d = parseDate(dateStr);
    if (!d) return false;
    var now = new Date(); now.setHours(0,0,0,0);
    return d < now;
  }

  // For a bare month/day, anchor the year to a reference date (the PO's order
  // date) rather than today — an ETA can't precede the order, so a month/day
  // that falls before the order date must be the following year. This stays
  // correct even when the ETA is entered late. Falls back to today if no
  // reference date is available.
  function smartEtaYear(month, day, refDate) {
    var ref = (refDate && !isNaN(refDate.getTime()))
      ? new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate())
      : (function() { var t = new Date(); return new Date(t.getFullYear(), t.getMonth(), t.getDate()); })();
    var y = ref.getFullYear();
    var cand = new Date(y, month - 1, day);
    return cand < ref ? y + 1 : y;
  }
  // Normalize an ETA the user typed. Accepts M/D (year auto-filled from refDate),
  // M/D/YY, or M/D/YYYY (also tolerates - as a separator). Unparseable input is
  // left as-is so we never clobber what the user typed.
  function normalizeEta(raw, refDate) {
    if (raw == null) return "";
    var s = String(raw).trim();
    if (!s) return "";
    var m = s.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2}|\d{4}))?$/);
    if (!m) return s;
    var month = parseInt(m[1], 10), day = parseInt(m[2], 10);
    if (month < 1 || month > 12 || day < 1 || day > 31) return s;
    var year;
    if (m[3] == null || m[3] === "") year = smartEtaYear(month, day, refDate);
    else if (m[3].length === 2) year = 2000 + parseInt(m[3], 10);
    else year = parseInt(m[3], 10);
    return month + "/" + day + "/" + year;
  }

  function formatDate(d) {
    var dt = parseDate(d);
    if (!dt) return "";
    return (dt.getMonth() + 1) + "/" + dt.getDate() + "/" + dt.getFullYear();
  }

  // Sort: NJ first, then CA, then CA - Pawtree
  var sorted = useMemo(function() {
    var arr = data.slice();
    if (hpSort.col === "date") {
      arr.sort(function(a, b) { var da = parseDate(a.DateOrdered) || new Date(0); var db = parseDate(b.DateOrdered) || new Date(0); return hpSort.dir === "desc" ? db - da : da - db; });
    } else if (hpSort.col === "po") {
      arr.sort(function(a, b) { return hpSort.dir === "desc" ? (b.PONumber || "").localeCompare(a.PONumber || "") : (a.PONumber || "").localeCompare(b.PONumber || ""); });
    } else if (hpSort.col === "wh") {
      arr.sort(function(a, b) { var wa = simplifyWarehouse(a.Warehouse, a.Vendor); var wb = simplifyWarehouse(b.Warehouse, b.Vendor); return hpSort.dir === "desc" ? wb.localeCompare(wa) : wa.localeCompare(wb); });
    } else {
      arr.sort(function(a, b) { var wa = simplifyWarehouse(a.Warehouse, a.Vendor); var wb = simplifyWarehouse(b.Warehouse, b.Vendor); var order = { "NJ": 0, "CA": 1, "FL": 2, "TX": 3, "CA - Pawtree": 4 }; var oa = order[wa] != null ? order[wa] : 5; var ob = order[wb] != null ? order[wb] : 5; if (oa !== ob) return oa - ob; return (a.PONumber || "").localeCompare(b.PONumber || ""); });
    }
    return arr;
  }, [data, hpSort]);

  var stats = useMemo(function() {
    var total = data.length;
    var overdue = data.filter(function(r) { return businessDaysSince(parseDate(r.DateOrdered)) >= 14; }).length;
    var withEta = data.filter(function(r) { return meta[r.PONumber] && meta[r.PONumber].eta; }).length;
    var pastEta = data.filter(function(r) { var m = meta[r.PONumber]; return m && m.eta && isDatePast(m.eta); }).length;
    return { total: total, overdue: overdue, withEta: withEta, pastEta: pastEta };
  }, [data, meta]);

  // Overdue-ETA POs = rows whose ETA cell is red (ETA set AND in the past),
  // grouped BY WAREHOUSE (CA, PA, CO, NJ, ...). One draft per warehouse, each to
  // that warehouse's own contacts. Pawtree and any non-Hills warehouse are
  // skipped (no contact mapping to email).
  var overdueByWh = useMemo(function() {
    var groups = {}; // rawWh -> { wh, label, vendor, to, cc, pos:[{po, eta, ordered}] }
    data.forEach(function(r) {
      var po = r.PONumber || "";
      var pm = meta[po] || {};
      if (!pm.eta || !isDatePast(pm.eta)) return;        // only red ETAs
      var wh = (r.Warehouse || "").trim();
      var info = hpVendorInfo(wh);
      if (!info) return;                                  // not an emailable Hills wh
      if (!groups[wh]) groups[wh] = { wh: wh, label: info.label, short: info.short, vendor: info.vendor, to: info.to, cc: info.cc, pos: [] };
      groups[wh].pos.push({ po: po, eta: pm.eta, ordered: formatDate(r.DateOrdered) });
    });
    return groups;
  }, [data, meta, emailOverrides]);

  function buildOverdueDraft(g) {
    var pos = g.pos.slice().sort(function(a, b) { return (a.eta || "").localeCompare(b.eta || ""); });
    var rowsHtml = pos.map(function(p) {
      return "<tr>" +
        "<td style=\"padding:4px 10px;border:1px solid #ddd;\">" + p.po + "</td>" +
        "<td style=\"padding:4px 10px;border:1px solid #ddd;\">" + p.ordered + "</td>" +
        "<td style=\"padding:4px 10px;border:1px solid #ddd;\">" + p.eta + "</td>" +
        "</tr>";
    }).join("");
    var intro = "Hi " + (g.short ? g.short + " " : "") + g.vendor + " team,<br><br>" +
      "The following POs below are past their eta. Could you confirm whether they've been received on your end?<br><br>";
    var table = "<table style=\"border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px;\">" +
      "<thead><tr>" +
      "<th style=\"padding:4px 10px;border:1px solid #ddd;background:#f3f4f6;text-align:left;\">PO #</th>" +
      "<th style=\"padding:4px 10px;border:1px solid #ddd;background:#f3f4f6;text-align:left;\">PO Order Date</th>" +
      "<th style=\"padding:4px 10px;border:1px solid #ddd;background:#f3f4f6;text-align:left;\">ETA</th>" +
      "</tr></thead><tbody>" + rowsHtml + "</tbody></table>";
    var htmlBody = intro + table + "<br>Thank you!";
    var today = new Date();
    var subject = g.vendor + " Overdue ETA PO Confirmation - " +
      (today.getMonth() + 1) + "/" + today.getDate() + "/" + today.getFullYear();
    return { to: g.to, cc: g.cc || "", subject: subject, htmlBody: htmlBody, attachments: [] };
  }

  // Step 1: open a confirmation modal showing exactly who each draft goes to,
  // so recipients can be verified BEFORE any draft is created.
  function createAllOverdueDrafts() {
    if (!gmail || !gmail.token) { toast("Connect Gmail first (bottom-left)", "error"); return; }
    var whs = Object.keys(overdueByWh);
    if (!whs.length) { toast("No overdue-ETA POs to email", "error"); return; }
    var preview = whs.sort(function(a, b) { return overdueByWh[a].label.localeCompare(overdueByWh[b].label); })
      .map(function(wh) {
        var g = overdueByWh[wh];
        return {
          wh: wh, label: g.label, short: g.short, vendor: g.vendor,
          to: g.to, cc: g.cc || "",
          toList: String(g.to || "").split(/[,;]+/).map(function(s) { return s.trim(); }).filter(Boolean),
          ccList: String(g.cc || "").split(/[,;]+/).map(function(s) { return s.trim(); }).filter(Boolean),
          usedOverride: g.usedOverride, poCount: g.pos.length,
        };
      });
    setHpConfirm(preview);
  }

  // Step 2: actually create the drafts after the user confirms recipients.
  async function confirmCreateDrafts() {
    var preview = hpConfirm || [];
    setHpConfirm(null);
    if (!preview.length) return;
    var drafts = preview.map(function(p) { return buildOverdueDraft(overdueByWh[p.wh]); });
    try {
      var result = await postGmailDrafts(drafts, gmail.token);
      var made = result.created != null ? result.created : (drafts.length - (result.failed || 0));
      setHpDraftMsg({ count: made, total: drafts.length, whs: preview.map(function(p) { return p.label; }) });
      if (result.failed > 0) toast(made + " of " + drafts.length + " drafts created — " + result.failed + " failed", "error");
      else toast(made + " overdue-ETA draft" + (made === 1 ? "" : "s") + " created (one per warehouse)", "success");
    } catch (err) { toast("Gmail error: " + err.message, "error"); }
  }

  return <div>
    {hpConfirm && <div onClick={function() { setHpConfirm(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#fff)", borderRadius: 14, maxWidth: 680, width: "100%", maxHeight: "85vh", overflow: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
        <div style={{ padding: "18px 22px", borderBottom: "1px solid var(--border-soft,#F3F4F6)", position: "sticky", top: 0, background: "var(--panel,#fff)" }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: "var(--text,#1F2937)" }}>Confirm overdue-ETA emails</div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted,#6B7280)", marginTop: 3 }}>{hpConfirm.length} draft{hpConfirm.length === 1 ? "" : "s"} will be created — one per warehouse. Check the recipients below before creating.</div>
        </div>
        <div style={{ padding: "8px 22px 18px" }}>
          {hpConfirm.map(function(p) {
            return <div key={p.wh} style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, padding: "12px 14px", marginTop: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text,#1F2937)" }}>{p.short} {p.vendor}</span>
                <span style={{ fontSize: 11, color: "var(--text-muted,#6B7280)" }}>{p.label} · {p.poCount} PO{p.poCount === 1 ? "" : "s"}</span>
                <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 10, background: p.usedOverride ? "var(--tint-blue,#EFF6FF)" : "var(--border-soft,#F3F4F6)", color: p.usedOverride ? "#2563EB" : "var(--text-muted,#6B7280)", fontWeight: 600 }}>{p.usedOverride ? "from Truckloader Email tab" : "default contacts"}</span>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted,#6B7280)", fontWeight: 600, marginBottom: 3 }}>To ({p.toList.length}):</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: p.ccList.length ? 8 : 0 }}>
                {p.toList.length ? p.toList.map(function(e, i) { return <span key={i} style={{ fontSize: 11.5, padding: "3px 9px", borderRadius: 6, background: "var(--chip,#F3F4F6)", color: "var(--text-2,#374151)", fontFamily: "monospace" }}>{e}</span>; }) : <span style={{ fontSize: 11.5, color: "#DC2626", fontWeight: 600 }}>⚠ No recipients — will not send</span>}
              </div>
              {p.ccList.length > 0 && <>
                <div style={{ fontSize: 11.5, color: "var(--text-muted,#6B7280)", fontWeight: 600, marginBottom: 3 }}>Cc ({p.ccList.length}):</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {p.ccList.map(function(e, i) { return <span key={i} style={{ fontSize: 11.5, padding: "3px 9px", borderRadius: 6, background: "var(--panel-2,#F9FAFB)", color: "var(--text-muted,#6B7280)", fontFamily: "monospace" }}>{e}</span>; })}
                </div>
              </>}
            </div>;
          })}
        </div>
        <div style={{ padding: "14px 22px", borderTop: "1px solid var(--border-soft,#F3F4F6)", display: "flex", justifyContent: "flex-end", gap: 10, position: "sticky", bottom: 0, background: "var(--panel,#fff)" }}>
          <button onClick={function() { setHpConfirm(null); }} style={{ padding: "9px 18px", borderRadius: 8, border: "1px solid var(--border,#E5E7EB)", background: "var(--panel,#fff)", color: "var(--text-2,#374151)", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Cancel</button>
          <button onClick={confirmCreateDrafts} disabled={hpConfirm.some(function(p) { return p.toList.length === 0; })} style={{ padding: "9px 18px", borderRadius: 8, border: "none", background: hpConfirm.some(function(p) { return p.toList.length === 0; }) ? "var(--border,#E5E7EB)" : TOOL_COLOR, color: hpConfirm.some(function(p) { return p.toList.length === 0; }) ? "#9CA3AF" : "#fff", fontSize: 13, fontWeight: 700, cursor: hpConfirm.some(function(p) { return p.toList.length === 0; }) ? "default" : "pointer" }}>{"✉ Create " + hpConfirm.length + " draft" + (hpConfirm.length === 1 ? "" : "s")}</button>
        </div>
      </div>
    </div>}
    <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20 }}>
      <Gate ok={ok} prompt={lp} style={Object.assign({}, S.btn(), { padding: "10px 20px" })} onClick={fetchData} disabled={loading}>{loading ? <><Spinner /> Fetching...</> : <><IconRefresh /> {data.length > 0 ? "Refresh" : "Load Data"}</>}</Gate>
      {data.length > 0 && <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{data.length} open POs</span>}
      {data.length > 0 && (function() { var cached = sGet("hills-pawtree-data"); if (cached && cached.fetchedAt) { var d = new Date(cached.fetchedAt); return <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>Last refreshed: {d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>; } return null; })()}
    </div>

    {data.length > 0 && <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 14, marginBottom: 20 }}>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-blue,#EEF4FF)" })}><div style={{ fontSize: 11, color: "#6B8ABF", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Open POs</div><div style={{ fontSize: 28, fontWeight: 500, color: "#2563EB", marginTop: 6 }}>{stats.total}</div></div>
      <div style={Object.assign({}, S.statCard, { background: stats.overdue > 0 ? "var(--tint-red,#FEF2F2)" : "var(--tint-green,#ECFDF5)" })}><div style={{ fontSize: 11, color: stats.overdue > 0 ? "#C47070" : "#6B9E8A", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Overdue (14+ days)</div><div style={{ fontSize: 28, fontWeight: 500, color: stats.overdue > 0 ? "#DC2626" : "#059669", marginTop: 6 }}>{stats.overdue}</div></div>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-amber,#FEF7EC)" })}><div style={{ fontSize: 11, color: "#B08A4A", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>ETA Set</div><div style={{ fontSize: 28, fontWeight: 500, color: "#D97706", marginTop: 6 }}>{stats.withEta}</div></div>
      <div style={Object.assign({}, S.statCard, { background: stats.pastEta > 0 ? "var(--tint-red,#FEF2F2)" : "var(--tint-green,#ECFDF5)" })}><div style={{ fontSize: 11, color: stats.pastEta > 0 ? "#C47070" : "#6B9E8A", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Past ETA</div><div style={{ fontSize: 28, fontWeight: 500, color: stats.pastEta > 0 ? "#DC2626" : "#059669", marginTop: 6 }}>{stats.pastEta}</div></div>
    </div>}

    {data.length > 0 && (function() {
      var whs = Object.keys(overdueByWh).sort(function(a, b) { return overdueByWh[a].label.localeCompare(overdueByWh[b].label); });
      var totalDrafts = whs.length;
      return <div style={Object.assign({}, S.card, { marginBottom: 20 })}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div style={{ flex: "1 1 320px" }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: "var(--text,#1F2937)" }}>Overdue ETA Email</div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginTop: 2 }}>Creates one Gmail draft per warehouse with past-ETA POs (red ETA cells), each addressed to that warehouse's contacts from the Truckloader Email tab.</div>
            {totalDrafts > 0 && <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
              {whs.map(function(wh) { var g = overdueByWh[wh]; return <span key={wh} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 12, background: "var(--chip,#F3F4F6)", color: "var(--text-2,#374151)", fontWeight: 600 }}>{g.label + " (" + g.pos.length + ")"}</span>; })}
            </div>}
          </div>
          <button onClick={createAllOverdueDrafts} disabled={totalDrafts === 0} style={{ padding: "11px 18px", borderRadius: 8, border: "none", background: totalDrafts > 0 ? TOOL_COLOR : "var(--border,#E5E7EB)", color: totalDrafts > 0 ? "#fff" : "#9CA3AF", fontSize: 13, fontWeight: 700, cursor: totalDrafts > 0 ? "pointer" : "default", whiteSpace: "nowrap" }}>{totalDrafts > 0 ? "✉ Create " + totalDrafts + " draft" + (totalDrafts === 1 ? "" : "s") : "No overdue ETAs"}</button>
        </div>
        {hpDraftMsg && <div style={{ marginTop: 12, padding: "8px 14px", background: "var(--tint-green,#ECFDF5)", border: "1px solid #A7F3D0", borderRadius: 8, fontSize: 12, color: "#059669", fontWeight: 600 }}>{"✓ " + hpDraftMsg.count + " draft" + (hpDraftMsg.count === 1 ? "" : "s") + " created (" + (hpDraftMsg.whs || []).join(", ") + ") — check your Gmail drafts."}</div>}
      </div>;
    })()}

    {data.length > 0 ? <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto" })}>
      <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 13 }}>
        <thead><tr>
          <th onClick={function() { setHpSort(hpSort.col === "po" ? { col: "po", dir: hpSort.dir === "desc" ? "asc" : "desc" } : { col: "po", dir: "asc" }); }} style={Object.assign({}, S.th, { cursor: "pointer", userSelect: "none" })}>PO{hpSort.col === "po" ? (hpSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>
          <th onClick={function() { setHpSort(hpSort.col === "wh" ? { col: "wh", dir: hpSort.dir === "desc" ? "asc" : "desc" } : { col: "wh", dir: "asc" }); }} style={Object.assign({}, S.th, { cursor: "pointer", userSelect: "none" })}>Warehouse{hpSort.col === "wh" ? (hpSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>
          <th onClick={function() { setHpSort(hpSort.col === "date" ? { col: "date", dir: hpSort.dir === "desc" ? "asc" : "desc" } : { col: "date", dir: "desc" }); }} style={Object.assign({}, S.th, { cursor: "pointer", userSelect: "none" })}>PO Order Date{hpSort.col === "date" ? (hpSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>
          <th style={Object.assign({}, S.th, { minWidth: 140 })}>PO ETA</th>
          <th style={Object.assign({}, S.th, { minWidth: 200 })}>Notes</th>
        </tr></thead>
        <tbody>{sorted.map(function(r, i) {
          var po = r.PONumber || "";
          var wh = simplifyWarehouse(r.Warehouse, r.Vendor);
          var orderedDate = parseDate(r.DateOrdered);
          var bDays = businessDaysSince(orderedDate);
          var isOverdue = bDays >= 14;
          var poMeta = meta[po] || {};
          var etaPast = poMeta.eta && isDatePast(poMeta.eta);

          return <tr key={i}>
            <td style={Object.assign({}, S.td, { fontWeight: 600, color: "var(--text,#1F2937)" })}>{po}</td>
            <td style={S.td}><span style={Object.assign({}, S.badge(wh === "NJ" ? "blue" : wh === "FL" ? "danger" : wh === "TX" ? "success" : wh.indexOf("Pawtree") >= 0 ? "purple" : "default"))}>{wh}</span></td>
            <td style={Object.assign({}, S.td, { position: "relative" })}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ color: isOverdue ? "#DC2626" : "var(--text-2,#374151)" }}>{formatDate(r.DateOrdered)}</span>
                {isOverdue && <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 10, background: "var(--tint-red,#FEF2F2)", color: "#DC2626", fontWeight: 600 }}>{bDays}d overdue</span>}
              </div>
            </td>
            <td style={S.td}>
              <input type="text" data-navcol="eta" data-navrow={i} onKeyDown={function(e) { hpNav(e, "eta", i); }} value={poMeta.eta || ""} onChange={function(e) { updateMeta(po, "eta", e.target.value); }} onBlur={function(e) { var norm = normalizeEta(e.target.value, orderedDate); if (norm !== (poMeta.eta || "")) updateMeta(po, "eta", norm); }} placeholder="mm/dd/yyyy" style={Object.assign({}, S.inp, { padding: "6px 10px", background: etaPast ? "rgba(220,38,38,0.06)" : (poMeta.eta ? "var(--panel-2,#F9FAFB)" : "#FBEADB"), borderColor: etaPast ? "rgba(220,38,38,0.3)" : (poMeta.eta ? "var(--border,#E5E7EB)" : "transparent"), color: etaPast ? "#DC2626" : "var(--text-2,#374151)" })} />
              {etaPast && <div style={{ fontSize: 10, color: "#DC2626", marginTop: 2, fontWeight: 500 }}>Should be delivered</div>}
            </td>
            <td style={S.td}>
              <input type="text" data-navcol="notes" data-navrow={i} onKeyDown={function(e) { hpNav(e, "notes", i); }} value={poMeta.notes || ""} onChange={function(e) { updateMeta(po, "notes", e.target.value); }} placeholder="Add notes..." style={Object.assign({}, S.inp, { padding: "6px 10px" })} />
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div> : !loading && <div style={Object.assign({}, S.card, { textAlign: "center", padding: 60, color: "var(--text-faint,#9CA3AF)" })}>Click <strong>Load Data</strong> to fetch open Hills & Pawtree POs from Acumatica.</div>}
  </div>;
}

/* ═══════ FUZE TRACKER ═══════ */
function FuzeTracker(props) {
  var toast = props.toast, cred = props.cred;
  var TOOL_COLOR = "#F59E0B";
  var _wh = useState("TP-NY"), whTab = _wh[0], setWhTab = _wh[1];
  var _d = useState([]), data = _d[0], setData = _d[1];
  var _ld = useState(false), loading = _ld[0], setLoading = _ld[1];
  var _q = useState(""), search = _q[0], setSearch = _q[1];
  var _vf = useState("all"), vendorFilter = _vf[0], setVendorFilter = _vf[1];
  var _sf = useState("all"), statusFilter = _sf[0], setStatusFilter = _sf[1];
  var _idMap = useState({}), invIdMap = _idMap[0], setInvIdMap = _idMap[1];
  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);

  function normalizeNdc(s) { return (s || "").replace(/\D/g, ""); }

  useEffect(function() {
    if (!cred || !cred.username || !cred.password) return;
    var m = true;
    var crossRefP = fetch("/api/acumatica", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "stock-cross-ref", username: cred.username, password: cred.password }),
    }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; });
    var ndcLookupP = fetch("/api/acumatica", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "ndc-lookup", username: cred.username, password: cred.password }),
    }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; });
    Promise.all([crossRefP, ndcLookupP]).then(function(both) {
      if (!m) return;
      var map = {};
      if (both[0] && both[0].data) {
        both[0].data.forEach(function(row) {
          var ndc = normalizeNdc(row.NDC);
          var invId = (row.InventoryID || "").trim();
          if (ndc && invId && !map[ndc]) map[ndc] = invId;
        });
      }
      if (both[1] && both[1].data) {
        both[1].data.forEach(function(row) {
          var ndc = normalizeNdc(row.AlternateID);
          var invId = (row.InventoryID || "").trim();
          if (ndc && invId && !map[ndc]) map[ndc] = invId;
        });
      }
      setInvIdMap(map);
    });
    return function() { m = false; };
  }, [cred]);

  var _lastFetched = useState(null), lastFetched = _lastFetched[0], setLastFetched = _lastFetched[1];
  var fetchSheet = useCallback(function(wh, silent) {
    if (!silent) setLoading(true);
    fetch("/api/sheets?wh=" + encodeURIComponent(wh) + "&_t=" + Date.now(), { cache: "no-store" })
      .then(function(r) { return r.json(); })
      .then(function(json) {
        if (json.error) { if (!silent) toast(json.error, "error"); setData([]); }
        else {
          setData(json.data || []);
          setLastFetched(Date.now());
          if (!silent) toast("Loaded " + (json.count || 0) + " items for " + wh);
          kvPost("fuze-tracker-" + wh, { data: json.data || [], fetchedAt: Date.now() }).catch(function() {});
        }
      })
      .catch(function(err) { if (!silent) toast("Error: " + err.message, "error"); })
      .finally(function() { setLoading(false); });
  }, [toast]);

  function getTodayReset() {
    var now = new Date();
    var et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
    var reset = new Date(et); reset.setHours(5, 0, 0, 0);
    if (et < reset) reset.setDate(reset.getDate() - 1);
    return reset.getTime();
  }

  useEffect(function() {
    var m = true;
    kvGet("fuze-tracker-" + whTab).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m) return;
      if (d && d.data && d.data.data && d.data.data.length > 0) {
        setData(d.data.data);
        var resetTime = getTodayReset();
        if (d.data.fetchedAt && d.data.fetchedAt < resetTime) {
          fetchSheet(whTab, true);
        }
      } else {
        fetchSheet(whTab);
      }
    }).catch(function() { if (m) fetchSheet(whTab); });
    return function() { m = false; };
  }, [whTab]);

  var uniqueVendors = useMemo(function() { return Array.from(new Set(data.map(function(r) { return r["Supplier"]; }).filter(Boolean))).sort(); }, [data]);

  var filtered = useMemo(function() {
    var d = data.slice();
    if (search) { var s = search.toLowerCase(); d = d.filter(function(r) { return (r["Supplier"] || "").toLowerCase().indexOf(s) >= 0 || (r["NDC"] || "").toLowerCase().indexOf(s) >= 0 || (r["Product Description"] || "").toLowerCase().indexOf(s) >= 0 || (r["PO No."] || "").toLowerCase().indexOf(s) >= 0 || (r["Tracking #"] || "").toLowerCase().indexOf(s) >= 0 || (r["Inventory ID"] || "").toLowerCase().indexOf(s) >= 0; }); }
    if (vendorFilter !== "all") d = d.filter(function(r) { return r["Supplier"] === vendorFilter; });
    if (statusFilter === "pending") d = d.filter(function(r) { return r["Received?**"] !== "TRUE" && r["Received?**"] !== "true"; });
    if (statusFilter === "received") d = d.filter(function(r) { return r["Received?**"] === "TRUE" || r["Received?**"] === "true"; });
    if (statusFilter === "landed") d = d.filter(function(r) { return r["Landed Onsite?"] === "TRUE" || r["Landed Onsite?"] === "true"; });
    return d;
  }, [data, search, vendorFilter, statusFilter]);

  var stats = useMemo(function() {
    var total = data.length;
    var received = data.filter(function(r) { return r["Received?**"] === "TRUE" || r["Received?**"] === "true"; }).length;
    var landed = data.filter(function(r) { return r["Landed Onsite?"] === "TRUE" || r["Landed Onsite?"] === "true"; }).length;
    var pending = total - received;
    return { total: total, received: received, landed: landed, pending: pending };
  }, [data]);

  var whTabs = [{ id: "TP-NY", label: "Brooklyn" }, { id: "TP-OH", label: "Seven Hills" }, { id: "TP-CA", label: "Hayward" }, { id: "TP-TX", label: "Dallas" }, { id: "TP-LI", label: "Long Island" }, { id: "TP-SD", label: "San Diego" }, { id: "TP-OTC", label: "Firebird" }];

  return <div>
    {/* Warehouse tabs */}
    <div style={{ display: "flex", gap: 4, marginBottom: 20, background: "var(--panel,#FFFFFF)", borderRadius: 10, padding: 3, width: "fit-content", border: "0.5px solid var(--border,#E5E7EB)" }}>
      {whTabs.map(function(t) { return <button key={t.id} onClick={function() { setWhTab(t.id); setSearch(""); setVendorFilter("all"); setStatusFilter("all"); }} style={S.pill(whTab === t.id, TOOL_COLOR)}>{t.label}{whTab === t.id && data.length > 0 && <span style={{ fontSize: 10, background: "rgba(255,255,255,0.25)", padding: "1px 6px", borderRadius: 4, marginLeft: 4 }}>{data.length}</span>}</button>; })}
    </div>

    {/* Stat cards */}
    {data.length > 0 && <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 14, marginBottom: 20 }}>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-blue,#EEF4FF)" })}><div style={{ fontSize: 11, color: "#6B8ABF", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Total Items</div><div style={{ fontSize: 28, fontWeight: 500, color: "#2563EB", marginTop: 6 }}>{stats.total}</div></div>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-amber,#FEF7EC)" })}><div style={{ fontSize: 11, color: "#B08A4A", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Pending</div><div style={{ fontSize: 28, fontWeight: 500, color: "#D97706", marginTop: 6 }}>{stats.pending}</div></div>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-green,#F0FDF4)" })}><div style={{ fontSize: 11, color: "#6B9E8A", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Received</div><div style={{ fontSize: 28, fontWeight: 500, color: "#059669", marginTop: 6 }}>{stats.received}</div></div>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-blue,#EEF4FF)" })}><div style={{ fontSize: 11, color: "#6B8ABF", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Landed</div><div style={{ fontSize: 28, fontWeight: 500, color: "#3B82F6", marginTop: 6 }}>{stats.landed}</div></div>
    </div>}

    {/* Toolbar */}
    <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
      <input style={Object.assign({}, S.inp, { maxWidth: 300 })} placeholder="Search supplier, NDC, description, Inventory ID, PO, tracking…" value={search} onChange={function(e) { setSearch(e.target.value); }} />
      <select style={S.sel} value={vendorFilter} onChange={function(e) { setVendorFilter(e.target.value); }}><option value="all">All Suppliers</option>{uniqueVendors.map(function(v) { return <option key={v} value={v}>{v}</option>; })}</select>
      <select style={S.sel} value={statusFilter} onChange={function(e) { setStatusFilter(e.target.value); }}>
        <option value="all">All Statuses</option>
        <option value="pending">Pending</option>
        <option value="received">Received</option>
        <option value="landed">Landed</option>
      </select>
      <div style={{ flex: 1 }} />
      <CacheStatus lastFetchedAt={lastFetched} cacheHit={false} refreshing={loading} color={TOOL_COLOR} onRefresh={function() { fetchSheet(whTab); }} />
      <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{filtered.length}/{data.length}</span>
    </div>

    {/* Table */}
    {data.length > 0 ? <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto", maxHeight: "calc(100vh - 320px)" })}>
      <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
        <thead><tr>
          <th style={S.th}>Supplier</th>
          <th style={S.th}>NDC</th>
          <th style={Object.assign({}, S.th, { minWidth: 200 })}>Product Description</th>
          <th style={S.th}>Inventory ID</th>
          <th style={Object.assign({}, S.th, { textAlign: "right" })}>Pkg Qty</th>
          <th style={Object.assign({}, S.th, { textAlign: "right" })}>Expected BOH</th>
          <th style={S.th}>PO No.</th>
          <th style={S.th}>Order Date</th>
          <th style={S.th}>Expected Arrival</th>
          <th style={S.th}>Tracking #</th>
          <th style={S.th}>Received</th>
          <th style={S.th}>Landed</th>
        </tr></thead>
        <tbody>{filtered.map(function(r, i) {
          var isReceived = r["Received?**"] === "TRUE" || r["Received?**"] === "true";
          var isLanded = r["Landed Onsite?"] === "TRUE" || r["Landed Onsite?"] === "true";
          var invId = invIdMap[normalizeNdc(r["NDC"])] || "";
          return <tr key={i}>
            <td style={Object.assign({}, S.td, { color: "var(--text,#1F2937)", fontWeight: 500 })}>{r["Supplier"]}</td>
            <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, whiteSpace: "nowrap" })}>{r["NDC"]}</td>
            <td style={S.td}>{r["Product Description"]}</td>
            <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, color: invId ? "#D97706" : "#9CA3AF", fontWeight: 600 })}>{invId || "—"}</td>
            <td style={Object.assign({}, S.td, { textAlign: "right" })}>{r["Pkg Qty"]}</td>
            <td style={Object.assign({}, S.td, { textAlign: "right" })}>{r["Expected BOH Increase"]}</td>
            <td style={S.td}>{r["PO No."]}</td>
            <td style={Object.assign({}, S.td, { whiteSpace: "nowrap" })}>{r["Order Date"]}</td>
            <td style={Object.assign({}, S.td, { whiteSpace: "nowrap" })}>{r["Expected Arrival"]}</td>
            <td style={Object.assign({}, S.td, { fontSize: 11, maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" })}>{r["Tracking #"]}</td>
            <td style={Object.assign({}, S.td, { textAlign: "center" })}><span style={S.badge(isReceived ? "success" : "warning")}>{isReceived ? "Yes" : "No"}</span></td>
            <td style={Object.assign({}, S.td, { textAlign: "center" })}><span style={S.badge(isLanded ? "success" : "default")}>{isLanded ? "Yes" : "No"}</span></td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <div style={Object.assign({}, S.card, { textAlign: "center", padding: 60, color: "var(--text-faint,#9CA3AF)" })}>{loading ? <Spinner color={TOOL_COLOR} size={20} /> : "No data loaded. Check that the sheet URLs are configured."}</div>}
  </div>;
}

/* ═══════ GGM TRACKER ═══════ */
function GGMTracker(props) {
  var toast = props.toast, cred = props.cred;
  // Parameterized so the same component serves GGM and Caretria. Defaults = GGM.
  var TOOL_COLOR = props.toolColor || "#8B5CF6";
  var TRACKER_TABS = props.whTabs || [{ id: "GGM-KY", label: "Kentucky" }, { id: "GGM-AZ", label: "Arizona" }];
  var KV_PREFIX = props.kvPrefix || "ggm-tracker-";
  var _wh = useState(TRACKER_TABS[0].id), whTab = _wh[0], setWhTab = _wh[1];
  var _d = useState([]), data = _d[0], setData = _d[1];
  var _ld = useState(false), loading = _ld[0], setLoading = _ld[1];
  var _q = useState(""), search = _q[0], setSearch = _q[1];
  var _vf = useState("all"), vendorFilter = _vf[0], setVendorFilter = _vf[1];
  var _sf = useState("all"), statusFilter = _sf[0], setStatusFilter = _sf[1];
  var _idMap = useState({}), invIdMap = _idMap[0], setInvIdMap = _idMap[1];
  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);

  function normalizeNdc(s) { return (s || "").replace(/\D/g, ""); }

  useEffect(function() {
    if (!cred || !cred.username || !cred.password) return;
    var m = true;
    var crossRefP = fetch("/api/acumatica", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "stock-cross-ref", username: cred.username, password: cred.password }),
    }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; });
    var ndcLookupP = fetch("/api/acumatica", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "ndc-lookup", username: cred.username, password: cred.password }),
    }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; });
    Promise.all([crossRefP, ndcLookupP]).then(function(both) {
      if (!m) return;
      var map = {};
      if (both[0] && both[0].data) {
        both[0].data.forEach(function(row) {
          var ndc = normalizeNdc(row.NDC);
          var invId = (row.InventoryID || "").trim();
          if (ndc && invId && !map[ndc]) map[ndc] = invId;
        });
      }
      if (both[1] && both[1].data) {
        both[1].data.forEach(function(row) {
          var ndc = normalizeNdc(row.AlternateID);
          var invId = (row.InventoryID || "").trim();
          if (ndc && invId && !map[ndc]) map[ndc] = invId;
        });
      }
      setInvIdMap(map);
    });
    return function() { m = false; };
  }, [cred]);

  var _lastFetched = useState(null), lastFetched = _lastFetched[0], setLastFetched = _lastFetched[1];
  var fetchSheet = useCallback(function(wh, silent) {
    if (!silent) setLoading(true);
    fetch("/api/sheets?wh=" + encodeURIComponent(wh) + "&_t=" + Date.now(), { cache: "no-store" })
      .then(function(r) { return r.json(); })
      .then(function(json) {
        if (json.error) { if (!silent) toast(json.error, "error"); setData([]); }
        else {
          setData(json.data || []);
          setLastFetched(Date.now());
          if (!silent) toast("Loaded " + (json.count || 0) + " items for " + wh);
          kvPost(KV_PREFIX + wh, { data: json.data || [], fetchedAt: Date.now() }).catch(function() {});
        }
      })
      .catch(function(err) { if (!silent) toast("Error: " + err.message, "error"); })
      .finally(function() { setLoading(false); });
  }, [toast]);

  function getTodayReset() {
    var now = new Date();
    var et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
    var reset = new Date(et); reset.setHours(5, 0, 0, 0);
    if (et < reset) reset.setDate(reset.getDate() - 1);
    return reset.getTime();
  }

  useEffect(function() {
    var m = true;
    kvGet(KV_PREFIX + whTab).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m) return;
      if (d && d.data && d.data.data && d.data.data.length > 0) {
        setData(d.data.data);
        var resetTime = getTodayReset();
        if (d.data.fetchedAt && d.data.fetchedAt < resetTime) {
          fetchSheet(whTab, true);
        }
      } else {
        fetchSheet(whTab);
      }
    }).catch(function() { if (m) fetchSheet(whTab); });
    return function() { m = false; };
  }, [whTab]);

  var uniqueVendors = useMemo(function() { return Array.from(new Set(data.map(function(r) { return r["Manufacturer"]; }).filter(Boolean))).sort(); }, [data]);

  var filtered = useMemo(function() {
    var d = data.slice();
    if (search) { var s = search.toLowerCase(); d = d.filter(function(r) { return (r["Manufacturer"] || "").toLowerCase().indexOf(s) >= 0 || (r["NDC"] || "").toLowerCase().indexOf(s) >= 0 || (r["Product Description"] || "").toLowerCase().indexOf(s) >= 0 || (r["PO Number"] || "").toLowerCase().indexOf(s) >= 0 || (r["Tracking #"] || "").toLowerCase().indexOf(s) >= 0; }); }
    if (vendorFilter !== "all") d = d.filter(function(r) { return r["Manufacturer"] === vendorFilter; });
    if (statusFilter === "pending") d = d.filter(function(r) { return r["Received?"] !== "TRUE" && r["Received?"] !== "true"; });
    if (statusFilter === "received") d = d.filter(function(r) { return r["Received?"] === "TRUE" || r["Received?"] === "true"; });
    return d;
  }, [data, search, vendorFilter, statusFilter]);

  var stats = useMemo(function() {
    var total = data.length;
    var received = data.filter(function(r) { return r["Received?"] === "TRUE" || r["Received?"] === "true"; }).length;
    var pending = total - received;
    return { total: total, received: received, pending: pending };
  }, [data]);

  var whTabs = TRACKER_TABS;

  return <div>
    {/* Warehouse tabs */}
    <div style={{ display: "flex", gap: 4, marginBottom: 20, background: "var(--panel,#FFFFFF)", borderRadius: 10, padding: 3, width: "fit-content", border: "0.5px solid var(--border,#E5E7EB)" }}>
      {whTabs.map(function(t) { return <button key={t.id} onClick={function() { setWhTab(t.id); setSearch(""); setVendorFilter("all"); setStatusFilter("all"); }} style={S.pill(whTab === t.id, TOOL_COLOR)}>{t.label}{whTab === t.id && data.length > 0 && <span style={{ fontSize: 10, background: "rgba(255,255,255,0.25)", padding: "1px 6px", borderRadius: 4, marginLeft: 4 }}>{data.length}</span>}</button>; })}
    </div>

    {/* Stat cards */}
    {data.length > 0 && <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 14, marginBottom: 20 }}>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-blue,#EEF4FF)" })}><div style={{ fontSize: 11, color: "#6B8ABF", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Total Items</div><div style={{ fontSize: 28, fontWeight: 500, color: "#2563EB", marginTop: 6 }}>{stats.total}</div></div>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-amber,#FEF7EC)" })}><div style={{ fontSize: 11, color: "#B08A4A", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Pending</div><div style={{ fontSize: 28, fontWeight: 500, color: "#D97706", marginTop: 6 }}>{stats.pending}</div></div>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-green,#F0FDF4)" })}><div style={{ fontSize: 11, color: "#6B9E8A", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Received</div><div style={{ fontSize: 28, fontWeight: 500, color: "#059669", marginTop: 6 }}>{stats.received}</div></div>
    </div>}

    {/* Toolbar */}
    <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
      <input style={Object.assign({}, S.inp, { maxWidth: 220 })} placeholder="Search..." value={search} onChange={function(e) { setSearch(e.target.value); }} />
      <select style={S.sel} value={vendorFilter} onChange={function(e) { setVendorFilter(e.target.value); }}><option value="all">All Manufacturers</option>{uniqueVendors.map(function(v) { return <option key={v} value={v}>{v}</option>; })}</select>
      <select style={S.sel} value={statusFilter} onChange={function(e) { setStatusFilter(e.target.value); }}>
        <option value="all">All Statuses</option>
        <option value="pending">Pending</option>
        <option value="received">Received</option>
      </select>
      <div style={{ flex: 1 }} />
      <CacheStatus lastFetchedAt={lastFetched} cacheHit={false} refreshing={loading} color={TOOL_COLOR} onRefresh={function() { fetchSheet(whTab); }} />
      <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{filtered.length}/{data.length}</span>
    </div>

    {/* Table */}
    {data.length > 0 ? <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto", maxHeight: "calc(100vh - 320px)" })}>
      <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
        <thead><tr>
          <th style={S.th}>Manufacturer</th>
          <th style={S.th}>NDC</th>
          <th style={Object.assign({}, S.th, { minWidth: 200 })}>Product Description</th>
          <th style={S.th}>Inventory ID</th>
          <th style={Object.assign({}, S.th, { textAlign: "right" })}>Pkg Qty</th>
          <th style={Object.assign({}, S.th, { textAlign: "right" })}>Expected BOH</th>
          <th style={S.th}>PO Number</th>
          <th style={S.th}>Order Date</th>
          <th style={S.th}>Expected Arrival</th>
          <th style={S.th}>Tracking #</th>
          <th style={S.th}>Received</th>
        </tr></thead>
        <tbody>{filtered.map(function(r, i) {
          var isReceived = r["Received?"] === "TRUE" || r["Received?"] === "true";
          var invId = invIdMap[normalizeNdc(r["NDC"])] || r["Inventory ID"] || "";
          return <tr key={i}>
            <td style={Object.assign({}, S.td, { color: "var(--text,#1F2937)", fontWeight: 500 })}>{r["Manufacturer"]}</td>
            <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, whiteSpace: "nowrap" })}>{r["NDC"]}</td>
            <td style={S.td}>{r["Product Description"]}</td>
            <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, color: invId ? "#7C3AED" : "#9CA3AF", fontWeight: 600 })}>{invId || "—"}</td>
            <td style={Object.assign({}, S.td, { textAlign: "right" })}>{r["Pkg Qty"]}</td>
            <td style={Object.assign({}, S.td, { textAlign: "right" })}>{r["Expected BOH Increase"]}</td>
            <td style={S.td}>{r["PO Number"]}</td>
            <td style={Object.assign({}, S.td, { whiteSpace: "nowrap" })}>{r["Order Date"]}</td>
            <td style={Object.assign({}, S.td, { whiteSpace: "nowrap" })}>{r["Expected Arrival"]}</td>
            <td style={Object.assign({}, S.td, { fontSize: 11, maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" })}>{r["Tracking #"]}</td>
            <td style={Object.assign({}, S.td, { textAlign: "center" })}><span style={S.badge(isReceived ? "success" : "warning")}>{isReceived ? "Yes" : "No"}</span></td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <div style={Object.assign({}, S.card, { textAlign: "center", padding: 60, color: "var(--text-faint,#9CA3AF)" })}>{loading ? <Spinner color={TOOL_COLOR} size={20} /> : "No data loaded. Check that the sheet URLs are configured."}</div>}
  </div>;
}

/* ═══════ HOW-TO GUIDE ═══════ */
/* ═══════ SETTINGS (unified page with sub-tabs) ═══════ */
// Sub-tabs: Connections (Acumatica + Gmail), Vendor Settings (existing page),
// App Preferences. Receives state + handlers from the main component as props.
/* ═══════ ARCHIVED TOOLS (older tools kept out of the main nav) ═══════ */
function ArchivedToolsPage() {
  return <div style={{ maxWidth: 680 }}>
    <p style={{ fontSize: 13, color: "var(--text-muted,#6B7280)", margin: "0 0 16px", lineHeight: 1.5 }}>Older tools that aren't part of the day-to-day flow, kept here so they're still reachable.</p>
    <a href="https://docs.google.com/spreadsheets/d/1jZ6DLCpinlhUlNEnPkKTO65PQt_33G7hLqbiaI3LXKw/edit?gid=1331205333#gid=1331205333" target="_blank" rel="noopener noreferrer" style={{ display: "flex", alignItems: "center", gap: 12, padding: "16px 24px", background: "var(--tint-blue,#EEF4FF)", border: "1px solid rgba(59,130,246,0.15)", borderRadius: 12, textDecoration: "none", transition: "all 0.15s", cursor: "pointer" }}>
      <div style={{ width: 36, height: 36, borderRadius: 10, background: "rgba(59,130,246,0.12)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#3B82F6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /><polyline points="10 9 9 9 8 9" /></svg>
      </div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text,#1E40AF)" }}>SFTP EDI PO Export Tool</div>
        <div style={{ fontSize: 12, color: "var(--text-muted,#6B8ABF)", marginTop: 1 }}>Open in Google Sheets</div>
      </div>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#93BBFC" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" /></svg>
    </a>
  </div>;
}

function SettingsPage(props) {
  var S = useMemo(function() { return makeStyles("#6366F1"); }, []);
  var _sub = useState(props.initialSub || "connections"), sub = _sub[0], setSub = _sub[1];

  var cred = props.cred, setCred = props.setCred, ok = props.ok, gmail = props.gmail;
  var login = props.login, logout = props.logout, loginLoading = props.loginLoading;
  var connectGmail = props.connectGmail, disconnectGmail = props.disconnectGmail;
  var prefs = props.prefs, updatePrefs = props.updatePrefs;

  var TABS = [
    { id: "prefs", label: "Hub Preferences" },
    { id: "vendor", label: "Vendor Settings" },
    { id: "porecon", label: "PO Reconciliation" },
    { id: "architecture", label: "Hub Architecture" },
    { id: "archived", label: "Archived Tools" },
  ];

  function tabBtn(t) {
    var active = sub === t.id;
    return <button key={t.id} onClick={function() { setSub(t.id); }} style={{
      padding: "8px 16px", border: "none", borderRadius: 9, fontSize: 13, cursor: "pointer",
      fontWeight: active ? 600 : 500, color: active ? "#fff" : "var(--text-muted,#6B7280)",
      background: active ? "#6366F1" : "var(--chip,#F3F4F6)", transition: "background 0.18s, color 0.18s",
    }}>{t.label}</button>;
  }

  // ---- Connections sub-tab ----
  function connectionsPane() {
    var card = { background: "var(--panel,#fff)", border: "1px solid var(--border,#EEF0F3)", borderRadius: 14, padding: 20, boxShadow: "0 1px 3px rgba(0,0,0,0.04)", display: "flex", flexDirection: "column" };
    var pill = function(good, text) { return <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color: good ? "#059669" : "#DC2626", background: good ? "rgba(16,185,129,0.1)" : "rgba(239,68,68,0.08)", padding: "4px 10px", borderRadius: 999 }}><span style={{ width: 7, height: 7, borderRadius: 7, background: good ? "#10B981" : "#EF4444", display: "inline-block" }} />{text}</span>; };
    var inBtn = { display: "flex", alignItems: "center", justifyContent: "center", gap: 6, background: "#6366F1", color: "#fff", border: "none", borderRadius: 9, padding: "9px 16px", fontSize: 13, fontWeight: 600, cursor: "pointer" };
    var redBtn = { display: "flex", alignItems: "center", justifyContent: "center", gap: 6, background: "#DC2626", color: "#fff", border: "none", borderRadius: 9, padding: "9px 16px", fontSize: 13, fontWeight: 600, cursor: "pointer" };
    return <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 16, maxWidth: 820 }}>
      {/* Acumatica */}
      <div style={card}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 15, fontWeight: 700, color: "var(--text,#111827)" }}><IconKey /> Acumatica</div>
          {pill(ok, ok ? "Connected" : "Not connected")}
        </div>
        <p style={{ fontSize: 12.5, color: "var(--text-muted,#6B7280)", margin: "0 0 14px", lineHeight: 1.5 }}>Your Acumatica login, shared across every tool in the hub. Read-only to Acumatica except where a tool explicitly creates a PO or an on-hold adjustment.</p>
        {ok
          ? <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: "auto" }}>
              {cred.username && <div style={{ fontSize: 12.5, color: "var(--text-muted,#6B7280)" }}>Signed in as <b style={{ color: "var(--text,#111827)" }}>{cred.username}</b></div>}
              <button onClick={logout} style={redBtn}>Log out</button>
            </div>
          : <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: "auto" }}>
              <div>
                <label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 600, display: "block", marginBottom: 4 }}>Username</label>
                <input autoComplete="off" style={{ background: "var(--input,#F8F9FB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "9px 12px", color: "var(--text,#374151)", fontSize: 13, outline: "none", width: "100%", boxSizing: "border-box" }} value={cred.username} onChange={function(e) { setCred({ username: e.target.value, password: cred.password }); }} placeholder="your.username" />
              </div>
              <div>
                <label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 600, display: "block", marginBottom: 4 }}>Password</label>
                <input type="password" autoComplete="new-password" style={{ background: "var(--input,#F8F9FB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "9px 12px", color: "var(--text,#374151)", fontSize: 13, outline: "none", width: "100%", boxSizing: "border-box" }} value={cred.password} onChange={function(e) { setCred({ username: cred.username, password: e.target.value }); }} placeholder="••••••••" />
              </div>
              <button onClick={login} disabled={loginLoading} style={Object.assign({}, inBtn, { opacity: loginLoading ? 0.7 : 1, cursor: loginLoading ? "wait" : "pointer", marginTop: 4 })}>{loginLoading ? <><Spinner color="#fff" size={14} /> Verifying…</> : "Connect"}</button>
            </div>}
      </div>
      {/* Gmail */}
      <div style={card}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 15, fontWeight: 700, color: "var(--text,#111827)" }}><IconGmail /> Gmail</div>
          {pill(!!gmail, gmail ? "Connected" : "Not connected")}
        </div>
        <p style={{ fontSize: 12.5, color: "var(--text-muted,#6B7280)", margin: "0 0 14px", lineHeight: 1.5 }}>Used only to create vendor email <b>drafts</b> for your review — the hub never sends mail on its own.</p>
        {gmail
          ? <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: "auto" }}>
              {gmail.email && <div style={{ fontSize: 12.5, color: "var(--text-muted,#6B7280)" }}>Connected as <b style={{ color: "var(--text,#111827)" }}>{gmail.email}</b></div>}
              <button onClick={disconnectGmail} style={redBtn}>Log out of Gmail</button>
            </div>
          : <div style={{ marginTop: "auto" }}><button onClick={connectGmail} style={Object.assign({}, inBtn, { width: "100%" })}><IconGmail /> Connect Gmail</button></div>}
      </div>
    </div>;
  }

  // ---- Hub Preferences sub-tab ----
  function prefRow(key, title, desc, onToggle) {
    var on = !!(prefs && prefs[key]);
    return <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, padding: "14px 0", borderBottom: "1px solid var(--border,#F1F2F4)" }}>
      <div style={{ maxWidth: 480 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text,#111827)" }}>{title}</div>
        <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginTop: 2, lineHeight: 1.45 }}>{desc}</div>
      </div>
      <button onClick={function() { if (onToggle) { onToggle(!on); } else { updatePrefs(key, !on); } }} role="switch" aria-checked={on} style={{
        flexShrink: 0, width: 44, height: 26, borderRadius: 999, border: "none", cursor: "pointer", position: "relative",
        background: on ? "#6366F1" : "var(--text-faint,#D1D5DB)", transition: "background 0.22s ease", padding: 0,
      }}>
        <span style={{ position: "absolute", top: 3, left: 3, width: 20, height: 20, borderRadius: 999, background: "#fff", boxShadow: "0 1px 3px rgba(0,0,0,0.25)", transition: "transform 0.22s cubic-bezier(0.34,1.56,0.64,1)", transform: on ? "translateX(18px)" : "translateX(0)" }} />
      </button>
    </div>;
  }
  function sectionHeading(t) { return <div style={{ fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.6px", color: "var(--text-faint,#9CA3AF)", margin: "4px 0 10px" }}>{t}</div>; }
  function prefsPane() {
    var landing = (prefs && prefs.landingPage) || "last";
    var dark = !!(prefs && prefs.darkMode);
    return <div style={{ maxWidth: 820 }}>
      {/* Logins / connections first */}
      {sectionHeading("Logins")}
      <div style={{ marginBottom: 24 }}>{connectionsPane()}</div>
      {sectionHeading("Preferences")}
      <div style={{ background: "var(--panel,#fff)", border: "1px solid var(--border,#EEF0F3)", borderRadius: 14, padding: "4px 20px 16px", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
        {/* Dark mode — toggled via the main app's handler so it can run the wipe */}
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, padding: "14px 0", borderBottom: "1px solid var(--border,#F1F2F4)" }}>
          <div style={{ maxWidth: 480 }}>
            <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text,#111827)" }}>Dark mode</div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginTop: 2, lineHeight: 1.45 }}>Switch the whole hub to a dark theme. Your choice is saved until you turn it back.</div>
          </div>
          <button onClick={function(e) { props.toggleDark && props.toggleDark(e, !dark); }} role="switch" aria-checked={dark} style={{
            flexShrink: 0, width: 44, height: 26, borderRadius: 999, border: "none", cursor: "pointer", position: "relative",
            background: dark ? "#6366F1" : "var(--text-faint,#D1D5DB)", transition: "background 0.22s ease", padding: 0,
          }}>
            <span style={{ position: "absolute", top: 3, left: 3, width: 20, height: 20, borderRadius: 999, background: "#fff", boxShadow: "0 1px 3px rgba(0,0,0,0.25)", transition: "transform 0.22s cubic-bezier(0.34,1.56,0.64,1)", transform: dark ? "translateX(18px)" : "translateX(0)", display: "flex", alignItems: "center", justifyContent: "center" }}>{dark ? <svg width="11" height="11" viewBox="0 0 24 24" fill="#6366F1"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg> : <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" strokeWidth="2.5" strokeLinecap="round"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="4.9" y1="4.9" x2="6.3" y2="6.3"/><line x1="17.7" y1="17.7" x2="19.1" y2="19.1"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/><line x1="4.9" y1="19.1" x2="6.3" y2="17.7"/><line x1="17.7" y1="6.3" x2="19.1" y2="4.9"/></svg>}</span>
          </button>
        </div>
        {prefRow("collapseSections", "Start with sidebar sections collapsed", "Fold up the sidebar groups so the nav stays short until you expand a group.", props.toggleCollapsePref)}
        {prefRow("compactRows", "Compact table rows", "Tighten the row height across every table so more fits on screen.")}
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, padding: "14px 0" }}>
          <div style={{ maxWidth: 420 }}>
            <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text,#111827)" }}>Landing tab</div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginTop: 2, lineHeight: 1.45 }}>Which page the hub opens to when you first load it.</div>
          </div>
          <select className="morph-select" value={landing} onChange={function(e) { updatePrefs("landingPage", e.target.value); }} style={{ flexShrink: 0 }}>
            <option value="last">Last page I was on</option>
            <optgroup label="PO Tools">{Object.entries(WH).map(function(e) { return <option key={e[0]} value={e[0]}>{e[1].full}</option>; })}</optgroup>
            <optgroup label="Tools">{[["po-import", "Generic PO Translator"], ["hills-pawtree", "Hills & Pawtree"], ["truckloader", "Hills Truckloader"], ["oos-tracker", "OOS Tracker"], ["fuze-tracker", "Fuze Tracker"], ["ggm-tracker", "GGM Tracker"], ["caretria-tracker", "Caretria Tracker"], ["forecasting", "Forecasting"], ["short-dating", "Short-Dating"], ["backorder", "Backorders"], ["backorder-resolver", "Backorder Resolver"], ["discontinued", "Discontinued"], ["vendor-inventory", "Vendor Inventory"], ["cycle-count", "Cycle Counting"], ["hills-master", "Hills Master"]].map(function(o) { return <option key={o[0]} value={o[0]}>{o[1]}</option>; })}</optgroup>
          </select>
        </div>
      </div>
      <p style={{ fontSize: 11.5, color: "var(--text-muted,#9CA3AF)", marginTop: 12 }}>Preferences are saved to this browser.</p>
    </div>;
  }

  return <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{TABS.map(tabBtn)}</div>
    <div>
      {sub === "prefs" && prefsPane()}
      {sub === "vendor" && <VendorSettingsPage contacts={props.contacts} updateContacts={props.updateContacts} channels={props.channels} updateChannels={props.updateChannels} shipRules={props.shipRules} updateShipRules={props.updateShipRules} toast={props.toast} />}
      {sub === "porecon" && <PoReconPage cred={props.cred} ok={props.ok} lp={props.promptLogin} toast={props.toast} />}
      {sub === "architecture" && <HubArchitecture />}
      {sub === "archived" && <ArchivedToolsPage />}
    </div>
  </div>;
}


/* ═══════ HUB ARCHITECTURE (living force-directed bubble map) ═══════ */
// Canvas physics sim. Tools sit in the heavy center; everything that supports
// them (routes, stores, external systems, crons) orbits around the outside and
// is pulled toward the tools it feeds. Bubbles drift, repel each other, flee the
// cursor, and react on hover (connected ones pulse + links light up and flow).
// Data compiled from the actual codebase (routes, GIs, sheets, externals, crons).
var HUB_ARCH_LC = {
  // flat, elegant palette — muted jewel tones that read on light and dark
  tool:     { fill: "#5B7CFA", glow: "rgba(91,124,250,0.4)", label: "Tools (the tabs)" },
  store:    { fill: "#3BB6A6", glow: "rgba(59,182,166,0.4)", label: "Data stores / sheets" },
  external: { fill: "#A779E8", glow: "rgba(167,121,232,0.4)", label: "External systems" },
  auto:     { fill: "#E8A24C", glow: "rgba(232,162,76,0.4)", label: "Automation (crons)" },
};
var HUB_ARCH_ORDER = ["tool", "store", "external", "auto"];
var HUB_ARCH_NODES = [
  // Tools \u2014 one bubble per real hub tab, named exactly as the tab. base = px radius.
  { id: "t_oos", layer: "tool", base: 42, label: "OOS Tracker", summary: "Out-of-stock items per vendor (FuzeRx, GoGoMeds, Central Garden & Pet, Phillips) from the real-time Snowflake views.", how: "Two tables (top + per-warehouse) built from the live Snowflake OOS views, plus order/recovery context from the tracker sheets and open POs.", why: "Shows what's out of stock right now so the team can reroute or reorder.", gotcha: "Reads the Snowflake staging scrape \u2192 fresher than the Hex dashboard. The Phillips tab is Easton-only until CO/SC land in Snowflake." },
  { id: "t_truck", layer: "tool", base: 42, label: "Hills Truckloader", summary: "Builds optimized Hills replenishment truck loads and drafts the vendor email / EDI order.", how: "Fetch the replenishment GI from Acumatica \u2192 optimize pallets onto trucks \u2192 fill suggestions \u2192 send to EDI + create a Gmail draft.", why: "Plans full-truck Hills orders efficiently.", gotcha: "Now CA-only (FL/TX/NJ removed). 'Add fill to trucks' is incremental; 'Re-edit Order' re-optimizes fully. Reads pallet data from Hills Master." },
  { id: "t_trans", layer: "tool", base: 40, label: "Generic PO Translator", summary: "Turns a vendor PO file (PDF / xlsx) into an Acumatica PO, by vendor type.", how: "Parse the file \u2192 look up the pricing GI by vendor type \u2192 create the PO in Acumatica. Handles Caretria, GGM, TP and others.", why: "Vendors send POs in many formats; this normalizes them into real Acumatica POs.", gotcha: "A description-mismatch highlight flags PO vs Acumatica name differences (including tablet/capsule)." },
  { id: "t_vendinv", layer: "tool", base: 38, label: "Vendor Inventory", summary: "Current vendor stock from Snowflake, with an Active column and a refresh.", how: "Reads the vendor-inventory data from Snowflake (cache or rebuild). A shared refresh also freshens Cycle Counting.", why: "One place to see live vendor stock levels.", gotcha: "Snowflake is only fetched on explicit refresh / generate actions." },
  { id: "t_cycle", layer: "tool", base: 36, label: "Cycle Counting", summary: "Count stock and push an on-hold inventory adjustment to Acumatica.", how: "Pull vendor inventory from Snowflake \u2192 enter counts \u2192 create an adjustment ON HOLD. Daily auto-wipe.", why: "Reconcile physical counts to Acumatica without auto-committing.", gotcha: "Auto-refreshes vendor inventory before Generate if it's stale for the day. The adjustment is never released \u2014 a person releases it in Acumatica." },
  { id: "t_short", layer: "tool", base: 34, label: "Short-Dating Tracker", summary: "Short-dated items by warehouse, with vendor email drafts.", how: "Reads the short-dating GI from Acumatica + the tracker sheet; search by Inventory ID / description; create a Gmail draft.", why: "Monitors items nearing expiry so they get moved or sold through.", gotcha: "Clipper emails include the Vendor Alt ID column; the subject carries the vendor name." },
  { id: "t_back", layer: "tool", base: 34, label: "Backorder Tracker", summary: "Backordered items by warehouse, with vendor email drafts.", how: "Reads the backorder GI from Acumatica + the tracker sheet; search and create a Gmail draft. A cron also posts status to Slack.", why: "Day-to-day monitoring of what's on backorder.", gotcha: "Clipper emails include the Vendor Alt ID column." },
  { id: "t_backres", layer: "tool", base: 30, label: "Backorder Resolver", summary: "Works through open backorders to resolve or reroute them.", how: "Reads backorder + open-PO data from Acumatica and the sheets to suggest resolutions.", why: "Turns the backorder list into actions.", gotcha: "" },
  { id: "t_fuze", layer: "tool", base: 30, label: "Fuze Tracker", summary: "FuzeRx-specific tracking view.", how: "Reads FuzeRx tracker sheet rows + Acumatica GIs.", why: "Vendor-specific monitoring for FuzeRx.", gotcha: "The Brooklyn Fuze tracker once parsed empty from a blank sheet header row." },
  { id: "t_ggm", layer: "tool", base: 30, label: "GGM Tracker", summary: "GoGoMeds-specific tracking view.", how: "Reads GGM tracker sheet rows + Acumatica GIs.", why: "Vendor-specific monitoring for GoGoMeds.", gotcha: "" },
  { id: "t_caretria", layer: "tool", base: 30, label: "Caretria Tracker", summary: "Caretria-specific tracking view.", how: "Reads Caretria tracker sheet rows + Acumatica GIs.", why: "Vendor-specific monitoring for Caretria.", gotcha: "Caretria PO files come in two PDF layouts; the translator handles both." },
  { id: "t_disc", layer: "tool", base: 30, label: "Discontinued Items", summary: "Discontinued / supersession items per vendor (Fuze, GGM, CGP, CT).", how: "Reads the per-vendor discontinued + supersession GIs from Acumatica; a daily + weekly cron caches them.", why: "Tracks items being dropped or replaced so the catalog stays current.", gotcha: "" },
  { id: "t_forecast", layer: "tool", base: 30, label: "Forecasting", summary: "Generics demand forecasting across vendors.", how: "Growth models (e.g. last-month \u00d7 growth) over historical demand from Acumatica GIs.", why: "Plan generic purchasing ahead of need.", gotcha: "" },
  { id: "t_hillsmaster", layer: "tool", base: 30, label: "Hills Master", summary: "Pallet weights + units-per-pallet data for Hills items; feeds the Truckloader directly.", how: "Edit pallet data inline (saved to the shared cache); the Truckloader reads it live.", why: "Keeps truck-load math accurate as Hills packaging changes.", gotcha: "Edits here take effect in the Truckloader immediately (shared cache key)." },
  { id: "t_pawtree", layer: "tool", base: 28, label: "Hills & Pawtree Tracker", summary: "Tracking view for Hills & Pawtree items.", how: "Reads the hills-pawtree GI from Acumatica.", why: "Monitors Hills & Pawtree stock and orders.", gotcha: "" },
  { id: "t_porecon", layer: "tool", base: 30, label: "PO Reconciliation", summary: "Reconciles created POs against Acumatica.", how: "Reads open-PO lines + recon GIs from Acumatica; a nightly cron also reconciles.", why: "Catches POs that didn't land or don't match.", gotcha: "" },
  { id: "t_vsettings", layer: "tool", base: 26, label: "Vendor Settings", summary: "Vendor configuration the other tabs read (email targets, vendor options).", how: "Reads/writes vendor config in the shared cache.", why: "One place to manage per-vendor settings used across the hub.", gotcha: "" },

  // Data stores
  { id: "kv", base: 30, layer: "store", label: "Upstash KV (Redis)", summary: "Key-value cache + coordination. Holds cached data, notes, email overrides, and the Acumatica concurrency lock.", how: "Upstash Redis REST API. Stores vendor-inventory cache, OOS notes/miss-counts, truckloader email overrides, pallet data, and acu-lock:<warehouse>.", why: "Avoids re-querying slow sources on every load, shares state between tools, and serializes Acumatica access.", gotcha: "Company deployment uses the copper-grass store (ace-narwhal-84881). A read-only token breaks writes (the PO lock)." },
  { id: "gsheets", base: 24, layer: "store", label: "Tracker Google Sheets", summary: "Per-warehouse shared sheets holding short-dating / backorder / tracking rows the team edits by hand.", how: "One sheet per warehouse (TRACKER_SHEET_URL_*). Read via published CSV; some written via the Sheets API.", why: "The operational source the team maintains; the hub reads and appends to them.", gotcha: "A blank/mismatched header row makes a sheet parse as empty (caused the Brooklyn Fuze tracker outage)." },
  { id: "ooshist", base: 20, layer: "store", label: "OOS History Sheet", summary: "A Google Sheet that accumulates a daily OOS snapshot for trend history.", how: "The oos-history cron appends one row per day (OOS_HISTORY_SHEET_ID).", why: "Keeps a historical record of OOS counts that Snowflake's live views don't retain.", gotcha: "" },

  // External systems
  { id: "acumatica", base: 32, layer: "external", label: "Acumatica ERP", summary: "The ERP system of record for POs, inventory and pricing. Read via ~25 Generic Inquiries (OData), written via the contract-based REST API.", how: "Reads: Generic Inquiries over OData. Writes: contract-based REST for POs + inventory adjustments. Auth = username/password (your login, or service-account creds for crons).", why: "Acumatica is Vetcove's source of truth for purchasing and inventory.", gotcha: "A per-warehouse KV lock stops sessions colliding. Adjustments created ON HOLD. Locations are vendor-scoped (e.g. CT-FL only under the right vendor)." },
  { id: "snowflake", base: 30, layer: "external", label: "Snowflake", summary: "Vetcove's data warehouse. The hub reads live vendor-inventory and OOS data from it (read-only, key-pair auth).", how: "SQL REST API with key-pair (JWT) auth. Reads PERSONAL.TIMOTHY: VENDORINVENTORY (rebuilt by a stored proc) and the two real-time OOS views.", why: "Fresher, richer vendor-inventory data than Acumatica for out-of-stock detection (reads the live staging scrape).", gotcha: "Connects as role HD_PROCUREMENT_ROLE \u2014 new objects need SELECT granted. OOS views read staging, fresher than the Hex dashboard's dim by several hours." },
  { id: "google", base: 26, layer: "external", label: "Google (Sheets + Gmail)", summary: "Google Sheets hold the per-warehouse trackers; Gmail is used to create vendor email drafts.", how: "Sheets: service-account reads CSV / Sheets API. Gmail: OAuth refresh token to create drafts.", why: "The team maintains tracking data in shared Sheets; drafts let you review before sending.", gotcha: "GOOGLE_SA_PRIVATE_KEY must be base64 (a literal \\n breaks the PEM decoder). The hub creates drafts, never sends." },
  { id: "slack", base: 20, layer: "external", label: "Slack", summary: "Receives backorder alert messages via an incoming webhook.", how: "SLACK_BACKORDER_WEBHOOK_URL \u2014 the backorder-check cron posts a formatted message.", why: "Pushes daily backorder status to the team channel without anyone opening the hub.", gotcha: "" },
  { id: "edi", base: 20, layer: "external", label: "EDI / Make.com", summary: "Created POs are transmitted to vendors (TrueCommerce EDI) via a webhook; Make.com orchestrates.", how: "EDI_WEBHOOK_URL receives the PO payload from acumatica-process-pos; a Make.com scenario relays it to TrueCommerce EDI.", why: "Automates sending POs to vendors electronically.", gotcha: "" },

  // Automation
  { id: "c_vendinv", base: 20, layer: "auto", label: "vendor-inventory-cache", summary: "Rebuilds the vendor-inventory cache 3\u00d7 daily (02:25, 10:25, 22:25 UTC).", how: "Calls the refresh then writes the KV cache.", why: "Keeps the cache warm so tools load fast.", gotcha: "" },
  { id: "c_backorder", base: 18, layer: "auto", label: "backorder-check", summary: "Posts the daily backorder status to Slack.", how: "Reads backorder data \u2192 formats \u2192 Slack webhook.", why: "Proactive team alert without opening the hub.", gotcha: "" },
  { id: "c_ooshist", base: 18, layer: "auto", label: "oos-history", summary: "Appends the daily OOS snapshot to the history sheet.", how: "Reads OOS \u2192 appends a row to the Google Sheet.", why: "Builds OOS trend history over time.", gotcha: "" },
  { id: "c_disc", base: 18, layer: "auto", label: "discontinued crons", summary: "Caches discontinued data daily plus a weekly Friday refresh.", how: "discontinued-cache (daily 10:00), discontinued-weekly (Fri 13:00).", why: "Keeps the Discontinued tool fast and current.", gotcha: "" },
  { id: "c_recon", base: 18, layer: "auto", label: "po-recon + eod-clear", summary: "Nightly PO reconciliation, end-of-day lock clear, cache prewarm.", how: "po-recon (04:00), po-eod-clear (08:00), prewarm-cache (11:00).", why: "Keeps PO data reconciled and clears stale locks.", gotcha: "" },
];
// Edge = [from, to, opt]. opt.w = this edge WRITES / pushes data (not just reads).
// opt.note = a noteworthy interaction, shown in the detail panel.
// Compiled by tracing every /api/* fetch and KV key in the real code to its tab.
var HUB_ARCH_EDGES = [
  // OOS Tracker
  ["t_oos", "snowflake"], ["t_oos", "gsheets"], ["t_oos", "acumatica"], ["t_oos", "kv", { w: 1, note: "Persists OOS notes + miss-counts per item to KV." }],
  // Hills Truckloader
  ["t_truck", "acumatica"], ["t_truck", "edi", { w: 1, note: "Sends created POs to vendors over EDI (process-pos)." }],
  ["t_truck", "google", { w: 1, note: "Creates a Gmail draft of the vendor order." }],
  ["t_truck", "kv", { w: 1, note: "Reads/writes email overrides + netstock days-on-hand in KV." }],
  ["t_truck", "t_hillsmaster", { note: "Reads Hills Master pallet data (shared 'hills-master' KV key) for the load math." }],
  // Generic PO Translator
  ["t_trans", "acumatica", { w: 1, note: "Creates / checks / deletes POs in Acumatica from the parsed file." }],
  ["t_trans", "gsheets", { w: 1, note: "Writes receiving rows back to the tracker sheets (tracker-append) \u2014 and reads them to de-dupe." }],
  ["t_trans", "kv"],
  // Vendor Inventory
  ["t_vendinv", "snowflake"], ["t_vendinv", "kv", { w: 1, note: "Writes the shared vendor-inventory cache (also used by Cycle Counting)." }],
  // Cycle Counting
  ["t_cycle", "acumatica", { w: 1, note: "Creates an inventory adjustment ON HOLD (never released)." }],
  ["t_cycle", "snowflake"], ["t_cycle", "kv"],
  // Short-Dating Tracker
  ["t_short", "acumatica"], ["t_short", "gsheets", { w: 1, note: "Reads and appends rows to the tracker sheet (tracker-read/append)." }],
  ["t_short", "google", { w: 1, note: "Creates a vendor Gmail draft (Clipper draft includes the Vendor Alt ID column)." }], ["t_short", "kv"],
  // Backorder Tracker
  ["t_back", "acumatica"], ["t_back", "gsheets", { w: 1, note: "Reads and appends rows to the tracker sheet." }],
  ["t_back", "google", { w: 1, note: "Creates a vendor Gmail draft." }], ["t_back", "kv"],
  // Backorder Resolver
  ["t_backres", "acumatica"], ["t_backres", "snowflake"], ["t_backres", "kv"],
  // Fuze / GGM / Caretria Trackers (read-only views)
  ["t_fuze", "acumatica"], ["t_fuze", "gsheets"], ["t_fuze", "kv"],
  ["t_ggm", "acumatica"], ["t_ggm", "gsheets"], ["t_ggm", "kv"],
  ["t_caretria", "acumatica"], ["t_caretria", "gsheets"], ["t_caretria", "kv"],
  // Discontinued / Forecasting
  ["t_disc", "acumatica"], ["t_disc", "kv"],
  ["t_forecast", "acumatica"],
  // Hills Master (feeds the Truckloader)
  ["t_hillsmaster", "kv", { w: 1, note: "Writes pallet data to the 'hills-master' KV key that the Truckloader reads live." }],
  // Hills & Pawtree Tracker
  ["t_pawtree", "acumatica"], ["t_pawtree", "google", { w: 1, note: "Creates a vendor Gmail draft." }], ["t_pawtree", "kv"],
  // PO Reconciliation (includes the SFTP EDI PO export tool)
  ["t_porecon", "acumatica", { w: 1, note: "Creates/processes POs and removes PO lines; uses the per-warehouse Acumatica lock." }],
  ["t_porecon", "edi", { w: 1, note: "Releases TrueCommerce EDI POs and sends them (process-pos); auto-checks rows that sent." }],
  ["t_porecon", "gsheets", { w: 1, note: "Appends receiving rows (Expected Arrival) to the tracker sheets." }],
  ["t_porecon", "google", { w: 1, note: "Creates a vendor Gmail draft / sends emailed POs." }], ["t_porecon", "kv"],
  // Vendor Settings
  ["t_vsettings", "kv", { w: 1, note: "Reads/writes per-vendor settings other tabs consume." }],
  // Crons \u2192 what they touch
  ["c_vendinv", "snowflake"], ["c_vendinv", "kv", { w: 1 }],
  ["c_backorder", "gsheets"], ["c_backorder", "slack", { w: 1, note: "Posts daily backorder status to the Slack channel." }],
  ["c_ooshist", "snowflake"], ["c_ooshist", "ooshist", { w: 1, note: "Appends one daily OOS snapshot row." }], ["c_ooshist", "google", { w: 1 }],
  ["c_disc", "acumatica"], ["c_disc", "kv", { w: 1 }], ["c_recon", "acumatica", { w: 1 }], ["c_recon", "kv", { w: 1 }],
  // Stores feed into Google
  ["gsheets", "google"], ["ooshist", "google"],
];

function HubArchitecture(props) {
  var canvasRef = useRef(null);
  var wrapRef = useRef(null);
  var simRef = useRef(null);      // holds mutable physics state (nodes array + mouse)
  var rafRef = useRef(null);
  var _sel = useState(null), sel = _sel[0], setSel = _sel[1];
  var _hover = useState(null), hover = _hover[0], setHover = _hover[1];
  var _q = useState(""), q = _q[0], setQ = _q[1];
  var _expanded = useState(false), expanded = _expanded[0], setExpanded = _expanded[1];

  var nodeById = useMemo(function() { var m = {}; HUB_ARCH_NODES.forEach(function(n) { m[n.id] = n; }); return m; }, []);
  var adjacency = useMemo(function() {
    var a = {}; HUB_ARCH_NODES.forEach(function(n) { a[n.id] = {}; });
    HUB_ARCH_EDGES.forEach(function(e) { if (a[e[0]] && a[e[1]]) { a[e[0]][e[1]] = true; a[e[1]][e[0]] = true; } });
    return a;
  }, []);
  // per-node interaction info: which neighbours this node writes/pushes to, and
  // the noteworthy-interaction text for each edge (so the panel can explain them).
  var edgeInfo = useMemo(function() {
    var w = {}, note = {};  // w[from][to]=1 ; note[a][b]=text
    HUB_ARCH_NODES.forEach(function(n) { w[n.id] = {}; note[n.id] = {}; });
    HUB_ARCH_EDGES.forEach(function(e) {
      var o = e[2] || {};
      if (!w[e[0]] || !w[e[1]]) return;
      if (o.w) { w[e[0]][e[1]] = 1; }           // direction: from writes to "to"
      if (o.note) { note[e[0]][e[1]] = o.note; note[e[1]][e[0]] = o.note; }
    });
    return { w: w, note: note };
  }, []);

  // keep latest sel/hover/q accessible inside the rAF loop without restarting it
  var ui = useRef({ sel: null, hover: null, q: "" });
  ui.current = { sel: sel, hover: hover, q: q };

  // ---- physics + render loop (set up once) --------------------------------
  useEffect(function() {
    var canvas = canvasRef.current, wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    var ctx = canvas.getContext("2d");
    var W = 0, H = 0, DPR = Math.min(2, window.devicePixelRatio || 1);

    // measure each label so the bubble is sized to FIT its words (every label
    // sits inside its bubble; bigger labels get a slightly bigger bubble).
    function fitRadius(label, isTool) {
      var fs = isTool ? 12 : 11;
      ctx.font = "600 " + fs + "px -apple-system, system-ui, sans-serif";
      // wrap into up to 2 lines, balancing line length
      var words = label.split(" ");
      var best = { w: 0, lines: [label] };
      if (words.length > 1) {
        // try a 2-line split at each break point, pick the most balanced
        var full = ctx.measureText(label).width;
        var target = full / 2, bestDiff = 1e9;
        for (var k = 1; k < words.length; k++) {
          var l1 = words.slice(0, k).join(" "), l2 = words.slice(k).join(" ");
          var w1 = ctx.measureText(l1).width, w2 = ctx.measureText(l2).width;
          var diff = Math.abs(Math.max(w1, w2) - target);
          if (diff < bestDiff) { bestDiff = diff; best = { lines: [l1, l2] }; }
        }
      }
      var widest = 0;
      best.lines.forEach(function(l) { widest = Math.max(widest, ctx.measureText(l).width); });
      var textH = best.lines.length * fs * 1.15;
      // radius that comfortably contains the text block, with padding
      var r = Math.max(widest / 2, textH / 2) + (isTool ? 16 : 13);
      return { r: Math.max(isTool ? 40 : 30, r), lines: best.lines, fs: fs };
    }
    var sim = HUB_ARCH_NODES.map(function(n, i) {
      var isTool = n.layer === "tool";
      var fit = fitRadius(n.label, isTool);
      return {
        id: n.id, layer: n.layer, base: fit.r, label: n.label,
        lines: fit.lines, fs: fit.fs,
        x: 0, y: 0, vx: 0, vy: 0,
        rNow: fit.r, rTarget: fit.r,
        phase: Math.random() * Math.PI * 2, isTool: isTool,
      };
    });
    var simById = {}; sim.forEach(function(s) { simById[s.id] = s; });
    simRef.current = { sim: sim, simById: simById, mouse: { x: -9999, y: -9999, active: false } };

    function resize() {
      W = wrap.clientWidth; H = Math.max(640, Math.min(900, W * 0.70));
      canvas.width = W * DPR; canvas.height = H * DPR;
      canvas.style.width = W + "px"; canvas.style.height = H + "px";
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      // ---- ANCHORS: every bubble is a balloon tied to a fixed home point ----
      // Tools on an inner ring (the core), supports on two concentric outer
      // rings grouped by category so related things sit together.
      var cx = W / 2, cy = H / 2;
      var minWH = Math.min(W, H);
      // Tools fill the center on TWO concentric rings (heaviest inside) so 17
      // bubbles read clearly instead of jamming one ring.
      var tools = sim.filter(function(z) { return z.isTool; })
        .sort(function(a, b) { return b.base - a.base; });
      var innerCount = Math.min(6, tools.length);
      var innerR = minWH * 0.155, outerR = minWH * 0.3;
      tools.forEach(function(s, i) {
        var onInner = i < innerCount;
        var grp = onInner ? tools.slice(0, innerCount) : tools.slice(innerCount);
        var gi = onInner ? i : i - innerCount;
        var ang = (gi / grp.length) * Math.PI * 2 - Math.PI / 2
                  + (onInner ? 0 : Math.PI / grp.length); // offset outer ring so it interleaves
        var r = onInner ? innerR : outerR;
        s.ax = cx + Math.cos(ang) * r;
        s.ay = cy + Math.sin(ang) * r;
      });
      // supports: ring position by layer, angle spread within layer (further out now)
      var layerRing = { store: 0.47, external: 0.49, auto: 0.5 };
      var byLayer = {}; sim.forEach(function(s) { if (!s.isTool) { (byLayer[s.layer] = byLayer[s.layer] || []).push(s); } });
      // give each support layer an angular wedge so categories cluster around the ring
      var wedges = { external: [-1.2, 1.6], store: [2.3, 3.5], auto: [3.7, 5.3] };
      Object.keys(byLayer).forEach(function(lk) {
        var arr = byLayer[lk], wedge = wedges[lk] || [0, Math.PI * 2];
        var ringFrac = layerRing[lk] || 0.4;
        var ring = Math.min(W, H) * ringFrac;
        arr.forEach(function(s, i) {
          var t = arr.length === 1 ? 0.5 : i / (arr.length - 1);
          var ang = wedge[0] + (wedge[1] - wedge[0]) * t;
          s.ax = cx + Math.cos(ang) * ring * (W > H ? 1.15 : 1);
          s.ay = cy + Math.sin(ang) * ring;
        });
      });
      // keep anchors inside bounds
      sim.forEach(function(s) {
        var pad = s.base + 30;
        s.ax = Math.max(pad, Math.min(W - pad, s.ax));
        s.ay = Math.max(pad + 10, Math.min(H - pad, s.ay));
        // place the balloon at (or near) its anchor on first layout
        if (s.x === 0 && s.y === 0) { s.x = s.ax + (Math.random() - 0.5) * 8; s.y = s.ay + (Math.random() - 0.5) * 8; }
      });
    }
    resize();
    var lastLeft = null;
    function onMove(e) {
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var st = simRef.current; st.mouse.x = mx; st.mouse.y = my; st.mouse.active = true;
      // hover detection
      var found = null, bestD = 1e9;
      st.sim.forEach(function(s) {
        var d = Math.hypot(s.x - mx, s.y - my);
        if (d < s.rNow + 4 && d < bestD) { bestD = d; found = s.id; }
      });
      if (found !== ui.current.hover) setHover(found);
      canvas.style.cursor = found ? "pointer" : "default";
    }
    function onLeave() { var st = simRef.current; st.mouse.active = false; st.mouse.x = -9999; st.mouse.y = -9999; if (ui.current.hover) setHover(null); }
    function onClick(e) {
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var st = simRef.current, found = null, bestD = 1e9;
      st.sim.forEach(function(s) { var d = Math.hypot(s.x - mx, s.y - my); if (d < s.rNow + 4 && d < bestD) { bestD = d; found = s.id; } });
      setSel(function(prev) { return prev === found ? null : found; });
      setExpanded(false);
    }
    canvas.addEventListener("mousemove", onMove);
    canvas.addEventListener("mouseleave", onLeave);
    canvas.addEventListener("click", onClick);

    var t0 = performance.now();
    function step(now) {
      var dt = Math.min(2.2, (now - t0) / 16.67); t0 = now;
      var st = simRef.current, S = st.sim, mouse = st.mouse;
      // Follow the container (menu sliding, window resizing) here, right before
      // drawing: resizing a canvas erases it, so doing it anywhere else flashes blank.
      if (wrap.clientWidth !== W) resize();
      // When the menu moves the canvas, hold the bubbles where they are on screen;
      // their strings then float them over to the new centre.
      var left = canvas.getBoundingClientRect().left;
      if (lastLeft !== null && left !== lastLeft) S.forEach(function(b) { b.x -= left - lastLeft; });
      lastLeft = left;
      var focus = ui.current.hover || ui.current.sel;

      // ---- BALLOON ON A STRING (top view) ----
      // Each bubble is tethered to its fixed anchor (ax, ay). It can sway and
      // get nudged by the cursor, but the string always reels it home — so it
      // never runs away when you move in to click it.
      for (var i = 0; i < S.length; i++) {
        var a = S[i];
        // slow idle sway around the anchor (tiny, like a balloon bobbing)
        a.phase += 0.010 * dt;
        var swayX = Math.cos(a.phase) * 5.0 + Math.cos(a.phase * 0.53 + 1.3) * 3.0;
        var swayY = Math.sin(a.phase * 1.17) * 5.0 + Math.sin(a.phase * 0.61) * 3.0;
        var homeX = a.ax + swayX, homeY = a.ay + swayY;
        // string tension: spring back to the (gently swaying) home point.
        // Strong enough that the cursor can displace it but never carry it off.
        var toHx = homeX - a.x, toHy = homeY - a.y;
        a.vx += toHx * 0.045 * dt;
        a.vy += toHy * 0.045 * dt;
        // light repulsion so neighbours never overlap (short range only)
        for (var j = i + 1; j < S.length; j++) {
          var b = S[j];
          var dx = a.x - b.x, dy = a.y - b.y;
          var d2 = dx * dx + dy * dy; if (d2 < 1) d2 = 1;
          var minD = a.rNow + b.rNow + 10;
          var d = Math.sqrt(d2);
          if (d < minD) {
            var ux = dx / d, uy = dy / d;
            var push = (minD - d) * 0.5;
            a.x += ux * push; a.y += uy * push; b.x -= ux * push; b.y -= uy * push;
          }
        }
      }
      // gentle cursor attraction: pull nearby balloons TOWARD the cursor (same
      // sensitivity as before, just reversed), the string spring reels them home.
      if (mouse.active) {
        for (var m = 0; m < S.length; m++) {
          var p = S[m]; var dx3 = p.x - mouse.x, dy3 = p.y - mouse.y;
          var d3 = Math.hypot(dx3, dy3) || 1;
          var R = 110;
          if (d3 < R) {
            var ff = (1 - d3 / R) * (1 - d3 / R) * 0.55 * dt; // soft, falls off fast
            p.vx -= (dx3 / d3) * ff; p.vy -= (dy3 / d3) * ff;  // minus = toward cursor
          }
        }
      }
      // integrate + bounds + radius easing
      for (var q2 = 0; q2 < S.length; q2++) {
        var s = S[q2];
        s.vx *= 0.82; s.vy *= 0.82;              // more damping = calmer, settles fast
        var vmax = 2.4; var sp = Math.hypot(s.vx, s.vy); if (sp > vmax) { s.vx = s.vx / sp * vmax; s.vy = s.vy / sp * vmax; }
        s.x += s.vx * dt; s.y += s.vy * dt;
        var pad = s.rNow + 20;
        if (s.x < pad) { s.x = pad; s.vx = 0; } if (s.x > W - pad) { s.x = W - pad; s.vx = 0; }
        if (s.y < pad + 8) { s.y = pad + 8; s.vy = 0; } if (s.y > H - pad) { s.y = H - pad; s.vy = 0; }
        // radius target by hover/sel state
        var isF = focus === s.id;
        var isNbr = focus && adjacency[focus] && adjacency[focus][s.id];
        var isDim = focus && !isF && !isNbr;
        var pulse = (isF || isNbr) ? (1 + Math.sin(now / 320 + s.phase) * 0.05) : 1;
        s.rTarget = s.base * (isF ? 1.18 : isNbr ? 1.08 : isDim ? 0.82 : 1) * pulse;
        s.rNow += (s.rTarget - s.rNow) * 0.18;
      }

      // ---- draw ----
      ctx.clearRect(0, 0, W, H);
      var qstr = ui.current.q.toLowerCase();

      // edges
      for (var ei = 0; ei < HUB_ARCH_EDGES.length; ei++) {
        var ed = HUB_ARCH_EDGES[ei], pa = st.simById[ed[0]], pb = st.simById[ed[1]];
        if (!pa || !pb) continue;
        var active = focus && (ed[0] === focus || ed[1] === focus);
        var dimE = focus && !active;
        var isWrite = ed[2] && ed[2].w;   // this edge pushes/writes data
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y);
        if (active) {
          var col = HUB_ARCH_LC[nodeById[ed[0]].layer || "tool"].fill;
          ctx.strokeStyle = col; ctx.lineWidth = isWrite ? 3.2 : 2.0; ctx.globalAlpha = isWrite ? 0.95 : 0.8;
          ctx.stroke();
          // flowing dot(s) \u2014 write edges get two, so a push reads differently from a read
          var tt = ((now / 900) % 1);
          var fx = pa.x + (pb.x - pa.x) * tt, fy = pa.y + (pb.y - pa.y) * tt;
          ctx.globalAlpha = 0.95; ctx.beginPath(); ctx.arc(fx, fy, isWrite ? 4 : 3, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill();
          if (isWrite) { var t2 = ((now / 900 + 0.5) % 1); ctx.beginPath(); ctx.arc(pa.x + (pb.x - pa.x) * t2, pa.y + (pb.y - pa.y) * t2, 4, 0, Math.PI * 2); ctx.fill(); }
        } else {
          ctx.strokeStyle = isWrite ? "#94A3B8" : "#CBD5E1"; ctx.lineWidth = isWrite ? 1.6 : 1; ctx.globalAlpha = dimE ? 0.05 : (isWrite ? 0.38 : 0.26); ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }

      // nodes
      for (var ni = 0; ni < S.length; ni++) {
        var nd = S[ni]; var meta = HUB_ARCH_LC[nd.layer];
        var isF2 = focus === nd.id, isNbr2 = focus && adjacency[focus] && adjacency[focus][nd.id];
        var isDim2 = focus && !isF2 && !isNbr2;
        var hitQ = qstr && (nd.label.toLowerCase().indexOf(qstr) >= 0);
        // glow
        if (isF2 || isNbr2 || hitQ) {
          ctx.beginPath(); ctx.arc(nd.x, nd.y, nd.rNow + 10, 0, Math.PI * 2);
          ctx.fillStyle = meta.glow; ctx.globalAlpha = isF2 ? 0.5 : 0.3; ctx.fill(); ctx.globalAlpha = 1;
        }
        // body — one flat elegant color (no gradient)
        ctx.beginPath(); ctx.arc(nd.x, nd.y, nd.rNow, 0, Math.PI * 2);
        ctx.fillStyle = meta.fill; ctx.globalAlpha = isDim2 ? 0.28 : 1; ctx.fill();
        var ring = hitQ ? 3 : (isF2 ? 2.5 : 0);   // canvas ignores lineWidth = 0, so test our own value
        if (ring > 0) { ctx.lineWidth = ring; ctx.strokeStyle = hitQ ? "#fff" : "rgba(255,255,255,0.85)"; ctx.globalAlpha = isDim2 ? 0.25 : 1; ctx.stroke(); }
        ctx.globalAlpha = 1;
        // label — always inside the bubble (bubble was sized to fit it)
        drawLabel(ctx, nd, isDim2);
      }
      rafRef.current = requestAnimationFrame(step);
    }
    rafRef.current = requestAnimationFrame(step);

    return function() {
      cancelAnimationFrame(rafRef.current);
      canvas.removeEventListener("mousemove", onMove);
      canvas.removeEventListener("mouseleave", onLeave);
      canvas.removeEventListener("click", onClick);
    };
  }, []);

  function lighten(hex, amt) {
    var c = hex.replace("#", ""); var r = parseInt(c.substr(0, 2), 16), g = parseInt(c.substr(2, 2), 16), b = parseInt(c.substr(4, 2), 16);
    r = Math.round(r + (255 - r) * amt); g = Math.round(g + (255 - g) * amt); b = Math.round(b + (255 - b) * amt);
    return "rgb(" + r + "," + g + "," + b + ")";
  }
  function drawLabel(ctx, nd, dim) {
    // Every label sits INSIDE its bubble now — the bubble was sized to fit it.
    // Use the precomputed wrapped lines + font size from init.
    var lines = nd.lines || [nd.label];
    var fontSize = nd.fs || (nd.isTool ? 12 : 11);
    ctx.font = "600 " + fontSize + "px -apple-system, system-ui, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    var startY = nd.y - (lines.length - 1) * fontSize * 0.575;
    ctx.fillStyle = "rgba(255,255,255,0.97)";
    ctx.globalAlpha = dim ? 0.55 : 1;
    for (var L = 0; L < lines.length; L++) {
      ctx.fillText(lines[L], nd.x, startY + L * fontSize * 1.15);
    }
    ctx.globalAlpha = 1;
  }

  var selNode = sel ? nodeById[sel] : null;
  var selMeta = selNode ? HUB_ARCH_LC[selNode.layer] : null;
  var connIds = selNode ? Object.keys(adjacency[sel] || {}) : [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div>
        <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, margin: "0 0 10px" }}>A living map of the hub: the <b>tabs you click</b> sit in the center, and everything that supports and feeds them — data stores, Google Sheets, external systems, and scheduled jobs — floats around them. Move your mouse through the bubbles to nudge them; hover one to light up what it connects to; click to pin it and read how it works. <b>Thicker links with two moving dots</b> are writes / pushes (a tab sending data out), not just reads.</p>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <input value={q} onChange={function(e) { setQ(e.target.value); }} placeholder="Search bubbles…" style={{ padding: "7px 12px", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, fontSize: 13, width: 220, background: "var(--input,#F9FAFB)", color: "var(--text,#374151)", outline: "none" }} />
          {sel && <button onClick={function() { setSel(null); setExpanded(false); }} style={{ padding: "7px 12px", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, fontSize: 12, background: "var(--panel,#fff)", cursor: "pointer" }}>✕ Unpin</button>}
          <div style={{ display: "flex", gap: 12, marginLeft: "auto", flexWrap: "wrap" }}>
            {HUB_ARCH_ORDER.map(function(k) {
              return <div key={k} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-muted,#6B7280)" }}><span style={{ width: 11, height: 11, borderRadius: 11, background: HUB_ARCH_LC[k].fill, display: "inline-block" }} />{HUB_ARCH_LC[k].label}</div>;
            })}
          </div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 14, alignItems: "flex-start" }}>
        <div ref={wrapRef} style={{ flex: 1, minWidth: 0, border: "1px solid var(--border,#EEF0F3)", borderRadius: 16, background: "var(--arch-bg,#F4F7FB)", overflow: "hidden" }}>
          <canvas ref={canvasRef} style={{ display: "block", width: "100%" }} />
        </div>
        <div style={{ width: 300, flexShrink: 0 }}>
          {!selNode
            ? <div style={{ padding: 18, border: "1px dashed var(--border,#E5E7EB)", borderRadius: 14, color: "var(--text-faint,#9CA3AF)", fontSize: 13, textAlign: "center" }}>Hover a bubble to light up its connections. Click one to pin it here and read how it works, why it exists, and its gotchas.</div>
            : <div style={{ padding: 16, border: "1px solid #EEF0F3", borderRadius: 14, background: "var(--panel,#fff)", boxShadow: "0 4px 16px rgba(0,0,0,0.06)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                  <span style={{ width: 13, height: 13, borderRadius: 13, background: selMeta.fill, display: "inline-block", flexShrink: 0, boxShadow: "0 0 0 4px " + selMeta.glow }} />
                  <span style={{ fontSize: 15, fontWeight: 700, color: "var(--text,#111827)" }}>{selNode.label}</span>
                </div>
                <div style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: 0.5, color: "var(--text-faint,#9CA3AF)", marginBottom: 8, fontWeight: 600 }}>{selMeta.label}</div>
                <p style={{ fontSize: 13, color: "var(--text-2,#374151)", lineHeight: 1.5, margin: "0 0 12px" }}>{selNode.summary}</p>
                <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted,#6B7280)", marginBottom: 6 }}>Connects to <span style={{ fontWeight: 400, color: "var(--text-faint,#9CA3AF)" }}>(↑ = writes / pushes)</span></div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
                  {connIds.map(function(id) {
                    var nn = nodeById[id]; if (!nn) return null;
                    var writesTo = edgeInfo.w[sel] && edgeInfo.w[sel][id];
                    var lbl = (writesTo ? "↑ " : "") + (nn.label.length > 20 ? nn.label.slice(0, 18) + "…" : nn.label);
                    return <button key={id} onClick={function() { setSel(id); setExpanded(false); }} title={nn.label} style={{ fontSize: 11, padding: "3px 9px", borderRadius: 20, border: "1px solid " + HUB_ARCH_LC[nn.layer].fill, color: HUB_ARCH_LC[nn.layer].fill, background: writesTo ? HUB_ARCH_LC[nn.layer].glow : "#fff", cursor: "pointer", fontWeight: writesTo ? 700 : 400 }}>{lbl}</button>;
                  })}
                </div>
                {(function() {
                  var notes = connIds.map(function(id) { return edgeInfo.note[sel] && edgeInfo.note[sel][id] ? { id: id, text: edgeInfo.note[sel][id] } : null; }).filter(Boolean);
                  if (!notes.length) return null;
                  return <div style={{ marginBottom: 12 }}>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted,#6B7280)", marginBottom: 6 }}>Interactions</div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {notes.map(function(n, i) {
                        var nn = nodeById[n.id];
                        return <div key={i} style={{ fontSize: 11.5, color: "var(--text-2,#4B5563)", lineHeight: 1.45, paddingLeft: 10, borderLeft: "2px solid " + (nn ? HUB_ARCH_LC[nn.layer].fill : "var(--border,#E5E7EB)") }}>{n.text}</div>;
                      })}
                    </div>
                  </div>;
                })()}
                {(selNode.how || selNode.why || selNode.gotcha) && <button onClick={function() { setExpanded(!expanded); }} style={{ fontSize: 12, padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border,#E5E7EB)", background: expanded ? "var(--border-soft,#F3F4F6)" : "#fff", cursor: "pointer", width: "100%", fontWeight: 600, color: "var(--text-2,#374151)" }}>{expanded ? "− Hide the details" : "+ How it works / why / gotchas"}</button>}
                {expanded && <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10 }}>
                  {selNode.how && <div><div style={{ fontSize: 10, fontWeight: 700, color: "#2563EB", marginBottom: 2 }}>HOW IT WORKS</div><div style={{ fontSize: 12, color: "var(--text-2,#4B5563)", lineHeight: 1.5 }}>{selNode.how}</div></div>}
                  {selNode.why && <div><div style={{ fontSize: 10, fontWeight: 700, color: "#059669", marginBottom: 2 }}>WHY</div><div style={{ fontSize: 12, color: "var(--text-2,#4B5563)", lineHeight: 1.5 }}>{selNode.why}</div></div>}
                  {selNode.gotcha && <div><div style={{ fontSize: 10, fontWeight: 700, color: "#D97706", marginBottom: 2 }}>GOTCHAS</div><div style={{ fontSize: 12, color: "var(--text-2,#4B5563)", lineHeight: 1.5 }}>{selNode.gotcha}</div></div>}
                </div>}
              </div>}
          {/* Full clickable list — every bubble grouped by type */}
          <div style={{ marginTop: 14, border: "1px solid var(--border,#EEF0F3)", borderRadius: 14, background: "var(--panel,#fff)", overflow: "hidden" }}>
            <div style={{ padding: "10px 14px", fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5, color: "var(--text-faint,#9CA3AF)", borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>All bubbles</div>
            <div style={{ maxHeight: 420, overflowY: "auto" }}>
              {HUB_ARCH_ORDER.map(function(layer) {
                var items = HUB_ARCH_NODES.filter(function(n) { return n.layer === layer; });
                if (!items.length) return null;
                return <div key={layer}>
                  <div style={{ padding: "7px 14px 4px", fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5, color: HUB_ARCH_LC[layer].fill, display: "flex", alignItems: "center", gap: 6 }}><span style={{ width: 8, height: 8, borderRadius: 8, background: HUB_ARCH_LC[layer].fill, display: "inline-block" }} />{HUB_ARCH_LC[layer].label}</div>
                  {items.map(function(n) {
                    var isSel = sel === n.id;
                    return <div key={n.id} className="arch-list-row" onClick={function() { setSel(n.id); setExpanded(false); }} onMouseEnter={function() { setHover(n.id); }} onMouseLeave={function() { setHover(null); }} style={{ display: "flex", alignItems: "center", gap: 9, margin: "1px 8px", padding: "6px 8px", borderRadius: 7, fontSize: 12.5, cursor: "pointer", background: isSel ? HUB_ARCH_LC[n.layer].glow : "transparent", color: isSel ? "var(--text,#111827)" : "var(--text-2,#374151)", fontWeight: isSel ? 600 : 400 }}><span style={{ width: 9, height: 9, borderRadius: 9, background: HUB_ARCH_LC[n.layer].fill, flexShrink: 0 }} />{n.label}</div>;
                  })}
                </div>;
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function TruckloaderTool(props) {
  var toast = props.toast, ok = props.ok, lp = props.lp, cred = props.cred, gmail = props.gmail;
  var TOOL_COLOR = "#D97706";
  var TARGET = 42500;
  var MIN_WEIGHT = 35000;
  var TRUCK_COLORS = ["#d9ead3","#cfe2f3","#fff2cc","#f4cccc","#ead1dc","#d9d2e9","#fce5cd","#d0e0e3","#ccddff","#ccffcc","#ffe5cc","#e5ccff"];
  // Truckloader warehouse map. Add new Hill's CP warehouses here.
  // shortCode is used for CSV filename + email subject ("Vetcove <shortCode>").
  // cpTo is the Central Pet recipient list for the email tab.
  var WH_META = {
    "HILL-CP-CA": { label: "California", shortCode: "CA", cpTo: "ap.petd.santafesprings@central.com, jcanter@centralpet.com, jspengler@central.com, hd-purchaseorders@vetcove.com" },
    "PHIL-PA":    { label: "Pennsylvania", shortCode: "PA", cpTo: "james.hencken@phillipspet.com, Zach.Monroe@phillipspet.com, luis.rodriguez@phillipspet.com, hd-purchaseorders@vetcove.com" },
    "PHIL-CO":    { label: "Colorado", shortCode: "CO", cpTo: "Ysidro.Lucero@phillipspet.com, hd-purchaseorders@vetcove.com" },
    "PHIL-SC":    { label: "South Carolina", shortCode: "SC", cpTo: "PHIL_SC_RECIPIENTS_TODO, hd-purchaseorders@vetcove.com" },
  };
  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);

  var _wh = useState("HILL-CP-CA"), warehouse = _wh[0], setWarehouse = _wh[1];
  var _hm = useState(null), hillsMaster = _hm[0], setHillsMaster = _hm[1];
  var _hmLoad = useState(true), hmLoading = _hmLoad[0], setHmLoading = _hmLoad[1];
  var _replen = useState([]), replenData = _replen[0], setReplenData = _replen[1];
  var _rLoad = useState(false), replenLoading = _rLoad[0], setReplenLoading = _rLoad[1];
  var _order = useState([]), orderItems = _order[0], setOrderItems = _order[1];
  var _confirmRemove = useState(null), confirmRemove = _confirmRemove[0], setConfirmRemove = _confirmRemove[1];
  var _trucks = useState(null), truckGroups = _trucks[0], setTruckGroups = _trucks[1];
  var _step = useState("order"), step = _step[0], setStep = _step[1];
  var _nsDoh = useState(null), netstockDoh = _nsDoh[0], setNetstockDoh = _nsDoh[1];
  var _nsDrag = useState(false), nsDragOver = _nsDrag[0], setNsDragOver = _nsDrag[1];
  var _fills = useState(null), fillSuggestions = _fills[0], setFillSuggestions = _fills[1];
  var _highlight = useState("all"), highlightTruck = _highlight[0], setHighlightTruck = _highlight[1];
  var _fillAdded = useState([]), fillAdded = _fillAdded[0], setFillAdded = _fillAdded[1];
  var _orderSort = useState(null), orderSort = _orderSort[0], setOrderSort = _orderSort[1];
  var _fillSort = useState(null), fillSort = _fillSort[0], setFillSort = _fillSort[1];
  var _dohTarget = useState(45), dohTarget = _dohTarget[0], setDohTarget = _dohTarget[1];
  var _fillPals = useState({}), fillPals = _fillPals[0], setFillPals = _fillPals[1];
  // Shared derived values for a Fill Suggestions row (used by both the table and its sort).
  function fillCalc(f) {
    var dailySales = f.avgSales > 0 ? f.avgSales / 30 : 0;
    var unitsForTarget = Math.max(0, (dohTarget * dailySales) - f.onHand - f.onOrder);
    var sugPals = (f.unitsPerPallet > 0 && dailySales > 0) ? Math.max(1, Math.ceil(unitsForTarget / f.unitsPerPallet)) : "";
    var curPals = fillPals[f.productCode] || sugPals || 1;
    var rowLbs = curPals * (f.palletWeight || 0);
    var addDays = (dailySales > 0 && f.unitsPerPallet > 0) ? Math.round((curPals * f.unitsPerPallet) / dailySales) : null;
    var newDoh = addDays == null ? null : (f.combined + addDays);
    var daysPal = (dailySales > 0 && f.unitsPerPallet > 0) ? Math.round(f.unitsPerPallet / dailySales) : null;
    var orderQty = f.unitsPerPallet > 0 ? (curPals * f.unitsPerPallet) : null;
    return { dailySales: dailySales, sugPals: sugPals, curPals: curPals, rowLbs: rowLbs, addDays: addDays, newDoh: newDoh, daysPal: daysPal, orderQty: orderQty };
  }
  function fillSortVal(f, col) {
    var c = fillCalc(f);
    if (col === "Inv ID") return String(f.productCode || "");
    if (col === "Description") return String(f.description || "");
    if (col === "R") return String(f.replenClass || "");
    if (col === "On Hand") return f.onHand;
    if (col === "Days/Pal") return c.daysPal;
    if (col === "DOH+DOO") return f.combined;
    if (col === "+Days") return c.addDays;
    if (col === "= New DOH") return c.newDoh;
    if (col === "Pallets") return c.curPals;
    if (col === "Order Qty") return c.orderQty;
    if (col === "Total Lbs") return c.rowLbs;
    return null;
  }
  function sortedFillList() {
    if (!fillSuggestions) return [];
    if (!fillSort) return fillSuggestions;
    var d = fillSort.dir === "desc" ? -1 : 1;
    return fillSuggestions.slice().sort(function (a, b) {
      var va = fillSortVal(a, fillSort.col), vb = fillSortVal(b, fillSort.col);
      var na = va == null || va === "", nb = vb == null || vb === "";
      if (na && nb) return 0; if (na) return 1; if (nb) return -1;
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * d;
      va = String(va).toLowerCase(); vb = String(vb).toLowerCase();
      return va < vb ? -d : (va > vb ? d : 0);
    });
  }
  var _hillsDraftSent = useState(false), hillsDraftSent = _hillsDraftSent[0], setHillsDraftSent = _hillsDraftSent[1];
  var _cpDraftSent = useState(false), cpDraftSent = _cpDraftSent[0], setCpDraftSent = _cpDraftSent[1];
  var _emailOverrides = useState({}), emailOverrides = _emailOverrides[0], setEmailOverrides = _emailOverrides[1];
  var DEFAULT_HILLS_TO = "truckloador@hillspet.com, brian_shively@hillspet.com, hd-purchaseorders@vetcove.com";
  var _editingEmail = useState(null), editingEmail = _editingEmail[0], setEditingEmail = _editingEmail[1];
  var _emailEditValue = useState(""), emailEditValue = _emailEditValue[0], setEmailEditValue = _emailEditValue[1];
  var fileRef = useRef(null);
  var nsFileRef = useRef(null);

  // Load Hills Master from KV on mount
  useEffect(function() {
    var m = true;
    (async function() {
      try {
        var resp = await kvGet("hills-master");
        var json = await resp.json();
        if (m && json.data && json.data.items && json.data.items.length > 0) {
          setHillsMaster(json.data);
          sSet("hills-master", json.data);
          if (m) setHmLoading(false);
          return;
        }
      } catch (e) {}
      if (m) {
        var saved = sGet("hills-master");
        if (saved && saved.items) setHillsMaster(saved);
        setHmLoading(false);
      }
    })();
    return function() { m = false; };
  }, []);

  // Load Email recipient overrides from KV (shared with team)
  useEffect(function() {
    var m = true;
    kvGet("truckloader-email-overrides").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (m && d && d.data && typeof d.data === "object") setEmailOverrides(d.data);
    }).catch(function() {});
    return function() { m = false; };
  }, []);

  // Load Netstock DOH from KV on mount (wipes at 4am EST daily)
  useEffect(function() {
    var m = true;
    kvGet("netstock-doh").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data || !d.data.items) return;
      var savedAt = d.data._savedAt || 0;
      var now = new Date();
      var et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
      var reset = new Date(et); reset.setHours(4, 0, 0, 0);
      if (et < reset) reset.setDate(reset.getDate() - 1);
      if (savedAt < reset.getTime()) { kvPost("netstock-doh", { _savedAt: Date.now() }); return; }
      setNetstockDoh({ items: d.data.items, fileName: d.data.fileName || "Loaded from cloud" });
    }).catch(function() {});
    return function() { m = false; };
  }, []);

  // Parse Hills Master xlsx
  function handleHillsUpload(e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(ev) {
      try {
        var XLSX = require("xlsx");
        var wb = XLSX.read(ev.target.result, { type: "array" });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
        if (rows.length === 0) { toast("No data found in file", "error"); return; }
        var items = rows.map(function(r) {
          var id = String(r["Inventory ID"] || r["InventoryID"] || r["inventory id"] || "").trim();
          var utp = parseFloat(r["Units to Pallet"] || r["UnitsToPallet"] || 0);
          var pgw = parseFloat(r["Pallet Gross Weight"] || r["PalletGrossWeight"] || 0);
          var desc = r["Description"] || r["Descr"] || "";
          return { id: id, unitsPerPallet: utp, palletWeight: pgw, description: desc };
        }).filter(function(x) { return x.id && x.palletWeight > 0; });
        var data = { items: items, uploadedAt: Date.now(), fileName: file.name };
        setHillsMaster(data);
        sSet("hills-master", data);
        kvPost("hills-master", data).catch(function() {});
        toast("Hills Master loaded: " + items.length + " items");
      } catch (err) { toast("Error parsing file: " + err.message, "error"); }
    };
    reader.readAsArrayBuffer(file);
    e.target.value = "";
  }

  // Build Hills Master lookup
  var hmLookup = useMemo(function() {
    if (!hillsMaster || !hillsMaster.items) return {};
    var m = {};
    hillsMaster.items.forEach(function(it) { m[it.id] = it; });
    return m;
  }, [hillsMaster]);

  // Fetch replenishment needs from GI
  var fetchReplen = useCallback(async function() {
    if (!ok) { lp(); return; }
    if (!hillsMaster) { toast("Upload Hills Master first", "error"); return; }
    setReplenLoading(true);
    setTruckGroups(null);
    setStep("order");
    setFillSuggestions(null);
    setFillAdded([]);
    setFillPals({});
    try {
      var rows = await fetchAcumatica("replenishment-needs", null, cred.username, cred.password);
      setReplenData(rows);
      // Filter by warehouse client-side (GI params don't pass through OData)
      var whRows = rows.filter(function(r) { return String(r.Warehouse || "").trim() === warehouse; });
      // Filter: QtyAvail + OnPO + POPrepared < ReorderPoint (match Prepare Replenishment)
      var filtered = whRows.filter(function(r) {
        var avail = parseFloat(r.QtyAvailable) || 0;
        var onPO = parseFloat(r.OnPO) || 0;
        var poPrepared = parseFloat(r.POPrepared) || 0;
        var reorder = parseFloat(r.ReorderPoint) || 0;
        return (avail + onPO + poPrepared) <= reorder && reorder > 0;
      });
      // Build order items with Hills Master lookup
      var items = filtered.map(function(r) {
        var id = String(r.InventoryID || "").trim();
        var hm = hmLookup[id] || {};
        var maxQty = parseFloat(r.MaxQty) || 0;
        var avail = parseFloat(r.QtyAvailable) || 0;
        var onPO = parseFloat(r.OnPO) || 0;
        var poPrepared = parseFloat(r.POPrepared) || 0;
        var caseNeed = Math.max(0, Math.round(maxQty - avail - onPO - poPrepared));
        var casesPerPallet = hm.unitsPerPallet || 0;
        var lbsPerPallet = hm.palletWeight || 0;
        var palletCount = casesPerPallet > 0 ? caseNeed / casesPerPallet : 0;
        var roundedPallets = Math.ceil(palletCount);
        var orderQty = roundedPallets * (casesPerPallet || 1);
        var totalLbs = roundedPallets * lbsPerPallet;
        return {
          inventoryID: id,
          description: r.Description || hm.description || "",
          caseNeed: caseNeed,
          casesPerPallet: casesPerPallet,
          roundedPallets: roundedPallets,
          orderQty: orderQty,
          lbsPerPallet: lbsPerPallet,
          totalLbs: totalLbs,
          qtyAvail: parseFloat(r.QtyAvailable) || 0,
          onPO: parseFloat(r.OnPO) || 0,
          reorderPt: parseFloat(r.ReorderPoint) || 0,
          maxQty: maxQty,
          inHillsMaster: !!hm.unitsPerPallet,
        };
      }).filter(function(x) { return x.caseNeed > 0; });
      setOrderItems(items);
      toast("Loaded " + items.length + " items to order for " + warehouse);
    } catch (err) { toast("Error: " + err.message, "error"); }
    setReplenLoading(false);
  }, [ok, lp, cred, warehouse, hillsMaster, hmLookup, toast]);

  // Recalculate a single order item when user edits caseNeed
  function updateCaseNeed(idx, val) {
    var items = orderItems.slice();
    var it = Object.assign({}, items[idx]);
    it.caseNeed = Math.max(0, parseInt(val) || 0);
    var cpp = it.casesPerPallet || 1;
    it.roundedPallets = Math.ceil(it.caseNeed / cpp);
    it.orderQty = it.roundedPallets * cpp;
    it.totalLbs = it.roundedPallets * it.lbsPerPallet;
    items[idx] = it;
    setOrderItems(items);
    setTruckGroups(null);
  }
  // Edit pallets directly on the order table. Sets the pallet count and recomputes
  // orderQty, caseNeed, and totalLbs from it. Persists in orderItems (the source of
  // truth optimizeTrucks reads), so the edit survives re-optimize.
  function updatePallets(idx, val) {
    var items = orderItems.slice();
    var it = Object.assign({}, items[idx]);
    var pals = Math.max(0, parseInt(val) || 0);
    var cpp = it.casesPerPallet || 1;
    it.roundedPallets = pals;
    it.caseNeed = pals * cpp;
    it.orderQty = pals * cpp;
    it.totalLbs = pals * it.lbsPerPallet;
    items[idx] = it;
    setOrderItems(items);
    setTruckGroups(null);
  }

  function removeItem(e, idx) {
    var item = orderItems[idx], row = closestRow(e);
    var doRemove = function() {
      slideRemove(row ? [row] : [], function() {
        var items = orderItems.slice();
        items.splice(idx, 1);
        setOrderItems(items);
        setTruckGroups(null);
        setConfirmRemove(null);
      });
    };
    if (item && !item.isFill) { setConfirmRemove({ id: item.inventoryID, action: doRemove }); return; }
    doRemove();
  }

  // DOH-priority truck optimizer: lowest DOH → Truck 1
  // Adjust the pallet count on one truck assignment (in the Truck Assignments page).
  // Recomputes that line's Order Qty and Weight from its per-pallet rates, then the
  // truck's total/remaining/fill flag. No re-optimize — it edits in place.
  function setAssignmentPallets(truckLabel, inventoryID, newPallets) {
    var np = parseInt(newPallets, 10);
    if (isNaN(np) || np < 0) return;
    setTruckGroups(function(prev) {
      if (!prev) return prev;
      return prev.map(function(tk) {
        if (tk.isError || tk.label !== truckLabel) return tk;
        var newAssign = tk.assignments.map(function(a) {
          if (a.inventoryID !== inventoryID) return a;
          var perPalletQty = (a.pallets > 0) ? (a.orderQty / a.pallets) : 0;
          var perPalletLbs = (a.pallets > 0) ? ((a.lbs || 0) / a.pallets) : 0;
          return Object.assign({}, a, {
            pallets: np,
            orderQty: Math.round(perPalletQty * np),
            lbs: Math.round(perPalletLbs * np * 10) / 10,
          });
        });
        var newLbs = newAssign.reduce(function(s, x) { return s + (x.lbs || 0); }, 0);
        return Object.assign({}, tk, { assignments: newAssign, totalLbs: newLbs, remaining: TARGET - newLbs, needsFill: newLbs < MIN_WEIGHT });
      });
    });
    // Also write the pallet change back to orderItems (the source of truth that
    // optimizeTrucks rebuilds from) so a later re-optimize remembers the edit.
    setOrderItems(function(prev) {
      return (prev || []).map(function(it) {
        if (it.inventoryID !== inventoryID) return it;
        var cpp = it.casesPerPallet || 1;
        return Object.assign({}, it, {
          roundedPallets: np,
          caseNeed: np * cpp,
          orderQty: np * cpp,
          totalLbs: np * it.lbsPerPallet,
        });
      });
    });
  }

  function optimizeTrucks() {
    if (orderItems.length === 0) { toast("No items to optimize", "error"); return; }
    var target = TARGET * 100;
    var minW = MIN_WEIGHT * 100;
    // Build DOH lookup from Netstock if uploaded
    var dohLookup = {};
    if (netstockDoh && netstockDoh.items) {
      netstockDoh.items.forEach(function(ns) { dohLookup[ns.productCode] = ns.doh; });
    }
    var available = [];
    var errors = [];
    orderItems.forEach(function(item, idx) {
      var weight = Math.round(item.totalLbs * 100);
      if (weight <= 0) return;
      var doh = dohLookup[item.inventoryID] != null ? dohLookup[item.inventoryID] : null;
      var urgency = doh != null ? doh : item.qtyAvail;
      if (weight > target) {
        if (item.lbsPerPallet > 0 && item.roundedPallets > 0) {
          var maxPals = Math.floor(target / Math.round(item.lbsPerPallet * 100));
          var remainder = item.roundedPallets - maxPals;
          if (maxPals === 0) { errors.push({ idx: idx, reason: "Single pallet > 42,500 lbs" }); return; }
          var c1 = maxPals * Math.round(item.lbsPerPallet * 100);
          var c2 = remainder * Math.round(item.lbsPerPallet * 100);
          if (c2 > target) { errors.push({ idx: idx, reason: "Too large, needs 2+ splits" }); return; }
          available.push({ weight: c1, idx: idx, isSplit: true, splitPals: maxPals, urgency: urgency });
          available.push({ weight: c2, idx: idx, isSplit: true, splitPals: remainder, urgency: urgency });
        } else { errors.push({ idx: idx, reason: "Missing pallet info for split" }); }
      } else {
        available.push({ weight: weight, idx: idx, isSplit: false, urgency: urgency });
      }
    });
    // Sort by urgency ascending (lowest DOH/qty first → Truck 1), tiebreak by inventoryID
    available.sort(function(a, b) { var d = a.urgency - b.urgency; if (d !== 0) return d; var idA = orderItems[a.idx].inventoryID || ""; var idB = orderItems[b.idx].inventoryID || ""; return idA.localeCompare(idB); });
    // Sequential first-fit: fill Truck 1 first, then 2, etc.
    var groups = [];
    available.forEach(function(item) {
      var placed = false;
      for (var i = 0; i < groups.length; i++) {
        if (groups[i].total + item.weight <= target) {
          groups[i].items.push(item); groups[i].total += item.weight;
          placed = true; break;
        }
      }
      if (!placed) { groups.push({ items: [item], total: item.weight }); }
    });
    // Build truck assignments
    var trucks = groups.map(function(g, ti) {
      var totalLbs = g.total / 100;
      var remaining = (target - g.total) / 100;
      var needsFill = g.total < minW;
      var assignments = g.items.map(function(it) {
        var oi = orderItems[it.idx];
        return { inventoryID: oi.inventoryID, description: oi.description, orderQty: it.isSplit ? it.splitPals * oi.casesPerPallet : oi.orderQty, pallets: it.isSplit ? it.splitPals : oi.roundedPallets, lbs: it.weight / 100, isSplit: it.isSplit, isFill: !!oi.isFill, idx: it.idx };
      });
      return { label: "Truck " + (ti + 1), totalLbs: totalLbs, remaining: remaining, needsFill: needsFill, color: TRUCK_COLORS[ti % TRUCK_COLORS.length], assignments: assignments, errors: [] };
    });
    // Add errors to a virtual truck
    if (errors.length > 0) {
      var errAssign = errors.map(function(e) { return { inventoryID: orderItems[e.idx].inventoryID, description: orderItems[e.idx].description, error: e.reason, idx: e.idx }; });
      trucks.push({ label: "Errors", totalLbs: 0, remaining: 0, needsFill: false, color: "#ff9999", assignments: errAssign, errors: errors, isError: true });
    }
    setTruckGroups(trucks);
    setFillAdded([]);
    setStep("trucks");
    var underFill = trucks.filter(function(t) { return t.needsFill; }).length;
    var dohNote = Object.keys(dohLookup).length > 0 ? " (sorted by DOH)" : " (sorted by available qty)";
    if (underFill > 0) toast(trucks.length + " trucks created" + dohNote + ". " + underFill + " flagged to fill (<35k lbs)", "info");
    else toast(trucks.length + " trucks optimized" + dohNote + "!");
  }

  // Incrementally add the chosen fill items to the EXISTING truck layout without
  // re-running the whole optimizer. Keeps every current truck assignment exactly
  // as it is; for each fill item not already placed, first-fit it into a truck
  // that has room (fullest-truck-first so leftover space fills up before opening
  // a new truck), and only open a new truck when it fits nowhere. This is what
  // "touching up a truck that has space left" should do — no reshuffle.
  function addFillToTrucks() {
    if (!truckGroups || truckGroups.length === 0) { optimizeTrucks(); return; } // nothing to preserve
    if (fillAdded.length === 0) { setStep("trucks"); return; }

    var target = TARGET;
    var minW = MIN_WEIGHT;

    // Which inventoryIDs are already assigned to a truck (skip those).
    var placed = {};
    truckGroups.forEach(function(tk) { if (tk.isError) return; tk.assignments.forEach(function(a) { placed[a.inventoryID] = true; }); });

    // Fill items still needing a home, resolved against orderItems for idx + rates.
    var toPlace = [];
    fillAdded.forEach(function(fa) {
      if (placed[fa.productCode]) return; // already in a truck
      var oi = null, oiIdx = -1;
      for (var i = 0; i < orderItems.length; i++) { if (orderItems[i].inventoryID === fa.productCode) { oi = orderItems[i]; oiIdx = i; break; } }
      if (!oi) return;
      toPlace.push({
        inventoryID: oi.inventoryID, description: oi.description,
        orderQty: oi.orderQty, pallets: oi.roundedPallets, lbs: oi.totalLbs,
        lbsPerPallet: oi.lbsPerPallet, casesPerPallet: oi.casesPerPallet,
        idx: oiIdx,
      });
    });
    if (toPlace.length === 0) { setStep("trucks"); toast("Those fill items are already on trucks", "info"); return; }

    // Place heaviest first (better packing). Work on a mutable copy of the trucks.
    toPlace.sort(function(a, b) { return b.lbs - a.lbs; });
    var trucks = truckGroups.map(function(tk) {
      return Object.assign({}, tk, { assignments: tk.assignments.slice() });
    });
    var newTruckCount = 0;
    var unplaceable = [];
    var placedNow = {};   // inventoryIDs we actually committed to a truck this run

    function makeAssignment(it, pals, qty, lbs, isSplit) {
      return { inventoryID: it.inventoryID, description: it.description, orderQty: qty, pallets: pals, lbs: lbs, isSplit: !!isSplit, isFill: true, idx: it.idx };
    }

    toPlace.forEach(function(it) {
      // Oversized single item (> a whole truck): try to split across the per-pallet
      // rate, same rule the optimizer uses.
      if (it.lbs > target) {
        if (it.lbsPerPallet > 0 && it.pallets > 0) {
          var maxPals = Math.floor(target / it.lbsPerPallet);
          var remPals = it.pallets - maxPals;
          if (maxPals <= 0 || (remPals * it.lbsPerPallet) > target) { unplaceable.push(it.inventoryID); return; }
          // First chunk → new truck (it's a full truck by construction); second
          // chunk → first-fit below by recursing on a smaller pseudo-item.
          var cpp = it.casesPerPallet || 1;
          trucks.push({ label: "Truck " + (trucks.length + 1), totalLbs: maxPals * it.lbsPerPallet, remaining: target - maxPals * it.lbsPerPallet, needsFill: (maxPals * it.lbsPerPallet) < minW, color: TRUCK_COLORS[(trucks.length) % TRUCK_COLORS.length], assignments: [makeAssignment(it, maxPals, maxPals * cpp, maxPals * it.lbsPerPallet, true)], errors: [] });
          newTruckCount++;
          placedNow[it.inventoryID] = true;
          it = { inventoryID: it.inventoryID, description: it.description, orderQty: remPals * cpp, pallets: remPals, lbs: remPals * it.lbsPerPallet, lbsPerPallet: it.lbsPerPallet, casesPerPallet: cpp, idx: it.idx };
        } else { unplaceable.push(it.inventoryID); return; }
      }
      // First-fit into the fullest truck that still has room (so we top off
      // existing trucks before opening new ones).
      var best = -1, bestRemaining = Infinity;
      for (var i = 0; i < trucks.length; i++) {
        if (trucks[i].isError) continue;
        var rem = target - trucks[i].totalLbs;
        if (rem >= it.lbs && rem < bestRemaining) { best = i; bestRemaining = rem; }
      }
      if (best >= 0) {
        trucks[best].assignments.push(makeAssignment(it, it.pallets, it.orderQty, it.lbs, false));
        trucks[best].totalLbs += it.lbs;
        trucks[best].remaining = target - trucks[best].totalLbs;
        trucks[best].needsFill = trucks[best].totalLbs < minW;
        placedNow[it.inventoryID] = true;
      } else {
        // Fits nowhere → new truck.
        trucks.push({ label: "Truck " + (trucks.length + 1), totalLbs: it.lbs, remaining: target - it.lbs, needsFill: it.lbs < minW, color: TRUCK_COLORS[(trucks.length) % TRUCK_COLORS.length], assignments: [makeAssignment(it, it.pallets, it.orderQty, it.lbs, false)], errors: [] });
        newTruckCount++;
        placedNow[it.inventoryID] = true;
      }
    });

    // Relabel non-error trucks 1..N in order (an error truck, if any, keeps its slot).
    var n = 0;
    trucks = trucks.map(function(tk) {
      if (tk.isError) return tk;
      n++;
      return Object.assign({}, tk, { label: "Truck " + n, color: TRUCK_COLORS[(n - 1) % TRUCK_COLORS.length] });
    });

    setTruckGroups(trucks);
    // Clear the committed fills out of the pending "Added from Fill" list so the
    // next round of Fill Suggestions starts clean — the items stay on the trucks
    // (truckGroups) and in orderItems, we just stop tracking them as "to add".
    // Anything that couldn't be placed stays in the list so you can see/fix it.
    setFillAdded(fillAdded.filter(function(a) { return !placedNow[a.productCode]; }));
    setStep("trucks");
    var placedCount = Object.keys(placedNow).length;
    var msg = "Added " + placedCount + " fill item" + (placedCount === 1 ? "" : "s") + " to trucks";
    if (newTruckCount > 0) msg += " (" + newTruckCount + " new truck" + (newTruckCount === 1 ? "" : "s") + ")";
    if (unplaceable.length > 0) msg += " · couldn't place: " + unplaceable.join(", ");
    toast(msg, unplaceable.length > 0 ? "error" : "success");
  }

  // ─── Acumatica PO creation state + handler ───
  var _acuLoading = useState(false), acuLoading = _acuLoading[0], setAcuLoading = _acuLoading[1];
  var _acuConfirm = useState(false), acuConfirm = _acuConfirm[0], setAcuConfirm = _acuConfirm[1];
  var _acuResult  = useState(null),  acuResult  = _acuResult[0],  setAcuResult  = _acuResult[1];
  var _ediSending = useState(false), ediSending = _ediSending[0], setEdiSending = _ediSending[1];
  var _ediConfirm = useState(false), ediConfirm = _ediConfirm[0], setEdiConfirm = _ediConfirm[1];
  var _ediResult  = useState(null),  ediResult  = _ediResult[0],  setEdiResult  = _ediResult[1];
  var _ediSent    = useState(false), ediSent    = _ediSent[0],    setEdiSent    = _ediSent[1];
  var _createdPOs = useState([]),    createdPOs = _createdPOs[0],  setCreatedPOs = _createdPOs[1];

  async function createPOsInAcumatica() {
    setAcuConfirm(false);
    if (!truckGroups || truckGroups.length === 0) { toast("No trucks to create", "error"); return; }
    if (!cred || !cred.username || !cred.password) { toast("Acumatica credentials required", "error"); lp && lp(); return; }

    var validTrucks = truckGroups.filter(function(t) { return !t.isError; });
    if (validTrucks.length === 0) { toast("No valid trucks to create", "error"); return; }

    var trucksPayload = validTrucks.map(function(t) {
      return {
        label: t.label,
        lines: t.assignments.filter(function(a) { return !a.error; }).map(function(a) {
          return {
            inventoryID: String(a.inventoryID),
            orderQty: Number.isInteger(a.orderQty) ? a.orderQty : Math.round(a.orderQty)
          };
        })
      };
    }).filter(function(t) { return t.lines.length > 0; });

    if (trucksPayload.length === 0) { toast("No valid lines in any truck", "error"); return; }

    setAcuLoading(true);
    setAcuResult(null);
    setEdiSent(false);
    setCreatedPOs([]);
    try {
      var res = await fetch("/api/acumatica-create-po", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: cred.username,
          password: cred.password,
          warehouse: warehouse,
          trucks: trucksPayload
        })
      });
      var data = await res.json();
      setAcuResult(data);
      setCreatedPOs((data && data.succeeded) || []);
      if (data.ok) {
        toast("Created " + (data.succeeded || []).length + " PO(s) in Acumatica", "success");
      } else {
        toast("PO creation stopped: " + ((data.failure && data.failure.stage) || data.stage || "error"), "error");
      }
    } catch (err) {
      setAcuResult({ ok: false, stage: "network", error: String(err) });
      toast("Network error: " + err.message, "error");
    } finally {
      setAcuLoading(false);
    }
  }

  // Send the just-created Truckloader POs (held in createdPOs, which survives
  // EDI. Reuses the exact PO Tools route + channel; Vendor Ref = the PO's Order Nbr,
  // which the create-PO flow already wrote into Vendor Ref.
  async function sendAllPOsToEDI() {
    setEdiConfirm(false);
    var succeeded = createdPOs || [];
    if (succeeded.length === 0) { toast("No created POs to send — create POs in the Truck Assignments tab first.", "error"); return; }
    if (!cred || !cred.username || !cred.password) { toast("Acumatica credentials required", "error"); lp && lp(); return; }
    setEdiSending(true);
    setEdiResult(null);
    try {
      var posPayload = succeeded.map(function(s) {
        return { orderNbr: s.orderNbr, vendorRef: s.orderNbr, channel: "TrueCommerce EDI" };
      });
      var res = await fetch("/api/acumatica-process-pos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: cred.username, password: cred.password, pos: posPayload })
      });
      var resp = await res.json();
      setEdiResult({ resp: resp, orderNbrs: succeeded.map(function(s) { return s.orderNbr; }) });
      if (!resp || !Array.isArray(resp.results)) { toast("Unexpected response from Acumatica", "error"); return; }
      var s = resp.summary || {};
      // Lock the button if any PO actually went out, so a second click can't
      // re-transmit the ones that already succeeded. A total failure (nothing
      // sent) leaves it unlocked so it can be retried.
      if (resp.ok || (s.ediSentCount && s.ediSentCount > 0)) setEdiSent(true);
      if (resp.ok) {
        toast((s.ediSentCount || posPayload.length) + " PO(s) sent to EDI", "success");
      } else {
        var bits = [];
        if (s.ediSentCount) bits.push(s.ediSentCount + " sent");
        if (s.ediFailedCount) bits.push(s.ediFailedCount + " failed");
        toast("EDI send: " + (bits.join(", ") || "see results"), "error");
      }
      // Extra step: draft a plain-text confirmation email listing the POs that went to EDI (no attachments).
      try {
        var sentNbrs = [];
        resp.results.forEach(function(r, i) { if (r && r.ok && r.ediSent) { var nbr = (succeeded[i] && succeeded[i].orderNbr) || r.orderNbr; if (nbr) sentNbrs.push(nbr); } });
        if (sentNbrs.length > 0) {
          if (gmail && gmail.token) {
            var scode = (WH_META[warehouse] && WH_META[warehouse].shortCode) || warehouse;
            scode = scode === "Tampa" ? "FL" : scode === "Dallas" ? "TX" : scode; // email uses state codes
            var dt = new Date();
            var dstr = (dt.getMonth() + 1) + "/" + dt.getDate() + "/" + String(dt.getFullYear()).slice(2);
            var poBlock = sentNbrs.map(function(n) { return n + " " + scode; }).join("\n");
            var bodyText = "Hi,\n\nThe following list below have been sent through EDI, please respond back with confirmation of receipt and ETA at your earliest convenience. Let us know if you have any questions.\n\n" + poBlock + "\n\nThank you!";
            var safe = bodyText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
            var htmlBody = "<p>" + safe.replace(/\n\n+/g, "</p><p>").replace(/\n/g, "<br>") + "</p>";
            var _ovr = emailOverrides[warehouse] || {};
            var toAddr = _ovr.hillsTo != null ? _ovr.hillsTo : DEFAULT_HILLS_TO;
            var ccAddr = _ovr.hillsCc != null ? _ovr.hillsCc : "";
            var dres = await postGmailDrafts([{ to: toAddr, cc: ccAddr, subject: "Weekly Replenishment Orders " + scode + " " + dstr, htmlBody: htmlBody, attachments: [] }], gmail.token);
            if (dres && dres.failed > 0) toast("PO-list draft failed to create", "error");
            else toast("Draft created listing " + sentNbrs.length + " PO(s)", "success");
          } else {
            toast("POs sent to EDI — connect Gmail to auto-draft the PO list", "info");
          }
        }
      } catch (de) { toast("PO-list draft error: " + de.message, "error"); }
    } catch (err) {
      setEdiResult({ resp: { ok: false, error: String(err) }, orderNbrs: succeeded.map(function(s) { return s.orderNbr; }) });
      toast("Network error: " + err.message, "error");
    } finally {
      setEdiSending(false);
    }
  }

  // CSV export for a single truck
  function exportTruckCSV(truck, whShort) {
    var now = new Date();
    var dateStr = (now.getMonth() + 1) + "." + ("0" + now.getDate()).slice(-2) + "." + String(now.getFullYear()).slice(-2);
    var shortCode = (WH_META[warehouse] && WH_META[warehouse].shortCode) || warehouse;
    var fileName = shortCode + " " + dateStr + " " + truck.label + ".csv";
    var lines = ["Inventory ID,Warehouse,Order Qty."];
    truck.assignments.forEach(function(a) {
      if (!a.error) {
        var qty = Number.isInteger(a.orderQty) ? a.orderQty : Math.round(a.orderQty);
        lines.push(a.inventoryID + "," + warehouse + "," + qty);
      }
    });
    var blob = new Blob([lines.join("\n")], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = fileName;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast("Downloaded " + fileName);
  }

  function exportAllCSVs() {
    if (!truckGroups) return;
    var idx = 0;
    function next() {
      if (idx >= truckGroups.length) return;
      var t = truckGroups[idx];
      if (!t.isError) exportTruckCSV(t);
      idx++;
      setTimeout(next, 400);
    }
    next();
  }

  // Parse Netstock DOH upload (from the file input)
  function handleNetstockUpload(e) {
    var file = e.target.files && e.target.files[0];
    parseNetstockFile(file);
    e.target.value = "";
  }
  // Shared parser so both the file input and drag-and-drop use the same logic.
  function parseNetstockFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(ev) {
      try {
        var XLSX = require("xlsx");
        var wb = XLSX.read(ev.target.result, { type: "array" });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
        var items = rows.map(function(r) {
          return {
            productCode: String(r["Product code"] || r["ProductCode"] || "").trim(),
            description: r["Product description"] || r["Description"] || "",
            location: String(r["Location code"] || r["LocationCode"] || "").trim(),
            onHand: parseFloat(r["On hand"] || 0),
            doh: parseFloat(r["Days on hand"] || 0),
            onOrder: parseFloat(r["On order"] || 0),
            doo: parseFloat(r["Days on order"] || 0),
            velocity: r["Velocity"] || "",
            netClass: r["Class"] || "",
            avgSales: parseFloat(r["Avg sales units (3m)"] || 0),
          };
        }).filter(function(x) { return x.productCode; });
        setNetstockDoh({ items: items, fileName: file.name });
        kvPost("netstock-doh", { items: items, fileName: file.name, _savedAt: Date.now() }).catch(function() {});
        toast("Netstock DOH loaded: " + items.length + " items");
      } catch (err) { toast("Error parsing Netstock file: " + err.message, "error"); }
    };
    reader.readAsArrayBuffer(file);
  }

  // Build fill suggestions
  var _fillLoading = useState(false), fillLoading = _fillLoading[0], setFillLoading = _fillLoading[1];

  async function buildFillSuggestions() {
    if (!netstockDoh || !hillsMaster) { toast("Upload both Netstock DOH and Hills Master first", "error"); return; }
    if (!ok) { lp(); return; }
    setFillLoading(true);
    try {
      // Fetch Whse Replenish from Acumatica for real Replenishment Class
      var whseRows = await fetchAcumatica("whse-replenish", null, cred.username, cred.password);
      // Build lookup: "inventoryID|warehouse" → replenishment class
      var replenClassLookup = {};
      whseRows.forEach(function(r) {
        var id = String(r.InventoryID || "").trim();
        var wh = String(r.Warehouse || "").trim();
        var cls = String(r.ReplenishmentClass || "").trim().toUpperCase();
        if (id && wh) replenClassLookup[id + "|" + wh] = cls;
      });

      var orderedIds = {};
      orderItems.forEach(function(it) { orderedIds[it.inventoryID] = true; });

      var candidates = netstockDoh.items.filter(function(ns) {
        if (ns.location !== warehouse) return false;
        if (orderedIds[ns.productCode]) return false;
        // Only stocked items: Acumatica Replenishment Class A, B, or C
        var key = ns.productCode + "|" + warehouse;
        var cls = replenClassLookup[key] || "";
        if (cls !== "A" && cls !== "B" && cls !== "C") return false;
        // Exclude pawTree items
        var desc = (ns.description || "").toLowerCase();
        if (desc.indexOf("pawtree") !== -1 || desc.indexOf("paw tree") !== -1) return false;
        return true;
      }).map(function(ns) {
        var hm = hmLookup[ns.productCode] || {};
        var key = ns.productCode + "|" + warehouse;
        var combined = ns.doh + ns.doo;
        return {
          productCode: ns.productCode,
          description: ns.description || hm.description || "",
          replenClass: replenClassLookup[key] || "",
          doh: ns.doh,
          doo: ns.doo,
          combined: combined,
          onHand: ns.onHand,
          onOrder: ns.onOrder,
          velocity: ns.velocity,
          netClass: ns.netClass,
          avgSales: ns.avgSales,
          palletWeight: hm.palletWeight || 0,
          unitsPerPallet: hm.unitsPerPallet || 0,
        };
      });
      candidates.sort(function(a, b) { return a.combined - b.combined; });
      // Initialize pallet counts with suggested values
      var initPals = {};
      candidates.forEach(function(c) {
        var daily = c.avgSales > 0 ? c.avgSales / 30 : 0;
        var needed = Math.max(0, (dohTarget * daily) - c.onHand - c.onOrder);
        var sug = (c.unitsPerPallet > 0 && daily > 0) ? Math.max(1, Math.ceil(needed / c.unitsPerPallet)) : 1;
        initPals[c.productCode] = sug;
      });
      setFillPals(initPals);
      setFillSuggestions(candidates);
      toast("Found " + candidates.length + " stocked items (A/B/C) for " + warehouse);
    } catch (err) {
      toast("Error: " + err.message, "error");
    }
    setFillLoading(false);
  }

  function addFillToOrder(f, pallets) {
    var pals = Math.max(1, parseInt(pallets) || 1);
    var hm = hmLookup[f.productCode] || {};
    var cpp = hm.unitsPerPallet || 0;
    var lpp = hm.palletWeight || 0;
    var orderQty = pals * (cpp || 1);
    var totalLbs = pals * lpp;
    var newItem = {
      inventoryID: f.productCode,
      description: f.description,
      caseNeed: orderQty,
      casesPerPallet: cpp,
      roundedPallets: pals,
      orderQty: orderQty,
      lbsPerPallet: lpp,
      totalLbs: totalLbs,
      qtyAvail: 0, onPO: 0, reorderPt: 0, maxQty: 0,
      inHillsMaster: !!hm.unitsPerPallet,
      isFill: true,
    };
    setOrderItems(orderItems.concat([newItem]));
    setFillAdded(fillAdded.concat([{ productCode: f.productCode, description: f.description, pallets: pals, orderQty: orderQty, totalLbs: totalLbs, _orig: f }]));
    if (fillSuggestions) {
      setFillSuggestions(fillSuggestions.filter(function(s) { return s.productCode !== f.productCode; }));
    }
    toast("Added " + f.productCode + " (" + pals + " pal) → " + totalLbs.toLocaleString(undefined, { maximumFractionDigits: 0 }) + " lbs");
  }

  function removeFillItem(productCode) {
    setOrderItems(orderItems.filter(function(it) { return it.inventoryID !== productCode; }));
    var removed = fillAdded.find(function(a) { return a.productCode === productCode; });
    setFillAdded(fillAdded.filter(function(a) { return a.productCode !== productCode; }));
    // Add it back to suggestions list
    if (removed && removed._orig && fillSuggestions) {
      var updated = fillSuggestions.concat([removed._orig]);
      updated.sort(function(a, b) { return a.combined - b.combined; });
      setFillSuggestions(updated);
    }
    toast("Removed " + productCode + " from order");
  }

  function updateFillPallets(productCode, newPals) {
    var pals = Math.max(1, parseInt(newPals) || 1);
    var hm = hmLookup[productCode] || {};
    var cpp = hm.unitsPerPallet || 0;
    var lpp = hm.palletWeight || 0;
    var orderQty = pals * (cpp || 1);
    var totalLbs = pals * lpp;
    // Update order items
    setOrderItems(orderItems.map(function(it) {
      if (it.inventoryID !== productCode) return it;
      return Object.assign({}, it, { roundedPallets: pals, orderQty: orderQty, caseNeed: orderQty, totalLbs: totalLbs });
    }));
    // Update fill added tracker
    setFillAdded(fillAdded.map(function(a) {
      if (a.productCode !== productCode) return a;
      return Object.assign({}, a, { pallets: pals, orderQty: orderQty, totalLbs: totalLbs });
    }));
    // If this fill item is already placed on a truck (incremental add), update
    // that assignment in place so its pallets/weight stay in sync without a
    // full re-optimize. (If it isn't on a truck yet, nothing to do here.)
    setTruckGroups(function(prev) {
      if (!prev) return prev;
      var found = false;
      var next = prev.map(function(tk) {
        if (tk.isError) return tk;
        if (!tk.assignments.some(function(a) { return a.inventoryID === productCode; })) return tk;
        found = true;
        var newAssign = tk.assignments.map(function(a) {
          if (a.inventoryID !== productCode) return a;
          return Object.assign({}, a, { pallets: pals, orderQty: orderQty, lbs: totalLbs });
        });
        var newLbs = newAssign.reduce(function(s, x) { return s + (x.lbs || 0); }, 0);
        return Object.assign({}, tk, { assignments: newAssign, totalLbs: newLbs, remaining: TARGET - newLbs, needsFill: newLbs < MIN_WEIGHT });
      });
      return found ? next : prev;
    });
  }

  // Summary stats
  var totalWeight = useMemo(function() { return orderItems.reduce(function(s, it) { return s + it.totalLbs; }, 0); }, [orderItems]);
  var totalPallets = useMemo(function() { return orderItems.reduce(function(s, it) { return s + it.roundedPallets; }, 0); }, [orderItems]);
  var missingHM = useMemo(function() { return orderItems.filter(function(it) { return !it.inHillsMaster; }).length; }, [orderItems]);

  var hasFillFlag = truckGroups && truckGroups.some(function(t) { return t.needsFill; });

  return <div>
    {/* HEADER CARD - Warehouse selector + Hills Master */}
    <div style={Object.assign({}, S.card, { display: "flex", gap: 24, alignItems: "flex-start", flexWrap: "wrap" })}>
      <div style={{ flex: 1, minWidth: 200 }}>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: 6 }}>Warehouse</div>
        <select value={warehouse} onChange={function(e) { setWarehouse(e.target.value); setOrderItems([]); setTruckGroups(null); setFillSuggestions(null); setFillAdded([]); setFillPals({}); setHillsDraftSent(false); setCpDraftSent(false); setEditingEmail(null); setStep("order"); }} style={Object.assign({}, S.sel, { width: "100%", maxWidth: 280 })}>
          {Object.keys(WH_META).map(function(code) { return <option key={code} value={code}>{code} ({WH_META[code].label})</option>; })}
        </select>
      </div>
      <div style={{ flex: 1, minWidth: 260 }}>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: 6 }}>Hills Master</div>
        {hmLoading ? <Spinner color={TOOL_COLOR} size={16} /> : hillsMaster ? <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={S.badge("success")}><IconCheck /> {hillsMaster.items.length} items loaded</span>
          <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>{hillsMaster.fileName || ""}</span>
          <button onClick={function() { fileRef.current && fileRef.current.click(); }} style={{ background: "transparent", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, padding: "4px 10px", fontSize: 11, cursor: "pointer", color: "var(--text-muted,#6B7280)" }}>Replace</button>
        </div> : <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <button onClick={function() { fileRef.current && fileRef.current.click(); }} style={S.btn("ghost")}><IconUpload /> Upload Hills Master XLSX</button>
          <span style={{ fontSize: 11, color: "#DC2626" }}>Required</span>
        </div>}
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" onChange={handleHillsUpload} style={{ display: "none" }} />
      </div>
      <div style={{ flex: 1, minWidth: 240 }}>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: 6 }}>Netstock DOH</div>
        <div
          onDragOver={function(e) { e.preventDefault(); if (!nsDragOver) setNsDragOver(true); }}
          onDragLeave={function(e) { e.preventDefault(); setNsDragOver(false); }}
          onDrop={function(e) { e.preventDefault(); setNsDragOver(false); var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) parseNetstockFile(f); }}
          style={{ border: (netstockDoh && !nsDragOver) ? "1.5px dashed transparent" : ("1.5px dashed " + (nsDragOver ? "#D97706" : "var(--border,#E5E7EB)")), background: nsDragOver ? "var(--tint-amber,#FFFBEB)" : "transparent", borderRadius: 8, padding: (netstockDoh && !nsDragOver) ? 0 : "10px 12px", transition: "border-color .12s, background .12s" }}
        >
        {netstockDoh ? <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={S.badge("success")}><IconCheck /> {netstockDoh.items.length} items</span>
          <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>{netstockDoh.fileName || ""}</span>
          <button onClick={function() { nsFileRef.current && nsFileRef.current.click(); }} style={{ background: "transparent", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, padding: "4px 10px", fontSize: 11, cursor: "pointer", color: "var(--text-muted,#6B7280)" }}>Replace</button>
        </div> : <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <button onClick={function() { nsFileRef.current && nsFileRef.current.click(); }} style={S.btn("ghost")}><IconUpload /> Upload DOH XLSX</button>
          <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>{nsDragOver ? "Drop file to upload" : "or drag & drop · Optional"}</span>
        </div>}
        <input ref={nsFileRef} type="file" accept=".xlsx,.xls,.csv" onChange={handleNetstockUpload} style={{ display: "none" }} />
        </div>
      </div>
      <div>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: 6 }}>{" "}</div>
        <button onClick={fetchReplen} disabled={replenLoading || !hillsMaster} style={Object.assign({}, S.btn(), { opacity: replenLoading || !hillsMaster ? 0.6 : 1 })}>
          {replenLoading ? <><Spinner color="#fff" size={14} /> Fetching...</> : <><IconRefresh /> Fetch Replenishment</>}
        </button>
      </div>
    </div>

    {/* STATS ROW */}
    {orderItems.length > 0 && <div style={{ display: "flex", gap: 14, marginBottom: 20, flexWrap: "wrap" }}>
      <div style={Object.assign({}, S.statCard, { background: TOOL_COLOR + "12", border: "1px solid " + TOOL_COLOR + "30" })}>
        <div style={{ fontSize: 22, fontWeight: 700, color: TOOL_COLOR }}>{orderItems.length}</div>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500 }}>Items</div>
      </div>
      <div style={Object.assign({}, S.statCard, { background: "#3B82F612", border: "1px solid #3B82F630" })}>
        <div style={{ fontSize: 22, fontWeight: 700, color: "#3B82F6" }}>{totalPallets}</div>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500 }}>Total Pallets</div>
      </div>
      <div style={Object.assign({}, S.statCard, { background: "#05966912", border: "1px solid #05966930" })}>
        <div style={{ fontSize: 22, fontWeight: 700, color: "#059669" }}>{totalWeight.toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs</div>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500 }}>Total Weight</div>
      </div>
      <div style={Object.assign({}, S.statCard, { background: "#7C3AED12", border: "1px solid #7C3AED30" })}>
        <div style={{ fontSize: 22, fontWeight: 700, color: "#7C3AED" }}>{Math.ceil(totalWeight / TARGET)}</div>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500 }}>Est. Trucks</div>
      </div>
      {missingHM > 0 && <div style={Object.assign({}, S.statCard, { background: "#DC262612", border: "1px solid #DC262630" })}>
        <div style={{ fontSize: 22, fontWeight: 700, color: "#DC2626" }}>{missingHM}</div>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500 }}>Missing from Hills Master</div>
      </div>}
    </div>}

    {/* TAB PILLS */}
    {orderItems.length > 0 && <div style={{ display: "flex", gap: 6, marginBottom: 16 }}>
      <button onClick={function() { setStep("order"); }} style={S.pill(step === "order", TOOL_COLOR)}>Order Table</button>
      <button onClick={function() { if (fillAdded.length > 0 && truckGroups) { addFillToTrucks(); } else if (fillAdded.length > 0) { optimizeTrucks(); } else if (truckGroups) { setStep("trucks"); } else { toast("Run Optimize Trucks first", "info"); } }} style={S.pill(step === "trucks", "#059669")}>Truck Assignments{truckGroups ? " (" + truckGroups.filter(function(t) { return !t.isError; }).length + ")" : ""}</button>
      <button onClick={function() { setStep("fill"); }} style={S.pill(step === "fill", "#7C3AED")}>Fill Suggestions</button>
      <button onClick={function() { setStep("email"); }} style={S.pill(step === "email", "#3B82F6")}>Email</button>
    </div>}

    {/* ORDER TABLE */}
    {step === "order" && orderItems.length > 0 && <div style={S.card}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
        <span style={{ fontWeight: 600, color: "var(--text-2,#374151)" }}>Order Table — {warehouse}</span>
        <button onClick={optimizeTrucks} style={S.btn()}><IconBox /> Optimize Trucks</button>
      </div>
      <div style={{ overflow: "auto", borderRadius: 10, border: "1px solid var(--border,#E5E7EB)" }}>
        <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, minWidth: 900 }}>
          <thead><tr>
            {["Inventory ID", "Description", "Order Qty", "Case Need", "Pallets", "Total Lbs", "Lbs/Pallet", "Cases/Pallet", ""].map(function(h) {
              var sortable = h === "Order Qty" || h === "Pallets" || h === "Total Lbs";
              var isSorted = orderSort && orderSort.col === h;
              var align = (h === "Inventory ID" || h === "Description" || h === "") ? "left" : "center";
              return <th key={h} onClick={sortable ? function() { setOrderSort(!isSorted ? { col: h, dir: "desc" } : orderSort.dir === "desc" ? { col: h, dir: "asc" } : null); } : undefined} style={Object.assign({}, S.th, { textAlign: align, cursor: sortable ? "pointer" : "default", userSelect: "none" }, h === "Order Qty" ? { background: "var(--tint-green,#F0FDF4)", color: "#059669" } : {})}>{h}{isSorted ? (orderSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>;
            })}
          </tr></thead>
          <tbody>{(function() {
            var sorted = orderItems.slice();
            if (orderSort) {
              var key = orderSort.col === "Order Qty" ? "orderQty" : orderSort.col === "Pallets" ? "roundedPallets" : orderSort.col === "Total Lbs" ? "totalLbs" : null;
              if (key) sorted.sort(function(a, b) { return orderSort.dir === "desc" ? (b[key] || 0) - (a[key] || 0) : (a[key] || 0) - (b[key] || 0); });
            }
            return sorted;
          })().map(function(it, i) {
            var origIdx = orderItems.indexOf(it);
            var rowBg = !it.inHillsMaster ? "var(--tint-red,#FEF2F2)" : i % 2 === 0 ? "var(--panel,#fff)" : "var(--panel-2,#FAFAFA)";
            return <tr key={it.inventoryID + "-" + i}>
              <td style={Object.assign({}, S.td, { background: rowBg, fontFamily: "monospace", fontSize: 12, fontWeight: 600 })}>{it.inventoryID}</td>
              <td style={Object.assign({}, S.td, { background: rowBg, maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" })} title={it.description}>{it.description}</td>
              <td style={Object.assign({}, S.td, { background: rowBg, textAlign: "center", fontSize: 15, fontWeight: 700, color: "#059669" })}>{it.orderQty}</td>
              <td style={Object.assign({}, S.td, { background: rowBg, textAlign: "center", width: 90 })}>
                <input type="number" min="0" value={it.caseNeed} onChange={function(e) { updateCaseNeed(origIdx, e.target.value); }} style={Object.assign({}, S.inp, { width: 70, textAlign: "right", padding: "4px 8px", color: "var(--text-faint,#9CA3AF)" })} />
              </td>
              <td style={Object.assign({}, S.td, { background: rowBg, textAlign: "center", fontWeight: 600 })}><input type="number" min="0" value={it.roundedPallets} onChange={function(e) { updatePallets(origIdx, e.target.value); }} style={{ width: 52, padding: "4px 6px", textAlign: "center", border: "1px solid #D1D5DB", borderRadius: 5, fontSize: 13, fontWeight: 600, fontFamily: "inherit" }} /></td>
              <td style={Object.assign({}, S.td, { background: rowBg, textAlign: "center", fontWeight: 600, color: it.totalLbs > TARGET ? "#DC2626" : "var(--text-2,#374151)" })}>{it.totalLbs ? it.totalLbs.toLocaleString(undefined, { maximumFractionDigits: 1 }) : "—"}</td>
              <td style={Object.assign({}, S.td, { background: rowBg, textAlign: "center", color: "var(--text-faint,#9CA3AF)" })}>{it.lbsPerPallet ? it.lbsPerPallet.toLocaleString(undefined, { maximumFractionDigits: 1 }) : "—"}</td>
              <td style={Object.assign({}, S.td, { background: rowBg, textAlign: "center", color: "var(--text-faint,#9CA3AF)" })}>{it.casesPerPallet || "—"}</td>
              <td style={Object.assign({}, S.td, { background: rowBg, width: 40 })}>
                <button onClick={function(e) { removeItem(e, origIdx); }} style={{ background: "transparent", border: "none", cursor: "pointer", color: "#DC2626", fontSize: 14 }}>{"✕"}</button>
              </td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </div>}

    {/* TRUCK ASSIGNMENTS */}
    {step === "trucks" && truckGroups && <div>
      <div style={Object.assign({}, S.card, { display: "flex", justifyContent: "space-between", alignItems: "center" })}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span style={{ fontWeight: 600, color: "var(--text-2,#374151)" }}>Truck Assignments</span>
          <select value={highlightTruck} onChange={function(e) { setHighlightTruck(e.target.value); }} style={Object.assign({}, S.sel, { padding: "6px 12px", fontSize: 12 })}>
            <option value="all">Show All</option>
            {truckGroups.filter(function(t) { return !t.isError; }).map(function(t) { return <option key={t.label} value={t.label}>{t.label}</option>; })}
          </select>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={function() { setStep("order"); setTruckGroups(null); setFillAdded([]); }} title="Go back to the Order Table. Clears the current truck layout and any pending fills — the next Optimize Trucks rebuilds everything from scratch." style={S.btn("ghost")}><IconRefresh /> Re-edit Order</button>
          <button onClick={exportAllCSVs} style={S.btn()}><IconDL /> Export All CSVs</button>
          <button onClick={function() { setAcuConfirm(true); }} disabled={acuLoading} style={Object.assign({}, S.btn(), { background: acuLoading ? "#9CA3AF" : "#1E40AF", borderColor: acuLoading ? "#9CA3AF" : "#1E40AF" })}>
            {acuLoading ? <><Spinner /> Creating POs...</> : <>{"→"} Create POs in Acumatica</>}
          </button>
        </div>
      </div>

      {/* ─── Acumatica confirmation modal ─── */}
      {acuConfirm && <div onClick={function() { setAcuConfirm(false); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
        <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#fff)", borderRadius: 12, padding: 24, maxWidth: 480, width: "90%", boxShadow: "0 20px 50px rgba(0,0,0,0.3)" }}>
          <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 12 }}>Create POs in Acumatica?</div>
          <div style={{ fontSize: 14, color: "var(--text-2,#4B5563)", marginBottom: 8 }}>
            This will create <b>{truckGroups ? truckGroups.filter(function(t) { return !t.isError; }).length : 0} purchase order(s)</b> in Acumatica for vendor <b>Hill's (VID0024)</b> at warehouse <b>{warehouse}</b>.
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)", background: "var(--tint-amber,#FEF3C7)", border: "1px solid #FCD34D", borderRadius: 8, padding: "10px 12px", marginBottom: 16 }}>
            All POs will be created with status <b>On Hold</b>. They will not release, print, or email Hill's until you manually click <b>Remove Hold</b> in Acumatica.
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button onClick={function() { setAcuConfirm(false); }} style={S.btn("ghost")}>Cancel</button>
            <button onClick={createPOsInAcumatica} style={Object.assign({}, S.btn(), { background: "#1E40AF", borderColor: "#1E40AF" })}>Yes, Create POs</button>
          </div>
        </div>
      </div>}

      {/* ─── Acumatica results modal ─── */}
      {acuResult && <div onClick={function() { setAcuResult(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
        <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#fff)", borderRadius: 12, padding: 24, maxWidth: 600, width: "90%", maxHeight: "80vh", overflow: "auto", boxShadow: "0 20px 50px rgba(0,0,0,0.3)" }}>
          <div style={{ fontSize: 18, fontWeight: 600, color: acuResult.ok ? "#059669" : "#DC2626", marginBottom: 12 }}>
            {acuResult.ok ? "All POs created" : "Stopped on failure"}
          </div>
          {acuResult.succeeded && acuResult.succeeded.length > 0 && <div style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 13, color: "var(--text-2,#374151)", fontWeight: 600, marginBottom: 8 }}>Created in Acumatica ({acuResult.succeeded.length}):</div>
            <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 13 }}>
              <thead><tr>
                <th style={Object.assign({}, S.th, { textAlign: "left" })}>Truck</th>
                <th style={Object.assign({}, S.th, { textAlign: "left" })}>PO Number</th>
                <th style={Object.assign({}, S.th, { textAlign: "right" })}>Lines</th>
                <th style={Object.assign({}, S.th, { textAlign: "right" })}>Total</th>
              </tr></thead>
              <tbody>{acuResult.succeeded.map(function(s) {
                return <tr key={s.orderNbr}>
                  <td style={S.td}>{s.truckLabel}</td>
                  <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontWeight: 600 })}>{s.orderNbr}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right" })}>{s.lineCount}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right" })}>${(s.orderTotal || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                </tr>;
              })}</tbody>
            </table>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginTop: 8 }}>All POs are <b>On Hold</b>. Review in Acumatica before removing hold.</div>
          </div>}
          {acuResult.failure && <div style={{ background: "var(--tint-red,#FEE2E2)", border: "1px solid #FCA5A5", borderRadius: 8, padding: 12, marginBottom: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--err-text,#991B1B)", marginBottom: 4 }}>
              Failed on: {acuResult.failure.truckLabel} ({acuResult.failure.stage})
            </div>
            {acuResult.failure.partialPO && <div style={{ fontSize: 12, color: "var(--err-text,#991B1B)", marginBottom: 4 }}>
              Partial PO created: <b>{acuResult.failure.partialPO.orderNbr}</b> — {acuResult.failure.partialPO.note}
            </div>}
            {acuResult.failure.errorDetails && acuResult.failure.errorDetails.length > 0 && <div style={{ fontSize: 12, color: "var(--err-text,#991B1B)", marginTop: 6 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>What Acumatica reported:</div>
              {acuResult.failure.errorDetails.map(function(e, ei) {
                var label;
                if (e.scope === "line") {
                  label = "Line " + (e.lineIndex + 1) + (e.inventoryID ? " (item " + e.inventoryID + ")" : "") + " — " + e.field;
                } else if (e.scope === "header") {
                  label = "Header field " + e.field;
                } else {
                  label = "Acumatica";
                }
                return <div key={ei} style={{ background: "#FFF", borderLeft: "3px solid " + (e.scope === "header" ? "#B91C1C" : e.scope === "line" ? "#D97706" : "#6B7280"), padding: "6px 10px", marginBottom: 4, borderRadius: 4 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-2,#374151)", marginBottom: 2 }}>{label}</div>
                  <div style={{ fontSize: 12, color: "var(--text,#1F2937)" }}>{e.message}</div>
                  {e.value !== undefined && e.value !== null && e.value !== "" && <div style={{ fontSize: 10, fontFamily: "monospace", color: "var(--text-muted,#6B7280)", marginTop: 2 }}>value sent: {String(e.value)}</div>}
                </div>;
              })}
            </div>}
            {acuResult.failure.rawBody && <details style={{ fontSize: 11, marginTop: 8 }}>
              <summary style={{ cursor: "pointer", color: "var(--text-muted,#6B7280)" }}>Show technical details</summary>
              <pre style={{ background: "#FFF", padding: 8, borderRadius: 4, overflow: "auto", maxHeight: 200, marginTop: 4 }}>{acuResult.failure.rawBody}</pre>
            </details>}
          </div>}
          {acuResult.error && <div style={{ background: "var(--tint-red,#FEE2E2)", border: "1px solid #FCA5A5", borderRadius: 8, padding: 12, marginBottom: 12, fontSize: 13, color: "var(--err-text,#991B1B)" }}>
            {acuResult.error}
          </div>}
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            {acuResult.ok
              ? <button onClick={function() { setAcuResult(null); setStep("email"); }} style={Object.assign({}, S.btn(), { background: "#2563EB", borderColor: "#2563EB", color: "#fff" })}>Next step {"→"}</button>
              : <button onClick={function() { setAcuResult(null); }} style={S.btn()}>Done</button>}
          </div>
        </div>
      </div>}

      {/* TRUCK SUMMARY TABLE */}
      <div style={Object.assign({}, S.card, { marginTop: 0 })}>
        <div style={{ overflow: "auto", borderRadius: 10, border: "1px solid var(--border,#E5E7EB)" }}>
          <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0 }}>
            <thead><tr>
              <th style={Object.assign({}, S.th, { background: "#374151", color: "#fff" })}>Truck #</th>
              <th style={Object.assign({}, S.th, { background: "#374151", color: "#fff" })}>Items</th>
              <th style={Object.assign({}, S.th, { background: "#374151", color: "#fff" })}>Total Weight</th>
              <th style={Object.assign({}, S.th, { background: "#374151", color: "#fff" })}>Remaining Space</th>
              <th style={Object.assign({}, S.th, { background: "#374151", color: "#fff", width: 90 })}>Export</th>
            </tr></thead>
            <tbody>{truckGroups.filter(function(t) { return !t.isError; }).map(function(t, ti) {
              return <tr key={t.label}>
                <td style={Object.assign({}, S.td, { fontWeight: 600 })}><Dot color={t.color} />{" "}{t.label}</td>
                <td style={S.td}>{t.assignments.length}</td>
                <td style={Object.assign({}, S.td, { fontWeight: 600 })}>{t.totalLbs.toLocaleString(undefined, { maximumFractionDigits: 1 })} lbs</td>
                <td style={S.td}>{t.needsFill ? <span style={Object.assign({}, S.badge("warning"))}>{"🚩"} FILL MORE ({t.remaining.toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs remaining)</span> : <span style={{ color: "#059669" }}>{t.remaining.toLocaleString(undefined, { maximumFractionDigits: 1 })} lbs</span>}</td>
                <td style={S.td}><button onClick={function() { exportTruckCSV(t); }} style={Object.assign({}, S.btn("ghost"), { padding: "4px 10px", fontSize: 11 })}><IconDL /> CSV</button></td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </div>

      {/* DETAILED ITEM LIST BY TRUCK */}
      {truckGroups.filter(function(t) { return !t.isError && (highlightTruck === "all" || highlightTruck === t.label); }).map(function(t) {
        return <div key={t.label} style={Object.assign({}, S.card, { borderLeft: "4px solid " + t.color })}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <span style={{ fontWeight: 600, color: "var(--text-2,#374151)" }}>{t.label} — {t.totalLbs.toLocaleString(undefined, { maximumFractionDigits: 1 })} lbs</span>
            {t.needsFill && <span style={S.badge("warning")}>Needs Fill</span>}
          </div>
          <div style={{ overflow: "auto", borderRadius: 8, border: "1px solid var(--border,#E5E7EB)" }}>
            <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0 }}>
              <thead><tr>
                <th style={S.th}>Inventory ID</th>
                <th style={S.th}>Description</th>
                <th style={Object.assign({}, S.th, { textAlign: "right" })}>Order Qty</th>
                <th style={Object.assign({}, S.th, { textAlign: "right" })}>Pallets</th>
                <th style={Object.assign({}, S.th, { textAlign: "right" })}>Weight</th>
                <th style={Object.assign({}, S.th, { width: 40 })}></th>
              </tr></thead>
              <tbody>{t.assignments.map(function(a, ai) {
                return <tr key={ai} style={{ background: t.color + "30" }}>
                  <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 12, fontWeight: 600 })}>{a.inventoryID}{a.isFill ? <span style={{ marginLeft: 6, padding: "1px 6px", borderRadius: 999, fontSize: 9, fontWeight: 700, fontFamily: "system-ui, -apple-system, sans-serif", letterSpacing: "0.3px", color: "#fff", background: "#7C3AED", verticalAlign: "middle" }}>FILL</span> : null}</td>
                  <td style={Object.assign({}, S.td, { maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" })} title={a.description}>{a.description}{a.isSplit ? <span style={Object.assign({}, S.badge("purple"), { marginLeft: 6, fontSize: 10 })}>SPLIT</span> : ""}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right" })}>{a.orderQty}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right" })}>
                    <input type="number" min="0" value={a.pallets} onChange={function(e) { setAssignmentPallets(t.label, a.inventoryID, e.target.value); }} style={{ width: 54, padding: "4px 6px", textAlign: "right", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, fontSize: 13, fontFamily: "inherit" }} />
                  </td>
                  <td style={Object.assign({}, S.td, { textAlign: "right", fontWeight: 600 })}>{a.lbs ? a.lbs.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " lbs" : "—"}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "center", padding: "min(8px,var(--row-y,99px)) 4px" })}><button onClick={function(e) { var id = a.inventoryID; var doRemove = function() { setOrderItems(orderItems.filter(function(it) { return it.inventoryID !== id; })); var updated = truckGroups.map(function(tk) { if (tk.isError) return tk; var newAssign = tk.assignments.filter(function(x) { return x.inventoryID !== id; }); var newLbs = newAssign.reduce(function(s, x) { return s + (x.lbs || 0); }, 0); return Object.assign({}, tk, { assignments: newAssign, totalLbs: newLbs, remaining: TARGET - newLbs, needsFill: newLbs < MIN_WEIGHT }); }).filter(function(tk) { return tk.isError || tk.assignments.length > 0; }); setTruckGroups(updated); toast("Removed " + id); }; var row = closestRow(e); var srcItem = orderItems.find(function(it) { return it.inventoryID === id; }); if (srcItem && !srcItem.isFill) { setConfirmRemove({ id: id, action: function() { slideRemove(row ? [row] : [], function() { doRemove(); setConfirmRemove(null); }); } }); return; } collapseThenRemove(e, doRemove); }} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-faint,#D1D5DB)", fontSize: 14, padding: 2, borderRadius: 4, display: "flex", alignItems: "center", justifyContent: "center" }} title="Remove from order">{"✕"}</button></td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        </div>;
      })}
    </div>}

    {/* FILL SUGGESTIONS - SPLIT LAYOUT */}
    {step === "fill" && <div>
      <div style={Object.assign({}, S.card, { display: "flex", gap: 16, alignItems: "center", flexWrap: "wrap" })}>
        <span style={{ fontWeight: 600, color: "var(--text-2,#374151)" }}>Fill Suggestions — {warehouse}</span>
        {netstockDoh ? <span style={S.badge("success")}><IconCheck /> {netstockDoh.items.length} items ({netstockDoh.fileName})</span> : <span style={{ fontSize: 12, color: "#DC2626" }}>Upload Netstock DOH above to build suggestions</span>}
        {netstockDoh && <button onClick={buildFillSuggestions} disabled={fillLoading} style={Object.assign({}, S.btn(), { opacity: fillLoading ? 0.6 : 1 })}>{fillLoading ? <><Spinner color="#fff" size={14} /> Loading...</> : <><IconFilter /> Build Suggestions</>}</button>}
      </div>
      {fillSuggestions && (fillSuggestions.length > 0 || fillAdded.length > 0) && <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
        {/* LEFT - Suggestions table */}
        <div style={Object.assign({}, S.card, { marginTop: 0, flex: 1, minWidth: 0 })}>
          {fillSuggestions.length > 0 ? <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)" }}>{fillSuggestions.length} items {fillSort ? "• sorted by " + fillSort.col + (fillSort.dir === "desc" ? " ▾" : " ▴") : "sorted by DOH+DOO"}</div>
          </div>
          <div style={{ overflow: "auto", borderRadius: 10, border: "1px solid var(--border,#E5E7EB)", maxHeight: 600 }}>
            <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0 }}>
              <thead><tr>
                {["Inv ID", "Description", "R", "On Hand", "Days/Pal", "DOH+DOO", "+Days", "= New DOH", "Pallets", "Order Qty", "Total Lbs", ""].map(function(h) {
                  var align = (h === "Inv ID" || h === "Description") ? "left" : "center";
                  if (h === "On Hand" || h === "Days/Pal" || h === "Order Qty" || h === "Total Lbs") align = "right";
                  var sortable = h !== "";
                  var isSorted = fillSort && fillSort.col === h;
                  return <th key={h} onClick={sortable ? function() { setFillSort(!isSorted ? { col: h, dir: "desc" } : fillSort.dir === "desc" ? { col: h, dir: "asc" } : null); } : undefined} style={Object.assign({}, S.th, { padding: "min(8px,var(--row-y,99px)) 6px", fontSize: 10, textAlign: align, cursor: sortable ? "pointer" : "default", userSelect: "none" }, h === "+Days" ? { color: "#A78BFA" } : {}, h === "= New DOH" ? { color: "#7C3AED", background: "var(--tint-purple,#F5F3FF)" } : {}, (h === "Pallets" || h === "Order Qty" || h === "Total Lbs" || h === "") ? { background: "var(--tint-green,#F0FDF4)" } : {})}>{h}{isSorted ? (fillSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>;
                })}
              </tr></thead>
              <tbody>{sortedFillList().slice(0, 150).map(function(f, fi, arr) {
                var urgBg = f.combined === 0 ? "var(--tint-red,#FEF2F2)" : f.combined <= 14 ? "var(--tint-amber,#FFF7ED)" : f.combined <= 30 ? "var(--tint-amber,#FFFBEB)" : "#FFFFFF";
                var urgCol = f.combined === 0 ? "#DC2626" : f.combined <= 14 ? "#EA580C" : f.combined <= 30 ? "#CA8A04" : "#16A34A";
                var c = fillCalc(f);
                var dailySales = c.dailySales;
                var sugPals = c.sugPals;
                var curPals = c.curPals;
                var rowLbs = c.rowLbs;
                var addDays = c.addDays;
                var newDoh = c.newDoh;
                return <tr key={fi} style={{ background: urgBg }}>
                  <td onClick={function() { navigator.clipboard.writeText(f.productCode); toast("Copied: " + f.productCode); }} style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, fontWeight: 600, padding: "min(6px,var(--row-y,99px)) 6px", cursor: "pointer", whiteSpace: "nowrap" })} title="Click to copy">{f.productCode}</td>
                  <td style={Object.assign({}, S.td, { maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11 })} title={f.description}>{f.description}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "center", fontWeight: 700, padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11 })}>{f.replenClass}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right", padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11 })}>{f.onHand}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right", padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11, color: "var(--text-faint,#9CA3AF)" })}>{(dailySales > 0 && f.unitsPerPallet > 0) ? Math.round(f.unitsPerPallet / dailySales) : "—"}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "center", fontWeight: 700, color: urgCol, padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11 })}>{f.combined}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "center", padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11, fontWeight: 600, color: "#A78BFA" })}>{addDays == null ? "—" : "+" + addDays}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "center", padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11, fontWeight: 700, color: "#7C3AED", background: "var(--tint-purple,#F5F3FF)" })}>{newDoh == null ? "—" : newDoh}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "center", width: 44, padding: "4px 2px" })}><input type="number" min="1" value={curPals} onChange={function(e) { var u = Object.assign({}, fillPals); u[f.productCode] = Math.max(1, parseInt(e.target.value) || 1); setFillPals(u); }} style={Object.assign({}, S.inp, { width: 38, textAlign: "center", padding: "2px 2px", fontSize: 11 })} /></td>
                  <td style={Object.assign({}, S.td, { textAlign: "right", padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 12, fontWeight: 700, color: "#059669" })}>{f.unitsPerPallet > 0 ? (curPals * f.unitsPerPallet) : "—"}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right", padding: "min(6px,var(--row-y,99px)) 6px", fontSize: 11, fontWeight: 600 })}>{rowLbs > 0 ? rowLbs.toLocaleString(undefined, { maximumFractionDigits: 0 }) : "—"}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "center", width: 36, padding: "4px 2px" })}><button onClick={function() { addFillToOrder(f, fillPals[f.productCode] || sugPals || 1); }} style={{ background: "#059669", color: "#fff", border: "none", borderRadius: 6, padding: "3px 7px", fontSize: 11, fontWeight: 600, cursor: "pointer" }}>+</button></td>
                </tr>;
              })}</tbody>
            </table>
          </div>
          </> : <div style={{ padding: "48px 24px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 13 }}>All suggestions added {"—"} review or remove items in the panel on the right.</div>}
        </div>

        {/* RIGHT - Sticky order panel */}
        <div style={{ width: 240, flexShrink: 0, position: "sticky", top: 16 }}>
          {/* Truck status */}
          {truckGroups && function() {
            var trucks = truckGroups.filter(function(t) { return !t.isError; });
            // Show the truck with the MOST remaining space — that's the one worth
            // topping off. (The old logic showed the first truck under 35k lbs,
            // else the last truck; when every truck is already near-full nothing is
            // flagged, so it fell back to the last truck even if an earlier truck
            // had far more room — e.g. picking Truck 4 with 59 lbs over Truck 3
            // with 606 lbs.) Ties keep the earlier truck.
            var currentTruck = null;
            trucks.forEach(function(t) {
              var rem = TARGET - t.totalLbs;
              if (!currentTruck || rem > (TARGET - currentTruck.totalLbs)) currentTruck = t;
            });
            if (!currentTruck) return null;
            var addedLbs = fillAdded.reduce(function(s, a) { return s + a.totalLbs; }, 0);
            var liveLbs = currentTruck.totalLbs + addedLbs;
            var pct = Math.min(100, (liveLbs / TARGET) * 100);
            var remaining = TARGET - liveLbs;
            var barColor = remaining > 7500 ? "#F59E0B" : remaining > 0 ? "#059669" : "#DC2626";
            return <div style={Object.assign({}, S.card, { marginTop: 0, marginBottom: 12 })}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-2,#374151)" }}>{currentTruck.label}</div>
                <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>{trucks.length} truck{trucks.length > 1 ? "s" : ""} total</div>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--text-2,#374151)", marginBottom: 4 }}>
                <span style={{ fontWeight: 500 }}>{liveLbs.toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs</span>
                <span style={{ color: "var(--text-faint,#9CA3AF)" }}>/ {TARGET.toLocaleString()} lbs</span>
              </div>
              <div style={{ height: 10, background: "var(--chip,#F3F4F6)", borderRadius: 5, overflow: "hidden", marginBottom: 6 }}><div style={{ height: "100%", width: pct + "%", background: barColor, borderRadius: 5, transition: "width 0.3s" }} /></div>
              {remaining > 0 && <div style={{ fontSize: 11, color: remaining > 7500 ? "#D97706" : "#059669", fontWeight: 500 }}>{remaining.toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs remaining</div>}
              {remaining <= 0 && <div style={{ fontSize: 11, color: "#DC2626", fontWeight: 500 }}>{Math.abs(remaining).toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs over capacity</div>}
              <button onClick={function() { if (fillAdded.length > 0) { addFillToTrucks(); } else { optimizeTrucks(); } }} title={fillAdded.length > 0 ? "Adds your chosen fill items into the current trucks (fills leftover space first, opens a new truck only if needed) — existing assignments stay put" : "Rebuilds all trucks from scratch using the optimizer"} style={Object.assign({}, S.btn(), { width: "100%", justifyContent: "center", marginTop: 8, fontSize: 12, padding: "8px 12px" })}><IconBox /> {fillAdded.length > 0 ? "Add fill to trucks" : "Re-optimize"}</button>
            </div>;
          }()}

          {!truckGroups && <div style={Object.assign({}, S.card, { marginTop: 0, marginBottom: 12, textAlign: "center", padding: 16 })}>
            <div style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)", marginBottom: 8 }}>{orderItems.length} items, {totalWeight.toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs total</div>
            <button onClick={optimizeTrucks} style={Object.assign({}, S.btn(), { width: "100%", justifyContent: "center", fontSize: 12, padding: "8px 12px" })}><IconBox /> Optimize Trucks</button>
          </div>}

          {/* Fill items added */}
          <div style={Object.assign({}, S.card, { marginTop: 0 })}>
            <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: 8 }}>Added from Fill ({fillAdded.length})</div>
            {fillAdded.length === 0 && <div style={{ fontSize: 12, color: "var(--text-faint,#D1D5DB)", textAlign: "center", padding: "12px 0" }}>No fill items added yet</div>}
            {fillAdded.map(function(a) {
              return <div key={a.productCode} data-row="1" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0", borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-2,#374151)" }}>{a.productCode}</div>
                  <div style={{ fontSize: 10, color: "var(--text-faint,#9CA3AF)" }}>{a.orderQty} qty {"·"} {a.totalLbs.toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs</div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                  <button onClick={function() { updateFillPallets(a.productCode, a.pallets - 1); }} disabled={a.pallets <= 1} style={{ background: "var(--chip,#F3F4F6)", border: "none", borderRadius: 4, width: 20, height: 20, fontSize: 13, fontWeight: 700, cursor: a.pallets <= 1 ? "default" : "pointer", color: a.pallets <= 1 ? "var(--text-faint,#D1D5DB)" : "var(--text-2,#374151)", display: "flex", alignItems: "center", justifyContent: "center" }}>{"−"}</button>
                  <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-2,#374151)", minWidth: 18, textAlign: "center" }}>{a.pallets}</span>
                  <button onClick={function() { updateFillPallets(a.productCode, a.pallets + 1); }} style={{ background: "var(--chip,#F3F4F6)", border: "none", borderRadius: 4, width: 20, height: 20, fontSize: 13, fontWeight: 700, cursor: "pointer", color: "var(--text-2,#374151)", display: "flex", alignItems: "center", justifyContent: "center" }}>+</button>
                  <button onClick={function(e) { collapseThenRemove(e, function() { removeFillItem(a.productCode); }); }} style={{ background: "transparent", border: "none", cursor: "pointer", color: "#DC2626", fontSize: 13, padding: "2px 4px", marginLeft: 4 }}>{"✕"}</button>
                </div>
              </div>;
            })}
            {fillAdded.length > 0 && <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border,#E5E7EB)", display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 600 }}>
              <span style={{ color: "var(--text-muted,#6B7280)" }}>Fill weight:</span>
              <span style={{ color: "#059669" }}>+{fillAdded.reduce(function(s, a) { return s + a.totalLbs; }, 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} lbs</span>
            </div>}
          </div>
        </div>
      </div>}
      {fillSuggestions && fillSuggestions.length === 0 && <div style={Object.assign({}, S.card, { textAlign: "center", padding: 40, color: "var(--text-faint,#9CA3AF)" })}>No fill candidates found for {warehouse}.</div>}
    </div>}

    {/* EMAIL DRAFTS */}
    {step === "email" && <div>
      {(function() {
        var whMeta = WH_META[warehouse] || { shortCode: warehouse, cpTo: "jcanter@centralpet.com, jspengler@central.com, hd-purchaseorders@vetcove.com" };
        var whShort = whMeta.shortCode;
        var now = new Date();
        var dateStr = (now.getMonth() + 1) + "." + ("0" + now.getDate()).slice(-2) + "." + now.getFullYear();
        var subject = dateStr + " Weekly Replenishment - Vetcove " + whShort;
        var defaultHillsTo = DEFAULT_HILLS_TO;
        var whOverrides = emailOverrides[warehouse] || {};
        var hillsTo = whOverrides.hillsTo != null ? whOverrides.hillsTo : defaultHillsTo;
        var hillsCc = whOverrides.hillsCc != null ? whOverrides.hillsCc : "";
        var cpTo = whOverrides.cpTo != null ? whOverrides.cpTo : whMeta.cpTo;
        var cpCc = whOverrides.cpCc != null ? whOverrides.cpCc : "";
        function saveEmailOverride(field, value) {
          var updated = Object.assign({}, emailOverrides);
          updated[warehouse] = Object.assign({}, updated[warehouse] || {}, {});
          updated[warehouse][field] = value;
          setEmailOverrides(updated);
          kvPost("truckloader-email-overrides", updated).catch(function() {});
        }
        // PHIL-* warehouses are Phillips; everything else is Central Pet. This label
        // drives the section title, button, toast, and default greeting.
        var isPhil = (warehouse || "").indexOf("PHIL") === 0;
        var cpVendorLabel = isPhil ? "Phillips" : "Central Pet";
        // Email bodies are editable per warehouse. Stored as plain text in overrides;
        // converted to simple HTML paragraphs on send. Defaults below if no override.
        var defaultHillsBodyText = "Hi, please find attached our weekly replenishment order. Please include the Purchase Order # on our packing list.\n\nWe look forward to confirmation of receipt. Let us know if you have any questions.\n\nThanks,";
        var defaultCpBodyText = "Hi " + cpVendorLabel + " team,\n\nI've just placed this week's replenishment POs with Hill's. Attaching here to create in your systems. Hill's hasn't set delivery appointments yet.\n\nThanks,";
        var hillsBodyText = whOverrides.hillsBody != null ? whOverrides.hillsBody : defaultHillsBodyText;
        var cpBodyText = whOverrides.cpBody != null ? whOverrides.cpBody : defaultCpBodyText;
        function textToHtml(t) { return (t || "").split(/\n\n+/).map(function(p) { return "<p>" + p.replace(/\n/g, "<br>") + "</p>"; }).join(""); }
        var hillsBody = textToHtml(hillsBodyText);
        var cpBody = textToHtml(cpBodyText);

        async function createDraft(type) {
          if (!gmail || !gmail.token) { toast("Connect Gmail first (bottom-left)", "error"); return; }
          try {
            var payload = type === "hills"
              ? { to: hillsTo, cc: hillsCc, subject: subject, htmlBody: hillsBody, attachments: [] }
              : { to: cpTo, cc: cpCc, subject: subject, htmlBody: cpBody, attachments: [] };
            var result = await postGmailDrafts([payload], gmail.token);
            if (result.failed > 0) throw new Error("Draft creation failed");
            if (type === "hills") setHillsDraftSent(true); else setCpDraftSent(true);
            toast((type === "hills" ? "Hill's" : cpVendorLabel) + " draft created!");
          } catch (err) { toast("Gmail error: " + err.message, "error"); }
        }

        return <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={Object.assign({}, S.card, { borderLeft: "4px solid " + TOOL_COLOR })}>
            <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: 12 }}>{warehouse}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", marginBottom: 4 }}><strong>Subject:</strong> {subject}</div>
          </div>

          {/* Hill's Draft */}
          <div style={S.card}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12, gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 8 }}>Hill{"'"}s Pet Nutrition</div>

                {/* To row */}
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 6 }}>
                  <span style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", fontWeight: 600, minWidth: 26, paddingTop: 1 }}>To:</span>
                  <div style={{ flex: 1, minWidth: 0 }}>{editingEmail === "hills" ? <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <textarea value={emailEditValue} onChange={function(e) { setEmailEditValue(e.target.value); }} autoFocus onKeyDown={function(e) { if (e.key === "Escape") setEditingEmail(null); }} placeholder="recipient1@example.com, recipient2@example.com" rows={2} style={Object.assign({}, S.inp, { padding: "8px 12px", fontSize: 13, lineHeight: 1.5, color: "var(--text-2,#374151)", width: "100%", resize: "vertical", fontFamily: "'Varela Round', sans-serif" })} />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button onClick={function() { saveEmailOverride("hillsTo", emailEditValue); setEditingEmail(null); }} style={Object.assign({}, S.btn(), { padding: "5px 14px", fontSize: 11 })}>Save</button>
                      <button onClick={function() { setEditingEmail(null); }} style={Object.assign({}, S.btn("ghost"), { padding: "5px 14px", fontSize: 11 })}>Cancel</button>
                    </div>
                  </div> : <div style={{ display: "flex", alignItems: "center", gap: 6 }}><span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", wordBreak: "break-all", flex: 1 }}>{hillsTo}</span><button onClick={function() { setEmailEditValue(hillsTo); setEditingEmail("hills"); }} title="Edit To recipients" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 12, padding: 2, flexShrink: 0 }}>{"✎"}</button></div>}</div>
                </div>

                {/* Cc row */}
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                  <span style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", fontWeight: 600, minWidth: 26, paddingTop: 1 }}>Cc:</span>
                  <div style={{ flex: 1, minWidth: 0 }}>{editingEmail === "hills-cc" ? <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <textarea value={emailEditValue} onChange={function(e) { setEmailEditValue(e.target.value); }} autoFocus onKeyDown={function(e) { if (e.key === "Escape") setEditingEmail(null); }} placeholder="cc1@example.com, cc2@example.com (optional)" rows={2} style={Object.assign({}, S.inp, { padding: "8px 12px", fontSize: 13, lineHeight: 1.5, color: "var(--text-2,#374151)", width: "100%", resize: "vertical", fontFamily: "'Varela Round', sans-serif" })} />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button onClick={function() { saveEmailOverride("hillsCc", emailEditValue); setEditingEmail(null); }} style={Object.assign({}, S.btn(), { padding: "5px 14px", fontSize: 11 })}>Save</button>
                      <button onClick={function() { setEditingEmail(null); }} style={Object.assign({}, S.btn("ghost"), { padding: "5px 14px", fontSize: 11 })}>Cancel</button>
                    </div>
                  </div> : <div style={{ display: "flex", alignItems: "center", gap: 6 }}>{hillsCc ? <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", wordBreak: "break-all", flex: 1 }}>{hillsCc}</span> : <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontStyle: "italic", flex: 1 }}>no CC set</span>}<button onClick={function() { setEmailEditValue(hillsCc); setEditingEmail("hills-cc"); }} title="Edit Cc recipients" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 12, padding: 2, flexShrink: 0 }}>{"✎"}</button></div>}</div>
                </div>
              </div>
              {hillsDraftSent && <span style={{ fontSize: 11, color: "#059669", fontWeight: 500, display: "flex", alignItems: "center", gap: 4 }}><IconCheck /> Sent</span>}
            </div>
            {editingEmail === "hills-body" ?
              <div style={{ marginBottom: 12 }}>
                <textarea value={emailEditValue} onChange={function(e) { setEmailEditValue(e.target.value); }} autoFocus rows={8} style={Object.assign({}, S.inp, { padding: "10px 12px", fontSize: 13, lineHeight: 1.6, color: "var(--text-2,#374151)", width: "100%", resize: "vertical", fontFamily: "'Varela Round', sans-serif" })} />
                <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                  <button onClick={function() { saveEmailOverride("hillsBody", emailEditValue); setEditingEmail(null); }} style={Object.assign({}, S.btn(), { padding: "5px 14px", fontSize: 11 })}>Save</button>
                  <button onClick={function() { setEditingEmail(null); }} style={Object.assign({}, S.btn("ghost"), { padding: "5px 14px", fontSize: 11 })}>Cancel</button>
                </div>
              </div> :
              <div style={{ background: "var(--panel-2,#F9FAFB)", borderRadius: 8, padding: "14px 16px", fontSize: 13, color: "var(--text-2,#374151)", lineHeight: 1.7, marginBottom: 12, position: "relative" }}>
                <button onClick={function() { setEmailEditValue(hillsBodyText); setEditingEmail("hills-body"); }} title="Edit message" style={{ position: "absolute", top: 8, right: 8, background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 13, padding: 2 }}>{"✎"}</button>
                <div dangerouslySetInnerHTML={{ __html: textToHtml(hillsBodyText) }} />
                <span style={{ color: "var(--text-faint,#9CA3AF)", fontSize: 11, fontStyle: "italic" }}>Your Vetcove Gmail signature will be appended automatically</span>
              </div>
            }
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {(function() {
                var ediCount = createdPOs ? createdPOs.length : 0;
                return <button onClick={function() { if (ediCount === 0) { toast("No created POs to send — create POs in the Truck Assignments tab first.", "error"); return; } setEdiConfirm(true); }} disabled={ediSending || ediCount === 0 || ediSent} title={ediSent ? "Already sent to EDI — click Unlock to re-send the same POs" : ediCount === 0 ? "Create POs in the Truck Assignments tab first" : "Send the " + ediCount + " created PO(s) to TrueCommerce EDI"} style={{ background: ediSent ? "#059669" : (ediSending || ediCount === 0) ? "#93C5FD" : "#2563EB", color: "#fff", border: "none", padding: "9px 16px", borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: (ediSending || ediCount === 0 || ediSent) ? "not-allowed" : "pointer", opacity: ediSent ? 0.7 : 1, display: "inline-flex", alignItems: "center", gap: 6 }}>{ediSent ? <><IconCheck /> Sent to EDI</> : ediSending ? <><Spinner /> Sending{"…"}</> : <>{"→"} Send all POs to EDI and create draft{ediCount > 0 ? " (" + ediCount + ")" : ""}</>}</button>;
              })()}
              {ediSent && <button onClick={function() { setEdiSent(false); }} title="Unlock so you can send these same POs to EDI again (no new POs are created)" style={Object.assign({}, S.btn("ghost"), { fontSize: 12, padding: "8px 12px" })}>{"↻"} Unlock to re-send</button>}
            </div>

            {/* Send to EDI — confirmation modal */}
            {ediConfirm && <div onClick={function() { setEdiConfirm(false); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
              <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#fff)", borderRadius: 12, padding: 24, maxWidth: 440, width: "90%", boxShadow: "0 20px 50px rgba(0,0,0,0.3)" }}>
                <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text,#1F2937)", marginBottom: 8 }}>Send POs to EDI?</div>
                <div style={{ fontSize: 13, color: "var(--text-2,#374151)", lineHeight: 1.6, marginBottom: 16 }}>
                  About to send <strong>{createdPOs.length} Hill{"’"}s PO(s)</strong> to TrueCommerce EDI (same action as Process All POs in PO Tools). This transmits the orders to the vendor and <strong>can{"’"}t be undone</strong>. Vendor Ref will be each PO{"’"}s Order Nbr.
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button onClick={function() { setEdiConfirm(false); }} style={Object.assign({}, S.btn("ghost"))}>Cancel</button>
                  <button onClick={sendAllPOsToEDI} style={{ background: "#2563EB", color: "#fff", border: "none", padding: "8px 16px", borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Yes, send to EDI</button>
                </div>
              </div>
            </div>}

            {/* Send to EDI — results modal */}
            {ediResult && <div onClick={function() { setEdiResult(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
              <div onClick={function(e) { e.stopPropagation(); }} style={{ background: "var(--panel,#fff)", borderRadius: 12, padding: 24, maxWidth: 520, width: "90%", maxHeight: "80vh", overflow: "auto", boxShadow: "0 20px 50px rgba(0,0,0,0.3)" }}>
                <div style={{ fontSize: 18, fontWeight: 700, color: (ediResult.resp && ediResult.resp.ok) ? "#059669" : "#DC2626", marginBottom: 12 }}>{(ediResult.resp && ediResult.resp.ok) ? "Sent to EDI" : "EDI send finished with issues"}</div>
                {ediResult.resp && Array.isArray(ediResult.resp.results) ? <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 13 }}>
                  <thead><tr><th style={Object.assign({}, S.th, { textAlign: "left" })}>PO Number</th><th style={Object.assign({}, S.th, { textAlign: "left" })}>Result</th></tr></thead>
                  <tbody>{ediResult.resp.results.map(function(r, ri) {
                    var sent = r.ok && r.ediSent;
                    var label = sent ? "✓ Sent to EDI" : r.ediError ? ("⚠ " + r.ediError) : r.error ? ("⚠ " + r.error) : "⚠ Not sent";
                    return <tr key={ri}><td style={Object.assign({}, S.td, { fontFamily: "monospace", fontWeight: 600 })}>{ediResult.orderNbrs[ri] || "—"}</td><td style={Object.assign({}, S.td, { color: sent ? "#059669" : "#DC2626" })}>{label}</td></tr>;
                  })}</tbody>
                </table> : <div style={{ fontSize: 13, color: "#DC2626" }}>{(ediResult.resp && ediResult.resp.error) || "Unexpected response from Acumatica."}</div>}
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
                  <button onClick={function() { setEdiResult(null); }} style={Object.assign({}, S.btn())}>Close</button>
                </div>
              </div>
            </div>}
          </div>

          {/* Central Pet Draft */}
          <div style={S.card}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12, gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 8 }}>{cpVendorLabel}</div>

                {/* To row */}
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 6 }}>
                  <span style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", fontWeight: 600, minWidth: 26, paddingTop: 1 }}>To:</span>
                  <div style={{ flex: 1, minWidth: 0 }}>{editingEmail === "cp" ? <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <textarea value={emailEditValue} onChange={function(e) { setEmailEditValue(e.target.value); }} autoFocus onKeyDown={function(e) { if (e.key === "Escape") setEditingEmail(null); }} placeholder="recipient1@example.com, recipient2@example.com" rows={2} style={Object.assign({}, S.inp, { padding: "8px 12px", fontSize: 13, lineHeight: 1.5, color: "var(--text-2,#374151)", width: "100%", resize: "vertical", fontFamily: "'Varela Round', sans-serif" })} />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button onClick={function() { saveEmailOverride("cpTo", emailEditValue); setEditingEmail(null); }} style={Object.assign({}, S.btn(), { padding: "5px 14px", fontSize: 11 })}>Save</button>
                      <button onClick={function() { setEditingEmail(null); }} style={Object.assign({}, S.btn("ghost"), { padding: "5px 14px", fontSize: 11 })}>Cancel</button>
                    </div>
                  </div> : <div style={{ display: "flex", alignItems: "center", gap: 6 }}><span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", wordBreak: "break-all", flex: 1 }}>{cpTo}</span><button onClick={function() { setEmailEditValue(cpTo); setEditingEmail("cp"); }} title="Edit To recipients" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 12, padding: 2, flexShrink: 0 }}>{"✎"}</button></div>}</div>
                </div>

                {/* Cc row */}
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                  <span style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", fontWeight: 600, minWidth: 26, paddingTop: 1 }}>Cc:</span>
                  <div style={{ flex: 1, minWidth: 0 }}>{editingEmail === "cp-cc" ? <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <textarea value={emailEditValue} onChange={function(e) { setEmailEditValue(e.target.value); }} autoFocus onKeyDown={function(e) { if (e.key === "Escape") setEditingEmail(null); }} placeholder="cc1@example.com, cc2@example.com (optional)" rows={2} style={Object.assign({}, S.inp, { padding: "8px 12px", fontSize: 13, lineHeight: 1.5, color: "var(--text-2,#374151)", width: "100%", resize: "vertical", fontFamily: "'Varela Round', sans-serif" })} />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button onClick={function() { saveEmailOverride("cpCc", emailEditValue); setEditingEmail(null); }} style={Object.assign({}, S.btn(), { padding: "5px 14px", fontSize: 11 })}>Save</button>
                      <button onClick={function() { setEditingEmail(null); }} style={Object.assign({}, S.btn("ghost"), { padding: "5px 14px", fontSize: 11 })}>Cancel</button>
                    </div>
                  </div> : <div style={{ display: "flex", alignItems: "center", gap: 6 }}>{cpCc ? <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", wordBreak: "break-all", flex: 1 }}>{cpCc}</span> : <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontStyle: "italic", flex: 1 }}>no CC set</span>}<button onClick={function() { setEmailEditValue(cpCc); setEditingEmail("cp-cc"); }} title="Edit Cc recipients" style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 12, padding: 2, flexShrink: 0 }}>{"✎"}</button></div>}</div>
                </div>
              </div>
              {cpDraftSent && <span style={{ fontSize: 11, color: "#059669", fontWeight: 500, display: "flex", alignItems: "center", gap: 4 }}><IconCheck /> Sent</span>}
            </div>
            {editingEmail === "cp-body" ?
              <div style={{ marginBottom: 12 }}>
                <textarea value={emailEditValue} onChange={function(e) { setEmailEditValue(e.target.value); }} autoFocus rows={8} style={Object.assign({}, S.inp, { padding: "10px 12px", fontSize: 13, lineHeight: 1.6, color: "var(--text-2,#374151)", width: "100%", resize: "vertical", fontFamily: "'Varela Round', sans-serif" })} />
                <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                  <button onClick={function() { saveEmailOverride("cpBody", emailEditValue); setEditingEmail(null); }} style={Object.assign({}, S.btn(), { padding: "5px 14px", fontSize: 11 })}>Save</button>
                  <button onClick={function() { setEditingEmail(null); }} style={Object.assign({}, S.btn("ghost"), { padding: "5px 14px", fontSize: 11 })}>Cancel</button>
                </div>
              </div> :
              <div style={{ background: "var(--panel-2,#F9FAFB)", borderRadius: 8, padding: "14px 16px", fontSize: 13, color: "var(--text-2,#374151)", lineHeight: 1.7, marginBottom: 12, position: "relative" }}>
                <button onClick={function() { setEmailEditValue(cpBodyText); setEditingEmail("cp-body"); }} title="Edit message" style={{ position: "absolute", top: 8, right: 8, background: "transparent", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 13, padding: 2 }}>{"✎"}</button>
                <div dangerouslySetInnerHTML={{ __html: textToHtml(cpBodyText) }} />
                <span style={{ color: "var(--text-faint,#9CA3AF)", fontSize: 11, fontStyle: "italic" }}>Your Vetcove Gmail signature will be appended automatically</span>
              </div>
            }
            <button onClick={function() { createDraft("cp"); }} disabled={cpDraftSent} style={Object.assign({}, S.btn(), { background: "#2563EB", color: "#fff", opacity: cpDraftSent ? 0.5 : 1 })}><IconMail /> {cpDraftSent ? "Draft Created" : "Create Draft for " + cpVendorLabel}</button>
          </div>
        </div>;
      })()}
    </div>}

    {/* EMPTY STATE */}
    {orderItems.length === 0 && !replenLoading && <div style={Object.assign({}, S.card, { textAlign: "center", padding: 60, color: "var(--text-faint,#9CA3AF)" })}>
      <IconBox /><br /><br />
      {hillsMaster ? "Select warehouse and click Fetch Replenishment to load items." : "Upload Hills Master XLSX to get started."}
    </div>}

    {/* Confirm Remove Modal */}
    {confirmRemove && <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", backdropFilter: "blur(4px)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }} onClick={function() { setConfirmRemove(null); }}>
      <div style={{ background: "var(--panel,#FFFFFF)", borderRadius: 16, padding: 32, width: 420, boxShadow: "0 20px 60px rgba(0,0,0,0.15)", animation: "slideUp 0.2s ease" }} onClick={function(e) { e.stopPropagation(); }}>
        <div style={{ width: 48, height: 48, borderRadius: 12, background: "rgba(245,158,11,0.12)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#D97706" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        </div>
        <h3 style={{ fontSize: 16, fontWeight: 700, color: "var(--text,#1F2937)", textAlign: "center", margin: "0 0 8px" }}>Remove Replenishment Item</h3>
        <p style={{ fontSize: 13, color: "var(--text-muted,#6B7280)", textAlign: "center", margin: "0 0 24px", lineHeight: 1.6 }}>Item <strong style={{ color: "#D97706", fontFamily: "monospace" }}>{confirmRemove.id}</strong> came from Prepare Replenishment. Removing it means it won{"'"}t be included in the order or any truck assignments.</p>
        <div style={{ display: "flex", gap: 10 }}>
          <button onClick={function() { setConfirmRemove(null); }} style={{ flex: 1, padding: "10px 16px", borderRadius: 10, border: "1px solid var(--border,#E5E7EB)", background: "var(--panel,#FFFFFF)", color: "var(--text-2,#374151)", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Cancel</button>
          <button onClick={function() { confirmRemove.action(); }} style={{ flex: 1, padding: "10px 16px", borderRadius: 10, border: "none", background: "#DC2626", color: "#FFFFFF", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Remove Item</button>
        </div>
      </div>
    </div>}
  </div>;
}

/* ═══════ OOS TRACKER ═══════ */
function DownloadMenu(props) {
  var rows = props.rows || [];
  var filename = props.filename || "export";
  var color = props.color || "#6B7280";
  var _open = useState(false), open = _open[0], setOpen = _open[1];
  function cols() { if (!rows.length) return []; return Object.keys(rows[0]).filter(function(k) { return k.charAt(0) !== "_"; }); }
  function downloadCSV() {
    var c = cols();
    var esc = function(v) { var s = String(v == null ? "" : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    var lines = [c.join(",")];
    rows.forEach(function(r) { lines.push(c.map(function(k) { return esc(r[k]); }).join(",")); });
    var blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a"); a.href = url; a.download = filename + ".csv"; a.click();
    setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
    setOpen(false);
  }
  function downloadXLSX() {
    var XLSX = require("xlsx");
    var c = cols();
    var aoa = [c].concat(rows.map(function(r) { return c.map(function(k) { return r[k]; }); }));
    var ws = XLSX.utils.aoa_to_sheet(aoa);
    var wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "OOS");
    XLSX.writeFile(wb, filename + ".xlsx");
    setOpen(false);
  }
  var item = { padding: "8px 14px", fontSize: 12, color: "var(--text-2,#374151)", cursor: "pointer", whiteSpace: "nowrap", display: "flex", alignItems: "center", gap: 8 };
  return <div style={{ position: "relative", display: "inline-block" }} onMouseEnter={function() { setOpen(true); }} onMouseLeave={function() { setOpen(false); }}>
    <button style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "transparent", border: "none", color: color, fontSize: 12, fontWeight: 500, cursor: "pointer", padding: "4px 6px" }}>{rows.length} rows <IconDL /></button>
    {open && <div style={{ position: "absolute", right: 0, top: "100%", background: "var(--panel,#FFFFFF)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, boxShadow: "0 4px 16px rgba(0,0,0,0.12)", zIndex: 50, overflow: "hidden", minWidth: 190 }}>
      <div onClick={downloadCSV} onMouseEnter={function(e) { e.currentTarget.style.background = "var(--border-soft,#F3F4F6)"; }} onMouseLeave={function(e) { e.currentTarget.style.background = "transparent"; }} style={item}><IconDL /> Download as CSV</div>
      <div onClick={downloadXLSX} onMouseEnter={function(e) { e.currentTarget.style.background = "var(--border-soft,#F3F4F6)"; }} onMouseLeave={function(e) { e.currentTarget.style.background = "transparent"; }} style={item}><IconDL /> Download as XLSX</div>
    </div>}
  </div>;
}

function VendorInventoryTool(props) {
  var toast = props.toast;
  var TOOL = "#0891B2";
  var _rows = useState(null), rows = _rows[0], setRows = _rows[1];
  var _loading = useState(false), loading = _loading[0], setLoading = _loading[1];
  var _err = useState(""), err = _err[0], setErr = _err[1];
  var _search = useState(""), search = _search[0], setSearch = _search[1];
  var _bo = useState("all"), boFilter = _bo[0], setBoFilter = _bo[1];          // all | yes | no
  var _whSel = useState({}), whSel = _whSel[0], setWhSel = _whSel[1];          // { slug: true } empty = all
  var _mfrSel = useState({}), mfrSel = _mfrSel[0], setMfrSel = _mfrSel[1];     // { name: true } empty = all
  var _venSel = useState({}), venSel = _venSel[0], setVenSel = _venSel[1];     // { vendor: true } empty = all
  function toggleIn(setter, obj, key) { var next = Object.assign({}, obj); if (next[key]) delete next[key]; else next[key] = true; setter(next); }
  // Warehouse slug -> friendly name.
  var WH_NAMES = {
    "TRUEPILL_BROOKLYN": "Brooklyn", "TRUEPILL_HAYWARD": "Hayward", "TRUEPILL_LONG_ISLAND": "Long Island",
    "TRUEPILL_OHIO": "Ohio", "TRUEPILL_OHIO_FAIRFIELD": "Firebird", "TRUEPILL_SAN_DIEGO": "San Diego", "TRUEPILL_TEXAS": "Dallas",
    "GOGOMEDS_ARIZONA": "Arizona", "GOGOMEDS_KENTUCKY": "Kentucky",
    "HILLS_CGP_WAREHOUSE_CA": "Hills CA", "HILLS_CGP_WAREHOUSE_FL": "Hills FL", "HILLS_CGP_WAREHOUSE_NJ": "Hills NJ", "HILLS_CGP_WAREHOUSE_TX": "Hills TX", "HILLS_GP_WAREHOUSE": "Hills GP",
  };
  function whName(slug) { return WH_NAMES[slug] || slug; }
  var _sort = useState({ col: "VENDOR_INVENTORY_SKU", dir: "asc" }), sortState = _sort[0], setSortState = _sort[1];
  var _pulled = useState(null), pulledAt = _pulled[0], setPulledAt = _pulled[1];
  var _isLive = useState(false), isLive = _isLive[0], setIsLive = _isLive[1];
  var _wasRef = useState(false), wasRefreshed = _wasRef[0], setWasRefreshed = _wasRef[1];
  function toggleSort(col) { setSortState(function(prev) { if (prev.col === col) return { col: col, dir: prev.dir === "asc" ? "desc" : "asc" }; return { col: col, dir: "asc" }; }); }

  // load("refresh") rebuilds the table from live pharmacy sources (CALL the proc)
  // then reads it; load("live") reads the table live without rebuilding; load()
  // reads the fast KV cache. On-mount uses cache for speed; Refresh rebuilds.
  async function load(mode) {
    setLoading(true); setErr("");
    try {
      var qs = mode === "refresh" ? "?refresh=1" : mode === "live" ? "" : "?cached=1";
      var resp = await fetch("/api/vendor-inventory" + qs, { cache: "no-store" });
      // Read as text first so a timed-out/empty response gives a clear message
      // instead of a cryptic "Unexpected end of JSON input".
      var raw = await resp.text();
      var json = null; try { json = raw ? JSON.parse(raw) : null; } catch (e) { json = null; }
      if (!json) {
        setErr(mode === "refresh"
          ? "The live rebuild took too long and the request timed out. The table may still be rebuilding — wait a few seconds and try Refresh again, or reload to see cached data."
          : "No response from the server (it may have timed out). Try again in a moment.");
        setLoading(false); return;
      }
      if (!resp.ok || !json.ok) { setErr((json.message || json.hint || json.error) || "Fetch failed"); setLoading(false); return; }
      if (json.refreshError) setErr("Data loaded, but the live refresh failed: " + json.refreshError);
      // Exclude EXP_ warehouses (Express Scripts) entirely — no rows, no counts,
      // not in the dropdown. This is why the hub shows fewer rows than the raw table.
      setRows((json.rows || []).filter(function(r) { return String(r.WAREHOUSE_SLUG || "").toUpperCase().indexOf("EXP_") !== 0; }));
      setPulledAt(json.cachedAt ? new Date(json.cachedAt).getTime() : Date.now());
      setIsLive(!json.cached);
      setWasRefreshed(!!json.refreshed);
    } catch (e) { setErr(String(e && e.message || e)); }
    finally { setLoading(false); }
  }
  useEffect(function() { load(); }, []);

  // Facets built from the data. Warehouses are grouped under the vendor their rows
  // belong to (so the filter can show 'FuzeRx > Brooklyn', etc.).
  var vendors = [], manufacturers = [], whByVendor = {};
  if (rows) {
    var vSeen = {}, mSeen = {}, wSeen = {};
    rows.forEach(function(r) {
      var ven = String(r.VENDOR_NAME || "").trim();
      var mfr = String(r.MANUFACTURER_NAME || "").trim();
      var w = String(r.WAREHOUSE_SLUG || "").trim();
      if (ven && !vSeen[ven]) { vSeen[ven] = 1; vendors.push(ven); }
      if (mfr && !mSeen[mfr]) { mSeen[mfr] = 1; manufacturers.push(mfr); }
      if (w && ven) {
        if (!whByVendor[ven]) whByVendor[ven] = [];
        var wk = ven + "||" + w;
        if (!wSeen[wk]) { wSeen[wk] = 1; whByVendor[ven].push(w); }
      }
    });
    vendors.sort(); manufacturers.sort();
    Object.keys(whByVendor).forEach(function(v) { whByVendor[v].sort(function(a, b) { return whName(a).localeCompare(whName(b)); }); });
  }
  var whSelCount = Object.keys(whSel).length, mfrSelCount = Object.keys(mfrSel).length, venSelCount = Object.keys(venSel).length;

  var filtered = (rows || []).filter(function(r) {
    // Backorder (3-way)
    var bo = String(r.IS_BACKORDERED).toUpperCase() === "TRUE";
    if (boFilter === "yes" && !bo) return false;
    if (boFilter === "no" && bo) return false;
    // Vendor (empty = all)
    if (venSelCount && !venSel[String(r.VENDOR_NAME || "").trim()]) return false;
    // Manufacturer (empty = all)
    if (mfrSelCount && !mfrSel[String(r.MANUFACTURER_NAME || "").trim()]) return false;
    // Warehouse (empty = all)
    if (whSelCount && !whSel[String(r.WAREHOUSE_SLUG || "").trim()]) return false;
    // Name / broad contains
    if (search) {
      var q = search.toLowerCase();
      var hay = (r.VENDOR_INVENTORY_SKU + " " + r.MANUFACTURER_NO + " " + r.MANUFACTURER_NAME + " " + r.PRODUCT_LINE_NAME).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  });
  function onHand(r) { var s = parseFloat(r.STOCK_QUANTITY), a = parseFloat(r.ALLOCATED_QUANTITY); if (isNaN(s)) s = 0; if (isNaN(a)) a = 0; return s - a; }
  function sv(r, col) { if (col === "ON_HAND") return onHand(r); var v = r[col]; if (v == null) return ""; return v; }
  filtered = filtered.slice().sort(function(a, b) {
    var av = sv(a, sortState.col), bv = sv(b, sortState.col);
    var an = parseFloat(av), bn = parseFloat(bv);
    var bothNum = !isNaN(an) && !isNaN(bn) && String(av).trim() !== "" && String(bv).trim() !== "";
    var cmp = bothNum ? (an - bn) : String(av).toLowerCase().localeCompare(String(bv).toLowerCase());
    return sortState.dir === "asc" ? cmp : -cmp;
  });

  function arrow(col) { if (sortState.col !== col) return ""; return sortState.dir === "asc" ? " ▲" : " ▼"; }
  var th = { textAlign: "left", padding: "min(8px,var(--row-y,99px)) 10px", fontSize: 11, fontWeight: 700, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", letterSpacing: "0.03em", borderBottom: "1px solid var(--border,#E5E7EB)", whiteSpace: "nowrap", position: "sticky", top: 0, background: "var(--panel-2,#F9FAFB)", cursor: "pointer", userSelect: "none" };
  var td = { padding: "min(7px,var(--row-y,99px)) 10px", fontSize: 12.5, color: "var(--text,#1F2937)", borderBottom: "1px solid var(--border-soft,#F3F4F6)", whiteSpace: "nowrap" };
  var thR = Object.assign({}, th, { textAlign: "right" });
  var tdR = Object.assign({}, td, { textAlign: "right" });
  function num(v) { var n = parseFloat(v); return isNaN(n) ? "—" : n.toLocaleString(undefined, { maximumFractionDigits: 0 }); }

  // Download the currently-filtered rows as CSV (what you see = what you get).
  function downloadCSV() {
    var cols = [
      ["Vendor", function(r) { return r.VENDOR_NAME; }],
      ["SKU", function(r) { return r.VENDOR_INVENTORY_SKU; }],
      ["Manufacturer #", function(r) { return r.MANUFACTURER_NO; }],
      ["Manufacturer", function(r) { return r.MANUFACTURER_NAME; }],
      ["Product", function(r) { return r.PRODUCT_LINE_NAME; }],
      ["Warehouse", function(r) { return whName(String(r.WAREHOUSE_SLUG || "").trim()); }],
      ["Warehouse Slug", function(r) { return r.WAREHOUSE_SLUG; }],
      ["Reported", function(r) { return r.REPORTED_QUANTITY; }],
      ["Stock", function(r) { return r.STOCK_QUANTITY; }],
      ["Allocated", function(r) { return r.ALLOCATED_QUANTITY; }],
      ["On Hand", function(r) { return onHand(r); }],
      ["Package Size", function(r) { return r.PACKAGE_SIZE; }],
      ["Backordered", function(r) { return String(r.IS_BACKORDERED).toUpperCase() === "TRUE" ? "Yes" : "No"; }],
      ["Active", function(r) { var h = r.IS_ACTIVE !== undefined && r.IS_ACTIVE !== null && String(r.IS_ACTIVE).trim() !== ""; return !h ? "" : (String(r.IS_ACTIVE).toUpperCase() === "TRUE" ? "Yes" : "No"); }],
      ["BO Est. Availability", function(r) { return r.BACKORDER_ESTIMATED_AVAILABILITY; }],
      ["Last Scraped", function(r) { return r.LAST_SCRAPED_AT; }],
    ];
    function esc(v) { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
    var lines = [cols.map(function(c) { return esc(c[0]); }).join(",")];
    filtered.forEach(function(r) { lines.push(cols.map(function(c) { return esc(c[1](r)); }).join(",")); });
    var blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    var stamp = new Date().toISOString().slice(0, 10);
    a.href = url; a.download = "vendor-inventory-" + stamp + ".csv";
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast("Downloaded " + filtered.length.toLocaleString() + " rows");
  }

  // A scrollable checkbox list for a multi-select facet. items: array of {value, label}.
  function CheckList(opts) {
    var items = opts.items, sel = opts.sel, setter = opts.setter, title = opts.title, count = opts.count, groups = opts.groups;
    var rowStyle = { display: "flex", alignItems: "center", gap: 8, padding: "4px 8px", cursor: "pointer", fontSize: 12.5, color: "var(--text-2,#374151)", borderRadius: 5 };
    function box(checked) { return <span style={{ width: 15, height: 15, flexShrink: 0, borderRadius: 4, border: checked ? "none" : "1.5px solid #CBD5E1", background: checked ? TOOL : "#fff", display: "flex", alignItems: "center", justifyContent: "center" }}>{checked ? <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg> : null}</span>; }
    function row(value, label) {
      var checked = !!sel[value];
      return <div key={value} onClick={function() { toggleIn(setter, sel, value); }} style={Object.assign({}, rowStyle, { background: checked ? "rgba(8,145,178,0.06)" : "transparent" })}>{box(checked)}<span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span></div>;
    }
    return <div style={{ minWidth: 200, flex: "1 1 200px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 5 }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", letterSpacing: "0.03em" }}>{title}{count ? " (" + count + ")" : ""}</span>
        {count ? <button onClick={function() { setter({}); }} style={{ background: "transparent", border: "none", color: TOOL, fontSize: 10, cursor: "pointer", fontFamily: "'Varela Round', sans-serif" }}>clear</button> : null}
      </div>
      <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, background: "var(--panel,#fff)", maxHeight: 190, overflowY: "auto", padding: 4 }}>
        {groups
          ? (function() {
              var keys = Object.keys(groups);
              var order = opts.groupOrder || [];
              keys.sort(function(a, b) {
                var ia = order.indexOf(a), ib = order.indexOf(b);
                if (ia === -1 && ib === -1) return a.localeCompare(b); // both unlisted: alpha
                if (ia === -1) return 1;  // unlisted goes after listed
                if (ib === -1) return -1;
                return ia - ib;           // both listed: by given order
              });
              return keys.map(function(g) { return <div key={g}>
                <div style={{ fontSize: 10, fontWeight: 700, color: "var(--text-faint,#9CA3AF)", textTransform: "uppercase", padding: "4px 8px 2px" }}>{g}</div>
                {groups[g].map(function(it) { return row(it.value, it.label); })}
              </div>; });
            })()
          : items.map(function(it) { return row(it.value, it.label); })}
      </div>
    </div>;
  }

  // The vertical filter sidebar (right side), styled like a slide-out filter menu.
  var sidebar = <div style={{ flex: "0 0 240px", width: 240, border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, background: "var(--panel,#fff)", padding: "14px 14px", alignSelf: "flex-start", position: "sticky", top: 12, maxHeight: "88vh", overflowY: "auto" }}>
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
      <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text,#1F2937)", textTransform: "uppercase", letterSpacing: "0.04em" }}>Filter</span>
      {(venSelCount || mfrSelCount || whSelCount || boFilter !== "all" || search) ? <button onClick={function() { setSearch(""); setBoFilter("all"); setWhSel({}); setMfrSel({}); setVenSel({}); }} style={{ background: "transparent", border: "none", color: TOOL, fontSize: 11, cursor: "pointer", fontFamily: "'Varela Round', sans-serif" }}>Clear all</button> : null}
    </div>
    <div style={{ marginBottom: 14 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: 6 }}>Backorder</div>
      <div style={{ display: "flex", flexDirection: "column", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, overflow: "hidden" }}>
        {[["all", "All"], ["yes", "Backordered"], ["no", "Not backordered"]].map(function(opt, i) {
          var on = boFilter === opt[0];
          return <button key={opt[0]} onClick={function() { setBoFilter(opt[0]); }} style={{ padding: "7px 12px", fontSize: 12.5, fontWeight: on ? 700 : 500, border: "none", borderTop: i === 0 ? "none" : "1px solid #E5E7EB", background: on ? TOOL : "#fff", color: on ? "#fff" : "#6B7280", cursor: "pointer", textAlign: "left", fontFamily: "'Varela Round', sans-serif" }}>{opt[1]}</button>;
        })}
      </div>
    </div>
    <div style={{ marginBottom: 14 }}>{CheckList({ title: "Vendor", count: venSelCount, sel: venSel, setter: setVenSel, items: vendors.map(function(v) { return { value: v, label: v }; }) })}</div>
    <div style={{ marginBottom: 14 }}>{CheckList({ title: "Warehouse", count: whSelCount, sel: whSel, setter: setWhSel, groupOrder: ["FuzeRx", "GoGoMeds", "Central Garden & Pet", "Hill's Pet Nutrition"], groups: (function() { var g = {}; Object.keys(whByVendor).forEach(function(ven) { g[ven] = whByVendor[ven].map(function(w) { return { value: w, label: whName(w) }; }); }); return g; })() })}</div>
    <div>{CheckList({ title: "Manufacturer", count: mfrSelCount, sel: mfrSel, setter: setMfrSel, items: manufacturers.map(function(m) { return { value: m, label: m }; }) })}</div>
  </div>;

  return <div>
    <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 16 }}>Vendor inventory from Snowflake — per-SKU stock, allocated, and reported quantities by warehouse, with backorder status and package size. Auto-refreshed 3×/day.</p>

    <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
      {/* Left: search + actions row, counts, table */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 10, flexWrap: "wrap" }}>
          <input value={search} onChange={function(e) { setSearch(e.target.value); }} placeholder="Search name / SKU / mfr # (contains)…" style={{ flex: 1, minWidth: 220, padding: "9px 12px", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, fontSize: 13, fontFamily: "'Varela Round', sans-serif" }} />
          <button onClick={function() { downloadCSV(); }} disabled={!filtered.length} style={{ padding: "9px 18px", borderRadius: 8, border: "1px solid " + TOOL, background: TOOL, color: "#fff", fontSize: 13, fontWeight: 600, cursor: filtered.length ? "pointer" : "not-allowed", fontFamily: "'Varela Round', sans-serif" }}>{"↓"} Download CSV ({filtered.length.toLocaleString()})</button>
          <button onClick={function() { load("refresh"); }} disabled={loading} title="Rebuilds Vendor Inventory from Snowflake (~30–40s) and refreshes the shared cache the Cycle Counting tool reads" style={{ padding: "9px 14px", borderRadius: 8, border: "1px solid " + TOOL, background: "var(--panel,#fff)", color: TOOL, fontSize: 12, fontWeight: 600, cursor: loading ? "not-allowed" : "pointer", fontFamily: "'Varela Round', sans-serif" }}>{loading ? "Rebuilding…" : "↻ Refresh (rebuild)"}</button>
        </div>

        <div style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)", marginBottom: 8 }}>{filtered.length.toLocaleString()} of {(rows || []).length.toLocaleString()} rows{pulledAt ? " · data from " + new Date(pulledAt).toLocaleString() : ""} · <span style={{ color: (wasRefreshed || isLive) ? "#059669" : "#9CA3AF", fontWeight: 600 }}>{wasRefreshed ? "rebuilt live just now" : isLive ? "live from Snowflake" : "cached"}</span></div>

        {err && <div style={{ background: "rgba(220,38,38,0.05)", border: "1px solid rgba(220,38,38,0.2)", borderRadius: 8, padding: "10px 14px", fontSize: 13, color: "#DC2626", marginBottom: 12 }}>{err}</div>}

        {loading && !rows ? (
          <div style={{ padding: "40px 16px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 14 }}><Spinner color={TOOL} size={20} /> Loading vendor inventory from Snowflake…</div>
        ) : !rows || rows.length === 0 ? (
          <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 14, border: "1px dashed var(--border,#E5E7EB)", borderRadius: 10 }}>No vendor inventory loaded.</div>
        ) : (
      <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, overflow: "auto", maxHeight: "72vh" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", background: "var(--panel,#fff)" }}>
          <thead><tr>
            <th style={th} onClick={function() { toggleSort("IS_ACTIVE"); }}>Active{arrow("IS_ACTIVE")}</th>
            <th style={th} onClick={function() { toggleSort("VENDOR_INVENTORY_SKU"); }}>SKU{arrow("VENDOR_INVENTORY_SKU")}</th>
            <th style={th} onClick={function() { toggleSort("MANUFACTURER_NO"); }}>Mfr #{arrow("MANUFACTURER_NO")}</th>
            <th style={th} onClick={function() { toggleSort("MANUFACTURER_NAME"); }}>Manufacturer{arrow("MANUFACTURER_NAME")}</th>
            <th style={th} onClick={function() { toggleSort("PRODUCT_LINE_NAME"); }}>Product{arrow("PRODUCT_LINE_NAME")}</th>
            <th style={th} onClick={function() { toggleSort("WAREHOUSE_SLUG"); }}>Warehouse{arrow("WAREHOUSE_SLUG")}</th>
            <th style={thR} onClick={function() { toggleSort("REPORTED_QUANTITY"); }}>Reported{arrow("REPORTED_QUANTITY")}</th>
            <th style={thR} onClick={function() { toggleSort("STOCK_QUANTITY"); }}>Stock{arrow("STOCK_QUANTITY")}</th>
            <th style={thR} onClick={function() { toggleSort("ALLOCATED_QUANTITY"); }}>Allocated{arrow("ALLOCATED_QUANTITY")}</th>
            <th style={thR} onClick={function() { toggleSort("ON_HAND"); }}>On Hand{arrow("ON_HAND")}</th>
            <th style={thR} onClick={function() { toggleSort("PACKAGE_SIZE"); }}>Pkg Size{arrow("PACKAGE_SIZE")}</th>
            <th style={th} onClick={function() { toggleSort("IS_BACKORDERED"); }}>Backordered{arrow("IS_BACKORDERED")}</th>
          </tr></thead>
          <tbody>
            {filtered.slice(0, 2000).map(function(r, i) {
              var bo = String(r.IS_BACKORDERED).toUpperCase() === "TRUE";
              var active = String(r.IS_ACTIVE).toUpperCase() === "TRUE";
              var hasActive = r.IS_ACTIVE !== undefined && r.IS_ACTIVE !== null && String(r.IS_ACTIVE).trim() !== "";
              return <tr key={i} style={bo ? { background: "rgba(249,115,22,0.05)" } : null}>
                <td style={td}>{!hasActive ? <span style={{ color: "var(--text-faint,#9CA3AF)" }}>—</span> : active ? <span style={{ color: "#059669", fontWeight: 600 }}>Yes</span> : <span style={{ color: "#DC2626", fontWeight: 600 }}>No</span>}</td>
                <td style={Object.assign({}, td, { fontFamily: "monospace", fontWeight: 600 })}>{r.VENDOR_INVENTORY_SKU || "—"}</td>
                <td style={Object.assign({}, td, { fontFamily: "monospace" })}>{r.MANUFACTURER_NO || "—"}</td>
                <td style={td}>{r.MANUFACTURER_NAME || "—"}</td>
                <td style={Object.assign({}, td, { whiteSpace: "normal", minWidth: 200 })}>{r.PRODUCT_LINE_NAME || "—"}</td>
                <td style={td}>{r.WAREHOUSE_SLUG || "—"}</td>
                <td style={tdR}>{num(r.REPORTED_QUANTITY)}</td>
                <td style={tdR}>{num(r.STOCK_QUANTITY)}</td>
                <td style={tdR}>{num(r.ALLOCATED_QUANTITY)}</td>
                <td style={Object.assign({}, tdR, { fontWeight: 600 })}>{onHand(r).toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                <td style={tdR}>{num(r.PACKAGE_SIZE)}</td>
                <td style={td}>{bo ? <span style={{ color: "#EA580C", fontWeight: 600 }}>Yes</span> : <span style={{ color: "var(--text-faint,#9CA3AF)" }}>No</span>}</td>
              </tr>;
            })}
          </tbody>
        </table>
        {filtered.length > 2000 && <div style={{ padding: "8px 12px", fontSize: 12, color: "var(--text-faint,#9CA3AF)", textAlign: "center", borderTop: "1px solid var(--border-soft,#F3F4F6)" }}>Showing first 2,000 of {filtered.length.toLocaleString()} — narrow with search or filters to see more.</div>}
      </div>
        )}
      </div>
      {sidebar}
    </div>
  </div>;
}

function DiscontinuedTool(props) {
  var toast = props.toast, cred = props.cred;
  var VENDOR_TABS = [
    { id: "disc-fuze", label: "Fuze" },
    { id: "disc-ggm",  label: "GogoMeds" },
    { id: "disc-cgp",  label: "Central Garden & Pet" },
    { id: "disc-ct",   label: "Caretria" },
  ];
  var _tab = useState("disc-fuze"), tab = _tab[0], setTab = _tab[1];
  var _rows = useState({}), rowsByTab = _rows[0], setRowsByTab = _rows[1];   // { tabId: [items] }
  var _loading = useState(false), loading = _loading[0], setLoading = _loading[1];
  var _err = useState(""), err = _err[0], setErr = _err[1];
  var _search = useState(""), search = _search[0], setSearch = _search[1];
  var _sort = useState({ col: "inventoryId", dir: "asc" }), sortState = _sort[0], setSortState = _sort[1];
  function toggleSort(col) { setSortState(function(prev) { if (prev.col === col) return { col: col, dir: prev.dir === "asc" ? "desc" : "asc" }; return { col: col, dir: "asc" }; }); }
  var _superMap = useState(null), superMap = _superMap[0], setSuperMap = _superMap[1]; // OldItem -> {newId, newDesc}
  var _dates = useState({}), discDates = _dates[0], setDiscDates = _dates[1];          // "vendor||invId" -> "YYYY-MM-DD"
  var _lastPull = useState({}), lastPull = _lastPull[0], setLastPull = _lastPull[1];

  var DATES_KV = "discontinued-dates";
  var CACHE_PREFIX = "disc-cache-";   // per-vendor cache keys written by the daily cron
  var SUPER_KEY = "disc-cache-super"; // cached supersession map
  function todayISO() { var d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }
  function fmtDate(iso) { if (!iso) return "—"; var p = String(iso).split("-"); return p.length === 3 ? (p[1] + "/" + p[2] + "/" + p[0]) : iso; }

  // Load persisted discontinue dates once on mount.
  useEffect(function() {
    var mt = true;
    kvGet(DATES_KV).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (mt && d && d.data && typeof d.data === "object") setDiscDates(d.data);
    }).catch(function() {});
    return function() { mt = false; };
  }, []);

  function saveDates(next) { setDiscDates(next); kvPost(DATES_KV, next).catch(function() {}); }

  // Fetch a vendor tab's discontinued GI (+ the shared supersession map, once).
  async function loadTab(tabId, force) {
    setLoading(true); setErr("");
    try {
      // Fast path: read the daily cache (written by the discontinued-cache cron)
      // unless the user forced a refresh. Instant load, no Acumatica round-trip.
      if (!force) {
        try {
          var cRes = await kvGet(CACHE_PREFIX + tabId);
          var cJson = cRes.ok ? await cRes.json() : null;
          var cData = cJson && cJson.data;
          if (cData && Array.isArray(cData.rows) && cData.rows.length) {
            // Supersession map from cache too (shared).
            if (!superMap) {
              try { var sRes = await kvGet(SUPER_KEY); var sJson = sRes.ok ? await sRes.json() : null; if (sJson && sJson.data && sJson.data.map) setSuperMap(sJson.data.map); } catch (e) {}
            }
            setRowsByTab(function(prev) { return Object.assign({}, prev, { [tabId]: cData.rows }); });
            setLastPull(function(prev) { return Object.assign({}, prev, { [tabId]: cData.cachedAt ? new Date(cData.cachedAt).getTime() : Date.now() }); });
            setLoading(false);
            return;
          }
        } catch (e) { /* cache miss — fall through to live */ }
      }
      // Live path: forced refresh, or cache empty. Requires credentials.
      if (!cred || !cred.username || !cred.password) { setErr("Acumatica credentials required for a live refresh."); setLoading(false); return; }
      var sMap = superMap;
      if (!sMap || force) {
        var sRows = await fetchAcumatica("supersessions", null, cred.username, cred.password);
        sMap = {};
        (sRows || []).forEach(function(r) {
          var oldId = String(r.OldItem || "").trim();
          if (oldId) sMap[oldId] = { newId: String(r.NewItemID || "").trim(), newDesc: String(r.NewItemDesc || "").trim() };
        });
        setSuperMap(sMap);
      }
      var rows = await fetchAcumatica(tabId, null, cred.username, cred.password);
      rows = (rows || []).map(function(r) { return {
        inventoryId: String(r.InventoryID || "").trim(),
        ndc: String(r.NDC || "").trim(),
        description: String(r.Description || "").trim(),
        itemStatus: String(r.ItemStatus || "").trim(),
        abcCode: String(r.ABCCode || "").trim(),
        baseUOM: String(r.BaseUOM || "").trim(),
      }; });
      // Assign a permanent discontinue date to any item we haven't seen before
      // (for this vendor). Existing dates are never changed.
      var vend = tabId;
      var nextDates = Object.assign({}, discDates);
      var changed = false;
      rows.forEach(function(r) {
        if (!r.inventoryId) return;
        var key = vend + "||" + r.inventoryId;
        if (!nextDates[key]) { nextDates[key] = todayISO(); changed = true; }
      });
      if (changed) saveDates(nextDates);
      setRowsByTab(function(prev) { return Object.assign({}, prev, { [tabId]: rows }); });
      setLastPull(function(prev) { return Object.assign({}, prev, { [tabId]: Date.now() }); });
    } catch (e) {
      setErr(String((e && e.message) || e));
      toast("Failed to load discontinued list: " + String((e && e.message) || e), "error");
    } finally { setLoading(false); }
  }

  // Load the active tab on first view / tab switch if not already loaded.
  useEffect(function() {
    if (!rowsByTab[tab] && cred && cred.username) loadTab(tab, false);
  }, [tab, cred]);

  var rows = rowsByTab[tab] || [];
  var filtered = rows.filter(function(r) {
    if (!search) return true;
    var q = search.toLowerCase();
    return (r.inventoryId + " " + r.ndc + " " + r.description).toLowerCase().indexOf(q) >= 0;
  });
  // Sort value per column, including the computed Discontinued Date and Replaced By.
  function sortVal(r, col) {
    if (col === "discDate") return discDates[tab + "||" + r.inventoryId] || "";
    if (col === "replacedBy") { var s = superMap && superMap[r.inventoryId]; return s && s.newId ? s.newId : ""; }
    return r[col] != null ? r[col] : "";
  }
  filtered = filtered.slice().sort(function(a, b) {
    var av = sortVal(a, sortState.col), bv = sortVal(b, sortState.col);
    var an = parseFloat(String(av).replace(/[^0-9.]/g, "")), bn = parseFloat(String(bv).replace(/[^0-9.]/g, ""));
    var bothNum = !isNaN(an) && !isNaN(bn) && String(av).replace(/[^0-9.\-]/g, "") !== "" && String(bv).replace(/[^0-9.\-]/g, "") !== "";
    var cmp = bothNum ? (an - bn) : String(av).toLowerCase().localeCompare(String(bv).toLowerCase());
    return sortState.dir === "asc" ? cmp : -cmp;
  });

  function sortArrow(col) { if (sortState.col !== col) return ""; return sortState.dir === "asc" ? " ▲" : " ▼"; }

  var th = { textAlign: "left", padding: "min(8px,var(--row-y,99px)) 12px", fontSize: 11, fontWeight: 700, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", letterSpacing: "0.03em", borderBottom: "1px solid var(--border,#E5E7EB)", whiteSpace: "nowrap", position: "sticky", top: 0, background: "var(--panel-2,#F9FAFB)", cursor: "pointer", userSelect: "none" };
  var td = { padding: "min(8px,var(--row-y,99px)) 12px", fontSize: 12.5, color: "var(--text,#1F2937)", borderBottom: "1px solid var(--border-soft,#F3F4F6)", verticalAlign: "top" };
  var TOOL = "#DC2626";

  return <div>
    <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 16 }}>Discontinued / supersession items per vendor, from Acumatica. Each item's <strong>Discontinued Date</strong> is set the first time it appears here and stays fixed. <strong>Replaced By</strong> comes from the End Item Supersessions list.</p>

    {/* Vendor sub-tabs */}
    <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
      {VENDOR_TABS.map(function(t) { var on = tab === t.id; return <button key={t.id} onClick={function() { setTab(t.id); }} style={{ padding: "8px 20px", borderRadius: 8, border: "1px solid " + (on ? TOOL : "var(--border,#E5E7EB)"), background: on ? TOOL : "#fff", color: on ? "#fff" : "#6B7280", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "'Varela Round', sans-serif" }}>{t.label}</button>; })}
    </div>

    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, gap: 12, flexWrap: "wrap" }}>
      <input value={search} onChange={function(e) { setSearch(e.target.value); }} placeholder="Search ID, NDC, description…" style={{ flex: 1, minWidth: 220, padding: "8px 12px", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, fontSize: 13, fontFamily: "'Varela Round', sans-serif" }} />
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <span style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)" }}>{filtered.length} of {rows.length} item{rows.length === 1 ? "" : "s"}{lastPull[tab] ? " · pulled " + new Date(lastPull[tab]).toLocaleTimeString() : ""}</span>
        <button onClick={function() { loadTab(tab, true); }} disabled={loading} style={{ padding: "6px 14px", borderRadius: 6, border: "1px solid " + TOOL, background: "var(--panel,#fff)", color: TOOL, fontSize: 12, fontWeight: 600, cursor: loading ? "not-allowed" : "pointer", fontFamily: "'Varela Round', sans-serif" }}>{loading ? "Loading…" : "↻ Refresh"}</button>
      </div>
    </div>

    {err && <div style={{ background: "rgba(220,38,38,0.05)", border: "1px solid rgba(220,38,38,0.2)", borderRadius: 8, padding: "10px 14px", fontSize: 13, color: "#DC2626", marginBottom: 12 }}>{err}</div>}

    {loading && rows.length === 0 ? (
      <div style={{ padding: "40px 16px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 14 }}><Spinner color={TOOL} size={20} /> Loading discontinued items…</div>
    ) : rows.length === 0 ? (
      <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-faint,#9CA3AF)", fontSize: 14, border: "1px dashed var(--border,#E5E7EB)", borderRadius: 10 }}>No discontinued items for this vendor.</div>
    ) : (
      <div style={{ border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, overflow: "auto", maxHeight: "70vh" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", background: "var(--panel,#fff)" }}>
          <thead><tr>
            <th style={th} onClick={function() { toggleSort("inventoryId"); }}>Inventory ID{sortArrow("inventoryId")}</th>
            <th style={th} onClick={function() { toggleSort("ndc"); }}>NDC{sortArrow("ndc")}</th>
            <th style={th} onClick={function() { toggleSort("description"); }}>Description{sortArrow("description")}</th>
            <th style={th} onClick={function() { toggleSort("itemStatus"); }}>Item Status{sortArrow("itemStatus")}</th>
            <th style={th} onClick={function() { toggleSort("abcCode"); }}>ABC Code{sortArrow("abcCode")}</th>
            <th style={th} onClick={function() { toggleSort("baseUOM"); }}>Base UOM{sortArrow("baseUOM")}</th>
            <th style={th} onClick={function() { toggleSort("discDate"); }}>Discontinued Date{sortArrow("discDate")}</th>
            <th style={th} onClick={function() { toggleSort("replacedBy"); }}>Replaced By{sortArrow("replacedBy")}</th>
          </tr></thead>
          <tbody>
            {filtered.map(function(r) {
              var dKey = tab + "||" + r.inventoryId;
              var sup = superMap && superMap[r.inventoryId];
              return <tr key={r.inventoryId}>
                <td style={Object.assign({}, td, { fontWeight: 600, fontFamily: "monospace", whiteSpace: "nowrap" })}>{r.inventoryId}</td>
                <td style={Object.assign({}, td, { fontFamily: "monospace", whiteSpace: "nowrap" })}>{r.ndc || "—"}</td>
                <td style={td}>{r.description || "—"}</td>
                <td style={Object.assign({}, td, { whiteSpace: "nowrap" })}>{r.itemStatus || "—"}</td>
                <td style={Object.assign({}, td, { whiteSpace: "nowrap" })}>{r.abcCode || "—"}</td>
                <td style={Object.assign({}, td, { whiteSpace: "nowrap" })}>{r.baseUOM || "—"}</td>
                <td style={Object.assign({}, td, { whiteSpace: "nowrap", fontWeight: 600 })}>{fmtDate(discDates[dKey])}</td>
                <td style={td}>{sup && sup.newId ? <span><span style={{ fontFamily: "monospace", fontWeight: 600, color: "#047857" }}>{sup.newId}</span>{sup.newDesc ? <span style={{ color: "var(--text-muted,#6B7280)" }}>{" — " + sup.newDesc}</span> : null}</span> : <span style={{ color: "var(--text-faint,#9CA3AF)" }}>{"—"}</span>}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    )}
  </div>;
}

function OOSTracker(props) {
  var toast = props.toast, cred = props.cred;
  var TOOL_COLOR = "#EF4444";
  var _tab = useState("fuzerx"), tab = _tab[0], setTab = _tab[1];
  var _orderMap = useState({}), orderMap = _orderMap[0], setOrderMap = _orderMap[1];
  var _orderMapLastFetched = useState(null), orderMapLastFetched = _orderMapLastFetched[0], setOrderMapLastFetched = _orderMapLastFetched[1];
  var _orderMapLoading = useState(false), orderMapLoading = _orderMapLoading[0], setOrderMapLoading = _orderMapLoading[1];
  var _orderMapCacheHit = useState(false), orderMapCacheHit = _orderMapCacheHit[0], setOrderMapCacheHit = _orderMapCacheHit[1];
  function normalizeNdc(s) { return (s || "").replace(/\D/g, ""); }
  // Which Acumatica warehouses (and which Google Sheets) are relevant per OOS tab
  var TAB_WAREHOUSES = { fuzerx: ["TP-NY", "TP-OH", "TP-CA", "TP-TX", "TP-LI", "TP-SD", "TP-OTC"], gogomeds: ["GGM-KY", "GGM-AZ"], cgp: [], phillips: ["PHIL-CO", "PHIL-PA", "PHIL-SC"], caretria: ["CT-FL"] };
  function loadOrderMap(forceFresh) {
    var whsForTab = TAB_WAREHOUSES[tab] || [];
    setOrderMapLoading(true);
    var refreshParam = forceFresh ? "?refresh=1" : "";
    var sheetPromise = Promise.all(whsForTab.map(function(wh) {
      return fetch("/api/sheets?wh=" + encodeURIComponent(wh) + "&_t=" + Date.now(), { cache: "no-store" })
        .then(function(r) { return r.ok ? r.json() : null; })
        .then(function(j) { return { wh: wh, rows: (j && j.data) || [] }; })
        .catch(function() { return { wh: wh, rows: [] }; });
    }));
    var openPoPromise = (cred && cred.username && cred.password)
      ? fetch("/api/acumatica" + refreshParam, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "open-po-lines", username: cred.username, password: cred.password }),
        }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; })
      : Promise.resolve(null);
    var hillsMetaPromise = kvGet("hills-pawtree-meta").then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; });
    // NDC <-> Inventory ID cross-reference (only needed for tabs that use sheets)
    var needsNdcLookup = whsForTab.length > 0 && cred && cred.username && cred.password;
    var crossRefPromise = needsNdcLookup
      ? fetch("/api/acumatica", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "stock-cross-ref", username: cred.username, password: cred.password }) }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; })
      : Promise.resolve(null);
    var ndcLookupPromise = needsNdcLookup
      ? fetch("/api/acumatica", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "ndc-lookup", username: cred.username, password: cred.password }) }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; })
      : Promise.resolve(null);
    function parseDateLoose(s) {
      if (!s) return null;
      var t = String(s).split("T")[0];
      var iso = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (iso) return new Date(parseInt(iso[1]), parseInt(iso[2]) - 1, parseInt(iso[3])).getTime();
      var us = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
      if (us) { var y = parseInt(us[3]); if (y < 100) y += 2000; return new Date(y, parseInt(us[1]) - 1, parseInt(us[2])).getTime(); }
      var d = new Date(t); return isNaN(d.getTime()) ? null : d.getTime();
    }
    Promise.all([sheetPromise, openPoPromise, hillsMetaPromise, crossRefPromise, ndcLookupPromise]).then(function(all) {
      var sheetResults = all[0];
      var openPoJson = all[1];
      var hillsMetaResp = all[2];
      var crossRefJson = all[3];
      var ndcLookupJson = all[4];
      // Build NDC -> [Inventory IDs] map (branded + GEN- can both map to same NDC)
      var ndcToInvIds = {};
      // Reverse: Inventory ID -> NDC (used so we can look up an Acumatica PO's NDC)
      var invIdToNdc = {};
      function addNdcMapping(ndc, invId) {
        if (!ndc || !invId) return;
        if (!ndcToInvIds[ndc]) ndcToInvIds[ndc] = [];
        if (ndcToInvIds[ndc].indexOf(invId) < 0) ndcToInvIds[ndc].push(invId);
        if (!invIdToNdc[invId]) invIdToNdc[invId] = ndc;
      }
      if (crossRefJson && crossRefJson.data) {
        crossRefJson.data.forEach(function(row) {
          addNdcMapping(normalizeNdc(row.NDC), (row.InventoryID || "").trim());
        });
      }
      if (ndcLookupJson && ndcLookupJson.data) {
        ndcLookupJson.data.forEach(function(row) {
          addNdcMapping(normalizeNdc(row.AlternateID), (row.InventoryID || "").trim());
        });
      }
      // Build tracker proximity map, dual-keyed under (sheet Inventory ID) + (NDC-resolved Inventory IDs) + (raw NDC fallback)
      // Each entry stores `source` so we can attribute the ETA in the UI.
      var trackerByInvId = {};
      sheetResults.forEach(function(rs) {
        var sourceLabel = rs.wh.indexOf("TP-") === 0 ? "Fuze" : (rs.wh.indexOf("GGM-") === 0 ? "GGM" : "Sheet");
        rs.rows.forEach(function(r) {
          var eta = r["Expected Arrival"] || "";
          if (!eta) return;
          var orderDate = r["Order Date"] || "";
          var orderDateMs = parseDateLoose(orderDate);
          var sheetInvId = (r["Inventory ID"] || "").trim();
          var sheetNdc = normalizeNdc(r["NDC"]);
          // Collect every key this row should be indexed under
          var keys = [];
          if (sheetInvId) keys.push(sheetInvId);
          if (sheetNdc && ndcToInvIds[sheetNdc]) {
            ndcToInvIds[sheetNdc].forEach(function(id) { if (keys.indexOf(id) < 0) keys.push(id); });
          }
          if (sheetNdc) keys.push("NDC:" + sheetNdc);
          if (keys.length === 0) return;
          var entry = { eta: eta, orderDateMs: orderDateMs, source: sourceLabel };
          keys.forEach(function(key) {
            if (!trackerByInvId[key]) trackerByInvId[key] = [];
            trackerByInvId[key].push(entry);
          });
        });
      });
      // Hills KV meta: { "P0001234": { eta: "5/15/2026", notes: "..." } }
      var hillsMeta = {};
      if (hillsMetaResp && hillsMetaResp.data) {
        var raw = typeof hillsMetaResp.data === "string" ? JSON.parse(hillsMetaResp.data) : hillsMetaResp.data;
        Object.keys(raw || {}).forEach(function(po) {
          if (raw[po] && raw[po].eta) hillsMeta[po] = raw[po].eta;
        });
      }
      // Find best tracker entry for a given Acumatica PO's Inventory ID + Order Date
      function bestTrackerEta(invId, orderDateMs) {
        // Try keys in priority order: direct Inventory ID, then NDC-resolved (via reverse map)
        var candidates = trackerByInvId[invId] || [];
        if (candidates.length === 0) {
          var ndc = invIdToNdc[invId];
          if (ndc) candidates = trackerByInvId["NDC:" + ndc] || [];
        }
        if (candidates.length === 0 || !orderDateMs) return null;
        var best = null, bestDelta = Infinity;
        candidates.forEach(function(t) {
          if (!t.orderDateMs) return;
          var delta = Math.abs(t.orderDateMs - orderDateMs);
          if (delta < bestDelta && delta <= 14 * 86400000) { bestDelta = delta; best = t; }
        });
        return best;
      }
      // Build final map from Open PO Lines, enriched with ETA where possible
      var map = {};
      if (openPoJson && openPoJson.data) {
        openPoJson.data.forEach(function(row) {
          var invId = (row.InventoryID || "").trim();
          if (!invId) return;
          var whCode = (row.Warehouse || "").trim();
          // Skip warehouses we don't work with (e.g. EXP-NJ and any other EXP- prefixed)
          if (whCode.indexOf("EXP") === 0) return;
          var orderQty = parseFloat(row.OrderQty) || 0;
          var qtyReceived = parseFloat(row.QtyOnReceipts) || 0;
          var outstanding = orderQty - qtyReceived;
          var po = (row.OrderNbr || "").trim();
          var orderDate = row.OrderDate || "";
          var orderDateMs = parseDateLoose(orderDate);
          // ETA resolution priority:
          // 1) Hills KV (matches by Acumatica PO# directly)
          // 2) Tracker sheet (matches by Inventory ID or NDC-resolved Inventory ID, within 14 days of Order Date)
          var eta = "";
          var etaSource = "";
          if (po && hillsMeta[po]) {
            eta = hillsMeta[po];
            etaSource = "Hills KV";
          } else {
            var best = bestTrackerEta(invId, orderDateMs);
            if (best) { eta = best.eta; etaSource = best.source; }
          }
          if (!map[invId]) map[invId] = [];
          map[invId].push({
            wh: row.Warehouse || "",
            po: po,
            vendorRef: (row.VendorRef || "").trim(),
            orderDate: orderDate,
            expectedArrival: eta,
            etaSource: etaSource,
            orderQty: orderQty,
            qtyReceived: qtyReceived,
            received: outstanding <= 0,
          });
        });
      }
      setOrderMap(map);
      var ts = (openPoJson && openPoJson._cachedAt) || Date.now();
      setOrderMapLastFetched(ts);
      setOrderMapCacheHit(openPoJson && openPoJson._cache === "hit");
      setOrderMapLoading(false);
    });
  }
  useEffect(function() { loadOrderMap(false); }, [cred, tab]);
  var _fuzeData = useState([]), fuzeData = _fuzeData[0], setFuzeData = _fuzeData[1];
  var _ggmData = useState([]), ggmData = _ggmData[0], setGgmData = _ggmData[1];
  var _cgpData = useState([]), cgpData = _cgpData[0], setCgpData = _cgpData[1];
  var _ctData = useState([]), ctData = _ctData[0], setCtData = _ctData[1];
  var _phData = useState([]), phData = _phData[0], setPhData = _phData[1];
  var _fuzeName = useState(null), fuzeName = _fuzeName[0], setFuzeName = _fuzeName[1];
  var _ggmName = useState(null), ggmName = _ggmName[0], setGgmName = _ggmName[1];
  var _cgpName = useState(null), cgpName = _cgpName[0], setCgpName = _cgpName[1];
  var _ctName = useState(null), ctName = _ctName[0], setCtName = _ctName[1];
  var _phName = useState(null), phName = _phName[0], setPhName = _phName[1];
  var _allWhse = useState([]), allWhseData = _allWhse[0], setAllWhseData = _allWhse[1];
  var _allWhseName = useState(null), allWhseName = _allWhseName[0], setAllWhseName = _allWhseName[1];
  var _totals = useState({}), totalsByVendor = _totals[0], setTotalsByVendor = _totals[1];
  var _awSearch = useState(""), allWhseSearch = _awSearch[0], setAllWhseSearch = _awSearch[1];
  var _awSort = useState({ col: null, dir: "asc" }), allWhseSort = _awSort[0], setAllWhseSort = _awSort[1];
  var _search = useState(""), search = _search[0], setSearch = _search[1];
  var _whFilter = useState("all"), whFilter = _whFilter[0], setWhFilter = _whFilter[1];
  var _sort = useState({ col: "warehouse", dir: "asc" }), sortState = _sort[0], setSortState = _sort[1];
  var _notes = useState({}), notes = _notes[0], setNotes = _notes[1];
  var _notesLoaded = useState(false), notesLoaded = _notesLoaded[0], setNotesLoaded = _notesLoaded[1];
  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);
  var OOS_KV_KEY = "oos-notes-shared";
  var OOS_DATA_KEY = "oos-data-shared";
  var OOS_ALLWHSE_KEY = "oos-allwhse-shared";
  var OOS_TOTALS_KEY = "oos-totals-shared";
  var OOS_LASTPULL_KEY = "oos-lastpull-shared";
  var OOS_NOTES_PERM_KEY = "oos-notes-permanent";
  var OOS_NOTES_MISS_KEY = "oos-notes-misscount";
  var NOTE_EXPIRY_MISSES = 7; // Note clears when item has been missing from this many uploads in a row
  // Legacy keys (read-only, for one-time migration of surviving notes)
  var OOS_PNOTES_KEY = "oos-persistent-notes";
  var OOS_PREV_NOTES_KEY = "oos-previous-notes";
  var OOS_PREV_ITEMS_KEY = "oos-previous-items";
  var _permNotes = useState({}), permNotes = _permNotes[0], setPermNotes = _permNotes[1];
  var _missCount = useState({}), missCount = _missCount[0], setMissCount = _missCount[1];
  var _prevItems = useState({}), prevItems = _prevItems[0], setPrevItems = _prevItems[1];
  var _snapBusy = useState(false), snapBusy = _snapBusy[0], setSnapBusy = _snapBusy[1];

  // Manually trigger the daily OOS-history snapshot. It runs entirely server-side
  // via the service-account cron; ?force=1 bypasses the once-a-day guard.
  async function snapshotToHistory() {
    setSnapBusy(true);
    try {
      var resp = await fetch("/api/cron/oos-history?force=1", { cache: "no-store" });
      var data = await resp.json();
      if (data && data.ok) { toast("Saved " + (data.appended != null ? data.appended : 0) + " rows to OOS history."); }
      else { toast("History save failed: " + ((data && data.error) || "unknown"), "error"); }
    } catch (e) { toast("History save failed: " + (e && e.message ? e.message : e), "error"); }
    finally { setSnapBusy(false); }
  }

  function getDailyReset() {
    var now = new Date();
    var et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
    var day = et.getDay(); // 0=Sun, 1=Mon, 6=Sat
    // Find the most recent weekday 5am reset
    var reset = new Date(et); reset.setHours(5, 0, 0, 0);
    if (et < reset) reset.setDate(reset.getDate() - 1);
    // Walk back past weekends
    while (reset.getDay() === 0 || reset.getDay() === 6) {
      reset.setDate(reset.getDate() - 1);
    }
    return reset.getTime();
  }

  useEffect(function() {
    var m = true;
    // Load notes
    kvGet(OOS_KV_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m) return;
      if (d && d.data) {
        var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
        var savedAt = parsed._savedAt || 0;
        var resetTime = getDailyReset();
        if (savedAt < resetTime) { setNotes({}); kvPost(OOS_KV_KEY, { _savedAt: Date.now() }); }
        else { delete parsed._savedAt; setNotes(parsed); }
      }
      setNotesLoaded(true);
    }).catch(function() { setNotesLoaded(true); });
    // Load CSV data
    kvGet(OOS_DATA_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      var resetTime = getDailyReset();
      if (parsed._savedAt && parsed._savedAt < resetTime) {
        // Save manufacturer numbers as previous items before wiping
        var prevIds = {};
        if (parsed.fuze) parsed.fuze.forEach(function(r) { prevIds["fuzerx:" + r.MANUFACTURER_NO] = true; });
        if (parsed.ggm) parsed.ggm.forEach(function(r) { prevIds["gogomeds:" + r.MANUFACTURER_NO] = true; });
        if (parsed.cgp) parsed.cgp.forEach(function(r) { prevIds["cgp:" + r.MANUFACTURER_NO] = true; });
        // Only rotate prevItems if current data actually has rows — otherwise keep whatever's already in prev
        if (Object.keys(prevIds).length > 0) {
          kvPost(OOS_PREV_ITEMS_KEY, prevIds);
          setPrevItems(prevIds);
        }
        kvPost(OOS_DATA_KEY, { _savedAt: Date.now() });
        return;
      }
      // Re-split the cached buckets under the CURRENT vendor aliases so an alias
      // change (e.g. dropping Hill's from CGP) takes effect on reload without
      // needing a re-fetch. Cached buckets can overlap, so dedupe by Mfr No +
      // product line before re-splitting.
      var combined = [], seen = {};
      ["fuze", "ggm", "cgp", "ct", "ph"].forEach(function(k) {
        (parsed[k] || []).forEach(function(row) {
          var id = String(row.MANUFACTURER_NO == null ? "" : row.MANUFACTURER_NO) + "|" + String(row.PRODUCT_LINE_NAME == null ? "" : row.PRODUCT_LINE_NAME);
          if (seen[id]) return;
          seen[id] = 1; combined.push(row);
        });
      });
      if (combined.length > 0) {
        var sp0 = splitByVendor(combined);
        var nm0 = parsed.fuzeName || parsed.cgpName || parsed.ggmName || "Loaded from cloud";
        setFuzeData(sp0.fuze); setFuzeName(parsed.fuzeName || nm0);
        setGgmData(sp0.ggm); setGgmName(parsed.ggmName || nm0);
        setCgpData(sp0.cgp); setCgpName(parsed.cgpName || nm0);
        setCtData(sp0.ct); setCtName(parsed.ctName || nm0);
        setPhData(sp0.ph); setPhName(parsed.phName || nm0);
      }
    }).catch(function() {});
    // Load table 2 (All Warehouse-Manufacturer Nos OOS)
    kvGet(OOS_ALLWHSE_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      if (parsed.rows && parsed.rows.length > 0) { setAllWhseData(parsed.rows.map(deriveAllWhse)); setAllWhseName(parsed.name || "Loaded from cloud"); }
    }).catch(function() {});
    kvGet(OOS_TOTALS_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      if (parsed.totals) setTotalsByVendor(parsed.totals);
    }).catch(function() {});
    kvGet(OOS_LASTPULL_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      if (parsed && parsed.at) setLastPull({ at: parsed.at, by: parsed.by || "" });
    }).catch(function() {});
    // Load previous items
    kvGet(OOS_PREV_ITEMS_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      setPrevItems(parsed);
    }).catch(function() {});
    // Load permanent notes + miss count map. On very first run (perm key doesn't exist), do a
    // one-time migration from the old pNotes + prevNotes buckets so surviving notes carry over.
    // No time-based sweep — miss count only changes when a new CSV is uploaded.
    Promise.all([
      kvGet(OOS_NOTES_PERM_KEY).then(function(r) { return r.ok ? r.json() : null; }),
      kvGet(OOS_PNOTES_KEY).then(function(r) { return r.ok ? r.json() : null; }),
      kvGet(OOS_PREV_NOTES_KEY).then(function(r) { return r.ok ? r.json() : null; }),
      kvGet(OOS_NOTES_MISS_KEY).then(function(r) { return r.ok ? r.json() : null; })
    ]).then(function(results) {
      if (!m) return;
      var permRaw = results[0] && results[0].data ? (typeof results[0].data === "string" ? JSON.parse(results[0].data) : results[0].data) : null;
      var missRaw = results[3] && results[3].data ? (typeof results[3].data === "string" ? JSON.parse(results[3].data) : results[3].data) : {};
      delete missRaw._savedAt;
      if (permRaw && Object.keys(permRaw).filter(function(k) { return k !== "_savedAt"; }).length > 0) {
        // Already migrated — just load
        delete permRaw._savedAt;
        setPermNotes(permRaw);
      } else {
        // First-ever load — merge from legacy buckets
        var legacyPrev = results[2] && results[2].data ? (typeof results[2].data === "string" ? JSON.parse(results[2].data) : results[2].data) : {};
        var legacyCur = results[1] && results[1].data ? (typeof results[1].data === "string" ? JSON.parse(results[1].data) : results[1].data) : {};
        delete legacyPrev._savedAt; delete legacyCur._savedAt;
        var merged = Object.assign({}, legacyPrev, legacyCur);
        setPermNotes(merged);
        // Seed missCount = 0 for migrated notes
        Object.keys(merged).forEach(function(k) { if (missRaw[k] === undefined) missRaw[k] = 0; });
        kvPost(OOS_NOTES_PERM_KEY, Object.assign({}, merged, { _savedAt: Date.now() })).catch(function() {});
        kvPost(OOS_NOTES_MISS_KEY, Object.assign({}, missRaw, { _savedAt: Date.now() })).catch(function() {});
      }
      setMissCount(missRaw);
    }).catch(function() {});
    return function() { m = false; };
  }, []);

  useEffect(function() {
    // Notes aren't time-critical (unlike PO fetches), so poll every 60s instead of 8s
    // — ~7.5x less KV bandwidth. Also skip the state update unless _savedAt changed,
    // so we don't needlessly re-render when nothing is new.
    var lastNotesSaved = null, lastPermSaved = null;
    var iv = setInterval(function() {
      kvGet(OOS_KV_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
        if (d && d.data) {
          var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
          var sa = parsed._savedAt || 0;
          if (sa !== lastNotesSaved) { lastNotesSaved = sa; delete parsed._savedAt; setNotes(parsed); }
        }
      }).catch(function() {});
      kvGet(OOS_NOTES_PERM_KEY).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
        if (d && d.data) {
          var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
          var sa = parsed._savedAt || 0;
          if (sa !== lastPermSaved) { lastPermSaved = sa; delete parsed._savedAt; setPermNotes(parsed); }
        }
      }).catch(function() {});
    }, 60000);
    return function() { clearInterval(iv); };
  }, []);

  var WH_MAP = { "TRUEPILL_BROOKLYN": "Brooklyn", "TRUEPILL_OHIO": "Ohio", "TRUEPILL_HAYWARD": "Hayward", "TRUEPILL_OHIO_FAIRFIELD": "Firebird", "TRUEPILL_DALLAS": "Dallas", "TRUEPILL_TEXAS": "Dallas", "TRUEPILL_LONG_ISLAND": "Long Island", "TRUEPILL_NEW_YORK_LONG_ISLAND": "Long Island", "TRUEPILL_SAN_DIEGO": "San Diego", "TRUEPILL_CALIFORNIA_SAN_DIEGO": "San Diego", "GOGOMEDS_KY": "Kentucky", "GOGOMEDS_AZ": "Arizona", "GOGOMEDS_KENTUCKY": "Kentucky", "GOGOMEDS_ARIZONA": "Arizona", "HILLS_CGP_WAREHOUSE_CA": "Hills CA", "HILLS_CGP_WAREHOUSE_NJ": "Hills NJ", "HILLS_CGP_WAREHOUSE_FL": "Hills FL", "HILLS_CGP_WAREHOUSE_TX": "Hills TX", "PHILLIPS_EASTON_PA": "Phillips PA", "PHILLIPS_AURORA_CO": "Phillips CO", "PHILLIPS_SPARTANBURG_SC": "Phillips SC" };
  function mapWH(slug) { return WH_MAP[slug] || slug || "—"; }
  function splitList(s) { return String(s == null ? "" : s).split(",").map(function(x) { return x.trim(); }).filter(Boolean); }
  function deriveOOS(r) {
    r._vendors = splitList(r.OOS_VENDOR_NAMES);
    r._whSlugs = splitList(r.WAREHOUSE_SLUGS);
    var seen = {}, whs = [];
    r._whSlugs.forEach(function(s) { var d = mapWH(s); if (!seen[d]) { seen[d] = 1; whs.push(d); } });
    r._whs = whs;
    return r;
  }
  // Table 2 (OOS_ALLWHSENOSOOS): one row per warehouse-manufacturer, single VENDOR_NAME/WAREHOUSE_SLUG.
  function deriveAllWhse(r) {
    r._vendor = String(r.VENDOR_NAME == null ? "" : r.VENDOR_NAME).trim();
    r._wh = mapWH(String(r.WAREHOUSE_SLUG == null ? "" : r.WAREHOUSE_SLUG).trim());
    return r;
  }
  // Maps the raw OOS_VENDOR_NAMES values to a tab. A vendor name matches a tab
  // if it contains any of that tab's aliases (case-insensitive). Easy to extend:
  // add more vendor names to a tab's list as the channel mappings are confirmed.
  var TAB_VENDORS = {
    fuzerx: ["fuzerx", "fuze"],
    gogomeds: ["gogomeds", "gogo"],
    cgp: ["central garden", "cgp"],
    phillips: ["phillips", "philips"],
    caretria: ["caretria", "caretia"]
  };
  function vendorMatch(vendors, vendorTab) {
    var aliases = TAB_VENDORS[vendorTab] || [];
    return (vendors || []).some(function(v) {
      var t = String(v).toLowerCase().trim();
      return aliases.some(function(a) { return t.indexOf(a) >= 0; });
    });
  }
  // Canonical vendor name per tab, used to look up the totals denominator.
  var TAB_VENDOR_LABEL = { fuzerx: "FuzeRx", gogomeds: "GoGoMeds", cgp: "Central Garden & Pet", phillips: "Phillips", caretria: "Caretria" };
  // Build a { vendorName(lowercased): total } map from TOTALITEMSEVER rows.
  function buildTotals(rows) {
    var m = {};
    (rows || []).forEach(function(r) {
      var v = String(r.VENDOR_NAME == null ? "" : r.VENDOR_NAME).trim().toLowerCase();
      var n = parseFloat(String(r.TOTAL_MNO_VENDOR_PAIRS == null ? "" : r.TOTAL_MNO_VENDOR_PAIRS).replace(/,/g, ""));
      if (v) m[v] = isNaN(n) ? 0 : n;
    });
    return m;
  }
  function splitByVendor(rows) {
    var fuze = [], ggm = [], cgp = [], ct = [], ph = [];
    (rows || []).forEach(function(r) {
      deriveOOS(r);
      if (vendorMatch(r._vendors, "fuzerx")) fuze.push(r);
      if (vendorMatch(r._vendors, "gogomeds")) ggm.push(r);
      if (vendorMatch(r._vendors, "cgp")) cgp.push(r);
      if (vendorMatch(r._vendors, "phillips")) ph.push(r);
      if (vendorMatch(r._vendors, "caretria")) ct.push(r);
    });
    return { fuze: fuze, ggm: ggm, cgp: cgp, ct: ct, ph: ph };
  }
  function whStyle(d) {
    var bg = d === "Brooklyn" ? "var(--tint-blue,#EFF6FF)" : d === "Ohio" ? "var(--tint-green,#ECFDF5)" : d === "Hayward" ? "var(--tint-amber,#FFF7ED)" : d === "Dallas" ? "#ECFEFF" : d === "Long Island" ? "#EEF2FF" : d === "San Diego" ? "var(--tint-amber,#FFF7ED)" : d === "Firebird" ? "var(--tint-purple,#F5F3FF)" : d === "Kentucky" ? "var(--tint-purple,#F5F3FF)" : d === "Arizona" ? "#FDF2F8" : d === "Hills CA" ? "#FEF9C3" : d === "Hills NJ" ? "#E0F2FE" : d === "Hills FL" ? "#FFE4E6" : d === "Hills TX" ? "#CCFBF1" : "var(--border-soft,#F3F4F6)";
    var color = d === "Brooklyn" ? "#2563EB" : d === "Ohio" ? "#059669" : d === "Hayward" ? "#D97706" : d === "Dallas" ? "#0891B2" : d === "Long Island" ? "#6366F1" : d === "San Diego" ? "#F97316" : d === "Firebird" ? "#7C3AED" : d === "Kentucky" ? "#7C3AED" : d === "Arizona" ? "#DB2777" : d === "Hills CA" ? "#A16207" : d === "Hills NJ" ? "#0369A1" : d === "Hills FL" ? "#BE123C" : d === "Hills TX" ? "#0F766E" : "#6B7280";
    return { bg: bg, color: color };
  }


  function updateNote(key, field, value) {
    if (field === "note") {
      // Permanent notes — no rotation, persist indefinitely
      var pu = Object.assign({}, permNotes); pu[key] = value; setPermNotes(pu);
      kvPost(OOS_NOTES_PERM_KEY, Object.assign({}, pu, { _savedAt: Date.now() })).catch(function() {});
    } else {
      // SD/BO go to daily-reset storage
      var u = Object.assign({}, notes); u[key] = Object.assign({}, u[key] || {}); u[key][field] = value; setNotes(u);
      var toSave = Object.assign({}, u, { _savedAt: Date.now() }); kvPost(OOS_KV_KEY, toSave).catch(function() {});
    }
  }

  function parseCSV(text) {
    var lines = text.split("\n").filter(function(l) { return l.trim(); });
    if (lines.length < 2) return [];
    var headers = lines[0].split(",").map(function(h) { return h.trim().replace(/^"|"$/g, ""); });
    var rows = [];
    for (var i = 1; i < lines.length; i++) {
      var vals = []; var cur = ""; var inQuote = false;
      for (var c = 0; c < lines[i].length; c++) { var ch = lines[i][c]; if (ch === '"') { inQuote = !inQuote; } else if (ch === ',' && !inQuote) { vals.push(cur.trim()); cur = ""; } else { cur += ch; } }
      vals.push(cur.trim());
      var obj = {}; headers.forEach(function(h, hi) { obj[h] = vals[hi] || ""; }); deriveOOS(obj); rows.push(obj);
    }
    return rows;
  }

  function saveDataToKV(fuze, fuzeFn, ggm, ggmFn, cgp, cgpFn, ct, ctFn, ph, phFn) {
    kvPost(OOS_DATA_KEY, { fuze: fuze, fuzeName: fuzeFn, ggm: ggm, ggmName: ggmFn, cgp: cgp, cgpName: cgpFn, ct: ct, ctName: ctFn, ph: ph, phName: phFn, _savedAt: Date.now() }).catch(function() {});
  }

  // Pure: given current miss/notes maps, compute the updated maps for one vendor's
  // upload. No state writes, so it can be chained across vendors (e.g. a single
  // Snowflake fetch that loads all tabs at once) before one combined state update.
  function computeMissUpdate(rows, vendorTab, missIn, notesIn) {
    var prefix = vendorTab + ":";
    var seenKeys = {};
    (rows || []).forEach(function(r) {
      seenKeys[vendorTab + ":" + r.MANUFACTURER_NO] = true;
    });
    var newMiss = Object.assign({}, missIn);
    var newNotes = Object.assign({}, notesIn);
    var notesChanged = false;
    Object.keys(newNotes).forEach(function(k) {
      if (k.indexOf(prefix) !== 0) return; // only touch keys for this vendor
      if (seenKeys[k]) {
        newMiss[k] = 0;
      } else {
        var c = (newMiss[k] || 0) + 1;
        if (c >= NOTE_EXPIRY_MISSES) {
          delete newNotes[k];
          delete newMiss[k];
          notesChanged = true;
        } else {
          newMiss[k] = c;
        }
      }
    });
    // Initialize missCount = 0 for new keys in this upload (items with no note yet)
    Object.keys(seenKeys).forEach(function(k) { if (newMiss[k] === undefined) newMiss[k] = 0; });
    return { miss: newMiss, notes: newNotes, notesChanged: notesChanged };
  }

  function applyUploadToMissCount(rows, vendorTab) {
    var u = computeMissUpdate(rows, vendorTab, missCount, permNotes);
    setMissCount(u.miss);
    var now = Date.now();
    kvPost(OOS_NOTES_MISS_KEY, Object.assign({}, u.miss, { _savedAt: now })).catch(function() {});
    if (u.notesChanged) {
      setPermNotes(u.notes);
      kvPost(OOS_NOTES_PERM_KEY, Object.assign({}, u.notes, { _savedAt: now })).catch(function() {});
    }
  }

  function handleFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(e) {
      var rows = parseCSV(e.target.result);
      var nm = file.name;
      // Auto-detect which table this CSV belongs to by its columns.
      var sample = rows[0] || {};
      if ("TOTAL_MNO_VENDOR_PAIRS" in sample) {
        var m2 = buildTotals(rows);
        setTotalsByVendor(m2);
        kvPost(OOS_TOTALS_KEY, { totals: m2, _savedAt: Date.now() }).catch(function() {});
        toast("Loaded vendor totals (" + rows.length + " vendors) from " + file.name);
        return;
      }
      var isAllWhse = ("VENDOR_NAME" in sample || "WAREHOUSE_SLUG" in sample) && !("OOS_VENDOR_NAMES" in sample);
      if (isAllWhse) {
        rows.forEach(deriveAllWhse);
        setAllWhseData(rows); setAllWhseName(nm);
        kvPost(OOS_ALLWHSE_KEY, { rows: rows, name: nm, _savedAt: Date.now() }).catch(function() {});
        setWhFilter("all"); setSearch("");
        toast("Loaded " + rows.length + " rows into All Warehouse-Manufacturer Nos OOS from " + file.name);
        return;
      }
      var sp = splitByVendor(rows);
      setFuzeData(sp.fuze); setFuzeName(nm);
      setGgmData(sp.ggm); setGgmName(nm);
      setCgpData(sp.cgp); setCgpName(nm);
      setCtData(sp.ct); setCtName(nm);
      setPhData(sp.ph); setPhName(nm);
      saveDataToKV(sp.fuze, nm, sp.ggm, nm, sp.cgp, nm, sp.ct, nm, sp.ph, nm);
      var now = Date.now();
      var u1 = computeMissUpdate(sp.fuze, "fuzerx", missCount, permNotes);
      var u2 = computeMissUpdate(sp.ggm, "gogomeds", u1.miss, u1.notes);
      var u3 = computeMissUpdate(sp.cgp, "cgp", u2.miss, u2.notes);
      var u4 = computeMissUpdate(sp.ct, "caretria", u3.miss, u3.notes);
      var u5 = computeMissUpdate(sp.ph, "phillips", u4.miss, u4.notes);
      setMissCount(u5.miss);
      kvPost(OOS_NOTES_MISS_KEY, Object.assign({}, u5.miss, { _savedAt: now })).catch(function() {});
      if (u1.notesChanged || u2.notesChanged || u3.notesChanged || u4.notesChanged || u5.notesChanged) {
        setPermNotes(u5.notes);
        kvPost(OOS_NOTES_PERM_KEY, Object.assign({}, u5.notes, { _savedAt: now })).catch(function() {});
      }
      setWhFilter("all"); setSearch("");
      toast("Loaded " + rows.length + " OOS products from " + file.name);
    };
    reader.readAsText(file);
  }

  function loadFromSnowflake() {
    setSfLoading(true);
    // Table 2 (All Warehouse-Manufacturer Nos OOS) loads independently of table 1.
    fetch("/api/oos-allwhse-nos-oos", { cache: "no-store" }).then(function(r) { return r.json(); }).then(function(d2) {
      if (d2 && d2.ok) {
        var rows2 = (d2.rows || []).map(deriveAllWhse);
        var nm2 = "Snowflake · " + new Date().toLocaleString();
        setAllWhseData(rows2); setAllWhseName(nm2);
        kvPost(OOS_ALLWHSE_KEY, { rows: rows2, name: nm2, _savedAt: Date.now() }).catch(function() {});
      }
    }).catch(function() {});
    // Totals (TOTALITEMSEVER) for the % Mfr Nos OOS denominator.
    fetch("/api/oos-total-items-ever", { cache: "no-store" }).then(function(r) { return r.json(); }).then(function(dt) {
      if (dt && dt.ok) {
        var m = buildTotals(dt.rows || []);
        setTotalsByVendor(m);
        kvPost(OOS_TOTALS_KEY, { totals: m, _savedAt: Date.now() }).catch(function() {});
      }
    }).catch(function() {});
    fetch("/api/oos-vendor-report", { cache: "no-store" }).then(function(r) { return r.json(); }).then(function(d) {
      if (!d || !d.ok) { setSfLoading(false); toast("Snowflake fetch failed: " + ((d && (d.message || d.hint || d.error)) || "unknown error"), "error"); return; }
      var all = d.rows || [];
      var sp = splitByVendor(all);
      var fuze = sp.fuze, ggm = sp.ggm, cgp = sp.cgp, ct = sp.ct, ph = sp.ph;
      var dropped = all.filter(function(r) { return !(vendorMatch(r._vendors, "fuzerx") || vendorMatch(r._vendors, "gogomeds") || vendorMatch(r._vendors, "cgp") || vendorMatch(r._vendors, "phillips") || vendorMatch(r._vendors, "caretria")); }).length;
      var nm = "Snowflake · " + new Date().toLocaleString();
      setFuzeData(fuze); setFuzeName(nm);
      setGgmData(ggm); setGgmName(nm);
      setCgpData(cgp); setCgpName(nm);
      setCtData(ct); setCtName(nm);
      setPhData(ph); setPhName(nm);
      saveDataToKV(fuze, nm, ggm, nm, cgp, nm, ct, nm, ph, nm);
      // Chain miss-count updates across all vendors into ONE state write.
      var now = Date.now();
      var u1 = computeMissUpdate(fuze, "fuzerx", missCount, permNotes);
      var u2 = computeMissUpdate(ggm, "gogomeds", u1.miss, u1.notes);
      var u3 = computeMissUpdate(cgp, "cgp", u2.miss, u2.notes);
      var u4 = computeMissUpdate(ct, "caretria", u3.miss, u3.notes);
      var u5 = computeMissUpdate(ph, "phillips", u4.miss, u4.notes);
      setMissCount(u5.miss);
      kvPost(OOS_NOTES_MISS_KEY, Object.assign({}, u5.miss, { _savedAt: now })).catch(function() {});
      if (u1.notesChanged || u2.notesChanged || u3.notesChanged || u4.notesChanged || u5.notesChanged) {
        setPermNotes(u5.notes);
        kvPost(OOS_NOTES_PERM_KEY, Object.assign({}, u5.notes, { _savedAt: now })).catch(function() {});
      }
      setWhFilter("all"); setSearch("");
      setSfLoading(false);
      var pulledAt = Date.now(), pulledBy = cred && cred.username ? cred.username : "";
      setLastPull({ at: pulledAt, by: pulledBy });
      kvPost(OOS_LASTPULL_KEY, { at: pulledAt, by: pulledBy, _savedAt: pulledAt }).catch(function() {});
      toast("Loaded " + (fuze.length + ggm.length + cgp.length + ct.length) + " OOS items from Snowflake" + (dropped > 0 ? " (" + dropped + " other-vendor rows skipped)" : ""));
    }).catch(function(e) { setSfLoading(false); toast("Snowflake fetch error: " + (e && e.message || e), "error"); });
  }

  function uploadZone() {
    return <div style={Object.assign({}, S.card, { textAlign: "center", padding: 40 })}>
      <div onDragOver={function(e) { e.preventDefault(); }} onDrop={function(e) { e.preventDefault(); if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); }} style={{ border: "2px dashed #E5E7EB", borderRadius: 12, padding: 40, cursor: "pointer" }} onClick={function() { var inp = document.createElement("input"); inp.type = "file"; inp.accept = ".csv"; inp.onchange = function(e) { handleFile(e.target.files[0]); }; inp.click(); }}>
        <div style={{ fontSize: 32, marginBottom: 8 }}>{"📄"}</div>
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-2,#374151)", marginBottom: 4 }}>Upload OOS CSV (all vendors)</div>
        <div style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)" }}>{"Drag and drop or click to browse · or Fetch from Snowflake above"}</div>
      </div>
    </div>;
  }

  var data = tab === "fuzerx" ? fuzeData : tab === "cgp" ? cgpData : tab === "phillips" ? phData : tab === "caretria" ? ctData : ggmData;
  var currentName = tab === "fuzerx" ? fuzeName : tab === "cgp" ? cgpName : tab === "phillips" ? phName : tab === "caretria" ? ctName : ggmName;
  var _sdIds = useState({}), sdIds = _sdIds[0], setSdIds = _sdIds[1];
  var _boIds = useState({}), boIds = _boIds[0], setBoIds = _boIds[1];
  var _sfLoading = useState(false), sfLoading = _sfLoading[0], setSfLoading = _sfLoading[1];
  var _lastPull = useState(null), lastPull = _lastPull[0], setLastPull = _lastPull[1];
  useEffect(function() {
    // Try localStorage first
    var cached = sGet("tracker-short-dating");
    if (cached && cached.data && cached.data.length > 0) {
      var ids = {}; cached.data.forEach(function(r) { if (r.InventoryID) ids[String(r.InventoryID)] = true; }); setSdIds(ids);
    }
    // Then try KV for fresher data
    kvGet("tracker-shared-short-dating").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (d && d.data && d.data.data && d.data.data.length > 0) {
        var ids = {}; d.data.data.forEach(function(r) { if (r.InventoryID) ids[String(r.InventoryID)] = true; }); setSdIds(ids);
        sSet("tracker-short-dating", d.data);
      }
    }).catch(function() {});
    // Backorder feed (mirrors short-dating) -> powers the BO auto-check
    var cachedBO = sGet("tracker-backorder");
    if (cachedBO && cachedBO.data && cachedBO.data.length > 0) {
      var bids = {}; cachedBO.data.forEach(function(r) { if (r.InventoryID) bids[String(r.InventoryID)] = true; }); setBoIds(bids);
    }
    kvGet("tracker-shared-backorder").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (d && d.data && d.data.data && d.data.data.length > 0) {
        var bids = {}; d.data.data.forEach(function(r) { if (r.InventoryID) bids[String(r.InventoryID)] = true; }); setBoIds(bids);
        sSet("tracker-backorder", d.data);
      }
    }).catch(function() {});
  }, []);
  var warehouses = useMemo(function() { var w = {}; data.forEach(function(r) { (r._whs || []).forEach(function(x) { w[x] = 1; }); }); return Object.keys(w).sort(); }, [data]);

  var filtered = useMemo(function() {
    var d = data.slice();
    if (whFilter !== "all") d = d.filter(function(r) { return (r._whs || []).indexOf(whFilter) >= 0; });
    if (search) { var s = search.toLowerCase(); d = d.filter(function(r) { return (r.PRODUCT_LINE_NAME || "").toLowerCase().indexOf(s) >= 0 || (r.MANUFACTURER_NAME || "").toLowerCase().indexOf(s) >= 0 || (r.MANUFACTURER_NO || "").toLowerCase().indexOf(s) >= 0; }); }
    var col = sortState.col; var dir = sortState.dir;
    d.sort(function(a, b) { var va, vb; var nkA = tab + ":" + a.MANUFACTURER_NO; var nkB = tab + ":" + b.MANUFACTURER_NO; var nA = notes[nkA] || {}; var nB = notes[nkB] || {}; if (col === "warehouse") { va = (a._whs || []).join(","); vb = (b._whs || []).join(","); } else if (col === "manufacturer") { va = a.MANUFACTURER_NAME; vb = b.MANUFACTURER_NAME; } else if (col === "product") { va = a.PRODUCT_LINE_NAME; vb = b.PRODUCT_LINE_NAME; } else if (col === "status") { va = a.SUPPLY_STATUS; vb = b.SUPPLY_STATUS; } else if (col === "sd") { va = (nA.sd !== undefined ? nA.sd : sdIds[String(a.MANUFACTURER_NO)]) ? 1 : 0; vb = (nB.sd !== undefined ? nB.sd : sdIds[String(b.MANUFACTURER_NO)]) ? 1 : 0; return dir === "desc" ? vb - va : va - vb; } else if (col === "bo") { va = (nA.bo !== undefined ? nA.bo : boIds[String(a.MANUFACTURER_NO)]) ? 1 : 0; vb = (nB.bo !== undefined ? nB.bo : boIds[String(b.MANUFACTURER_NO)]) ? 1 : 0; return dir === "desc" ? vb - va : va - vb; } else if (col === "oos") { va = prevItems[tab + ":" + a.MANUFACTURER_NO] ? 1 : 0; vb = prevItems[tab + ":" + b.MANUFACTURER_NO] ? 1 : 0; return dir === "desc" ? vb - va : va - vb; } else { va = a.MANUFACTURER_NO; vb = b.MANUFACTURER_NO; } return dir === "desc" ? -(va || "").localeCompare(vb || "") : (va || "").localeCompare(vb || ""); });
    return d;
  }, [data, whFilter, search, sortState, notes, sdIds, boIds, prevItems]);

  function sortHeader(col, label) {
    var isSorted = sortState.col === col;
    return <th onClick={function() { setSortState(isSorted ? { col: col, dir: sortState.dir === "asc" ? "desc" : "asc" } : { col: col, dir: "asc" }); }} style={Object.assign({}, S.th, { cursor: "pointer", userSelect: "none" })}>{label}{isSorted ? (sortState.dir === "desc" ? " ▾" : " ▴") : ""}</th>;
  }

  function dataTable() {
    return <div>
      <div style={{ fontSize: 16, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 12 }}>Manufacturer Nos OOS in All Warehouses</div>
      <div style={{ display: "flex", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
        <div style={Object.assign({}, S.statCard, { background: "var(--tint-red,#FEF2F2)" })}><div style={{ fontSize: 11, color: "#C47070", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Total OOS</div><div style={{ fontSize: 28, fontWeight: 500, color: "#EF4444", marginTop: 6 }}>{data.length}</div></div>
        {(function() {
          var total = totalsByVendor[(TAB_VENDOR_LABEL[tab] || "").toLowerCase()];
          var pct = total ? (data.length / total * 100) : null;
          return <div style={Object.assign({}, S.statCard, { background: "var(--tint-amber,#FFF7ED)" })}><div style={{ fontSize: 11, color: "var(--warn-text,#B45309)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>% Mfr Nos OOS</div><div style={{ fontSize: 28, fontWeight: 500, color: "#EA580C", marginTop: 6 }}>{pct == null ? "—" : pct.toFixed(1) + "%"}</div><div style={{ fontSize: 11, color: "#9A6B3F", marginTop: 2 }}>{total ? (data.length + " / " + total) : "no total"}</div></div>;
        })()}
        {warehouses.map(function(wh) { var ct = data.filter(function(r) { return (r._whs || []).indexOf(wh) >= 0; }).length; return <div key={wh} style={Object.assign({}, S.statCard, { background: "var(--panel-2,#F9FAFB)" })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>{wh}</div><div style={{ fontSize: 28, fontWeight: 500, color: "var(--text-2,#374151)", marginTop: 6 }}>{ct}</div></div>; })}
      </div>
      <div style={{ display: "flex", gap: 10, marginBottom: 16, flexWrap: "wrap", alignItems: "center" }}>
        <input value={search} onChange={function(e) { setSearch(e.target.value); }} placeholder="Search..." style={Object.assign({}, S.inp, { padding: "8px 14px", width: 200 })} />
        <select value={whFilter} onChange={function(e) { setWhFilter(e.target.value); }} style={Object.assign({}, S.sel, { padding: "8px 30px 8px 12px" })}><option value="all">All Warehouses</option>{warehouses.map(function(w) { return <option key={w} value={w}>{w}</option>; })}</select>
        <div style={{ flex: 1 }} />
        <span style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)" }}>{filtered.length} of {data.length} items</span>
        <CacheStatus lastFetchedAt={orderMapLastFetched} cacheHit={orderMapCacheHit} refreshing={orderMapLoading} color={TOOL_COLOR} onRefresh={function() { loadOrderMap(true); }} />
        <button onClick={function() { setFuzeData([]); setFuzeName(null); setGgmData([]); setGgmName(null); setCgpData([]); setCgpName(null); setCtData([]); setCtName(null); setPhData([]); setPhName(null); saveDataToKV([], null, [], null, [], null, [], null, [], null); }} style={Object.assign({}, S.btn("ghost"), { padding: "6px 14px", fontSize: 12 })}><IconTrash /> Replace CSV</button>
      </div>
      <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto", maxHeight: "calc(100vh - 220px)" })}>
        <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
          <thead><tr>
            <th style={Object.assign({}, S.th, { minWidth: 360 })}>Notes</th>
            {sortHeader("sd", "SD")}
            {sortHeader("bo", "BO")}
            {sortHeader("oos", "OOS")}
            {sortHeader("id", "Mfr No.")}
            {sortHeader("manufacturer", "Manufacturer")}
            {sortHeader("product", "Product")}
            <th style={S.th}>Vendors</th>
            {sortHeader("warehouse", "Warehouse")}
            <th style={Object.assign({}, S.th, { minWidth: 220 })}>Order Status</th>
          </tr></thead>
          <tbody>{filtered.map(function(r, i) {
            var noteKey = tab + ":" + r.MANUFACTURER_NO;
            var n = notes[noteKey] || {};
            var autoSD = sdIds[String(r.MANUFACTURER_NO)] || false;
            var isSD = n.sd !== undefined ? n.sd : autoSD;
            var autoBO = boIds[String(r.MANUFACTURER_NO)] || false;
            var isBO = n.bo !== undefined ? n.bo : autoBO;
            var isOld = prevItems[tab + ":" + r.MANUFACTURER_NO];
            return <tr key={i}>
              <td style={S.td}><textarea value={permNotes[noteKey] !== undefined ? permNotes[noteKey] : ""} onChange={function(e) { updateNote(noteKey, "note", e.target.value); e.target.style.height = "auto"; e.target.style.height = e.target.scrollHeight + "px"; }} placeholder="Add notes..." rows={1} style={Object.assign({}, S.inp, { padding: "5px 10px", fontSize: 12, resize: "none", overflow: "hidden", minHeight: 32, lineHeight: "1.4", display: "block", width: "100%" })} ref={function(el) { if (el) { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; } }} /></td>
              <td style={Object.assign({}, S.td, { textAlign: "center" })}><button onClick={function() { updateNote(noteKey, "sd", !isSD); }} style={{ width: 20, height: 20, borderRadius: 4, border: isSD ? "2px solid #E879F9" : "2px solid #D1D5DB", background: isSD ? "#E879F9" : "var(--panel,#FFFFFF)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", transition: "all 0.15s" }}>{isSD && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}</button></td>
              <td style={Object.assign({}, S.td, { textAlign: "center" })}><button onClick={function() { updateNote(noteKey, "bo", !isBO); }} style={{ width: 20, height: 20, borderRadius: 4, border: isBO ? "2px solid #F97316" : "2px solid #D1D5DB", background: isBO ? "#F97316" : "var(--panel,#FFFFFF)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", transition: "all 0.15s" }}>{isBO && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}</button></td>
              <td style={Object.assign({}, S.td, { textAlign: "center" })}><span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 6, fontWeight: 600, background: isOld ? "var(--tint-amber,#FFF7ED)" : "var(--tint-green,#ECFDF5)", color: isOld ? "#D97706" : "#059669" }}>{isOld ? "Old" : "New"}</span></td>
              <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, fontWeight: 600, color: "var(--text-2,#374151)" })}>{r.MANUFACTURER_NO}</td>
              <td style={Object.assign({}, S.td, { color: "var(--text-2,#374151)" })}>{r.MANUFACTURER_NAME}</td>
              <td style={Object.assign({}, S.td, { color: "var(--text-2,#374151)", maxWidth: 300 })}>{r.PRODUCT_LINE_NAME}</td>
              <td style={S.td}><div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>{(r._vendors || []).map(function(v, vi) { return <span key={vi} style={{ fontSize: 11, padding: "2px 8px", borderRadius: 6, fontWeight: 500, background: "var(--tint-red,#FEF2F2)", color: "var(--err-text,#B91C1C)" }}>{v}</span>; })}</div></td>
              <td style={S.td}><div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>{(r._whs || []).map(function(w, wi) { var st = whStyle(w); return <span key={wi} style={{ fontSize: 11, padding: "2px 8px", borderRadius: 6, fontWeight: 500, background: st.bg, color: st.color }}>{w}</span>; })}</div></td>
              <td style={S.td}>{(function() {
                // Map OOS row's display warehouse to Acumatica warehouse codes
                var OOS_TO_ACU = { "Brooklyn": ["TP-NY"], "Ohio": ["TP-OH"], "Hayward": ["TP-CA"], "Dallas": ["TP-TX"], "Long Island": ["TP-LI"], "San Diego": ["TP-SD"], "Firebird": ["TP-OTC"], "Kentucky": ["GGM-KY"], "Arizona": ["GGM-AZ"], "Hills CA": ["HILL-CP-CA"], "Hills NJ": ["HILL-CP-NJ"], "Hills FL": ["HILL-CP-FL"], "Hills TX": ["HILL-CP-TX"] };
                var allowed = []; (r._whs || []).forEach(function(dn) { (OOS_TO_ACU[dn] || []).forEach(function(c) { if (allowed.indexOf(c) < 0) allowed.push(c); }); }); if (allowed.length === 0) allowed = null;
                var allMatches = orderMap[String(r.MANUFACTURER_NO)] || [];
                var matches = allowed ? allMatches.filter(function(m) { return allowed.indexOf((m.wh || "").trim().toUpperCase()) >= 0; }) : allMatches;
                if (matches.length === 0) return <span style={{ color: "var(--text-faint,#D1D5DB)", fontSize: 13 }}>{"—"}</span>;
                function fmtDate(s) {
                  if (!s) return "";
                  var iso = String(s).split("T")[0];
                  var parts = iso.split("-");
                  if (parts.length === 3) return parseInt(parts[1]) + "/" + parseInt(parts[2]) + "/" + parts[0].slice(2);
                  return s;
                }
                var pendingCount = matches.filter(function(m) { return !m.received; }).length;
                var allPending = pendingCount === matches.length;
                var allReceived = pendingCount === 0;
                var pillContent, pillBg, pillFg, dotBg;
                if (allReceived) { pillContent = "Received"; pillBg = "var(--tint-blue,#EFF6FF)"; pillFg = "#2563EB"; dotBg = "#3B82F6"; }
                else if (allPending) { pillContent = matches.length > 1 ? "On Order · " + matches.length + " POs" : "On Order"; pillBg = "var(--tint-green,#ECFDF5)"; pillFg = "#059669"; dotBg = "#10B981"; }
                else { pillContent = "On Order · " + pendingCount + " of " + matches.length; pillBg = "var(--tint-green,#ECFDF5)"; pillFg = "#059669"; dotBg = "#10B981"; }
                return <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 220 }}>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, fontWeight: 600, color: pillFg, background: pillBg, padding: "3px 8px", borderRadius: 999, width: "fit-content" }}>
                    <span style={{ width: 6, height: 6, borderRadius: "50%", background: dotBg }} />
                    {pillContent}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {matches.map(function(m, mi) {
                      var ordStr = m.orderDate ? fmtDate(m.orderDate) : "";
                      var etaStr = m.expectedArrival ? fmtDate(m.expectedArrival) : "";
                      return <div key={mi} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <span style={{ fontFamily: "monospace", fontSize: 11, fontWeight: 600, color: m.received ? "#9CA3AF" : "var(--text,#1F2937)", textDecoration: m.received ? "line-through" : "none" }}>{m.vendorRef || "—"}</span>
                        {m.po && <span style={{ fontFamily: "monospace", fontSize: 10, fontWeight: 500, color: "var(--text-faint,#9CA3AF)" }}>{m.po}</span>}
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                          {ordStr && <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, color: m.received ? "#9CA3AF" : "var(--text-2,#4B5563)", background: m.received ? "var(--panel-2,#F9FAFB)" : "var(--border-soft,#F3F4F6)", padding: "2px 7px", borderRadius: 999, whiteSpace: "nowrap" }}>
                            <span style={{ fontWeight: 600, opacity: 0.7 }}>Order Date</span>
                            <span style={{ fontWeight: 500 }}>{ordStr}</span>
                          </span>}
                          {etaStr && <span title={m.etaSource ? "ETA source: " + m.etaSource : ""} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, color: m.received ? "#9CA3AF" : "#9A3412", background: m.received ? "var(--panel-2,#F9FAFB)" : "#FFEDD5", padding: "2px 7px", borderRadius: 999, whiteSpace: "nowrap", cursor: m.etaSource ? "help" : "default" }}>
                            <span style={{ fontWeight: 700, opacity: 0.85 }}>ETA</span>
                            <span style={{ fontWeight: 600 }}>{etaStr}</span>
                          </span>}
                        </div>
                      </div>;
                    })}
                  </div>
                </div>;
              })()}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8 }}>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>{currentName ? "Source: " + currentName : ""}</div>
        <DownloadMenu rows={filtered} filename={"Manufacturer_Nos_OOS_All_Warehouses_" + tab} color={TOOL_COLOR} />
      </div>
    </div>;
  }

  function allWhseTable() {
    var vendorRows = allWhseData.filter(function(r) { return vendorMatch([r._vendor], tab); });
    var rows = vendorRows;
    if (allWhseSearch) {
      var s = allWhseSearch.toLowerCase();
      rows = rows.filter(function(r) {
        return (r.PRODUCT_LINE_NAME || "").toLowerCase().indexOf(s) >= 0
          || (r.MANUFACTURER_NAME || "").toLowerCase().indexOf(s) >= 0
          || (r.MANUFACTURER_NO || "").toLowerCase().indexOf(s) >= 0
          || (r._vendor || "").toLowerCase().indexOf(s) >= 0
          || (r._wh || "").toLowerCase().indexOf(s) >= 0
          || (r.VENDOR_SUPPLY_IDS || "").toLowerCase().indexOf(s) >= 0
          || (r.SUPPLY_STATUS || "").toLowerCase().indexOf(s) >= 0;
      });
    }
    // Column header -> the value used for sorting that column.
    var SORT_KEYS = {
      "Mfr No.": function(r) { return r.MANUFACTURER_NO; },
      "Manufacturer": function(r) { return r.MANUFACTURER_NAME; },
      "Product": function(r) { return r.PRODUCT_LINE_NAME; },
      "Vendor": function(r) { return r._vendor; },
      "Warehouse": function(r) { return r._wh; },
      "Supply IDs": function(r) { return r.VENDOR_SUPPLY_IDS; },
      "Order Status": function(r) { return r.SUPPLY_STATUS; }
    };
    if (allWhseSort.col && SORT_KEYS[allWhseSort.col]) {
      var getv = SORT_KEYS[allWhseSort.col];
      var dir = allWhseSort.dir === "desc" ? -1 : 1;
      rows = rows.slice().sort(function(a, b) {
        var va = getv(a), vb = getv(b);
        va = va == null ? "" : va; vb = vb == null ? "" : vb;
        var na = parseFloat(va), nb = parseFloat(vb);
        var bothNum = !isNaN(na) && !isNaN(nb) && String(va).trim() !== "" && String(vb).trim() !== "" && /^[0-9.,\-]+$/.test(String(va).trim()) && /^[0-9.,\-]+$/.test(String(vb).trim());
        if (bothNum) return (na - nb) * dir;
        return String(va).toLowerCase().localeCompare(String(vb).toLowerCase()) * dir;
      });
    }
    function sortHeader(label) {
      var active = allWhseSort.col === label;
      var caret = active ? (allWhseSort.dir === "asc" ? " ▲" : " ▼") : "";
      return <th style={Object.assign({}, S.th, { cursor: "pointer", userSelect: "none", whiteSpace: "nowrap", color: active ? "#EF4444" : undefined })}
        onClick={function() { setAllWhseSort(active ? { col: label, dir: allWhseSort.dir === "asc" ? "desc" : "asc" } : { col: label, dir: "asc" }); }}
        title="Click to sort">{label + caret}</th>;
    }
    return <div style={{ marginTop: 28 }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 12 }}>All Warehouse-Manufacturer Nos OOS</div>
      <div style={{ marginBottom: 10 }}>
        <input value={allWhseSearch} onChange={function(e) { setAllWhseSearch(e.target.value); }} placeholder={"Search this table…"} style={Object.assign({}, S.inp, { maxWidth: 280 })} />
      </div>
      <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto", maxHeight: 440 })}>
        <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
          <thead><tr>
            {sortHeader("Mfr No.")}
            {sortHeader("Manufacturer")}
            {sortHeader("Product")}
            {sortHeader("Vendor")}
            {sortHeader("Warehouse")}
            {sortHeader("Supply IDs")}
            {sortHeader("Order Status")}
          </tr></thead>
          <tbody>{rows.map(function(r, i) {
            var st = whStyle(r._wh);
            return <tr key={i}>
              <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, fontWeight: 600, color: "var(--text-2,#374151)" })}>{r.MANUFACTURER_NO}</td>
              <td style={Object.assign({}, S.td, { color: "var(--text-2,#374151)" })}>{r.MANUFACTURER_NAME}</td>
              <td style={Object.assign({}, S.td, { color: "var(--text-2,#374151)", maxWidth: 300 })}>{r.PRODUCT_LINE_NAME}</td>
              <td style={S.td}><span style={{ fontSize: 11, padding: "2px 8px", borderRadius: 6, fontWeight: 500, background: "var(--tint-red,#FEF2F2)", color: "var(--err-text,#B91C1C)" }}>{r._vendor}</span></td>
              <td style={S.td}><span style={{ fontSize: 11, padding: "2px 8px", borderRadius: 6, fontWeight: 500, background: st.bg, color: st.color }}>{r._wh}</span></td>
              <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 11, color: "var(--text-muted,#6B7280)" })}>{r.VENDOR_SUPPLY_IDS}</td>
              <td style={S.td}>{r.SUPPLY_STATUS}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8 }}>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)" }}>{(allWhseName ? "Source: " + allWhseName : "") + (rows.length !== vendorRows.length ? "  ·  showing " + rows.length + " of " + vendorRows.length : "")}</div>
        <DownloadMenu rows={rows} filename={"All_Warehouse_Manufacturer_Nos_OOS_" + tab} color={TOOL_COLOR} />
      </div>
    </div>;
  }

  return <div>
    <div style={{ display: "flex", gap: 6, marginBottom: 16 }}>
      <button onClick={function() { setTab("fuzerx"); setWhFilter("all"); setSearch(""); setAllWhseSearch(""); }} style={S.pill(tab === "fuzerx", "#3B82F6")}>FuzeRx{fuzeData.length > 0 && <span style={{ fontSize: 10, background: tab === "fuzerx" ? "rgba(255,255,255,0.2)" : "rgba(100,116,139,0.2)", padding: "1px 6px", borderRadius: 4, marginLeft: 6 }}>{fuzeData.length}</span>}</button>
      <button onClick={function() { setTab("gogomeds"); setWhFilter("all"); setSearch(""); setAllWhseSearch(""); }} style={S.pill(tab === "gogomeds", "#8B5CF6")}>GoGoMeds{ggmData.length > 0 && <span style={{ fontSize: 10, background: tab === "gogomeds" ? "rgba(255,255,255,0.2)" : "rgba(100,116,139,0.2)", padding: "1px 6px", borderRadius: 4, marginLeft: 6 }}>{ggmData.length}</span>}</button>
      <button onClick={function() { setTab("cgp"); setWhFilter("all"); setSearch(""); setAllWhseSearch(""); }} style={S.pill(tab === "cgp", "#10B981")}>Central Garden &amp; Pet{cgpData.length > 0 && <span style={{ fontSize: 10, background: tab === "cgp" ? "rgba(255,255,255,0.2)" : "rgba(100,116,139,0.2)", padding: "1px 6px", borderRadius: 4, marginLeft: 6 }}>{cgpData.length}</span>}</button>
      <button onClick={function() { setTab("phillips"); setWhFilter("all"); setSearch(""); setAllWhseSearch(""); }} style={S.pill(tab === "phillips", "#F59E0B")}>Phillips{phData.length > 0 && <span style={{ fontSize: 10, background: tab === "phillips" ? "rgba(255,255,255,0.2)" : "rgba(100,116,139,0.2)", padding: "1px 6px", borderRadius: 4, marginLeft: 6 }}>{phData.length}</span>}</button>
      <button onClick={function() { setTab("caretria"); setWhFilter("all"); setSearch(""); setAllWhseSearch(""); }} style={S.pill(tab === "caretria", "#0D9488")}>Caretria{ctData.length > 0 && <span style={{ fontSize: 10, background: tab === "caretria" ? "rgba(255,255,255,0.2)" : "rgba(100,116,139,0.2)", padding: "1px 6px", borderRadius: 4, marginLeft: 6 }}>{ctData.length}</span>}</button>
      <div style={{ flex: 1 }} />
      {lastPull && lastPull.at && <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", alignSelf: "center", marginRight: 4, whiteSpace: "nowrap" }}>Last pull: {(function() { try { return new Date(lastPull.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; } })()}{lastPull.by ? " by " + lastPull.by : ""}</div>}
      <button onClick={function() { loadFromSnowflake(); }} disabled={sfLoading} style={Object.assign({}, S.btn("ghost"), { background: "#EF4444", color: "#fff", border: "none", padding: "8px 14px", fontSize: 12, opacity: sfLoading ? 0.6 : 1, cursor: sfLoading ? "default" : "pointer" })}>{sfLoading ? "Fetching…" : "☁ Fetch from Snowflake"}</button>
    </div>
    {(fuzeData.length === 0 && ggmData.length === 0 && cgpData.length === 0 && ctData.length === 0 && phData.length === 0 && allWhseData.length === 0)
      ? uploadZone()
      : <div>
          {(fuzeData.length > 0 || ggmData.length > 0 || cgpData.length > 0 || ctData.length > 0 || phData.length > 0) ? dataTable() : null}
          {allWhseData.length > 0 ? allWhseTable() : null}
        </div>}
    {(fuzeData.length > 0 || ggmData.length > 0 || cgpData.length > 0 || ctData.length > 0 || phData.length > 0 || allWhseData.length > 0) && <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 14, marginTop: 28, paddingTop: 12, borderTop: "1px solid var(--border-soft,#F3F4F6)" }}>
      <a href="https://docs.google.com/spreadsheets/d/1HJu5kVC-kM59ZGuBtjOGc9MBpBGgZdsdvIfZ8MLNsJs/edit" target="_blank" rel="noopener noreferrer" title="Open the OOS History sheet" style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", textDecoration: "none" }}>history sheet {"↗"}</a>
      <button onClick={function() { snapshotToHistory(); }} disabled={snapBusy} title="Save today's OOS snapshot (rows + notes) to the history sheet" style={{ border: "1px solid var(--border,#E5E7EB)", background: "var(--panel,#fff)", color: "var(--text-faint,#9CA3AF)", padding: "6px 12px", borderRadius: 8, fontSize: 11, fontWeight: 500, cursor: snapBusy ? "default" : "pointer", opacity: snapBusy ? 0.6 : 1 }}>{snapBusy ? "Saving…" : "⤓ Snapshot to history"}</button>
    </div>}
  </div>;
}

/* ═══════ BACKORDER RESOLVER ═══════ */
function BackorderResolver(props) {
  var toast = props.toast, cred = props.cred;
  var TOOL_COLOR = "#14B8A6";
  var S = useMemo(function() { return makeStyles(TOOL_COLOR); }, []);
  var _ld = useState(false), loading = _ld[0], setLoading = _ld[1];
  var _err = useState(null), err = _err[0], setErr = _err[1];
  var _resolved = useState([]), resolved = _resolved[0], setResolved = _resolved[1];
  var _backTotal = useState(0), backTotal = _backTotal[0], setBackTotal = _backTotal[1];
  var _notes = useState({}), notes = _notes[0], setNotes = _notes[1];
  var _statusMap = useState({}), statusMap = _statusMap[0], setStatusMap = _statusMap[1];
  var _search = useState(""), search = _search[0], setSearch = _search[1];
  var _vf = useState("all"), vendorFilter = _vf[0], setVendorFilter = _vf[1];
  var _sf = useState("all"), statusFilter = _sf[0], setStatusFilter = _sf[1];
  var _sort = useState(null), sortState = _sort[0], setSortState = _sort[1];
  var _lastFetched = useState(null), lastFetched = _lastFetched[0], setLastFetched = _lastFetched[1];
  var _cacheHit = useState(false), cacheHit = _cacheHit[0], setCacheHit = _cacheHit[1];
  var KV_NOTES = "backorder-resolver-notes";
  var KV_STATUS = "backorder-resolver-status";

  function fetchAll(forceFresh) {
    if (!cred || !cred.username || !cred.password) { setErr("Login required to fetch from Acumatica"); return; }
    setLoading(true); setErr(null);
    var refreshParam = forceFresh ? "?refresh=1" : "";
    Promise.all([
      fetch("/api/acumatica" + refreshParam, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "backorder", username: cred.username, password: cred.password }) }).then(function(r) { return r.json(); }),
      fetch("/api/acumatica" + refreshParam, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "open-po-lines", username: cred.username, password: cred.password }) }).then(function(r) { return r.json(); }),
      fetch("/api/vendor-inventory?cached=1", { cache: "no-store" }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; }),
    ]).then(function(both) {
      var bo = both[0].data || []; var pos = both[1].data || [];
      // Cache freshness based on the older of the two responses
      var ts0 = both[0]._cachedAt || Date.now();
      var ts1 = both[1]._cachedAt || Date.now();
      var bothHit = both[0]._cache === "hit" && both[1]._cache === "hit";
      setLastFetched(Math.min(ts0, ts1));
      setCacheHit(bothHit);
      var openIds = {};
      pos.forEach(function(p) { var id = (p.InventoryID || "").trim(); var open = (parseFloat(p.OrderQty) || 0) - (parseFloat(p.QtyOnReceipts) || 0); if (id && open > 0) openIds[id] = true; });
      // Vendor Inventory: set of InventoryIDs (== MANUFACTURER_NO) with reported qty > 0
      // at ANY warehouse. null = VI unavailable → don't filter on it (match the cron).
      var reportedIds = null;
      var viRows = (both[2] && both[2].rows) || null;
      if (viRows && viRows.length) {
        reportedIds = {};
        viRows.forEach(function(r) { var mfr = String(r.MANUFACTURER_NO == null ? "" : r.MANUFACTURER_NO).trim(); var rep = parseFloat(r.REPORTED_QUANTITY) || 0; if (mfr && rep > 0) reportedIds[mfr] = true; });
      }
      var filtered = bo.filter(function(r) {
        var id = (r.InventoryID || "").trim();
        var vendor = (r.VendorName || "").trim();
        var mc = (r.MovementClass || "").trim();
        return id && !openIds[id] && vendor !== "Bloodworth Wholesale Drugs" && mc !== "Long-Term Backorder" && (reportedIds === null || reportedIds[id]);
      });
      setBackTotal(bo.length);
      setResolved(filtered);
      setLoading(false);
      toast("Found " + filtered.length + " resolved backorders of " + bo.length + " total");
    }).catch(function(e) { setErr(e.message || "Failed"); setLoading(false); });
  }

  useEffect(function() {
    var m = true;
    kvGet(KV_NOTES).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      delete parsed._savedAt; setNotes(parsed || {});
    }).catch(function() {});
    kvGet(KV_STATUS).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
      if (!m || !d || !d.data) return;
      var parsed = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
      delete parsed._savedAt; setStatusMap(parsed || {});
    }).catch(function() {});
    return function() { m = false; };
  }, []);

  useEffect(function() { if (cred && cred.username) fetchAll(); }, [cred]);

  function updateNote(id, v) { var u = Object.assign({}, notes); u[id] = v; setNotes(u); kvPost(KV_NOTES, Object.assign({}, u, { _savedAt: Date.now() })).catch(function() {}); }
  function updateStatus(id, s) { var u = Object.assign({}, statusMap); if (s === "new") delete u[id]; else u[id] = s; setStatusMap(u); kvPost(KV_STATUS, Object.assign({}, u, { _savedAt: Date.now() })).catch(function() {}); }

  var vendors = useMemo(function() { return Array.from(new Set(resolved.map(function(r) { return r.VendorName; }).filter(Boolean))).sort(); }, [resolved]);

  var filtered = useMemo(function() {
    var d = resolved.slice();
    if (search) { var s = search.toLowerCase(); d = d.filter(function(r) { return (r.InventoryID || "").toLowerCase().indexOf(s) >= 0 || (r.Description || "").toLowerCase().indexOf(s) >= 0 || (r.VendorName || "").toLowerCase().indexOf(s) >= 0 || (r.SKUNDC || "").toLowerCase().indexOf(s) >= 0; }); }
    if (vendorFilter !== "all") d = d.filter(function(r) { return r.VendorName === vendorFilter; });
    if (statusFilter !== "all") d = d.filter(function(r) { var st = statusMap[r.InventoryID] || "new"; return st === statusFilter; });
    if (sortState) {
      d.sort(function(a, b) {
        var av, bv;
        if (sortState.col === "id") { av = a.InventoryID || ""; bv = b.InventoryID || ""; return sortState.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv); }
        if (sortState.col === "desc") { av = a.Description || ""; bv = b.Description || ""; return sortState.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv); }
        if (sortState.col === "vendor") { av = a.VendorName || ""; bv = b.VendorName || ""; return sortState.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv); }
        if (sortState.col === "mc") { av = a.MovementClass || ""; bv = b.MovementClass || ""; return sortState.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv); }
        if (sortState.col === "qty") { av = parseFloat(a.QtyOnHand) || 0; bv = parseFloat(b.QtyOnHand) || 0; return sortState.dir === "desc" ? bv - av : av - bv; }
        return 0;
      });
    }
    return d;
  }, [resolved, search, vendorFilter, statusFilter, sortState, statusMap]);

  function sortHeader(col, label, opts) {
    opts = opts || {};
    var isSorted = sortState && sortState.col === col;
    return <th onClick={function() { setSortState(isSorted ? (sortState.dir === "desc" ? { col: col, dir: "asc" } : null) : { col: col, dir: "desc" }); }} style={Object.assign({}, S.th, { cursor: "pointer", userSelect: "none" }, opts)}>{label}{isSorted ? (sortState.dir === "desc" ? " ▾" : " ▴") : ""}</th>;
  }

  function statusBadge(st) {
    var map = { "review": { bg: "var(--tint-amber,#FEF3C7)", fg: "#A16207", label: "In Review" }, "ordered": { bg: "#DBEAFE", fg: "#1D4ED8", label: "Ordered" }, "ignored": { bg: "var(--border-soft,#F3F4F6)", fg: "#6B7280", label: "Ignored" } };
    var m = map[st]; if (!m) return null;
    return <span style={{ fontSize: 10, padding: "2px 7px", borderRadius: 999, fontWeight: 600, background: m.bg, color: m.fg }}>{m.label}</span>;
  }

  return <div>
    {/* Stat cards */}
    <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 14, marginBottom: 20 }}>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-red,#FEF2F2)" })}><div style={{ fontSize: 11, color: "#B5736B", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Total Backordered</div><div style={{ fontSize: 28, fontWeight: 500, color: "#DC2626", marginTop: 6 }}>{backTotal}</div></div>
      <div style={Object.assign({}, S.statCard, { background: "var(--tint-green,#F0FDFA)" })}><div style={{ fontSize: 11, color: "#6B9CA0", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.5px" }}>Resolved (No Open PO)</div><div style={{ fontSize: 28, fontWeight: 500, color: "#0D9488", marginTop: 6 }}>{resolved.length}</div></div>
    </div>

    {/* Toolbar */}
    <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
      <input style={Object.assign({}, S.inp, { maxWidth: 260 })} placeholder="Search by ID, NDC, description, vendor..." value={search} onChange={function(e) { setSearch(e.target.value); }} />
      <select style={S.sel} value={vendorFilter} onChange={function(e) { setVendorFilter(e.target.value); }}><option value="all">All Vendors</option>{vendors.map(function(v) { return <option key={v} value={v}>{v}</option>; })}</select>
      <div style={{ flex: 1 }} />
      <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{filtered.length}/{resolved.length}</span>
      <CacheStatus lastFetchedAt={lastFetched} cacheHit={cacheHit} refreshing={loading} color={TOOL_COLOR} onRefresh={function() { fetchAll(true); }} />
    </div>

    {err && <div style={{ background: "var(--tint-red,#FEF2F2)", border: "1px solid #FECACA", color: "var(--err-text,#991B1B)", padding: "10px 14px", borderRadius: 8, marginBottom: 12, fontSize: 13 }}>{err}</div>}

    {/* Table */}
    {resolved.length > 0 ? <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto", maxHeight: "calc(100vh - 360px)" })}>
      <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 12 }}>
        <thead><tr>
          {sortHeader("id", "Inventory ID")}
          {sortHeader("desc", "Description", { minWidth: 200 })}
          {sortHeader("vendor", "Vendor")}
          {sortHeader("mc", "Movement Class")}
          {sortHeader("qty", "Qty On Hand", { textAlign: "right" })}
          <th style={Object.assign({}, S.th, { minWidth: 200 })}>Notes</th>
        </tr></thead>
        <tbody>{filtered.map(function(r, i) {
          var id = r.InventoryID;
          return <tr key={id + ":" + i}>
            <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontWeight: 600, color: "#0D9488" })}>{id}</td>
            <td style={Object.assign({}, S.td, { color: "var(--text-2,#374151)" })}>{r.Description}</td>
            <td style={S.td}>{r.VendorName}</td>
            <td style={S.td}><span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 6, fontWeight: 500, background: "var(--chip,#F3F4F6)", color: "var(--text-muted,#6B7280)" }}>{r.MovementClass}</span></td>
            <td style={Object.assign({}, S.td, { textAlign: "right" })}>{r.QtyOnHand}</td>
            <td style={S.td}><input value={notes[id] !== undefined ? notes[id] : ""} onChange={function(e) { updateNote(id, e.target.value); }} placeholder="Add notes..." style={Object.assign({}, S.inp, { padding: "5px 10px", fontSize: 12, width: "100%" })} /></td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <div style={Object.assign({}, S.card, { textAlign: "center", padding: 60, color: "var(--text-faint,#9CA3AF)" })}>{loading ? <Spinner color={TOOL_COLOR} size={20} /> : err ? err : "No resolved backorders found. Click Refresh to check."}</div>}
  </div>;
}

/* ═══════ VENDOR CONTACTS PAGE ═══════ */
function VendorSettingsPage(props) {
  var contacts = props.contacts, updateContacts = props.updateContacts, toast = props.toast;
  var channels = props.channels || {};
  var updateChannels = props.updateChannels;
  var shipRules = props.shipRules || {};
  var updateShipRules = props.updateShipRules;
  var S = useMemo(function() { return makeStyles("#6366F1"); }, []);
  var _editing = useState(null), editing = _editing[0], setEditing = _editing[1];
  var _newVendor = useState(""), newVendor = _newVendor[0], setNewVendor = _newVendor[1];
  var _newEmail = useState(""), newEmail = _newEmail[0], setNewEmail = _newEmail[1];
  var _editEmail = useState(""), editEmail = _editEmail[0], setEditEmail = _editEmail[1];
  var _editChannel = useState(""), editChannel = _editChannel[0], setEditChannel = _editChannel[1];
  var _editRule = useState(""), editRule = _editRule[0], setEditRule = _editRule[1];
  var _search = useState(""), search = _search[0], setSearch = _search[1];

  // Union of all vendor names across contacts, channels, and shipRules — so that
  // legacy vendors that exist only in shipRules (and not yet in contacts) still
  // show up on this combined page.
  var allVendors = useMemo(function() {
    var set = {};
    Object.keys(contacts || {}).forEach(function(v) { if (v) set[v] = true; });
    Object.keys(channels || {}).forEach(function(v) { if (v) set[v] = true; });
    Object.keys(shipRules || {}).forEach(function(v) { if (v) set[v] = true; });
    return Object.keys(set);
  }, [contacts, channels, shipRules]);

  var sorted = useMemo(function() {
    var rows = allVendors.map(function(v) {
      return { vendor: v, email: contacts[v] || "", channel: channels[v] || "", rule: shipRules[v] || "" };
    });
    if (search) {
      var s = search.toLowerCase();
      rows = rows.filter(function(r) {
        return r.vendor.toLowerCase().indexOf(s) >= 0
            || r.email.toLowerCase().indexOf(s) >= 0
            || r.channel.toLowerCase().indexOf(s) >= 0
            || r.rule.toLowerCase().indexOf(s) >= 0;
      });
    }
    return rows.sort(function(a, b) { return a.vendor.localeCompare(b.vendor); });
  }, [allVendors, contacts, channels, shipRules, search]);

  // Add a new vendor. Email and rule are both optional; vendor name is required.
  function addVendor() {
    var v = newVendor.trim(), e = newEmail.trim();
    if (!v) { toast("Enter vendor name", "error"); return; }
    var u = Object.assign({}, contacts);
    u[v] = e;
    updateContacts(u);
    // Seed an empty shipping rule entry if one doesn't exist
    if (updateShipRules && !shipRules.hasOwnProperty(v)) {
      var sr = Object.assign({}, shipRules);
      sr[v] = "";
      updateShipRules(sr);
    }
    setNewVendor(""); setNewEmail("");
    toast("Added " + v);
  }

  // Save the in-place edit. All four fields (email, channel, rule) come out together.
  function saveEdit(vendor) {
    var uc = Object.assign({}, contacts);
    uc[vendor] = editEmail.trim();
    updateContacts(uc);

    if (updateChannels) {
      var uch = Object.assign({}, channels);
      if (editChannel) { uch[vendor] = editChannel; } else { delete uch[vendor]; }
      updateChannels(uch);
    }

    if (updateShipRules) {
      var ur = Object.assign({}, shipRules);
      ur[vendor] = editRule.trim();
      updateShipRules(ur);
    }

    setEditing(null);
    toast("Updated " + vendor);
  }

  // Remove vendor everywhere
  function removeVendor(vendor) {
    var msg = "Remove " + vendor + "?\n\nThis will delete its email, channel, and shipping rule.";
    if (!confirm(msg)) return;
    var uc = Object.assign({}, contacts); delete uc[vendor]; updateContacts(uc);
    if (updateChannels) { var uch = Object.assign({}, channels); delete uch[vendor]; updateChannels(uch); }
    if (updateShipRules) { var ur = Object.assign({}, shipRules); delete ur[vendor]; updateShipRules(ur); }
    toast("Removed " + vendor);
  }

  return <div>
    <div style={Object.assign({}, S.card, { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" })}>
      <input value={newVendor} onChange={function(e) { setNewVendor(e.target.value); }} placeholder="Vendor name..." style={Object.assign({}, S.inp, { padding: "8px 14px", flex: 1, minWidth: 180 })} />
      <input value={newEmail} onChange={function(e) { setNewEmail(e.target.value); }} placeholder="email1@example.com, email2@example.com (optional)" style={Object.assign({}, S.inp, { padding: "8px 14px", flex: 2, minWidth: 280 })} />
      <button onClick={addVendor} style={S.btn()}>+ Add</button>
    </div>
    <div style={{ display: "flex", gap: 10, marginBottom: 16, alignItems: "center" }}>
      <input value={search} onChange={function(e) { setSearch(e.target.value); }} placeholder="Search vendors, emails, channels, or rules..." style={Object.assign({}, S.inp, { padding: "8px 14px", width: 360 })} />
      <div style={{ flex: 1 }} />
      <span style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)" }}>{sorted.length} vendors</span>
    </div>
    <div style={Object.assign({}, S.card, { padding: 0, overflow: "auto" })}>
      <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: 13 }}>
        <thead><tr><th style={Object.assign({}, S.th, { width: "20%" })}>Vendor</th><th style={Object.assign({}, S.th, { width: "22%" })}>Email(s)</th><th style={S.th}>Shipping Rule</th><th style={Object.assign({}, S.th, { width: 170 })}>Channel</th><th style={Object.assign({}, S.th, { width: 140 })}>Actions</th></tr></thead>
        <tbody>{sorted.map(function(row) {
          var vendor = row.vendor, email = row.email, ch = row.channel, rule = row.rule;
          var isEditing = editing === vendor;
          return <tr key={vendor}>
            <td style={Object.assign({}, S.td, { fontWeight: 500, color: "var(--text-2,#374151)" })}>{vendor}</td>

            <td style={S.td}>{isEditing ? <input value={editEmail} onChange={function(ev) { setEditEmail(ev.target.value); }} placeholder="email1@example.com (optional)" style={Object.assign({}, S.inp, { padding: "5px 10px", fontSize: 13, width: "100%" })} autoFocus onKeyDown={function(ev) { if (ev.key === "Enter") { saveEdit(vendor); } if (ev.key === "Escape") setEditing(null); }} /> : (email ? <span style={{ color: "var(--text-muted,#6B7280)" }}>{email}</span> : <span style={{ color: "var(--text-faint,#9CA3AF)", fontStyle: "italic", fontSize: 12 }}>no email set</span>)}</td>

            <td style={S.td}>{isEditing ? <input value={editRule} onChange={function(ev) { setEditRule(ev.target.value); }} placeholder="e.g. min:5000; message:Free Shipping; else:Not Free Shipping" style={Object.assign({}, S.inp, { padding: "5px 10px", fontSize: 13, width: "100%" })} onKeyDown={function(ev) { if (ev.key === "Enter") { saveEdit(vendor); } if (ev.key === "Escape") setEditing(null); }} /> : (rule ? <span style={{ color: "var(--text-muted,#6B7280)" }}>{rule}</span> : <span style={{ color: "var(--text-faint,#9CA3AF)", fontStyle: "italic", fontSize: 12 }}>no rule set</span>)}</td>

            <td style={S.td}>{isEditing ? (
              <select value={editChannel} onChange={function(ev) { setEditChannel(ev.target.value); }} style={Object.assign({}, S.sel, { padding: "5px 8px", fontSize: 12, width: "100%" })}>
                <option value="">— select —</option>
                <option value="Email">Email</option>
                <option value="TrueCommerce EDI">TrueCommerce EDI</option>
                <option value="Website Ordering">Website Ordering</option>
              </select>
            ) : (
              ch ? <span style={{ fontSize: 11, padding: "3px 9px", borderRadius: 10, fontWeight: 600, background: ch === "Email" ? "var(--tint-green,#ECFDF5)" : ch === "TrueCommerce EDI" ? "var(--tint-blue,#EFF6FF)" : "var(--tint-amber,#FFF7ED)", color: ch === "Email" ? "#059669" : ch === "TrueCommerce EDI" ? "#2563EB" : "#C2410C" }}>{ch}</span> : <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", fontStyle: "italic" }}>not set</span>
            )}</td>

            <td style={Object.assign({}, S.td, { textAlign: "center" })}>{isEditing ? <div style={{ display: "flex", gap: 4, justifyContent: "center", alignItems: "center" }}>
              <button onClick={function() { saveEdit(vendor); }} style={Object.assign({}, S.btn(), { padding: "4px 10px", fontSize: 11 })}>Save</button>
              <button onClick={function(e) { var msg = "Remove " + vendor + "?\n\nThis will delete its email, channel, and shipping rule."; if (!confirm(msg)) return; collapseThenRemove(e, function() { var uc = Object.assign({}, contacts); delete uc[vendor]; updateContacts(uc); if (updateChannels) { var uch = Object.assign({}, channels); delete uch[vendor]; updateChannels(uch); } if (updateShipRules) { var ur = Object.assign({}, shipRules); delete ur[vendor]; updateShipRules(ur); } toast("Removed " + vendor); }); }} style={{ background: "#DC2626", color: "#FFFFFF", border: "none", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 600, cursor: "pointer" }}>Delete</button>
              <button onClick={function() { setEditing(null); }} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 14, padding: 4, marginLeft: 4 }} title="Exit edit mode">{"✕"}</button>
            </div> : <div style={{ display: "flex", gap: 4, justifyContent: "center" }}>
              <button onClick={function() { setEditing(vendor); setEditEmail(email); setEditChannel(ch); setEditRule(rule); }} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-faint,#9CA3AF)", fontSize: 14, padding: 4 }} title="Edit">{"✎"}</button>
            </div>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", marginTop: 8 }}>Shared with team &middot; Channel controls PO Tools behavior (Email = Acumatica email; TrueCommerce EDI / Website Ordering = write Vendor Ref only, keep On Hold). Shipping Rule controls free-shipping logic on PO Tools.</div>
  </div>;
}


/* ═══════ MAIN HUB ═══════ */
/* ═══════ FORECASTING TOOL (Phase 1: ingest + auto-format + export; Phase 2: methods) ═══════ */
var FC_KNOWN_WAREHOUSES = ["TP-NY", "TP-OH", "TP-CA", "GGM-KY", "GGM-AZ", "HILL-CP-CA", "HILL-CP-NJ", "HILL-CP-FL", "HILL-CP-TX", "PHIL-PA", "PHIL-CO", "PHIL-SC", "CT-FL"];

// Full-text, quote-aware CSV parser (handles commas/newlines inside quoted
// fields and "" escapes). Returns an array of row-arrays; row 0 = headers.
function fcParseCSV(text) {
  text = String(text || "").replace(/^/, "");
  var rows = [], cur = [], field = "", inQ = false, i = 0, n = text.length;
  while (i < n) {
    var ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } inQ = false; i++; continue; }
      field += ch; i++; continue;
    }
    if (ch === '"') { inQ = true; i++; continue; }
    if (ch === ',') { cur.push(field); field = ""; i++; continue; }
    if (ch === '\r') { if (text[i + 1] === '\n') i++; cur.push(field); rows.push(cur); cur = []; field = ""; i++; continue; }
    if (ch === '\n') { cur.push(field); rows.push(cur); cur = []; field = ""; i++; continue; }
    field += ch; i++;
  }
  if (field !== "" || cur.length) { cur.push(field); rows.push(cur); }
  return rows.filter(function (r) { return r.some(function (c) { return String(c).trim() !== ""; }); });
}

function fcCsvCell(v) { v = (v == null ? "" : String(v)); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function fcToCSV(headers, rowArrs) {
  var out = [headers.map(fcCsvCell).join(",")];
  rowArrs.forEach(function (r) { out.push(r.map(fcCsvCell).join(",")); });
  return out.join("\r\n");
}
function fcDetectWarehouse(fname) {
  var m = String(fname || "").match(/([A-Za-z]{2,4}-[A-Za-z]{2,4}(?:-[A-Za-z]{2,4})?)/);
  return m ? m[1].toUpperCase() : "";
}
function fcIdxExact(headers, name) {
  var t = name.toLowerCase().trim();
  for (var i = 0; i < headers.length; i++) if (String(headers[i]).toLowerCase().trim() === t) return i;
  return -1;
}
function fcIdxContains(headers, sub) {
  var t = sub.toLowerCase();
  for (var i = 0; i < headers.length; i++) if (String(headers[i]).toLowerCase().indexOf(t) !== -1) return i;
  return -1;
}
// Detect the columns the methods key off, by header name (resilient to month shifts).
function fcAnchors(headers) {
  var mtd = fcIdxExact(headers, "Hist: MTD");
  var hist = [];
  for (var i = 0; i < headers.length; i++) { var h = String(headers[i]); if (/^hist:/i.test(h) && !/mtd/i.test(h)) hist.push(i); }
  var lastHist = hist.length ? hist[hist.length - 1] : -1;
  var trail3 = hist.slice(-3);
  var final1 = fcIdxContains(headers, "final:1:");
  var comp1 = -1; for (var j = 0; j < headers.length; j++) { if (/^computer:/i.test(String(headers[j]))) { comp1 = j; break; } }
  var finals = {};
  for (var f = 0; f < headers.length; f++) { var fm = String(headers[f]).match(/^final:\s*(\d+):/i); if (fm) finals[parseInt(fm[1], 10)] = f; }
  var uploads = [];
  for (var k = 0; k < headers.length; k++) { var hh = String(headers[k]); var um = hh.match(/^upload:\s*(\d+):/i); if (um) uploads.push({ idx: k, num: parseInt(um[1], 10), label: hh.replace(/^upload:\s*\d+:\s*/i, "") }); }
  return { mtd: mtd, lastHist: lastHist, trail3: trail3, final1: final1, comp1: comp1, finals: finals, uploads: uploads };
}
function fcNum(row, idx) {
  if (idx == null || idx < 0) return null;
  var raw = String(row[idx] == null ? "" : row[idx]).replace(/[^0-9.\-]/g, "");
  if (raw === "" || raw === "-" || raw === ".") return null;
  var v = parseFloat(raw); return isNaN(v) ? null : v;
}
function fcFmt(v) {
  if (v == null || v === "") return "";
  var n = Number(String(v).replace(/,/g, ""));
  return isNaN(n) ? String(v) : n.toLocaleString("en-US");
}
var FC_METHODS = [
  { id: "A", label: "A - MTD run-rate (current month only)", short: "MTD run-rate" },
  { id: "B", label: "B - Last month x growth (compounds each month)", short: "Last mo x growth" },
  { id: "C", label: "C - Netstock Final (per month)", short: "Netstock Final" },
  { id: "D", label: "D - Trailing 3-month average (flat)", short: "Trailing 3-mo avg" },
  { id: "E", label: "E - Last month historical (flat)", short: "Last month" },
  { id: "F", label: "F - Max of last 3 months x growth (current month only)", short: "Max 3-mo x growth" },
];

function ReplenishUpdate(props) {
  var toast = props.toast, cred = props.cred, lp = props.lp;
  var S = makeStyles("#7C3AED");

  var _rp = useState([]), rpRows = _rp[0], setRpRows = _rp[1];
  var _rpn = useState(""), rpName = _rpn[0], setRpName = _rpn[1];
  var _cur = useState([]), curRows = _cur[0], setCurRows = _cur[1];
  var _curn = useState(""), curName = _curn[0], setCurName = _curn[1];
  var _cdrag = useState(false), cdrag = _cdrag[0], setCdrag = _cdrag[1];
  var curRef = useRef(null);
  var _busy = useState(false), busy = _busy[0], setBusy = _busy[1];
  var _res = useState(null), result = _res[0], setResult = _res[1];
  var _all = useState(false), inclAll = _all[0], setInclAll = _all[1];
  var _genOnly = useState(false), genOnly = _genOnly[0], setGenOnly = _genOnly[1];
  var _drag = useState(false), drag = _drag[0], setDrag = _drag[1];
  var fileRef = useRef(null);

  function chooseFile() { if (fileRef.current) fileRef.current.click(); }
  function onFile(e) { var f = e.target.files && e.target.files[0]; if (f) loadRp(f); e.target.value = ""; }
  function loadRp(file) {
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var XLSX = require("xlsx");
        var wb = XLSX.read(ev.target.result, { type: "array" });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
        if (!aoa.length) { toast("That file looks empty", "error"); return; }
        var hdr = aoa[0].map(function (x) { return String(x).trim(); });
        var idx = function (name) { for (var i = 0; i < hdr.length; i++) { if (hdr[i].toLowerCase() === name.toLowerCase()) return i; } return -1; };
        var iP = idx("Product code"), iL = idx("Location code"), iC = idx("Class"), iSS = idx("SS units"), iLT = idx("LT units"), iMax = idx("Maximum level");
        var iLTd = idx("LT days");
        var iFinal = -1; for (var fc = 0; fc < hdr.length; fc++) { if (hdr[fc].toLowerCase().indexOf("final fc units") === 0) { iFinal = fc; break; } }
        var fcDays = 30;
        if (iFinal >= 0) {
          var mm = String(hdr[iFinal]).match(/([A-Za-z]{3,})\s+(\d{4})/);
          if (mm) {
            var MN = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
            var mi = MN[mm[1].slice(0, 3).toLowerCase()];
            if (mi != null) fcDays = new Date(parseInt(mm[2], 10), mi + 1, 0).getDate();
          }
        }
        var missing = []; if (iP < 0) missing.push("Product code"); if (iL < 0) missing.push("Location code"); if (iSS < 0) missing.push("SS units"); if (iLT < 0) missing.push("LT units"); if (iMax < 0) missing.push("Maximum level");
        if (missing.length) { toast("Reorder Points file is missing: " + missing.join(", "), "error"); return; }
        var num = function (v) { var n = parseFloat(String(v == null ? "" : v).replace(/,/g, "")); return isNaN(n) ? 0 : n; };
        var out = [];
        for (var r = 1; r < aoa.length; r++) {
          var row = aoa[r]; if (!row || !row.length) continue;
          var pc = String(row[iP] == null ? "" : row[iP]).trim(); if (!pc) continue;
          out.push({ pc: pc, loc: String(row[iL] == null ? "" : row[iL]).trim(), cls: String(iC >= 0 ? row[iC] : "").trim().toUpperCase(), ss: num(row[iSS]), lt: num(row[iLT]), max: num(row[iMax]), ltDays: iLTd >= 0 ? num(row[iLTd]) : null, fcDays: fcDays });
        }
        setRpRows(out); setRpName(file.name); setResult(null);
        toast("Loaded " + out.length + " Reorder Point rows");
      } catch (err) { toast("Error reading file: " + err.message, "error"); }
    };
    reader.readAsArrayBuffer(file);
  }

  function chooseCur() { if (curRef.current) curRef.current.click(); }
  function onCurFile(e) { var f = e.target.files && e.target.files[0]; if (f) loadCur(f); e.target.value = ""; }
  function normSheet(ws) {
    var lower = false;
    Object.keys(ws).forEach(function (k) { if (k[0] !== "!" && /[a-z]/.test(k)) lower = true; });
    if (!lower) return ws;
    var colNum = function (c) { var n = 0; for (var i = 0; i < c.length; i++) n = n * 26 + (c.charCodeAt(i) - 64); return n; };
    var numCol = function (n) { var s = ""; for (; n; n = Math.floor((n - 1) / 26)) s = String.fromCharCode((n - 1) % 26 + 65) + s; return s; };
    var ns = {}, minR = 1e9, maxR = 0, minC = 1e9, maxC = 0;
    Object.keys(ws).forEach(function (k) {
      if (k[0] === "!") { if (k !== "!ref") ns[k] = ws[k]; return; }
      var m = k.match(/^([A-Za-z]+)(\d+)$/); if (!m) { ns[k] = ws[k]; return; }
      var col = m[1].toUpperCase(), row = +m[2]; ns[col + row] = ws[k];
      var cn = colNum(col); if (row < minR) minR = row; if (row > maxR) maxR = row; if (cn < minC) minC = cn; if (cn > maxC) maxC = cn;
    });
    if (maxR > 0) ns["!ref"] = numCol(minC) + minR + ":" + numCol(maxC) + maxR;
    return ns;
  }
  function loadCur(file) {
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var XLSX = require("xlsx");
        var wb = XLSX.read(ev.target.result, { type: "array" });
        var nm = wb.SheetNames.indexOf("Data") >= 0 ? "Data" : wb.SheetNames[0];
        var ws = normSheet(wb.Sheets[nm]);
        var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
        if (!aoa.length) { toast("That file looks empty", "error"); return; }
        var hdrRow = -1;
        for (var r = 0; r < Math.min(aoa.length, 15); r++) {
          var low = (aoa[r] || []).map(function (x) { return String(x).toLowerCase().trim(); });
          if (low.indexOf("inventory id") >= 0 && low.indexOf("reorder point") >= 0) { hdrRow = r; break; }
        }
        if (hdrRow < 0) { toast("Couldn't find the header row (Inventory ID / Reorder Point) in that file", "error"); return; }
        var hdr = aoa[hdrRow].map(function (x) { return String(x).trim(); });
        var idx = function (re) { for (var i = 0; i < hdr.length; i++) { if (re.test(hdr[i])) return i; } return -1; };
        var iID = idx(/^inventory ?id$/i), iWH = idx(/^warehouse$/i), iROP = idx(/^reorder ?point$/i), iMAX = idx(/^max ?qty\.?$/i), iSS = idx(/^safety ?stock$/i), iCLS = idx(/^replenishment ?class$/i), iMV = idx(/^movement ?class$/i);
        var missing = []; if (iID < 0) missing.push("Inventory ID"); if (iWH < 0) missing.push("Warehouse"); if (iROP < 0) missing.push("Reorder Point"); if (iMAX < 0) missing.push("Max Qty.");
        if (missing.length) { toast("Current-settings file is missing: " + missing.join(", "), "error"); return; }
        var num = function (v) { var n = parseFloat(String(v == null ? "" : v).replace(/,/g, "")); return isNaN(n) ? 0 : n; };
        var out = [];
        for (var d = hdrRow + 1; d < aoa.length; d++) {
          var row = aoa[d]; if (!row || !row.length) continue;
          var id = String(row[iID] == null ? "" : row[iID]).trim(); var wh = String(row[iWH] == null ? "" : row[iWH]).trim();
          if (!id || !wh) continue;
          out.push({ id: id, wh: wh, rop: num(row[iROP]), max: num(row[iMAX]), ss: iSS >= 0 ? num(row[iSS]) : 0, cls: String(iCLS >= 0 ? row[iCLS] : "").trim().toUpperCase(), mvmt: String(iMV >= 0 ? row[iMV] : "").trim() });
        }
        setCurRows(out); setCurName(file.name); setResult(null);
        toast("Loaded " + out.length + " current-settings rows");
      } catch (err) { toast("Error reading current-settings file: " + err.message, "error"); }
    };
    reader.readAsArrayBuffer(file);
  }

  async function build() {
    if (!rpRows.length) { toast("Upload the Netstock Reorder Points file first", "error"); return; }
    if (!cred || !cred.username) { if (lp) lp(); return; }
    setBusy(true);
    try {
      var cur = {}, fieldMap;
      if (curRows.length) {
        curRows.forEach(function (w) { if (w.id && w.wh) cur[w.id + "|" + w.wh] = { rop: w.rop, max: w.max, cls: w.cls, mvmt: w.mvmt }; });
        fieldMap = { source: "file", rows: curRows.length, name: curName };
      } else {
        var whseRows = await fetchAcumatica("whse-replenish", null, cred.username, cred.password);
        whseRows = whseRows || [];
        var keySet = {};
        whseRows.forEach(function (w) { if (w) Object.keys(w).forEach(function (k) { keySet[k] = 1; }); });
        var keys = Object.keys(keySet);
        var find = function (pats) { for (var p = 0; p < pats.length; p++) { for (var i = 0; i < keys.length; i++) { if (pats[p].test(keys[i])) return keys[i]; } } return null; };
        var kID = find([/^inventory ?id$/i, /inventoryid/i, /^inventory/i]);
        var kWH = find([/^warehouse$/i, /warehouse/i]);
        var kROP = find([/^reorder ?point$/i, /reorder/i]);
        var kMAX = find([/^max ?qty\.?$/i, /^max ?quantity$/i, /\bmax\b/i]);
        var kCLS = find([/^replenishment ?class$/i, /replenish.*class/i, /^class$/i]);
        var kMV = find([/^movement ?class$/i, /movement/i]);
        var numv = function (v) { var n = parseFloat(String(v == null ? "" : v).replace(/,/g, "")); return isNaN(n) ? 0 : n; };
        whseRows.forEach(function (w) {
          var id = String(kID ? (w[kID] == null ? "" : w[kID]) : "").trim();
          var wh = String(kWH ? (w[kWH] == null ? "" : w[kWH]) : "").trim();
          if (!id || !wh) return;
          cur[id + "|" + wh] = { rop: kROP ? numv(w[kROP]) : 0, max: kMAX ? numv(w[kMAX]) : 0, cls: String(kCLS ? (w[kCLS] == null ? "" : w[kCLS]) : "").trim().toUpperCase(), mvmt: String(kMV ? (w[kMV] == null ? "" : w[kMV]) : "").trim() };
        });
        fieldMap = { source: "live", rop: kROP, max: kMAX, cls: kCLS, mvmt: kMV, id: kID, wh: kWH, keys: keys };
      }
      var best = {};
      rpRows.forEach(function (rp) {
        var k = rp.pc + "|" + rp.loc; var score = rp.ss + rp.lt + rp.max;
        if (!best[k] || score > best[k]._score) best[k] = Object.assign({}, rp, { _score: score });
      });
      var included = [], decrease = [], outliers = [], matched = 0;
      Object.keys(best).forEach(function (k) {
        var rp = best[k]; var c = cur[rp.pc + "|" + rp.loc];
        if (!c) return;
        if (["A", "B", "C"].indexOf(c.cls) === -1) return;
        if (genOnly && !/gen-/i.test(rp.pc)) return;
        matched++;
        var newSS = rp.ss;
        var newMax = rp.max; if (newMax < 2) newMax = 2;
        var isGen = /gen-/i.test(rp.pc);
        var newROP;
        if (isGen) {
          // Generic ROP = 9 days on hand, derived from the Max:
          //   ROP = round( Max x 9 / days-in-forecast-month )
          // The forecast month's real day count (28/29/30/31) comes from the
          // "Final FC units <Mon Year>" header; defaults to 30 if unknown.
          var dim = (rp.fcDays && rp.fcDays > 0) ? rp.fcDays : 30;
          newROP = Math.round(newMax * 9 / dim);
        } else {
          newROP = rp.ss + rp.lt;
        }
        if (newROP < 1) newROP = 1;
        var curROP = c.rop, curMax = c.max;
        var increases = (newROP > curROP) || (newMax > curMax);
        var bothDrop15 = (newROP < curROP * 0.85) && (newMax < curMax * 0.85);
        var include = inclAll ? true : (increases && !bothDrop15);
        var rec = { id: rp.pc, wh: rp.loc, cls: c.cls, newSS: newSS, newROP: newROP, newMax: newMax, curROP: curROP, curMax: curMax, mvmt: c.mvmt, gen: isGen };
        if (include) included.push(rec);
        if ((newROP < curROP) && (newMax < curMax)) decrease.push(rec);
        var ropOut = (curROP > 0 && newROP > curROP * 3) || (curROP === 0 && newROP > 50);
        var maxOut = (curMax > 0 && newMax > curMax * 3) || (curMax === 0 && newMax > 100);
        if (include && (ropOut || maxOut)) outliers.push(rec);
      });
      included.sort(function (a, b) { return a.wh < b.wh ? -1 : a.wh > b.wh ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });
      setResult({ included: included, decrease: decrease, outliers: outliers, matched: matched, rpTotal: rpRows.length, fieldMap: fieldMap });
      toast("Built " + included.length + " upload rows (" + matched + " matched active items)");
    } catch (err) { toast("Build failed: " + (err && err.message || err), "error"); }
    finally { setBusy(false); }
  }

  function ldate() { var d = new Date(); return String(d.getMonth() + 1).padStart(2, "0") + "/" + String(d.getDate()).padStart(2, "0") + "/" + d.getFullYear(); }
  function stamp() { var d = new Date(); return String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0") + d.getFullYear(); }
  var MAIN_HDR = ["Inventory ID", "Replenishment Warehouse", "Override Settings", "Replenishment Class", "Seasonality", "Overide Safety Stock", "Safety Stock", "Overide Reorder Point", "Reorder Point", "Overide Max Quantity", "Max Quantity", "Overide Launch Date", "Launch Date"];
  function rowAoa(r, ld) { return [r.id, r.wh, true, r.cls, "None", true, r.newSS, true, r.newROP, true, r.newMax, true, ld]; }
  function exportMain() {
    if (!result || !result.included.length) { toast("Build first", "error"); return; }
    var XLSX = require("xlsx"); var ld = ldate();
    var aoa = [MAIN_HDR].concat(result.included.map(function (r) { return rowAoa(r, ld); }));
    var ws = XLSX.utils.aoa_to_sheet(aoa); var wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "DATA");
    XLSX.writeFile(wb, "IN_Update_Whse_Replenish_" + stamp() + ".xlsx");
  }
  function exportDecrease() {
    if (!result || !result.decrease.length) { toast("No decrease rows to export", "error"); return; }
    var XLSX = require("xlsx"); var ld = ldate();
    var hdr = MAIN_HDR.concat(["ROP % Change", "Max Qty % Change", "Movement Class"]);
    var aoa = [hdr].concat(result.decrease.map(function (r) {
      var rp = r.curROP ? Math.round((r.newROP - r.curROP) / r.curROP * 1000) / 10 : "";
      var mp = r.curMax ? Math.round((r.newMax - r.curMax) / r.curMax * 1000) / 10 : "";
      return rowAoa(r, ld).concat([rp, mp, r.mvmt]);
    }));
    var ws = XLSX.utils.aoa_to_sheet(aoa); var wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "DATA");
    XLSX.writeFile(wb, "IN_Update_Whse_Replenish_DECREASE_" + stamp() + ".xlsx");
  }
  // Combined: both the included (upload) rows AND the decrease rows in one upload file,
  // in the standard IN Update Whse Replenish format — everything as-is, no review split.
  function exportAll() {
    if (!result || (!result.included.length && !result.decrease.length)) { toast("Build first", "error"); return; }
    var XLSX = require("xlsx"); var ld = ldate();
    var allRows = result.included.concat(result.decrease);
    var aoa = [MAIN_HDR].concat(allRows.map(function (r) { return rowAoa(r, ld); }));
    var ws = XLSX.utils.aoa_to_sheet(aoa); var wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "DATA");
    XLSX.writeFile(wb, "IN_Update_Whse_Replenish_ALL_" + stamp() + ".xlsx");
    toast("Combined file: " + allRows.length + " rows (" + result.included.length + " upload + " + result.decrease.length + " decrease)", "success");
  }

  var summary = useMemo(function () {
    if (!result) return null;
    var byWh = {}, counts = {};
    result.included.forEach(function (r) {
      if (!byWh[r.wh]) byWh[r.wh] = { items: 0, curROP: 0, newROP: 0, curMax: 0, newMax: 0 };
      var b = byWh[r.wh]; b.items++; b.curROP += r.curROP; b.newROP += r.newROP; b.curMax += r.curMax; b.newMax += r.newMax;
      if (!counts[r.wh]) counts[r.wh] = { A: 0, B: 0, C: 0, total: 0 };
      if (counts[r.wh][r.cls] != null) counts[r.wh][r.cls]++; counts[r.wh].total++;
    });
    return { byWh: byWh, counts: counts };
  }, [result]);

  var pct = function (cur, nw) { return cur ? (Math.round((nw - cur) / cur * 1000) / 10) : null; };
  var fmt = function (n) { return (Math.round(n) || 0).toLocaleString(); };

  return (
    <div>
      <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)", marginBottom: 16 }}>Upload the Netstock <b>Reorder Points</b> export and the current <b>Stock Item Whse Replenish</b> export. The Hub joins them on Inventory ID + Warehouse, recalculates SS / ROP / Max, applies the include/exclude rules, and produces the <b>IN Update Whse Replenish</b> upload file plus summaries.</div>

      <div onDragOver={function (e) { e.preventDefault(); setDrag(true); }} onDragLeave={function (e) { e.preventDefault(); setDrag(false); }} onDrop={function (e) { e.preventDefault(); setDrag(false); var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) loadRp(f); }} style={Object.assign({}, S.card, drag ? { borderColor: "#7C3AED", borderStyle: "dashed", background: "var(--tint-purple,#F5F3FF)" } : {})}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 4 }}>Reorder Points (Netstock)</div>
            <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)" }}>{rpName ? <span style={{ color: "#059669" }}>{"✓ " + rpName + " · " + rpRows.length + " rows"}</span> : "Drag the Reorder Points .xlsx here, or click Upload."}</div>
          </div>
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <input ref={fileRef} type="file" accept=".xlsx,.xls" onChange={onFile} style={{ display: "none" }} />
            <button onClick={chooseFile} style={S.btn()}><IconUpload /> {rpName ? "Replace file" : "Upload file"}</button>
          </div>
        </div>
      </div>

      <div onDragOver={function (e) { e.preventDefault(); setCdrag(true); }} onDragLeave={function (e) { e.preventDefault(); setCdrag(false); }} onDrop={function (e) { e.preventDefault(); setCdrag(false); var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) loadCur(f); }} style={Object.assign({}, S.card, { marginTop: 12 }, cdrag ? { borderColor: "#7C3AED", borderStyle: "dashed", background: "var(--tint-purple,#F5F3FF)" } : {})}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 4 }}>Current Settings (Stock Item Whse Replenish)</div>
            <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)" }}>{curName ? <span style={{ color: "#059669" }}>{"✓ " + curName + " · " + curRows.length + " rows"}</span> : "Export Stock Item Whse Replenish from Acumatica and drop the .xlsx here. This supplies the current ROP / Max."}</div>
          </div>
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <input ref={curRef} type="file" accept=".xlsx,.xls" onChange={onCurFile} style={{ display: "none" }} />
            <button onClick={chooseCur} style={S.btn()}><IconUpload /> {curName ? "Replace file" : "Upload file"}</button>
          </div>
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap", margin: "16px 0" }}>
        <button onClick={build} disabled={busy || !rpRows.length} style={Object.assign({}, S.btn(), (busy || !rpRows.length) ? { opacity: 0.6, cursor: "default" } : {})}>{busy ? <><Spinner color="#fff" size={14} /> Building...</> : "Build upload file"}</button>
        <button onClick={function () { setInclAll(!inclAll); }} title="Include every matched item regardless of whether values went up or down" style={{ padding: "7px 12px", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid " + (inclAll ? "#C4B5FD" : "var(--border,#E5E7EB)"), background: inclAll ? "var(--tint-purple,#F5F3FF)" : "#fff", color: inclAll ? "#6D28D9" : "var(--text-muted,#6B7280)" }}>{inclAll ? "✓ " : ""}Include all (ignore direction)</button>
        <button onClick={function () { setGenOnly(!genOnly); }} title="Only include generic items (Inventory ID starts with Gen-). Click Build upload file again to apply." style={{ padding: "7px 12px", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid " + (genOnly ? "#C4B5FD" : "var(--border,#E5E7EB)"), background: genOnly ? "var(--tint-purple,#F5F3FF)" : "#fff", color: genOnly ? "#6D28D9" : "var(--text-muted,#6B7280)" }}>{genOnly ? "✓ " : ""}Generics only</button>
        <span style={{ fontSize: 12, color: "var(--text-faint,#9CA3AF)" }}>{curRows.length ? ("Current settings from " + curName + " (" + curRows.length + " rows).") : "Upload the Stock Item Whse Replenish export above for current ROP / Max."}</span>
      </div>

      {result && <div style={{ display: "flex", alignItems: "center", gap: 20, flexWrap: "wrap", padding: "10px 18px", background: "var(--panel,#FFFFFF)", border: "0.5px solid var(--border,#E5E7EB)", borderRadius: 12, marginBottom: 16, boxShadow: "0 1px 4px rgba(15,23,42,0.06)" }}>
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Matched <b style={{ color: "var(--text,#1F2937)" }}>{fmt(result.matched)}</b></span>
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Included <b style={{ color: "#7C3AED" }}>{fmt(result.included.length)}</b></span>
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Decrease candidates <b style={{ color: "var(--text,#1F2937)" }}>{fmt(result.decrease.length)}</b></span>
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Outliers <b style={{ color: result.outliers.length ? "#B45309" : "var(--text,#1F2937)" }}>{fmt(result.outliers.length)}</b></span>
        <span style={{ marginLeft: "auto", display: "flex", gap: 10 }}>
          <button onClick={exportMain} style={S.btn()}><IconDL /> Upload file ({result.included.length})</button>
          {result.decrease.length ? <button onClick={exportDecrease} style={Object.assign({}, S.btn("ghost"), { background: "var(--tint-purple,#F5F3FF)", color: "#6D28D9", border: "1px solid #C4B5FD" })}><IconDL /> Decrease file ({result.decrease.length})</button> : null}
          {(result.included.length || result.decrease.length) ? <button onClick={exportAll} title="Combine the upload and decrease rows into one file, as-is" style={Object.assign({}, S.btn("ghost"), { background: "var(--tint-green,#ECFDF5)", color: "#047857", border: "1px solid #6EE7B7" })}><IconDL /> All upload file ({result.included.length + result.decrease.length})</button> : null}
        </span>
      </div>}

      {result && result.fieldMap && result.fieldMap.source === "file" && <div style={{ padding: "8px 14px", marginBottom: 16, background: "var(--tint-green,#F0FDF4)", border: "1px solid #BBF7D0", borderRadius: 10, fontSize: 11, color: "#166534" }}>{"Current ROP / Max / Class read from the uploaded export (" + result.fieldMap.rows + " rows): " + (result.fieldMap.name || "")}</div>}
      {result && result.fieldMap && result.fieldMap.source === "live" && (!result.fieldMap.rop || !result.fieldMap.max) && <div style={{ padding: "10px 14px", marginBottom: 16, background: "var(--tint-red,#FEF2F2)", border: "1px solid #FECACA", borderRadius: 10, fontSize: 12, color: "var(--err-text,#991B1B)" }}>{"The live whse-replenish feed didn't return Reorder Point / Max (current values are 0). Fields it returned: " + (result.fieldMap.keys || []).join(", ") + ". Upload the Stock Item Whse Replenish export above and I'll read current values from that instead."}</div>}
      {result && result.fieldMap && result.fieldMap.source === "live" && result.fieldMap.rop && result.fieldMap.max && <div style={{ padding: "8px 14px", marginBottom: 16, background: "var(--tint-green,#F0FDF4)", border: "1px solid #BBF7D0", borderRadius: 10, fontSize: 11, color: "#166534" }}>{"Current values mapped from live feed fields — ROP: \"" + result.fieldMap.rop + "\", Max: \"" + result.fieldMap.max + "\"" + (result.fieldMap.cls ? ", Class: \"" + result.fieldMap.cls + "\"" : "")}</div>}

      {result && summary && <div style={Object.assign({}, S.card, { padding: 0, overflow: "hidden" })}>
        <div style={{ padding: "10px 16px", fontWeight: 600, fontSize: 13, color: "var(--text,#1F2937)", borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>Change summary by warehouse</div>
        <div style={{ overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{["Warehouse", "Items", "A", "B", "C", "ROP now", "ROP new", "ROP Δ", "ROP %", "Max now", "Max new", "Max Δ", "Max %"].map(function (h, i) { return <th key={i} style={Object.assign({}, S.th, { textAlign: i === 0 ? "left" : "right" })}>{h}</th>; })}</tr></thead>
            <tbody>{Object.keys(summary.byWh).sort().map(function (wh) {
              var b = summary.byWh[wh], c = summary.counts[wh] || { A: 0, B: 0, C: 0 };
              var rPct = pct(b.curROP, b.newROP), mPct = pct(b.curMax, b.newMax);
              return <tr key={wh}>
                <td style={Object.assign({}, S.td, { fontWeight: 600 })}>{wh}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{b.items}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{c.A}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{c.B}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{c.C}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(b.curROP)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(b.newROP)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(b.newROP - b.curROP)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", color: rPct == null ? "#9CA3AF" : rPct >= 0 ? "#059669" : "#DC2626" })}>{rPct == null ? "-" : (rPct > 0 ? "+" : "") + rPct + "%"}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(b.curMax)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(b.newMax)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(b.newMax - b.curMax)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", color: mPct == null ? "#9CA3AF" : mPct >= 0 ? "#059669" : "#DC2626" })}>{mPct == null ? "-" : (mPct > 0 ? "+" : "") + mPct + "%"}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </div>}

      {result && result.outliers.length > 0 && <div style={Object.assign({}, S.card, { padding: 0, overflow: "hidden", marginTop: 16, border: "1px solid #FCD34D" })}>
        <div style={{ padding: "10px 16px", fontWeight: 600, fontSize: 13, color: "var(--warn-text,#92400E)", background: "var(--tint-amber,#FFFBEB)", borderBottom: "1px solid #FDE68A" }}>{"⚠ Outliers for review (" + result.outliers.length + ") — large increases; these are still in the upload file, just flagged"}</div>
        <div style={{ maxHeight: 320, overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{["Inventory ID", "Whse", "Class", "ROP now", "ROP new", "ROP %", "Max now", "Max new", "Max %"].map(function (h, i) { return <th key={i} style={Object.assign({}, S.th, { textAlign: i < 3 ? "left" : "right" })}>{h}</th>; })}</tr></thead>
            <tbody>{result.outliers.map(function (r, i) {
              var rPct = pct(r.curROP, r.newROP), mPct = pct(r.curMax, r.newMax);
              return <tr key={i}>
                <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 12 })}>{r.id}</td>
                <td style={S.td}>{r.wh}</td>
                <td style={S.td}>{r.cls}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(r.curROP)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(r.newROP)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", color: "var(--warn-text,#B45309)" })}>{rPct == null ? "new" : (rPct > 0 ? "+" : "") + rPct + "%"}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(r.curMax)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(r.newMax)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", color: "var(--warn-text,#B45309)" })}>{mPct == null ? "new" : (mPct > 0 ? "+" : "") + mPct + "%"}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </div>}

      {result && <div style={Object.assign({}, S.card, { padding: 0, overflow: "hidden", marginTop: 16 })}>
        <div style={{ padding: "10px 16px", fontWeight: 600, fontSize: 13, color: "var(--text,#1F2937)", borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>Upload preview ({result.included.length})</div>
        <div style={{ maxHeight: 480, overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{["Inventory ID", "Whse", "Class", "SS", "ROP now", "ROP new", "Max now", "Max new"].map(function (h, i) { return <th key={i} style={Object.assign({}, S.th, { textAlign: i < 3 ? "left" : "right" })}>{h}</th>; })}</tr></thead>
            <tbody>{result.included.map(function (r, i) {
              return <tr key={i}>
                <td style={Object.assign({}, S.td, { fontFamily: "monospace", fontSize: 12 })}>{r.id}{r.gen && <span style={{ marginLeft: 6, fontFamily: "inherit", fontSize: 9, fontWeight: 700, color: "#7C3AED", background: "var(--tint-purple,#F5F3FF)", borderRadius: 4, padding: "1px 5px" }}>9d ROP</span>}</td>
                <td style={S.td}>{r.wh}</td>
                <td style={S.td}>{r.cls}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right" })}>{fmt(r.newSS)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", color: "var(--text-faint,#9CA3AF)" })}>{fmt(r.curROP)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", fontWeight: 600 })}>{fmt(r.newROP)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", color: "var(--text-faint,#9CA3AF)" })}>{fmt(r.curMax)}</td>
                <td style={Object.assign({}, S.td, { textAlign: "right", fontWeight: 600 })}>{fmt(r.newMax)}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </div>}
    </div>
  );
}

// Excel-style column-header filter: funnel icon opens a checkbox dropdown with
// Select all / None / Clear. sel is null (no filter, all shown), or an array of
// values to show ([] = show none). Collapses back to null when everything is checked.
function FcHeadFilter(props) {
  var _o = useState(false), open = _o[0], setOpen = _o[1];
  var _d = useState([]), draft = _d[0], setDraft = _d[1];
  var _pos = useState(null), pos = _pos[0], setPos = _pos[1];
  var btnRef = useRef(null);
  var options = props.options || [];
  var sel = props.sel;                       // committed: null = show all, [] = show none, array = show those
  var active = sel != null;                  // funnel lights up whenever a filter is committed
  var allVals = options.map(function (o) { return o.value; });
  function isChecked(v) { return draft.indexOf(v) !== -1; }
  function toggle(v) { var cur = draft.slice(); var i = cur.indexOf(v); if (i === -1) cur.push(v); else cur.splice(i, 1); setDraft(cur); }
  function openMenu() { if (btnRef.current) { var r = btnRef.current.getBoundingClientRect(); setPos({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, (typeof window !== "undefined" ? window.innerWidth : 1200) - 190)) }); } setDraft(sel == null ? allVals.slice() : sel.slice()); setOpen(true); }
  function commitAndClose() {
    var next = draft.slice();
    // all checked => no filter (show all); otherwise keep the exact set (incl. [] = show none)
    if (next.length === allVals.length && allVals.every(function (v) { return next.indexOf(v) !== -1; })) next = null;
    props.onSel(next);
    setOpen(false);
  }
  var lnk = { border: "none", background: "transparent", cursor: "pointer", padding: 0, fontSize: 11, fontWeight: 600 };
  return <th style={Object.assign({}, props.thStyle, props.align === "right" ? { textAlign: "right" } : {}, { whiteSpace: "nowrap", verticalAlign: "middle" })}>
    <span onClick={props.onSort} style={{ cursor: "pointer", userSelect: "none", verticalAlign: "middle" }}>{props.label}{props.sortActive ? (props.sortDir === "desc" ? " ▾" : " ▴") : ""}</span>
    <button ref={btnRef} onClick={function (e) { e.stopPropagation(); if (open) commitAndClose(); else openMenu(); }} title="Filter" style={{ marginLeft: 6, verticalAlign: "middle", border: "none", background: active ? "#E0F2FE" : "transparent", cursor: "pointer", padding: 3, borderRadius: 5, color: active ? "#0284C7" : "#9CA3AF", lineHeight: 0 }}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill={active ? "#0284C7" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" /></svg>
    </button>
    {open && <>
      <div onClick={commitAndClose} style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000 }} />
      <div style={{ position: "fixed", top: pos ? pos.top : 0, left: pos ? pos.left : 0, zIndex: 1001, background: "var(--panel,#fff)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.14)", padding: 8, minWidth: 180, maxWidth: 320, textAlign: "left", fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>
        <div style={{ display: "flex", gap: 12, padding: "2px 6px 8px", borderBottom: "1px solid var(--border-soft,#F3F4F6)", marginBottom: 6 }}>
          <button onClick={function () { setDraft(allVals.slice()); }} style={Object.assign({}, lnk, { color: "#0B6FA8" })}>Select all</button>
          <button onClick={function () { setDraft([]); }} style={Object.assign({}, lnk, { color: "var(--text-muted,#6B7280)" })}>Uncheck all</button>
        </div>
        <div style={{ maxHeight: 220, overflow: "auto" }}>
          {options.map(function (o) {
            var ck = isChecked(o.value);
            return <div key={o.value} onClick={function () { toggle(o.value); }} style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "5px 6px", borderRadius: 6, cursor: "pointer", fontSize: 13, color: "var(--text-2,#374151)" }}>
              <span style={{ width: 16, height: 16, marginTop: 1, borderRadius: 4, border: "1.5px solid " + (ck ? "#0EA5E9" : "#CBD5E1"), background: ck ? "#0EA5E9" : "#fff", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{ck && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}</span>
              <span style={{ flex: 1, lineHeight: 1.35 }}>{o.label}</span>
            </div>;
          })}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid var(--border-soft,#F3F4F6)", marginTop: 6, paddingTop: 6 }}>
          <span style={{ fontSize: 10.5, color: "var(--text-faint,#9CA3AF)" }}>Applies when you click away</span>
          <button onClick={function () { props.onSel(null); setOpen(false); }} style={{ border: "1px solid var(--border,#E5E7EB)", background: "var(--panel,#fff)", color: "var(--text-muted,#6B7280)", fontSize: 11, fontWeight: 600, cursor: "pointer", padding: "4px 10px", borderRadius: 6 }}>Clear filter</button>
        </div>
      </div>
    </>}
  </th>;
}

function FcTextFilter(props) {
  var _o = useState(false), open = _o[0], setOpen = _o[1];
  var _pos = useState(null), pos = _pos[0], setPos = _pos[1];
  var btnRef = useRef(null);
  var val = props.value || null;                 // { mode, text } or null
  var mode = val ? (val.mode || "contains") : "contains";
  var text = val ? (val.text || "") : "";
  var active = !!(val && val.text);
  function openMenu() { if (btnRef.current) { var r = btnRef.current.getBoundingClientRect(); setPos({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, (typeof window !== "undefined" ? window.innerWidth : 1200) - 260)) }); } setOpen(true); }
  function update(nextMode, nextText) { if (!nextText) props.onChange(null); else props.onChange({ mode: nextMode, text: nextText }); }
  var modeBtn = function (m, lbl) { var on = mode === m; return <button onClick={function () { update(m, text); }} style={{ flex: 1, border: "1px solid " + (on ? "#0EA5E9" : "var(--border,#E5E7EB)"), background: on ? "#0EA5E9" : "var(--input,#fff)", color: on ? "#fff" : "var(--text-muted,#6B7280)", fontSize: 11, fontWeight: 600, cursor: "pointer", padding: "6px 8px", borderRadius: 6 }}>{lbl}</button>; };
  return <th style={Object.assign({}, props.thStyle, props.align === "right" ? { textAlign: "right" } : {}, { whiteSpace: "nowrap", verticalAlign: "middle" })}>
    <span onClick={props.onSort} style={{ cursor: "pointer", userSelect: "none", verticalAlign: "middle" }}>{props.label}{props.sortActive ? (props.sortDir === "desc" ? " ▾" : " ▴") : ""}</span>
    <button ref={btnRef} onClick={function (e) { e.stopPropagation(); if (open) setOpen(false); else openMenu(); }} title="Filter" style={{ marginLeft: 6, verticalAlign: "middle", border: "none", background: active ? "#E0F2FE" : "transparent", cursor: "pointer", padding: 3, borderRadius: 5, color: active ? "#0284C7" : "#9CA3AF", lineHeight: 0 }}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill={active ? "#0284C7" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" /></svg>
    </button>
    {open && <>
      <div onClick={function () { setOpen(false); }} style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000 }} />
      <div style={{ position: "fixed", top: pos ? pos.top : 0, left: pos ? pos.left : 0, zIndex: 1001, background: "var(--panel,#fff)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.14)", padding: 10, minWidth: 240, textAlign: "left", fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>{modeBtn("contains", "contains")}{modeBtn("excludes", "does not contain")}</div>
        <input autoFocus value={text} onChange={function (e) { update(mode, e.target.value); }} onKeyDown={function (e) { if (e.key === "Enter" || e.key === "Escape") setOpen(false); }} placeholder="Type to filter..." style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", border: "1px solid var(--border,#E5E7EB)", borderRadius: 6, fontSize: 13, color: "var(--text-2,#374151)", fontFamily: "'Varela Round', sans-serif" }} />
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid var(--border-soft,#F3F4F6)", marginTop: 8, paddingTop: 8 }}>
          <span style={{ fontSize: 10.5, color: "var(--text-faint,#9CA3AF)" }}>Filters as you type</span>
          <button onClick={function () { props.onChange(null); setOpen(false); }} style={{ border: "1px solid var(--border,#E5E7EB)", background: "var(--panel,#fff)", color: "var(--text-muted,#6B7280)", fontSize: 11, fontWeight: 600, cursor: "pointer", padding: "4px 10px", borderRadius: 6 }}>Clear filter</button>
        </div>
      </div>
    </>}
  </th>;
}

function ForecastingTool(props) {
  var toast = props.toast, cred = props.cred, ok = props.ok, lp = props.lp;
  var S = makeStyles("#0EA5E9");

  var _hd = useState([]), headers = _hd[0], setHeaders = _hd[1];
  var _rw = useState([]), rows = _rw[0], setRows = _rw[1];
  var _fn = useState(""), fileName = _fn[0], setFileName = _fn[1];
  var _dw = useState(""), detectedWh = _dw[0], setDetectedWh = _dw[1];
  var _wh = useState(""), warehouse = _wh[0], setWarehouse = _wh[1];
  var _md = useState("non"), mode = _md[0], setMode = _md[1];
  var _fmt = useState(null), formatted = _fmt[0], setFormatted = _fmt[1];
  var _st = useState(null), stats = _st[0], setStats = _st[1];
  var _busy = useState(false), busy = _busy[0], setBusy = _busy[1];
  var _tab = useState("forecast"), tab = _tab[0], setTab = _tab[1];
  // Phase 2 state
  var _gm = useState("none"), globalMethod = _gm[0], setGlobalMethod = _gm[1];
  var _gr = useState("1.10"), growth = _gr[0], setGrowth = _gr[1];
  var _tc = useState([]), targetCols = _tc[0], setTargetCols = _tc[1];
  var _rm = useState({}), rowMethod = _rm[0], setRowMethod = _rm[1];
  var _rg = useState({}), rowGrowth = _rg[0], setRowGrowth = _rg[1];
  var _me = useState({}), manualEdits = _me[0], setManualEdits = _me[1];
  var _dbf = useState(false), dropBelowFinal = _dbf[0], setDropBelowFinal = _dbf[1];
  var _hd = useState(false), hideDropped = _hd[0], setHideDropped = _hd[1];
  // Sales-exceeding-forecast overlay
  var _sef = useState([]), sefCodes = _sef[0], setSefCodes = _sef[1];
  var _sefn = useState(""), sefFileName = _sefn[0], setSefFileName = _sefn[1];
  var _sefo = useState(false), sefOnly = _sefo[0], setSefOnly = _sefo[1];
  var _dgF = useState(false), dragF = _dgF[0], setDragF = _dgF[1];
  var _dgS = useState(false), dragS = _dgS[0], setDragS = _dgS[1];
  var _sk = useState(""), sortKey = _sk[0], setSortKey = _sk[1];
  var _sd = useState("asc"), sortDir = _sd[0], setSortDir = _sd[1];
  var _so = useState(null), sortOrder = _so[0], setSortOrder = _so[1];
  var _q = useState(""), query = _q[0], setQuery = _q[1];
  var _colf = useState({}), colFilters = _colf[0], setColFilters = _colf[1];
  function setColF(col, next) { var u = Object.assign({}, colFilters); if (next == null) delete u[col]; else u[col] = next; setColFilters(u); }
  var _sdi = useState({}), sdInfo = _sdi[0], setSdInfo = _sdi[1];
  var _bki = useState({}), bkoInfo = _bki[0], setBkoInfo = _bki[1];
  var _pd = useState(function () { var d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }), pullDate = _pd[0], setPullDate = _pd[1];
  // Phase 3 (TP Forecast) state
  // TP Forecast: multiple independent report sessions (one sub-tab each).
  var _tpss = useState([]), tpSessions = _tpss[0], setTpSessions = _tpss[1];
  var _tpai = useState(0), tpActive = _tpai[0], setTpActive = _tpai[1];
  var _tpbusy = useState(false), tpBusy = _tpbusy[0], setTpBusy = _tpbusy[1];
  var _tppend = useState(null), tpPending = _tppend[0], setTpPending = _tppend[1];   // parsed report awaiting warehouse pick: { fileName, headers, rows, warehouses }
  var _tppick = useState({}), tpPicked = _tppick[0], setTpPicked = _tppick[1];       // { warehouse: true } checkbox map in the picker
  var tpReadyRef = useRef(false);
  var tpAct = tpSessions[tpActive] || null;
  var tpHeaders = tpAct ? tpAct.headers : [];
  var tpRows = tpAct ? tpAct.rows : [];
  var tpFileName = tpAct ? tpAct.fileName : "";
  var tpWarehouse = tpAct ? (tpAct.warehouse || "") : "";
  var tpFinalCol = tpAct ? tpAct.finalCol : -1;
  var tpFormatted = tpAct ? tpAct.formatted : null;
  var tpStats = tpAct ? tpAct.stats : null;
  var tpSort = tpAct ? (tpAct.sort || null) : null;
  function patchTpSession(patch) { setTpSessions(function (prev) { var u = prev.slice(); if (u[tpActive]) u[tpActive] = Object.assign({}, u[tpActive], patch); return u; }); }
  function setTpFinalCol(v) { patchTpSession({ finalCol: v }); }
  function setTpFormatted(v) { patchTpSession({ formatted: v }); }
  function setTpStats(v) { patchTpSession({ stats: v }); }
  function setTpSort(v) { patchTpSession({ sort: v }); }
  function setTpWarehouse(v) { patchTpSession({ warehouse: v }); }
  function closeTpSession(i) {
    var newLen = tpSessions.length - 1;
    setTpSessions(function (prev) { var u = prev.slice(); u.splice(i, 1); return u; });
    setTpActive(function (cur) { var ni = cur; if (i < cur) ni = cur - 1; if (ni > newLen - 1) ni = newLen - 1; if (ni < 0) ni = 0; return ni; });
  }
  var fileRef = useRef(null);
  var tpFileRef = useRef(null);
  var sefFileRef = useRef(null);

  var anchors = useMemo(function () { return fcAnchors(headers); }, [headers]);
  var productCol = useMemo(function () { return fcIdxExact(headers, "Product code"); }, [headers]);
  var descCol = useMemo(function () { return fcIdxExact(headers, "Description"); }, [headers]);
  var classCol = useMemo(function () { return fcIdxExact(headers, "Classification"); }, [headers]);

  // Date facts for Method A (pull-day excluded; ~5am pull means the pull day is incomplete).
  // Uses the Netstock pull date (editable) so MTD divides by the right number of elapsed days,
  // even when Netstock didn't refresh and the upload is older than today.
  var now = new Date();
  var pull = /^\d{4}-\d{2}-\d{2}$/.test(pullDate || "") ? new Date(pullDate + "T00:00:00") : now;
  var dom = pull.getDate();
  var denom = dom - 1; if (denom < 1) denom = 1;
  var daysInMonth = new Date(pull.getFullYear(), pull.getMonth() + 1, 0).getDate();

  function defaultTargetCols(an) {
    if (!an || !an.uploads.length) return [];
    var monShort = now.toLocaleString("en-US", { month: "short" });
    var yr = String(now.getFullYear());
    var hit = -1;
    for (var i = 0; i < an.uploads.length; i++) { var l = an.uploads[i].label; if (l.indexOf(monShort) !== -1 && l.indexOf(yr) !== -1) { hit = i; break; } }
    if (hit < 0) hit = 0;
    return [an.uploads[hit].idx];
  }

  // restore on mount
  useEffect(function () {
    (async function () {
      try { var inp = await idbGet("fc-input"); if (inp && inp.headers) { setHeaders(inp.headers); setRows(inp.rows || []); setFileName(inp.fileName || ""); setDetectedWh(inp.detectedWh || ""); } } catch (e) {}
      try { var res = await idbGet("fc-result"); if (res) { if (res.formattedRows) setFormatted(res.formattedRows); if (res.stats) setStats(res.stats); } } catch (e) {}
      try { var fc = await idbGet("fc-forecast"); if (fc) { if (fc.globalMethod) setGlobalMethod(fc.globalMethod); if (fc.growth) setGrowth(fc.growth); if (fc.targetCols) setTargetCols(fc.targetCols); if (fc.rowMethod) setRowMethod(fc.rowMethod); if (fc.rowGrowth) setRowGrowth(fc.rowGrowth); if (fc.manualEdits) setManualEdits(fc.manualEdits); if (fc.dropBelowFinal != null) setDropBelowFinal(!!fc.dropBelowFinal); if (fc.sefOnly != null) setSefOnly(!!fc.sefOnly); } } catch (e) {}
      try { var sef = await idbGet("fc-sef"); if (sef && sef.codes) { setSefCodes(sef.codes); setSefFileName(sef.fileName || ""); } } catch (e) {}
      try { var sb = await idbGet("fc-sdbko"); if (sb) { if (sb.sd) setSdInfo(sb.sd); if (sb.bko) setBkoInfo(sb.bko); } } catch (e) {}
      try { var tps = await idbGet("fc-tp-sessions"); if (tps && tps.sessions && tps.sessions.length) { setTpSessions(tps.sessions); setTpActive(Math.min(tps.active || 0, tps.sessions.length - 1)); } } catch (e) {}
      tpReadyRef.current = true;
      var m = sGet("fc-mode"); if (m) setMode(m);
      var w = sGet("fc-wh"); if (w) setWarehouse(w);
    })();
  }, []);

  useEffect(function () { if (!warehouse && detectedWh) setWarehouse(detectedWh); }, [detectedWh]);
  // seed default fill-month once headers are known and nothing selected yet
  useEffect(function () { if (headers.length && anchors.uploads.length && targetCols.length === 0) setTargetCols(defaultTargetCols(anchors)); }, [headers]);

  // persist Phase-2 working state
  useEffect(function () {
    if (!headers.length) return;
    idbSet("fc-forecast", { globalMethod: globalMethod, growth: growth, targetCols: targetCols, rowMethod: rowMethod, rowGrowth: rowGrowth, manualEdits: manualEdits, dropBelowFinal: dropBelowFinal, sefOnly: sefOnly }).catch(function () {});
  }, [globalMethod, growth, targetCols, rowMethod, rowGrowth, manualEdits, dropBelowFinal, sefOnly]);

  useEffect(function () { if (!tpReadyRef.current) return; idbSet("fc-tp-sessions", { sessions: tpSessions, active: tpActive }).catch(function () {}); }, [tpSessions, tpActive]);

  function chooseFile() { if (fileRef.current) fileRef.current.click(); }

  function loadForecastFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var parsed = fcParseCSV(reader.result);
        if (parsed.length < 2) { toast("That file has no data rows", "error"); return; }
        var hdr = parsed[0].map(function (h) { return String(h).trim(); });
        var dataRows = parsed.slice(1).map(function (r) {
          var row = r.slice(0, hdr.length);
          while (row.length < hdr.length) row.push("");
          return row;
        });
        var dw = fcDetectWarehouse(file.name);
        setHeaders(hdr); setRows(dataRows); setFileName(file.name); setDetectedWh(dw);
        if (dw) { setWarehouse(dw); sSet("fc-wh", dw); }
        setFormatted(null); setStats(null);
        setSortOrder(null); setSortKey(""); setQuery(""); setColFilters({});
        // new file: clear per-row forecasting overrides, reset fill-month default
        setRowMethod({}); setRowGrowth({}); setManualEdits({}); setTargetCols(defaultTargetCols(fcAnchors(hdr)));
        idbSet("fc-input", { headers: hdr, rows: dataRows, fileName: file.name, detectedWh: dw }).catch(function () {});
        idbDel("fc-result").catch(function () {}); idbDel("fc-forecast").catch(function () {});
        toast("Loaded " + dataRows.length + " forecast rows" + (dw ? " (" + dw + ")" : ""));
      } catch (err) { toast("Error parsing CSV: " + err.message, "error"); }
    };
    reader.readAsText(file);
  }
  function onFile(e) { var file = e.target.files && e.target.files[0]; loadForecastFile(file); e.target.value = ""; }

  function chooseSefFile() { if (sefFileRef.current) sefFileRef.current.click(); }
  function clearSef() { setSefCodes([]); setSefFileName(""); setSefOnly(false); idbDel("fc-sef").catch(function () {}); }
  function loadSefFile(file) {
    if (!file) return;
    var isXlsx = /\.xlsx?$/i.test(file.name);
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var hdr, rws;
        if (isXlsx) {
          var XLSX = require("xlsx");
          var wb = XLSX.read(ev.target.result, { type: "array" });
          var aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "", raw: true });
          hdr = (aoa[0] || []).map(function (x) { return String(x).trim(); });
          rws = aoa.slice(1);
        } else {
          var parsed = fcParseCSV(ev.target.result);
          hdr = (parsed[0] || []).map(function (x) { return String(x).trim(); });
          rws = parsed.slice(1);
        }
        var pc = -1; for (var i = 0; i < hdr.length; i++) { if (hdr[i].toLowerCase() === "product code") { pc = i; break; } }
        if (pc < 0) { toast("No 'Product code' column found in that file", "error"); return; }
        var seen = {}, uniq = [];
        rws.forEach(function (r) { var v = r[pc] == null ? "" : String(r[pc]).trim().toUpperCase(); if (v && !seen[v]) { seen[v] = 1; uniq.push(v); } });
        if (!uniq.length) { toast("No product codes found in that file", "error"); return; }
        setSefCodes(uniq); setSefFileName(file.name);
        idbSet("fc-sef", { codes: uniq, fileName: file.name }).catch(function () {});
        toast("Loaded " + uniq.length + " items from sales-exceeding-forecast file");
      } catch (err) { toast("Error reading file: " + err.message, "error"); }
    };
    if (isXlsx) reader.readAsArrayBuffer(file); else reader.readAsText(file);
  }
  function onSefFile(e) { var file = e.target.files && e.target.files[0]; loadSefFile(file); e.target.value = ""; }

  function changeWarehouse(v) { setWarehouse(v); sSet("fc-wh", v); }
  function changeMode(v) { setMode(v); sSet("fc-mode", v); }

  async function autoFormat() {
    if (!headers.length || !rows.length) { toast("Upload a forecast CSV first", "error"); return; }
    if (!warehouse) { toast("Pick a warehouse first", "error"); return; }
    if (!ok) { lp(); return; }
    if (productCol < 0) { toast("Could not find a 'Product code' column", "error"); return; }
    var classCol = fcIdxExact(headers, "Classification");
    if (classCol < 0) { toast("Could not find a 'Classification' column", "error"); return; }
    setBusy(true);
    try {
      var fetched = await Promise.all([
        fetchAcumatica("whse-replenish", null, cred.username, cred.password),
        fetchAcumatica("short-dating", null, cred.username, cred.password).catch(function () { return []; }),
        fetchAcumatica("backorder", null, cred.username, cred.password).catch(function () { return []; })
      ]);
      var whseRows = fetched[0];
      var sdMap = {}; (fetched[1] || []).forEach(function (r) { var id = String(r.InventoryID || "").trim(); if (id && !sdMap[id]) sdMap[id] = r; });
      var bkoMap = {}; (fetched[2] || []).forEach(function (r) { var id = String(r.InventoryID || "").trim(); if (id && !bkoMap[id]) bkoMap[id] = r; });
      setSdInfo(sdMap); setBkoInfo(bkoMap);
      idbSet("fc-sdbko", { sd: sdMap, bko: bkoMap }).catch(function () {});
      var allowed = {};
      (whseRows || []).forEach(function (r) {
        if (String(r.Warehouse || "").trim() !== warehouse) return;
        var cls = String(r.ReplenishmentClass || "").trim().toUpperCase();
        if (cls !== "A" && cls !== "B" && cls !== "C") return;
        if (String(r.ItemStatus || "").trim().toLowerCase() === "no purchases") return;
        var id = String(r.InventoryID || "").trim();
        if (!id) return;
        var isGen = id.toUpperCase().indexOf("GEN-") !== -1;
        if (mode === "gen" && !isGen) return;
        if (mode === "non" && isGen) return;
        allowed[id] = true;
      });
      var allowedCount = Object.keys(allowed).length;
      var kept = rows.filter(function (row) {
        var pc = String(row[productCol] || "").trim();
        if (!allowed[pc]) return false;
        var cl = String(row[classCol] || "").trim().toUpperCase();
        return cl === "A" || cl === "B" || cl === "C";
      });
      var st = { input: rows.length, allowed: allowedCount, kept: kept.length, dropped: rows.length - kept.length, warehouse: warehouse, mode: mode, at: Date.now() };
      setFormatted(kept); setStats(st);
      setSortOrder(null); setSortKey(""); setQuery(""); setColFilters({});
      // rows changed: clear stale per-row overrides
      setRowMethod({}); setRowGrowth({}); setManualEdits({});
      idbSet("fc-result", { formattedRows: kept, stats: st }).catch(function () {});
      toast("Kept " + kept.length + " of " + rows.length + " rows for " + warehouse);
    } catch (err) {
      toast("Auto-format failed: " + (err && err.message ? err.message : err), "error");
    } finally { setBusy(false); }
  }

  function exportFormatted() {
    if (!formatted || !formatted.length) { toast("Run Auto-format first", "error"); return; }
    var rowsOut = sefActive ? formatted.filter(inSef) : formatted;
    fcDownload(fcToCSV(headers, rowsOut), "forecast_" + (warehouse || "all") + "_" + (mode === "gen" ? "generics" : mode === "all" ? "all" : "nongenerics") + "_formatted.csv");
  }

  function fcDownload(csv, name) {
    var blob = new Blob([csv], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a"); a.href = url; a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ── TP Forecast (generics) ──
  var TP_KEEP = ["Product code", "Location code", "Product description", "Supplier description", "Class", "Velocity", "Main unit of measure"];
  function tpFinalCols() {
    var out = [];
    for (var i = 0; i < tpHeaders.length; i++) { if (/^final fc units/i.test(String(tpHeaders[i]))) out.push({ idx: i, label: String(tpHeaders[i]).replace(/^final fc units\s*/i, "") }); }
    return out;
  }
  function tpDefaultFinal(hdr) {
    // The exported forecast VALUE now comes from the "Maximum level" column
    // (reorder ceiling = safety stock + lead time + replenishment cycle), not the
    // raw "Final FC units" column. We still read the Final FC column's month to
    // LABEL the output header (see tpForecastLabel).
    if (!hdr || !hdr.length) return -1;
    for (var i = 0; i < hdr.length; i++) { if (String(hdr[i]).trim().toLowerCase() === "maximum level") return i; }
    return -1;
  }
  // Build the output header label "Forecast <Month Year>" using the month named in
  // the report's "Final FC units <Mon Year>" column. Falls back to the current
  // month if no Final FC column is present.
  function tpForecastLabel(hdr) {
    var MONTHS = { jan: "January", feb: "February", mar: "March", apr: "April", may: "May", jun: "June", jul: "July", aug: "August", sep: "September", oct: "October", nov: "November", dec: "December" };
    if (hdr && hdr.length) {
      var d0 = new Date(); var curMon = d0.toLocaleString("en-US", { month: "short" }).toLowerCase(); var curYr = String(d0.getFullYear());
      var pick = null, first = null;
      for (var i = 0; i < hdr.length; i++) {
        var h = String(hdr[i]);
        var m = h.match(/^final fc units\s+([a-z]{3})\w*\s+(\d{4})/i);
        if (m) {
          var mon3 = m[1].toLowerCase().slice(0, 3), yr = m[2];
          if (!first) first = { mon3: mon3, yr: yr };
          if (mon3 === curMon && yr === curYr) pick = { mon3: mon3, yr: yr };
        }
      }
      var chosen = pick || first;
      if (chosen && MONTHS[chosen.mon3]) return "Forecast " + MONTHS[chosen.mon3] + " " + chosen.yr;
    }
    var d = new Date();
    return "Forecast " + d.toLocaleString("en-US", { month: "long" }) + " " + d.getFullYear();
  }
  function chooseTpFile() { if (tpFileRef.current) tpFileRef.current.click(); }
  function onTpFile(e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    e.target.value = "";
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var XLSX = require("xlsx");
        var wb = XLSX.read(ev.target.result, { type: "array" });
        // pick the sheet that has a "Product code" + "Location code" header (Report data)
        var hdr = null, rws = null;
        wb.SheetNames.forEach(function (nm) {
          if (hdr) return;
          var aoa = XLSX.utils.sheet_to_json(wb.Sheets[nm], { header: 1, defval: "", raw: true });
          if (!aoa.length) return;
          var h = aoa[0].map(function (x) { return String(x).trim(); });
          var hasP = h.some(function (x) { return x.toLowerCase() === "product code"; });
          var hasL = h.some(function (x) { return x.toLowerCase() === "location code"; });
          if (hasP && hasL) { hdr = h; rws = aoa.slice(1).filter(function (r) { return r.some(function (c) { return String(c).trim() !== ""; }); }); }
        });
        if (!hdr) { toast(file.name + ": no 'Report data' sheet with Product/Location code found", "error"); return; }
        var lCol = fcIdxExact(hdr, "Location code");
        var seen = {}, whList = [];
        rws.forEach(function (r) { var w = String(r[lCol] == null ? "" : r[lCol]).trim(); if (w && !seen[w]) { seen[w] = true; whList.push(w); } });
        whList.sort();
        if (!whList.length) { toast(file.name + ": no warehouses found in the Location code column", "error"); return; }
        var picked = {}; whList.forEach(function (w) { picked[w] = true; });
        setTpPending({ fileName: file.name, headers: hdr, rows: rws, warehouses: whList });
        setTpPicked(picked);
      } catch (err) { toast("Error reading " + file.name + ": " + err.message, "error"); }
    };
    reader.readAsArrayBuffer(file);
  }
  async function confirmTpPick() {
    if (!tpPending) return;
    var chosen = tpPending.warehouses.filter(function (w) { return tpPicked[w]; });
    if (!chosen.length) { toast("Select at least one warehouse", "error"); return; }
    if (!cred || !cred.username || !cred.password || !ok) { toast("Log in to Acumatica first, then Prepare", "error"); lp && lp(); return; }
    var pending = tpPending;
    var hdr = pending.headers, rows = pending.rows;
    var pCol = fcIdxExact(hdr, "Product code"), lCol = fcIdxExact(hdr, "Location code"), cCol = fcIdxExact(hdr, "Class");
    if (pCol < 0 || lCol < 0 || cCol < 0) { toast("Report is missing Product code / Location code / Class", "error"); return; }
    var finalCol = tpDefaultFinal(hdr);
    if (finalCol < 0) { toast("No 'Maximum level' column found in this report — the forecast value column will be missing. Re-export from Netstock with Maximum level included.", "error"); }
    var keepBase = TP_KEEP.map(function (n) { return fcIdxExact(hdr, n); }).filter(function (i) { return i >= 0; });
    var keep = finalCol >= 0 ? keepBase.concat([finalCol]) : keepBase;
    setTpBusy(true);
    try {
      var whseRows = await fetchAcumatica("whse-replenish", null, cred.username, cred.password);
      var newSessions = chosen.map(function (w) {
        var allowed = {};
        (whseRows || []).forEach(function (r) {
          if (String(r.Warehouse || "").trim() !== w) return;
          var cl = String(r.ReplenishmentClass || "").trim().toUpperCase();
          if (cl !== "A" && cl !== "B" && cl !== "C") return;
          if (String(r.ItemStatus || "").trim().toLowerCase() === "no purchases") return;
          var id = String(r.InventoryID || "").trim();
          if (!id || id.toUpperCase().indexOf("GEN-") === -1) return;
          allowed[id] = true;
        });
        var kept = rows.filter(function (row) {
          if (String(row[lCol] || "").trim() !== w) return false;
          if (!allowed[String(row[pCol] || "").trim()]) return false;
          var cl = String(row[cCol] || "").trim().toUpperCase();
          return cl === "A" || cl === "B" || cl === "C";
        }).map(function (row) { return keep.map(function (i) { return row[i]; }); });
        var st = { input: rows.length, allowed: Object.keys(allowed).length, kept: kept.length, dropped: rows.length - kept.length, warehouse: w, at: Date.now() };
        return { id: Date.now() + "-" + Math.random().toString(36).slice(2, 7) + "-" + w, fileName: pending.fileName, headers: hdr, rows: rows, finalCol: finalCol, forecastLabel: tpForecastLabel(hdr), warehouse: w, formatted: kept, stats: st, sort: null };
      });
      setTpSessions(function (prev) { var u = prev.concat(newSessions); setTpActive(prev.length); return u; });
      setTpPending(null); setTpPicked({});
      var total = newSessions.reduce(function (a, s) { return a + s.stats.kept; }, 0);
      toast("Prepared " + newSessions.length + " tab" + (newSessions.length === 1 ? "" : "s") + " (" + total + " rows kept)");
    } catch (err) {
      toast("Prepare failed: " + (err && err.message ? err.message : err), "error");
    } finally { setTpBusy(false); }
  }
  function changeTpFinal(idx) { setTpFinalCol(idx); }
  function tpKeepIdx() {
    var idxs = TP_KEEP.map(function (n) { return fcIdxExact(tpHeaders, n); }).filter(function (i) { return i >= 0; });
    if (tpFinalCol >= 0) idxs.push(tpFinalCol);
    return idxs;
  }
  async function prepareTp() {
    if (!tpHeaders.length || !tpRows.length) { toast("Upload the TP Forecast report first", "error"); return; }
    if (!tpWarehouse) { toast("Pick a warehouse first", "error"); return; }
    if (!ok) { lp(); return; }
    var pCol = fcIdxExact(tpHeaders, "Product code");    var lCol = fcIdxExact(tpHeaders, "Location code");
    var cCol = fcIdxExact(tpHeaders, "Class");
    if (pCol < 0 || lCol < 0 || cCol < 0) { toast("Report is missing Product code / Location code / Class", "error"); return; }
    setTpBusy(true);
    try {
      var whseRows = await fetchAcumatica("whse-replenish", null, cred.username, cred.password);
      var allowed = {};
      (whseRows || []).forEach(function (r) {
        if (String(r.Warehouse || "").trim() !== tpWarehouse) return;
        var cl = String(r.ReplenishmentClass || "").trim().toUpperCase();
        if (cl !== "A" && cl !== "B" && cl !== "C") return;
        if (String(r.ItemStatus || "").trim().toLowerCase() === "no purchases") return;
        var id = String(r.InventoryID || "").trim();
        if (!id || id.toUpperCase().indexOf("GEN-") === -1) return;
        allowed[id] = true;
      });
      var keep = tpKeepIdx();
      var kept = tpRows.filter(function (row) {
        if (String(row[lCol] || "").trim() !== tpWarehouse) return false;
        if (!allowed[String(row[pCol] || "").trim()]) return false;
        var cl = String(row[cCol] || "").trim().toUpperCase();
        return cl === "A" || cl === "B" || cl === "C";
      }).map(function (row) { return keep.map(function (i) { return row[i]; }); });
      var st = { input: tpRows.length, allowed: Object.keys(allowed).length, kept: kept.length, dropped: tpRows.length - kept.length, warehouse: tpWarehouse, at: Date.now() };
      patchTpSession({ formatted: kept, stats: st });
      toast("Prepared " + kept.length + " of " + tpRows.length + " rows for " + tpWarehouse);
    } catch (err) {
      toast("Prepare failed: " + (err && err.message ? err.message : err), "error");
    } finally { setTpBusy(false); }
  }
  function tpKeepIdxFor(hdr, finalCol) {
    var idxs = TP_KEEP.map(function (n) { return fcIdxExact(hdr, n); }).filter(function (i) { return i >= 0; });
    if (finalCol >= 0) idxs.push(finalCol);
    return idxs;
  }
  function exportSessionData(sess) {
    if (!sess || !sess.formatted || !sess.formatted.length) return false;
    var XLSX = require("xlsx");
    var keep = tpKeepIdxFor(sess.headers, sess.finalCol);
    var keptHeaders = keep.map(function (i) { return sess.headers[i]; });
    // Rename the exported value column (Maximum level) to "Forecast <Month Year>".
    if (sess.finalCol >= 0) {
      var lastPos = keep.lastIndexOf(sess.finalCol);
      if (lastPos >= 0) keptHeaders[lastPos] = sess.forecastLabel || "Forecast";
    }
    var ws = XLSX.utils.aoa_to_sheet([keptHeaders].concat(sess.formatted));
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Report data");
    var _wh = sess.warehouse || "";
    var whShort = _wh.indexOf("-") !== -1 ? _wh.split("-").pop() : _wh; if (!whShort) whShort = "all";
    var _d = new Date();
    var md = (_d.getMonth() + 1) + "." + _d.getDate();
    XLSX.writeFile(wb, "TP Forecast - " + whShort + " " + md + ".xlsx");
    return true;
  }
  function exportTp() {
    if (!exportSessionData(tpAct)) { toast("Run Prepare first", "error"); }
  }
  async function exportAllTp() {
    var ready = tpSessions.filter(function (s) { return s.formatted && s.formatted.length; });
    if (!ready.length) { toast("No prepared tabs to export", "error"); return; }
    for (var i = 0; i < ready.length; i++) {
      exportSessionData(ready[i]);
      await new Promise(function (r) { setTimeout(r, 350); }); // stagger so the browser doesn't drop downloads
    }
    toast("Exported " + ready.length + " file" + (ready.length === 1 ? "" : "s"));
  }

  // ── method engine ──
  var growthMult = (function () { var g = parseFloat(growth); return isNaN(g) ? 1 : g; })();
  var growthRelevant = globalMethod === "B" || globalMethod === "F" || Object.keys(rowMethod).some(function (k) { return rowMethod[k] === "B" || rowMethod[k] === "F"; });
  // The "Fill these Upload month(s)" bar is only meaningful for strategy B (the
  // one that can span multiple months). Show it when B is the global strategy or
  // any single row overrides to B; every other strategy fills the current month only.
  var monthBarActive = globalMethod === "B" || Object.keys(rowMethod).some(function (k) { return rowMethod[k] === "B"; });
  // A forecast strategy is in play (global, or any per-row override) — used to
  // show controls (Drop toggle) that only matter when something is being forecast.
  var strategyActive = globalMethod !== "none" || Object.keys(rowMethod).some(function (k) { return rowMethod[k] && rowMethod[k] !== "none"; });
  function methodValueForMonth(row, m, num, gm) {
    if (gm == null) gm = growthMult;
    if (m === "A") { if (num !== anchorNum) return null; var mtd = fcNum(row, anchors.mtd); if (mtd == null) return null; return (mtd / denom) * daysInMonth; }
    if (m === "B") { var lm = fcNum(row, anchors.lastHist); if (lm == null) return null; var step = num - anchorNum + 1; if (step < 1) step = 1; return lm * Math.pow(gm, step); }
    if (m === "C") { var fi = anchors.finals[num]; return fi == null ? null : fcNum(row, fi); }
    if (m === "D") { var vals = anchors.trail3.map(function (i) { return fcNum(row, i); }).filter(function (v) { return v != null; }); if (!vals.length) return null; return vals.reduce(function (a, b) { return a + b; }, 0) / vals.length; }
    if (m === "E") { var lg = fcNum(row, anchors.lastHist); return lg == null ? null : lg; }
    if (m === "F") { var hv = anchors.trail3.map(function (i) { return fcNum(row, i); }).filter(function (v) { return v != null; }); if (!hv.length) return null; return Math.max.apply(null, hv) * gm; }
    if (m === "G") {
      // Avg month-over-month growth across the trailing months, applied once to
      // last month. Current (anchor) month only; no compounding. Blank/zero
      // prior months are skipped so a divide-by-zero can't poison the average.
      if (num !== anchorNum) return null;
      var t = anchors.trail3 || [];
      if (t.length < 2) return null;
      var ratios = [];
      for (var gi = 1; gi < t.length; gi++) {
        var pv = fcNum(row, t[gi - 1]);
        var cv = fcNum(row, t[gi]);
        if (pv == null || pv === 0 || cv == null) continue;
        ratios.push(cv / pv);
      }
      if (!ratios.length) return null;
      var avgRate = ratios.reduce(function (a, b) { return a + b; }, 0) / ratios.length;
      var lm2 = fcNum(row, anchors.lastHist);
      if (lm2 == null) return null;
      return lm2 * avgRate;
    }
    return null;
  }
  function rowKey(row) { return String(row[productCol] == null ? "" : row[productCol]); }
  function computedForMonth(row, num) {
    var rk = rowKey(row);
    var rowM = rowMethod[rk];
    var m = rowM || globalMethod;
    if (!m || m === "none") return null;
    var gm = growthMult;
    if ((rowM === "B" || rowM === "F") && rowGrowth[rk] != null && rowGrowth[rk] !== "") { var pg = parseFloat(rowGrowth[rk]); if (!isNaN(pg)) gm = pg; }
    var v = methodValueForMonth(row, m, num, gm); return v == null ? null : Math.round(v);
  }
  function effectiveForMonth(row, num) {
    var key = rowKey(row) + "@" + num;
    if (Object.prototype.hasOwnProperty.call(manualEdits, key)) {
      var man = manualEdits[key];
      if (man == null || String(man).trim() === "") return null;
      var mv = parseFloat(man); return isNaN(mv) ? null : mv;
    }
    return computedForMonth(row, num);
  }
  function rowBelowFinal(row) {
    if (!dropBelowFinal) return false;
    for (var i = 0; i < targetCols.length; i++) {
      var num = uploadNum(targetCols[i]); if (num == null) continue;
      var man = manualEdits[rowKey(row) + "@" + num];
      if (man != null && String(man).trim() !== "") continue;
      var v = computedForMonth(row, num); if (v == null) continue;
      var fi = anchors.finals[num]; if (fi == null) continue;
      var fin = fcNum(row, fi); if (fin != null && v < fin) return true;
    }
    return false;
  }
  var sefActive = sefOnly && sefCodes && sefCodes.length > 0;
  function inSef(row) { if (!sefActive) return true; return sefCodes.indexOf(String(row[productCol] == null ? "" : row[productCol]).trim().toUpperCase()) !== -1; }
  function pctVsFinal(row, num) {
    var v = effectiveForMonth(row, num); if (v == null) return null;
    var fi = anchors.finals[num]; if (fi == null) return null;
    var fin = fcNum(row, fi); if (fin == null || fin === 0) return null;
    return ((v - fin) / fin) * 100;
  }
  // Trend across the trailing history months (blank = 0): "g" strictly increasing,
  // "d" strictly decreasing, "flat" otherwise.
  function fcTrend(row) { var t = anchors.trail3 || []; if (t.length < 2) return "flat"; var inc = true, dec = true; for (var i = 1; i < t.length; i++) { var p = fcNum(row, t[i - 1]); var c = fcNum(row, t[i]); p = (p == null ? 0 : p); c = (c == null ? 0 : c); if (!(p < c)) inc = false; if (!(p > c)) dec = false; } return inc ? "g" : dec ? "d" : "flat"; }
  var FC_FILTER_OPTS = {
    repl: [{ value: "A", label: "A" }, { value: "B", label: "B" }, { value: "C", label: "C" }, { value: "Other", label: "Other / blank" }],
    strategy: FC_METHODS.map(function (m) { return { value: m.id, label: m.label }; }).concat([{ value: "G", label: "G - 3-mo avg growth x last mo" }]),
    flag: [{ value: "SD", label: "SD (short-dating)" }, { value: "BO", label: "BO (backorder)" }, { value: "None", label: "No flag" }],
    growing: [{ value: "g", label: "Growing" }, { value: "d", label: "Decreasing" }, { value: "flat", label: "Flat / mixed" }]
  };
  function fcReplCat(r) { var c = classCol >= 0 ? String(r[classCol] == null ? "" : r[classCol]).trim().toUpperCase() : ""; return (c === "A" || c === "B" || c === "C") ? c : "Other"; }
  function fcStratCat(r) { return String(rowMethod[rowKey(r)] || globalMethod || "") || "none"; }
  function toggleSort(key) {
    var dir = (sortKey === key && sortDir === "asc") ? "desc" : "asc";
    var base = sefActive ? (formatted || []).filter(inSef) : (formatted || []);
    var d = dir === "asc" ? 1 : -1;
    var ordered = base.slice().sort(function (a, b) {
      var va = sortVal(a, key), vb = sortVal(b, key);
      var na = va == null, nb = vb == null;
      if (na && nb) return 0; if (na) return 1; if (nb) return -1;
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * d;
      va = String(va).toLowerCase(); vb = String(vb).toLowerCase();
      return va < vb ? -d : (va > vb ? d : 0);
    });
    setSortKey(key); setSortDir(dir); setSortOrder(ordered.map(function (r) { return rowKey(r); }));
  }
  function fcCellKey(e, ri, ci) {
    var key = e.key, t = e.target, mv = null;
    if (key === "ArrowDown" || key === "Enter") mv = [ri + 1, ci];
    else if (key === "ArrowUp") mv = [ri - 1, ci];
    else if (key === "ArrowRight") { if (t.selectionStart === t.value.length && t.selectionEnd === t.value.length) mv = [ri, ci + 1]; }
    else if (key === "ArrowLeft") { if (t.selectionStart === 0 && t.selectionEnd === 0) mv = [ri, ci - 1]; }
    if (!mv) return;
    var sel = document.querySelector('[data-fc="' + mv[0] + '-' + mv[1] + '"]');
    if (sel) { e.preventDefault(); sel.focus(); if (sel.select) sel.select(); }
  }
  function fcTh(key, label, align) {
    var active = sortKey === key;
    return <th key={key} onClick={function () { toggleSort(key); }} style={Object.assign({}, S.th, align === "right" ? { textAlign: "right" } : {}, { cursor: "pointer", userSelect: "none", whiteSpace: "nowrap", verticalAlign: "middle" })}>{label}{active ? (sortDir === "desc" ? " ▾" : " ▴") : ""}</th>;
  }
  function sortVal(row, key) {
    if (key === "product") return String(row[productCol] == null ? "" : row[productCol]);
    if (key === "desc") return String(descCol >= 0 ? (row[descCol] == null ? "" : row[descCol]) : "");
    if (key === "mtd") return fcNum(row, anchors.mtd);
    if (key === "growing") { var tr = fcTrend(row); return tr === "g" ? 2 : tr === "flat" ? 1 : 0; }
    if (key === "repl") return String(classCol >= 0 ? (row[classCol] == null ? "" : row[classCol]) : "");
    if (key === "flag") { var pc = String(row[productCol] == null ? "" : row[productCol]).trim(); if (sdInfo[pc]) return "1_" + (sdInfo[pc].BestKnownDating || ""); if (bkoInfo[pc]) return "2_" + (bkoInfo[pc].RecoveryDate || ""); return null; }
    if (key === "final1") return fcNum(row, anchors.final1);
    if (key === "strategy") return String(rowMethod[rowKey(row)] || globalMethod || "");
    if (key === "pct") return pctVsFinal(row, anchorNum);
    if (key.indexOf("hist:") === 0) return fcNum(row, parseInt(key.slice(5), 10));
    if (key.indexOf("upload:") === 0) return effectiveForMonth(row, parseInt(key.slice(7), 10));
    if (key === "uploadview") return effectiveForMonth(row, anchorNum);
    return null;
  }
  function uploadNum(colIdx) { for (var i = 0; i < anchors.uploads.length; i++) { if (anchors.uploads[i].idx === colIdx) return anchors.uploads[i].num; } return null; }
  function setManualM(k, num, v) { var key = k + "@" + num; var u = Object.assign({}, manualEdits); u[key] = (v == null ? "" : v); setManualEdits(u); }
  function setRowM(k, v) { var u = Object.assign({}, rowMethod); if (!v) delete u[k]; else u[k] = v; setRowMethod(u); }
  function setRowG(k, v) { var u = Object.assign({}, rowGrowth); if (v == null || v === "") delete u[k]; else u[k] = v; setRowGrowth(u); }
  var anchorIdx = (function () {
    var monShort = now.toLocaleString("en-US", { month: "short" });
    var yr = String(now.getFullYear());
    for (var i = 0; i < anchors.uploads.length; i++) { var l = anchors.uploads[i].label; if (l.indexOf(monShort) !== -1 && l.indexOf(yr) !== -1) return anchors.uploads[i].idx; }
    return anchors.uploads.length ? anchors.uploads[0].idx : null;
  })();
  var anchorNum = (function () { for (var i = 0; i < anchors.uploads.length; i++) { if (anchors.uploads[i].idx === anchorIdx) return anchors.uploads[i].num; } return 1; })();
  var maxSelectedNum = (function () { var ns = targetCols.map(uploadNum).filter(function (n) { return n != null; }); return ns.length ? Math.max.apply(null, ns) : (anchorNum - 1); })();
  function selectThrough(num) {
    if (globalMethod !== "B") { setTargetCols(anchorIdx != null ? [anchorIdx] : []); return; }
    var idxs = anchors.uploads.filter(function (u) { return u.num >= anchorNum && u.num <= num; }).map(function (u) { return u.idx; }).sort(function (a, b) { return a - b; });
    setTargetCols(idxs.length ? idxs : (anchorIdx != null ? [anchorIdx] : []));
  }
  function changeGlobalMethod(v) {
    setGlobalMethod(v);
    if (v !== "B") setTargetCols(anchorIdx != null ? [anchorIdx] : []);
  }
  function clearOverrides() { setRowMethod({}); setRowGrowth({}); setManualEdits({}); toast("Cleared per-row methods and manual edits"); }

  function resetAll() {
    var hasData = headers.length || rows.length || tpSessions.length || formatted || fileName;
    if (hasData && !window.confirm("Reset the Forecasting tool? This clears the loaded file(s), results, and selections on both tabs.")) return;
    setHeaders([]); setRows([]); setFileName(""); setDetectedWh(""); setWarehouse("");
    setMode("non"); setFormatted(null); setStats(null); setBusy(false); setTab("forecast");
    setGlobalMethod("none"); setGrowth("1.10"); setTargetCols([]); setRowMethod({}); setRowGrowth({}); setManualEdits({}); setDropBelowFinal(false);
    setSefCodes([]); setSefFileName(""); setSefOnly(false);
    setQuery(""); setColFilters({}); setSortOrder(null); setSortKey("");
    setSdInfo({}); setBkoInfo({});
    setTpSessions([]); setTpActive(0); setTpBusy(false); setTpPending(null); setTpPicked({});
    idbDel("fc-input").catch(function () {}); idbDel("fc-result").catch(function () {}); idbDel("fc-forecast").catch(function () {}); idbDel("fc-sef").catch(function () {}); idbDel("fc-sdbko").catch(function () {});
    idbDel("fc-tp-sessions").catch(function () {});
    sDel("fc-mode"); sDel("fc-wh");
    toast("Forecasting reset");
  }

  function clearTp() {
    var hasTp = tpSessions.length;
    if (hasTp && !window.confirm("Clear the TP Forecast tab? This removes all warehouse tabs and their results. The Forecast tab is not affected.")) return;
    setTpSessions([]); setTpActive(0); setTpBusy(false); setTpPending(null); setTpPicked({});
    idbDel("fc-tp-sessions").catch(function () {});
    toast("TP Forecast tab cleared");
  }

  function exportForecast() {
    if (!formatted || !formatted.length) { toast("Run Auto-format first", "error"); return; }
    if (!targetCols.length) { toast("Pick at least one month to fill", "error"); return; }
    var out = formatted.filter(function (row) { return inSef(row) && !rowBelowFinal(row); }).map(function (row) {
      var r = row.slice();
      targetCols.forEach(function (c) {
        var num = uploadNum(c); if (num == null) return;
        var v = effectiveForMonth(row, num);
        if (v != null) r[c] = String(v);
      });
      return r;
    });
    fcDownload(fcToCSV(headers, out), "forecast_" + (warehouse || "all") + "_" + (mode === "gen" ? "generics" : mode === "all" ? "all" : "nongenerics") + "_forecasted.csv");
  }

  var filledCount = useMemo(function () {
    if (!formatted) return 0;
    return formatted.reduce(function (n, row) { return (inSef(row) && !rowBelowFinal(row) && effectiveForMonth(row, anchorNum) != null) ? n + 1 : n; }, 0);
  }, [formatted, globalMethod, growth, rowMethod, manualEdits, anchorNum, dropBelowFinal, targetCols, sefActive, sefCodes]);

  var keptCount = useMemo(function () {
    if (!formatted) return stats ? stats.kept : 0;
    return sefActive ? formatted.filter(inSef).length : formatted.length;
  }, [formatted, stats, sefActive, sefCodes]);

  var droppedCount = useMemo(function () {
    if (!formatted) return 0;
    return formatted.reduce(function (n, row) { return (inSef(row) && rowBelowFinal(row)) ? n + 1 : n; }, 0);
  }, [formatted, globalMethod, growth, rowMethod, manualEdits, dropBelowFinal, targetCols, sefActive, sefCodes]);

  var sortedRows = useMemo(function () {
    if (!formatted) return [];
    var base = sefActive ? formatted.filter(inSef) : formatted;
    var q = query.trim().toLowerCase();
    if (q) base = base.filter(function (r) { var pc = String(r[productCol] == null ? "" : r[productCol]).toLowerCase(); var d = descCol >= 0 ? String(r[descCol] == null ? "" : r[descCol]).toLowerCase() : ""; return pc.indexOf(q) !== -1 || d.indexOf(q) !== -1; });
    var fPt = colFilters.productText;
    if (fPt && fPt.text) { var pq = String(fPt.text).toLowerCase(); base = base.filter(function (r) { var pc = String(r[productCol] == null ? "" : r[productCol]).toLowerCase(); var hit = pc.indexOf(pq) !== -1; return fPt.mode === "excludes" ? !hit : hit; }); }
    var fDt = colFilters.descText;
    if (fDt && fDt.text && descCol >= 0) { var dq = String(fDt.text).toLowerCase(); base = base.filter(function (r) { var d = String(r[descCol] == null ? "" : r[descCol]).toLowerCase(); var hit = d.indexOf(dq) !== -1; return fDt.mode === "excludes" ? !hit : hit; }); }
    var fRepl = colFilters.repl, fStrat = colFilters.strategy, fFlag = colFilters.flag, fGrow = colFilters.growing;
    if (fRepl) base = base.filter(function (r) { return fRepl.indexOf(fcReplCat(r)) !== -1; });
    if (fStrat) base = base.filter(function (r) { return fStrat.indexOf(fcStratCat(r)) !== -1; });
    if (fFlag) base = base.filter(function (r) { var pc = String(r[productCol] == null ? "" : r[productCol]).trim(); var s = !!sdInfo[pc], b = !!bkoInfo[pc]; return (s && fFlag.indexOf("SD") !== -1) || (b && fFlag.indexOf("BO") !== -1) || (!s && !b && fFlag.indexOf("None") !== -1); });
    if (fGrow) base = base.filter(function (r) { return fGrow.indexOf(fcTrend(r)) !== -1; });
    if (hideDropped) base = base.filter(function (r) { return !rowBelowFinal(r); });
    if (!sortOrder || !sortOrder.length) return base;
    var pos = {}; for (var i = 0; i < sortOrder.length; i++) { if (!(sortOrder[i] in pos)) pos[sortOrder[i]] = i; }
    return base.slice().sort(function (a, b) {
      var ia = pos[rowKey(a)]; var ib = pos[rowKey(b)];
      if (ia == null) ia = Infinity; if (ib == null) ib = Infinity;
      return ia - ib;
    });
  }, [formatted, sefActive, sefCodes, sortOrder, query, colFilters, rowMethod, globalMethod, sdInfo, bkoInfo, anchors, hideDropped, dropBelowFinal, manualEdits, targetCols]);

  var tpSortedRows = useMemo(function () {
    if (!tpFormatted) return [];
    if (!tpSort) return tpFormatted;
    var col = tpSort.col, d = tpSort.dir === "asc" ? 1 : -1;
    return tpFormatted.slice().sort(function (a, b) {
      var va = a[col], vb = b[col];
      var na = va == null || va === "", nb = vb == null || vb === "";
      if (na && nb) return 0; if (na) return 1; if (nb) return -1;
      var fa = parseFloat(String(va).replace(/,/g, "")), fb = parseFloat(String(vb).replace(/,/g, ""));
      if (!isNaN(fa) && !isNaN(fb)) return (fa - fb) * d;
      var sa = String(va).toLowerCase(), sb = String(vb).toLowerCase();
      return sa < sb ? -d : (sa > sb ? d : 0);
    });
  }, [tpFormatted, tpSort, tpActive]);

  var btnBlue = Object.assign({}, S.btn(), { border: "1px solid #0A8FCC" });
  var btnSecondary = Object.assign({}, S.btn("ghost"), { background: "var(--tint-blue,#F3F8FC)", color: "#0B6FA8", border: "1px solid #C2DCEE" });
  var PANEL_BG = "var(--panel-2,#EFF2F6)", PANEL_BORDER = "var(--border,#DBE2EA)";

  var lastMonthLabel = anchors.lastHist >= 0 ? String(headers[anchors.lastHist]).replace(/^hist:\s*/i, "") : "Last mo";

  return <div>
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 20 }}>
      <button onClick={function () { setTab("forecast"); }} style={S.pill(tab === "forecast", "#0EA5E9")}>Forecast</button>
      <button onClick={function () { setTab("tp"); }} style={S.pill(tab === "tp", "#0EA5E9")}>Generic TP Forecasts</button>
      <button onClick={function () { setTab("replenish"); }} style={S.pill(tab === "replenish", "#0EA5E9")}>Replenishment Update</button>
      {tab !== "replenish" && <button onClick={tab === "tp" ? clearTp : resetAll} title={tab === "tp" ? "Clear the TP Forecast tab only (does not affect the Forecast tab)" : "Clear loaded files, results, and selections on both tabs"} style={Object.assign({}, S.btn("ghost"), { marginLeft: "auto", fontSize: 12, color: "#DC2626", borderColor: "#FCA5A5" })}>{tab === "tp" ? "Clear" : "Reset"}</button>}
    </div>

    {tab === "tp" && <div>
      {tpSessions.length === 0 && <div style={S.card}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 4 }}>TP Forecast report (generics)</div>
            <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)" }}>Upload one Netstock TP Forecast report (.xlsx, 'Report data' sheet). You'll pick which warehouses to open as tabs.</div>
          </div>
          <div>
            <input ref={tpFileRef} type="file" accept=".xlsx,.xls" onChange={onTpFile} style={{ display: "none" }} />
            <button onClick={chooseTpFile} style={S.btn()}><IconUpload /> Upload report</button>
          </div>
        </div>
      </div>}

      {tpPending && <div onClick={function () { setTpPending(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
        <div onClick={function (e) { e.stopPropagation(); }} style={{ background: "var(--panel,#fff)", borderRadius: 12, padding: 24, width: 420, maxWidth: "90vw", maxHeight: "80vh", display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 16, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 4 }}>Select warehouses</div>
          <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)", marginBottom: 14 }}>{tpPending.warehouses.length} warehouse{tpPending.warehouses.length === 1 ? "" : "s"} found in {tpPending.fileName}. Each one you pick opens as its own tab.</div>
          <div style={{ display: "flex", gap: 12, marginBottom: 8 }}>
            <button onClick={function () { var p = {}; tpPending.warehouses.forEach(function (w) { p[w] = true; }); setTpPicked(p); }} style={{ border: "none", background: "transparent", color: "#0B6FA8", fontSize: 12, fontWeight: 600, cursor: "pointer", padding: 0 }}>Select all</button>
            <button onClick={function () { setTpPicked({}); }} style={{ border: "none", background: "transparent", color: "var(--text-muted,#6B7280)", fontSize: 12, fontWeight: 600, cursor: "pointer", padding: 0 }}>Clear all</button>
          </div>
          <div style={{ overflow: "auto", flex: 1, border: "1px solid var(--border-soft,#F3F4F6)", borderRadius: 8, padding: 4 }}>
            {tpPending.warehouses.map(function (w) { var ck = !!tpPicked[w]; return <div key={w} onClick={function () { var p = Object.assign({}, tpPicked); if (p[w]) delete p[w]; else p[w] = true; setTpPicked(p); }} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", borderRadius: 6, cursor: "pointer", fontSize: 14, color: "var(--text-2,#374151)" }}>
              <span style={{ width: 18, height: 18, borderRadius: 4, border: "1.5px solid " + (ck ? "#0EA5E9" : "#CBD5E1"), background: ck ? "#0EA5E9" : "#fff", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{ck && <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}</span>
              <span style={{ fontWeight: 500 }}>{w}</span>
            </div>; })}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
            <button onClick={function () { setTpPending(null); }} disabled={tpBusy} style={S.btn("ghost")}>Cancel</button>
            <button onClick={confirmTpPick} disabled={tpBusy} style={Object.assign({}, S.btn(), tpBusy ? { opacity: 0.7, cursor: "wait" } : {})}>{tpBusy ? <><Spinner color="#fff" size={14} /> Preparing...</> : ("Prepare " + tpPending.warehouses.filter(function (w) { return tpPicked[w]; }).length + " tab" + (tpPending.warehouses.filter(function (w) { return tpPicked[w]; }).length === 1 ? "" : "s"))}</button>
          </div>
        </div>
      </div>}

      {tpSessions.length > 0 && <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          {tpSessions.map(function (s, i) { var on = i === tpActive; return <div key={s.id} onClick={function () { setTpActive(i); }} title={(s.warehouse || "(no warehouse)") + " — " + s.fileName} style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 16px", borderRadius: "10px 10px 0 0", cursor: "pointer", fontSize: 12.5, fontWeight: 600, border: "1px solid " + (on ? "#0EA5E9" : "var(--border,#E5E7EB)"), background: on ? "#0EA5E9" : "#fff", color: on ? "#fff" : "#6B7280", whiteSpace: "nowrap", flexShrink: 0 }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 180 }}>{s.warehouse || s.fileName}</span>
            <span onClick={function (e) { e.stopPropagation(); closeTpSession(i); }} title="Close this tab" style={{ fontWeight: 700, lineHeight: 1, opacity: 0.6 }}>{"×"}</span>
          </div>; })}
        </div>
        {tpSessions.length > 1 && <button onClick={exportAllTp} style={S.btn("ghost")}><IconDL /> Export all ({tpSessions.filter(function (s) { return s.formatted && s.formatted.length; }).length})</button>}
      </div>}

      {tpStats && <div style={{ display: "flex", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
        <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0, minWidth: 120 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Report rows</div><div style={{ fontSize: 24, fontWeight: 700, color: "var(--text,#1F2937)", marginTop: 4 }}>{tpStats.input}</div></div>
        <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0, minWidth: 120 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Kept</div><div style={{ fontSize: 24, fontWeight: 700, color: "#0EA5E9", marginTop: 4 }}>{tpStats.kept}</div></div>
        <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0, minWidth: 120 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Dropped</div><div style={{ fontSize: 24, fontWeight: 700, color: "var(--text-faint,#9CA3AF)", marginTop: 4 }}>{tpStats.dropped}</div></div>
        <div style={Object.assign({}, S.card, { flex: 1, padding: "16px 20px", marginBottom: 0, minWidth: 120 })}><div style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", textTransform: "uppercase", fontWeight: 600 }}>Generics in {tpStats.warehouse}</div><div style={{ fontSize: 24, fontWeight: 700, color: "var(--text,#1F2937)", marginTop: 4 }}>{tpStats.allowed}</div></div>
      </div>}

      {tpFormatted && tpFormatted.length > 0 && <div style={Object.assign({}, S.card, { padding: 0, overflow: "hidden" })}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderBottom: "1px solid var(--border-soft,#F3F4F6)" }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text,#1F2937)" }}>{tpWarehouse}<span style={{ fontWeight: 400, color: "var(--text-faint,#9CA3AF)" }}>{"  ·  " + (tpStats ? tpStats.kept : tpFormatted.length) + " rows"}</span></div>
          <button onClick={exportTp} style={S.btn("ghost")}><IconDL /> Export xlsx</button>
        </div>
        <div style={{ maxHeight: 520, overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{tpKeepIdx().map(function (i, ci) { var active = tpSort && tpSort.col === ci; return <th key={ci} onClick={function () { setTpSort(active ? (tpSort.dir === "desc" ? { col: ci, dir: "asc" } : null) : { col: ci, dir: "desc" }); }} style={Object.assign({}, S.th, ci >= 4 ? { textAlign: "right" } : {}, { cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" })}>{tpHeaders[i]}{active ? (tpSort.dir === "desc" ? " ▾" : " ▴") : ""}</th>; })}</tr></thead>
            <tbody>
              {tpSortedRows.slice(0, 500).map(function (row, ri) {
                return <tr key={ri}>{row.map(function (cell, ci) { return <td key={ci} style={Object.assign({}, S.td, ci >= 4 ? { textAlign: "right", fontVariantNumeric: "tabular-nums" } : {}, ci === 0 ? { fontWeight: 500, whiteSpace: "nowrap" } : {})}>{String(cell == null ? "" : cell)}</td>; })}</tr>;
              })}
            </tbody>
          </table>
        </div>
        {tpFormatted.length > 500 && <div style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-faint,#9CA3AF)", borderTop: "1px solid var(--border-soft,#F3F4F6)" }}>Showing first 500 of {tpFormatted.length} rows. The export includes all of them.</div>}
      </div>}

      {tpSessions.length > 0 && tpStats && (!tpFormatted || tpFormatted.length === 0) && <div style={{ fontSize: 13, color: "var(--text-faint,#9CA3AF)", padding: "8px 4px" }}>No generics stocked in {tpWarehouse} matched the report's A/B/C rows for this location.</div>}
    </div>}

    {tab === "replenish" && <div>
      <ReplenishUpdate toast={toast} cred={cred} lp={lp} />
    </div>}

    {tab === "forecast" && <div>
      {(!stats || !sefFileName) && <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 20 }}>
        {!stats && <div onDragOver={function (e) { e.preventDefault(); setDragF(true); }} onDragLeave={function (e) { e.preventDefault(); setDragF(false); }} onDrop={function (e) { e.preventDefault(); setDragF(false); var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) loadForecastFile(f); }} style={Object.assign({}, S.card, { flex: 1, minWidth: 320, marginBottom: 0 }, dragF ? { borderColor: "#0EA5E9", borderStyle: "dashed", background: "var(--tint-sky,#F0F9FF)" } : {})}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
            <div>
              <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 4 }}>Netstock forecast file</div>
              <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)" }}>{fileName ? (fileName + "  -  " + rows.length + " rows") : "Drag a CSV here, or click Upload — the multi-forecast export from Netstock."}</div>
            </div>
            <div>
              <input ref={fileRef} type="file" accept=".csv,text/csv" onChange={onFile} style={{ display: "none" }} />
              <button onClick={chooseFile} style={S.btn()}><IconUpload /> {fileName ? "Replace file" : "Upload CSV"}</button>
            </div>
          </div>
        </div>}
        {!sefFileName && <div onDragOver={function (e) { e.preventDefault(); setDragS(true); }} onDragLeave={function (e) { e.preventDefault(); setDragS(false); }} onDrop={function (e) { e.preventDefault(); setDragS(false); var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) loadSefFile(f); }} style={Object.assign({}, S.card, { flex: 1, minWidth: 320, marginBottom: 0 }, dragS ? { borderColor: "#0EA5E9", borderStyle: "dashed", background: "var(--tint-sky,#F0F9FF)" } : {})}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
            <div>
              <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text,#1F2937)", marginBottom: 4 }}>Sales exceeding forecast <span style={{ fontSize: 12, fontWeight: 500, color: "var(--text-faint,#9CA3AF)" }}>(optional)</span></div>
              <div style={{ fontSize: 13, color: "var(--text-muted,#6B7280)" }}>Drag a CSV or Excel file here, or click Upload.</div>
            </div>
            <div>
              <input ref={sefFileRef} type="file" accept=".csv,.xlsx,.xls,text/csv" onChange={onSefFile} style={{ display: "none" }} />
              <button onClick={chooseSefFile} style={S.btn()}><IconUpload /> Upload file</button>
            </div>
          </div>
        </div>}
      </div>}

      {headers.length > 0 && <div style={S.card}>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 20, flexWrap: "wrap" }}>
          <div style={{ position: "relative" }}>
            <label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 6 }}>Warehouse</label>
            <select value={warehouse} onChange={function (e) { changeWarehouse(e.target.value); }} style={Object.assign({}, S.sel, { minWidth: 160 })}>
              {warehouse === "" && <option value="">Select...</option>}
              {(function () {
                var list = FC_KNOWN_WAREHOUSES.slice();
                if (warehouse && list.indexOf(warehouse) === -1) list.unshift(warehouse);
                return list.map(function (w) { return <option key={w} value={w}>{w}</option>; });
              })()}
            </select>
            {detectedWh ? <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", position: "absolute", top: "100%", left: 0, marginTop: 4, whiteSpace: "nowrap" }}>Detected from filename: {detectedWh}</div> : null}
          </div>
          <div>
            <label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 6 }}>Mode</label>
            <div style={{ display: "flex", gap: 6, background: "var(--chip,#F3F4F6)", padding: 4, borderRadius: 10 }}>
              <button onClick={function () { changeMode("non"); }} style={S.pill(mode === "non", "#0EA5E9")}>Non-generics</button>
              <button onClick={function () { changeMode("gen"); }} style={S.pill(mode === "gen", "#0EA5E9")}>Generics</button>
              <button onClick={function () { changeMode("all"); }} style={S.pill(mode === "all", "#0EA5E9")}>All</button>
            </div>
          </div>
          <div style={{ flex: 1 }} />
          {sefCodes && sefCodes.length > 0 ? <div style={{ alignSelf: "flex-end" }}>
            <button onClick={function () { setSefOnly(!sefOnly); }} title="When on, only items that appear in the uploaded sales-exceeding-forecast file are kept in the table and export. Matched on Product code." style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderRadius: 8, border: "1px solid " + (sefOnly ? "#0EA5E9" : "var(--border,#E5E7EB)"), background: sefOnly ? "var(--tint-sky,#F0F9FF)" : "#fff", color: sefOnly ? "#0369A1" : "var(--text-muted,#6B7280)", fontSize: 12, fontWeight: 500, cursor: "pointer" }}>
              <span style={{ width: 30, height: 16, borderRadius: 9, background: sefOnly ? "#0EA5E9" : "var(--text-faint,#D1D5DB)", position: "relative", flexShrink: 0 }}><span style={{ position: "absolute", top: 2, left: sefOnly ? 16 : 2, width: 12, height: 12, borderRadius: "50%", background: "var(--panel,#fff)", transition: "left 0.15s" }} /></span>
              Only items exceeding forecast
            </button>
          </div> : null}
          <div style={{ display: "flex", gap: 10 }}>
            <button onClick={autoFormat} disabled={busy} style={Object.assign({}, btnSecondary, busy ? { opacity: 0.7, cursor: "wait" } : {})}>{busy ? <><Spinner color="#0B6FA8" size={14} /> Formatting...</> : <><IconFilter /> Auto-format</>}</button>
            {formatted && formatted.length > 0 && <button onClick={exportFormatted} style={btnBlue}><IconDL /> Only Auto-Formatted CSV</button>}
          </div>
        </div>
        {!ok && <div style={{ marginTop: 12, fontSize: 12, color: "#DC2626", display: "flex", alignItems: "center", gap: 6 }}><IconLock /> Log in to Acumatica to fetch warehouse data for auto-format.</div>}
      </div>}

      {stats && <div style={{ position: "sticky", top: 0, zIndex: 20, marginBottom: 20, display: "flex", alignItems: "center", gap: 20, flexWrap: "wrap", padding: "10px 18px", background: "var(--panel,#FFFFFF)", border: "0.5px solid " + PANEL_BORDER, borderRadius: 12, boxShadow: "0 1px 4px rgba(15,23,42,0.06)" }}>
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Input <b style={{ color: "var(--text,#1F2937)", fontVariantNumeric: "tabular-nums" }}>{fcFmt(stats.input)}</b></span>
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Kept <b style={{ color: "#0EA5E9", fontVariantNumeric: "tabular-nums" }}>{fcFmt(keptCount)}</b></span>
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Forecasted <b style={{ color: "#059669", fontVariantNumeric: "tabular-nums" }}>{fcFmt(filledCount)}</b></span>
        <span style={{ width: 1, height: 16, background: "var(--border,#E5E7EB)" }} />
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Strategy <b style={{ color: "var(--text,#1F2937)" }}>{globalMethod === "none" ? "None" : ((FC_METHODS.filter(function (x) { return x.id === globalMethod; })[0] || {}).short || globalMethod)}</b></span>
        {(function () { var d = new Date(); var t = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); var notToday = pullDate !== t; return <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-muted,#6B7280)", marginLeft: "auto" }} title="Date the Netstock forecast was last pulled — MTD run-rate divides by the days elapsed up to this date"><span>Netstock pulled</span><input type="date" value={pullDate} max={t} onChange={function (e) { setPullDate(e.target.value || t); }} style={{ fontSize: 12, padding: "3px 6px", borderRadius: 6, fontFamily: "inherit", color: notToday ? "#92400E" : "var(--text,#1F2937)", background: notToday ? "var(--tint-amber,#FEF3C7)" : "var(--input,#fff)", border: "1px solid " + (notToday ? "#FCD34D" : "var(--text-faint,#D1D5DB)") }} />{notToday ? <span style={{ fontSize: 10, color: "var(--warn-text,#92400E)", fontWeight: 700 }}>not today</span> : null}</span>; })()}
        <span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>Filling <b style={{ color: "var(--text,#1F2937)" }}>{targetCols.map(function (c) { var u = anchors.uploads.filter(function (x) { return x.idx === c; })[0]; return u ? u.label : ""; }).filter(Boolean).join(", ") || "-"}</b></span>
      </div>}

      {formatted && formatted.length > 0 && <div style={Object.assign({}, S.card, { background: PANEL_BG, border: "0.5px solid " + PANEL_BORDER, borderBottom: "none", borderRadius: "14px 14px 0 0", marginBottom: 0 })}>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 20, flexWrap: "wrap", marginBottom: 26 }}>
          <div>
            <label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 6 }}>Strategy (all rows)</label>
            <select value={globalMethod} onChange={function (e) { changeGlobalMethod(e.target.value); }} style={Object.assign({}, S.sel, { minWidth: 280 })}>
              <option value="none">None</option>
              {FC_METHODS.map(function (m) { return <option key={m.id} value={m.id}>{m.label}</option>; })}
            </select>
          </div>
          {growthRelevant && <div style={{ position: "relative" }}>
            <label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 6 }}>Growth (multiplier)</label>
            <input value={growth} onChange={function (e) { setGrowth(e.target.value); }} style={Object.assign({}, S.inp, { width: 90 })} />
            <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", position: "absolute", top: "100%", left: 0, marginTop: 4, whiteSpace: "nowrap" }}>1.10 = +10% (strategies B, F)</div>
          </div>}
          {strategyActive && <div style={{ alignSelf: "flex-end" }}>
            <button onClick={function () { setDropBelowFinal(!dropBelowFinal); }} title="When on, any item whose computed value falls below that month's Netstock Final is removed entirely from the export (the whole row). Typed overrides are exempt." style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderRadius: 8, border: "1px solid " + (dropBelowFinal ? "#0EA5E9" : "var(--border,#E5E7EB)"), background: dropBelowFinal ? "var(--tint-sky,#F0F9FF)" : "#fff", color: dropBelowFinal ? "#0369A1" : "var(--text-muted,#6B7280)", fontSize: 12, fontWeight: 500, cursor: "pointer" }}>
              <span style={{ width: 30, height: 16, borderRadius: 9, background: dropBelowFinal ? "#0EA5E9" : "var(--text-faint,#D1D5DB)", position: "relative", transition: "background 0.15s", flexShrink: 0 }}><span style={{ position: "absolute", top: 2, left: dropBelowFinal ? 16 : 2, width: 12, height: 12, borderRadius: "50%", background: "var(--panel,#fff)", transition: "left 0.15s" }} /></span>
              Drop items below Netstock Final
            </button>
          </div>}
          {strategyActive && dropBelowFinal && <div style={{ alignSelf: "flex-end" }}>
            <button onClick={function () { setHideDropped(!hideDropped); }} title="When on, rows dropped below Netstock Final are hidden from this table entirely (not just greyed out). Export behaviour is unchanged." style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderRadius: 8, border: "1px solid " + (hideDropped ? "#0EA5E9" : "var(--border,#E5E7EB)"), background: hideDropped ? "var(--tint-sky,#F0F9FF)" : "#fff", color: hideDropped ? "#0369A1" : "var(--text-muted,#6B7280)", fontSize: 12, fontWeight: 500, cursor: "pointer" }}>
              <span style={{ width: 30, height: 16, borderRadius: 9, background: hideDropped ? "#0EA5E9" : "var(--text-faint,#D1D5DB)", position: "relative", transition: "background 0.15s", flexShrink: 0 }}><span style={{ position: "absolute", top: 2, left: hideDropped ? 16 : 2, width: 12, height: 12, borderRadius: "50%", background: "var(--panel,#fff)", transition: "left 0.15s" }} /></span>
              Hide dropped rows
            </button>
          </div>}
          <div style={{ flex: 1 }} />
          <div style={{ display: "flex", gap: 10 }}>
            <button onClick={clearOverrides} style={btnSecondary}>Clear overrides</button>
            <button onClick={exportForecast} style={btnBlue}><IconDL /> Forecasted CSV</button>
          </div>
        </div>

        {monthBarActive && <>
        <div style={{ marginBottom: 6, fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500 }}>Fill these Upload month(s):</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
          {anchors.uploads.map(function (u) {
            var on = targetCols.indexOf(u.idx) !== -1;
            var enabled = globalMethod === "B" ? (u.num >= anchorNum && u.num <= maxSelectedNum + 1) : (u.num === anchorNum);
            var disabled = !enabled;
            return <button key={u.idx} disabled={disabled} onClick={function () { selectThrough(u.num); }} style={{ padding: "5px 10px", borderRadius: 8, border: "1px solid " + (on ? "#0EA5E9" : "var(--border,#E5E7EB)"), background: on ? "#0EA5E9" : "#fff", color: on ? "#fff" : (disabled ? "var(--text-faint,#D1D5DB)" : "#6B7280"), fontSize: 12, fontWeight: 500, cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.45 : 1 }}>{u.label}</button>;
          })}
        </div>
        <div style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", marginBottom: 4 }}>Only strategy B can span multiple months &mdash; click forward one month at a time, each compounding the growth. A, C, D, E and F fill the current month only. A typed cell overrides that month; a per-row strategy overrides the global one.</div>
        </>}
      </div>}

      {formatted && formatted.length > 0 && <div style={Object.assign({}, S.card, { padding: 0, overflow: "hidden", border: "0.5px solid " + PANEL_BORDER, borderRadius: "0 0 14px 14px" })}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--border-soft,#F3F4F6)", flexWrap: "wrap" }}>
          <input value={query} onChange={function (e) { setQuery(e.target.value); }} placeholder="Search product code or description..." style={Object.assign({}, S.inp, { flex: "1 1 240px", maxWidth: 360, padding: "8px 12px" })} />
          <span style={{ fontSize: 11, color: "var(--text-faint,#9CA3AF)", display: "inline-flex", alignItems: "center", gap: 5 }}><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#9CA3AF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" /></svg>Filter via the icons in the Replenishment, Growing, SD/BO, and Strategy headers</span>
          {(query.trim() || Object.keys(colFilters).length) ? <button onClick={function () { setQuery(""); setColFilters({}); }} style={{ padding: "5px 10px", borderRadius: 8, fontSize: 12, fontWeight: 500, cursor: "pointer", color: "var(--text-muted,#6B7280)", background: "var(--panel,#fff)", border: "1px solid var(--border,#E5E7EB)" }}>Clear all filters</button> : null}
          <div style={{ marginLeft: "auto", fontSize: 12, color: "var(--text-faint,#9CA3AF)", fontVariantNumeric: "tabular-nums" }}>{sortedRows.length} shown</div>
        </div>
        <div style={{ maxHeight: 560, overflow: "auto" }}>
          <style>{".fc-tbl tbody tr:hover > td{background:#EFF6FF;}"}</style>
          <table className="fc-tbl" style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <FcTextFilter label="Product code" align="left" thStyle={S.th} value={colFilters.productText || null} onChange={function (n) { setColF("productText", n); }} sortActive={sortKey === "product"} sortDir={sortDir} onSort={function () { toggleSort("product"); }} />
              <FcTextFilter label="Description" align="left" thStyle={S.th} value={colFilters.descText || null} onChange={function (n) { setColF("descText", n); }} sortActive={sortKey === "desc"} sortDir={sortDir} onSort={function () { toggleSort("desc"); }} />
              {anchors.trail3.map(function (hi) { return fcTh("hist:" + hi, String(headers[hi]).replace(/^hist:\s*/i, ""), "right"); })}
              {fcTh("mtd", "MTD", "right")}
              <FcHeadFilter label="Growing" align="left" thStyle={S.th} options={FC_FILTER_OPTS.growing} sel={colFilters.growing || null} onSel={function (n) { setColF("growing", n); }} sortActive={sortKey === "growing"} sortDir={sortDir} onSort={function () { toggleSort("growing"); }} />
              <FcHeadFilter label="Replenishment" align="left" thStyle={S.th} options={FC_FILTER_OPTS.repl} sel={colFilters.repl || null} onSel={function (n) { setColF("repl", n); }} sortActive={sortKey === "repl"} sortDir={sortDir} onSort={function () { toggleSort("repl"); }} />
              <FcHeadFilter label="SD/BO" align="left" thStyle={S.th} options={FC_FILTER_OPTS.flag} sel={colFilters.flag || null} onSel={function (n) { setColF("flag", n); }} sortActive={sortKey === "flag"} sortDir={sortDir} onSort={function () { toggleSort("flag"); }} />
              {fcTh("final1", "Final FC", "right")}
              <FcHeadFilter label="Strategy" align="left" thStyle={S.th} options={FC_FILTER_OPTS.strategy} sel={colFilters.strategy || null} onSel={function (n) { setColF("strategy", n); }} sortActive={sortKey === "strategy"} sortDir={sortDir} onSort={function () { toggleSort("strategy"); }} />
              {fcTh("pct", "Final FC/Upload FC % Diff", "right")}
              {targetCols.map(function (c) { var u = anchors.uploads.filter(function (x) { return x.idx === c; })[0]; return fcTh("upload:" + uploadNum(c), u ? u.label : "Upload", "right"); })}
              {fcTh("uploadview", "Upload", "right")}
            </tr></thead>
            <tbody>
              {sortedRows.map(function (row, ri) {
                var k = rowKey(row);
                var dropRow = rowBelowFinal(row);
                var pct = pctVsFinal(row, anchorNum);
                return <tr key={ri} style={Object.assign({}, ri % 2 === 1 ? { background: "var(--panel-2,#FAFBFC)" } : null, dropRow ? { opacity: 0.45 } : null)} title={dropRow ? "Below Netstock Final — excluded from export" : ""}>
                  <td style={Object.assign({}, S.td, { fontWeight: 500, whiteSpace: "nowrap", textDecoration: dropRow ? "line-through" : "none" })}>{row[productCol]}</td>
                  <td title={descCol >= 0 ? String(row[descCol] || "") : ""} style={Object.assign({}, S.td, { maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" })}>{descCol >= 0 ? row[descCol] : ""}</td>
                  {anchors.trail3.map(function (hi) { return <td key={hi} style={Object.assign({}, S.td, { textAlign: "right", fontVariantNumeric: "tabular-nums", color: "var(--text-muted,#6B7280)" })}>{fcFmt(row[hi])}</td>; })}
                  <td style={Object.assign({}, S.td, { textAlign: "right", fontVariantNumeric: "tabular-nums" })}>{fcFmt(row[anchors.mtd])}</td>
                  <td style={Object.assign({}, S.td)}>{(function () { var tr = fcTrend(row); if (tr === "g") return <span title="Each of the last 3 months is higher than the previous" style={{ display: "inline-flex", alignItems: "center", gap: 3, padding: "2px 8px", borderRadius: 999, fontSize: 11, fontWeight: 600, color: "#065F46", background: "#D1FAE5" }}>{"↑"} Growing</span>; if (tr === "d") return <span title="Each of the last 3 months is lower than the previous" style={{ display: "inline-flex", alignItems: "center", gap: 3, padding: "2px 8px", borderRadius: 999, fontSize: 11, fontWeight: 600, color: "#6D28D9", background: "var(--tint-purple,#EDE9FE)" }}>{"↓"} Decreasing</span>; return <span style={{ color: "var(--text-faint,#D1D5DB)" }}>{"–"}</span>; })()}</td>
                  <td style={Object.assign({}, S.td)}>{(function () { var cls = classCol >= 0 ? String(row[classCol] || "").trim().toUpperCase() : ""; if (!cls) return ""; var pal = { A: ["#065F46", "#D1FAE5"], B: ["#92400E", "var(--tint-amber,#FEF3C7)"], C: ["#475569", "#F1F5F9"] }[cls] || ["#475569", "#F1F5F9"]; return <span style={{ display: "inline-block", minWidth: 20, textAlign: "center", padding: "2px 8px", borderRadius: 999, fontSize: 11, fontWeight: 600, color: pal[0], background: pal[1] }}>{cls}</span>; })()}</td>
                  <td style={Object.assign({}, S.td)}>{(function () {
                    var pc = String(row[productCol] == null ? "" : row[productCol]).trim();
                    var s = sdInfo[pc], b = bkoInfo[pc];
                    if (!s && !b) return <span style={{ color: "var(--text-faint,#D1D5DB)" }}>{"–"}</span>;
                    var out = [];
                    if (s) out.push(<span key="sd" title="Short-dating" style={{ display: "inline-block", padding: "2px 8px", borderRadius: 6, fontSize: 11, fontWeight: 600, color: "var(--err-text,#B91C1C)", background: "var(--tint-red,#FEE2E2)", whiteSpace: "nowrap" }}>{"SD" + (s.BestKnownDating ? " · " + s.BestKnownDating : "")}</span>);
                    if (b) out.push(<span key="bo" title="Backorder" style={{ display: "inline-block", padding: "2px 8px", borderRadius: 6, fontSize: 11, fontWeight: 600, color: "var(--warn-text,#92400E)", background: "var(--tint-amber,#FEF3C7)", whiteSpace: "nowrap" }}>{"BO" + (b.RecoveryDate ? " · " + b.RecoveryDate : "")}</span>);
                    return <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>{out}</span>;
                  })()}</td>
                  <td style={Object.assign({}, S.td, { textAlign: "right", fontVariantNumeric: "tabular-nums" })}>{anchors.final1 >= 0 ? fcFmt(row[anchors.final1]) : ""}</td>
                  <td style={Object.assign({}, S.td, { padding: "min(6px,var(--row-y,99px)) 10px" })}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <select value={rowMethod[k] || ""} onChange={function (e) { setRowM(k, e.target.value); }} style={Object.assign({}, S.sel, { padding: "5px 8px", fontSize: 12 })}>
                        <option value="">Use Global Strat</option>
                        <option value="none">None (no strategy)</option>
                        {FC_METHODS.map(function (m) { return <option key={m.id} value={m.id}>{m.id + " - " + m.short}</option>; })}
                        {(function () { var tr = fcTrend(row); return (tr === "g" || tr === "d"); })() ? <option value="G">G - 3-mo avg growth x last mo</option> : null}
                      </select>
                      {(rowMethod[k] === "B" || rowMethod[k] === "F") ? <input type="number" step="0.05" min="0" value={rowGrowth[k] != null && rowGrowth[k] !== "" ? rowGrowth[k] : growth} onChange={function (e) { setRowG(k, e.target.value); }} title="Growth multiplier for this item (overrides the global rate)" style={{ width: 62, padding: "5px 6px", fontSize: 12, borderRadius: 6, border: "1px solid #C2DCEE", background: "var(--tint-blue,#F3F8FC)", color: "#0B6FA8", fontFamily: "inherit" }} /> : null}
                    </div>
                  </td>
                  <td style={Object.assign({}, S.td, { textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: 500, color: pct == null ? "#9CA3AF" : (pct > 0 ? "#059669" : (pct < 0 ? "#DC2626" : "var(--text-muted,#6B7280)")) })}>{pct == null ? "-" : (pct > 0 ? "+" : "") + pct.toFixed(0) + "%"}</td>
                  {targetCols.map(function (c, ci) {
                    var num = uploadNum(c);
                    var mkey = k + "@" + num;
                    var overridden = Object.prototype.hasOwnProperty.call(manualEdits, mkey);
                    var man = overridden ? manualEdits[mkey] : null;
                    var isManual = overridden && man != null && String(man).trim() !== "";
                    var comp = computedForMonth(row, num);
                    var cellVal = overridden ? (man == null ? "" : man) : (comp == null ? "" : comp);
                    return <td key={c} style={Object.assign({}, S.td, { textAlign: "right", padding: "min(6px,var(--row-y,99px)) 10px" })}>
                      <input data-fc={ri + "-" + ci} value={cellVal} onChange={function (e) { setManualM(k, num, e.target.value); }} onKeyDown={function (e) { fcCellKey(e, ri, ci); }} placeholder={comp == null ? "-" : ""} style={{ width: 84, textAlign: "right", padding: "6px 8px", borderRadius: 8, fontSize: 13, fontVariantNumeric: "tabular-nums", border: "1px solid " + (isManual ? "#0EA5E9" : "var(--border,#E5E7EB)"), background: isManual ? "var(--tint-sky,#F0F9FF)" : "var(--panel-2,#F9FAFB)", color: "var(--text,#1F2937)", outline: "none" }} />
                    </td>;
                  })}
                  <td style={Object.assign({}, S.td, { textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: 600, borderLeft: "1px solid #E5E7EB" })}>{(function () {
                    if (dropRow || !inSef(row)) return <span style={{ color: "var(--text-faint,#D1D5DB)", fontWeight: 400 }} title="Excluded from the export CSV">{"—"}</span>;
                    var parts = targetCols.map(function (c) { var num = uploadNum(c); var v = num == null ? null : effectiveForMonth(row, num); return v == null ? null : Math.round(v).toLocaleString(); }).filter(function (x) { return x != null; });
                    if (!parts.length) return <span style={{ color: "var(--text-faint,#D1D5DB)", fontWeight: 400 }} title="Nothing will be written for this row">{"—"}</span>;
                    return <span style={{ color: "#0B6FA8" }} title="Value written to the export CSV">{parts.join(" / ")}</span>;
                  })()}</td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
        <div style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-faint,#9CA3AF)", borderTop: "1px solid var(--border-soft,#F3F4F6)" }}>{formatted.length} items{(query.trim() || Object.keys(colFilters).length) ? " (showing " + sortedRows.length + ")" : ""} - {filledCount} forecasted across {targetCols.length} month{targetCols.length === 1 ? "" : "s"}{dropBelowFinal && droppedCount > 0 ? " · " + droppedCount + " row" + (droppedCount === 1 ? "" : "s") + " below Netstock Final excluded" : ""}. Each cell exports into its own month column; blue cells are manual overrides.</div>
      </div>}

      {headers.length > 0 && (!formatted || !formatted.length) && stats === null && <div style={{ fontSize: 13, color: "var(--text-faint,#9CA3AF)", padding: "8px 4px" }}>Pick a warehouse and mode, then Auto-format to filter the list down to the items worth forecasting.</div>}
    </div>}
  </div>;
}


function PoReconPage(props) {
  var cred = props.cred, ok = props.ok, lp = props.lp, toast = props.toast;
  var _busy = useState(false), busy = _busy[0], setBusy = _busy[1];
  var _log = useState([]), log = _log[0], setLog = _log[1];
  var _summary = useState(null), summary = _summary[0], setSummary = _summary[1];
  var _days = useState(6), days = _days[0], setDays = _days[1];
  var S = useMemo(function() { return makeStyles("#6366F1"); }, []);

  var TRACKER_MAP = {
    "TP-NY": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - BROOKLYN" },
    "TP-OH": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - SEVEN HILLS" },
    "TP-CA": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - HAYWARD" },
    "TP-TX": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - DALLAS" },
    "TP-LI": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - LONG ISLAND" },
    "TP-SD": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - SAN DIEGO" },
    "TP-OTC": { sheetId: "1Akzsql73Fkbkh817m4FZfHrzVqkv5cz9vyS25EofXtY", tab: "RECEIVING - FIREBIRD" },
    "GGM-KY": { sheetId: "1dMZ_8VC6zaqLLWXQHFfuTXgxMfm0T4ip7To1CbXLfMk", tab: "RECEIVING - KY" },
    "GGM-AZ": { sheetId: "1dMZ_8VC6zaqLLWXQHFfuTXgxMfm0T4ip7To1CbXLfMk", tab: "RECEIVING - AZ" },
    "CT-FL": { sheetId: "1atyDm4yT39_z-fl01qS4TrDHaJTonF9hJIi0Q003Jc8", tab: "RECEIVING - FL" },
  };
  function uomToPkgSize(u) { var m = String(u == null ? "" : u).match(/(\d+)\s*$/); return m ? Number(m[1]) : 1; }
  function fmtDate(v) { if (!v) return ""; var s = String(v).trim(); var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return Number(m[2]) + "/" + Number(m[3]) + "/" + m[1]; return s.slice(0, 10); }
  function parseDate(v) { var s = String(v || "").trim(); var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])); var m2 = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m2) return new Date(Number(m2[3]), Number(m2[1]) - 1, Number(m2[2])); return null; }
  function addLog(msg, kind) { setLog(function (p) { return p.concat([{ msg: msg, kind: kind || "info" }]); }); }

  async function readRefs(dest) {
    var resp = await fetch("/api/tracker-read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheetId: dest.sheetId, tab: dest.tab }) });
    var data = await resp.json();
    if (!data || !data.ok) throw new Error(dest.tab + ": " + ((data && data.error) || "read failed"));
    var set = {}; (data.refs || []).forEach(function (r) { set[String(r).trim()] = 1; }); return set;
  }

  async function runRecon() {
    if (!cred || !cred.username || !cred.password) { toast("Acumatica login required", "error"); lp && lp(); return; }
    setBusy(true); setLog([]); setSummary(null);
    try {
      addLog("Pulling reconciliation feeds from Acumatica…");
      var tp = await fetchAcumatica("recon-tp", null, cred.username, cred.password);
      var ggm = await fetchAcumatica("recon-ggm", null, cred.username, cred.password);
      // Pack Size Reference (PURCH - Pack Size Reference): the maintained BOHPKSIZE
      // pack size keyed by NDC. Preferred over the recon GI's own BOHPackSize
      // attribute (often blank), then over the UOM string heuristic. Non-blocking:
      // if it fails, resolvePackSize falls back exactly to the old behavior.
      var pkgRefMap = {};
      var pkgRefDigits = {};   // digits-only NDC -> entry (format-proof fallback)
      var pkgRefById = {};     // ID::<UPPER> -> entry (reliable for vendor-coded items)
      try {
        var pkgRows = await fetchAcumatica("pack-size-ref", null, cred.username, cred.password);
        (pkgRows || []).forEach(function (row) {
          var ndc = (row.NDC || "").trim();
          var invId = (row.InventoryID || "").trim();
          var psv = row.PackSize;
          if (psv == null || psv === "") return;
          if (!ndc && !invId) return;
          var packNum = parseFloat(String(psv).replace(/[^0-9.]/g, ""));
          if (isNaN(packNum) || packNum <= 0) return;
          var entry = { packSize: packNum };
          if (invId) pkgRefById["ID::" + invId.toUpperCase()] = entry;
          if (ndc) {
            ndcVariants(ndc).forEach(function (v) { pkgRefMap[v] = entry; });
            pkgRefMap[normalizeNdc(ndc)] = entry;
            var digits = ndc.replace(/\D/g, "");
            if (digits) pkgRefDigits[digits] = entry;
          }
        });
        addLog("Loaded pack sizes from PURCH - Pack Size Reference (" + Object.keys(pkgRefById).length + " by ID, " + Object.keys(pkgRefDigits).length + " by NDC).");
      } catch (e) { addLog("Pack Size Reference fetch failed — falling back to BOHPackSize/UOM.", "warn"); }
      var rows = (tp || []).concat(ggm || []);
      addLog("Pulled " + rows.length + " PO lines (TP " + (tp || []).length + ", GGM " + (ggm || []).length + ").");

      var lookback = (typeof days === "number" && days > 0) ? days : 6;
      var cutoff = new Date(); cutoff.setHours(0, 0, 0, 0); cutoff.setDate(cutoff.getDate() - lookback);
      var recent = rows.filter(function (r) { var d = parseDate(r.OrderDate); return d && d >= cutoff; });
      addLog("Within last " + lookback + " day(s): " + recent.length + " lines.");

      var groups = {}, skippedNoRef = 0;
      recent.forEach(function (r) {
        var wh = String(r.Warehouse || "").trim(), ref = String(r.VendorRef || "").trim();
        if (!wh || !TRACKER_MAP[wh]) return;
        if (!ref) { skippedNoRef++; return; }
        var k = wh + "||" + ref; if (!groups[k]) groups[k] = { wh: wh, ref: ref, lines: [] }; groups[k].lines.push(r);
      });
      if (skippedNoRef) addLog("Skipped " + skippedNoRef + " line(s) with a blank Vendor Ref — not added.", "warn");
      var whset = {}; Object.keys(groups).forEach(function (k) { whset[groups[k].wh] = 1; });
      var whs = Object.keys(whset);
      if (!whs.length) { addLog("No recent POs mapped to a tracker tab. Nothing to do.", "warn"); setBusy(false); return; }

      var existing = {};
      for (var wi = 0; wi < whs.length; wi++) {
        var d0 = TRACKER_MAP[whs[wi]];
        addLog("Reading existing POs in " + d0.tab + "…");
        existing[whs[wi]] = await readRefs(d0);
      }

      var perWh = {};
      Object.keys(groups).forEach(function (k) {
        var g = groups[k];
        if (existing[g.wh][g.ref]) return;
        if (!perWh[g.wh]) perWh[g.wh] = { rows: [], arrival: [], ndcUnf: [], invId: [], refs: [] };
        g.lines.forEach(function (r) {
          var ndc = (r.SKUNDC && String(r.SKUNDC).trim()) ? String(r.SKUNDC).trim() : String(r.AltID || "").trim();
          // Prefer the maintained Pack Size Reference (by NDC); then the recon GI's
          // BOHPackSize attribute; then the UOM trailing-number heuristic.
          // Exception: GEN- items can share one InventoryID across several NDCs with
          // different pack sizes (BT120 vs BT500); the item-level BOHPKSIZE can't
          // distinguish them, so for GEN- the per-line UOM number wins first.
          var ps;
          var invIdU = String(r.InventoryID || "").trim().toUpperCase();
          var genUomMatch = invIdU.indexOf("GEN-") === 0 ? String(r.UOM == null ? "" : r.UOM).match(/(\d+)\s*$/) : null;
          if (genUomMatch) {
            ps = Number(genUomMatch[1]);
          } else {
            // InventoryID first (exact; distinguishes same-NDC items and vendor-coded
            // items with no NDC), then NDC, then the recon GI's own attr, then UOM.
            var byId = invIdU && pkgRefById["ID::" + invIdU];
            if (byId && byId.packSize) { ps = byId.packSize; }
            else {
              var refHit = lookupPackSizeInRef(ndc, pkgRefMap);
              if (!refHit) { var dig = String(ndc).replace(/\D/g, ""); if (dig && pkgRefDigits[dig]) refHit = pkgRefDigits[dig]; }
              if (refHit && refHit.packSize) { ps = refHit.packSize; }
              else { ps = Number(r.BOHPackSize); if (!ps || isNaN(ps)) ps = uomToPkgSize(r.UOM); }
            }
          }
          var sup = String(r.VendorName || "").toLowerCase();
          var skipArrival = sup.indexOf("vetcove generics") >= 0 || sup.indexOf("bloodworth") >= 0;
          perWh[g.wh].rows.push([r.VendorName || "", ndc, r.Description || "", ps, r.OrderQty != null ? r.OrderQty : "", "=INDEX(D:D,ROW())*INDEX(E:E,ROW())", g.ref, fmtDate(r.OrderDate)]);
          perWh[g.wh].arrival.push(skipArrival ? "" : fmtDate(r.PromisedDate));
          perWh[g.wh].ndcUnf.push(String(ndc).replace(/\D/g, ""));        // Column P: NDC unformatted
          perWh[g.wh].invId.push(String(r.InventoryID || "").trim());     // Column Q: Inventory ID
        });
        perWh[g.wh].refs.push(g.ref);
      });

      var missingWhs = Object.keys(perWh);
      var totalMissingPOs = 0, totalRows = 0;
      missingWhs.forEach(function (w) { totalMissingPOs += perWh[w].refs.length; totalRows += perWh[w].rows.length; });
      if (!totalMissingPOs) { addLog("✓ Everything is already on the trackers. Nothing to add.", "ok"); setSummary({ added: 0, pos: 0, verified: true }); setBusy(false); return; }
      addLog("Found " + totalMissingPOs + " PO(s) missing across " + missingWhs.length + " tab(s) — " + totalRows + " line(s). Adding…");

      var addedTotal = 0;
      for (var mi = 0; mi < missingWhs.length; mi++) {
        var w = missingWhs[mi], dest = TRACKER_MAP[w], pw = perWh[w];
        var aResp = await fetch("/api/tracker-append", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheetId: dest.sheetId, tab: dest.tab, rows: pw.rows, extraColumns: [{ header: "Expected Arrival", values: pw.arrival }, { header: "NDC unformatted", values: pw.ndcUnf }, { header: "Inventory ID", values: pw.invId }] }) });
        var aData = await aResp.json();
        if (aData && aData.ok) { addedTotal += aData.appended; addLog("Added " + aData.appended + " line(s) to " + dest.tab + " — PO(s): " + pw.refs.join(", "), "ok"); }
        else { addLog("Failed to add to " + dest.tab + ": " + ((aData && aData.error) || "unknown"), "error"); }
      }

      addLog("Verifying…");
      var stillMissing = [];
      for (var vi = 0; vi < missingWhs.length; vi++) {
        var w2 = missingWhs[vi], dest2 = TRACKER_MAP[w2];
        var after = await readRefs(dest2);
        perWh[w2].refs.forEach(function (ref) { if (!after[ref]) stillMissing.push(dest2.tab + " / " + ref); });
      }
      if (stillMissing.length) addLog("⚠ Verification: still not found — " + stillMissing.join(", "), "error");
      else addLog("✓ Verified — all added POs are present on the trackers.", "ok");
      setSummary({ added: addedTotal, pos: totalMissingPOs, verified: stillMissing.length === 0 });
    } catch (e) { addLog("Error: " + (e && e.message ? e.message : e), "error"); toast("Reconciliation failed", "error"); }
    finally { setBusy(false); }
  }

  return (
    <div>
      <p style={{ color: "var(--text-muted,#6B7280)", fontSize: 13, marginBottom: 20 }}>Catches POs created directly in Acumatica (not through the hub) that are missing from the FuzeRX / GGM receiving trackers. Pulls a recent window of POs (default 6 days — increase it below to catch backdated or duplicated POs), compares Vendor Ref against what's already logged, and auto-adds anything missing — then re-checks to confirm it landed.</p>
      <div style={S.card}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <button onClick={runRecon} disabled={busy} style={Object.assign({}, S.btn(), { padding: "10px 20px", opacity: busy ? 0.7 : 1 })}>{busy ? "Reconciling…" : "Check & sync trackers"}</button>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--text-2,#374151)" }}>
            Look back
            <input type="number" min="1" max="365" value={days} disabled={busy} onChange={function (e) { var v = parseInt(e.target.value, 10); setDays(isNaN(v) || v < 1 ? 1 : v); }} style={{ width: 64, padding: "6px 8px", border: "1px solid #D1D5DB", borderRadius: 6, fontSize: 13, textAlign: "center", fontFamily: "'Varela Round', sans-serif" }} />
            days
          </label>
          {days !== 6 && !busy && <button onClick={function () { setDays(6); }} style={{ background: "transparent", border: "none", color: "#6366F1", fontSize: 12, cursor: "pointer", textDecoration: "underline", padding: 0 }}>reset to 6</button>}
          {summary && <span style={{ fontSize: 13, color: summary.verified === false ? "#DC2626" : "#059669", fontWeight: 600 }}>{summary.pos === 0 ? "Already in sync" : ("Added " + summary.added + " line(s) across " + summary.pos + " PO(s)" + (summary.verified ? " ✓" : ""))}</span>}
        </div>
      </div>
      {log.length > 0 && <div style={Object.assign({}, S.card, { fontFamily: "monospace", fontSize: 12, lineHeight: 1.6 })}>
        {log.map(function (l, i) { return <div key={i} style={{ color: l.kind === "error" ? "#DC2626" : l.kind === "ok" ? "#059669" : l.kind === "warn" ? "#D97706" : "var(--text-2,#374151)" }}>{l.msg}</div>; })}
      </div>}
    </div>
  );
}

// Every sidebar section set to the same collapsed state.
function allSections(val) {
  var u = {}; ["po", "generic", "hills", "oos", "tracking", "inventory"].forEach(function(k) { u[k] = val; });
  return u;
}

export default function Hub() {
  var _p = useState(function() {
    if (typeof window !== "undefined") {
      var qp = new URLSearchParams(window.location.search).get("page");
      if (qp) return qp;
    }
    // Honor the "Landing tab" preference; "last" (or unset) falls back to the
    // last page the user was on.
    var pr = sGet("app-prefs") || {};
    if (pr.landingPage && pr.landingPage !== "last") return pr.landingPage;
    var s = sGet("active-page"); return s || "TP-NY";
  }), page = _p[0], setPage = _p[1];
  function setPagePersist(p) { setPage(p); sSet("active-page", p); }
  var _c = useState({ username: "", password: "" }), cred = _c[0], setCred = _c[1];
  var _ok = useState(false), ok = _ok[0], setOk = _ok[1];
  var _sl = useState(false), showLogin = _sl[0], setShowLogin = _sl[1];
  var _t = useState(null), toast = _t[0], setToast = _t[1];
  var _cl = useState(true), credLoading = _cl[0], setCredLoading = _cl[1];
  var _gm = useState(null), gmail = _gm[0], setGmail = _gm[1];
  var _sr = useState(function() { var saved = sGet("shipping-rules-v2"); return saved || Object.assign({}, DEFAULT_SHIP_RULES); }), shipRules = _sr[0], setShipRules = _sr[1];
  var _vc = useState(Object.assign({}, CONTACTS)), vendorContacts = _vc[0], setVendorContacts = _vc[1];
  var _vch = useState({}), vendorChannels = _vch[0], setVendorChannels = _vch[1];
  var _sideCol = useState(function() {
    // "Start with sidebar sections collapsed" wins over whatever was left open last time.
    if ((sGet("app-prefs") || {}).collapseSections) return allSections(true);
    return sGet("sidebar-collapsed") || {};
  }), sideCollapsed = _sideCol[0], setSideCollapsed = _sideCol[1];
  var _sideHide = useState(false), sidebarHidden = _sideHide[0], setSidebarHidden = _sideHide[1];
  var _prefs = useState(function() {
    var p = sGet("app-prefs") || {};
    // set the theme synchronously on first render so dark users don't flash light
    if (typeof document !== "undefined") document.documentElement.setAttribute("data-theme", p.darkMode ? "dark" : "light");
    return p;
  }), appPrefs = _prefs[0], setAppPrefs = _prefs[1];
  function updatePrefs(key, val) { var u = Object.assign({}, appPrefs); u[key] = val; setAppPrefs(u); sSet("app-prefs", u); }
  var dark = !!appPrefs.darkMode;
  // Keep <html data-theme> in sync whenever the preference changes.
  useEffect(function() {
    if (typeof document === "undefined") return;
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
  }, [dark]);
  // Paint-spill theme change. The browser takes a picture of the page exactly as it
  // is on screen (scroll position included), the theme flips, and the new page is
  // revealed through a growing blob. Same page on both sides, so nothing jumps.
  function toggleDark(e, next) {
    var flip = function() {
      flushSync(function() { updatePrefs("darkMode", next); });
      document.documentElement.setAttribute("data-theme", next ? "dark" : "light");
    };
    if (!document.startViewTransition || prefersReducedMotion()) { flip(); return; }
    var W = window.innerWidth, H = window.innerHeight;
    var ox = e && e.clientX ? e.clientX : W - 60, oy = e && e.clientY ? e.clientY : 60;
    // A few slow waves around the circle = big rounded lobes, no spikes.
    var waves = [[2, 0.10], [3, 0.09], [5, 0.05]].map(function(w) { return { k: w[0], amp: w[1], ph: Math.random() * Math.PI * 2, drift: (Math.random() - 0.5) * 1.6 }; });
    var full = Math.hypot(Math.max(ox, W - ox), Math.max(oy, H - oy)) / (1 - 0.24) + 20;
    var POINTS = 260, FRAMES = 40, frames = [];
    for (var f = 0; f <= FRAMES; f++) {
      var t = f / FRAMES, grow = t * t * (3 - 2 * t), pts = [];
      for (var i = 0; i < POINTS; i++) {
        var ang = (i / POINTS) * Math.PI * 2, r = 1;
        waves.forEach(function(w) { r += w.amp * Math.sin(w.k * ang + w.ph + w.drift * t); });
        r *= full * grow;
        pts.push((ox + Math.cos(ang) * r).toFixed(1) + "px " + (oy + Math.sin(ang) * r).toFixed(1) + "px");
      }
      frames.push("polygon(" + pts.join(",") + ")");
    }
    var vt = document.startViewTransition(flip);
    vt.ready.then(function() {
      document.documentElement.animate({ clipPath: frames }, { duration: 1600, easing: "linear", fill: "both", pseudoElement: "::view-transition-new(root)" });
    }).catch(function() {});
  }
  var _sdExempt = useState({ fuze: {}, ggm: {} }), sdExempt = _sdExempt[0], setSdExempt = _sdExempt[1];
  function toggleSection(key) { var u = Object.assign({}, sideCollapsed); u[key] = !u[key]; setSideCollapsed(u); sSet("sidebar-collapsed", u); }
  // "Start collapsed" preference: also act on it now so the change is visible —
  // collapse every section when turned on, expand them all when turned off.
  function toggleCollapsePref(val) {
    updatePrefs("collapseSections", val);
    var u = allSections(val);
    setSideCollapsed(u); sSet("sidebar-collapsed", u);
  }
  function updateShipRules(newRules) { setShipRules(newRules); sSet("shipping-rules-v2", newRules); kvPost("shipping-rules-v2", newRules).catch(function() {}); }
  function updateVendorContacts(newContacts) { setVendorContacts(newContacts); kvPost("vendor-contacts", newContacts).catch(function() {}); }
  function updateVendorChannels(newChannels) { setVendorChannels(newChannels); kvPost("vendor-channels", newChannels).catch(function() {}); }
  // Short-dating exemptions, held here so all warehouse views share one live copy.
  function toggleSdExempt(group, invId, meta) {
    setSdExempt(function(prev) {
      var groupMap = Object.assign({}, prev[group] || {});
      if (groupMap[invId]) delete groupMap[invId]; else groupMap[invId] = meta || true;
      kvPost("po-sd-exempt:" + group, Object.assign({}, groupMap, { _savedAt: Date.now() })).catch(function() {});
      var next = Object.assign({}, prev); next[group] = groupMap; return next;
    });
  }
  function clearSdExempt(group, invIds) {
    setSdExempt(function(prev) {
      var groupMap = Object.assign({}, prev[group] || {});
      var changed = false;
      (invIds || []).forEach(function(id) { if (groupMap[id]) { delete groupMap[id]; changed = true; } });
      if (!changed) return prev;
      kvPost("po-sd-exempt:" + group, Object.assign({}, groupMap, { _savedAt: Date.now() })).catch(function() {});
      var next = Object.assign({}, prev); next[group] = groupMap; return next;
    });
  }
  function backfillSdExemptMeta(group, metaByInv) {
    setSdExempt(function(prev) {
      var groupMap = Object.assign({}, prev[group] || {});
      var changed = false;
      Object.keys(metaByInv || {}).forEach(function(id) {
        if (groupMap[id] === undefined) return; // only fill records that exist
        var cur = groupMap[id];
        var hasDesc = cur && typeof cur === "object" && cur.desc;
        if (!hasDesc && metaByInv[id] && metaByInv[id].desc) { groupMap[id] = metaByInv[id]; changed = true; }
      });
      if (!changed) return prev;
      kvPost("po-sd-exempt:" + group, Object.assign({}, groupMap, { _savedAt: Date.now() })).catch(function() {});
      var next = Object.assign({}, prev); next[group] = groupMap; return next;
    });
  }

  var showToast = useCallback(function(m, t) { setToast({ m: m, t: t || "success" }); setTimeout(function() { setToast(null); }, 3500); }, []);
  useEffect(function() { var mt = true; (async function() { var s = sGet("user-credentials"); if (mt && s && s.username && s.password) { setCred(s); setOk(true); } var g = getGmailToken(); if (mt && g && g.token) { setGmail(g); } if (mt) setCredLoading(false); kvGet("vendor-contacts").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) { if (mt && d && d.data && typeof d.data === "object" && Object.keys(d.data).length > 0) { setVendorContacts(d.data); } }).catch(function() {}); kvGet("vendor-channels").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) { if (mt && d && d.data && typeof d.data === "object" && Object.keys(d.data).length > 0) { setVendorChannels(d.data); } }).catch(function() {}); kvGet("shipping-rules-v2").then(function(r) { return r.ok ? r.json() : null; }).then(function(d) { if (mt && d && d.data && typeof d.data === "object" && Object.keys(d.data).length > 0) { setShipRules(d.data); } }).catch(function() {}); })(); return function() { mt = false; }; }, []);

  useEffect(function() {
    var mt = true;
    ["fuze", "ggm"].forEach(function(group) {
      kvGet("po-sd-exempt:" + group).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
        if (!mt || !d || !d.data) return;
        var ex = typeof d.data === "string" ? JSON.parse(d.data) : d.data;
        delete ex._savedAt;
        setSdExempt(function(prev) { var next = Object.assign({}, prev); next[group] = ex; return next; });
      }).catch(function() {});
    });
    return function() { mt = false; };
  }, []);

  // Handle Gmail OAuth callback (reads token from URL hash)
  useEffect(function() {
    var hash = window.location.hash;
    if (hash && hash.indexOf("gmail_token=") >= 0) {
      var params = new URLSearchParams(hash.substring(1));
      var token = params.get("gmail_token");
      var email = params.get("gmail_email") || "";
      if (token) {
        setGmailToken(token, email);
        setGmail({ token: token, email: email });
        showToast("Gmail connected: " + email);
      }
      // Clean up the URL hash
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [showToast]);

  var connectGmail = useCallback(function() {
    var origin = window.location.origin;
    window.location.href = "/api/gmail-auth?origin=" + encodeURIComponent(origin);
  }, []);
  var disconnectGmail = useCallback(function() {
    clearGmailToken();
    setGmail(null);
    showToast("Gmail disconnected", "info");
  }, [showToast]);
  var _loginLoading = useState(false), loginLoading = _loginLoading[0], setLoginLoading = _loginLoading[1];
  var login = useCallback(async function() {
    if (!cred.username || !cred.password) { showToast("Enter both username and password", "error"); return; }
    setLoginLoading(true);
    try {
      var resp = await fetch("/api/acumatica", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "ndc-lookup", username: cred.username, password: cred.password }),
      });
      var json = await resp.json();
      if (!resp.ok || json.error) {
        showToast("Login failed: " + (json.error || "Invalid credentials"), "error");
        return;
      }
      sSet("user-credentials", cred); setOk(true); setShowLogin(false); showToast("Connected to Acumatica");
    } catch (err) {
      showToast("Login failed: " + err.message, "error");
    } finally { setLoginLoading(false); }
  }, [cred, showToast]);
  var logout = useCallback(async function() { sDel("user-credentials"); setCred({ username: "", password: "" }); setOk(false); showToast("Logged out", "info"); }, [showToast]);
  var promptLogin = useCallback(function() { setShowLogin(true); showToast("Please log in first", "info"); }, [showToast]);

  var sdColumns = useMemo(function() { return [
    { key: "ItemStatus", label: "Status", badgeFn: function(v) { return v.toLowerCase() === "active" ? "success" : "default"; } },
    { key: "Description", label: "Description", copyable: true },
    { key: "VendorName", label: "Vendor" },
    { key: "InventoryID", label: "Inv. ID", mono: true },
    { key: "SKUNDC", label: "SKU/NDC", mono: true },
    { key: "AlternateID", label: "Vendor Alt ID", mono: true },
    { key: "QtyOnHand", label: "Qty", align: "right" },
    { key: "BaseUnit", label: "Unit" },
    { key: "OpenQty", label: "Open", align: "right" },
    { key: "ShortDatingSince", label: "Short-Dating Since", highlightColor: "#E879F9", fmtFn: fmtMDY },
    { key: "BestKnownDating", label: "Best Known Dating", highlightColor: "#D97706", bold: true },
  ]; }, []);

  var sdEmail = useMemo(function() { return {
    title: "Generate Email Drafts", subtitle: "One draft per vendor — asking about better dating availability.", subjectPrefix: "Short-Dating Items – ",
    buildTo: function(e) { return ["hd-purchaseorders@vetcove.com", e].filter(Boolean).join(", "); },
    tableCols: [{ key: "#", label: "#" }, { key: "Description", label: "Product" }, { key: "InventoryID", label: "Inventory ID" }, { key: "SKUNDC", label: "TruePill SKU" }, { key: "BestKnownDating", label: "Best Known Dating", highlightColor: "#D97706" }],
  }; }, []);

  var bkoColumns = useMemo(function() { return [
    { key: "ItemStatus", label: "Status", badgeFn: function(v) { return v.toLowerCase() === "active" ? "success" : "default"; } },
    { key: "MovementClass", label: "Type", badgeFn: function(v) { return v.toLowerCase().indexOf("long-term") >= 0 ? "danger" : "warning"; } },
    { key: "Description", label: "Description", copyable: true },
    { key: "VendorName", label: "Vendor" },
    { key: "InventoryID", label: "Inv. ID", mono: true },
    { key: "SKUNDC", label: "SKU/NDC", mono: true },
    { key: "AlternateID", label: "Vendor Alt ID", mono: true },
    { key: "BaseUnit", label: "Unit" },
    { key: "QtyOnHand", label: "On Hand", align: "right" },
    { key: "OpenQty", label: "Open Qty", align: "right", bold: true },
    { key: "BackorderedSince", label: "Backordered Since", highlightColor: "#F97316", fmtFn: fmtMDY },
    { key: "RecoveryDate", label: "Recovery Date", highlightColor: "#3B82F6", bold: true },
  ]; }, []);

  var bkoEmail = useMemo(function() { return {
    title: "Generate Backorder Emails", subtitle: "One draft per vendor — asking for recovery ETA updates. CC: hd-purchaseorders@vetcove.com", subjectPrefix: "Backorder Item Status – ",
    buildTo: function(e) { return e || ""; },
    tableCols: [{ key: "#", label: "#" }, { key: "Description", label: "Product Description" }, { key: "InventoryID", label: "Inventory ID (Mfr No.)" }, { key: "RecoveryDate", label: "Recovery Date", highlightColor: "#3B82F6" }],
  }; }, []);

  if (credLoading) return <div style={{ fontFamily: "sans-serif", background: "var(--bg,#F8F9FB)", color: "var(--text-2,#374151)", minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}><Spinner color="#3B82F6" size={24} /><style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style></div>;

  if (!ok) return (
    <div style={{ fontFamily: "'Varela Round',sans-serif", background: "var(--bg,#F8F9FB)", color: "var(--text-2,#374151)", minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=Varela+Round&display=swap');*{box-sizing:border-box;margin:0;padding:0}@keyframes spin{to{transform:rotate(360deg)}}@keyframes slideUp{from{transform:translateY(20px);opacity:0}to{transform:translateY(0);opacity:1}}button:hover{filter:brightness(1.12)}input:focus{border-color:#3B82F6!important;box-shadow:0 0 0 2px rgba(59,130,246,0.15)}`}</style>
      <div style={{ background: "var(--panel,#FFFFFF)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 16, padding: 40, width: 420, textAlign: "center" }}>
        <div style={{ width: 64, height: 64, borderRadius: 16, background: "rgba(59,130,246,0.15)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 20px" }}><IconKey /></div>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: "var(--text,#1F2937)", margin: "0 0 4px" }}>Procurement Hub</h1>
        <p style={{ fontSize: 11, color: "var(--text-muted,#6B7280)", fontWeight: 500, letterSpacing: "1.5px", textTransform: "uppercase", margin: "0 0 32px" }}>Vetcove Tools</p>
        <div style={{ textAlign: "left", display: "flex", flexDirection: "column", gap: 14 }}>
          <div><label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 6 }}>Acumatica Username</label><input style={{ background: "var(--panel-2,#F8F9FB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "10px 14px", color: "var(--text-2,#374151)", fontSize: 14, outline: "none", width: "100%" }} value={cred.username} onChange={function(e) { setCred({ username: e.target.value, password: cred.password }); }} placeholder="your.username" /></div>
          <div><label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 6 }}>Acumatica Password</label><input style={{ background: "var(--panel-2,#F8F9FB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "10px 14px", color: "var(--text-2,#374151)", fontSize: 14, outline: "none", width: "100%" }} type="password" value={cred.password} onChange={function(e) { setCred({ username: cred.username, password: e.target.value }); }} placeholder={"••••••••"} onKeyDown={function(e) { if (e.key === "Enter") login(); }} /></div>
          <button onClick={login} disabled={loginLoading} style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, width: "100%", background: "#3B82F6", color: "#fff", border: "none", borderRadius: 8, padding: "12px 16px", fontSize: 14, fontWeight: 600, cursor: loginLoading ? "wait" : "pointer", marginTop: 8, opacity: loginLoading ? 0.7 : 1 }}>{loginLoading ? <><Spinner color="#fff" size={14} /> Verifying...</> : <><IconKey /> Sign In</>}</button>
        </div>
      </div>
      {toast && <div style={{ position: "fixed", bottom: 24, right: 24, padding: "12px 20px", borderRadius: 10, fontSize: 13, fontWeight: 500, zIndex: 999, background: toast.t === "success" ? "#059669" : toast.t === "error" ? "#DC2626" : "var(--panel,#FFFFFF)", color: toast.t === "success" || toast.t === "error" ? "#fff" : "var(--text,#1F2937)", border: "1px solid " + (toast.t === "success" ? "#059669" : toast.t === "error" ? "#DC2626" : "var(--border,#E5E7EB)"), boxShadow: "0 4px 20px rgba(44,40,37,0.12)", animation: "slideUp 0.3s ease" }}>{toast.m}</div>}
    </div>
  );

  var isWH = page in WH;
  var activeColor = isWH ? WH[page].color : page === "short-dating" ? "#E879F9" : page === "backorder" ? "#F97316" : page === "backorder-resolver" ? "#14B8A6" : page === "po-import" ? "#06B6D4" : page === "cycle-count" ? "#14B8A6" : page === "fuze-tracker" ? "#F59E0B" : page === "ggm-tracker" ? "#8B5CF6" : page === "caretria-tracker" ? "#0D9488" : page === "hills-pawtree" ? "#10B981" : page === "truckloader" ? "#D97706" : page === "oos-tracker" ? "#EF4444" : (page === "settings" || page === "vendor-settings" || page === "po-recon" || page === "hub-architecture") ? "#6366F1" : page === "forecasting" ? "#0EA5E9" : page === "discontinued" ? "#DC2626" : page === "vendor-inventory" ? "#0891B2" : page === "hills-master" ? "#D97706" : "#3B82F6";
  var activeLabel = isWH ? WH[page].full : page === "short-dating" ? "Short-Dating Tracker" : page === "backorder" ? "Backorder Tracker" : page === "backorder-resolver" ? "Backorder Resolver" : page === "po-import" ? "Generic PO Translator" : page === "cycle-count" ? "Cycle Counting" : page === "fuze-tracker" ? "Fuze Tracker" : page === "ggm-tracker" ? "GGM Tracker" : page === "caretria-tracker" ? "Caretria Tracker" : page === "hills-pawtree" ? "Hills & Pawtree Tracker" : page === "truckloader" ? "Hills Truckloader" : page === "oos-tracker" ? "OOS Tracker" : (page === "settings" || page === "vendor-settings" || page === "po-recon" || page === "hub-architecture") ? "Settings" : page === "forecasting" ? "Forecasting" : page === "discontinued" ? "Discontinued Items" : page === "vendor-inventory" ? "Vendor Inventory" : page === "hills-master" ? "Hills Master" : showLogin ? "Login" : "Settings";

  function SideLink(p) {
    var active = page === p.id && !showLogin;
    return <div onClick={function() { setPagePersist(p.id); setShowLogin(false); }} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", margin: "1px 12px", fontSize: 13, cursor: "pointer", transition: "all 0.15s", fontWeight: active ? 500 : 400, color: active ? "#93bbfc" : "rgba(255,255,255,0.55)", background: active ? "rgba(96,165,250,0.15)" : "transparent", borderRadius: 8 }}><Dot color={p.color} />{p.label}</div>;
  }

  return (
    <div id="hub-root" style={{ fontFamily: "'Varela Round',sans-serif", background: "var(--bg,#F8F9FB)", color: "var(--text-2,#374151)", minHeight: "100vh", display: "flex" }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=Varela+Round&display=swap');*{box-sizing:border-box;margin:0;padding:0}::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-track{background:#F8F9FB}::-webkit-scrollbar-thumb{background:#E5E7EB;border-radius:3px}@keyframes spin{to{transform:rotate(360deg)}}@keyframes slideUp{from{transform:translateY(20px);opacity:0}to{transform:translateY(0);opacity:1}}button:hover{filter:brightness(1.08)}input:focus,select:focus{border-color:#3B82F6!important;box-shadow:0 0 0 2px rgba(59,130,246,0.12)}tr:hover td{background:var(--row-hover,rgba(59,130,246,0.02))}
/* ---- THEME PALETTE ---- hand-tuned Slack-style slate dark theme. Surfaces read
   their colors from these variables (via makeStyles + the swept inline styles),
   so flipping data-theme recolors the whole content pane cleanly. */
:root{
  --bg:#F4F6FA;--panel:#FFFFFF;--panel-2:#F9FAFB;--raised:#FFFFFF;
  --border:#E5E7EB;--border-soft:#F3F4F6;--chip:#F3F4F6;--input:#F9FAFB;
  --text:#1F2937;--text-2:#374151;--text-muted:#6B7280;--text-faint:#9CA3AF;
  --th-bg:#F9FAFB;--row-hover:rgba(59,130,246,0.04);--row-active:rgba(99,102,241,0.05);--err-text:#B91C1C;--warn-text:#B45309;--shadow:rgba(0,0,0,0.06);
  --badge-success-bg:#ECFDF5;--badge-success-fg:#059669;--badge-danger-bg:#FEF2F2;--badge-danger-fg:#DC2626;--badge-warning-bg:#FFFBEB;--badge-warning-fg:#D97706;--badge-purple-bg:#F5F3FF;--badge-purple-fg:#7C3AED;--badge-blue-bg:#EFF6FF;--badge-blue-fg:#2563EB;--badge-exempt-bg:#EEF2FF;--badge-exempt-fg:#6366F1;--badge-default-bg:#F3F4F6;--badge-default-fg:#6B7280;
  --tint-blue:#EEF4FF;--tint-green:#ECFDF5;--tint-amber:#FEF7EC;--tint-red:#FEF2F2;--tint-purple:#F5F3FF;--tint-sky:#F0F9FF;
}
html[data-theme="dark"]{
  --bg:#1A1D29;--panel:#232735;--panel-2:#2B3040;--raised:#2B3040;
  --border:#363B4D;--border-soft:#2E3342;--chip:#2B3040;--input:#20242F;
  --text:#E6E8EF;--text-2:#C7CBD6;--text-muted:#9BA1B0;--text-faint:#767D8E;
  --th-bg:#20242F;--row-hover:rgba(255,255,255,0.04);--row-active:rgba(255,255,255,0.055);--err-text:#F87171;--warn-text:#FBBF24;--shadow:rgba(0,0,0,0.4);
  --badge-success-bg:rgba(16,185,129,0.15);--badge-success-fg:#34D399;--badge-danger-bg:rgba(239,68,68,0.15);--badge-danger-fg:#F87171;--badge-warning-bg:rgba(217,119,6,0.18);--badge-warning-fg:#FBBF24;--badge-purple-bg:rgba(124,58,237,0.2);--badge-purple-fg:#A78BFA;--badge-blue-bg:rgba(37,99,235,0.2);--badge-blue-fg:#60A5FA;--badge-exempt-bg:rgba(99,102,241,0.2);--badge-exempt-fg:#A5B4FC;--badge-default-bg:rgba(255,255,255,0.08);--badge-default-fg:#9BA1B0;
  --arch-bg:#1F2330;
  /* tinted-card fills: dark translucent versions so stat cards / info panels
     read on the dark theme instead of glowing white */
  --tint-blue:rgba(59,130,246,0.12);--tint-green:rgba(16,185,129,0.12);--tint-amber:rgba(217,119,6,0.14);--tint-red:rgba(239,68,68,0.12);--tint-purple:rgba(139,92,246,0.14);--tint-sky:rgba(14,165,233,0.12);
}
html[data-theme="dark"] .app-main{background:var(--bg)}
html[data-theme="dark"] .app-main ::-webkit-scrollbar-track{background:#20242F}
html[data-theme="dark"] .app-main ::-webkit-scrollbar-thumb{background:#3A4052}
/* in dark mode, soften very-light tinted backels (success/warn/etc.) so they
   don't glow on the dark panels */
html[data-theme="dark"] .app-main input::placeholder{color:#6B7280}
/* compact table rows preference */
.app-main.compact-rows{--row-y:5px}
.app-main.compact-rows td .copycell{padding:2px 8px !important}
/* CopyCell boxes: callers pass a light-mode (dark) text color that becomes
   invisible on the dark box. In dark mode force readable text + a distinct,
   slightly-raised surface. Flag colors (red/amber) still show via !important
   only overriding the near-black greys. */
html[data-theme="dark"] .app-main .copycell{background:#2B3142 !important;border-color:#394155 !important}
html[data-theme="dark"] .app-main .copycell > span:first-child{color:#D5D9E2 !important}
/* theme wipe: both pictures stay solid, only the blob edge moves */
::view-transition-old(root),::view-transition-new(root){animation:none;mix-blend-mode:normal}
::view-transition-old(root){z-index:1}
::view-transition-new(root){z-index:2}
/* animated checkbox: the box eases, the checkmark pops + draws in */
.hub-check{transition:background 0.2s ease,border-color 0.2s ease,transform 0.12s ease}
.hub-check:active{transform:scale(0.9)}
/* every check-toggle draws its checkmark smoothly: one easing, the stroke draws
   on while the mark settles from a slight scale (scoped to the exact checkmark
   polyline so unrelated SVGs are untouched) */
svg polyline[points="20 6 9 17 4 12"]{stroke-dasharray:24;stroke-dashoffset:24;transform-box:fill-box;transform-origin:center;animation:checkIn 0.34s cubic-bezier(0.25,0.9,0.3,1) forwards}
@keyframes checkIn{0%{stroke-dashoffset:24;transform:scale(0.82)}100%{stroke-dashoffset:0;transform:scale(1)}}
input[type=checkbox].hub-native{accent-color:#6366F1;transition:transform 0.12s ease}
input[type=checkbox].hub-native:active{transform:scale(0.85)}
/* Settings nav item: on hover a soft square grows around it and the gear turns
   one tooth (45deg for an 8-tooth gear) */
.settings-navitem:hover{background:rgba(255,255,255,0.07)!important;box-shadow:inset 0 0 0 1px rgba(255,255,255,0.14);color:#cbd8f5!important}
.settings-navitem:hover .settings-gear{transform:rotate(45deg)}
/* arch "All bubbles" list rows: same square-grows hover as the Settings item but
   a hair subtler (lighter ring + bg) so the hierarchy reads — settings matters
   more than this list on a tab */
.arch-list-row{transition:background 0.15s, box-shadow 0.15s}
.arch-list-row:hover{background:var(--row-hover,rgba(99,102,241,0.06))!important;box-shadow:inset 0 0 0 1px var(--border,rgba(0,0,0,0.08))}
/* dropdown morph: native selects + custom menus ease open */
select.morph-select{appearance:none;-webkit-appearance:none;background:var(--input) url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%236B7280' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>") no-repeat right 10px center;border:1px solid var(--border);border-radius:9px;padding:9px 30px 9px 12px;font-size:13px;color:var(--text);cursor:pointer;outline:none;transition:border-color 0.18s ease,box-shadow 0.18s ease}
select.morph-select:hover{border-color:#C7CBD1}
@keyframes menuMorph{from{opacity:0;transform:translateY(-6px) scaleY(0.92);transform-origin:top}to{opacity:1;transform:translateY(0) scaleY(1);transform-origin:top}}
.morph-menu{animation:menuMorph 0.16s cubic-bezier(0.22,1,0.36,1);transform-origin:top}`}</style>

      <div style={{ width: sidebarHidden ? 0 : 230, background: "#1A1F2E", flexShrink: 0, overflow: "hidden", transition: "width 0.28s cubic-bezier(.4,0,.2,1)", position: "relative" }}><div style={{ width: 230, minHeight: "100%", boxSizing: "border-box", padding: "20px 0", display: "flex", flexDirection: "column" }}>
        <div style={{ padding: "0 20px 20px", borderBottom: "1px solid rgba(255,255,255,0.08)", marginBottom: 8, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <p style={{ fontSize: 18, fontWeight: 700, letterSpacing: "-0.5px", color: "#FFFFFF", margin: 0 }}>Procurement Hub</p>
            <p style={{ fontSize: 10, color: "rgba(255,255,255,0.35)", fontWeight: 500, letterSpacing: "1.5px", textTransform: "uppercase", marginTop: 4 }}>Vetcove Tools</p>
          </div>
          <button onClick={function() { setSidebarHidden(true); }} style={{ background: "rgba(255,255,255,0.06)", border: "none", borderRadius: 6, padding: "4px 6px", cursor: "pointer", color: "rgba(255,255,255,0.4)", display: "flex", alignItems: "center", justifyContent: "center" }} title="Collapse sidebar"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="11 17 6 12 11 7" /><polyline points="18 17 13 12 18 7" /></svg></button>
        </div>
        {(function() {
          var sections = [
            { key: "po", label: "PO Tools", items: Object.entries(WH).map(function(e) { return { id: e[0], label: e[1].full, color: e[1].color }; }) },
            { key: "generic", label: "Generic PO Tools", items: [{ id: "po-import", label: "Generic PO Translator", color: "#06B6D4" }] },
            { key: "hills", label: "Hills Tools", items: [{ id: "hills-pawtree", label: "Hills & Pawtree", color: "#10B981" }, { id: "truckloader", label: "Hills Truckloader", color: "#D97706" }] },
            { key: "oos", label: "OOS", items: [{ id: "oos-tracker", label: "OOS Tracker", color: "#EF4444" }] },
            { key: "tracking", label: "Tracking", items: [{ id: "fuze-tracker", label: "Fuze Tracker", color: "#F59E0B" }, { id: "ggm-tracker", label: "GGM Tracker", color: "#8B5CF6" }, { id: "caretria-tracker", label: "Caretria Tracker", color: "#0D9488" }] },
            { key: "inventory", label: "Inventory Tools", items: [{ id: "forecasting", label: "Forecasting", color: "#0EA5E9" }, { id: "short-dating", label: "Short-Dating", color: "#E879F9" }, { id: "backorder", label: "Backorders", color: "#F97316" }, { id: "backorder-resolver", label: "Backorder Resolver", color: "#14B8A6" }, { id: "discontinued", label: "Discontinued", color: "#DC2626" }, { id: "vendor-inventory", label: "Vendor Inventory", color: "#0891B2" }, { id: "cycle-count", label: "Cycle Counting", color: "#14B8A6" }, { id: "hills-master", label: "Hills Master", color: "#D97706" }] },
          ];
          return sections.map(function(sec, si) {
            var hasActive = sec.items.some(function(item) { return page === item.id && !showLogin; });
            var isCollapsed = sideCollapsed[sec.key] && !hasActive;
            return <div key={sec.key} style={{ borderTop: si > 0 ? "1px solid rgba(255,255,255,0.06)" : "none", paddingTop: si > 0 ? 8 : 0 }}>
              <div onClick={function() { toggleSection(sec.key); }} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 20px", cursor: "pointer", userSelect: "none" }}>
                <span style={{ fontSize: 10, fontWeight: 500, color: "rgba(255,255,255,0.3)", textTransform: "uppercase", letterSpacing: "1px" }}>{sec.label}</span>
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.25)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ transition: "transform 0.2s", transform: isCollapsed ? "rotate(-90deg)" : "rotate(0deg)" }}><polyline points="6 9 12 15 18 9" /></svg>
              </div>
              {!isCollapsed && <div style={{ paddingBottom: 4 }}>{sec.items.map(function(item) { return <SideLink key={item.id} id={item.id} label={item.label} color={item.color} />; })}</div>}
            </div>;
          });
        })()}
        <div style={{ borderTop: "1px solid rgba(255,255,255,0.06)", paddingTop: 8 }}>
          <div className="settings-navitem" onClick={function() { setPagePersist("settings"); setShowLogin(false); }} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", margin: "1px 12px", fontSize: 13, cursor: "pointer", transition: "background 0.18s, color 0.18s, box-shadow 0.18s", fontWeight: page === "settings" && !showLogin ? 500 : 400, color: page === "settings" && !showLogin ? "#93bbfc" : "rgba(255,255,255,0.55)", background: page === "settings" && !showLogin ? "rgba(96,165,250,0.15)" : "transparent", borderRadius: 8 }}><span className="settings-gear" style={{ display: "inline-flex", transition: "transform 0.3s cubic-bezier(0.34,1.4,0.6,1)" }}><IconGear /></span> Settings</div>
        </div>
        <div style={{ flex: 1 }} />
      </div></div>

      <div className={"app-main" + (appPrefs.compactRows ? " compact-rows" : "")} style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "auto" }}>
        <div style={{ padding: "16px 32px", borderBottom: "0.5px solid var(--border,#E5E7EB)", display: "flex", alignItems: "center", justifyContent: "space-between", background: "var(--panel,#FFFFFF)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {sidebarHidden && <button onClick={function() { setSidebarHidden(false); }} style={{ background: "none", border: "none", cursor: "pointer", padding: "4px 6px", color: "var(--text-muted,#6B7280)", display: "flex", alignItems: "center", justifyContent: "center", marginRight: 4 }} title="Show sidebar"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="18" x2="21" y2="18" /></svg></button>}
            {!showLogin && <Dot color={activeColor} />}<span style={{ fontSize: 18, fontWeight: 500, color: "var(--text,#1F2937)" }}>{showLogin ? "Acumatica Login" : activeLabel}</span>{isWH && !showLogin && <span style={{ fontSize: 11, background: activeColor + "15", color: activeColor, padding: "3px 10px", borderRadius: 6, fontWeight: 500 }}>{page}</span>}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>{!ok && !showLogin && <span style={{ fontSize: 12, color: "#DC2626", display: "flex", alignItems: "center", gap: 4 }}><IconLock /> View only</span>}{!gmail && <button onClick={connectGmail} title="Gmail not connected — click to connect" style={{ display: "flex", alignItems: "center", gap: 6, background: "var(--panel,#FFFFFF)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 999, padding: "4px 10px 4px 8px", color: "var(--text,#1F2937)", cursor: "pointer", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }}><IconGmail /><span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, borderRadius: 999, background: "#EF4444" }}><svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3.5" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg></span></button>}<span style={{ fontSize: 12, color: "var(--text-muted,#6B7280)" }}>{new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</span></div>
        </div>
        <div style={{ padding: 32, flex: 1 }}>
          {showLogin && <div style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: 400 }}><div style={{ background: "var(--panel,#FFFFFF)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 12, padding: 32, width: 400, textAlign: "center" }}><div style={{ width: 56, height: 56, borderRadius: 14, background: "rgba(59,130,246,0.15)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}><IconKey /></div><h2 style={{ fontSize: 20, fontWeight: 700, color: "var(--text,#1F2937)", margin: "0 0 4px" }}>Acumatica Login</h2><p style={{ color: "var(--text-faint,#9CA3AF)", fontSize: 11, margin: "0 0 24px" }}>Shared across all tools</p><div style={{ textAlign: "left", display: "flex", flexDirection: "column", gap: 12 }}><div><label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 4 }}>Username</label><input style={{ background: "var(--panel-2,#F8F9FB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "8px 12px", color: "var(--text-2,#374151)", fontSize: 13, outline: "none", width: "100%" }} value={cred.username} onChange={function(e) { setCred({ username: e.target.value, password: cred.password }); }} placeholder="your.username" /></div><div><label style={{ fontSize: 12, color: "var(--text-muted,#6B7280)", fontWeight: 500, display: "block", marginBottom: 4 }}>Password</label><input style={{ background: "var(--panel-2,#F8F9FB)", border: "1px solid var(--border,#E5E7EB)", borderRadius: 8, padding: "8px 12px", color: "var(--text-2,#374151)", fontSize: 13, outline: "none", width: "100%" }} type="password" value={cred.password} onChange={function(e) { setCred({ username: cred.username, password: e.target.value }); }} placeholder="••••••••" /></div><button onClick={login} disabled={loginLoading} style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, width: "100%", background: "#3B82F6", color: "#fff", border: "none", borderRadius: 8, padding: "10px 16px", fontSize: 13, fontWeight: 600, cursor: loginLoading ? "wait" : "pointer", marginTop: 8, opacity: loginLoading ? 0.7 : 1 }}>{loginLoading ? <><Spinner color="#fff" size={14} /> Verifying...</> : "Connect"}</button></div></div></div>}

          {!showLogin && Object.entries(WH).map(function(e) { return <div key={e[0]} style={{ display: page === e[0] ? "block" : "none" }}><WHT whKey={e[0]} cfg={e[1]} toast={showToast} ok={ok} lp={promptLogin} cred={cred} gmail={gmail} shipRules={shipRules} vendorChannels={vendorChannels} updateVendorChannels={updateVendorChannels} vendorContacts={vendorContacts} sdExempt={e[0].indexOf("GGM") === 0 ? sdExempt.ggm : sdExempt.fuze} onToggleExempt={toggleSdExempt} onClearExempt={clearSdExempt} onBackfillExempt={backfillSdExemptMeta} /></div>; })}
          {!showLogin && page === "short-dating" && <TrackerTool toolKey="short-dating" toolLabel="Short-Dating Tracker" toolColor="#E879F9" demoData={SD_DEMO} columns={sdColumns} emailConfig={sdEmail} toast={showToast} ok={ok} lp={promptLogin} cred={cred} gmail={gmail} contacts={vendorContacts} />}
          {!showLogin && page === "backorder" && <TrackerTool toolKey="backorder" toolLabel="Backorder Tracker" toolColor="#F97316" demoData={BKO_DEMO} columns={bkoColumns} emailConfig={bkoEmail} skipVendors={BKO_SKIP} toast={showToast} ok={ok} lp={promptLogin} cred={cred} gmail={gmail} contacts={vendorContacts} />}
          {!showLogin && page === "po-import" && <POImportTool toast={showToast} cred={cred} ok={ok} lp={promptLogin} />}
          {!showLogin && page === "cycle-count" && <CycleCountTool key="cc-standard" toast={showToast} cred={cred} />}
          {!showLogin && page === "fuze-tracker" && <FuzeTracker toast={showToast} cred={cred} />}
          {!showLogin && page === "ggm-tracker" && <GGMTracker toast={showToast} cred={cred} />}
          {!showLogin && page === "caretria-tracker" && <GGMTracker toast={showToast} cred={cred} toolColor="#0D9488" kvPrefix="caretria-tracker-" whTabs={[{ id: "CT-FL", label: "Lakeland" }]} />}
          {!showLogin && page === "hills-pawtree" && <HillsTracker toast={showToast} ok={ok} lp={promptLogin} cred={cred} gmail={gmail} />}
          {!showLogin && page === "truckloader" && <TruckloaderTool toast={showToast} ok={ok} lp={promptLogin} cred={cred} gmail={gmail} />}
          {!showLogin && page === "oos-tracker" && <OOSTracker toast={showToast} cred={cred} />}
          {!showLogin && page === "backorder-resolver" && <BackorderResolver toast={showToast} cred={cred} />}
          {!showLogin && page === "discontinued" && <DiscontinuedTool toast={showToast} cred={cred} />}
          {!showLogin && page === "vendor-inventory" && <VendorInventoryTool toast={showToast} />}
          {!showLogin && page === "hills-master" && <HillsMasterTool toast={showToast} />}
          {!showLogin && page === "forecasting" && <ForecastingTool toast={showToast} cred={cred} ok={ok} lp={promptLogin} />}
          {!showLogin && (page === "settings" || page === "vendor-settings" || page === "vendor-contacts" || page === "rules" || page === "po-recon" || page === "hub-architecture") && <SettingsPage initialSub={page === "po-recon" ? "porecon" : page === "hub-architecture" ? "architecture" : page === "vendor-settings" || page === "vendor-contacts" || page === "rules" ? "vendor" : "prefs"} cred={cred} setCred={setCred} ok={ok} gmail={gmail} login={login} logout={logout} loginLoading={loginLoading} connectGmail={connectGmail} disconnectGmail={disconnectGmail} prefs={appPrefs} updatePrefs={updatePrefs} toggleDark={toggleDark} toggleCollapsePref={toggleCollapsePref} promptLogin={promptLogin} contacts={vendorContacts} updateContacts={updateVendorContacts} channels={vendorChannels} updateChannels={updateVendorChannels} shipRules={shipRules} updateShipRules={updateShipRules} toast={showToast} />}
        </div>
      </div>

      {toast && <div style={{ position: "fixed", bottom: 24, right: 24, padding: "12px 20px", borderRadius: 10, fontSize: 13, fontWeight: 500, zIndex: 999, background: toast.t === "success" ? "#059669" : toast.t === "error" ? "#DC2626" : "var(--panel,#FFFFFF)", color: toast.t === "success" || toast.t === "error" ? "#fff" : "var(--text,#1F2937)", border: "1px solid " + (toast.t === "success" ? "#059669" : toast.t === "error" ? "#DC2626" : "var(--border,#E5E7EB)"), boxShadow: "0 4px 20px rgba(44,40,37,0.12)", animation: "slideUp 0.3s ease" }}>{toast.m}</div>}
    </div>
  );
}
