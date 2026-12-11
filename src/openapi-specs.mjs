import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { Worker } from "node:worker_threads";

export const maxOpenApiFileBytes = 2 * 1024 * 1024;
export const openApiFileLimitError = "OpenAPI files must be no larger than 2 MiB.";
const invalid = "The selected file is not a valid Swagger 2.0 or OpenAPI 3.0–3.2 document.";
const fileName = (name) => typeof name === "string" && name.length <= 255 &&
  !/[\/\\:<>"?*|\u0000-\u001f\u007f-\u009f]/u.test(name) && /\.(json|ya?ml)$/iu.test(name);

async function sourceDirectory(directory) {
  const parent = await realpath(directory);
  const folder = join(parent, "openapi-specs");
  const stat = await lstat(folder);
  if (!stat.isDirectory() || relative(folder, await realpath(folder)) !== "") throw new Error("Invalid source directory");
  return folder;
}

async function readSource(directory, name) {
  const folder = await sourceDirectory(directory);
  const path = join(folder, name);
  const before = await lstat(path);
  if (!before.isFile() || relative(path, await realpath(path)) !== "") return { kind: "missing" };
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino ||
        relative(path, await realpath(path)) !== "") return { kind: "missing" };
    if (stat.size > maxOpenApiFileBytes) return { kind: "invalid", error: openApiFileLimitError };
    const bytes = Buffer.allocUnsafe(maxOpenApiFileBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxOpenApiFileBytes) return { kind: "invalid", error: openApiFileLimitError };
    return { kind: "ok", bytes: bytes.subarray(0, length) };
  } finally { await handle.close(); }
}

function parseInWorker(text, json) {
  return new Promise((resolve) => {
    const worker = new Worker(new URL("./openapi-worker.mjs", import.meta.url), {
      workerData: { text, json }, execArgv: [], env: {}, stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    // The YAML parser can emit warnings containing source text. Never forward them.
    worker.stdout.resume();
    worker.stderr.resume();
    const finish = (result) => { clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => {
      finish({ kind: "invalid", error: "OpenAPI validation exceeded the time limit." });
      void worker.terminate();
    }, 5_000);
    worker.once("message", finish);
    worker.once("error", () => finish({ kind: "invalid", error: invalid }));
    worker.once("exit", () => finish({ kind: "invalid", error: invalid }));
  });
}

async function inspectBytes(name, bytes, expectedDigest) {
  if (!fileName(name)) return { kind: "invalid", error: "Select a JSON or YAML OpenAPI file." };
  if (bytes.length > maxOpenApiFileBytes) return { kind: "invalid", error: openApiFileLimitError };
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (expectedDigest !== undefined && expectedDigest !== digest) return { kind: "changed" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const result = await parseInWorker(text, /\.json$/iu.test(name));
    return result.kind === "ok" ? { ...result, digest } : result;
  } catch { return { kind: "invalid", error: invalid }; }
}

export function openApiSpecs(directory) {
  async function list() {
    try {
      const files = (await readdir(await sourceDirectory(directory), { withFileTypes: true }))
        .filter((entry) => entry.isFile() && fileName(entry.name)).map(({ name }) => name).sort();
      return { kind: "ok", files: files.slice(0, 200), truncated: files.length > 200 };
    } catch (error) {
      return error.code === "ENOENT" ? { kind: "ok", files: [], truncated: false } : { kind: "unavailable" };
    }
  }

  async function inspect(name, expectedDigest) {
    if (!fileName(name)) return { kind: "invalid", error: "Choose a JSON or YAML file in openapi-specs/." };
    let source;
    try { source = await readSource(directory, name); } catch { return { kind: "missing" }; }
    return source.kind === "ok" ? inspectBytes(name, source.bytes, expectedDigest) : source;
  }

  return { list, inspect, inspectBytes };
}