import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { loopbackCallbackTarget } from "./node-runtime.mjs";

const maxQuery = 8_192;
const safeHeaders = {
  "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff", Connection: "close",
};

function page(res, status, message) {
  if (res.destroyed) return;
  res.writeHead(status, safeHeaders).end(`<!doctype html><meta charset="utf-8"><title>PostMate authorization</title><p>${message}</p>`);
}

function callbackResult(raw, state) {
  if (!raw || raw.length > maxQuery) return;
  // URLSearchParams alone silently repairs bad percent escapes or UTF-8.
  try { decodeURIComponent(raw); } catch { return; }
  const query = new URLSearchParams(raw);
  if (new Set(query.keys()).size !== query.size) return;
  const received = Buffer.from(query.get("state") ?? "");
  if (received.length !== state.length || !timingSafeEqual(received, state)) return;
  const code = query.get("code");
  const error = query.get("error");
  const printable = /^[\x20-\x7e]+$/;
  if (code !== null && error === null && !query.has("error_description") && !query.has("error_uri") && printable.test(code)) return { code };
  if (error !== null && code === null && printable.test(error)) return {};
}

// Bind before the browser redirect. Once a valid reply is consumed, stop
// accepting connections but let that one browser response finish its exchange.
export function listenForOAuthCallback(callbackUrl, state, signal, deadline, complete) {
  const target = loopbackCallbackTarget(callbackUrl);
  if (!target || signal.aborted) return Promise.resolve(false);
  const ready = Promise.withResolvers();
  const expectedState = Buffer.from(state);
  let consumed = false;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000,
    maxHeaderSize: 16 * 1024 }, (req, res) => {
    const at = req.url?.indexOf("?") ?? -1;
    const path = at < 0 ? req.url : req.url.slice(0, at);
    const hosts = req.headersDistinct.host;
    if (consumed || signal.aborted || performance.now() >= deadline || req.method !== "GET" ||
      hosts?.length !== 1 || hosts[0] !== target.host || path !== target.path ||
      req.headers["transfer-encoding"] !== undefined || (req.headers["content-length"] ?? "0") !== "0") {
      return page(res, 400, "This callback does not match an active PostMate sign-in.");
    }
    const result = at >= 0 && callbackResult(req.url.slice(at + 1), expectedState);
    if (!result) return page(res, 400, "This callback does not match an active PostMate sign-in.");
    consumed = true;
    server.close();
    server.closeIdleConnections();
    void Promise.resolve().then(() => complete(result.code)).then(
      (ok) => ok ? page(res, 200, "Signed in. Return to PostMate to continue.")
        : page(res, 400, "Sign-in did not complete. Return to PostMate to try again."),
      () => page(res, 400, "Sign-in did not complete. Return to PostMate to try again."),
    );
  });
  function stop() {
    signal.removeEventListener("abort", stop);
    ready.resolve(false);
    server.close();
    server.closeAllConnections();
  }
  server.on("clientError", (_error, socket) => socket.end(
    "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Length: 0\r\n\r\n"));
  server.on("checkContinue", (_req, res) => page(res, 417, "Invalid callback."));
  server.on("checkExpectation", (_req, res) => page(res, 417, "Invalid callback."));
  server.on("error", stop);
  server.once("close", () => signal.removeEventListener("abort", stop));
  signal.addEventListener("abort", stop, { once: true });
  server.listen({ host: target.address, port: target.port, exclusive: true, signal }, () => ready.resolve(true));
  return ready.promise;
}