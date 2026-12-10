import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readdir } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { atomicWrite, processExists, readOptional, removeOptional } from "./local-files.mjs";
import { socketHostname } from "./node-runtime.mjs";

export const panelHost = "127.0.0.1";
const registry = (directory) => join(directory, "runtime", "panels");
const recordName = /^panel-([1-9][0-9]{0,9})-[a-f0-9-]{36}\.json$/;

function localAddress(address) {
  if (address === panelHost) return true;
  return isIP(address) === 6 && new URL(`http://[${address}]/`).hostname === "[::ffff:7f00:1]";
}

async function records(folder) {
  const files = await readdir(folder).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  return files.flatMap((name) => {
    const pid = Number(recordName.exec(name)?.[1]);
    return pid > 0 && pid <= 0x7fffffff ? [{ name, pid }] : [];
  });
}

/** @param {string} directory */
export async function reservePanel(directory) {
  const folder = registry(directory);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // Only reap dead owners' unique records. Ignore cleanup errors; they need not
  // prevent registration, and the guard independently ignores dead owners.
  for (const { name, pid } of await records(folder)) {
    try { if (!processExists(pid)) await removeOptional(join(folder, name)); } catch { /* best effort */ }
  }
  const name = `panel-${process.pid}-${randomUUID()}.json`;
  const release = () => removeOptional(join(folder, name));
  try { await atomicWrite(folder, name, "null"); }
  catch (error) { await release().catch(() => {}); throw error; }
  return {
    /** @param {number} port */
    publish: (port) => atomicWrite(folder, name, JSON.stringify(port)),
    release,
  };
}

// One record is installed before bind, updated atomically, and removed only
// after all sockets close. A scan made after connect cannot miss a live panel
// that owned the connected peer when the connection was established.
async function readPorts(folder) {
  const ports = new Set();
  let pending = false;
  for (const { name, pid } of await records(folder)) {
    if (!processExists(pid)) continue;
    const raw = await readOptional(join(folder, name));
    if (raw === undefined) continue;
    const port = Number(raw);
    if (Number.isInteger(port) && port > 0 && port <= 65_535 && raw === String(port)) ports.add(port);
    else pending = true;
  }
  return { ports, pending };
}

/** @param {string} directory */
export function panelDestinationGuard(directory) {
  const folder = registry(directory);
  /** @param {string} address @param {number} port @param {AbortSignal} [signal] */
  return async (address, port, signal) => {
    if (!localAddress(address)) return true;
    const until = performance.now() + 500;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const { ports, pending } = await readPorts(folder);
        if (ports.has(port)) return false;
        if (!pending) return true;
      } catch { /* Unknown local bindings fail closed after the bounded wait. */ }
      const remaining = until - performance.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(20, remaining), undefined, { signal });
    }
  };
}

/** @param {string} directory */
export function panelFormDestinationGuard(directory) {
  const folder = registry(directory);
  const guard = panelDestinationGuard(directory);
  /** @param {string | undefined} endpoint */
  return async (endpoint) => {
    if (!endpoint) return true;
    const url = new URL(endpoint);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const name = socketHostname(url);
    if (isIP(name)) return guard(name, port);
    try {
      const { ports, pending } = await readPorts(folder);
      if (!pending && !ports.has(port)) return true;
    } catch { /* Fall back to checking the resolved addresses. */ }
    const deadline = new AbortController();
    try {
      const addresses = await Promise.race([
        lookup(name, { all: true }), sleep(750, undefined, { signal: deadline.signal }),
      ]);
      if (!addresses?.length) return false;
      return (await Promise.all(addresses.map(({ address }) => guard(address, port)))).every(Boolean);
    } catch { return false; }
    finally { deadline.abort(); }
  };
}