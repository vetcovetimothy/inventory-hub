/**
 * POST /api/gmail-drafts
 *
 * Creates Gmail drafts for vendor emails with optional xlsx attachments.
 * Accepts a per-user refresh token in the request body, or falls back to
 * the server-wide GOOGLE_REFRESH_TOKEN env var.
 *
 * Body: {
 *   refreshToken: "user's refresh token" (optional),
 *   drafts: [
 *     {
 *       to: "email@vendor.com",
 *       cc: "team@vetcove.com",
 *       subject: "...",
 *       htmlBody: "...",
 *       attachments: [
 *         { filename: "Vendor PO Data.xlsx", columns: ["SKU","Desc",...], rows: [[...], ...] }
 *       ]
 *     }
 *   ]
 * }
 */

import * as XLSX from "xlsx";

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;

async function getAccessToken(refreshToken) {
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error("Failed to refresh Google token: " + text);
  }

  const data = await resp.json();
  return data.access_token;
}

function generateXlsx(columns, rows) {
  const wsData = [columns, ...rows];
  const ws = XLSX.utils.aoa_to_sheet(wsData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "PO Data");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  return Buffer.from(buf).toString("base64");
}

// Email headers must be ASCII. If the subject contains any non-ASCII character
// (em/en dash, curly quotes, accented letters, etc.), encode it per RFC 2047 as
// a UTF-8 Base64 "encoded-word" so mail clients render it correctly instead of
// showing mojibake like "â€"". Plain-ASCII subjects are left as-is for
// readability in the raw MIME.
function encodeHeaderValue(value) {
  var s = String(value == null ? "" : value);
  if (/^[\x00-\x7F]*$/.test(s)) return s; // pure ASCII, no encoding needed
  return "=?UTF-8?B?" + Buffer.from(s, "utf8").toString("base64") + "?=";
}

