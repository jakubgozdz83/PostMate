import { createHash, randomBytes } from "node:crypto";
import { readHttp } from "./http-read.mjs";
import { utf8Base64 } from "./node-runtime.mjs";
import { listenForOAuthCallback } from "./oauth-loopback.mjs";

const tokenBodyLimit = 64 * 1024;
// The shared exchange has a hard ceiling; individual callers have their own
// deadlines and the exchange stops as soon as its last caller is gone.
const maxExchangeMs = 1_800_000;
const attemptMs = 5 * 60_000;
const oneUseMs = 60_000;
const formComponent = (value) => new URLSearchParams([["", value]]).toString().slice(1);
const bearerToken = (value) => typeof value === "string" && value.length <= 8_192 &&
  value === value.trim() && /^[A-Za-z0-9._~+/-]+=*$/.test(value);

function tokenRequest(profile, grant) {
  const body = new URLSearchParams(grant);
  const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (profile.clientAuth === "client_secret_post") {
    body.set("client_id", profile.clientId);
    body.set("client_secret", profile.clientSecret);
  } else if (profile.clientAuth === "client_secret_basic") {
    headers.Authorization = clientBasic(profile);
  } else {
    body.set("client_id", profile.clientId);
  }
  const bytes = Buffer.from(body.toString());
  headers["Content-Length"] = String(bytes.length);
  const { tokenUrl } = profile;
  const queryAt = tokenUrl.indexOf("?");
  const path = new URL(tokenUrl).pathname + (queryAt === -1 ? "" : tokenUrl.slice(queryAt));
  return { headers, wire: { method: "POST", path, body: bytes } };
}

function clientBasic(profile) {
  return `Basic ${utf8Base64(`${formComponent(profile.clientId)}:${formComponent(profile.clientSecret)}`)}`;
}

/** @param {import('./local-settings.js').OAuthProfile} profile */
export function oauthCredentialLiterals(profile) {
  const literals = profile.mode === "oauthPasswordCredentials"
    ? [profile.username, formComponent(profile.username), profile.password, formComponent(profile.password)] : [];
  if (profile.clientSecret !== undefined) {
    literals.push(profile.clientSecret, formComponent(profile.clientSecret));
    if (profile.clientAuth === "client_secret_basic") {
      const basic = clientBasic(profile);
      literals.push(basic, basic.slice(6));
    }
  }
  return literals;
}

async function exchange(profile, grant, signal, allowDestination, extraCaPath) {
  const start = performance.now();
  const { headers, wire } = tokenRequest(profile, grant);
  const response = await readHttp(profile.tokenUrl, {
    headers, timeoutMs: maxExchangeMs, maxResponseBodyBytes: tokenBodyLimit, returnResponseHeaderValues: false,
  }, signal, wire, allowDestination, {
    requireHttps: true, verifyTls: true, extraCaPath, matchesCredential: () => false, maxWireBodyBytes: tokenBodyLimit,
  });
  if (response.code !== 200 || response.failure || response.body === null) return;
  const data = JSON.parse(response.body);
  if (!data || !bearerToken(data.access_token) || typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer") return;
  const seconds = data.expires_in;
  if (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8_640_000_000)) return;
  const expiresAt = seconds === undefined ? undefined : start + seconds * 1_000;
  if (expiresAt !== undefined && expiresAt <= performance.now()) return;
  const value = `Bearer ${data.access_token}`;
  // Outside Authorization Code, account for a returned refresh token only
  // when redacting reflections; never use it in an exchange.
  const literals = [value, data.access_token];
  const refreshToken = data.refresh_token;
  if (profile.mode === "oauthAuthorizationCode" && refreshToken !== undefined &&
    (typeof refreshToken !== "string" || !/^[\x20-\x7e]+$/.test(refreshToken))) return;
  if (typeof refreshToken === "string" && refreshToken.length > 0) literals.push(refreshToken, formComponent(refreshToken));
  return { value, literals, expiresAt, receivedAt: performance.now(), used: false,
    refreshToken: profile.mode === "oauthAuthorizationCode" ? refreshToken : undefined };
}

const authorizationExpiry = (token, interactive) => token?.expiresAt ?? (interactive && token ? token.receivedAt + oneUseMs : undefined);
const usable = (token, interactive) => !token?.used && authorizationExpiry(token, interactive) > performance.now();

