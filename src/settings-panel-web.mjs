import { randomUUID } from "node:crypto";
import { alias, credential, credentialMetadata, ordinarySettings } from "./local-settings.js";
import { escapeHtml as escape } from "./node-runtime.mjs";

const unavailable = "Settings are unavailable. Run the standalone panel at startup, make an MCP HTTP call to retry recovery, or check access to dist/local-data/.";
const stale = "Settings changed or this form expired. Open the settings form and try again.";
const lifetime = 10 * 60_000;
const maxBody = 256 * 1024;
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const field = (label, name, initial = "", type = "text") =>
  `<p><label>${label} <input name="${name}" type="${type}" value="${escape(initial)}"></label></p>`;

function reply(res, status, body, type = "text/html; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  res.end(body);
}

function page(res, status, body) {
  reply(res, status, `<!doctype html><html lang="en"><meta charset="utf-8"><title>PostMate settings</title>` +
    `<main><h1>PostMate settings</h1>${body}<p><a href="/">Open settings</a></p></main></html>`);
}

function form(action, body, label) {
  return `<form method="post" action="/${action}">${body}<button>${label}</button></form>`;
}

function safeSummary(settings) {
  return JSON.stringify({ endpoint: settings.endpoint ?? null, timeoutMs: settings.timeoutMs,
    httpBodyLimitBytes: settings.httpBodyLimitBytes, returnResponseHeaderValues: settings.returnResponseHeaderValues,
    allowedResponseHeaders: settings.allowedResponseHeaders }, null, 2);
}

function profileSummary(profile) {
  return `${profile.mode} at ${profile.origin}${profile.mode === "apiKey" ? `, header ${profile.headerName}` : ""}`;
}

function renderSettings(res, settings, ticket) {
  const config = form("confirm", hidden("ticket", ticket) + hidden("kind", "settings") +
    field("API endpoint (leave blank to remove)", "endpoint", settings.endpoint) +
    "<p>Use an HTTP(S) URL without login information, a query, or a fragment. Do not put secrets in the path.</p>" +
    field("Timeout (ms)", "timeoutMs", settings.timeoutMs, "number") +
    field("HTTP body limit (bytes)", "httpBodyLimitBytes", settings.httpBodyLimitBytes, "number") +
    `<p><label><input name="returnResponseHeaderValues" type="checkbox" value="true"${settings.returnResponseHeaderValues ? " checked" : ""}> Show allowed response header values by default</label></p>` +
    field("Allowed response header names (comma-separated)", "allowedResponseHeaders", settings.allowedResponseHeaders.join(", ")),
  "Review settings");
  const profiles = Object.entries(settings.credentials).map(([name, profile]) =>
    `<li><strong>${escape(name)}</strong>: ${escape(profileSummary(profile))} — credential saved.` +
    form("reveal", hidden("alias", name), "Show") +
    form("confirm", hidden("ticket", ticket) + hidden("kind", "remove") + hidden("alias", name), "Review removal") + "</li>").join("");
  const edit = form("confirm", hidden("ticket", ticket) + hidden("kind", "credential") +
    field("Alias (enter an existing alias to replace it)", "alias") +
    '<p><label>Mode <select name="mode"><option value="bearer">Bearer</option><option value="basic">Basic</option><option value="apiKey">Header API key</option></select></label></p>' +
    field("Trusted HTTPS origin", "origin") + field("Header name (API key only)", "headerName"), "Review credential change");
  page(res, 200, config + `<h2>Saved credentials</h2><ul>${profiles || "<li>None</li>"}</ul>` + edit +
    "<p>Anyone able to reach this local panel can modify settings or reveal credentials. Keep it on this machine.</p>");
}

async function formData(req) {
  if (!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
    return { status: 415 };
  }
  if (Number(req.headers["content-length"]) > maxBody) return { status: 413 };
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBody) return { status: 413 };
    chunks.push(chunk);
  }
  const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  if (params.size > 16 || new Set(params.keys()).size !== params.size) return { status: 400 };
  return { params };
}

