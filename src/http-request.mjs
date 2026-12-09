import { Buffer, constants as bufferLimits } from "node:buffer";
import { randomBytes } from "node:crypto";

/** @param {number} limit */
export function httpInputBufferSize(limit) {
  const size = Math.max(10_485_760, 6 * (limit + 1) + 65_536);
  return size <= Math.min(bufferLimits.MAX_LENGTH, bufferLimits.MAX_STRING_LENGTH) ? size : undefined;
}

function utf8(value, limit) {
  return Buffer.byteLength(value, "utf8") <= limit ? Buffer.from(value, "utf8") : undefined;
}

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(value, limit) {
  if (value === "") return Buffer.alloc(0);
  if (value.length % 4 !== 0) return undefined;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const length = (value.length / 4) * 3 - padding;
  if (length > limit) return undefined;
  const firstNonAlphabet = /[^A-Za-z0-9+/]/.exec(value)?.index;
  const dataEnd = value.length - padding;
  if (firstNonAlphabet !== (padding ? dataEnd : undefined)) return undefined;
  // Buffer.from is permissive, including about non-zero unused bits in padded groups.
  const last = base64Alphabet.indexOf(value[dataEnd - 1]);
  if ((padding === 2 && last % 16 !== 0) || (padding === 1 && last % 4 !== 0)) return undefined;
  return Buffer.from(value, "base64");
}

function form(pairs) {
  return new URLSearchParams(pairs).toString();
}

function requestTarget(endpoint, pairs) {
  const delimiter = endpoint.indexOf("?");
  const query = delimiter < 0 ? "" : endpoint.slice(delimiter);
  // URL.search cannot distinguish a dangling '?' from an absent query.
  const target = new URL(endpoint).pathname + query;
  if (!pairs?.length) return target;
  const separator = delimiter < 0 ? "?" : query === "?" || query.endsWith("&") ? "" : "&";
  return target + separator + form(pairs);
}

function newBoundary() {
  return `postmate-${randomBytes(18).toString("hex")}`;
}

function multipart(parts, limit) {
  let boundary = newBoundary();
  let length = boundary.length + 6; // --boundary--\r\n
  const encoded = [];
  for (const part of parts) {
    const file = part.type === "file";
    const filename = file ? `; filename="${part.filename}"` : "";
    const type = file ? part.contentType ?? "application/octet-stream" : "text/plain; charset=utf-8";
    const headers = `Content-Disposition: form-data; name="${part.name}"${filename}\r\nContent-Type: ${type}\r\n\r\n`;
    length += boundary.length + 6 + Buffer.byteLength(headers); // --boundary\r\n, headers, trailing \r\n
    if (length > limit) return undefined;
    const bytes = file ? base64(part.data, limit - length) : utf8(part.value, limit - length);
    if (!bytes) return undefined;
    length += bytes.length;
    encoded.push({ headers, bytes });
  }
  // Regenerated boundaries have the same byte length for the limit calculation above.
  while (encoded.some(({ headers, bytes }) => headers.includes(boundary) || bytes.includes(boundary))) {
    boundary = newBoundary();
  }
  const chunks = [];
  for (const { headers, bytes } of encoded) chunks.push(Buffer.from(`--${boundary}\r\n${headers}`), bytes, Buffer.from("\r\n"));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { bytes: Buffer.concat(chunks, length), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * @param {NonNullable<import("./http-request-config.js").HttpRequestArguments["body"]>} body
 * @param {number} limit
 */
function encodeBody(body, limit) {
  switch (body.type) {
    case "json": return { bytes: utf8(JSON.stringify(body.value), limit), contentType: "application/json" };
    case "urlencoded": return { bytes: utf8(form(body.fields), limit), contentType: "application/x-www-form-urlencoded" };
    case "multipart": return multipart(body.parts, limit);
    case "raw": return body.encoding === "utf8"
      ? { bytes: utf8(body.data, limit), contentType: "text/plain; charset=utf-8" }
      : { bytes: base64(body.data, limit), contentType: "application/octet-stream" };
  }
}

/**
 * @param {string} endpoint
 * @param {import("./http-request-config.js").HttpRequestArguments} args
 * @param {number} limit
 */
export function prepareHttpRequest(endpoint, args, limit) {
  const headers = { ...args.headers };
  let bytes;
  try {
    if (args.body) {
      const customType = Object.keys(headers).some((name) => name.toLowerCase() === "content-type");
      if (customType && args.body.type === "multipart") return undefined;
      const encoded = encodeBody(args.body, limit);
      if (!encoded?.bytes) return undefined;
      ({ bytes } = encoded);
      if (!customType) headers["Content-Type"] = encoded.contentType;
    }
    if (args.supportsBody) headers["Content-Length"] = String(bytes?.length ?? 0);
    return { headers, wire: { method: args.method, path: requestTarget(endpoint, args.query), body: bytes } };
  } catch (error) {
    // Encoding can hit a Node.js string limit even when the serialized input fits.
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}
