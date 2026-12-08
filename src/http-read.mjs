import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";
import { contentDecoders, decodePartial, textDecoder } from "./read-encoding.mjs";

function startRequest(url, headers, signal, wire) {
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const { promise, resolve, reject } = Promise.withResolvers();
  let upload;
  const target = wire && { method: wire.method, path: wire.path };
  const request = send(url, { agent: false, headers, signal, ...target }, (response) => {
    // Stop queuing upload bytes at final headers, but leave the socket open for the response.
    if (upload) request.off("drain", upload);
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

  const body = wire?.body;
  if (body?.length) {
    let offset = 0;
    upload = () => {
      if (request.destroyed) return;
      // Bound the queued writes so an early response can stop a stalled upload.
      while (offset < body.length) {
        const end = Math.min(offset + 64 * 1024, body.length);
        const chunk = body.subarray(offset, end);
        offset = end;
        if (!request.write(chunk)) {
          request.once("drain", upload);
          return;
        }
      }
      request.end();
    };
    upload();
  } else {
    request.end();
  }
  return { request, response: promise };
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

/** @typedef {"timeout" | "body_limit_exceeded" | "network_error" | "unsupported_charset" | "invalid_utf8" | "invalid_body_encoding"} ReadFailure */

/**
 * @param {string} endpoint
 * @param {import("./read-config.js").ReadOptions} options
 * @param {AbortSignal} hostSignal
 * @param {{method: string, path: string, body?: Uint8Array}} [wire]
 * @returns {Promise<{code: number | null, headerValues: [string, string][] | null, body: string | null, responseTimeMs: number, failure: ReadFailure | null}>}
 */
export async function readHttp(endpoint, options, hostSignal, wire) {
  hostSignal.throwIfAborted();
  const url = new URL(endpoint);
  const deadline = new AbortController();
  const signal = AbortSignal.any([hostSignal, deadline.signal]);
  const start = performance.now();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs);

  let exchange;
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
    signal.throwIfAborted();
    exchange = startRequest(url, options.headers, signal, wire);
    response = await exchange.response;
    hostSignal.throwIfAborted();
    const firstValues = firstFieldValues(response.rawHeaders);

    code = response.statusCode;
    headerValues = responseHeaders(response, firstValues);
    if (wire?.method === "HEAD" || hasNoBody(code, response)) {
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
    exchange?.request.destroy();
  }
}
