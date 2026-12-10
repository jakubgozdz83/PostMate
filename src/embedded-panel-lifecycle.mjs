import { panelHost as host } from "./panel-registry.mjs";

/**
 * @template T
 * @typedef {{promise: Promise<T>, resolve: (value: T) => void}} Completion
 */

/**
 * Manage one loopback listener. A reserved listener serves no settings routes
 * until its bound port has been published.
 * @param {(readyUrl: () => string | undefined) => import("node:http").Server} createListener Fresh unbound server.
 * @param {number} [waitMs]
 * @param {(signal: AbortSignal) => Promise<{
 *   publish: (port: number, signal: AbortSignal) => Promise<void>, release: () => Promise<void>
 * }>} [reserve]
 */
export function embeddedPanelLifecycle(createListener, waitMs = 5_000, reserve) {
  /** @type {ReturnType<typeof start> | undefined} */
  let current;
  /** @type {Promise<string | undefined> | undefined} */
  let pending;
  /** @type {(() => void) | undefined} */
  let cancelLookup;
  let stopped = false;

  /** @param {NonNullable<typeof current>} listener */
  function stop(listener) {
    if (!listener.closing) {
      listener.closing = true;
      listener.cancel.abort();
      listener.bound.resolve(undefined);
      listener.ready.resolve();
      // Close first so no new connections can slip in during socket cleanup.
      listener.server.close();
      listener.server.closeAllConnections();
    }
    return listener.done;
  }

  function start() {
    const readyUrl = () => !listener.closing && server.listening ? listener.url : undefined;
    const server = createListener(readyUrl);
    const closed = /** @type {Completion<void>} */ (Promise.withResolvers());
    /** @type {Awaited<ReturnType<NonNullable<typeof reserve>>> | undefined} */
    let registration;
    const listener = {
      server, closing: false, cancel: new AbortController(),
      url: /** @type {string | undefined} */ (undefined),
      bound: /** @type {Completion<number | undefined>} */ (Promise.withResolvers()),
      ready: /** @type {Completion<void>} */ (Promise.withResolvers()),
      done: Promise.resolve(),
    };
    current = listener;
    server.on("error", () => { void stop(listener); });
    server.once("close", () => {
      listener.closing = true;
      listener.cancel.abort();
      listener.bound.resolve(undefined);
      listener.ready.resolve();
      closed.resolve();
    });
    server.once("listening", () => {
      if (stopped || listener.closing) return;
      const address = server.address();
      if (!address || typeof address === "string" || address.address !== host) {
        void stop(listener);
        return;
      }
      listener.bound.resolve(address.port);
    });
    async function bind() {
      try {
        if (reserve) registration = await reserve(listener.cancel.signal);
        if (listener.closing) return;
        server.listen(0, host);
        const port = await listener.bound.promise;
        if (!port || listener.closing) return;
        if (registration) await registration.publish(port, listener.cancel.signal);
        if (!listener.closing && server.listening) listener.url = `http://${host}:${port}/`;
      } catch { /* The link tool reports the existing fixed startup failure. */ }
      finally {
        if (!listener.url) void stop(listener);
        listener.ready.resolve();
      }
    }
    listener.done = Promise.all([bind(), closed.promise]).then(async () => {
      try { await registration?.release(); }
      catch { /* A safe, stale record is preferable to a rejected shutdown. */ }
      finally { if (current === listener) current = undefined; }
    });
    return listener;
  }

  return {
    /** @returns {Promise<string | undefined>} */
    url() {
      if (stopped) return Promise.resolve(undefined);
      if (pending) return pending;
      if (current?.url && !current.closing && current.server.listening) return Promise.resolve(current.url);

      const cancelled = /** @type {Completion<undefined>} */ (Promise.withResolvers());
      let expired = false;
      const cancel = () => { expired = true; cancelled.resolve(undefined); };
      cancelLookup = cancel;
      const timer = setTimeout(() => {
        cancel();
        if (current && !current.url && !current.closing) void stop(current);
      }, waitMs);

      async function findReady() {
        // A server closed by the HTTP layer may stop listening before its close
        // event if open sockets are still draining.
        if (current && (current.closing || (current.url && !current.server.listening))) await stop(current);
        if (stopped || expired) return;
        const listener = current ?? start();
        await listener.ready.promise;
        if (!stopped && !expired && current === listener && !listener.closing && listener.server.listening) {
          return listener.url;
        }
      }

      pending = Promise.race([findReady(), cancelled.promise]).catch(() => undefined).finally(() => {
        clearTimeout(timer);
        cancelLookup = undefined;
        pending = undefined;
      });
      return pending;
    },
    close() {
      stopped = true;
      cancelLookup?.();
      return current ? stop(current) : Promise.resolve();
    },
  };
}