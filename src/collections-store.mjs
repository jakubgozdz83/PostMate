import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { collectionOperation } from "./collection-operation.mjs";
import { atomicWrite, withLocalLock } from "./local-files.mjs";

const fileName = "collections.json";
const maxNodes = 2_000;
export { maxNodes as maxCollectionNodes };
const maxDepth = 16;
const maxBytes = 2 * 1024 * 1024;
export const maxCollectionNameLength = 120;
const control = /[\u0000-\u001f\u007f-\u009f]/u;
const label = z.string().min(1).max(maxCollectionNameLength)
  .refine((text) => text === text.trim() && !control.test(text));
const id = z.uuid();
const folderNode = z.strictObject({ id, parentId: id.nullable(), name: label });
const operationNode = z.strictObject({ id, parentId: id, operation: collectionOperation });
const node = z.union([folderNode, operationNode]);
const file = z.strictObject({ version: z.literal(1), nodes: z.array(node).max(maxNodes) });
const input = z.strictObject({ parentId: id.nullable(), name: z.string().refine((text) => !control.test(text)).trim().pipe(label) });
/** @typedef {z.infer<typeof node>} Node */
/** @typedef {z.infer<typeof input>} Addition */

/** @param {Addition} entry */
const sibling = ({ parentId, name }) => JSON.stringify([parentId, name]);
const nodeName = (entry) => entry.operation ? `${entry.operation.method} ${entry.operation.path}` : entry.name;
const atCapacity = { kind: "invalid", error: `At most ${maxNodes} items can be saved in collections.` };
const tooLarge = { kind: "invalid", error: "This change would exceed the collection storage limit." };
const tooDeep = { kind: "invalid", error: `Collections can be nested up to ${maxDepth} levels.` };
const stale = { kind: "stale" };
const asJson = (nodes) => `${JSON.stringify({ version: 1, nodes }, null, 2)}\n`;

/** @param {Node[]} nodes */
function validTree(nodes) {
  const entries = new Map();
  const names = new Set();
  for (const entry of nodes) {
    const parent = entry.parentId === null ? { depth: 0 } : entries.get(entry.parentId);
    const key = sibling({ parentId: entry.parentId, name: nodeName(entry) });
    // Parents are always written before their children, ruling out cycles.
    if (!parent || parent.operation || parent.depth >= maxDepth || entries.has(entry.id) || names.has(key)) return false;
    entries.set(entry.id, { depth: parent.depth + 1, operation: !!entry.operation });
    names.add(key);
  }
  return true;
}

function locationFor(nodes, parentId) {
  const byId = new Map(nodes.map((entry) => [entry.id, entry]));
  const location = [];
  while (parentId !== null) {
    const parent = byId.get(parentId);
    if (!parent || parent.operation) return;
    location.unshift(parent.name);
    parentId = parent.parentId;
  }
  return location;
}

/**
 * @param {Node[]} nodes
 * @param {Addition} addition The proposed item's name and parent.
 */
function plan(nodes, addition) {
  const location = locationFor(nodes, addition.parentId);
  if (!location) return stale;
  if (nodes.length >= maxNodes) return atCapacity;
  if (location.length >= maxDepth) return tooDeep;
  if (nodes.some((entry) => nodeName(entry) === addition.name && entry.parentId === addition.parentId)) {
    return { kind: "invalid", field: "name", error: "This name is already used at the selected location." };
  }
  return { kind: "ok", addition, location };
}

/**
 * @param {Node[]} nodes
 * @param {string} targetId ID of the collection or folder to remove.
 */
function planRemoval(nodes, targetId) {
  if (!id.safeParse(targetId).success) return { kind: "invalid", error: "Choose a valid collection or folder." };
  const location = locationFor(nodes, targetId);
  if (!location) return stale;
  const removing = new Set([targetId]);
  const removed = [];
  const remaining = [];
  let operations = 0;
  // Validated storage always lists a parent before its children.
  for (const entry of nodes) {
    if (entry.id === targetId || removing.has(entry.parentId)) {
      removing.add(entry.id);
      removed.push(entry);
      if (entry.operation) operations++;
    } else remaining.push(entry);
  }
  const digest = createHash("sha256").update(JSON.stringify([location, removed])).digest("hex");
  return { kind: "ok", remaining, digest, preview: { location, folders: removed.length - operations - 1, operations } };
}

function uniqueName(raw, taken, fallback) {
  const stem = raw.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim() || fallback;
  let name = stem.slice(0, maxCollectionNameLength).trimEnd();
  for (let n = 2; taken.has(name); n++) {
    const suffix = ` (${n})`;
    name = `${stem.slice(0, maxCollectionNameLength - suffix.length).trimEnd()}${suffix}`;
  }
  taken.add(name);
  return name;
}

