import type { DigestProfile, OAuthProfile, Settings } from "./local-settings.js";
import { isOAuthProfile } from "./local-settings.js";
import { Buffer, escapeHtml, URLSearchParams, utf8Base64 } from "./node-runtime.mjs";
import { oauthCredentialLiterals } from "./oauth-client.mjs";

const marker = "[REDACTED]";
type Range = [start: number, end: number];

// Yield all occurrences, including overlaps. Use native search when there is
// no partial match, and reuse matched prefixes to avoid rescanning long overlaps.
function* occurrences(text: string, literal: string): Generator<Range, void> {
  const first = text.indexOf(literal);
  if (first < 0) return;
  const prefix = new Int32Array(literal.length);
  for (let i = 1, size = 0; i < literal.length; i++) {
    const char = literal.charCodeAt(i);
    while (size && char !== literal.charCodeAt(size)) size = prefix[size - 1]!;
    if (char === literal.charCodeAt(size)) size++;
    prefix[i] = size;
  }
  let next = first + literal.length;
  yield [first, next];
  let size = prefix[literal.length - 1]!;
  while (next < text.length) {
    if (!size) {
      const start = text.indexOf(literal, next);
      if (start < 0) return;
      next = start + literal.length;
    } else {
      const char = text.charCodeAt(next++);
      while (size && char !== literal.charCodeAt(size)) size = prefix[size - 1]!;
      if (char === literal.charCodeAt(size)) size++;
      if (size < literal.length) continue;
    }
    yield [next - literal.length, next];
    size = prefix[literal.length - 1]!;
  }
}

function literalRedaction(values: string[], replacement = marker, preserveLength = false) {
  const literals = [...new Set(values.filter(Boolean))];
  const matches = (text: string) => literals.some((literal) => text.includes(literal));
  return {
    matches,
    redact(text: string): string | null {
      const present = literals.filter((literal) => text.includes(literal));
      if (present.length === 0) return text;
      if (matches(replacement)) return null;
      const cursors = present.map((literal) => {
        const iterator = occurrences(text, literal);
        return { iterator, range: iterator.next().value };
      });
      let offset = 0;
      let pending: Range | undefined;
      const chunks: string[] = [];
      let batch: string[] = [];
      function replace([start, end]: Range) {
        batch.push(text.slice(offset, start), preserveLength ? replacement.repeat(end - start) : replacement);
        offset = end;
        if (batch.length >= 1024) {
          chunks.push(batch.join(""));
          batch = [];
        }
      }
      while (true) {
        let first: (typeof cursors)[number] | undefined;
        for (const cursor of cursors) {
          if (cursor.range && (!first?.range || cursor.range[0] < first.range[0])) first = cursor;
        }
        if (!first?.range) break;
        const range = first.range;
        first.range = first.iterator.next().value;
        if (pending && range[0] < pending[1]) {
          pending[1] = Math.max(pending[1], range[1]);
        } else {
          if (pending) replace(pending);
          pending = range;
        }
      }
      if (pending) replace(pending);
      chunks.push(batch.join(""), text.slice(offset));
      const redacted = chunks.join("");
      // A replacement can create a new match at its boundary with other text.
      return matches(redacted) ? null : redacted;
    },
  };
}

export type CredentialRedaction = ReturnType<typeof literalRedaction>;

export function managedCredential(profile: Exclude<Settings["credentials"][string], OAuthProfile | DigestProfile | { mode: "none" }>) {
  if (profile.mode === "apiKey") {
    return { name: profile.headerName, value: profile.key };
  }
  if (profile.mode === "bearer") {
    return { name: "Authorization", value: `Bearer ${profile.token}` };
  }
  return { name: "Authorization", value: `Basic ${utf8Base64(`${profile.username}:${profile.password}`)}` };
}

function savedLiterals(credentials: Settings["credentials"], extra: string[]) {
  const literals = [...extra];
  for (const profile of Object.values(credentials)) {
    if (profile.mode === "none") continue;
    if (isOAuthProfile(profile)) {
      literals.push(...oauthCredentialLiterals(profile));
      continue;
    }
    if (profile.mode === "digest") {
      literals.push(profile.username, profile.username.normalize("NFC"), profile.password, profile.password.normalize("NFC"));
      continue;
    }
    const { value } = managedCredential(profile);
    if (profile.mode === "basic") {
      literals.push(profile.username, profile.password, `${profile.username}:${profile.password}`, value.slice("Basic ".length));
    } else if (profile.mode === "bearer") {
      literals.push(profile.token);
    }
    literals.push(value);
  }
  return literals.flatMap((text) => [text, escapeHtml(text), JSON.stringify(text).slice(1, -1)]);
}

export function credentialRedaction(credentials: Settings["credentials"], extra: string[] = []): CredentialRedaction | undefined {
  const literals = savedLiterals(credentials, extra);
  return literals.length ? literalRedaction(literals) : undefined;
}

export function historyRedaction(credentials: Settings["credentials"], extra: string[]) {
  const literals = savedLiterals(credentials, extra).flatMap((text) => {
    const form = new URLSearchParams([["", text]]).toString().slice(1);
    let encoded = form.replace(/\+/g, "%20");
    try { encoded = encodeURIComponent(text); } catch { /* Use the form encoder for unmatched surrogates. */ }
    const lowercase = (value: string) => value.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
    return [text, form, lowercase(form), encoded, lowercase(encoded)];
  });
  const legacy = (text: string) => /^[\u0000-\u00ff]*$/u.test(text) ? [text] : [];
  const utf8 = (text: string) => Buffer.from(text).toString("latin1");
  const headerLiterals = literals.flatMap((text) => [text, utf8(text)]);
  const normal = literalRedaction(headerLiterals);
  const fallback = literalRedaction(headerLiterals, "\u0000", true);
  const binary = literalRedaction(literals.flatMap((text) => {
    const utf16 = Buffer.from(text, "utf16le");
    return [utf8(text), ...legacy(text), utf16.toString("latin1"), utf16.swap16().toString("latin1")];
  }), "\u0100", true); // Outside the Latin-1 input alphabet; encoded as zero bytes after masking.
  const bytes = (value: Uint8Array) => Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return {
    matchesBody: (value: Uint8Array) => literals.length > 0 && binary.matches(bytes(value).toString("latin1")),
    text: (value: string) => normal.redact(value) ?? fallback.redact(value)!,
    body: (value: Uint8Array) => {
      if (!literals.length) return bytes(value).toString("base64");
      const raw = bytes(value).toString("latin1");
      return Buffer.from(binary.redact(raw)!, "latin1").toString("base64");
    },
  };
}