import { parentPort, workerData } from "node:worker_threads";
import { normalize, validate } from "@scalar/openapi-parser";
import { collectionOperation, maxOperationParameters, maxOperationSummary, maxOperationTagLength, maxOperationTags } from "./collection-operation.mjs";
import { cyclicMetadata, fillResponseDescriptions, hasObjectCycle, localTarget, methods } from "./openapi-compat.mjs";

const maxMetadataBytes = 512 * 1024;
const maxOperations = 800;
const external = "Only references within the selected OpenAPI document are allowed.";
const invalid = "The selected file is not a valid Swagger 2.0 or OpenAPI 3.0–3.2 document.";
const bounded = "The OpenAPI document exceeds the supported import limits.";
const referenceKeys = new Set(["$ref", "$dynamicRef", "$recursiveRef", "operationRef"]);
const reject = (error) => ({ kind: "invalid", error });

// Scalar's operationId uniqueness check has no error code. Only tolerate its
// specific diagnostic: collections use method and path, not operationId.
const duplicateOperationId = ({ code, path, message }) => code === undefined && typeof path === "string" && path.endsWith("/operationId") &&
  typeof message === "string" && message.startsWith('Duplicate operationId "') && message.includes('"; first declared at /');

// Check the whole parsed object before handing it to the reference resolver.
// Pointer segments must be own properties, never inherited JavaScript members.
function checkDocument(root) {
  let visited = 0;
  const active = new WeakSet();
  const walk = (value, depth) => {
    if (++visited > 60_000 || depth > 64) return bounded;
    if (!value || typeof value !== "object") return;
    if (active.has(value)) return invalid;
    active.add(value);
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__") return invalid;
      if (referenceKeys.has(key)) {
        if (typeof child !== "string" || !child.startsWith("#")) return external;
        if (key === "$ref") {
          if (child.length > 2_048) return bounded;
          if (!child.startsWith("#/") || child.includes("#", 1)) return "Internal $ref values must use JSON pointers beginning with #/.";
          if (localTarget(root, child) === undefined) return "An internal $ref does not point to a value in the selected document.";
        }
      }
      const error = walk(child, depth + 1);
      if (error) return error;
    }
    active.delete(value);
  };
  return walk(root, 0);
}

function operationsAt(item) {
  return [...methods.filter((method) => Object.hasOwn(item, method)).map((method) => [method.toUpperCase(), item[method]]),
    ...Object.entries(item.additionalOperations ?? {})];
}

function boundedLabel(value, limit) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim().slice(0, limit).trimEnd() : "";
}

function catalogLabels(action) {
  const summary = boundedLabel(action.summary, maxOperationSummary);
  const tags = new Set();
  for (const tag of action.tags ?? []) {
    const label = boundedLabel(tag, maxOperationTagLength);
    if (label) tags.add(label);
    if (tags.size === maxOperationTags) break;
  }
  return { ...(summary && { summary }), ...(tags.size && { tags: [...tags] }) };
}

function describeOperations(schema) {
  const operations = [];
  const seen = new Set();
  for (const [path, item] of Object.entries(schema.paths ?? {})) {
    if (!path.startsWith("/")) continue;
    for (const [method, action] of operationsAt(item)) {
      if (operations.length >= maxOperations) return reject(bounded);
      const key = JSON.stringify([method, path]);
      if (seen.has(key)) return reject("The document contains more than one operation for a method and path.");
      seen.add(key);
      const params = new Map();
      for (const param of [...(item.parameters ?? []), ...(action.parameters ?? [])]) {
        params.set(JSON.stringify([param.in, param.name]), { name: param.name, in: param.in, required: param.required === true });
      }
      if (params.size > maxOperationParameters) return reject(`An operation exceeds the limit of ${maxOperationParameters} distinct parameters.`);
      const body = action.requestBody ? { required: action.requestBody.required === true,
        contentTypes: Object.keys(action.requestBody.content ?? {}) } : null;
      const parsed = collectionOperation.safeParse({ method, path, ...catalogLabels(action), parameters: [...params.values()], body });
      if (!parsed.success) return reject("An operation has an unsupported or oversized method, path, or input summary.");
      operations.push({ tag: action.tags?.[0] ?? null, operation: parsed.data });
    }
  }
  if (!operations.length) return reject("The document has no operations under paths.");
  if (Buffer.byteLength(JSON.stringify(operations)) > maxMetadataBytes) return reject(bounded);
  return { kind: "ok", operations };
}

async function parse({ text, json }) {
  try {
    const document = json ? JSON.parse(text) : normalize(text);
    if (!document || typeof document !== "object" || Array.isArray(document) || typeof document.info?.version !== "string") return reject(invalid);
    const error = checkDocument(document);
    if (error) return reject(error);
    const { normalized, count } = fillResponseDescriptions(document);
    // Pass only the checked object: no filename, URL, filesystem, or loader plugins.
    const result = await validate(normalized);
    const errors = result.errors ?? [];
    const aliasCycle = errors.some(({ code }) => code === "SELF_REFERENCE");
    const duplicateOperationIds = errors.filter(duplicateOperationId).length;
    if (!result.schema || !result.version) return reject(invalid);
    const blocked = cyclicMetadata(document, operationsAt);
    if (blocked) return reject(blocked);
    if (!result.valid && (!errors.length || errors.some((entry) => entry.code !== "SELF_REFERENCE" && !duplicateOperationId(entry)))) return reject(invalid);
    const described = describeOperations(result.schema);
    if (described.kind !== "ok") return described;
    return { ...described, warnings: { missingResponseDescriptions: count, cyclicReferences: aliasCycle || hasObjectCycle(result.schema),
      ...(duplicateOperationIds ? { duplicateOperationIds } : {}) } };
  } catch { return reject(invalid); }
}

parentPort.postMessage(await parse(workerData));