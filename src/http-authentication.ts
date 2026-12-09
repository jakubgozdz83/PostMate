import type { Settings } from "./local-settings.js";
import { utf8Base64 } from "./node-runtime.mjs";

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
      if (!matches(text)) return text;
      if (matches(marker)) return null;
      const cursors = literals.map((literal) => {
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

export function managedCredential(profile: Settings["credentials"][string]) {
  if (profile.mode === "apiKey") {
    return { name: profile.headerName, value: profile.key, redaction: literalRedaction([profile.key]) };
  }
  if (profile.mode === "bearer") {
    const value = `Bearer ${profile.token}`;
    return { name: "Authorization", value, redaction: literalRedaction([profile.token, value]) };
  }
  const pair = `${profile.username}:${profile.password}`;
  const payload = utf8Base64(pair);
  const value = `Basic ${payload}`;
  return { name: "Authorization", value, redaction: literalRedaction([profile.username, profile.password, pair, payload, value]) };
}