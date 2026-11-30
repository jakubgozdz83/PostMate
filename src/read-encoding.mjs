import { TextDecoder } from "node:util";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const token = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const tokenStart = /^[!#$%&'*+.^_`|~0-9a-z-]+/i;
const quotedString = /^"((?:[\t \x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t \x21-\x7e\x80-\xff])*)"$/;
const decoders = new Map([
  ["gzip", createGunzip],
  ["deflate", createInflate],
  ["br", createBrotliDecompress],
]);

function trimOws(value) {
  return value.replace(/^[\t ]+|[\t ]+$/g, "");
}

export function contentDecoders(contentEncoding) {
  if (contentEncoding === undefined) return [];
  const codings = contentEncoding.split(",").map((value) => trimOws(value).toLowerCase());
  if (codings.length === 1 && codings[0] === "identity") return [];
  const factories = codings.map((coding) => decoders.get(coding));
  // Undo every coding in reverse order, or reject the whole declaration.
  return factories.includes(undefined) ? null : factories.reverse();
}

function* parameters(contentType) {
  let start = contentType.indexOf(";") + 1;
  if (!start) return;
  let inQuotes = false;
  for (let index = start; index < contentType.length; index++) {
    const char = contentType[index];
    if (inQuotes && char === "\\") {
      index++;
    } else if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ";" && !inQuotes) {
      yield trimOws(contentType.slice(start, index));
      start = index + 1;
    }
  }
  yield trimOws(contentType.slice(start));
}

function charset(contentType) {
  for (const param of parameters(contentType ?? "")) {
    const name = tokenStart.exec(param)?.[0];
    if (name?.toLowerCase() !== "charset") continue;
    const assignment = trimOws(param.slice(name.length));
    if (!assignment.startsWith("=")) return null;
    const value = trimOws(assignment.slice(1));
    if (token.test(value)) return value;
    return quotedString.exec(value)?.[1].replace(/\\(.)/g, "$1") ?? null;
  }
  return "utf-8";
}

export function textDecoder(contentType) {
  const label = charset(contentType);
  if (label === null) return null;
  try {
    return new TextDecoder(label, { fatal: true });
  } catch {
    return null;
  }
}

export function decodePartial(bytes, encoding) {
  // Do not flush the decoder: an incomplete trailing sequence is not text.
  const decode = (length) => new TextDecoder(encoding, { fatal: true })
    .decode(bytes.subarray(0, length), { stream: true });
  try {
    return decode(bytes.length) || null;
  } catch {
    // There is a malformed sequence before the end. Find the longest prefix
    // that can be streamed without error, preserving decoder state and BOM handling.
    let low = 0;
    let high = bytes.length;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      try {
        decode(mid);
        low = mid;
      } catch {
        high = mid;
      }
    }
    return decode(low) || null;
  }
}