function buildMimeMessage({ to, cc, subject, htmlBody, attachments }) {
  const boundary = "boundary_" + Date.now();
  const toClean = (to == null ? "" : String(to)).trim();
  const ccClean = (cc == null ? "" : String(cc)).trim();
  // Never emit an empty "To:" header — that silently produces a recipient-less
  // draft. A caller that passes no To is a bug; surface it loudly instead.
  if (!toClean) throw new Error("Refusing to build a draft with no To recipients (subject: " + (subject || "") + ")");
  const lines = [
    `To: ${toClean}`,
    ccClean ? `Cc: ${ccClean}` : null,
    `Subject: ${encodeHeaderValue(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "",
    htmlBody,
  ].filter(l => l !== null);

  // Add attachments
  if (attachments && attachments.length > 0) {
    for (const att of attachments) {
      let base64Data;
      if (att.columns && att.rows) {
        base64Data = generateXlsx(att.columns, att.rows);
      } else if (att.base64) {
        base64Data = att.base64;
      } else {
        continue;
      }
      lines.push("");
      lines.push(`--${boundary}`);
      lines.push(`Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`);
      lines.push(`Content-Disposition: attachment; filename="${att.filename || "data.xlsx"}"`);
      lines.push("Content-Transfer-Encoding: base64");
      lines.push("");
      // Split base64 into 76-char lines per MIME spec
      const b64 = base64Data;
      for (let i = 0; i < b64.length; i += 76) {
        lines.push(b64.slice(i, i + 76));
      }
    }
  }

  lines.push("");
  lines.push(`--${boundary}--`);

  return lines.join("\r\n");
}

function base64url(str) {
  return Buffer.from(str)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function POST(request) {
  try {
    const body = await request.json();
    const { drafts, refreshToken: userToken } = body;

    const refreshToken = userToken || process.env.GOOGLE_REFRESH_TOKEN;

    if (!CLIENT_ID || !CLIENT_SECRET) {
      return Response.json(
        { error: "Gmail not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your environment variables." },
        { status: 500 }
      );
    }

    if (!refreshToken) {
      return Response.json(
        { error: "No Gmail account connected. Please connect your Gmail account first." },
        { status: 401 }
      );
    }

    if (!drafts || !Array.isArray(drafts) || drafts.length === 0) {
      return Response.json({ error: "No drafts provided" }, { status: 400 });
    }

    const accessToken = await getAccessToken(refreshToken);

    // Fetch the user's Gmail signature. Preference order, each only considered if the
    // entry actually HAS signature text:
    //   1. A "Vetcove" signature (displayName or signature text mentions Vetcove)
    //   2. The account's default sendAs signature (isDefault / isPrimary)
    //   3. The first sendAs entry that has any signature at all
    // This way a normal Gmail signature auto-appends even if it doesn't contain the
    // literal word "Vetcove".
    let signature = "";
    try {
      const sigResp = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs", {
        headers: { "Authorization": "Bearer " + accessToken },
      });
      if (sigResp.ok) {
        const sigData = await sigResp.json();
        const sendAs = sigData.sendAs || [];
        const withSig = sendAs.filter(s => s.signature && s.signature.trim());
        // 1. Prefer a Vetcove-flagged signature.
        let chosen = withSig.find(s =>
          (s.displayName && s.displayName.includes("Vetcove")) ||
          (s.signature && s.signature.includes("Vetcove"))
        );
        // 2. Else the default / primary account's signature.
        if (!chosen) chosen = withSig.find(s => s.isDefault || s.isPrimary);
        // 3. Else just the first account that has a signature.
        if (!chosen) chosen = withSig[0];
        if (chosen && chosen.signature) signature = chosen.signature;
        // DEBUG: when called with { debugSignature: true }, return the raw signature
        // HTML (and a note on how its first image is encoded) instead of creating
        // drafts — so we can compare one person's signature against another's.
        if (body && body.debugSignature) {
          var imgSrc = "";
          var m = (signature || "").match(/<img[^>]*src=["']([^"']*)["']/i);
          if (m) imgSrc = m[1].slice(0, 120);
          var imgKind = !imgSrc ? "no <img> found"
            : imgSrc.indexOf("cid:") === 0 ? "cid: (inline attachment — breaks when sent via API)"
            : imgSrc.indexOf("data:") === 0 ? "data: URI (embedded bytes — always works)"
            : imgSrc.indexOf("http") === 0 ? "hosted URL (" + imgSrc + ")"
            : "other: " + imgSrc;
          return Response.json({ debug: true, signatureFound: !!signature, imageEncoding: imgKind, signatureHtml: (signature || "").slice(0, 2000) });
        }
      }
    } catch (sigErr) {
      console.warn("Could not fetch Gmail signature:", sigErr.message);
    }

    const results = [];

    for (const draft of drafts) {
      // Append signature to HTML body if available
      var finalHtmlBody = draft.htmlBody || "";
      if (signature) finalHtmlBody = finalHtmlBody + signature;
      let raw;
      try { raw = base64url(buildMimeMessage(Object.assign({}, draft, { htmlBody: finalHtmlBody }))); }
      catch (e) { results.push({ to: draft.to, success: false, error: e.message }); continue; }

      const resp = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + accessToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: { raw } }),
      });

      if (!resp.ok) {
        const errText = await resp.text();
        results.push({ to: draft.to, success: false, error: errText.slice(0, 200) });
      } else {
        const data = await resp.json();
        results.push({ to: draft.to, success: true, draftId: data.id });
      }
    }

    const created = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;
    // Specific per-draft failure reasons (recipient + Gmail's message), so the client
    // can show exactly which draft failed and why instead of a generic count.
    const errors = results.filter(r => !r.success).map(r => (r.to ? r.to + ": " : "") + (r.error || "failed"));

    return Response.json({ created, failed, results, errors });
  } catch (err) {
    console.error("Gmail draft error:", err);
    return Response.json({ error: "Server error", detail: err.message }, { status: 500 });
  }
}