function planImport(nodes, parentId, source, operations, reservedNames = []) {
  if (!id.safeParse(parentId).success) return { kind: "invalid", error: "Choose a destination collection or folder." };
  const location = locationFor(nodes, parentId);
  if (!location) return stale;
  if (location.length + 3 > maxDepth) return tooDeep;
  const grouped = new Map();
  for (const { tag, operation } of operations) {
    if (!grouped.has(tag)) grouped.set(tag, []);
    grouped.get(tag).push(operation);
  }
  if (nodes.length + 1 + grouped.size + operations.length > maxNodes) return atCapacity;
  const taken = new Set(nodes.filter((entry) => entry.parentId === parentId).map(nodeName));
  for (const name of reservedNames) taken.add(name);
  const name = uniqueName(source.replace(/\.(json|ya?ml)$/iu, ""), taken, "OpenAPI import");
  const importId = randomUUID();
  const additions = [{ id: importId, parentId, name }];
  const groups = [];
  const groupNames = new Set(["Untagged"]);
  for (const [tag, items] of grouped) {
    const name = tag === null ? "Untagged" : uniqueName(tag.trim() === "Untagged" ? "Untagged (tag)" : tag, groupNames, "Tag");
    const groupId = randomUUID();
    additions.push({ id: groupId, parentId: importId, name });
    for (const operation of items) additions.push({ id: randomUUID(), parentId: groupId, operation });
    groups.push({ name, count: items.length });
  }
  const raw = asJson([...nodes, ...additions]);
  if (Buffer.byteLength(raw) > maxBytes) return tooLarge;
  return { kind: "ok", raw, preview: { name, location, groups, count: operations.length } };
}

const sameLocation = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

/** @param {string} directory */
export function collectionsStore(directory) {
  /** @returns {Promise<{kind: "ok", nodes: Node[]} | {kind: "unavailable"}>} */
  async function read() {
    try {
      const handle = await open(join(directory, fileName), "r").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!handle) return { kind: "ok", nodes: [] };
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes) return { kind: "unavailable" };
        const parsed = file.safeParse(JSON.parse(await handle.readFile("utf8")));
        if (parsed.success && validTree(parsed.data.nodes)) return { kind: "ok", nodes: parsed.data.nodes };
      } finally { await handle.close(); }
    } catch { /* Leave unreadable or invalid data untouched. */ }
    return { kind: "unavailable" };
  }

  /** @param {unknown} fields */
  async function review(fields) {
    const parsed = input.safeParse(fields);
    if (!parsed.success) return { kind: "invalid", ...(parsed.error.issues.some(({ path }) => path[0] === "name")
      ? { field: "name", error: `Use a name of 1–${maxCollectionNameLength} characters without control characters.` }
      : { error: "Choose a valid location for this item." }) };
    const current = await read();
    return current.kind === "ok" ? plan(current.nodes, parsed.data) : current;
  }

  async function write(planChange) {
    try {
      return await withLocalLock(directory, "collections-lock", async () => {
        const current = await read();
        if (current.kind !== "ok") return current;
        const next = planChange(current.nodes);
        if (next.kind !== "ok") return next;
        if (Buffer.byteLength(next.raw) > maxBytes) return tooLarge;
        await atomicWrite(directory, fileName, next.raw);
        return { kind: "saved" };
      });
    } catch { return { kind: "unconfirmed" }; }
  }

  /**
   * @param {Addition} addition
   * @param {string[]} reviewedLocation The parent folder names shown during review, from the root down.
   */
  function save(addition, reviewedLocation) {
    return write((nodes) => {
      const next = plan(nodes, addition);
      if (next.kind !== "ok") return next;
      if (!sameLocation(next.location, reviewedLocation)) return stale;
      return { kind: "ok", raw: asJson([...nodes, { id: randomUUID(), ...addition }]) };
    });
  }

  async function reviewImport(parentId, source, operations, reservedNames) {
    const current = await read();
    if (current.kind !== "ok") return current;
    const next = planImport(current.nodes, parentId, source, operations, reservedNames);
    return next.kind === "ok" ? { kind: "ok", preview: next.preview } : next;
  }

  function saveImport({ parentId, source, name, location }, operations) {
    return write((nodes) => {
      const next = planImport(nodes, parentId, source, operations);
      if (next.kind !== "ok") return next;
      return next.preview.name === name && sameLocation(next.preview.location, location) ? next : stale;
    });
  }

  async function reviewRemoval(targetId) {
    const current = await read();
    if (current.kind !== "ok") return current;
    const next = planRemoval(current.nodes, targetId);
    return next.kind === "ok" ? { kind: "ok", digest: next.digest, preview: next.preview } : next;
  }

  function saveRemoval({ targetId, digest }) {
    return write((nodes) => {
      const next = planRemoval(nodes, targetId);
      if (next.kind !== "ok") return next;
      if (next.digest !== digest) return stale;
      return { kind: "ok", raw: asJson(next.remaining) };
    });
  }

  return { read, review, save, reviewImport, saveImport, reviewRemoval, saveRemoval };
}