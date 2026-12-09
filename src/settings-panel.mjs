import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { Agent, createServer, get } from "node:http";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { acquireLocalLock, atomicWrite, localLockMayBeHeld, processExists, readOptional, removeOptional, withLocalLock } from "./local-files.mjs";
import { socketHostname } from "./node-runtime.mjs";
import { settingsPanelHandler } from "./settings-panel-web.mjs";
import { settingsStore } from "./settings-store.mjs";

export const manualSettings = "node dist/index.js --settings";
const managedFlag = "--managed-settings";
const host = "127.0.0.1";
const statusName = "panel-status.json";
const bindingName = "panel-binding.json";
const failedLaunchName = "panel-launch-failed";
const stateLock = "panel-state";
const liveLock = "panel-live";
const healthAgent = new Agent({ keepAlive: false });
const intervalMs = 60_000;
const leaseMs = 5 * intervalMs;
const standbyMs = 5_000;
const bindingWaitMs = 500;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const heartbeat = (instanceId) => `panel-renew-${instanceId}`;
const runtime = (directory) => join(directory, "runtime");
const portOf = (url) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

export function warnSettings(message) {
  process.stderr.write(`PostMate: ${message}\n`);
}

export function settingsLaunchMode() {
  if (process.argv[2] === "--settings") return "standalone";
  if (process.argv[2] === managedFlag) return "managed";
}

function localAddress(address) {
  if (address === host) return true;
  return isIP(address) === 6 && new URL(`http://[${address}]/`).hostname === "[::ffff:7f00:1]";
}

async function readStatus(folder, name = statusName) {
  const raw = await readOptional(join(folder, name));
  if (raw === undefined) return;
  try {
    const record = JSON.parse(raw);
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(record?.url);
    if (!match || Number(match[1]) > 65_535 || record.url !== `http://${host}:${match[1]}/` ||
        record.instanceId?.length !== 36 || !uuid.test(record.instanceId) ||
        !Number.isInteger(record.pid) || record.pid <= 0 || record.pid > 0x7fffffff ||
        !["managed", "standalone"].includes(record.mode)) return;
    return { ...record, port: Number(match[1]) };
  } catch { /* Malformed state cannot validate a managed link. */ }
}

function ping(record, stop) {
  return new Promise((resolve) => {
    const timeout = AbortSignal.timeout(450);
    const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
    const request = get(`${record.url}health`, { agent: healthAgent, signal }, (res) => {
      if (res.statusCode !== 200) { res.destroy(); resolve(false); return; }
      let raw = "";
      res.setEncoding("utf8").on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 128) { res.destroy(); resolve(false); }
      }).on("error", () => resolve(false)).on("end", () => {
        try {
          const data = JSON.parse(raw);
          resolve(Object.keys(data).length === 1 && data.instanceId === record.instanceId);
        } catch { resolve(false); }
      });
    });
    request.on("error", () => resolve(false));
  });
}

function samePanel(record, other) {
  return Boolean(record && other && record.instanceId === other.instanceId && record.url === other.url &&
    record.pid === other.pid && record.mode === other.mode);
}

async function verified(folder, stop = undefined) {
  try {
    const record = await readStatus(folder);
    if (!record || !processExists(record.pid) || !(await ping(record, stop))) return;
    if (samePanel(record, await readStatus(folder))) return record;
  } catch { /* A broken record is not a usable link. */ }
}

export function panelDestinationGuard(directory) {
  const folder = runtime(directory);
  /** @param {string} address @param {number} port @param {AbortSignal} [signal] */
  return async (address, port, signal) => {
    if (!localAddress(address)) return true;
    const until = performance.now() + bindingWaitMs;
    for (;;) {
      signal?.throwIfAborted();
      try {
        // The socket is already connected. A replacement clears the old binding
        // before listening, and a published binding identifies its listener.
        const binding = await readStatus(folder, bindingName);
        if (binding && processExists(binding.pid)) return binding.port !== port;
        // A panel holds its lifetime ticket before binding until all sockets
        // close. Without one, no panel can be at the other end of this socket.
        if (!(await localLockMayBeHeld(folder, liveLock))) return true;
      } catch { /* Retry transient file errors without writing lock tickets. */ }
      // A startup may hold the ticket before publishing the binding. If it stays
      // unknown, do not send any bytes to a potentially matching local listener.
      const remaining = until - performance.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(20, remaining), undefined, { signal });
    }
  };
}

