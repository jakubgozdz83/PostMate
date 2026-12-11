import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import { connect as connectTls } from "node:tls";
import { transportFailure } from "./http-failure.mjs";
import { socketHostname, waitForSignal } from "./node-runtime.mjs";
import { contentDecoders, decodePartial, textDecoder } from "./read-encoding.mjs";
import { caForConnection } from "./tls-settings.mjs";

function startRequest(url, headers, signal, wire, socket, capture) {
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const { promise, resolve, reject } = Promise.withResolvers();
  let upload;
  const target = wire && { method: wire.method, path: wire.path };
  const request = send(url, { createConnection: () => socket, headers, signal, ...target }, (response) => {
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
  let flushed = 0;
  if (body?.length) {
    let offset = 0;
    upload = () => {
      if (request.destroyed) return;
      // Bound the queued writes so an early response can stop a stalled upload.
      while (offset < body.length) {
        const end = Math.min(offset + 64 * 1024, body.length);
        const chunk = body.subarray(offset, end);
        offset = end;
        if (!request.write(chunk, capture ? (error) => { if (!error) flushed = end; } : undefined)) {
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
  return { request, response: promise, flushed: () => request.writableFinished ? body?.length ?? 0 : flushed };
}

/** @typedef {{request: {method: string, url: string, headers: [string, string][] | null, body: Uint8Array | null, bodyComplete: boolean},
 * response: {status: number | null, headers: [string, string][], body: Uint8Array | null, bodyComplete: boolean,
 * encodedBody?: Uint8Array, encodedComplete: boolean, contentDecoded: boolean} | null,
 * failure: ReadFailure | "cancelled" | null}} CapturedExchange */

function rawRequestHeaders(request) {
  if (!request?.headersSent) return null;
  return request.getRawHeaderNames().flatMap((name) => [].concat(request.getHeader(name)).map((value) => [name, String(value)]));
}

function rawResponseHeaders(response) {
  const headers = [];
  for (let i = 0; i < response.rawHeaders.length; i += 2) headers.push([response.rawHeaders[i], response.rawHeaders[i + 1]]);
  return headers;
}

function firstFieldValues(rawHeaders) {
  const values = new Map();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index].toLowerCase();
    if (!values.has(name)) values.set(name, rawHeaders[index + 1]);
  }
  return values;
}

function matchingHeaderNames(rawHeaders, matchesCredential) {
  const omitted = new Set();
  if (matchesCredential) {
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const original = rawHeaders[i];
      const originalMatches = matchesCredential(original);
      const name = original.toLowerCase();
      if (originalMatches || matchesCredential(name)) omitted.add(name);
    }
  }
  return omitted;
}

function responseHeaders(response, firstValues, omitted) {
  const values = [];
  for (const [name, first] of firstValues) {
    if (omitted.has(name)) continue;
    values.push([name, name !== "content-type" && name !== "location" &&
      Object.hasOwn(response.headers, name) && typeof response.headers[name] === "string"
      ? response.headers[name] : first]);
  }
  return values;
}

function hasNoBody(code, response) {
  return code < 200 || code === 204 || code === 205 || code === 304 ||
    /^0+$/.test(response.headers["content-length"] ?? "");
}

/** @typedef {ReturnType<typeof transportFailure>["kind"] | "tls_ca_file_invalid" | "timeout" | "body_limit_exceeded" | "unsupported_content_encoding" | "unsupported_charset" | "invalid_utf8" | "invalid_body_encoding" | "endpoint_not_allowed" | "token_acquisition_failed" | "digest_challenge_required"} ReadFailure */

/**
 * @param {string} endpoint
 * @param {import("./read-config.js").ReadOptions} options
 * @param {AbortSignal} hostSignal
 * @param {{method: string, path: string, body?: Uint8Array}} wire
 * @param {(address: string, port: number, signal: AbortSignal) => Promise<boolean>} allowDestination
 * @param {{matchesCredential?: (text: string) => boolean, verifyTls?: boolean, requireHttps?: boolean, extraCaPath?: string,
 * expiresAt?: number, authorizedUntil?: number, maxWireBodyBytes?: number,
 * onExchange?: (exchange: CapturedExchange) => void,
 * beforeRequest?: (signal: AbortSignal) => Promise<boolean>, onHeaders?: (response: import('node:http').IncomingMessage) => boolean | void}} [policy]
 * @returns {Promise<{code: number | null, headerValues: [string, string][] | null, body: string | null, responseTimeMs: number, failure: ReadFailure | null, causeCode?: string}>}
 */
export async function readHttp(endpoint, options, hostSignal, wire, allowDestination, policy = {}) {
  const { matchesCredential, verifyTls = true, requireHttps = false, onExchange } = policy;
  hostSignal.throwIfAborted();
  const url = new URL(endpoint);
  const deadline = new AbortController();
  const signal = AbortSignal.any([hostSignal, deadline.signal]);
  const start = performance.now();
  const expiresAt = policy.expiresAt ?? start + options.timeoutMs;
  const timer = setTimeout(() => deadline.abort(), Math.max(0, expiresAt - start));

  let exchange;
  let socket;
  let tlsSocket;
  let response;
  let code = null;
  let headerValues = null;
  const chunks = [];
  let length = 0;
  const encodedChunks = [];
  let encodedLength = 0;
  let encodedComplete = false;
  let encodedTruncated = false;
  let contentDecoded = false;
  let exceeded = false;
  let decoder;
  let bodyComplete = false;
  let outcome = null;
  // The catch below reads the last phase reached, including when an await rejects.
  /** @type {Parameters<typeof transportFailure>[0]} */
  let phase = "connect";

  function checkDeadline() {
    if (performance.now() >= expiresAt) deadline.abort();
    signal.throwIfAborted();
  }

  /**
   * @param {ReadFailure | null} failure
   * @param {string | null} body
   * @param {number} stopped
   * @param {string} [causeCode]
   */
  function finish(failure, body = null, stopped = performance.now(), causeCode) {
    outcome = failure;
    // The SDK suppresses responses (including errors) for an aborted MCP request.
    hostSignal.throwIfAborted();
    return { code, headerValues, body, responseTimeMs: stopped - start, failure, causeCode };
  }

  try {
    checkDeadline();
    const host = socketHostname(url);
    const secure = url.protocol === "https:";
    if (requireHttps && !secure) return finish("connection_failed");
    const port = Number(url.port || (secure ? 443 : 80));
    socket = connect({ host, port, signal });
    // The socket can fail while checking local state, before ClientRequest owns it.
    socket.on("error", () => {});
    await once(socket, "connect", { signal });
    const address = socket.remoteAddress;
    const actualPort = socket.remotePort;
    if (!address || !actualPort || !await allowDestination(address, actualPort, signal)) {
      return finish("endpoint_not_allowed");
    }
    checkDeadline();
    if (socket.destroyed) return finish("connection_failed");
    if (secure) {
      // noinspection JSUnusedAssignment
      phase = "tls";
      const ca = policy.extraCaPath === undefined ? undefined : await waitForSignal(caForConnection(policy.extraCaPath), signal);
      checkDeadline();
      if (!ca && policy.extraCaPath !== undefined) return finish("tls_ca_file_invalid");
      tlsSocket = connectTls({ socket, host, ca, rejectUnauthorized: verifyTls, ...(isIP(host) === 0 && { servername: host }) });
      tlsSocket.on("error", () => {});
      await once(tlsSocket, "secureConnect", { signal });
      checkDeadline();
    }
    if (policy.authorizedUntil !== undefined && performance.now() >= policy.authorizedUntil) {
      return finish("token_acquisition_failed");
    }
    if (policy.beforeRequest) {
      const allowed = await policy.beforeRequest(signal);
      checkDeadline();
      if (!allowed) return finish("digest_challenge_required");
    }
    // noinspection JSUnusedAssignment
    phase = "exchange";
    exchange = startRequest(url, options.headers, signal, wire, tlsSocket ?? socket, !!onExchange);
    response = await exchange.response;
    // noinspection JSUnusedAssignment
    phase = "read";
    hostSignal.throwIfAborted();
    if (policy.onHeaders?.(response)) {
      // A consumed challenge is not the final API response, even if the deadline has elapsed.
      checkDeadline();
      return finish(null);
    }
    const omitted = matchingHeaderNames(response.rawHeaders, matchesCredential);
    const firstValues = firstFieldValues(response.rawHeaders);

    code = response.statusCode;
    headerValues = responseHeaders(response, firstValues, omitted);
    if (wire?.method === "HEAD" || hasNoBody(code, response)) {
      bodyComplete = true;
      checkDeadline();
      return finish(null, "");
    }

    // Validate both declarations before reading or checking the elapsed time
    // again; a final header error takes precedence over our own deadline.
    const factories = contentDecoders(response.headers["content-encoding"]);
    if (!factories) return finish("unsupported_content_encoding");
    decoder = textDecoder(firstValues.get("content-type"));
    if (!decoder) return finish("unsupported_charset");
    checkDeadline();

    contentDecoded = factories.length > 0;
    const captureStages = onExchange && contentDecoded ? [async function* (source) {
      for await (const chunk of source) {
        const remaining = options.maxResponseBodyBytes - encodedLength;
        if (remaining > 0) {
          encodedChunks.push(chunk.subarray(0, remaining));
          encodedLength += Math.min(remaining, chunk.length);
        }
        if (chunk.length > remaining) encodedTruncated = true;
        yield chunk;
      }
      encodedComplete = !encodedTruncated;
    }] : [];
    const wireStages = policy.maxWireBodyBytes === undefined ? [] : [async function* (source) {
      let bytes = 0;
      for await (const chunk of source) {
        checkDeadline();
        bytes += chunk.length;
        if (bytes > policy.maxWireBodyBytes) {
          exceeded = true;
          throw new Error("Wire body limit exceeded");
        }
        yield chunk;
      }
    }];
    await pipeline(response, ...wireStages, ...captureStages, ...factories.map((factory) => factory()), async (source) => {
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
    bodyComplete = true;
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
  } catch (error) {
    hostSignal.throwIfAborted();
    const stopped = performance.now();
    const timedOut = deadline.signal.aborted || stopped >= expiresAt;
    const diagnostic = exceeded ? { kind: "body_limit_exceeded" } : timedOut ? { kind: "timeout" } : transportFailure(phase, error);
    const body = !matchesCredential && decoder && length > 0
      ? decodePartial(Buffer.concat(chunks, length), decoder.encoding) : null;
    return finish(diagnostic.kind, body, stopped, diagnostic.causeCode);
  } finally {
    clearTimeout(timer);
    response?.destroy();
    exchange?.request.destroy();
    tlsSocket?.destroy();
    socket?.destroy();
    if (onExchange && wire) {
      const headers = rawRequestHeaders(exchange?.request);
      const flushed = exchange?.flushed() ?? 0;
      const expected = wire.body?.byteLength ?? 0;
      const requestComplete = headers !== null && flushed === expected;
      onExchange({
        request: { method: wire.method, url: url.origin + wire.path, headers, bodyComplete: requestComplete,
          body: flushed || requestComplete ? wire.body?.subarray(0, flushed) ?? Buffer.alloc(0) : null },
        response: response ? { status: response.statusCode ?? null, headers: rawResponseHeaders(response), bodyComplete,
          body: length || bodyComplete ? Buffer.concat(chunks, length) : null,
          ...(encodedLength && { encodedBody: Buffer.concat(encodedChunks, encodedLength) }), encodedComplete, contentDecoded } : null,
        failure: hostSignal.aborted ? "cancelled" : outcome,
      });
    }
  }
}
