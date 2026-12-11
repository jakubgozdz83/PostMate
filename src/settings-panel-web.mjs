import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { maxCollectionNameLength } from "./collections-store.mjs";
import { historyBytes, historyDays } from "./http-history.mjs";
import { alias, bodyBytes, credential, credentialMetadata, defaultSettings, distinctOAuthCallbacks, ordinarySettings, tlsSettings } from "./local-settings.js";
import { escapeHtml as escape } from "./node-runtime.mjs";
import { maxOpenApiFileBytes, openApiFileLimitError } from "./openapi-specs.mjs";
import { timeoutMs } from "./read-config.js";
import { caForConnection, canOverrideExtraCa, maxCaPathLength } from "./tls-settings.mjs";

const unavailable = "Settings are unavailable. Run the standalone panel at startup, make an MCP HTTP call to retry recovery, or check access to dist/local-data/.";
const stale = "Settings changed or this form expired. Open the settings form and try again.";
const staleEdit = "Settings changed or this edit expired. Reload saved settings before reviewing your change again.";
const lifetime = 10 * 60_000;
const maxBody = 256 * 1024;
const policyFields = Object.keys(ordinarySettings.shape);
const policyValues = ({ timeoutMs, httpBodyLimitBytes, returnResponseHeaderValues, allowedResponseHeaders }) =>
  ({ timeoutMs, httpBodyLimitBytes, returnResponseHeaderValues, allowedResponseHeaders });
const policyInfo = {
  defaults: policyValues(defaultSettings()),
  limits: { timeoutMs: [timeoutMs.minValue, timeoutMs.maxValue], httpBodyLimitBytes: [bodyBytes.minValue, bodyBytes.maxValue] },
};
const numberField = (params, key) => /^[0-9]+$/.test(params.get(key) ?? "") ? Number(params.get(key)) : NaN;
const namesField = (params) => {
  const allowlist = params.get("allowedResponseHeaders")?.trim();
  return allowlist ? allowlist.split(",") : [];
};
const httpPolicies = {
  id: "http-policies", fields: policyFields, snapshot: policyValues, info: policyInfo,
  parse(params) {
    const visible = params.get("returnResponseHeaderValues");
    const parsed = ordinarySettings.safeParse({
      timeoutMs: numberField(params, "timeoutMs"), httpBodyLimitBytes: numberField(params, "httpBodyLimitBytes"),
      returnResponseHeaderValues: visible === "true" ? true : visible === "false" ? false : null,
      allowedResponseHeaders: namesField(params),
    });
    if (parsed.success) return { data: parsed.data };
    const field = parsed.error.issues[0]?.path[0];
    switch (field) {
      case "timeoutMs":
      case "httpBodyLimitBytes": {
        const [min, max] = policyInfo.limits[field];
        return { field, error: `Enter a whole number from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}.` };
      }
      case "returnResponseHeaderValues": return { field, error: "Choose whether to show allowed response header values." };
      default: return { field: "allowedResponseHeaders", error: "Use up to 256 valid HTTP header names, or leave the list empty." };
    }
  },
};
const tls = {
  id: "tls", fields: Object.keys(tlsSettings.shape),
  info: () => ({ canOverrideExtraCa: canOverrideExtraCa(), maxCaPathLength }),
  snapshot: ({ tlsExtraCaCerts, tlsRejectUnauthorized }) => ({ tlsExtraCaCerts: tlsExtraCaCerts ?? null, tlsRejectUnauthorized: tlsRejectUnauthorized ?? null }),
  parse(params) {
    const verify = params.get("tlsRejectUnauthorized");
    const parsed = tlsSettings.safeParse({ tlsExtraCaCerts: params.get("tlsExtraCaCerts") || undefined,
      tlsRejectUnauthorized: verify === "" ? undefined : verify === "1" ? true : verify === "0" ? false : null });
    if (parsed.success) return { data: parsed.data };
    const field = parsed.error.issues[0]?.path[0];
    return { field, error: field === "tlsExtraCaCerts" ? "Enter an absolute local file path or leave it blank." : "Choose a TLS verification mode." };
  },
  async check({ tlsExtraCaCerts }) {
    if (tlsExtraCaCerts === undefined) return;
    if (!canOverrideExtraCa()) return { field: "tlsExtraCaCerts", error: "This Node runtime does not support replacing its launch CA bundle. Use the launch environment instead." };
    if (!await caForConnection(tlsExtraCaCerts)) return { field: "tlsExtraCaCerts", error: "Choose a readable local PEM file containing only certificates (up to 1 MiB)." };
  },
};
const sectionRoutes = new Map([httpPolicies, tls].flatMap((section) =>
  ["state", "review", "save"].map((action) => [`/${section.id}/${action}`, { section, action }])));
