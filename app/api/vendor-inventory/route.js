/**
 * GET /api/vendor-inventory
 *
 * Pulls the vendor inventory table from Snowflake (per-SKU stock/allocated/reported
 * quantities, backorder status, package size, per warehouse). The table is refreshed
 * upstream 3x/day. Used by:
 *   - the Cycle Counting tool (auto-feed, replacing the manual Vendor Inventory CSV)
 *   - the Vendor Inventory hub tab (view/search)
 *
 * Same key-pair (JWT) auth + multi-partition fetch as the other Snowflake routes.
 * Table is configurable via env (SNOWFLAKE_VENDOR_INVENTORY_TABLE).
 *
 * Returns: { ok, count, table, rows: [ { VENDOR_NAME, VENDOR_INVENTORY_SKU, ... } ] }
 */

import crypto from "crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Snowflake CALL (rebuild) + multi-partition SELECT can take a while. Give the
// function room so it doesn't time out and return an empty body ("Unexpected end
// of JSON input"). Vercel caps this per plan; 60s is safe on Pro.
export const maxDuration = 60;

// The hub reads this table (owned by the user's role). ?refresh=1 first CALLs the
// stored procedure that rebuilds it from the live pharmacy sources, so the button
// pulls current data on demand. Columns below match the table's columns exactly.
var VI_TABLE = process.env.SNOWFLAKE_VENDOR_INVENTORY_TABLE || "PERSONAL.TIMOTHY.VENDORINVENTORY";
var COLUMNS = [
  "VENDOR_NAME", "VENDOR_INVENTORY_SKU", "MANUFACTURER_NAME", "MANUFACTURER_NO",
  "PRODUCT_LINE_NAME", "STOCK_QUANTITY", "ALLOCATED_QUANTITY", "REPORTED_QUANTITY",
  "IS_BACKORDERED", "BACKORDER_ESTIMATED_AVAILABILITY", "WAREHOUSE_SLUG",
  "LAST_SCRAPED_AT", "PACKAGE_SIZE", "IS_ACTIVE",
];

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function loadPrivateKey(raw, passphrase) {
  var pem = raw.indexOf("-----BEGIN") >= 0 ? raw : Buffer.from(raw, "base64").toString("utf8");
  return crypto.createPrivateKey(passphrase ? { key: pem, passphrase: passphrase } : { key: pem });
}
function json(payload, status) {
  return new Response(JSON.stringify(payload), { status: status || 200, headers: { "Content-Type": "application/json" } });
}

