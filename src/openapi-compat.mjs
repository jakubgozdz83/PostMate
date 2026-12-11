import { unescapeJsonPointer } from "@scalar/openapi-parser";

export const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace", "query"];
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function localTarget(document, ref) {
  let target = document;
  for (const part of ref.slice(2).split("/")) {
    const segment = unescapeJsonPointer(part);
    if (!target || typeof target !== "object" || !Object.hasOwn(target, segment)) return;
    target = target[segment];
  }
  return target;
}

// Copy only edited containers: a YAML alias may also be used in a literal or a schema.
function mapObject(value, visit) {
  if (!record(value)) return value;
  let copy;
  for (const [key, entry] of Object.entries(value)) {
    const next = visit(key, entry);
    if (next !== entry) (copy ??= { ...value })[key] = next;
  }
  return copy ?? value;
}

export function fillResponseDescriptions(document) {
  let count = 0;
  const response = (_key, value) => {
    if (!record(value) || Object.hasOwn(value, "$ref") || Object.hasOwn(value, "description")) return value;
    count++;
    return { ...value, description: "No response description was provided." };
  };
  const pathItem = (_key, value) => mapObject(value, (key, entry) => {
    if (methods.includes(key)) return operation(key, entry);
    return key === "additionalOperations" ? mapObject(entry, operation) : entry;
  });
  const callback = (_key, value) => mapObject(value, (key, entry) => key === "$ref" || key.startsWith("x-") ? entry : pathItem(key, entry));
  const operation = (_key, value) => mapObject(value, (key, entry) => {
    if (key === "callbacks") return mapObject(entry, callback);
    return key === "responses" ? mapObject(entry, (status, item) =>
      /^(default|[1-5](?:[0-9]{2}|XX))$/u.test(status) ? response(status, item) : item) : entry;
  });
  const normalized = mapObject(document, (key, value) => {
    if (key === "paths") return mapObject(value, (path, item) => path.startsWith("/") ? pathItem(path, item) : item);
    if (document.swagger === "2.0") return key === "responses" ? mapObject(value, response) : value;
    if (key === "webhooks") return mapObject(value, pathItem);
    return key === "components" ? mapObject(value, (name, entry) => {
      if (name === "responses") return mapObject(entry, response);
      if (name === "callbacks") return mapObject(entry, callback);
      return name === "pathItems" ? mapObject(entry, pathItem) : entry;
    }) : value;
  });
  return { normalized, count };
}

// Scalar resolves productive recursion by sharing objects in its result. Inspect
// that graph without copying or recursively expanding it; sharing alone is not a cycle.
export function hasObjectCycle(root) {
  const active = new WeakSet();
  const seen = new WeakSet();
  const stack = [];
  function enter(object) {
    active.add(object);
    seen.add(object);
    stack.push([object, Object.values(object).values()]);
  }
  enter(root);
  while (stack.length) {
    const [object, children] = stack.at(-1);
    const next = children.next();
    if (next.done) { active.delete(object); stack.pop(); continue; }
    const value = next.value;
    if (!value || typeof value !== "object") continue;
    if (active.has(value)) return true;
    if (!seen.has(value)) enter(value);
  }
  return false;
}

// Scalar cuts pure $ref loops in its resolved copy. Check metadata against the
// original so a cut reference cannot look like an omitted parameter or operation.
export function cyclicMetadata(document, operationsAt) {
  let remaining = 60_000;
  const follow = (value, keys) => {
    const seen = new Set();
    const result = Object.create(null);
    while (record(value)) {
      if (keys) for (const key of keys) if (result[key] === undefined && Object.hasOwn(value, key)) result[key] = value[key];
      if (!Object.hasOwn(value, "$ref")) return result;
      const ref = value.$ref;
      if (seen.has(ref)) return null;
      if (--remaining < 0) throw new Error("Reference check limit exceeded");
      seen.add(ref);
      value = localTarget(document, ref);
    }
    return result;
  };
  const pathKeys = [...methods, "additionalOperations", "parameters"];
  let pathNumber = 0;
  for (const [path, original] of Object.entries(document.paths ?? {})) {
    if (!path.startsWith("/")) continue;
    pathNumber++;
    const item = follow(original, pathKeys);
    if (!item) return `Cyclic reference in path entry ${pathNumber}: the operations cannot be determined.`;
    const operations = operationsAt(item);
    if (!operations.length) continue;
    const cyclicParameter = (parameters) => Array.isArray(parameters) && parameters.some((parameter) => !follow(parameter));
    if (cyclicParameter(item.parameters)) return `Cyclic reference in path entry ${pathNumber}: a shared parameter cannot be determined.`;
    for (const [index, [, action]] of operations.entries()) {
      if (cyclicParameter(action.parameters) || !follow(action.requestBody)) {
        return `Cyclic reference in path entry ${pathNumber}, operation ${index + 1}: the input summary cannot be determined.`;
      }
    }
  }
}