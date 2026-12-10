import type { DigestProfile } from "./local-settings.js";
import { Buffer, createHash, URL } from "./node-runtime.mjs";

const token = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const parameter = new RegExp(`^(${token})[ \\t]*=[ \\t]*(${token}|"(?:[^"\\\\]|\\\\.)*")$`);
const assignment = new RegExp(`^${token}[ \\t]*=`);
const scheme = new RegExp(`^(${token})(?:[ \\t]+(.+))?$`);
const ows = /^[ \t]+|[ \t]+$/g;
const algorithms = new Map([
  ["MD5", { hash: "md5", strength: 0 }], ["SHA-256", { hash: "sha256", strength: 1 }],
  ["SHA-512-256", { hash: "sha512-256", strength: 2 }],
]);

// Commas inside a quoted value do not end a parameter or start a challenge.
function splitField(field: string) {
  if (/[\x00-\x08\x0a-\x1f\x7f]|[^\x00-\xff]/.test(field)) return [];
  const parts = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < field.length; i++) {
    if (quoted && field[i] === "\\") i++;
    else if (field[i] === '"') quoted = !quoted;
    else if (!quoted && field[i] === ",") {
      parts.push(field.slice(start, i).replace(ows, ""));
      start = i + 1;
    }
  }
  if (quoted) return [];
  parts.push(field.slice(start).replace(ows, ""));
  return parts;
}

function* digestParameters(field: string) {
  let fields: Map<string, string> | undefined;
  for (const part of splitField(field)) {
    if (!part) continue;
    let entry = part;
    if (!assignment.test(part)) {
      if (fields) yield fields;
      const match = scheme.exec(part);
      fields = match?.[1]?.toLowerCase() === "digest" && match[2] ? new Map() : undefined;
      entry = match?.[2] ?? "";
    }
    if (!fields) continue;
    const match = parameter.exec(entry);
    const name = match?.[1]?.toLowerCase();
    const value = match?.[2];
    if (!name || value === undefined || fields.has(name)) fields = undefined;
    else fields.set(name, value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value);
  }
  if (fields) yield fields;
}

type Space = { target: string; prefix: boolean };
export function coversDigestTarget(spaces: Space[], target: string) {
  const path = target.split("?", 1)[0]!;
  return spaces.some((space) => space.prefix
    ? path === space.target || path.startsWith(space.target.endsWith("/") ? space.target : `${space.target}/`)
    : target === space.target);
}