// KV cache (written in chunks by the vendor-inventory-cache cron, since the full
// set exceeds a single KV value's size limit).
var KV_URL = process.env.KV_REST_API_URL || process.env.INVENTORY_HUB_KV_KV_REST_API_URL;
var KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.INVENTORY_HUB_KV_KV_REST_API_TOKEN;
var MANIFEST_KEY = "vi-cache-manifest";
var CHUNK_PREFIX = "vi-cache-";
async function kvGet(key) {
  if (!KV_URL || !KV_TOKEN) return null;
  var resp = await fetch(KV_URL + "/get/" + encodeURIComponent(key), { headers: { Authorization: "Bearer " + KV_TOKEN }, cache: "no-store" });
  if (!resp.ok) return null;
  var j = await resp.json();
  if (!j || j.result == null) return null;
  try { return JSON.parse(j.result); } catch (e) { return j.result; }
}
async function readCache() {
  var manifest = await kvGet(MANIFEST_KEY);
  if (!manifest || !manifest.chunks) return null;
  var rows = [];
  for (var i = 0; i < manifest.chunks; i++) {
    var chunk = await kvGet(CHUNK_PREFIX + i);
    if (!Array.isArray(chunk)) return null; // incomplete cache — treat as miss
    rows = rows.concat(chunk);
  }
  return { rows: rows, cachedAt: manifest.cachedAt, count: manifest.count };
}
async function kvSet(key, value) {
  if (!KV_URL || !KV_TOKEN) return false;
  var resp = await fetch(KV_URL + "/set/" + encodeURIComponent(key), {
    method: "POST",
    headers: { Authorization: "Bearer " + KV_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
  return resp.ok;
}
async function kvDel(key) {
  if (!KV_URL || !KV_TOKEN) return;
  await fetch(KV_URL + "/del/" + encodeURIComponent(key), { method: "POST", headers: { Authorization: "Bearer " + KV_TOKEN } }).catch(function () {});
}
// Write the freshly-rebuilt rows to the shared KV cache in the SAME chunked
// format the vendor-inventory-cache cron uses, so a ?refresh=1 rebuild freshens
// the Vendor Inventory tab too (it reads ?cached=1 on mount). Best-effort: a KV
// failure never fails the request. Mirrors the cron's chunk size + manifest-last
// ordering so readers never see a partial set.
var CHUNK_SIZE = 1500;
async function writeCache(rows) {
  if (!KV_URL || !KV_TOKEN) return;
  try {
    var prev = await kvGet(MANIFEST_KEY);
    var prevChunks = (prev && prev.chunks) || 0;
    var chunkCount = Math.ceil(rows.length / CHUNK_SIZE);
    for (var i = 0; i < chunkCount; i++) {
      var slice = rows.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      var ok = await kvSet(CHUNK_PREFIX + i, slice);
      if (!ok) return; // over size limit or KV error — leave the old cache intact
    }
    for (var j = chunkCount; j < prevChunks; j++) { await kvDel(CHUNK_PREFIX + j); }
    await kvSet(MANIFEST_KEY, { chunks: chunkCount, count: rows.length, cachedAt: new Date().toISOString() });
  } catch (e) { /* best-effort */ }
}

export async function GET(req) {
  var url = new URL(req.url);
  var accountOverride = url.searchParams.get("account");

  // Cached mode: reassemble the chunked KV cache for an instant response.
  // STRICT by default: Snowflake is only ever touched by an explicit rebuild
  // (?refresh=1) or an explicit live read (no params). A plain ?cached=1 reads the
  // cache and, if it's empty/incomplete, returns an empty set rather than falling
  // through to Snowflake — so page/tab loads never trigger a warehouse spin-up.
  // Pass ?cached=1&fallback=1 to allow the old fall-through behavior where wanted.
  if (url.searchParams.get("cached") === "1") {
    var allowFallback = url.searchParams.get("fallback") === "1";
    try {
      var cached = await readCache();
      if (cached && cached.rows && cached.rows.length) {
        return json({ ok: true, count: cached.rows.length, cached: true, cachedAt: cached.cachedAt, rows: cached.rows });
      }
      if (!allowFallback) {
        // No cache and fallback not allowed → empty set, no Snowflake hit.
        return json({ ok: true, count: 0, cached: true, cachedAt: null, rows: [], cacheEmpty: true });
      }
    } catch (e) {
      if (!allowFallback) return json({ ok: true, count: 0, cached: true, cachedAt: null, rows: [], cacheEmpty: true });
      /* else fall through to live query */
    }
  }

  var account = process.env.SNOWFLAKE_ACCOUNT || "";
  var user = process.env.SNOWFLAKE_USER || "";
  var rawKey = process.env.SNOWFLAKE_PRIVATE_KEY || "";
  var passphrase = process.env.SNOWFLAKE_PRIVATE_KEY_PASSPHRASE || "";
  var warehouse = process.env.SNOWFLAKE_WAREHOUSE || "";
  var database = process.env.SNOWFLAKE_DATABASE || "";
  var schema = process.env.SNOWFLAKE_SCHEMA || "";
  var role = process.env.SNOWFLAKE_ROLE || "";
  if (!account || !user || !rawKey || !warehouse) {
    return json({ ok: false, stage: "env-vars", error: "Missing required Snowflake environment variables." });
  }

  var host = account.toLowerCase() + ".snowflakecomputing.com";
  var claimAccount = (accountOverride || account).split(".")[0].toUpperCase();
  var claimUser = user.toUpperCase();

  var jwt;
  try {
    var privKey = loadPrivateKey(rawKey, passphrase || undefined);
    var spkiDer = crypto.createPublicKey(privKey).export({ type: "spki", format: "der" });
    var fp = "SHA256:" + crypto.createHash("sha256").update(spkiDer).digest("base64");
    var now = Math.floor(Date.now() / 1000);
    var header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    var payload = b64url(JSON.stringify({ iss: claimAccount + "." + claimUser + "." + fp, sub: claimAccount + "." + claimUser, iat: now, exp: now + 3600 }));
    var signingInput = header + "." + payload;
    jwt = signingInput + "." + b64url(crypto.sign("RSA-SHA256", Buffer.from(signingInput), privKey));
  } catch (e) {
    return json({ ok: false, stage: "sign-jwt", error: String(e && e.message || e) });
  }

  var headers = {
    "Authorization": "Bearer " + jwt,
    "X-Snowflake-Authorization-Token-Type": "KEYPAIR_JWT",
    "Content-Type": "application/json",
    "Accept": "application/json"
  };

  // On-demand rebuild: when ?refresh=1, first CALL the stored procedure that
  // rebuilds PERSONAL.TIMOTHY.VENDORINVENTORY from the live pharmacy sources, wait
  // for it to finish, THEN read the fresh table below. This lets the button pull
  // current data without relying on a scheduled task.
  var didRefresh = false, refreshError = null;
  if (url.searchParams.get("refresh") === "1") {
    var procName = process.env.SNOWFLAKE_VI_REFRESH_PROC || "PERSONAL.TIMOTHY.REFRESH_VENDORINVENTORY";
    var callBody = {
      statement: "CALL " + procName + "()",
      timeout: 120,
      warehouse: warehouse || undefined,
      database: database || undefined,
      schema: schema || undefined,
      role: role || undefined
    };
    try {
      var cres = await fetch("https://" + host + "/api/v2/statements", { method: "POST", headers: headers, body: JSON.stringify(callBody) });
      var ctext = await cres.text();
      var cparsed = null; try { cparsed = JSON.parse(ctext); } catch (e) {}
      if (cres.status === 202 && cparsed && cparsed.statementHandle) {
        // Async: poll until the rebuild completes (procedure may take a bit).
        var handle = cparsed.statementHandle, done = false;
        for (var a = 0; a < 40 && !done; a++) {           // up to ~40s
          await new Promise(function (r) { setTimeout(r, 1000); });
          var gp = await fetch("https://" + host + "/api/v2/statements/" + encodeURIComponent(handle), { method: "GET", headers: headers });
          if (gp.status === 200) { done = true; }
          else if (gp.status !== 202) { refreshError = "Refresh poll HTTP " + gp.status; break; }
        }
        if (!done && !refreshError) refreshError = "Refresh timed out (procedure still running)";
        else if (done) didRefresh = true;
      } else if (cres.status === 200) {
        didRefresh = true;                                 // completed synchronously
      } else {
        refreshError = (cparsed && (cparsed.message || cparsed.code)) || ("Refresh HTTP " + cres.status);
      }
    } catch (e) {
      refreshError = String(e && e.message || e);
    }
    // If the rebuild failed, surface it but still return the (stale) table below.
  }

  var statement = "SELECT " + COLUMNS.join(", ") + " FROM " + VI_TABLE;
  var body = {
    statement: statement,
    timeout: 60,
    warehouse: warehouse || undefined,
    database: database || undefined,
    schema: schema || undefined,
    role: role || undefined
  };

  var res, text, parsed;
  try {
    res = await fetch("https://" + host + "/api/v2/statements", { method: "POST", headers: headers, body: JSON.stringify(body) });
    text = await res.text();
  } catch (e) {
    return json({ ok: false, stage: "http", error: String(e && e.message || e) });
  }
  try { parsed = JSON.parse(text); } catch (e) { parsed = null; }

  if (res.status !== 200 || !parsed) {
    var msg = parsed ? (parsed.message || parsed.code || "") : text.slice(0, 800);
    var hint = (res.status === 401 || res.status === 403)
      ? "Auth/permission problem. Confirm the service role has SELECT on " + VI_TABLE + " (USAGE on its database + schema)."
      : (res.status === 422 || res.status === 400) ? "Query problem — check the table name (" + VI_TABLE + ") and the role's access." : "";
    return json({ ok: false, stage: "snowflake", httpStatus: res.status, message: msg, hint: hint, table: VI_TABLE }, 200);
  }

  var meta = (parsed.resultSetMetaData && parsed.resultSetMetaData.rowType) || [];
  var colNames = meta.map(function (c) { return c.name; });
  var statementHandle = parsed.statementHandle;
  var partitionInfo = (parsed.resultSetMetaData && parsed.resultSetMetaData.partitionInfo) || [];

  function toObjects(dataRows) {
    return (dataRows || []).map(function (vals) {
      var o = {};
      colNames.forEach(function (n, i) { o[n] = vals[i]; });
      return o;
    });
  }

  var rows = toObjects(parsed.data);

  // Multi-partition result sets (this table is ~10k+ rows) — fetch the rest.
  // A missing piece is an error: a partial list would look complete to everyone using it.
  for (var p = 1; p < partitionInfo.length; p++) {
    var pjson = null;
    for (var tries = 0; tries < 3 && !pjson; tries++) {
      try {
        var pres = await fetch("https://" + host + "/api/v2/statements/" + encodeURIComponent(statementHandle) + "?partition=" + p, { method: "GET", headers: headers });
        if (pres.ok) pjson = await pres.json();
      } catch (e) { /* try again */ }
    }
    if (!pjson) return json({ ok: false, stage: "partitions", error: "Only part of the table came back from Snowflake (piece " + (p + 1) + " of " + partitionInfo.length + "). Try again." });
    rows = rows.concat(toObjects(pjson.data));
  }

  // If this request rebuilt the table (?refresh=1 succeeded), push the fresh rows
  // to the shared KV cache so the Vendor Inventory tab (which loads from cache)
  // reflects the same rebuild — one refresh freshens both. Best-effort: await it
  // so the write completes before the function suspends, but never fail on it.
  if (didRefresh && rows.length > 0) {
    try { await writeCache(rows); } catch (e) {}
  }

  return json({ ok: true, count: rows.length, table: VI_TABLE, rows: rows, refreshed: didRefresh, refreshError: refreshError });
}