async function formDestinationAllowed(endpoint, state) {
  if (!endpoint) return true;
  const url = new URL(endpoint);
  if (portOf(url) !== state.port) return true;
  const name = socketHostname(url);
  if (isIP(name)) return !localAddress(name);
  const deadline = new AbortController();
  try {
    const result = await Promise.race([
      lookup(name, { all: true }), sleep(750, undefined, { signal: deadline.signal }),
    ]);
    return Boolean(result?.length && !result.some(({ address }) => localAddress(address)));
  } catch { return false; }
  finally { deadline.abort(); }
}

// Time is injectable so lease tests need not wait five minutes.
export function panelLease(managed, now = () => performance.now()) {
  let deadline = now() + leaseMs;
  let last;
  return {
    expired: () => now() >= deadline,
    receive(signal) {
      const time = now();
      if (!managed || time >= deadline || !uuid.test(signal) || signal === last) return false;
      last = signal;
      deadline = time + leaseMs;
      return true;
    },
  };
}

/**
 * @param {string} directory
 * @param {"managed" | "standalone"} mode
 */
export async function runSettingsPanel(directory, mode) {
  const folder = runtime(directory);
  const instanceId = randomUUID();
  const store = settingsStore(directory, warnSettings);
  const state = { instanceId, url: "", port: 0, pid: process.pid, mode };
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 1_000 },
    settingsPanelHandler({ state, store, destinationAllowed: (endpoint) => formDestinationAllowed(endpoint, state) }));
  server.on("checkContinue", (_req, res) => res.writeHead(417, { Connection: "close", "Cache-Control": "no-store" }).end());
  let release;
  let lease;
  let started;
  const until = performance.now() + standbyMs;
  try {
    for (;;) {
      const existing = await verified(folder);
      if (existing) {
        if (mode === "standalone") process.stdout.write(`${existing.url}\n`);
        return;
      }
      started = await withLocalLock(folder, stateLock, async () => {
        try { release = await acquireLocalLock(folder, liveLock, 0); }
        catch { return false; }
        try {
          if (mode === "standalone" && (await store.recover()).kind !== "ok") {
            warnSettings("Settings could not be read or recovered.");
          }
          const old = await readStatus(folder);
          if (old) await removeOptional(join(folder, heartbeat(old.instanceId)));
          await removeOptional(join(folder, statusName));
          await removeOptional(join(folder, bindingName));
          server.listen(0, host);
          await once(server, "listening");
          state.port = server.address().port;
          state.url = `http://${host}:${state.port}/`;
          lease = panelLease(mode === "managed");
          // The outbound boundary does not depend on the discoverable status record.
          await atomicWrite(folder, bindingName, JSON.stringify(state));
          await atomicWrite(folder, statusName, JSON.stringify(state));
          return true;
        } catch (error) {
          if (server.listening) await stopListening();
          await release();
          throw error;
        }
      });
      if (started || performance.now() >= until) break;
      await sleep(80);
    }
  } catch {
    started = false;
  }
  if (!started) {
    if (server.listening) await stopListening();
    if (release) await release().catch(() => {});
    warnSettings(`Could not start the local settings panel. Check access to dist/local-data/ and try ${manualSettings}.`);
    process.exitCode = 1;
    return;
  }

  let stopping = false;
  let timer;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      // Keep ownership until all sockets are closed, even if status cleanup fails.
      await stopListening();
      await withLocalLock(folder, stateLock, async () => {
        try {
          if ((await readStatus(folder))?.instanceId === instanceId) await removeOptional(join(folder, statusName));
          if ((await readStatus(folder, bindingName))?.instanceId === instanceId) await removeOptional(join(folder, bindingName));
          await removeOptional(join(folder, heartbeat(instanceId)));
        } finally { await release(); }
      });
    } catch { warnSettings("Could not clean up local panel runtime state."); }
  };
  function stopListening() {
    return new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  async function poll() {
    if (stopping || lease.expired()) { if (!stopping) await stop(); return; }
    if (mode === "managed") {
      try {
        const signal = await readOptional(join(folder, heartbeat(instanceId)));
        if (!stopping) lease.receive(signal);
      } catch { /* A failed read does not renew or restart the panel. */ }
    }
    if (!stopping) timer = setTimeout(poll, 250);
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  server.once("error", stop);
  timer = setTimeout(poll, 250);
  if (mode === "standalone") process.stdout.write(`${state.url}\n`);
}

/**
 * @param {string} directory
 * @param {string} entryUrl
 * @param {number} [renewEveryMs]
 */
export function settingsPanelManager(directory, entryUrl, renewEveryMs = intervalMs) {
  const folder = runtime(directory);
  const shutdown = new AbortController();
  let active = true;
  let lastVerified;
  let inFlight;
  let timer;
  const signal = async (record) => {
    if (!active || record.mode !== "managed") return;
    try {
      if (!samePanel(record, await readStatus(folder)) || !active) return;
      await atomicWrite(folder, heartbeat(record.instanceId), randomUUID());
    } catch { /* Lost keep-alive does not itself initiate a restart. */ }
  };

  async function renewCurrent() {
    if (!active) return;
    try {
      const current = await readStatus(folder);
      if (current?.mode !== "managed") return;
      const record = samePanel(current, lastVerified) ? current : await verified(folder, shutdown.signal);
      if (record?.mode !== "managed" || !active) return;
      lastVerified = record;
      await signal(record);
    } catch { /* Keep-alive only adopts a verified replacement; it never starts one. */ }
  }

  async function startOrVerify() {
    const existing = await verified(folder);
    if (existing || !active) return existing;
    const lastFailure = await readOptional(join(folder, failedLaunchName));
    // Serialize spawn attempts, not MCP initialization, across installations' clients.
    return withLocalLock(folder, "panel-launch", async () => {
      const ready = await verified(folder);
      if (ready || !active) return ready;
      // A concurrent lookup that already tried and failed also settles this lookup.
      if (await readOptional(join(folder, failedLaunchName)) !== lastFailure) return;
      const child = spawn(process.execPath, [fileURLToPath(entryUrl), managedFlag], {
        cwd: dirname(process.execPath), detached: true, stdio: "ignore", windowsHide: true,
      });
      let ended = false;
      child.once("error", () => { ended = true; });
      child.once("exit", () => { ended = true; });
      child.unref();
      const until = performance.now() + standbyMs;
      do {
        const record = await verified(folder);
        if (record) return record;
        if (ended) break;
        await sleep(80, undefined, { ref: false });
      } while (active && performance.now() < until);
      if (active) await atomicWrite(folder, failedLaunchName, randomUUID());
    }, standbyMs + 1_000, false);
  }

  return {
    /** @returns {Promise<string | undefined>} */
    url() {
      if (!timer && active) {
        timer = setInterval(() => { void renewCurrent(); }, renewEveryMs);
        timer.unref();
      }
      inFlight ??= startOrVerify().then(async (record) => {
        if (!record || !active) return;
        if (!samePanel(record, lastVerified)) {
          lastVerified = record;
          await signal(record);
        }
        return record.url;
      }).catch(() => undefined).finally(() => { inFlight = undefined; });
      return inFlight;
    },
    close() { active = false; clearInterval(timer); shutdown.abort(); },
  };
}