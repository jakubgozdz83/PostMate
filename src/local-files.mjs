import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** @param {string} entryUrl */
export const localData = (entryUrl) => fileURLToPath(new URL("./local-data/", entryUrl));

export async function readOptional(path) {
  try { return await readFile(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

export async function removeOptional(path) {
  try { await unlink(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

export async function syncDirectory(path) {
  // Windows does not support opening directories with Node's fs.open.
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function atomicWrite(directory, name, data) {
  const temp = join(directory, `.tmp-${process.pid}-${randomUUID()}`);
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(data, "utf8"); await handle.sync(); }
    finally { await handle.close(); }
    const target = join(directory, name);
    // On Windows a concurrent reader of the destination (such as another
    // lock contender) can briefly prevent replacement. Retry only the rename.
    for (let retry = 0; ; retry++) {
      try { await rename(temp, target); break; }
      catch (error) {
        if (process.platform !== "win32" || error.code !== "EPERM" || retry === 4) throw error;
        await sleep(15 * (retry + 1));
      }
    }
  } finally { await removeOptional(temp); }
  await syncDirectory(directory);
}

export function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

function lockTicketPid(prefix, file) {
  if (file.startsWith(prefix) && /^[1-9][0-9]*-[a-f0-9-]{36}$/.test(file.slice(prefix.length))) {
    return Number.parseInt(file.slice(prefix.length), 10);
  }
}

// Read only: a live contender (even one still choosing a ticket) means the lock might be held.
export async function localLockMayBeHeld(directory, name) {
  const files = await readdir(directory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  return files.some((file) => {
    const pid = lockTicketPid(`${name}-`, file);
    return pid !== undefined && processExists(pid);
  });
}

// Lamport's bakery lock with one uniquely named ticket per contender. Publishing
// a choosing ticket before reading other tickets prevents a later arrival from
// overtaking an active holder. No process unlinks a shared lock name; a dead
// contender's unique record can be ignored without racing a new owner.
export async function acquireLocalLock(directory, name, waitMs = 3_000, ref = true) {
  const prefix = `${name}-`;
  const key = `${prefix}${process.pid}-${randomUUID()}`;
  const path = join(directory, key);
  const until = performance.now() + waitMs;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const list = async () => (await readdir(directory)).filter((file) => lockTicketPid(prefix, file) !== undefined);
  const readTicket = async (file) => {
    const filePath = join(directory, file);
    const raw = await readOptional(filePath);
    if (raw === undefined) return undefined;
    const pid = Number.parseInt(file.slice(prefix.length), 10);
    if (!processExists(pid)) {
      await removeOptional(filePath);
      return undefined;
    }
    if (!/^[0-9]+$/.test(raw)) throw new Error("Invalid local lock record");
    return BigInt(raw);
  };
  let acquired = false;
  try {
    await atomicWrite(directory, key, "0");
    let number = 1n;
    for (const file of await list()) {
      const other = await readTicket(file);
      if (other !== undefined && other >= number) number = other + 1n;
    }
    await atomicWrite(directory, key, String(number));
    for (const file of await list()) {
      if (file === key) continue;
      for (;;) {
        const other = await readTicket(file);
        if (other === undefined || (other !== 0n &&
            (other > number || (other === number && file > key)))) break;
        if (performance.now() >= until) throw new Error("Local lock timed out");
        await sleep(20, undefined, { ref });
      }
    }
    acquired = true;
    return () => removeOptional(path);
  } finally {
    if (!acquired) await removeOptional(path);
  }
}

/**
 * @template T
 * @param {string} directory
 * @param {string} name
 * @param {() => Promise<T>} action
 * @param {number} [waitMs]
 * @param {boolean} [ref]
 */
export async function withLocalLock(directory, name, action, waitMs, ref) {
  const release = await acquireLocalLock(directory, name, waitMs, ref);
  try { return await action(); } finally { await release(); }
}