export function settingsPanelHandler({ state, store, destinationAllowed }) {
  const tickets = new Map();
  function issue(value) {
    const now = performance.now();
    for (const [key, old] of tickets) if (old.until <= now) tickets.delete(key);
    if (tickets.size >= 512) tickets.delete(tickets.keys().next().value);
    const key = randomUUID();
    tickets.set(key, { ...value, until: now + lifetime });
    return key;
  }
  function getTicket(key, step) {
    const stored = tickets.get(key);
    if (stored?.step !== step || stored.until <= performance.now()) return;
    if (step === "save") tickets.delete(key);
    return stored;
  }

  async function handle(req, res) {
    const readyUrl = state.url;
    if (!readyUrl) return page(res, 503, "The local settings panel is not ready.");
    const url = new URL(readyUrl);
    const exact = (name, expected) => req.headersDistinct[name]?.length === 1 && req.headersDistinct[name][0] === expected;
    if (!exact("host", url.host)) return page(res, 403, "Invalid Host.");
    if (req.method === "GET" && req.url === "/health") {
      return reply(res, 200, JSON.stringify({ instanceId: state.instanceId }), "application/json; charset=utf-8");
    }
    if (req.method === "GET" && req.url === "/") {
      const current = await store.read();
      if (current.kind !== "ok") return page(res, 503, unavailable);
      return renderSettings(res, current.settings, issue({ step: "edit", stamp: current.stamp }));
    }
    if (!["/confirm", "/save", "/reveal"].includes(req.url)) return page(res, 404, "Not found.");
    if (req.method !== "POST") return page(res, 405, "Use POST.");
    if (!exact("origin", url.origin)) return page(res, 403, "Invalid Origin.");
    const { status, params } = await formData(req);
    if (status) {
      res.setHeader("Connection", "close");
      return page(res, status, "Unsupported or invalid form input.");
    }
    const current = await store.read();
    if (current.kind !== "ok") return page(res, 503, unavailable);
    const { settings, stamp } = current;
    const name = params.get("alias");
    const known = alias.safeParse(name).success && Object.hasOwn(settings.credentials, name);

    if (req.url === "/reveal") {
      if (!known) return page(res, 404, "Credential not found.");
      const profile = settings.credentials[name];
      const shown = profile.mode === "basic" ? { username: profile.username, password: profile.password }
        : profile.mode === "bearer" ? { token: profile.token } : { key: profile.key };
      return page(res, 200, `<h2>Saved value</h2><dl>${Object.entries(shown).map(([label, value]) =>
        `<dt>${label}</dt><dd><pre>${escape(value)}</pre></dd>`).join("")}</dl>`);
    }

    if (req.url === "/confirm") {
      if (getTicket(params.get("ticket"), "edit")?.stamp !== stamp) return page(res, 409, stale);
      const kind = params.get("kind");
      if (kind === "settings") {
        const allowlist = params.get("allowedResponseHeaders")?.trim();
        const decimal = (key) => /^[0-9]+$/.test(params.get(key) ?? "") ? Number(params.get(key)) : NaN;
        const visible = params.get("returnResponseHeaderValues");
        const proposed = ordinarySettings.safeParse({ endpoint: params.get("endpoint") || undefined,
          timeoutMs: decimal("timeoutMs"), httpBodyLimitBytes: decimal("httpBodyLimitBytes"),
          returnResponseHeaderValues: visible === null ? false : visible === "true" ? true : null,
          allowedResponseHeaders: allowlist ? allowlist.split(",") : [] });
        if (!proposed.success) return page(res, 400, "Invalid settings. Check the endpoint, limits, and header names.");
        if (!(await destinationAllowed(proposed.data.endpoint))) return page(res, 400, "The API endpoint cannot be the PostMate settings panel. Set a different API endpoint.");
        const ticket = issue({ step: "save", stamp, kind, ordinary: proposed.data });
        return page(res, 200, `<h2>Previous settings</h2><pre>${escape(safeSummary(settings))}</pre>` +
          `<h2>Proposed settings</h2><pre>${escape(safeSummary(proposed.data))}</pre>` + confirm(ticket));
      }
      if (!alias.safeParse(name).success || !["credential", "remove"].includes(kind)) return page(res, 400, "Invalid credential alias or action.");
      if (kind === "remove") {
        if (!known) return page(res, 404, "Credential not found.");
        const ticket = issue({ step: "save", stamp, kind, name });
        return page(res, 200, `<p>Remove ${escape(name)} from active settings. Its previous value may remain in history.</p>` + confirm(ticket));
      }
      const mode = params.get("mode");
      const metadata = credentialMetadata.safeParse({ mode, origin: params.get("origin"),
        ...(mode === "apiKey" && { headerName: params.get("headerName") }) });
      if (!metadata.success) return page(res, 400, "Invalid credential metadata. Use an HTTPS origin and a valid API key header name.");
      const ticket = issue({ step: "save", stamp, kind, name, metadata: metadata.data });
      const fields = mode === "basic" ? field("Username", "username") + field("Password", "value", "", "password")
        : field(mode === "bearer" ? "Bearer token" : "API key", "value", "", "password");
      return page(res, 200, `<p>${known ? "Replace" : "Add"} ${escape(name)}: ${escape(profileSummary(metadata.data))}.</p>` +
        "<p>Values are stored in plaintext. Anyone who can read settings or history can read them. Replacing a value does not erase it from retained history.</p>" +
        confirm(ticket, fields));
    }

    const ticket = getTicket(params.get("ticket"), "save");
    if (ticket?.stamp !== stamp) return page(res, 409, stale);
    let next = settings;
    if (ticket.kind === "settings") next = { ...ticket.ordinary, credentials: settings.credentials };
    if (ticket.kind === "remove") delete next.credentials[ticket.name];
    if (ticket.kind === "credential") {
      const value = params.get("value");
      const { metadata } = ticket;
      const profile = credential.safeParse({ ...metadata, ...(metadata.mode === "basic"
        ? { username: params.get("username"), password: value } : metadata.mode === "bearer" ? { token: value } : { key: value }) });
      if (!profile.success) return page(res, 400, "Missing or invalid credential. Review the change and submit a new value.");
      next.credentials[ticket.name] = profile.data;
    }
    if (!(await destinationAllowed(next.endpoint))) return page(res, 400, "The API endpoint cannot be the PostMate settings panel. Set a different API endpoint.");
    const saved = await store.save(stamp, next);
    if (saved === "stale") return page(res, 409, stale);
    if (saved === "invalid") return page(res, 400, "The settings did not pass validation.");
    if (saved === "saved_cleanup_warning") return page(res, 200,
      "Settings saved. Older revisions could not be cleaned up; they are not eligible for recovery.");
    if (saved !== "saved") return page(res, 503, "Could not confirm the save. Reopen settings to check what was committed.");
    return page(res, 200, "Settings saved.");
  }

  return (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) page(res, 503, unavailable);
      else res.destroy();
    });
  };
}

function confirm(ticket, fields = "") {
  return "<p>This applies to new calls in every MCP instance using this installation, including HTTP writes. " +
    "Automatic recovery can restore an earlier endpoint, policy, or credential.</p>" +
    form("save", hidden("ticket", ticket) + fields, "Confirm and save");
}