function protectionSpace(domain: string | undefined, origin: string, target: string): Space[] {
  // Without an approved domain, only the exact URI that was read can be used for writes.
  if (!domain) return [{ target, prefix: false }];
  const spaces: Space[] = [];
  for (const item of domain.split(/ +/).filter(Boolean)) {
    if (!/^[!-~]+$/.test(item) || /[\\#]/.test(item)) continue;
    const url = URL.parse(item, origin);
    if (!url || url.origin !== origin || url.username || url.password) continue;
    const absolute = /^https:\/\/[^/?]+(\/[^#]*)?$/i.exec(item);
    const path = item.startsWith("/") && !item.startsWith("//") ? item : absolute && (absolute[1] ?? "/");
    if (path && path === url.pathname + url.search) spaces.push({ target: path, prefix: !path.includes("?") });
  }
  return spaces;
}

export type DigestChallenge = {
  algorithm: string; hash: string; realm: string; nonce: string; opaque?: string;
  qop: "auth" | "auth-int"; strength: number; userhash: boolean; utf8: boolean; stale: boolean; spaces: Space[];
};

export function selectDigestChallenge(headers: string[], origin: string, target: string, allowMd5: boolean) {
  if (headers.reduce((size, value) => size + value.length, 0) > 16_384) return undefined;
  let selected: DigestChallenge | undefined;
  for (const header of headers) for (const fields of digestParameters(header)) {
    const realm = fields.get("realm");
    const nonce = fields.get("nonce");
    const opaque = fields.get("opaque");
    const algorithm = (fields.get("algorithm") ?? "MD5").toUpperCase().replace(/-SESS$/, "-sess");
    const base = algorithms.get(algorithm.replace(/-sess$/, ""));
    const qops = fields.get("qop")?.split(",").map((part) => part.replace(ows, "").toLowerCase());
    const qop = qops?.includes("auth-int") ? "auth-int" : qops?.includes("auth") ? "auth" : undefined;
    const charset = fields.get("charset")?.toLowerCase();
    const userhash = fields.get("userhash")?.toLowerCase() ?? "false";
    const stale = fields.get("stale")?.toLowerCase() ?? "false";
    if (realm === undefined || !nonce || !base || (!allowMd5 && base.strength === 0) || !qop ||
      (charset !== undefined && charset !== "utf-8") || !["true", "false"].includes(userhash) || !["true", "false"].includes(stale) ||
      !/^[\x20-\x7e\x80-\xff]*$/.test(realm) || !/^[\x20-\x7e]+$/.test(nonce) || !/^[\x20-\x7e\x80-\xff]*$/.test(opaque ?? "")) continue;
    const strength = base.strength * 4 + (algorithm.endsWith("-sess") ? 2 : 0) + (qop === "auth-int" ? 1 : 0);
    if (selected && strength <= selected.strength) continue;
    const spaces = protectionSpace(fields.get("domain"), origin, target);
    if (coversDigestTarget(spaces, target)) selected = { algorithm, hash: base.hash, strength, realm, nonce, qop, spaces,
      userhash: userhash === "true", utf8: charset === "utf-8", stale: stale === "true", ...(opaque !== undefined && { opaque }) };
  }
  return selected;
}

const quote = (value: string) => '"' + value.replace(/["\\]/g, "\\$&") + '"';

export function digestAuthorization(profile: Pick<DigestProfile, "username" | "password">, challenge: DigestChallenge,
  wire: { method: string; path: string; body?: Uint8Array | undefined }, cnonce: string, count: number) {
  try {
    const { realm, hash, algorithm, nonce, qop, opaque, userhash, utf8 } = challenge;
    const username = utf8 ? profile.username.normalize("NFC") : profile.username;
    const password = utf8 ? profile.password.normalize("NFC") : profile.password;
    const realmBytes = Buffer.from(realm, "latin1"); // Node preserves the raw HTTP field bytes this way.
    const h = (data: string | Uint8Array) => createHash(hash).update(data).digest("hex");
    const userRealm = Buffer.concat([Buffer.from(`${username}:`), realmBytes]);
    let a1 = h(Buffer.concat([userRealm, Buffer.from(`:${password}`)]));
    if (algorithm.endsWith("-sess")) a1 = h(`${a1}:${nonce}:${cnonce}`);
    const entity = qop === "auth-int" ? `:${h(wire.body ?? "")}` : "";
    const nc = count.toString(16).padStart(8, "0");
    const response = h(`${a1}:${nonce}:${nc}:${cnonce}:${qop}:${h(`${wire.method}:${wire.path}${entity}`)}`);
    const shownUser = userhash ? h(userRealm) : /[^\x20-\x7e]/.test(username)
      ? encodeURIComponent(username).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`) : username;
    const userField = userhash || shownUser === username ? `username=${quote(shownUser)}` : `username*=UTF-8''${shownUser}`;
    const value = `Digest ${userField}, realm=${quote(realm)}, nonce=${quote(nonce)}, uri=${quote(wire.path)}, ` +
      `algorithm=${algorithm}, response=${quote(response)}, qop=${qop}, nc=${nc}, cnonce=${quote(cnonce)}` +
      (opaque === undefined ? "" : `, opaque=${quote(opaque)}`) + (userhash ? ", userhash=true" : "");
    if (value.length <= 16_384) return { value, literals: [value, response, cnonce, shownUser, quote(shownUser).slice(1, -1)] };
  } catch { /* Unsupported crypto or malformed credential encoding: never send a partial signature. */ }
}