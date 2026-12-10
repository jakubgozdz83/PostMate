import type { DigestProfile, OAuthProfile, Settings } from "./local-settings.js";
import { isOAuthProfile } from "./local-settings.js";
import { escapeHtml, utf8Base64 } from "./node-runtime.mjs";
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

function literalRedaction(values: string[]) {
  const literals = [...new Set(values)];
  const matches = (text: string) => literals.some((literal) => text.includes(literal));
  return {
    matches,
    redact(text: string): string | null {
      const present = literals.filter((literal) => text.includes(literal));
      if (present.length === 0) return text;
      if (matches(marker)) return null;
      const cursors = present.map((literal) => {
        const iterator = occurrences(text, literal);
        return { iterator, range: iterator.next().value };
      });
      let offset = 0;
      let pending: Range | undefined;
      const chunks: string[] = [];
      let batch: string[] = [];
      function replace([start, end]: Range) {
        batch.push(text.slice(offset, start), marker);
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

export function managedCredential(profile: Exclude<Settings["credentials"][string], OAuthProfile | DigestProfile>) {
  if (profile.mode === "apiKey") {
    return { name: profile.headerName, value: profile.key };
  }
  if (profile.mode === "bearer") {
    return { name: "Authorization", value: `Bearer ${profile.token}` };
  }
  return { name: "Authorization", value: `Basic ${utf8Base64(`${profile.username}:${profile.password}`)}` };
}

export function credentialRedaction(credentials: Settings["credentials"], extra: string[] = []): CredentialRedaction | undefined {
  const literals = [...extra];
  for (const profile of Object.values(credentials)) {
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
  if (literals.length === 0 && Object.keys(credentials).length === 0) return undefined;
  return literalRedaction(literals.flatMap((text) => [text, escapeHtml(text), JSON.stringify(text).slice(1, -1)]));
}