const connectionAssets = new Map([
  ["/panel-assets/connection.js", [new URL("./panel-connection.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/panel-assets/connection.css", [new URL("./panel-connection.css", import.meta.url), "text/css; charset=utf-8"]],
]);
const disallowedEndpoint = "The API base URL cannot point to the PostMate settings panel. Set a different API base URL.";
const invalidBaseUrl = "Enter a scheme, host, and optional port only, without login information, a path, query, or fragment. HTTPS is required except for No Auth.";
const destinationWarning = "Calls using this profile can send credentials or access tokens to this API base URL. Verify the destination before saving.";
const invalidAlias = "Use 1–255 characters: letters A–Z or a–z, digits, spaces, hyphens, or underscores.";
const displayedAlias = (name) => `“${escape(name).replaceAll(" ", "&nbsp;<wbr>")}”`;
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const field = (label, name, initial = "", type = "text") =>
  `<p><label>${label} <input name="${name}" type="${type}" value="${escape(initial)}"></label></p>`;

function reply(res, status, body, type = "text/html; charset=utf-8", interactive = false) {
  res.writeHead(status, {
    "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" +
      (interactive ? "; script-src 'self'; style-src 'self'; connect-src 'self'" : ""),
  });
  res.end(body);
}

function page(res, status, body, interactive = false) {
  const assets = interactive ? '<link rel="stylesheet" href="/panel-assets/connection.css">' +
    '<script type="module" src="/panel-assets/connection.js"></script>' : "";
  reply(res, status, '<!doctype html><html lang="en"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>PostMate settings</title>' + assets +
    `<main${interactive ? ' id="connection-root"' : ""}><h1>PostMate settings</h1>${body}` +
    '<p><a href="/">Open settings</a> · <a href="/http-history">HTTP History</a></p></main></html>', undefined, interactive);
}

const json = (res, status, body) => reply(res, status, JSON.stringify(body), "application/json; charset=utf-8");

function form(action, body, label) {
  return `<form method="post" action="/${action}">${body}<button>${label}</button></form>`;
}

function safeSummary(settings) {
  return JSON.stringify(policyValues(settings), null, 2);
}

const modeLabels = new Map([["none", "No Auth"], ["bearer", "Bearer Token"], ["basic", "Basic Auth"],
  ["apiKey", "Header API key"], ["oauth", "OAuth 2.0"], ["digest", "Digest Auth"]]);
const grants = new Map([["client_credentials", { mode: "oauthClientCredentials", label: "Client Credentials" }],
  ["authorization_code", { mode: "oauthAuthorizationCode", label: "Authorization Code" }],
  ["password", { mode: "oauthPasswordCredentials", label: "Password Credentials" }]]);
const grantByMode = new Map([...grants].map(([grant, { mode }]) => [mode, grant]));
const legacyWarning = "<p><strong>Legacy compatibility only.</strong> This grant sends your username and password directly to the token endpoint. " +
  "OAuth security guidance (RFC 9700) says this grant must not be used. Choose Authorization Code with PKCE for new integrations.</p>";
const oauthActions = new Map([["sign-in", ["Review sign in", "Confirm and sign in"]],
  ["cancel-sign-in", ["Review cancellation", "Cancel sign-in attempt"]], ["sign-out", ["Review sign out", "Confirm and sign out"]]]);
const profilePath = "/credential-profiles";
const profileRoutes = new Map(["state", "review", "save"].map((action) => [`${profilePath}/${action}`, action]));
const collectionsPath = "/collections";
const collectionRoutes = new Map(["state", "review", "save", "delete/review", "delete/save"].map((action) => [`${collectionsPath}/${action}`, action]));
const importRoutes = new Map(["state", "review", "save"].map((action) => [`${collectionsPath}/import/${action}`, action]));
const maxOpenApiImportFiles = 10;

function publicMetadata(profile) {
  const common = { mode: profile.mode, baseUrl: profile.baseUrl };
  if (profile.mode === "apiKey") return { ...common, headerName: profile.headerName };
  if (profile.mode === "digest") return { ...common, allowLegacyMd5: profile.allowLegacyMd5 };
  if (!grantByMode.has(profile.mode)) return common;
  const oauth = { ...common, tokenUrl: profile.tokenUrl, clientId: profile.clientId, scope: profile.scope, clientAuth: profile.clientAuth };
  if (profile.mode === "oauthAuthorizationCode") {
    return { ...oauth, authorizationUrl: profile.authorizationUrl, callbackUrl: profile.callbackUrl, stateContext: profile.stateContext };
  }
  return profile.mode === "oauthPasswordCredentials" ? { ...oauth, legacyOptIn: true } : oauth;
}

function parseProfileMetadata(params, settings, name) {
  const { ticket: _ticket, kind: _kind, alias: _alias, grant, ...input } = Object.fromEntries(params);
  const { mode } = input;
  if (grantByMode.has(mode)) {
    if (grant !== grantByMode.get(mode)) return { error: "Select the OAuth 2.0 grant for this profile.", field: "grant" };
    if (input.scope === "") delete input.scope;
    if (mode !== "oauthClientCredentials" && input.clientAuth === "") delete input.clientAuth;
  } else if (grant !== undefined) return { error: "Invalid credential metadata." };
  if (mode === "oauthAuthorizationCode" && input.stateContext === "") delete input.stateContext;
  if (mode === "oauthPasswordCredentials") {
    if (input.legacyOptIn !== "true") return { error: "Explicitly enable this legacy grant before saving the profile.", field: "legacyOptIn" };
    input.legacyOptIn = true;
  }
  if (mode === "digest") {
    if (input.allowLegacyMd5 !== undefined && input.allowLegacyMd5 !== "true") return { error: "Invalid legacy MD5 opt-in.", field: "allowLegacyMd5" };
    input.allowLegacyMd5 = input.allowLegacyMd5 === "true";
  }
  const parsed = credentialMetadata.safeParse(input);
  if (!parsed.success) {
    const candidate = parsed.error.issues[0]?.path[0];
    const hints = { baseUrl: invalidBaseUrl, authorizationUrl: "Enter the provider's HTTPS authorization URL without login information or reserved OAuth parameters.",
      tokenUrl: "Enter the provider's HTTPS token URL without login information or reserved OAuth parameters.",
      callbackUrl: "Enter the registered HTTP loopback callback URL with an explicit port and path.",
      clientId: "Enter the client ID registered with the provider.", headerName: "Enter a valid API key header name.",
      scope: "Enter space-separated OAuth scopes or leave Scope blank.", stateContext: "Enter optional local context without control characters.",
      clientAuth: "Choose an available token endpoint client authentication method.", mode: "Choose an available authentication mode." };
    return Object.hasOwn(hints, candidate) ? { error: hints[candidate], field: candidate } :
      { error: "Invalid credential metadata. Check the fields for the selected authentication mode." };
  }
  if (!distinctOAuthCallbacks([...Object.entries(settings.credentials).filter(([key]) => key !== name).map(([, profile]) => profile), parsed.data])) {
    return { error: "Distinct authorization servers must use distinct callback URLs.", field: "callbackUrl" };
  }
  return { data: parsed.data };
}

function parseProfileValue(params, metadata) {
  if (metadata.mode === "none") return params.size === 1 ? { data: metadata } : { error: "No Auth profiles do not accept credentials." };
  const value = params.get("value");
  const legacy = metadata.mode === "oauthPasswordCredentials";
  const userPassword = metadata.mode === "basic" || metadata.mode === "digest";
  const userFields = legacy ? ["username", "password"] : userPassword ? ["username"] : [];
  if ([...params.keys()].some((key) => !["ticket", "value", ...userFields].includes(key))) return { error: "Invalid credential fields." };
  const profile = credential.safeParse({ ...metadata, ...(legacy
    ? { username: params.get("username"), password: params.get("password"), ...(value ? { clientSecret: value } : {}) }
    : userPassword ? { username: params.get("username"), password: value } : metadata.mode === "bearer" ? { token: value }
      : metadata.mode === "oauthClientCredentials" ? { clientSecret: value }
        : metadata.mode === "oauthAuthorizationCode" ? (value ? { clientSecret: value } : {}) : { key: value }) });
  return profile.success ? { data: profile.data } : { error: "Missing or invalid credential. Review the change and submit a new value." };
}

function availableSessionActions(status) {
  return status === "pending" ? ["cancel-sign-in"] : status === "signed-in" ? ["sign-in", "sign-out"] : ["sign-in"];
}

function profileSummary(profile) {
  const grant = grants.get(grantByMode.get(profile.mode));
  const mode = grant ? `OAuth 2.0 — ${grant.label}` : modeLabels.get(profile.mode);
  return `${mode}${profile.mode === "apiKey" ? `, header ${profile.headerName}` : ""}`;
}

function credentialForm(res, mode, ticket, selectedGrant) {
  if (!modeLabels.has(mode)) return page(res, 400, "Invalid authentication mode.");
  if (mode === "oauth" && selectedGrant === null) return page(res, 200, "<h2>OAuth 2.0</h2>" + form("credential",
    hidden("ticket", ticket) + hidden("mode", mode) + '<p><label>Grant Type <select name="grant">' +
    [...grants].map(([id, { label }]) => `<option value="${id}">${label}</option>`).join("") + "</select></label></p>", "Configure grant"));
  const grant = grants.get(selectedGrant);
  if ((mode === "oauth" && !grant) || (mode !== "oauth" && selectedGrant !== null)) return page(res, 400, "Invalid OAuth 2.0 grant.");
  const code = selectedGrant === "authorization_code";
  const common = field("Access Token URL", "tokenUrl", "", "url") + field("Client ID", "clientId") + field("Scope", "scope");
  const codeOnly = field("Callback URL", "callbackUrl", "", "url") + field("Authorization URL", "authorizationUrl", "", "url");
  const pkce = '<p><label><input type="checkbox" checked disabled> Use PKCE</label> (S256)</p>';
  const legacyOptIn = selectedGrant === "password" ? legacyWarning +
    '<p><label><input type="checkbox" name="legacyOptIn" value="true" required> Enable this legacy grant for this profile</label></p>' : "";
  const fields = grant ? (code ? codeOnly : "") + common + (code ? field("State", "stateContext") +
    "<p>State is local context only. PostMate generates a new protocol state for every sign-in.</p>" + pkce : "") + legacyOptIn +
    '<p><label>Token endpoint client authentication <select name="clientAuth">' +
    (selectedGrant !== "client_credentials" ? '<option value="">Automatic (public without a Client Secret)</option><option>none</option>' : "") +
    "<option>client_secret_basic</option><option>client_secret_post</option></select></label></p>" +
    "<p>Use the exact HTTPS provider URLs. Do not put secrets in their URLs.</p>"
    : mode === "digest" ? '<p><label><input type="checkbox" name="allowLegacyMd5" value="true"> Allow legacy MD5 algorithms</label> ' +
      "(weak; enable only if this API requires them).</p>"
      : mode === "apiKey" ? field("Header name (API key only)", "headerName") : "";
  return page(res, 200, `<h2>${modeLabels.get(mode)}${grant ? ` — ${grant.label}` : ""}</h2>` + form("confirm",
    hidden("ticket", ticket) + hidden("kind", "credential") + hidden("mode", grant?.mode ?? mode) +
    (grant ? hidden("grant", selectedGrant) : "") +
    field("Alias (enter an existing alias to replace it)", "alias") + `<p>${invalidAlias} Case and spaces are preserved.</p>` +
    field("API base URL", "baseUrl", "", "url") + `<p>${invalidBaseUrl}</p>` + fields,
    "Review credential change"));
}

function sessionControls(profile, name, ticket, oauth, revision) {
  if (profile.mode !== "oauthAuthorizationCode") return "";
  if (!oauth) return "<p>Sign in or out in the owning MCP instance's settings panel.</p>";
  const status = oauth.status(name, revision);
  const actions = status === "pending" ? ["cancel-sign-in", "sign-out"] :
    status === "signed-in" ? ["sign-in", "sign-out"] : ["sign-in"];
  const label = { "signed-out": "Signed out", "signed-in": "Signed in", pending: "Sign-in pending" }[status];
  return `<p>${label} in this instance.</p>` + actions.map((action) =>
    form("confirm", hidden("ticket", ticket) + hidden("kind", action) + hidden("alias", name), oauthActions.get(action)[0])).join("");
}

function renderSettings(res, { settings, credentialRevisions }, ticket, oauth, interactive) {
  const config = form("confirm", hidden("ticket", ticket) + hidden("kind", "settings") +
    field("Timeout (ms)", "timeoutMs", settings.timeoutMs, "number") +
    field("HTTP body limit (bytes)", "httpBodyLimitBytes", settings.httpBodyLimitBytes, "number") +
    `<p>Built-in HTTP body limit: ${policyInfo.defaults.httpBodyLimitBytes.toLocaleString("en-US")} bytes (${policyInfo.defaults.httpBodyLimitBytes / 1_048_576} MiB).</p>` +
    `<p><label><input name="returnResponseHeaderValues" type="checkbox" value="true"${settings.returnResponseHeaderValues ? " checked" : ""}> Share allowlisted response header values with the AI agent</label></p>` +
    field("Allowed response header names (comma-separated)", "allowedResponseHeaders", settings.allowedResponseHeaders.join(", ")),
  "Review settings");
  const profiles = Object.entries(settings.credentials).map(([name, profile]) =>
    `<li><strong>${displayedAlias(name)}</strong>: ${escape(profileSummary(profile))} — ${escape(profile.baseUrl ?? "API base URL not configured")}.` +
    (profile.mode === "none" || (profile.mode === "oauthAuthorizationCode" && !profile.clientSecret) ? "" : form("reveal", hidden("alias", name), "Show")) +
    sessionControls(profile, name, ticket, oauth, credentialRevisions[name]) +
    form("confirm", hidden("ticket", ticket) + hidden("kind", "remove") + hidden("alias", name), "Review removal") + "</li>").join("");
  const edit = form("credential", hidden("ticket", ticket) + '<p><label>Mode <select name="mode">' +
    [...modeLabels].map(([mode, label]) => `<option value="${mode}">${label}</option>`).join("") +
    "</select></label></p>", "Configure credential");
  page(res, 200, '<h2 id="http-policies">HTTP policies</h2>' + config +
    `<h2 id="credential-profiles">Saved profiles</h2><ul>${profiles || "<li>None</li>"}</ul>` + edit +
    "<p>Anyone able to reach this local panel can modify settings or reveal credentials. Keep it on this machine.</p>", interactive);
}

async function readBody(req, limit) {
  if (Number(req.headers["content-length"]) > limit) return;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function formData(req) {
  if (!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) return { status: 415 };
  const body = await readBody(req, maxBody);
  if (!body) return { status: 413 };
  const params = new URLSearchParams(body.toString("utf8"));
  if (params.size > 16 || new Set(params.keys()).size !== params.size) return { status: 400 };
  return { params };
}

async function openApiInput(req) {
  if (req.headers["content-type"] !== "application/octet-stream") return formData(req);
  const fields = req.headersDistinct["x-postmate-openapi"];
  if (fields?.length !== 1 || fields[0].length > 4096) return { status: 400 };
  const params = new URLSearchParams(fields[0]);
  if (new Set(params.keys()).size !== params.size) return { status: 400 };
  const bytes = await readBody(req, maxOpenApiFileBytes);
  return bytes ? { params, bytes } : { status: 413, error: openApiFileLimitError };
}

export function settingsPanelHandler({ state, store, collections, specs, destinationAllowed, oauth, history }) {
  const tickets = new Map();
  function issue(value) {
    const now = performance.now();
    for (const [key, old] of tickets) if (old.until <= now) tickets.delete(key);
    if (tickets.size >= 512) tickets.delete(tickets.keys().next().value);
    const key = randomUUID();
    tickets.set(key, { ...value, until: now + lifetime });
    return key;
  }
  function peekTicket(key, step) {
    const stored = tickets.get(key);
    if (stored?.step !== step || stored.until <= performance.now()) return;
    return stored;
  }
  function getTicket(key, step) {
    const stored = peekTicket(key, step);
    if (!stored) return;
    if (step !== "edit" && !step.endsWith("-edit")) tickets.delete(key);
    return stored;
  }

  async function handleHistory(req, res, action, exactOrigin) {
    const heading = "<h2>HTTP History</h2>";
    const back = '<p><a href="/http-history">Back to HTTP History</a></p>';
    const issueMessage = "Could not read or update HTTP history. Check local storage and reload. A deletion that failed may be partial.";
    if (action === "state") {
      if (req.method !== "GET") return page(res, 405, "Use GET.");
      const current = await history.state();
      if (current.kind !== "ok") return page(res, 503, issueMessage);
      const edit = hidden("ticket", issue({ step: "history-edit", revision: current.revision, enabled: current.enabled }));
      return page(res, 200, `${heading}<p>Recording is <strong>${current.enabled ? "on" : "off"}</strong>. It is off by default.</p>` +
        `<p>Keep up to ${historyDays} days and ${historyBytes / 1_048_576} MiB of traffic, on this machine only. ` +
        "Only recognized secrets are masked. Entries may contain other sensitive data. MCP cannot read them. Turning recording off does not delete existing entries.</p>" +
        form("http-history/review", edit + hidden("action", "toggle"), current.enabled ? "Review turning recording off" : "Review turning recording on") +
        form("http-history/review", edit + hidden("action", "clear"), "Review clearing history"));
    }
    if (req.method !== "POST") return page(res, 405, "Use POST.");
    if (!exactOrigin) return page(res, 403, "Invalid Origin.");
    const { status, params } = await formData(req);
    if (status) {
      res.setHeader("Connection", "close");
      return page(res, status, "Unsupported or invalid form input.");
    }
    const reviewing = action === "review";
    const choice = params.get("action");
    if (!params.has("ticket") || params.size !== (reviewing ? 2 : 1) || (reviewing && !["toggle", "clear"].includes(choice))) {
      return page(res, 400, "Invalid HTTP history action.");
    }
    const ticket = getTicket(params.get("ticket"), reviewing ? "history-edit" : "history-save");
    const expired = () => page(res, 409, "The HTTP history review expired or the policy changed." + back);
    if (!ticket) return expired();
    if (reviewing) {
      const current = await history.state();
      if (current.kind !== "ok") return page(res, 503, issueMessage);
      if (current.revision !== ticket.revision) return expired();
      const next = choice === "clear" ? "clear" : !ticket.enabled;
      const explanation = next === "clear" ? "Permanently delete all saved HTTP history? There is no undo. Recording will keep its current setting." :
        next ? "Record future API requests and responses on this machine? Unrecognized secrets may be saved." : "Stop recording future API requests? Existing history will be retained until expiry or clearing.";
      const confirm = hidden("ticket", issue({ step: "history-save", revision: ticket.revision, action: next }));
      return page(res, 200, `${heading}<p>${explanation}</p>` + form("http-history/save", confirm,
        next === "clear" ? "Confirm and clear history" : "Confirm and save") + back);
    }
    const result = await history.change(ticket.revision, ticket.action);
    if (result.kind === "stale") return expired();
    if (result.kind !== "saved") return page(res, 503, issueMessage + back);
    return page(res, 200, (ticket.action === "clear" ? "HTTP history cleared." : "HTTP history setting saved.") + back);
  }

  async function handleCollections(req, res, action, exactOrigin) {
    const unavailable = "Collections are unavailable. Check access to local-data/collections.json and reload.";
    const stale = "This collection edit expired or its location changed. Reload collections and try again.";
    if (action === "state") {
      if (req.method !== "GET") return json(res, 405, { error: "Use GET." });
      const current = await collections.read();
      if (current.kind !== "ok") return json(res, 503, { error: unavailable });
      return json(res, 200, { nodes: current.nodes, maxNameLength: maxCollectionNameLength, ticket: issue({ step: "collections-edit" }) });
    }
    if (req.method !== "POST") return json(res, 405, { error: "Use POST." });
    if (!exactOrigin) return json(res, 403, { error: "Invalid Origin." });
    const { status, params } = await formData(req);
    if (status) {
      res.setHeader("Connection", "close");
      return json(res, status, { error: "Unsupported or invalid form input." });
    }
    if (action.startsWith("delete/")) return handleCollectionRemoval(res, action, params, unavailable);
    const reviewing = action === "review";
    if (!params.has("ticket") || params.size !== (reviewing ? 3 : 1) ||
        (reviewing && (!params.has("name") || !params.has("parentId")))) {
      return json(res, 400, { error: "Invalid collection fields." });
    }
    const ticket = getTicket(params.get("ticket"), reviewing ? "collections-edit" : "collections-save");
    if (!ticket) return json(res, 409, { error: stale });
    const result = reviewing
      ? await collections.review({ name: params.get("name"), parentId: params.get("parentId") || null })
      : await collections.save(ticket.addition, ticket.location);
    switch (result.kind) {
      case "ok": return json(res, 200, { previous: null, proposed: { ...result.addition, location: result.location },
        ticket: issue({ step: "collections-save", addition: result.addition, location: result.location }) });
      case "saved": return json(res, 200, { cleanupWarning: false });
      case "stale": return json(res, 409, { error: stale });
      case "invalid": return json(res, 400, { error: result.error, field: result.field });
      case "unconfirmed": return json(res, 503, { error: "Could not confirm the save. Reload collections to check what was saved." });
      default: return json(res, 503, { error: unavailable });
    }
  }

  async function handleCollectionRemoval(res, action, params, unavailable) {
    const reviewing = action === "delete/review";
    const targetId = params.get("targetId");
    if (!params.has("ticket") || params.size !== (reviewing ? 2 : 1) || (reviewing && !targetId)) {
      return json(res, 400, { error: "Select a collection or folder to delete." });
    }
    const stale = "The deletion expired or the collection changed. Reload collections and try again.";
    const ticket = getTicket(params.get("ticket"), reviewing ? "collections-edit" : "collections-delete-save");
    if (!ticket) return json(res, 409, { error: stale });
    const result = reviewing ? await collections.reviewRemoval(targetId) : await collections.saveRemoval(ticket);
    switch (result.kind) {
      case "ok": return json(res, 200, { proposed: result.preview,
        ticket: issue({ step: "collections-delete-save", targetId, digest: result.digest }) });
      case "saved": return json(res, 200, {});
      case "stale": return json(res, 409, { error: stale });
      case "invalid": return json(res, 400, { error: result.error });
      case "unconfirmed": return json(res, 503, { error: "Could not confirm deletion. Check the reloaded collections before trying again." });
      default: return json(res, 503, { error: unavailable });
    }
  }

  let openApiBusy = false;
  async function withOpenApiInput(req, res, handler) {
    if (openApiBusy) {
      res.setHeader("Connection", "close");
      return json(res, 409, { error: "Another OpenAPI action is in progress. Try again shortly." });
    }
    openApiBusy = true;
    try {
      const { status, params, bytes, error } = await openApiInput(req);
      if (status) {
        res.setHeader("Connection", "close");
        return json(res, status, { error: error ?? "Unsupported or invalid form input." });
      }
      return await handler(params, bytes);
    } finally { openApiBusy = false; }
  }

  async function handleCollectionImport(req, res, action, exactOrigin) {
    if (action === "state") {
      if (req.method !== "GET") return json(res, 405, { error: "Use GET." });
      const sources = await specs.list();
      if (sources.kind !== "ok") return json(res, 503, { error: "Cannot list local OpenAPI files. Check access to local-data/openapi-specs/." });
      return json(res, 200, { files: sources.files, truncated: sources.truncated, ticket: issue({ step: "collections-import-edit" }) });
    }
    if (req.method !== "POST") return json(res, 405, { error: "Use POST." });
    if (!exactOrigin) return json(res, 403, { error: "Invalid Origin." });
    return withOpenApiInput(req, res, async (params, bytes) => {
      const reviewing = action === "review";
      const uploaded = bytes !== undefined;
      const hasPriorReviews = reviewing && uploaded && params.has("after");
      if (!params.has("ticket") || params.size !== (reviewing ? (hasPriorReviews ? 4 : 3) : 1) ||
          (reviewing && (!params.get("source") || !params.get("parentId")))) {
        return json(res, 400, { error: "Select a local file and a destination collection or folder." });
      }
      const stale = "The import review expired or the source or destination changed. Review the import again.";
      const step = reviewing ? (uploaded ? "collections-edit" : "collections-import-edit") : "collections-import-save";
      const ticket = getTicket(params.get("ticket"), step);
      if (!ticket || (!reviewing && ticket.uploaded !== uploaded)) return json(res, 409, { error: stale });
      const source = reviewing ? params.get("source") : ticket.source;
      const parentId = reviewing ? params.get("parentId") : ticket.parentId;
      const reservedNames = [];
      if (hasPriorReviews) {
        const priorKeys = params.get("after").split(",");
        if (priorKeys.length >= maxOpenApiImportFiles || new Set(priorKeys).size !== priorKeys.length) {
          return json(res, 400, { error: `Choose up to ${maxOpenApiImportFiles} distinct OpenAPI reviews per batch.` });
        }
        for (const key of priorKeys) {
          const prior = peekTicket(key, "collections-import-save");
          if (!prior?.uploaded || prior.parentId !== parentId) return json(res, 409, { error: stale });
          reservedNames.push(prior.name);
        }
      }
      const inspected = uploaded ? await specs.inspectBytes(source, bytes, ticket.digest) : await specs.inspect(source, ticket.digest);
      if (inspected.kind === "invalid") return json(res, 400, { error: inspected.error });
      if (inspected.kind !== "ok") return json(res, 409, { error: stale });
      const result = reviewing ? await collections.reviewImport(parentId, source, inspected.operations, reservedNames)
        : await collections.saveImport(ticket, inspected.operations);
      switch (result.kind) {
        case "ok": return json(res, 200, { previous: null, proposed: { source, parentId, ...result.preview,
          ...(Object.values(inspected.warnings).some(Boolean) ? { warnings: inspected.warnings } : {}) },
          ticket: issue({ step: "collections-import-save", source, parentId, uploaded, name: result.preview.name,
            location: result.preview.location, digest: inspected.digest }) });
        case "saved": return json(res, 200, { cleanupWarning: false });
        case "stale": return json(res, 409, { error: stale });
        case "invalid": return json(res, 400, { error: result.error });
        case "unconfirmed": return json(res, 503, { error: "Could not confirm the import. Reload collections to check what was saved." });
        default: return json(res, 503, { error: "Collections are unavailable. Check access to local-data/collections.json and reload." });
      }
    });
  }

  async function handleProfiles(req, res, action, exactOrigin) {
    if (action === "state") {
      if (req.method !== "GET") return json(res, 405, { error: "Use GET." });
      const current = await store.read();
      if (current.kind !== "ok") return json(res, 503, { error: unavailable });
      oauth?.prune(current);
      const profiles = Object.entries(current.settings.credentials).map(([name, profile]) => ({
        alias: name, metadata: publicMetadata(profile),
        reveal: profile.mode !== "none" && (profile.mode !== "oauthAuthorizationCode" || !!profile.clientSecret),
        ...(profile.mode === "oauthAuthorizationCode" && {
          session: oauth ? oauth.status(name, current.credentialRevisions[name]) : "standalone",
        }),
      }));
      return json(res, 200, { profiles, ticket: issue({ step: "profiles-edit", stamp: current.stamp }) });
    }
    if (req.method !== "POST") return json(res, 405, { error: "Use POST." });
    if (!exactOrigin) return json(res, 403, { error: "Invalid Origin." });
    const { status, params } = await formData(req);
    if (status) {
      res.setHeader("Connection", "close");
      return json(res, status, { error: "Unsupported or invalid form input." });
    }
    const current = await store.read();
    if (current.kind !== "ok") return json(res, 503, { error: unavailable });
    oauth?.prune(current);
    const { settings, stamp, credentialRevisions } = current;
    const ticket = getTicket(params.get("ticket"), action === "review" ? "profiles-edit" : "profiles-save");
    if (ticket?.stamp !== stamp) return json(res, 409, { error: staleEdit });
    if (action === "review") {
      const name = params.get("alias");
      const kind = params.get("kind");
      if (!alias.safeParse(name).success) return json(res, 400, { error: invalidAlias, field: "alias" });
      const existing = Object.hasOwn(settings.credentials, name) ? settings.credentials[name] : undefined;
      if (kind === "add" || kind === "edit") {
        if (kind === "add" && existing) return json(res, 400, { error: "This alias is already in use. Choose a different alias or edit the existing profile.", field: "alias" });
        if (kind === "edit" && !existing) return json(res, 409, { error: staleEdit });
        if (kind === "add" && Object.keys(settings.credentials).length >= 64) return json(res, 400, { error: "At most 64 profiles can be saved." });
        const parsed = parseProfileMetadata(params, settings, name);
        if (parsed.error) return json(res, 400, parsed);
        if (!(await destinationAllowed(parsed.data.baseUrl))) return json(res, 400, { error: disallowedEndpoint, field: "baseUrl" });
        return json(res, 200, { kind, alias: name, previous: existing ? publicMetadata(existing) : null, proposed: parsed.data,
          ticket: issue({ step: "profiles-save", stamp, kind, name, metadata: parsed.data }) });
      }
      if (params.size !== 3) return json(res, 400, { error: "Invalid profile action fields." });
      if (!existing) return json(res, 409, { error: staleEdit });
      if (kind === "remove") return json(res, 200, { kind, alias: name, previous: publicMetadata(existing), proposed: null,
        ticket: issue({ step: "profiles-save", stamp, kind, name }) });
      if (!oauth || existing.mode !== "oauthAuthorizationCode" || !availableSessionActions(oauth.status(name, credentialRevisions[name])).includes(kind)) {
        return json(res, 409, { error: "This action is no longer available. Reload the profile status." });
      }
      const signIn = kind === "sign-in";
      return json(res, 200, { kind, alias: name,
        ...(signIn && { provider: new URL(existing.authorizationUrl).origin, callbackUrl: existing.callbackUrl }),
        ticket: issue({ step: signIn ? "oauth" : "profiles-save", stamp, kind, name, profiles: true }) });
    }

    const { kind, name, metadata } = ticket;
    if (kind === "cancel-sign-in" || kind === "sign-out") {
      if (params.size !== 1) return json(res, 400, { error: "Invalid profile action fields." });
      const revision = credentialRevisions[name];
      if (!oauth || !availableSessionActions(oauth.status(name, revision)).includes(kind)) {
        return json(res, 409, { error: "This action is no longer available. Reload the profile status." });
      }
      if (kind === "cancel-sign-in") oauth.cancelSignIn(name, revision);
      else oauth.signOut(name, revision);
      return json(res, 200, { cleanupWarning: false });
    }
    let credentials;
    if (kind === "remove") {
      if (params.size !== 1) return json(res, 400, { error: "Invalid profile action fields." });
      credentials = { ...settings.credentials };
      delete credentials[name];
    } else {
      const parsed = parseProfileValue(params, metadata);
      if (parsed.error) return json(res, 400, parsed);
      if (!(await destinationAllowed(parsed.data.baseUrl))) return json(res, 400, { error: disallowedEndpoint, field: "baseUrl" });
      credentials = { ...settings.credentials, [name]: parsed.data };
    }
    const next = { ...settings, credentials };
    const saved = await store.save(stamp, next, name);
    if (saved === "stale") return json(res, 409, { error: staleEdit });
    if (saved === "invalid") return json(res, 400, { error: "The settings did not pass validation." });
    if (saved !== "saved" && saved !== "saved_cleanup_warning") {
      return json(res, 503, { error: "Could not confirm the save. Reload saved settings to check what was committed." });
    }
    if (oauth) oauth.prune(await store.read());
    return json(res, 200, { cleanupWarning: saved === "saved_cleanup_warning" });
  }

  async function writeSection(req, res, { section, action }, exactOrigin) {
    if (req.method !== "POST") return json(res, 405, { error: "Use POST." });
    if (!exactOrigin) return json(res, 403, { error: "Invalid Origin." });
    const { status, params } = await formData(req);
    if (status) {
      res.setHeader("Connection", "close");
      return json(res, status, { error: "Unsupported or invalid form input." });
    }
    const reviewing = action === "review";
    const fields = reviewing ? section.fields : [];
    if (!params.has("ticket") || params.size !== fields.length + 1 || fields.some((key) => !params.has(key))) {
      return json(res, 400, { error: "Invalid settings fields." });
    }
    const current = await store.read();
    if (current.kind !== "ok") return json(res, 503, { error: unavailable });
    const ticket = getTicket(params.get("ticket"), `${section.id}-${reviewing ? "edit" : "save"}`);
    if (ticket?.stamp !== current.stamp) return json(res, 409, { error: staleEdit });
    if (reviewing) {
      const parsed = section.parse(params);
      if (parsed.error) return json(res, 400, parsed);
      const invalid = section === tls && await tls.check(parsed.data);
      if (invalid) return json(res, 400, invalid);
      const previous = section.snapshot(current.settings);
      const proposed = section.snapshot(parsed.data);
      if (JSON.stringify(previous) === JSON.stringify(proposed)) return json(res, 400, { error: "The settings have not changed." });
      return json(res, 200, { previous, proposed,
        ticket: issue({ step: `${section.id}-save`, stamp: current.stamp, patch: parsed.data }) });
    }
    const invalid = section === tls && await tls.check(ticket.patch);
    if (invalid) return json(res, 400, invalid);
    const saved = await store.save(current.stamp, { ...current.settings, ...ticket.patch });
    if (saved === "stale") return json(res, 409, { error: staleEdit });
    if (saved !== "saved" && saved !== "saved_cleanup_warning") {
      return json(res, 503, { error: "Could not confirm the save. Reload saved settings to check what was committed." });
    }
    return json(res, 200, { cleanupWarning: saved === "saved_cleanup_warning" });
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
    const asset = connectionAssets.get(req.url);
    if (asset) {
      if (req.method !== "GET") return page(res, 405, "Use GET.");
      const [file, type] = asset;
      const bytes = await readFile(file).catch(() => undefined);
      if (!bytes) return page(res, 404, "Panel asset unavailable.");
      return reply(res, 200, bytes, type);
    }
    const route = sectionRoutes.get(req.url);
    if (route) {
      const { section, action } = route;
      if (action !== "state") return writeSection(req, res, route, exact("origin", url.origin));
      if (req.method !== "GET") return json(res, 405, { error: "Use GET." });
      const current = await store.read();
      if (current.kind !== "ok") return json(res, 503, { error: unavailable });
      return json(res, 200, { ...section.snapshot(current.settings), ...(section === tls ? tls.info() : section.info),
        ticket: issue({ step: `${section.id}-edit`, stamp: current.stamp }) });
    }
    const profileAction = profileRoutes.get(req.url);
    if (profileAction) return handleProfiles(req, res, profileAction, exact("origin", url.origin));
    const collectionAction = collectionRoutes.get(req.url);
    if (collectionAction) return handleCollections(req, res, collectionAction, exact("origin", url.origin));
    const importAction = importRoutes.get(req.url);
    if (importAction) return handleCollectionImport(req, res, importAction, exact("origin", url.origin));
    if (["/http-history", "/http-history/review", "/http-history/save"].includes(req.url)) {
      return handleHistory(req, res, req.url.split("/")[2] ?? "state", exact("origin", url.origin));
    }
    if (req.method === "GET" && req.url === collectionsPath) {
      return page(res, 200, "<p>Manage local collections and folders.</p>", true);
    }
    if (req.method === "GET" && (req.url === "/" || req.url === "/http-policies" || req.url === "/tls" || req.url === profilePath || req.url === "/classic")) {
      const interactive = req.url !== "/classic";
      const current = await store.read();
      if (current.kind !== "ok") return page(res, 503, `<p>${unavailable}</p>`, interactive);
      oauth?.prune(current);
      return renderSettings(res, current, issue({ step: "edit", stamp: current.stamp }), oauth, interactive);
    }
    if (!["/credential", "/confirm", "/save", "/reveal", ...(oauth ? ["/oauth"] : [])].includes(req.url)) return page(res, 404, "Not found.");
    if (req.method !== "POST") return page(res, 405, "Use POST.");
    if (!exact("origin", url.origin)) return page(res, 403, "Invalid Origin.");
    const { status, params } = await formData(req);
    if (status) {
      res.setHeader("Connection", "close");
      return page(res, status, "Unsupported or invalid form input.");
    }
    const current = await store.read();
    if (current.kind !== "ok") return page(res, 503, unavailable);
    oauth?.prune(current);
    const { settings, stamp, credentialRevisions } = current;
    const name = params.get("alias");
    const known = alias.safeParse(name).success && Object.hasOwn(settings.credentials, name);

    if (req.url === "/credential") {
      if (getTicket(params.get("ticket"), "edit")?.stamp !== stamp) return page(res, 409, stale);
      return credentialForm(res, params.get("mode"), params.get("ticket"), params.get("grant"));
    }

    if (req.url === "/reveal") {
      if (!known) return page(res, 404, "Credential not found.");
      const profile = settings.credentials[name];
      if (profile.mode === "none") return page(res, 200, "This No Auth profile has no saved credential.");
      if (profile.mode === "oauthAuthorizationCode" && !profile.clientSecret) return page(res, 200, "This public OAuth client has no saved secret.");
      const shown = profile.mode === "oauthPasswordCredentials"
        ? { username: profile.username, password: profile.password, ...(profile.clientSecret && { clientSecret: profile.clientSecret }) }
        : profile.mode === "basic" || profile.mode === "digest" ? { username: profile.username, password: profile.password }
          : profile.mode === "bearer" ? { token: profile.token }
          : grantByMode.has(profile.mode) ? { clientSecret: profile.clientSecret } : { key: profile.key };
      return page(res, 200, `<h2>Saved value</h2><dl>${Object.entries(shown).map(([label, value]) =>
        `<dt>${label}</dt><dd><pre>${escape(value)}</pre></dd>`).join("")}</dl>`);
    }

    if (req.url === "/confirm") {
      if (getTicket(params.get("ticket"), "edit")?.stamp !== stamp) return page(res, 409, stale);
      const kind = params.get("kind");
      if (oauthActions.has(kind)) {
        if (!oauth || !known || settings.credentials[name].mode !== "oauthAuthorizationCode") return page(res, 404, "Action not available.");
        const profile = settings.credentials[name];
        const ticket = issue({ step: "oauth", stamp, kind, name });
        const details = kind === "sign-in" ? `<p>Authorize ${displayedAlias(name)} at ${escape(new URL(profile.authorizationUrl).origin)} ` +
          `using the registered callback ${escape(profile.callbackUrl)}.</p>` : "<p>This only affects this MCP instance. It does not revoke access at the provider.</p>";
        return page(res, 200, details + form("oauth", hidden("ticket", ticket), oauthActions.get(kind)[1]));
      }
      if (kind === "settings") {
        if (params.has("endpoint")) return page(res, 400, "Configure the API base URL in a profile instead.");
        const visible = params.get("returnResponseHeaderValues");
        const proposed = ordinarySettings.safeParse({ timeoutMs: numberField(params, "timeoutMs"), httpBodyLimitBytes: numberField(params, "httpBodyLimitBytes"),
          returnResponseHeaderValues: visible === null ? false : visible === "true" ? true : null,
          allowedResponseHeaders: namesField(params) });
        if (!proposed.success) return page(res, 400, "Invalid settings. Check the limits and header names.");
        const ticket = issue({ step: "save", stamp, kind, ordinary: proposed.data });
        return page(res, 200, `<h2>Previous settings</h2><pre>${escape(safeSummary(settings))}</pre>` +
          `<h2>Proposed settings</h2><pre>${escape(safeSummary(proposed.data))}</pre>` + confirm(ticket));
      }
      if (!["credential", "remove"].includes(kind)) return page(res, 400, "Invalid credential action.");
      if (!alias.safeParse(name).success) return page(res, 400, `<p>${invalidAlias}</p>`);
      if (kind === "remove") {
        if (!known) return page(res, 404, "Credential not found.");
        const ticket = issue({ step: "save", stamp, kind, name });
        return page(res, 200, `<p>Remove ${displayedAlias(name)} from active settings. Its previous value may remain in history.</p>` + confirm(ticket));
      }
      const mode = params.get("mode");
      const grant = grantByMode.get(mode);
      const legacy = mode === "oauthPasswordCredentials";
      const metadata = parseProfileMetadata(params, settings, name);
      if (metadata.error) return page(res, 400, (metadata.field === "legacyOptIn" ? legacyWarning : "") + `<p>${escape(metadata.error)}</p>`);
      if (!(await destinationAllowed(metadata.data.baseUrl))) return page(res, 400, disallowedEndpoint);
      const ticket = issue({ step: "save", stamp, kind, name, metadata: metadata.data });
      const userPassword = mode === "basic" || mode === "digest";
      const userFields = userPassword || legacy ? field("Username", "username") + field("Password", legacy ? "password" : "value", "", "password") : "";
      const fields = userFields + (mode === "none" || userPassword || metadata.data.clientAuth === "none" ? "" :
        field(mode === "bearer" ? "Token" : grant ? "Client Secret" : "API key", "value", "", "password"));
      const code = metadata.data.mode === "oauthAuthorizationCode" ?
        `<dt>Callback URL</dt><dd>${escape(metadata.data.callbackUrl)}</dd><dt>Authorization URL</dt><dd>${escape(metadata.data.authorizationUrl)}</dd>` : "";
      const reviewOAuth = grant ? `<dl>${code}<dt>Access Token URL</dt><dd>${escape(metadata.data.tokenUrl)}</dd>` +
        `<dt>Client ID</dt><dd>${escape(metadata.data.clientId)}</dd><dt>Scope</dt><dd>${escape(metadata.data.scope ?? "Not specified")}</dd>` +
        `<dt>Token endpoint client authentication</dt><dd>${escape(metadata.data.clientAuth ?? "Automatic")}</dd></dl>` : "";
      return page(res, 200, `<p>${known ? "Replace" : "Add"} ${displayedAlias(name)}: ${escape(profileSummary(metadata.data))}.</p>` +
        `<dl>${known ? `<dt>Current API base URL</dt><dd>${escape(settings.credentials[name].baseUrl ?? "Not configured")}</dd>` : ""}` +
        `<dt>API base URL after saving</dt><dd>${escape(metadata.data.baseUrl)}</dd></dl>` + reviewOAuth + (legacy ? legacyWarning : "") +
        (metadata.data.mode === "digest" ? `<p>Legacy MD5 algorithms: ${metadata.data.allowLegacyMd5 ? "enabled (weak)" : "disabled"}.</p>` : "") +
        (mode === "none" ? "" : `<p>${destinationWarning} Credentials are stored in plaintext in local settings and retained history.</p>`) +
        confirm(ticket, fields));
    }

    if (req.url === "/oauth") {
      const action = getTicket(params.get("ticket"), "oauth");
      if (action?.stamp !== stamp || params.size !== 1) return page(res, 409, stale);
      const revision = credentialRevisions[action.name];
      if (action.kind === "sign-in") {
        if (action.profiles && !availableSessionActions(oauth.status(action.name, revision)).includes("sign-in")) {
          return page(res, 409, `A sign-in is already pending. <a href="${profilePath}">Return to Credential Profiles</a>.`);
        }
        const location = await oauth.beginSignIn(action.name, revision);
        if (!location) return page(res, 409, "Could not start sign-in. Check the profile's HTTPS API base URL and that the callback address and port are available.");
        if (action.profiles) return page(res, 200,
          `<p><a rel="noreferrer" href="${escape(location)}">Continue to authorization provider</a></p>` +
          `<p>After signing in, return to the original tab and refresh the session status, or <a href="${profilePath}">open Credential Profiles here</a>.</p>`);
        res.writeHead(303, { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).end();
      } else if (action.kind === "cancel-sign-in") {
        oauth.cancelSignIn(action.name, revision);
        page(res, 200, "Sign-in canceled in this instance.");
      } else {
        oauth.signOut(action.name, revision);
        page(res, 200, "Signed out in this instance.");
      }
      return;
    }

    const ticket = getTicket(params.get("ticket"), "save");
    if (ticket?.stamp !== stamp) return page(res, 409, stale);
    let next = settings;
    if (ticket.kind === "settings") next = { ...settings, ...ticket.ordinary };
    if (ticket.kind === "remove") delete next.credentials[ticket.name];
    if (ticket.kind === "credential") {
      const profile = parseProfileValue(params, ticket.metadata);
      if (profile.error) return page(res, 400, escape(profile.error));
      if (!(await destinationAllowed(profile.data.baseUrl))) return page(res, 400, disallowedEndpoint);
      next = { ...settings, credentials: { ...settings.credentials, [ticket.name]: profile.data } };
    }
    const saved = await store.save(stamp, next, ticket.name);
    if (oauth && (saved === "saved" || saved === "saved_cleanup_warning")) oauth.prune(await store.read());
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
    "Automatic recovery can restore an earlier policy or profile.</p>" +
    form("save", hidden("ticket", ticket) + fields, "Confirm and save");
}