function browserUrl(profile, state, verifier) {
  const parameters = new URLSearchParams({ response_type: "code", client_id: profile.clientId,
    redirect_uri: profile.callbackUrl, state, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  if (profile.scope !== undefined) parameters.set("scope", profile.scope);
  const base = profile.authorizationUrl;
  const separator = base.includes("?") ? (base.endsWith("?") || base.endsWith("&") ? "" : "&") : "?";
  return base + separator + parameters;
}

function waitFor(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * @param {ReturnType<typeof import('./settings-store.mjs').settingsStore>} store
 * @param {ReturnType<typeof import('./panel-registry.mjs').panelDestinationGuard>} allowDestination
 * @param {ReturnType<typeof import('./panel-registry.mjs').panelFormDestinationGuard>} allowEndpoint
 */
export function oauthSessions(store, allowDestination, allowEndpoint) {
  const entries = new Map();
  let closed = false;
  const revisionAt = (snapshot, name) => snapshot?.kind === "ok" && Object.hasOwn(snapshot.credentialRevisions, name)
    ? snapshot.credentialRevisions[name] : undefined;

  function cancelAttempt(entry) {
    const attempt = entry.attempt;
    if (!attempt) return;
    entry.attempt = undefined;
    clearTimeout(attempt.timer);
    attempt.controller.abort();
  }

  function drop(name, entry) {
    entries.delete(name);
    entry.flight?.controller.abort();
    cancelAttempt(entry);
  }

  function prune(snapshot) {
    if (snapshot.kind !== "ok") return;
    for (const [name, entry] of entries) if (revisionAt(snapshot, name) !== entry.revision) drop(name, entry);
  }

  const newEntry = (name, revision) => {
    const entry = { revision, token: undefined, flight: undefined, attempt: undefined };
    entries.set(name, entry);
    return entry;
  };

  async function beginSignIn(name, revision) {
    if (closed || !revision) return;
    const existing = entries.get(name);
    if (existing && existing.revision !== revision) return;
    const entry = existing ?? newEntry(name, revision);
    cancelAttempt(entry);
    const controller = new AbortController();
    const deadline = performance.now() + attemptMs;
    const attempt = { controller, timer: setTimeout(() => {
      if (entry.attempt === attempt) cancelAttempt(entry);
    }, attemptMs).unref() };
    entry.attempt = attempt;
    const active = () => !closed && !controller.signal.aborted && performance.now() < deadline &&
      entries.get(name) === entry && entry.attempt === attempt;
    let navigable = false;
    try {
      const snapshot = await waitFor(store.read(), controller.signal);
      if (!active() || revisionAt(snapshot, name) !== revision) return;
      const profile = snapshot.settings.credentials[name];
      const currentProfile = async (current, signal) => {
        if (revisionAt(current, name) !== revision) return false;
        const endpoint = current.settings.credentials[name]?.baseUrl;
        return !!endpoint && new URL(endpoint).protocol === "https:" && await waitFor(allowEndpoint(endpoint), signal);
      };
      if (profile.mode !== "oauthAuthorizationCode" || !await currentProfile(snapshot, controller.signal) || !active()) return;
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const url = browserUrl(profile, state, verifier);
      if (url.length > 16_384) return;
      const ready = await listenForOAuthCallback(profile.callbackUrl, state, controller.signal, deadline, async (code) => {
        try {
          if (code === undefined || !active()) return false;
          const current = await waitFor(store.read(), controller.signal);
          if (!await currentProfile(current, controller.signal) || !active()) return false;
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(current.settings.timeoutMs)]);
          const token = await exchange(profile, { grant_type: "authorization_code", code,
            redirect_uri: profile.callbackUrl, code_verifier: verifier }, signal, allowDestination, current.settings.tlsExtraCaCerts);
          if (!token || !await currentProfile(await waitFor(store.read(), signal), signal) || !active() || !usable(token, true)) return false;
          const flight = entry.flight;
          entry.flight = undefined;
          flight?.controller.abort();
          token.signInLiterals = [code, formComponent(code), verifier, state];
          entry.token = token;
          return true;
        } catch { return false; }
        finally {
          clearTimeout(attempt.timer);
          if (entry.attempt === attempt) entry.attempt = undefined;
        }
      });
      navigable = ready && active() && await currentProfile(await waitFor(store.read(), controller.signal), controller.signal) && active();
      if (navigable) return url;
    } catch { /* A failed bind or stale profile must never redirect the browser. */ }
    finally { if (!navigable && entry.attempt === attempt) cancelAttempt(entry); }
  }

  /**
   * @param {string} name
   * @param {string | undefined} revision
   * @param {import('./local-settings.js').OAuthProfile} profile
   * @param {string} endpoint
   * @param {number} timeoutMs
   * @param {AbortSignal} hostSignal
   * @returns {Promise<{value: string, literals: string[], deadline: number, expiresAt?: number} | "credential_unusable" | "endpoint_not_allowed" | "authorization_required" | "token_acquisition_failed" | "timeout">}
   */
  async function acquire(name, revision, profile, endpoint, timeoutMs, hostSignal) {
    if (profile.mode === "oauthPasswordCredentials" && profile.legacyOptIn !== true) return "credential_unusable";
    const deadline = performance.now() + timeoutMs;
    const budget = new AbortController();
    const signal = AbortSignal.any([hostSignal, budget.signal]);
    const timer = setTimeout(() => budget.abort(), timeoutMs);
    const expired = () => budget.signal.aborted || performance.now() >= deadline;
    try {
      if (!await waitFor(allowEndpoint(endpoint), signal)) return "endpoint_not_allowed";
      const snapshot = await waitFor(store.read(), signal);
      if (expired()) return "timeout";
      hostSignal.throwIfAborted();
      if (closed || !revision || revisionAt(snapshot, name) !== revision) return "credential_unusable";
      prune(snapshot);
      const interactive = profile.mode === "oauthAuthorizationCode";
      const entry = entries.get(name) ?? (interactive ? undefined : newEntry(name, revision));
      if (!entry) return "authorization_required";
      for (;;) {
        if (expired()) return "timeout";
        hostSignal.throwIfAborted();
        if (usable(entry.token, interactive)) return authorization(entry.token, deadline, interactive);
        let flight = entry.flight;
        if (!flight) {
          const previous = entry.token;
          const refreshToken = previous?.refreshToken;
          if (interactive && !refreshToken) return "authorization_required";
          const grant = interactive ? { grant_type: "refresh_token", refresh_token: refreshToken }
            : { ...(profile.mode === "oauthPasswordCredentials"
              ? { grant_type: "password", username: profile.username, password: profile.password }
              : { grant_type: "client_credentials" }), ...(profile.scope !== undefined && { scope: profile.scope }) };
          const controller = new AbortController();
          flight = { controller, count: 0, done: false };
          const current = flight;
          entry.flight = flight;
          current.promise = (async () => {
            try {
              const token = await exchange(profile, grant, controller.signal, allowDestination, snapshot.settings.tlsExtraCaCerts);
              if (controller.signal.aborted || closed || entries.get(name) !== entry || entry.flight !== current ||
                revisionAt(await waitFor(store.read(), controller.signal), name) !== revision) return "credential_unusable";
              if (controller.signal.aborted || entry.flight !== current) return "credential_unusable";
              if (!token || ((interactive || token.expiresAt !== undefined) && !usable(token, interactive))) return "token_acquisition_failed";
              if (interactive) {
                token.refreshToken ??= refreshToken;
                token.literals.push(refreshToken, formComponent(refreshToken));
                token.signInLiterals = previous.signInLiterals;
              }
              if (interactive || token.expiresAt !== undefined) entry.token = token;
              return token;
            } catch { return controller.signal.aborted ? "credential_unusable" : "token_acquisition_failed"; }
            finally {
              current.done = true;
              if (entry.flight === current) entry.flight = undefined;
            }
          })();
        }
        let token;
        flight.count++;
        try { token = await waitFor(flight.promise, signal); }
        finally {
          if (--flight.count === 0 && !flight.done) {
            if (entry.flight === flight) entry.flight = undefined;
            flight.controller.abort();
          }
        }
        if (expired()) return "timeout";
        hostSignal.throwIfAborted();
        if (closed || entries.get(name) !== entry) return "credential_unusable";
        if (typeof token === "string") return token;
        if (authorizationExpiry(token, interactive) <= performance.now()) return "token_acquisition_failed";
        // One active waiter can use an undated token. The others still need
        // their own token; they have not yet made a resource request.
        if (token.expiresAt === undefined && token.used) continue;
        return authorization(token, deadline, interactive);
      }
    } catch {
      hostSignal.throwIfAborted();
      return expired() ? "timeout" : "token_acquisition_failed";
    } finally { clearTimeout(timer); }
  }

  return { acquire, beginSignIn, prune,
    credentialLiterals() {
      return [...entries.values()].flatMap(({ token }) => token ? [...token.literals, ...(token.signInLiterals ?? [])] : []);
    },
    status(name, revision) {
      const entry = entries.get(name);
      if (entry?.revision !== revision || !entry) return "signed-out";
      if (entry.attempt) return "pending";
      return usable(entry.token, true) || entry.token?.refreshToken ? "signed-in" : "signed-out";
    },
    cancelSignIn(name, revision) {
      const entry = entries.get(name);
      if (entry && entry.revision === revision) cancelAttempt(entry);
    },
    signOut(name, revision) {
      const entry = entries.get(name);
      if (entry && entry.revision === revision) drop(name, entry);
    },
    close() {
      closed = true;
      for (const [name, entry] of entries) drop(name, entry);
    },
  };
}

function authorization(token, deadline, interactive) {
  if (token.expiresAt === undefined) token.used = true;
  const { value, literals } = token;
  return { value, literals: [...literals, ...(token.signInLiterals ?? [])], deadline, expiresAt: authorizationExpiry(token, interactive) };
}