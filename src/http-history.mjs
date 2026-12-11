import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, readOptional, removeOptional, syncDirectory, withLocalLock } from "./local-files.mjs";

export const historyDays = 7;
export const historyBytes = 200 * 1024 * 1024;
const maxAge = historyDays * 86_400_000;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const entryName = new RegExp(`^[0-9]{13}-${uuid}\\.json$`);
const tempName = new RegExp(`^\\.tmp-[1-9][0-9]*-${uuid}$`);
const revisionId = new RegExp(`^${uuid}$`);
const initial = { enabled: false, revision: null };
const unavailable = { kind: "unavailable" };
const missing = (error) => { if (error.code !== "ENOENT") throw error; };

/**
 * @param {string} directory
 * @param {(message: string) => void} [warn] Receives non-fatal history warnings.
 */
export function httpHistory(directory, warn = () => {}) {
  const folder = join(directory, "http-history");
  const policyFile = "http-history-policy.json";
  const run = (action) => withLocalLock(directory, "http-history-lock", action);

  async function policy() {
    const raw = await readOptional(join(directory, policyFile));
    if (raw === undefined) return initial;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.enabled !== "boolean" || typeof parsed.revision !== "string" || !revisionId.test(parsed.revision)) {
      throw new Error("Invalid history policy");
    }
    return { enabled: parsed.enabled, revision: parsed.revision };
  }

  /** @returns {Promise<{kind: "ok", enabled: boolean, revision: string | null} | {kind: "unavailable"}>} */
  async function state() {
    try { return { kind: "ok", ...await policy() }; }
    catch { return unavailable; }
  }

  async function exists() {
    const stat = await lstat(folder).catch(missing);
    if (!stat) return false;
    if (!stat.isDirectory()) throw new Error("Invalid history directory");
    return true;
  }

  async function prune(now, budget, clear = false) {
    if (!await exists()) return;
    const files = (await readdir(folder, { withFileTypes: true })).filter((file) => file.isFile());
    const entries = files.filter(({ name }) => entryName.test(name)).sort((a, b) => a.name < b.name ? 1 : -1);
    let remaining = budget;
    let removed = false;
    for (const { name } of entries) {
      const path = join(folder, name);
      const size = clear ? 0 : (await lstat(path).catch(missing))?.size ?? 0;
      if (clear || now - Number(name.slice(0, 13)) >= maxAge || size > remaining) {
        await removeOptional(path);
        removed = true;
        if (!clear && size > remaining) remaining = 0;
      } else remaining -= size;
    }
    // Only writers holding this same lock create temp files in the history folder.
    for (const { name } of files) {
      if (tempName.test(name)) {
        await removeOptional(join(folder, name));
        removed = true;
      }
    }
    if (removed) await syncDirectory(folder);
  }

  /**
   * @param {string | null} revision
   * @param {boolean | "clear"} action Set whether recording is enabled, or clear entries without changing that setting.
   */
  async function change(revision, action) {
    try {
      return await run(async () => {
        const current = await policy();
        if (current.revision !== revision) return { kind: "stale" };
        const enabled = action === "clear" ? current.enabled : action;
        await atomicWrite(directory, policyFile, JSON.stringify({ enabled, revision: randomUUID() }));
        if (action === "clear") await prune(Date.now(), 0, true);
        return { kind: "saved" };
      });
    } catch { return unavailable; }
  }

  /**
   * @param {string} revision
   * @param {() => object} entry Builds a redacted entry entirely in memory.
   */
  async function record(revision, entry) {
    try {
      await run(async () => {
        const current = await policy();
        if (!current.enabled || current.revision !== revision) return;
        const now = Date.now();
        const data = JSON.stringify({ version: 1, recordedAt: now, ...entry() });
        const bytes = Buffer.byteLength(data);
        if (bytes > historyBytes) throw new Error("History entry exceeds storage limit");
        if (!await exists()) await mkdir(folder, { mode: 0o700 });
        await prune(now, historyBytes - bytes);
        await atomicWrite(folder, `${now}-${randomUUID()}.json`, data);
      });
    } catch { warn("Could not save an HTTP history entry."); }
  }

  async function maintain() {
    try {
      if (await exists()) await run(() => prune(Date.now(), historyBytes));
    } catch { warn("Could not enforce HTTP history retention."); }
  }

  function startMaintenance() {
    void maintain();
    const timer = setInterval(maintain, 60 * 60_000).unref();
    return () => clearInterval(timer);
  }

  return { state, change, record, maintain, startMaintenance };
}