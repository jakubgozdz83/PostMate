import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { pipeline } from "node:stream/promises";
import { contentDecoders, decodePartial, textDecoder } from "./read-encoding.mjs";

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

function getResponse(url, signal) {
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    const request = get(url, { agent: false, signal }, (response) => {
      // Abort can arrive after headers but before the body pipeline is installed.
      response.on("error", () => {});
      resolve(response);
    });
    request.once("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response);
    });
    request.once("error", reject);
    request.once("close", () => reject(new Error("HTTP request closed")));
  });
}

function firstFieldValues(rawHeaders) {
  const values = new Map();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index].toLowerCase();
    if (!values.has(name)) values.set(name, rawHeaders[index + 1]);
  }
  return values;
}

function responseHeaders(response, firstValues) {
  return Array.from(firstValues, ([name, first]) => [name,
    name !== "content-type" && name !== "location" &&
      Object.hasOwn(response.headers, name) && typeof response.headers[name] === "string"
      ? response.headers[name] : first,
  ]);
}

function hasNoBody(code, response) {
  return code < 200 || code === 204 || code === 205 || code === 304 ||
    /^0+$/.test(response.headers["content-length"] ?? "");
}

function redirectTarget(location, current, origin) {
  if (!location.trim()) return null;
  const target = URL.parse(location, current);
  // A blob URL can report the same origin as an HTTP URL without using HTTP.
  if (!target || (target.protocol !== "http:" && target.protocol !== "https:") ||
      target.origin !== origin || target.username || target.password ||
      // The URL parser strips an empty userinfo component such as //@host.
      /^(?:https?:)?[/\\]{2,}[^/\\?#]*@/i.test(location.trim().replace(/[\t\r\n]/g, ""))) return null;
  return target;
}

/** @typedef {"timeout" | "body_limit_exceeded" | "network_error" | "redirect_blocked" | "redirect_limit_exceeded" | "unsupported_charset" | "invalid_utf8" | "invalid_body_encoding"} ReadFailure */

/**
 * @param {string} endpoint
 * @param {import("./read-config.js").ReadOptions} options
 * @param {number} maxRedirects
 * @param {AbortSignal} hostSignal
 * @returns {Promise<{code: number | null, headerValues: [string, string][] | null, body: string | null, responseTimeMs: number, failure: ReadFailure | null}>}
 */
export async function readHttp(endpoint, options, maxRedirects, hostSignal) {
  hostSignal.throwIfAborted();
  let url = new URL(endpoint);
  const origin = url.origin;
  const deadline = new AbortController();
  const signal = AbortSignal.any([hostSignal, deadline.signal]);
  const start = performance.now();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs);

  let response;
  let code = null;
  let headerValues = null;
  const chunks = [];
  let length = 0;
  let exceeded = false;
  let decoder;

  function checkDeadline() {
    if (performance.now() - start >= options.timeoutMs) deadline.abort();
    signal.throwIfAborted();
  }

  function finish(failure, body = null, stopped = performance.now()) {
    // The SDK suppresses responses (including errors) for an aborted MCP request.
    hostSignal.throwIfAborted();
    return { code, headerValues, body, responseTimeMs: stopped - start, failure };
  }

  try {
    for (let followed = 0; ; followed++) {
      signal.throwIfAborted();
      response = await getResponse(url, signal);
      hostSignal.throwIfAborted();
      const firstValues = firstFieldValues(response.rawHeaders);
      const location = firstValues.get("location");
      if (options.followRedirects && redirectStatuses.has(response.statusCode) && location !== undefined) {
        response.destroy();
        response = undefined;
        checkDeadline();
        const target = redirectTarget(location, url, origin);
        if (!target) return finish("redirect_blocked");
        if (followed >= maxRedirects) return finish("redirect_limit_exceeded");
        url = target;
        continue;
      }

      code = response.statusCode;
      headerValues = responseHeaders(response, firstValues);
      if (hasNoBody(code, response)) {
        checkDeadline();
        return finish(null, "");
      }

      // Validate both declarations before reading or checking the elapsed time
      // again; a final header error takes precedence over our own deadline.
      const factories = contentDecoders(response.headers["content-encoding"]);
      if (!factories) return finish("network_error");
      decoder = textDecoder(firstValues.get("content-type"));
      if (!decoder) return finish("unsupported_charset");
      checkDeadline();

      await pipeline(response, ...factories.map((factory) => factory()), async (source) => {
        for await (const chunk of source) {
          checkDeadline();
          const remaining = options.maxResponseBodyBytes - length;
          if (chunk.length > remaining) {
            if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
            length += remaining;
            exceeded = true;
            throw new Error("Body limit exceeded");
          }
          chunks.push(chunk);
          length += chunk.length;
        }
      }, { signal });
      checkDeadline();
      const stopped = performance.now();
      const bytes = Buffer.concat(chunks, length);
      let body;
      try {
        body = decoder.decode(bytes);
      } catch {
        return finish(decoder.encoding === "utf-8" ? "invalid_utf8" : "invalid_body_encoding", null, stopped);
      }
      return finish(null, body, stopped);
    }
  } catch {
    hostSignal.throwIfAborted();
    const stopped = performance.now();
    const timedOut = deadline.signal.aborted || stopped - start >= options.timeoutMs;
    const failure = exceeded ? "body_limit_exceeded" : timedOut ? "timeout" : "network_error";
    const body = decoder && length > 0 ? decodePartial(Buffer.concat(chunks, length), decoder.encoding) : null;
    return finish(failure, body, stopped);
  } finally {
    clearTimeout(timer);
    response?.destroy();
  }
}
