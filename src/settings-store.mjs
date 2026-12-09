import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, processExists, readOptional, removeOptional, syncDirectory, withLocalLock } from "./local-files.mjs";
import { defaultSettings, settingsSchema } from "./local-settings.js";

const active = "settings.json";
const prepared = ".settings-prepared";
const committed = ".settings-committed";
const sequence = ".settings-sequence";
const retain = 5;
const json = (data) => `${JSON.stringify(data, null, 2)}\n`;
const journal = z.strictObject({ revision: z.number().int().min(1), settings: settingsSchema });
/** @typedef {{kind: "ok", settings: import('./local-settings.js').Settings, stamp: string}} Snapshot */
/** @typedef {Snapshot | {kind: "missing" | "invalid" | "unavailable"}} ReadState */

/**
 * @template T
 * @param {string} raw
 * @param {import('zod').ZodType<T>} schema
 */
function decode(raw, schema) {
  try { return schema.safeParse(JSON.parse(raw)).data; }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
}

/** @returns {{kind: "unavailable"}} */
function unavailable() {
  return { kind: "unavailable" };
}

/**
 * @param {string} directory
 * @param {(message: string) => void} [warn]
 */
export function settingsStore(directory, warn = () => {}) {
  const history = join(directory, "settings-history");
  const legacyHistory = join(directory, "history");
  const revisionFile = (n) => `${n}.json`;
  /**
   * @template T
   * @param {() => Promise<T>} action
   */
  const run = (action) => withLocalLock(directory, "settings-lock", action);

  async function historyLocation() {
    const entry = (path) => lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    const legacy = await entry(legacyHistory);
    if (!legacy) return history;
    if (!legacy.isDirectory() || await entry(history)) throw new Error("Conflicting settings history paths");
    return legacyHistory;
  }

  // Called under the settings lock, before a commit or its replay writes history.
  async function migrateHistory(currentHistory) {
    if (currentHistory !== legacyHistory) return;
    await rename(legacyHistory, history);
    await syncDirectory(directory);
  }

  async function readSequence(currentHistory = history) {
    const raw = await readOptional(join(directory, sequence));
    if (raw === undefined) {
      // An absent counter is valid only before the first commit.
      const files = await readdir(currentHistory).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      if (files.some((name) => /^[1-9][0-9]*\.json$/.test(name))) throw new Error("Missing save sequence");
      return 0;
    }
    const n = Number(raw);
    if (!/^[1-9][0-9]*\n?$/.test(raw) || !Number.isSafeInteger(n)) throw new Error("Invalid save sequence");
    return n;
  }

  /**
   * @param {number} n
   * @returns {Promise<ReadState>}
   */
  async function inspect(n) {
    const raw = await readOptional(join(directory, active));
    if (raw === undefined) return { kind: "missing" };
    const settings = decode(raw, settingsSchema);
    if (!settings) return { kind: "invalid" };
    const stamp = createHash("sha256").update(`${n}\0`).update(raw).digest("hex");
    return { kind: "ok", settings, stamp };
  }

  async function finishCommit(record) {
    await mkdir(history, { recursive: true, mode: 0o700 });
    await atomicWrite(history, revisionFile(record.revision), json(record.settings));
    await atomicWrite(directory, active, json(record.settings));
    await atomicWrite(directory, sequence, `${record.revision}\n`);
    await removeOptional(join(directory, committed));
    await syncDirectory(directory);
  }

  async function prune(n) {
    if (n < 1) return true;
    try {
      for (const file of await readdir(history)) {
        if (/^[1-9][0-9]*\.json$/.test(file) && Number.parseInt(file, 10) <= n - retain) {
          await removeOptional(join(history, file));
        }
      }
      return true;
    } catch {
      warn("Older settings revisions could not be cleaned up; they are not eligible for recovery.");
      return false;
    }
  }

  async function removeInterruptedTemps() {
    for (const folder of [directory, history]) {
      try {
        for (const file of await readdir(folder)) {
          const pid = /^\.tmp-([1-9][0-9]*)-[a-f0-9-]{36}$/.exec(file)?.[1];
          if (pid && !processExists(Number(pid))) await removeOptional(join(folder, file));
        }
      } catch { /* Orphan temp files are never read as settings or revisions. */ }
    }
  }

  return {
    /** @returns {Promise<ReadState>} */
    async read() {
      try {
        if (!(await stat(directory)).isDirectory()) return unavailable();
        return await run(async () => {
          if (await readOptional(join(directory, committed)) !== undefined) return unavailable();
          return inspect(await readSequence(await historyLocation()));
        });
      } catch { return unavailable(); }
    },
    /** @returns {Promise<ReadState>} */
    async recover() {
      try {
        return await run(async () => {
          await migrateHistory(await historyLocation());
          const raw = await readOptional(join(directory, committed));
          if (raw !== undefined) {
            const record = decode(raw, journal);
            if (!record) throw new Error("Invalid commit record");
            await finishCommit(record);
          }
          await removeOptional(join(directory, prepared));
          await removeInterruptedTemps();
          const n = await readSequence();
          const current = await inspect(n);
          if (current.kind === "ok") { await prune(n); return current; }
          let replacement;
          if (current.kind === "invalid" && n > 0) {
            // An inaccessible history directory is not evidence of bad revisions.
            await readdir(history);
            for (let i = n; i > Math.max(0, n - retain); i--) {
              const saved = await readOptional(join(history, revisionFile(i)));
              if (saved !== undefined && (replacement = decode(saved, settingsSchema))) break;
            }
          }
          await atomicWrite(directory, active, json(replacement ?? defaultSettings()));
          if (current.kind === "invalid") warn(replacement
            ? "Invalid settings were replaced with a saved revision."
            : "Invalid settings were replaced with defaults.");
          await prune(n);
          return inspect(n);
        });
      } catch { return unavailable(); }
    },
    /**
     * @param {string} stamp
     * @param {unknown} proposed
     */
    async save(stamp, proposed) {
      const parsed = settingsSchema.safeParse(proposed);
      if (!parsed.success) return "invalid";
      try {
        return await run(async () => {
          if (await readOptional(join(directory, committed)) !== undefined) return "unavailable";
          const currentHistory = await historyLocation();
          const n = await readSequence(currentHistory);
          const current = await inspect(n);
          if (current.kind !== "ok" || current.stamp !== stamp) return "stale";
          const record = journal.parse({ revision: n + 1, settings: parsed.data });
          await migrateHistory(currentHistory);
          // Journal the complete active/history payload, then make the persisted
          // commit decision with one rename. Only recovery-enabled readers redo it.
          await atomicWrite(directory, prepared, json(record));
          await rename(join(directory, prepared), join(directory, committed));
          await syncDirectory(directory);
          await finishCommit(record);
          return await prune(record.revision) ? "saved" : "saved_cleanup_warning";
        });
      } catch { return "unavailable"; }
    },
  };
}