import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createSecureContext } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  credentialAliasInputSchema,
  credentialProfilesSchema,
} from "../dist/schemas.js";
import { acquireLocalLock } from "../dist/local-files.mjs";
import { transportFailure } from "../dist/http-failure.mjs";
import { settingsSchema } from "../dist/local-settings.js";
import { readHttp } from "../dist/http-read.mjs";
import { panelDestinationGuard, panelLease, settingsPanelManager } from "../dist/settings-panel.mjs";
import { settingsStore } from "../dist/settings-store.mjs";
import { localhostCertificate } from "./localhost-certificate.mjs";

const modernProtocolVersion = "2026-07-28";
const legacyProtocolVersion = "2025-11-25";
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function launchPostMate({ env = {}, cwd, entrypoint = entry, envFile, beforeCleanup }) {
  const args = envFile ? ["--env-file", envFile, entrypoint] : [entrypoint];
  const child = spawn(process.execPath, args, { stdio: "pipe", env, cwd });
  const closed = once(child, "close");
  const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const messages = stdout[Symbol.asyncIterator]();
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { diagnostics += chunk; });
  const stop = async () => {
    stdout.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  beforeCleanup.push(stop);

  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  async function receive(id) {
    const line = await messages.next();
    assert.equal(line.done, false, `No MCP response for request ${id}`);
    const response = JSON.parse(line.value);
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, id);
    return response;
  }

  function request(id, method, params) {
    send({ id, method, params });
    return receive(id);
  }

  async function finish(exitCode = 0) {
    if (exitCode === 0) child.stdin.end();
    assert.deepEqual(await closed, [exitCode, null]);
    assert.equal((await messages.next()).done, true, "Unexpected output on MCP stdout");
    return diagnostics.trim();
  }

  return { send, receive, request, finish };
}

const retiredTool = "prototype_http_get";
const httpToolName = "http_request";
const linkToolName = "get_settings_ui_url";
const limitTime = { timeout: 10_000 };
const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": modernProtocolVersion,
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function openServer(t, launchOptions = {}, revision = modernProtocolVersion) {
  const build = launchOptions.storage ? launchOptions : { ...await isolatedBuild(t), ...launchOptions };
  if (build.settings) await writeSettings(build, build.settings);
  const server = launchPostMate(build);
  let nextId = 1;
  const params = revision === modernProtocolVersion ? { _meta: modernMeta } : {};
  const request = (method, fields) => server.request(nextId++, method, { ...fields, ...params });
  if (revision === modernProtocolVersion) {
    const discovery = (await request("server/discover")).result;
    assert.deepEqual(discovery?.supportedVersions, [modernProtocolVersion]);
    assertCacheableResult(discovery, "server/discover");
  } else {
    const initialized = (await request("initialize", {
      protocolVersion: revision, capabilities: {}, clientInfo: { name: "test", version: "1.0.0" },
    })).result;
    assert.equal(initialized?.protocolVersion, revision);
    server.send({ method: "notifications/initialized" });
  }
  const callParams = (args, name) => args === undefined ? { name } : { name, arguments: args };
  return {
    request,
    call: (args, name) => request("tools/call", name === undefined
      ? callParams({ method: "GET", ...args }, httpToolName) : callParams(args, name)),
    sendCall: (id, args, name) => server.send({ id, method: "tools/call", params: {
      ...(name === undefined ? callParams({ method: "GET", ...args }, httpToolName) : callParams(args, name)), ...params,
    } }),
    cancel: (id) => server.send({ method: "notifications/cancelled", params: { requestId: id, ...params } }),
    receive: server.receive,
    finish: server.finish,
  };
}

async function fixture(t, handler, tls) {
  const requests = [];
  const listener = (req, res) => {
    requests.push([req.method, req.url]);
    handler(req, res);
  };
  const server = tls ? createHttpsServer(tls, listener) : createServer(listener);
  const sockets = new Set();
  let connections = 0;
  server.on("connection", (socket) => {
    connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    for (const socket of sockets) socket.destroy();
  }));
  const origin = tls ? "https://localhost" : "http://127.0.0.1";
  return { url: `${origin}:${server.address().port}`, requests, connections: () => connections };
}

function readResult({ result, error }, expectedError = null) {
  assert.equal(error, undefined, `Expected a tool result, got JSON-RPC error ${error?.code}`);
  const data = result.structuredContent;
  assert.deepEqual(Object.keys(data).sort(), [
    "body", "bodyPolicy", "code", "error", "headerPolicy", "headers", "responseTimeMs", "responseTimeoutPolicy",
  ]);
  if (result.content.length) {
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    assert.deepEqual(JSON.parse(result.content[0].text), data);
  } else {
    assert.deepEqual(result.content, []);
  }
  if (expectedError === null) {
    assert.equal(data.error, null);
    assert.notEqual(result.isError, true);
  } else {
    assert.equal(result.isError, true);
    const errorFields = Object.hasOwn(data.error, "causeCode") ? ["causeCode", "kind", "message"] : ["kind", "message"];
    assert.deepEqual(Object.keys(data.error).sort(), errorFields);
    if (Object.hasOwn(data.error, "causeCode")) assert.match(data.error.causeCode, /^[A-Z0-9_]+$/);
    assert.equal(data.error.kind, expectedError);
  }
  return data;
}

function assertAbsentResponse(data) {
  assert.deepEqual([data.code, data.headers, data.body], [null, null, null]);
}

async function isolatedBuild(t) {
  // Keep the copied entry under the project so Node resolves the existing deps.
  const root = await mkdtemp(join(dirname(entry), "read-test-"));
  const storage = join(root, "dist", "local-data");
  const cwd = await mkdtemp(join(tmpdir(), "postmate-cwd-"));
  const beforeCleanup = [];
  t.after(async () => {
    await Promise.all(beforeCleanup.map((cleanup) => cleanup()));
    // The worker is detached by design. Tear down only the panel of this test installation.
    const record = await readPanelStatus({ storage }).catch(() => undefined);
    if (record?.mode === "managed") await stopTestPanel(record);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const dist = join(root, "dist");
  await mkdir(dist);
  const files = await readdir(dirname(entry), { withFileTypes: true });
  await Promise.all(files.filter((file) => file.isFile()).map(({ name }) =>
    cp(join(dirname(entry), name), join(dist, name))));
  await cp(join(dirname(entry), "..", "package.json"), join(root, "package.json"));
  return { entrypoint: join(dist, "index.js"), cwd, storage, beforeCleanup };
}

const settingsPath = (build) => join(build.storage, "settings.json");
const historyPath = (build, ...parts) => join(build.storage, "settings-history", ...parts);
const statusPath = (build) => join(build.storage, "runtime", "panel-status.json");
const readPanelStatus = async (build) => JSON.parse(await readFile(statusPath(build), "utf8"));
async function writeSettings(build, settings) {
  await mkdir(build.storage, { recursive: true });
  await writeFile(settingsPath(build), JSON.stringify(settings));
}
async function trustCertificate(build, cert) {
  const path = join(build.cwd, "localhost-ca.pem");
  await writeFile(path, cert);
  return { NODE_EXTRA_CA_CERTS: path };
}
async function stopTestPanel(record) {
  try {
    const health = await (await fetch(`${record.url}health`, { signal: AbortSignal.timeout(400) })).json();
    if (health.instanceId !== record.instanceId) return;
    process.kill(record.pid, "SIGKILL");
    for (let i = 0; i < 20; i++) {
      try { process.kill(record.pid, 0); } catch { break; }
      await sleep(25);
    }
  } catch { /* The test panel may already have exited. */ }
}

function assertCacheableResult(result, method) {
  assert.equal(result.resultType, "complete", `Expected a complete ${method} result`);
  assert.ok(Number.isInteger(result.ttlMs) && result.ttlMs >= 0,
    `Expected a non-negative integer ttlMs for ${method}`);
  assert.ok(result.cacheScope === "private" || result.cacheScope === "public",
    `Expected a valid cacheScope for ${method}`);
}

async function panelUrl(client) {
  const response = await client.call(undefined, linkToolName);
  const url = response.result?.structuredContent?.url;
  assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:[1-9][0-9]*\/$/);
  return url;
}

async function waitForPanel(build) {
  for (let i = 0; i < 50; i++) {
    const record = await readPanelStatus(build).catch(() => undefined);
    if (record) return record;
    await sleep(50);
  }
  assert.fail("Automatic panel startup did not publish a status record");
}

const postForm = (url, route, fields, origin = new URL(url).origin) => fetch(new URL(route, url), {
  method: "POST", body: new URLSearchParams(fields), headers: origin ? { Origin: origin } : {},
});
const formTicket = async (response) => {
  assert.equal(response.status, 200);
  const match = /name="ticket" value="([a-f0-9-]+)"/.exec(await response.text());
  assert.ok(match, "Expected the panel to offer an edit or confirmation form");
  return match[1];
};
const ordinaryForm = (values = {}) => ({
  kind: "settings", endpoint: "", timeoutMs: "30000", httpBodyLimitBytes: "10485760",
  returnResponseHeaderValues: "true", allowedResponseHeaders: "content-type, retry-after, date", ...values,
});
async function review(url, fields) {
  const ticket = await formTicket(await fetch(url));
  return postForm(url, "confirm", { ticket, ...fields });
}
async function saveOrdinary(url, values) {
  const fields = ordinaryForm(values);
  if (fields.returnResponseHeaderValues === false) delete fields.returnResponseHeaderValues;
  const ticket = await formTicket(await review(url, fields));
  const response = await postForm(url, "save", { ticket });
  assert.equal(response.status, 200);
}

test("settings validate limits, endpoint syntax and protected header policy without probing an API", () => {
  assert.deepEqual(settingsSchema.parse({}), {
    timeoutMs: 30_000, httpBodyLimitBytes: 10_485_760, returnResponseHeaderValues: true,
    allowedResponseHeaders: ["content-type", "retry-after", "date"], credentials: {},
  });
  assert.deepEqual(settingsSchema.parse({ httpBodyLimitBytes: 16_777_216,
    endpoint: "https://EXAMPLE.test:443/path", allowedResponseHeaders: [" SET-cookie ", "X-Test", "x-test"]
  }).allowedResponseHeaders, ["x-test"]);
  for (const endpoint of ["http:example.test", "http://@example.test/", "http://example.test/?", "http://example.test/#", "http://user@example.test/"]) {
    assert.equal(settingsSchema.safeParse({ endpoint }).success, false);
  }
  for (const httpBodyLimitBytes of [0, 1.5, "1", 16_777_217]) {
    assert.equal(settingsSchema.safeParse({ httpBodyLimitBytes }).success, false);
  }
  for (const allowedResponseHeaders of [["X-*"], ["two words"], [""]]) {
    assert.equal(settingsSchema.safeParse({ allowedResponseHeaders }).success, false);
  }
});

test("history retains five commits, never uses an older cleanup leftover, and does not add recovery revisions", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const warnings = [];
  const store = settingsStore(build.storage, (message) => warnings.push(message));
  const history = historyPath(build);
  const snapshot = (n) => ({ endpoint: `https://example.test/save-${n}`, httpBodyLimitBytes: n,
    credentials: { sample: { mode: "bearer", origin: "https://example.test", token: `synthetic-${n}` } },
  });
  for (let n = 1; n <= 5; n++) {
    assert.equal(await store.save((await store.recover()).stamp, snapshot(n)), "saved");
  }
  const oldest = join(history, "1.json");
  await unlink(oldest);
  await mkdir(oldest); // On both Windows and Unix unlink cannot remove a directory.
  assert.equal(await store.save((await store.read()).stamp, snapshot(6)), "saved_cleanup_warning");
  assert.equal(warnings.length, 1);
  assert.equal((await store.read()).settings.httpBodyLimitBytes, 6);
  await rm(oldest, { recursive: true });
  await writeFile(oldest, JSON.stringify(snapshot(1)));
  await writeFile(settingsPath(build), "malformed fixture");
  await writeFile(join(history, "6.json"), "not valid json");
  const restored = await store.recover();
  assert.equal(restored.settings.endpoint, snapshot(5).endpoint);
  assert.deepEqual(restored.settings.credentials, snapshot(5).credentials);
  assert.deepEqual((await readdir(history)).sort(), ["2.json", "3.json", "4.json", "5.json", "6.json"]);
  await unlink(settingsPath(build));
  assert.equal((await store.recover()).settings.endpoint, undefined, "A missing file is not restored from history");
  await writeFile(oldest, JSON.stringify(snapshot(1)));
  for (let n = 2; n <= 6; n++) await writeFile(join(history, `${n}.json`), '{"timeoutMs":0}');
  await writeFile(settingsPath(build), '{"returnResponseHeaderValues":"invalid"}');
  assert.equal((await store.recover()).settings.endpoint, undefined, "A sixth, older revision is never eligible");
  assert.deepEqual((await readdir(history)).sort(), ["2.json", "3.json", "4.json", "5.json", "6.json"]);
});

test("legacy history is migrated only on recovery or a confirmed save, preserving revisions", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const store = settingsStore(build.storage);
  const legacy = join(build.storage, "history");
  const initial = await store.recover();
  const settings = { endpoint: "https://example.test/saved" };
  assert.equal(await store.save(initial.stamp, settings), "saved");
  await rename(historyPath(build), legacy);
  const snapshot = await readFile(join(legacy, "1.json"), "utf8");
  assert.equal((await store.read()).settings.endpoint, settings.endpoint);
  assert.equal(await store.save(initial.stamp, {}), "stale");
  await assert.rejects(readdir(historyPath(build)), { code: "ENOENT" });
  await writeFile(settingsPath(build), "invalid fixture");
  assert.equal((await store.recover()).settings.endpoint, settings.endpoint);
  await assert.rejects(readdir(legacy), { code: "ENOENT" });
  assert.equal(await readFile(historyPath(build, "1.json"), "utf8"), snapshot);

  await rename(historyPath(build), legacy);
  const current = await store.read();
  await mkdir(historyPath(build));
  assert.equal((await store.recover()).kind, "unavailable");
  assert.equal(await store.save(current.stamp, {}), "unavailable");
  assert.equal(await readFile(join(legacy, "1.json"), "utf8"), snapshot);
  assert.deepEqual(await readdir(historyPath(build)), []);
  await rm(historyPath(build), { recursive: true });
  assert.equal(await store.save(current.stamp, {}), "saved");
  await assert.rejects(readdir(legacy), { code: "ENOENT" });
  assert.deepEqual((await readdir(historyPath(build))).sort(), ["1.json", "2.json"]);
});

test("prepared saves are ignored; committed saves replay together after an interruption", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const store = settingsStore(build.storage);
  const initial = await store.recover();
  const previous = { endpoint: "https://example.test/previous" };
  assert.equal(await store.save(initial.stamp, previous), "saved");
  const prepared = join(build.storage, ".settings-prepared");
  const committed = join(build.storage, ".settings-committed");
  const next = { endpoint: "https://example.test/next", httpBodyLimitBytes: 30 };
  const pending = JSON.stringify({ revision: 2, settings: next });
  await mkdir(prepared);
  assert.equal(await store.save((await store.read()).stamp, next), "unavailable");
  assert.equal((await store.read()).settings.endpoint, previous.endpoint);
  await rm(prepared, { recursive: true });
  // Model the exact on-disk states left on either side of the atomic rename.
  await writeFile(prepared, pending);
  assert.equal((await store.read()).settings.endpoint, previous.endpoint);
  assert.equal((await store.recover()).settings.endpoint, previous.endpoint);
  assert.deepEqual(await readdir(historyPath(build)), ["1.json"]);
  const release = await acquireLocalLock(build.storage, "settings-lock");
  const competing = store.recover();
  try {
    await writeFile(prepared, pending);
    await rename(prepared, committed);
    // Only the matching history file made it to disk before interruption.
    await writeFile(historyPath(build, "2.json"), JSON.stringify(next));
    assert.equal(JSON.parse(await readFile(settingsPath(build), "utf8")).endpoint, previous.endpoint);
  } finally { await release(); }
  const replayed = await competing;
  assert.equal(replayed.settings.endpoint, next.endpoint);
  assert.equal(replayed.settings.httpBodyLimitBytes, 30);
  assert.equal(await readFile(settingsPath(build), "utf8"), await readFile(historyPath(build, "2.json"), "utf8"));
  assert.equal(await store.save(initial.stamp, {}), "stale");
});

test("a timed-out local lock contender removes its ticket and leaves the holder in place", limitTime, async (t) => {
  const { storage } = await isolatedBuild(t);
  const release = await acquireLocalLock(storage, "settings-lock");
  try {
    const tickets = await readdir(storage);
    assert.equal(tickets.filter((file) => file.startsWith("settings-lock-")).length, 1);
    await assert.rejects(acquireLocalLock(storage, "settings-lock", 0), { message: "Local lock timed out" });
    assert.deepEqual((await readdir(storage)).sort(), tickets.sort());
  } finally { await release(); }
});

test("the destination guard checks the connected peer before sending any request bytes", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const folder = join(build.storage, "runtime");
  await mkdir(folder, { recursive: true });
  let bytes = 0;
  const server = createTcpServer((socket) => socket.on("data", (chunk) => { bytes += chunk.length; }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  await writeFile(join(folder, "panel-binding.json"), JSON.stringify({ url: `http://127.0.0.1:${port}/`,
    instanceId: "deadbeef-0000-4000-8000-000000000000", pid: process.pid, mode: "managed" }));
  const result = await readHttp(`https://localhost:${port}/reveal`, {
    headers: {}, timeoutMs: 5_000, returnResponseHeaderValues: true, maxResponseBodyBytes: 10,
  }, new AbortController().signal, { method: "POST", path: "/reveal", body: Buffer.from("never sent") },
  panelDestinationGuard(build.storage));
  assert.equal(result.failure, "endpoint_not_allowed");
  assert.equal(bytes, 0);
});

test("local API calls do not take the panel state lock but wait for an unpublished listener", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const api = await fixture(t, (_req, res) => res.end("unrelated API"));
  const folder = join(build.storage, "runtime");
  const binding = join(folder, "panel-binding.json");
  const allow = panelDestinationGuard(build.storage);
  const apiPort = Number(new URL(api.url).port);
  const releaseState = await acquireLocalLock(folder, "panel-state");
  try {
    const result = await readHttp(api.url, {
      headers: {}, timeoutMs: 1_000, returnResponseHeaderValues: true, maxResponseBodyBytes: 32,
    }, new AbortController().signal, { method: "GET", path: "/" }, allow);
    assert.equal(result.failure, null);
    assert.equal(result.body, "unrelated API");

    const releaseLive = await acquireLocalLock(folder, "panel-live");
    try {
      await writeFile(binding, "invalid record");
      assert.equal(await allow("127.0.0.1", apiPort), false, "A live ticket without a usable binding is not proof of safety");
      const allowed = allow("127.0.0.1", apiPort);
      await sleep(40);
      const panelPort = apiPort === 65_535 ? apiPort - 1 : apiPort + 1;
      await writeFile(binding, JSON.stringify({ url: `http://127.0.0.1:${panelPort}/`,
        instanceId: "deadbeef-0000-4000-8000-000000000000", pid: process.pid, mode: "managed" }));
      assert.equal(await allowed, true, "A newly published binding identifies the different port");
      assert.equal(await allow("127.0.0.1", panelPort), false);
    } finally { await releaseLive(); }
  } finally { await releaseState(); }
});

test("managed lease accepts new signals while alive; a standalone or expired panel cannot be renewed", () => {
  let now = 0;
  const managed = panelLease(true, () => now);
  const standalone = panelLease(false, () => now);
  const id = (n) => `deadbeef-0000-4000-8000-00000000000${n}`;
  assert.equal(managed.receive(id(1)), true);
  now = 60_000;
  assert.equal(managed.receive(id(2)), true);
  now = 120_000;
  assert.equal(managed.receive(id(2)), false, "A persisted signal cannot renew twice");
  assert.equal(standalone.receive(id(3)), false);
  now = 300_000;
  assert.equal(standalone.expired(), true);
  assert.equal(managed.expired(), false);
  now = 360_000;
  assert.equal(managed.expired(), true);
  assert.equal(managed.receive(id(3)), false, "A late signal cannot revive the listener");
});

test("an existing manager renews a verified replacement without fetching its link again", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const client = await openServer(t, build);
  const url = await panelUrl(client);
  const old = await readPanelStatus(build);
  const manager = settingsPanelManager(build.storage, pathToFileURL(build.entrypoint).href, 100);
  build.beforeCleanup.push(() => manager.close());
  assert.equal(await manager.url(), url);

  await stopTestPanel(old);
  await sleep(250); // Let the existing manager tick without any on-demand lookup.
  assert.equal((await readPanelStatus(build)).instanceId, old.instanceId, "Keep-alive cannot start a replacement");
  await panelUrl(client);
  const replacement = await readPanelStatus(build);
  assert.notEqual(replacement.instanceId, old.instanceId);
  await client.finish();

  const signalPath = join(build.storage, "runtime", `panel-renew-${replacement.instanceId}`);
  const previous = await readFile(signalPath, "utf8");
  for (let i = 0; i < 30; i++) {
    await sleep(50);
    if (await readFile(signalPath, "utf8") !== previous) return;
  }
  assert.fail("The remaining manager did not renew the replacement");
});

async function manualPanel(build) {
  const processHandle = spawn(process.execPath, [build.entrypoint, "--settings"], {
    cwd: build.cwd, stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(processHandle, "close");
  build.beforeCleanup.push(async () => {
    if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill();
    await closed;
  });
  const lines = createInterface({ input: processHandle.stdout });
  const [url] = await once(lines, "line");
  assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*\/$/);
  return { url, closed };
}

test("standalone panel protects confirmed credential changes and reveals only the selected credential", limitTime, async (t) => {
  const fixtureServer = await fixture(t, (_req, res) => res.end());
  const build = await isolatedBuild(t);
  const { url } = await manualPanel(build);
  const record = await waitForPanel(build);
  assert.notEqual(new URL(url).port, new URL(fixtureServer.url).port);
  assert.equal(record.mode, "standalone");
  const client = await openServer(t, build);
  assert.equal(await panelUrl(client), url);
  assert.equal((await readdir(join(build.storage, "runtime"))).some((name) => name.startsWith("panel-renew-")), false);
  const getWrongHost = () => new Promise((resolve, reject) => {
    get(url, { headers: { Host: "unknown.example.test" } }, (res) => {
      res.resume(); resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(await getWrongHost(), 403);
  assert.equal((await fetch(new URL("save", url))).status, 405);
  assert.equal((await postForm(url, "save", {}, "https://foreign.example.test")).status, 403);
  assert.equal((await postForm(url, "save", {}, null)).status, 403);
  assert.equal((await postForm(url, "save", { value: "a".repeat(300_000) })).status, 413);
  assert.equal((await postForm(url, "save", { ticket: "unconfirmed" })).status, 409);
  assert.equal((await review(url, ordinaryForm({ httpBodyLimitBytes: "16777217" }))).status, 400);
  assert.equal((await review(url, ordinaryForm({ endpoint: url }))).status, 400);
  assert.equal((await review(url, ordinaryForm({ endpoint: `http://localhost:${new URL(url).port}/api` }))).status, 400);
  const fixtureKey = "synthetic-key-<em>";
  const metadata = { kind: "credential", alias: "sample", mode: "apiKey", origin: "https://example.test", headerName: "X-Sample" };
  const confirmation = await review(url, metadata);
  assert.match(await confirmation.clone().text(), /stored in plaintext/);
  const ticket = await formTicket(confirmation);
  await assert.rejects(readdir(historyPath(build)), { code: "ENOENT" });
  const saved = await postForm(url, "save", { ticket, value: fixtureKey });
  assert.equal(saved.status, 200);
  assert.equal((await saved.text()).includes("synthetic-key"), false);
  assert.equal((await (await fetch(url)).text()).includes("synthetic-key"), false);
  const beforeReveal = await readFile(settingsPath(build), "utf8");
  assert.equal((await fetch(new URL("reveal", url))).status, 405);
  assert.equal((await postForm(url, "reveal", { alias: "sample" }, null)).status, 403);
  assert.equal((await postForm(url, "reveal", { alias: "sample" }, "https://foreign.example.test")).status, 403);
  const revealed = await postForm(url, "reveal", { alias: "sample" });
  assert.equal(revealed.status, 200);
  assert.equal(revealed.headers.get("cache-control"), "no-store");
  assert.equal(revealed.headers.get("x-frame-options"), "DENY");
  assert.match(await revealed.text(), /synthetic-key-&lt;em&gt;/);
  assert.equal(await readFile(settingsPath(build), "utf8"), beforeReveal);
  assert.equal((await fetch(new URL("settings.json", url))).status, 404);
  assert.equal((await fetch(new URL("settings-history/1.json", url))).status, 404);
  for (const changed of [{ origin: "https://new.example.test" }, { headerName: "X-New" }, { mode: "bearer" }]) {
    const prior = await formTicket(await review(url, { ...metadata, ...changed }));
    assert.equal((await postForm(url, "save", { ticket: prior })).status, 400);
  }
  const replacement = await formTicket(await review(url, { ...metadata, mode: "basic" }));
  assert.equal((await postForm(url, "save", { ticket: replacement, username: "test-user", value: "test-password" })).status, 200);
  const cleared = await formTicket(await review(url, { kind: "remove", alias: "sample" }));
  assert.equal((await postForm(url, "save", { ticket: cleared })).status, 200);
  assert.equal((await postForm(url, "reveal", { alias: "sample" })).status, 404);
  assert.deepEqual((await readdir(historyPath(build))).sort(), ["1.json", "2.json", "3.json"]);
  assert.equal(await client.finish(), "");
});

test("panel saves update two running MCP instances without changing discovery or an in-flight request", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  let activeResponse;
  const started = Promise.withResolvers();
  const api = await fixture(t, (req, res) => {
    if (req.url === "/before") { activeResponse = res; started.resolve(); }
    else { res.setHeader("Content-Type", "text/plain"); res.end(req.url); }
  });
  const [first, second, isolated] = await Promise.all([openServer(t, build), openServer(t, build), openServer(t)]);
  const record = await waitForPanel(build); // No link call was needed to start it.
  const [firstUrl, secondUrl] = await Promise.all([panelUrl(first), panelUrl(second)]);
  assert.equal(firstUrl, record.url);
  assert.equal(secondUrl, firstUrl);
  assert.equal((await manualPanel(build)).url, firstUrl);
  const list = (await first.request("tools/list")).result.tools;
  readResult(await second.call(), "endpoint_not_configured");
  await saveOrdinary(firstUrl, { endpoint: `${api.url}/before`, httpBodyLimitBytes: "2" });
  const inFlight = first.call();
  await started.promise;
  const old = await formTicket(await review(firstUrl, ordinaryForm({ endpoint: `${api.url}/obsolete` })));
  await saveOrdinary(firstUrl, { endpoint: `${api.url}/after`, httpBodyLimitBytes: "32", timeoutMs: "10000",
    returnResponseHeaderValues: false, allowedResponseHeaders: "content-type, set-cookie" });
  assert.equal((await postForm(firstUrl, "save", { ticket: old })).status, 409);
  activeResponse.end("old");
  assert.equal(readResult(await inFlight, "body_limit_exceeded").body, "ol");
  for (const client of [first, second]) {
    const after = readResult(await client.call());
    assert.equal(after.body, "/after");
    assert.equal(after.bodyPolicy.limitBytes, 32);
    assert.equal(after.responseTimeoutPolicy.limitMs, 10_000);
    assert.equal(after.headerPolicy.valuesEnabled, false);
    assert.deepEqual(after.headerPolicy.allowedNames, ["content-type"]);
    assert.deepEqual((await client.request("tools/list")).result.tools, list);
  }
  readResult(await isolated.call(), "endpoint_not_configured");
  await saveOrdinary(firstUrl, {});
  readResult(await second.call(), "endpoint_not_configured");
  assert.equal((await first.call({ command: "not accepted" }, linkToolName)).error.code, -32602);
  await Promise.all([first.finish(), second.finish(), isolated.finish()]);
});

test("panel reads and link restarts never recover settings; MCP recovers without reconnecting", { timeout: 15_000 }, async (t) => {
  const build = await isolatedBuild(t);
  const api = await fixture(t, (_req, res) => res.end("fixture"));
  const first = await openServer(t, build);
  let url = await panelUrl(first);
  await saveOrdinary(url, { endpoint: api.url });
  assert.equal(readResult(await first.call()).body, "fixture");
  const old = await readPanelStatus(build);
  await unlink(settingsPath(build));
  assert.equal((await fetch(url)).status, 503);
  assert.deepEqual(await (await fetch(new URL("health", url))).json(), { instanceId: old.instanceId });
  assert.equal(await panelUrl(first), url);
  await stopTestPanel(old);
  assert.equal((await readPanelStatus(build)).instanceId, old.instanceId, "A missed keep-alive does not restart the panel");
  url = await panelUrl(first);
  assert.notEqual((await readPanelStatus(build)).instanceId, old.instanceId);
  assert.equal((await fetch(url)).status, 503);
  await assert.rejects(readFile(settingsPath(build)), { code: "ENOENT" });
  assert.deepEqual(await readdir(historyPath(build)), ["1.json"]);
  readResult(await first.call(), "endpoint_not_configured");
  await writeFile(settingsPath(build), "not valid json");
  assert.equal((await fetch(url)).status, 503);
  assert.equal(await readFile(settingsPath(build), "utf8"), "not valid json");
  assert.equal(readResult(await first.call()).body, "fixture");
  const backup = join(build.storage, "test-saved-settings");
  await rename(settingsPath(build), backup);
  await mkdir(settingsPath(build));
  const unavailable = readResult(await first.call(), "settings_unavailable");
  assertAbsentResponse(unavailable);
  assert.deepEqual(api.requests, [["GET", "/"], ["GET", "/"]]);
  await rm(settingsPath(build), { recursive: true });
  await rename(backup, settingsPath(build));
  assert.equal(readResult(await first.call()).body, "fixture");
  assert.match(await first.finish(), /replaced with a saved revision/);
});

test("directly edited panel destinations are blocked without changing settings; a bad link record does not weaken the block", limitTime, async (t) => {
  const api = await fixture(t, (_req, res) => res.end("unrelated api"));
  const build = await isolatedBuild(t);
  const client = await openServer(t, build);
  const url = await panelUrl(client);
  const port = new URL(url).port;
  const record = await readPanelStatus(build);
  await writeSettings(build, { endpoint: `http://localhost:${port}/reveal`, httpBodyLimitBytes: 812 });
  const active = await readFile(settingsPath(build), "utf8");
  await writeFile(statusPath(build), "invalid status record");
  try {
    const blocked = readResult(await client.call({ maxResponseBodyBytes: 5, returnResponseHeaderValues: false }), "endpoint_not_allowed");
    assertAbsentResponse(blocked);
    assert.equal(blocked.responseTimeMs, null);
    assert.equal(blocked.bodyPolicy.limitBytes, 812);
    assert.equal(blocked.headerPolicy.valuesEnabled, true);
    assert.equal(await readFile(settingsPath(build), "utf8"), active);
  } finally { await writeFile(statusPath(build), JSON.stringify(record)); }
  assert.equal(await panelUrl(client), url);
  await saveOrdinary(url, { endpoint: api.url });
  assert.equal(readResult(await client.call()).body, "unrelated api");
  assert.equal(await client.finish(), "");
});

test("link discovery replaces an unrelated service on a stale recorded port without stopping it", limitTime, async (t) => {
  const unrelated = await fixture(t, (_req, res) => res.end('{"instanceId":"unexpected"}'));
  const build = await isolatedBuild(t);
  await mkdir(join(build.storage, "runtime"), { recursive: true });
  await writeFile(statusPath(build), JSON.stringify({ url: `${unrelated.url}/`, mode: "managed", pid: process.pid,
    instanceId: "deadbeef-0000-4000-8000-000000000000" }));
  const client = await openServer(t, build);
  const url = await panelUrl(client);
  assert.notEqual(url, `${unrelated.url}/`);
  assert.equal((await fetch(unrelated.url)).status, 200);
  assert.ok(unrelated.requests.some(([, path]) => path === "/health"));
  assert.equal(await client.finish(), "");
});

test("panel publication failure does not disable the HTTP tool or advertise an unverified link", limitTime, async (t) => {
  const api = await fixture(t, (_req, res) => res.end("available"));
  const build = await isolatedBuild(t);
  await writeSettings(build, { endpoint: api.url });
  await mkdir(statusPath(build), { recursive: true });
  const client = await openServer(t, build);
  assert.deepEqual((await client.request("tools/list")).result.tools.map(({ name }) => name), [httpToolName, linkToolName]);
  const link = (await client.call({}, linkToolName)).result;
  assert.equal(link.isError, true);
  assert.equal(link.structuredContent, undefined);
  assert.match(link.content[0].text, /node dist\/index\.js --settings/);
  assert.equal(readResult(await client.call()).body, "available");
  assert.equal(await client.finish(), "");
});

test("MCP 2026 discovery lists both tools without an endpoint and keeps diagnostics off stdout", { timeout: 5_000 }, async (t) => {
  const { send, request, finish } = launchPostMate(await isolatedBuild(t));
  const params = { _meta: {
    "io.modelcontextprotocol/protocolVersion": modernProtocolVersion,
    "io.modelcontextprotocol/clientCapabilities": {},
  } };

  send({ jsonrpc: "synthetic_input_marker", id: 9, method: "server/discover" });
  const response = await request(1, "server/discover", params);
  const discovery = response.result;
  assert.ok(discovery, `No MCP discovery result (error code: ${response.error?.code})`);
  assert.deepEqual(discovery.supportedVersions, [modernProtocolVersion]);
  assert.equal(discovery._meta["io.modelcontextprotocol/serverInfo"].name, "postmate");
  assert.ok(discovery.capabilities.tools, "Expected the tools capability");
  assertCacheableResult(discovery, "server/discover");

  const listed = await request(2, "tools/list", params);
  assert.deepEqual(listed.result?.tools.map(({ name }) => name), [httpToolName, linkToolName]);
  assertCacheableResult(listed.result, "tools/list");
  assert.ok((await finish()) === "PostMate: MCP protocol or transport error.",
    "Expected only the fixed protocol diagnostic on stderr");
});

test("MCP 2025 initialize followed by tools/list matches Auggie discovery", { timeout: 5_000 }, async (t) => {
  const { send, request, finish } = launchPostMate(await isolatedBuild(t));
  const response = await request(1, "initialize", {
    protocolVersion: legacyProtocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1.0.0" },
  });

  const initialized = response.result;
  assert.ok(initialized, `No MCP initialize result (error code: ${response.error?.code})`);
  assert.equal(initialized.protocolVersion, legacyProtocolVersion);
  assert.equal(initialized.serverInfo.name, "postmate");
  assert.ok(initialized.capabilities.tools, "Expected the tools capability");

  send({ method: "notifications/initialized" });
  const listed = await request(2, "tools/list", {});
  assert.deepEqual(listed.result?.tools.map(({ name }) => name), [httpToolName, linkToolName]);
  assert.ok((await finish()) === "", "Expected no protocol diagnostics during legacy discovery");
});

test("credential schemas accept an alias and an HTTPS origin, not inline secrets", () => {
  const unexpectedValue = "synthetic_config_marker";
  const profile = {
    type: "bearer", origin: "https://API.example.test:443/", tokenEnv: "POSTMATE_API_TOKEN",
  };
  const profiles = { "my-api": profile };
  assert.deepEqual(credentialProfilesSchema.parse(profiles), {
    "my-api": { ...profile, origin: "https://api.example.test" },
  });
  assert.equal(credentialProfilesSchema.safeParse({
    "my-api": { ...profile, token: "synthetic" },
  }).success, false);

  for (const origin of [
    "http://api.example.test", "https://api.example.test/.",
    "https://user@api.example.test", "https://api.example.test/?q=test",
  ]) {
    assert.equal(credentialProfilesSchema.safeParse({ "my-api": { ...profile, origin } }).success, false);
  }

  const input = { credentialAlias: "my-api" };
  assert.deepEqual(credentialAliasInputSchema.parse(input), input);
  for (const field of ["token", "tokenEnv", "origin"]) {
    assert.equal(credentialAliasInputSchema.safeParse({ ...input, [field]: unexpectedValue }).success, false);
  }
});

test("startup creates entry-relative settings and ignores both process configuration and env files", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const http = await fixture(t, (_req, res) => res.end("unexpected"));
  const envFile = join(build.cwd, ".env");
  await writeFile(envFile, `POSTMATE_READ_URL=${http.url}/ignored\nPOSTMATE_HTTP_MAX_BODY_BYTES=1\n`);
  const first = await openServer(t, { ...build, envFile, env: { POSTMATE_READ_URL: `${http.url}/env` } });
  const empty = readResult(await first.call(), "endpoint_not_configured");
  assert.equal(empty.bodyPolicy.limitBytes, 10_485_760);
  assert.equal(JSON.parse(await readFile(settingsPath(build), "utf8")).endpoint, undefined);
  assert.deepEqual(await readdir(build.cwd), [".env"]);
  assert.deepEqual(http.requests, []);
  assert.equal(await first.finish(), "");

  const existing = join(build.storage, "existing.txt");
  await writeFile(existing, "fixture data");
  const second = await openServer(t, build);
  assert.equal(await readFile(existing, "utf8"), "fixture data");
  assert.equal(await second.finish(), "");
});

test("blocked local-data leaves MCP discoverable without overwriting data or echoing failures", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  await writeFile(build.storage, "do not overwrite");
  const client = await openServer(t, build);
  assert.deepEqual((await client.request("tools/list")).result.tools.map(({ name }) => name), [httpToolName, linkToolName]);
  const data = readResult(await client.call(), "settings_unavailable");
  assertAbsentResponse(data);
  assert.equal(data.responseTimeMs, null);
  assert.equal(data.bodyPolicy.limitBytes, 10_485_760);
  assert.equal((await client.call({}, linkToolName)).result.isError, true);
  assert.equal(await client.finish(), "PostMate: Settings could not be read or recovered.");
  assert.equal(await readFile(build.storage, "utf8"), "do not overwrite");
});

for (const revision of [modernProtocolVersion, legacyProtocolVersion]) {
  test(`${revision}: discovery, valid and invalid calls, and protocol errors`, limitTime, async (t) => {
    const body = '{ "greeting": "ż" }\n';
    const http = await fixture(t, (req, res) => {
      res.writeHead(Object.keys(req.headers).every((name) => ["host", "connection"].includes(name)) ? 200 : 500,
        { "Content-Type": "application/json" });
      res.end(body);
    });
    const client = await openServer(t, { settings: { endpoint: `${http.url}/configured` } }, revision);
    const listed = (await client.request("tools/list")).result;
    if (revision === modernProtocolVersion) assertCacheableResult(listed, "tools/list");
    assert.deepEqual(listed.tools.map(({ name }) => name), [httpToolName, linkToolName]);
    const tool = listed.tools.find(({ name }) => name === httpToolName);
    assert.match(tool.description, /get_settings_ui_url/);
    const schema = tool.inputSchema;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, ["method"]);
    assert.equal(schema.properties.headers.type, "object");
    assert.equal(schema.properties.headers.additionalProperties.type, "string");
    for (const input of [undefined, {}]) {
      const data = readResult(await client.call(input));
      assert.equal(data.code, 200);
      assert.equal(data.body, body);
      assert.equal(data.bodyPolicy.limitBytes, 10_485_760);
      assert.equal(data.responseTimeoutPolicy.limitMs, 30_000);
    }

    for (const input of [
      { url: "synthetic-argument-marker", timeoutMs: 4 }, { timeoutMs: "1234" },
      { followRedirects: true }, { timeoutMs: 1_800_001 }, { maxResponseBodyBytes: 10_485_761 },
    ]) {
      const data = readResult(await client.call(input), "invalid_arguments");
      assertAbsentResponse(data);
      assert.equal(data.responseTimeMs, null);
      assert.equal(data.responseTimeoutPolicy.limitMs, 30_000);
      assert.equal(data.bodyPolicy.limitBytes, 10_485_760);
      assert.equal(data.headerPolicy.valuesEnabled, true);
      assert.equal(data.error.message, "Invalid arguments for http_request. Check the tool input schema.");
    }
    for (const fields of [{ arguments: {} }, { name: httpToolName, arguments: [] }, { name: httpToolName, arguments: null },
      { name: httpToolName, arguments: 1 }, { name: retiredTool, arguments: {} }]) {
      const response = await client.request("tools/call", fields);
      assert.equal(response.result, undefined);
      assert.equal(response.error?.code, -32602);
    }
    assert.deepEqual(http.requests, [["GET", "/configured"], ["GET", "/configured"]]);
    await client.finish();
  });
}

test("custom request headers are sent unchanged, only for that call", limitTime, async (t) => {
  const received = [];
  const http = await fixture(t, (req, res) => {
    received.push([req.headers.host, req.headers.accept, req.headers["x-request-id"], req.headers["x-empty"]]);
    res.writeHead(200, { "X-Request-Id": "response-marker" });
    res.end("fixture response");
  });
  const host = new URL(http.url).host;
  const client = await openServer(t, { settings: {
    endpoint: `${http.url}/configured`, allowedResponseHeaders: ["X-Request-Id"],
  } });
  const accept = "application/json, text/plain;q=0.5";
  const requestId = "Synthetic-Request-Id/123";
  const omitted = readResult(await client.call({
    headers: { Accept: accept, "X-Request-Id": requestId, "X-Empty": "" },
    returnResponseHeaderValues: false,
  }));
  assert.equal(omitted.body, "fixture response");
  assert.equal(omitted.headers["x-request-id"].reason, "values_disabled");
  const empty = readResult(await client.call({ headers: {} }));
  assert.equal(empty.headers["x-request-id"], "response-marker");
  readResult(await client.call());
  assert.deepEqual(received, [
    [host, accept, requestId, ""], [host, undefined, undefined, undefined], [host, undefined, undefined, undefined],
  ]);
  assert.deepEqual(http.requests, Array.from({ length: 3 }, () => ["GET", "/configured"]));
  assert.equal(await client.finish(), "");
});

test("invalid custom request headers are rejected without sending HTTP", limitTime, async (t) => {
  const http = await fixture(t, (_req, res) => res.end("unexpected request"));
  const client = await openHttpServer(t, { url: http.url });
  const reserved = {
    hOsT: "different.example.test", "Content-Length": "0", "Transfer-Encoding": "chunked",
    Trailer: "X-Example", Connection: "close", "Keep-Alive": "timeout=2", TE: "trailers",
    Upgrade: "example", Expect: "100-continue",
  };
  const rejected = [
    ...Object.entries(reserved).map(([name, value]) => ({ [name]: value })),
    null, [], "not an object", { "X-Number": 1 }, { Accept: ["application/json"] },
    { "invalid name": "synthetic" }, { "X-Example": "first\r\nsecond" },
    { Accept: "application/json", accept: "application/json" },
  ];
  for (const headers of rejected) {
    const data = readResult(await client.call({ headers, returnResponseHeaderValues: false }), "invalid_arguments");
    assertAbsentResponse(data);
    assert.equal(data.responseTimeMs, null);
    assert.equal(data.headerPolicy.valuesEnabled, true);
    assert.equal(data.error.message, "Invalid arguments for http_request. Check the tool input schema.");
  }
  assert.deepEqual(http.requests, []);
  assert.equal(await client.finish(), "");
});

test("response names stay visible while policy, overrides and protected headers govern values", limitTime, async (t) => {
  const responseDate = "Mon, 30 Nov 2026 19:00:00 GMT";
  const http = await fixture(t, (_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/plain", "Retry-After": "2", Date: responseDate, "X-Test-Id": "fixture",
      "Set-Cookie": "synthetic-fixture=sample; HttpOnly",
    });
    res.end("header policy");
  });
  const defaultClient = await openHttpServer(t, { url: http.url });
  const byDefault = readResult(await defaultClient.call());
  assert.equal(await defaultClient.finish(), "");

  const client = await openHttpServer(t, { url: http.url, returnResponseHeaderValues: false });
  const omitted = readResult(await client.call());
  const enabled = readResult(await client.call({ returnResponseHeaderValues: true }));
  assert.deepEqual(byDefault.headers, enabled.headers);
  assert.deepEqual(byDefault.headerPolicy, enabled.headerPolicy);
  assert.deepEqual(Object.keys(omitted.headers), Object.keys(enabled.headers));
  assert.equal(omitted.headerPolicy.valuesEnabled, false);
  assert.equal(enabled.headerPolicy.valuesEnabled, true);
  assert.deepEqual(enabled.headerPolicy.allowedNames, ["content-type", "retry-after", "date"]);
  assert.match(enabled.headerPolicy.hint, /returnResponseHeaderValues/);
  assert.match(enabled.headerPolicy.hint, /allowedResponseHeaders/);
  assert.match(enabled.headerPolicy.hint, /content-type, retry-after, date/);
  assert.equal(enabled.headers["content-type"], "text/plain");
  assert.equal(enabled.headers["retry-after"], "2");
  assert.equal(byDefault.headers.date, responseDate);
  assert.equal(omitted.headers.date.reason, "values_disabled");
  assert.deepEqual(omitted.headers["content-type"], {
    omitted: true, reason: "values_disabled",
    message: "Value omitted by the MCP server: response header values are disabled for this call. See headerPolicy for details.",
  });
  assert.deepEqual(enabled.headers["x-test-id"], {
    omitted: true, reason: "not_allowlisted",
    message: "Value omitted by the MCP server: this header is not on the configured allowlist.",
  });
  assert.deepEqual(enabled.headers["set-cookie"], {
    omitted: true, reason: "protected_header",
    message: "Value omitted by the MCP server: this header may contain credentials and is always protected.",
  });
  assert.deepEqual(omitted.headers["set-cookie"], enabled.headers["set-cookie"]);
  assert.equal(await client.finish(), "");

  for (const allowlist of [[" X-Test-Id", "SET-COOKIE", "x-test-id "], []]) {
    const custom = await openHttpServer(t, { url: http.url, allowedResponseHeaders: allowlist });
    const data = readResult(await custom.call());
    assert.equal(data.headerPolicy.valuesEnabled, true);
    assert.deepEqual(data.headerPolicy.allowedNames, allowlist.length ? ["x-test-id"] : []);
    assert.equal(data.headers["set-cookie"].reason, "protected_header");
    assert.equal(data.headers["content-type"].reason, "not_allowlisted");
    assert.equal(data.headers.date.reason, "not_allowlisted");
    if (allowlist.length) assert.equal(data.headers["x-test-id"], "fixture");
    else assert.equal(data.headers["x-test-id"].reason, "not_allowlisted");
    const explicitFalse = readResult(await custom.call({ returnResponseHeaderValues: false }));
    assert.equal(explicitFalse.headers["x-test-id"].reason, "values_disabled");
    assert.equal(await custom.finish(), "");
  }
});

test("per-call body limit may only be lowered; timeout may be raised", limitTime, async (t) => {
  const body = "a".repeat(2_097_153);
  const http = await fixture(t, (_req, res) => res.end(body));
  const client = await openHttpServer(t, { url: http.url, timeoutMs: 45_000, limit: 2_097_152 });
  const limited = readResult(await client.call(), "body_limit_exceeded");
  assert.equal(limited.bodyPolicy.limitBytes, 2_097_152);
  assert.ok(limited.body === body.slice(0, -1), "Expected the prefix within the default byte limit");
  const expanded = readResult(await client.call({ maxResponseBodyBytes: 3_145_728 }), "invalid_arguments");
  assert.equal(expanded.bodyPolicy.limitBytes, 2_097_152);
  assertAbsentResponse(expanded);
  assert.equal(expanded.responseTimeoutPolicy.limitMs, 45_000);
  assert.match(expanded.bodyPolicy.hint, /httpBodyLimitBytes.*10485760.*maxResponseBodyBytes/);
  assert.match(expanded.responseTimeoutPolicy.hint, /timeoutMs.*1800000/);
  assert.equal(await client.finish(), "");

  const maximum = await openHttpServer(t, { url: http.url, limit: 10_485_760 });
  assert.equal(readResult(await maximum.call()).bodyPolicy.limitBytes, 10_485_760);
  const data = readResult(await maximum.call({ maxResponseBodyBytes: 10_485_760, timeoutMs: 1_800_000 }));
  assert.equal(data.bodyPolicy.limitBytes, 10_485_760);
  assert.equal(data.responseTimeoutPolicy.limitMs, 1_800_000);
  assert.equal(await maximum.finish(), "");
});

test("decodes first charset declarations strictly, with default UTF-8 and BOM handling", limitTime, async (t) => {
  const cp1250 = Buffer.from([0xbf]);
  const utf8 = Buffer.from("ż");
  const first = 'text/plain; note="semi;colon"; Charset="Windows-1250"; charset=UTF-8';
  const cases = [
    [["Content-Type", 'text/plain; Charset="Windows-1250"'], cp1250, "ż"],
    [["Content-Type", first, "Content-Type", "text/plain; charset=UTF-8"], cp1250, "ż", null, first],
    [["Content-Type", "text/plain", "Content-Type", "text/plain; charset=invalid"], utf8, "ż", null, "text/plain"],
    [["Content-Type", "", "Content-Type", "text/plain; charset=invalid"], utf8, "ż", null, ""],
    [["Content-Type", "text/plain; charset=invalid", "Content-Type", "text/plain; charset=UTF-8"], utf8, null, "unsupported_charset"],
    [["Content-Type", 'text/plain; charset=""; charset=UTF-8'], utf8, null, "unsupported_charset"],
    [["Content-Type", 'text/plain; charset="UTF-8'], utf8, null, "unsupported_charset"],
    [["Content-Type", "text/plain; charset; charset=UTF-8"], utf8, null, "unsupported_charset"],
    [["Content-Type", "text/plain; charset=utf8"], Buffer.from([0xff]), null, "invalid_utf8"],
    [["Content-Type", "text/plain; charset=utf-16le"], Buffer.from([0x41]), null, "invalid_body_encoding"],
    [["Content-Encoding", "iDeNtItY"], Buffer.from("\ufeffa\ufeffb"), "a\ufeffb"],
    [["Content-Type", "text/plain; charset=unknown", "Content-Encoding", "absolutely-unknown"], null, ""],
    [["Content-Type", "text/plain; charset=unknown", "Content-Length", "0"], Buffer.alloc(0), ""],
  ];
  let index = 0;
  const http = await fixture(t, (_req, res) => {
    const [headers, bytes] = cases[index++];
    res.writeHead(bytes === null ? 204 : 200, headers);
    res.end(bytes ?? undefined);
  });
  const client = await openHttpServer(t, { url: http.url });
  for (const [index, [, bytes, body, failure, visibleType]] of cases.entries()) {
    const data = readResult(await client.call({
      returnResponseHeaderValues: visibleType !== undefined,
      ...(index === 0 && { maxResponseBodyBytes: 1 }),
    }), failure);
    assert.equal(data.code, bytes === null ? 204 : 200);
    assert.equal(data.body, body);
    if (visibleType !== undefined) assert.equal(data.headers["content-type"], visibleType);
    if (index === 0) assert.equal(data.headers["content-type"].reason, "values_disabled");
  }
  assert.equal(await client.finish(), "");
});

test("counts decompressed bytes and returns only the valid text prefix for limit errors", limitTime, async (t) => {
  const utf8 = Buffer.from("Aż");
  const cases = [
    ["GZip", gzipSync(utf8), "utf-8", 3, "Aż", null],
    ["gzip", gzipSync(utf8), "utf-8", 2, "A", "body_limit_exceeded"],
    ["deflate", deflateSync(Buffer.from("A💡", "utf16le")), "utf-16le", 5, "A", "body_limit_exceeded"],
    ["gzip, Br", brotliCompressSync(gzipSync(utf8)), "utf-8", 3, "Aż", null],
    ["br", brotliCompressSync(Buffer.from([0x41, 0xff, 0x42, 0x43])), "utf-8", 3, "A", "body_limit_exceeded"],
    ["gzip", Buffer.from("not compressed"), "utf-8", 50, null, "response_decompression_failed", "Z_DATA_ERROR"],
    ["br", Buffer.from([255, 255, 255, 255]), "utf-8", 50, null, "response_decompression_failed", "ERR__ERROR_FORMAT_PADDING_2"],
  ];
  let index = 0;
  const http = await fixture(t, (_req, res) => {
    const [coding, bytes, charset] = cases[index++];
    res.writeHead(201, { "Content-Encoding": coding, "Content-Type": `text/plain; charset=${charset}`,
      "X-Test-Id": "body-bytes", "Set-Cookie": "synthetic-fixture=sample" });
    res.end(bytes);
  });
  const client = await openHttpServer(t, { url: http.url });
  for (const [, , charset, maxResponseBodyBytes, body, failure, causeCode] of cases) {
    const data = readResult(await client.call({ maxResponseBodyBytes, returnResponseHeaderValues: true }), failure);
    assert.equal(data.code, 201);
    assert.equal(data.body, body);
    assert.equal(data.error?.causeCode, causeCode);
    assert.equal(data.bodyPolicy.limitBytes, maxResponseBodyBytes);
    assert.equal(data.headers["content-type"], `text/plain; charset=${charset}`);
    assert.equal(data.headers["set-cookie"].reason, "protected_header");
    assert.equal(data.headers["x-test-id"].reason, "not_allowlisted");
    if (failure === "body_limit_exceeded") {
      assert.equal(data.error.message, `Response body exceeded the effective limit of ${maxResponseBodyBytes} bytes. ${data.bodyPolicy.hint}`);
    }
  }
  assert.equal(await client.finish(), "");
});

test("rejects final encoding declarations before reading a stalled body, in priority order", limitTime, async (t) => {
  const cases = [
    [{ "Content-Type": "text/plain; charset=unsupported; charset=UTF-8" }, "unsupported_charset"],
    [{ "Content-Encoding": "gzip, unknown" }, "unsupported_content_encoding"],
    [{ "Content-Encoding": "gzip,,br" }, "unsupported_content_encoding"],
    [{ "Content-Encoding": "unknown", "Content-Type": "text/plain; charset=unsupported" }, "unsupported_content_encoding"],
  ];
  let index = 0;
  let closed;
  const http = await fixture(t, (_req, res) => {
    const [headers] = cases[index++];
    res.once("close", closed.resolve);
    res.writeHead(202, { ...headers, "Content-Length": "10" });
    res.flushHeaders();
  });
  const client = await openHttpServer(t, { url: http.url });
  for (const [headers, failure] of cases) {
    closed = Promise.withResolvers();
    const data = readResult(await client.call({ timeoutMs: 60_000, returnResponseHeaderValues: false }), failure);
    await closed.promise;
    assert.equal(data.code, 202);
    assert.equal(data.body, null);
    for (const name of Object.keys(headers)) assert.equal(data.headers[name.toLowerCase()].reason, "values_disabled");
  }
  assert.equal(await client.finish(), "");
});

test("deadline aborts a stalled exchange and only keeps final response data actually read", limitTime, async (t) => {
  let sendHeaders = true;
  let closed;
  const http = await fixture(t, (_req, res) => {
    res.once("close", closed.resolve);
    if (sendHeaders) {
      res.writeHead(206, { "Content-Type": "text/plain", "X-Test-Id": "stall" });
      res.write(Buffer.from([0x41, 0xc5])); // A and an incomplete UTF-8 character
    }
  });
  const client = await openHttpServer(t, { url: http.url, timeoutMs: 60_000 });
  for (const haveHeaders of [true, false]) {
    sendHeaders = haveHeaders;
    closed = Promise.withResolvers();
    const data = readResult(await client.call({ timeoutMs: 600, returnResponseHeaderValues: true }), "timeout");
    await closed.promise;
    assert.equal(data.responseTimeoutPolicy.limitMs, 600);
    assert.equal(data.error.message, `Request timed out (effective timeout: 600 ms). ${data.responseTimeoutPolicy.hint}`);
    assert.equal(data.bodyPolicy.limitBytes, defaultHttpBodyLimit);
    assert.equal(data.headerPolicy.valuesEnabled, true);
    if (haveHeaders) {
      assert.equal(data.body, "A");
      assert.equal(data.code, 206);
      assert.equal(data.headers["content-type"], "text/plain");
      assert.equal(data.headers["x-test-id"].reason, "not_allowlisted");
    } else {
      assertAbsentResponse(data);
    }
  }
  assert.equal(await client.finish(), "");
});

test("a final response with no header fields returns an empty header map", limitTime, async (t) => {
  const http = await fixture(t, (req) => req.socket.end("HTTP/1.0 200 OK\r\n\r\nheaderless response"));
  const client = await openHttpServer(t, { url: http.url });
  const data = readResult(await client.call({ returnResponseHeaderValues: true }));
  assert.equal(data.code, 200);
  assert.deepEqual(data.headers, {});
  assert.equal(data.body, "headerless response");
  assert.equal(await client.finish(), "");
});

test("a dropped connection before final headers returns a structured network failure", limitTime, async (t) => {
  const http = await fixture(t, (req) => req.socket.destroy());
  const client = await openHttpServer(t, { url: http.url });
  const data = readResult(await client.call(), "http_exchange_failed");
  assertAbsentResponse(data);
  assert.equal(data.error.causeCode, "ECONNRESET");
  assert.ok(data.responseTimeMs >= 0);
  assert.equal(await client.finish(), "");
});

for (const revision of [modernProtocolVersion, legacyProtocolVersion]) {
  test(`${revision}: cancelling one in-flight call aborts its response, not the concurrent call`, limitTime, async (t) => {
    const firstStarted = Promise.withResolvers();
    const firstClosed = Promise.withResolvers();
    const secondStarted = Promise.withResolvers();
    let count = 0;
    const http = await fixture(t, (_req, res) => {
      if (++count === 1) {
        res.once("close", firstClosed.resolve);
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("first call prefix");
        firstStarted.resolve();
      } else {
        secondStarted.resolve(res);
      }
    });
    const client = await openHttpServer(t, { url: http.url, revision });
    client.sendCall(901, { timeoutMs: 60_000 });
    await firstStarted.promise;
    client.sendCall(903, { timeoutMs: 60_000 });
    const other = await secondStarted.promise;
    client.cancel(901);
    await firstClosed.promise;
    other.end("second call completed");
    assert.equal(readResult(await client.receive(903)).body, "second call completed");
    assert.equal((await client.request("tools/list")).result.tools[0].name, httpToolName);
    assert.equal(await client.finish(), "");
  });

  test(`${revision}: stdin EOF aborts pending HTTP before headers and sends no response`, limitTime, async (t) => {
    const started = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    const http = await fixture(t, (_req, res) => {
      res.once("close", aborted.resolve);
      started.resolve();
    });
    const client = await openHttpServer(t, { url: http.url, revision });
    client.sendCall(902, { timeoutMs: 60_000 });
    await started.promise;
    const [diagnostics] = await Promise.all([client.finish(), aborted.promise]);
    assert.equal(diagnostics, "");
  });
}

test("3xx responses are final and do not trigger a second HTTP request", limitTime, async (t) => {
  const target = await fixture(t, (_req, res) => res.end("unexpected follow-up"));
  const cases = [
    [301, [`${target.url}/other-origin`]],
    [302, ["/same-origin", "/second-location"]],
    [303, ["http://["]],
    [307, []],
    [308, ["", "/same-origin"]],
    [304, ["/same-origin"]],
  ];
  let index = 0;
  const http = await fixture(t, (req, res) => {
    if (req.url !== "/configured") return res.end("unexpected follow-up");
    const [status, locations] = cases[index++];
    res.writeHead(status, locations.flatMap((value) => ["Location", value]));
    res.end(status === 304 ? undefined : "redirect response");
  });
  const client = await openHttpServer(t, { url: `${http.url}/configured`, allowedResponseHeaders: ["Location"] });
  for (const [status, locations] of cases) {
    const data = readResult(await client.call());
    assert.equal(data.code, status);
    assert.equal(data.body, status === 304 ? "" : "redirect response");
    assert.equal(data.headers.location, locations[0]);
    assert.deepEqual(http.requests.splice(0), [["GET", "/configured"]]);
    assert.deepEqual(target.requests, []);
  }
  assert.equal(await client.finish(), "");
});

const httpMethods = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
const bodyMethods = ["POST", "PUT", "PATCH"];
const defaultHttpBodyLimit = 10 * 1024 * 1024;
const rawBody = (data, encoding = "utf8") => ({ type: "raw", encoding, data });

async function requestBytes(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function openHttpServer(t, { url, limit, revision, ...settings }) {
  return openServer(t, { settings: { endpoint: url, httpBodyLimitBytes: limit, ...settings } }, revision);
}

async function httpCall(client, args, failure = null) {
  const response = await client.call(args, httpToolName);
  const data = readResult(response, failure);
  assert.deepEqual(response.result.content, []);
  return data;
}

test("both tools keep their schemas without an endpoint and HTTP reports a configuration failure", limitTime, async (t) => {
  const http = await fixture(t, (_req, res) => res.end("unexpected request"));
  for (const revision of [modernProtocolVersion, legacyProtocolVersion]) {
    const unconfigured = await openServer(t, {}, revision);
    const configured = await openHttpServer(t, { url: http.url, revision });
    const { tools } = (await unconfigured.request("tools/list")).result;
    assert.deepEqual(tools, (await configured.request("tools/list")).result.tools);
    const data = await httpCall(unconfigured, { method: "DELETE" }, "endpoint_not_configured");
    assertAbsentResponse(data);
    assert.equal(data.responseTimeMs, null);
    assert.match(data.error.message, /settings panel/);
    assert.equal((await unconfigured.call({}, "unknown_tool")).error?.code, -32602);
    assert.equal(await unconfigured.finish(), "");
    assert.equal(await configured.finish(), "");
  }
  assert.deepEqual(http.requests, []);
});

function assertInvalidHttp(data, { limit = defaultHttpBodyLimit, timeoutMs = 30_000, valuesEnabled = true } = {}) {
  assertAbsentResponse(data);
  assert.equal(data.responseTimeMs, null);
  assert.equal(data.bodyPolicy.limitBytes, limit);
  assert.equal(data.responseTimeoutPolicy.limitMs, timeoutMs);
  assert.equal(data.headerPolicy.valuesEnabled, valuesEnabled);
  assert.equal(data.error.message, "Invalid arguments for http_request. Check the tool input schema.");
}

for (const revision of [modernProtocolVersion, legacyProtocolVersion]) {
  test(`${revision}: http_request discovery, writes, and malformed MCP calls`, limitTime, async (t) => {
    const http = await fixture(t, (_req, res) => res.end("created"));
    const client = await openHttpServer(t, { url: `${http.url}/fixed`, limit: 1234, revision });
    const { tools } = (await client.request("tools/list")).result;
    const tool = tools.find(({ name }) => name === httpToolName);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.required, ["method"]);
    const { properties } = tool.inputSchema;
    assert.deepEqual(Object.keys(properties).sort(), [
      "body", "credentialAlias", "headers", "maxResponseBodyBytes", "method", "query", "returnResponseHeaderValues", "timeoutMs",
    ]);
    assert.equal(properties.credentialAlias.pattern, "^[a-z][a-z0-9-]{0,63}$");
    assert.deepEqual(properties.method.enum, httpMethods);
    assert.equal(properties.maxResponseBodyBytes.maximum, 16_777_216);
    assert.equal((await httpCall(client, { method: "POST" })).body, "created");
    for (const args of [undefined, {}]) {
      assertInvalidHttp(await httpCall(client, args, "invalid_arguments"), { limit: 1234 });
    }
    for (const args of [null, [], 1, "synthetic"]) {
      const response = await client.call(args, httpToolName);
      assert.equal(response.result, undefined);
      assert.equal(response.error?.code, -32602);
    }
    assert.deepEqual(http.requests, [["POST", "/fixed"]]);
    assert.equal(await client.finish(), "");
  });
}

test("http_request sends all methods to the configured target and keeps header policies separate", limitTime, async (t) => {
  const received = [];
  const http = await fixture(t, async (req, res) => {
    received.push([req.headers, await requestBytes(req)]);
    res.setHeader("Content-Type", "text/plain");
    res.setHeader("X-Synthetic", "response-value");
    res.setHeader("Set-Cookie", "synthetic-fixture=sample");
    res.statusCode = 404;
    if (req.method === "HEAD") {
      res.setHeader("Content-Encoding", "not-a-coding");
      res.setHeader("Content-Length", "999");
      res.end();
    } else res.end("response");
  });
  const client = await openHttpServer(t, { url: `${http.url}/fixed`, limit: 100 });
  for (const method of httpMethods) {
    const valuesEnabled = method !== "GET";
    const data = await httpCall(client, {
      method, headers: { "X-Synthetic": "Synthetic/1", "X-Empty": "" }, returnResponseHeaderValues: valuesEnabled,
    });
    assert.equal(data.code, 404);
    assert.equal(data.body, method === "HEAD" ? "" : "response");
    assert.equal(data.headerPolicy.valuesEnabled, valuesEnabled);
    assert.equal(data.headers["set-cookie"].reason, "protected_header");
    assert.equal(data.headers["x-synthetic"].reason, valuesEnabled ? "not_allowlisted" : "values_disabled");
    if (valuesEnabled) assert.equal(data.headers["content-type"], "text/plain");
    const [headers, bytes] = received.at(-1);
    assert.equal(headers["x-synthetic"], "Synthetic/1");
    assert.equal(headers["x-empty"], "");
    assert.equal(headers["content-type"], undefined);
    assert.equal(headers["transfer-encoding"], undefined);
    assert.equal(bytes.length, 0);
    if (bodyMethods.includes(method)) assert.equal(headers["content-length"], "0");
  }
  for (const args of [{ headers: {}, timeoutMs: 1 }, { timeoutMs: 1_800_000 }]) {
    const response = await client.call({ method: "GET", ...args }, httpToolName);
    assert.equal(response.result.structuredContent.responseTimeoutPolicy.limitMs, args.timeoutMs);
    // A timeout as short as 1 ms may occur before the fixture receives the request.
    if (args.timeoutMs === 1_800_000) assert.equal(received.at(-1)[0]["x-synthetic"], undefined);
  }
  assert.deepEqual(http.requests.slice(0, httpMethods.length), httpMethods.map((method) => [method, "/fixed"]));
  assert.equal(await client.finish(), "");
});

test("http_request rejects invalid arguments atomically before sending HTTP", limitTime, async (t) => {
  const http = await fixture(t, (_req, res) => res.end("ok"));
  const client = await openHttpServer(t, {
    url: http.url, limit: 1024, timeoutMs: 9876, returnResponseHeaderValues: false,
  });
  const get = (field, values) => values.map((value) => ({ method: "GET", [field]: value }));
  const post = (bodies) => bodies.map((body) => ({ method: "POST", body }));
  const mp = (parts) => ({ type: "multipart", parts });
  const text = { type: "text", name: "sample", value: "synthetic" };
  const file = { type: "file", name: "sample", filename: "sample.bin", data: "AA==" };
  const badPairs = [null, {}, "synthetic", ["x"], [["x"]], [["x", "y", "z"]], [[1, "x"]], [["x", 1]]];
  const rejected = [
    { method: "GET", url: "synthetic-argument-marker", timeoutMs: 12, maxResponseBodyBytes: 1, returnResponseHeaderValues: true },
    { method: "GET", followRedirects: true },
    ...get("method", ["TRACE", "get", "", 1, null]),
    ...get("query", badPairs),
    ...get("headers", [null, [], "synthetic", { Accept: 1 }, { "invalid name": "synthetic" },
      { "X-Test": "first\r\nsecond" }, { Accept: "text/plain", accept: "text/plain" },
      ...["hOsT", "Content-Length", "Transfer-Encoding", "Trailer", "Connection", "Keep-Alive", "TE", "Upgrade", "Expect"]
        .map((field) => ({ [field]: "synthetic" }))]),
    ...httpMethods.filter((method) => !bodyMethods.includes(method)).map((method) => ({ method, body: rawBody("") })),
    ...post([null, [], "synthetic", {}, { type: "unsupported" }, { type: "json" }, { type: "json", value: null, extra: 1 },
      { type: "urlencoded" }, ...badPairs.map((fields) => ({ type: "urlencoded", fields })),
      { type: "multipart" }, mp([]), mp(null), mp([null]), mp([{}]), mp([{ type: "text", name: "sample" }]),
      mp([{ ...text, extra: true }]), mp([{ type: "file", name: "sample", filename: "sample.bin" }]),
      ...["", 'bad"name', "bad\\name", "ż", "name\r\n"].map((name) => mp([{ ...text, name }])),
      ...["", "nested/sample.bin", "nested\\sample.bin", 'bad"name', "bad\x7f"].map((filename) => mp([{ ...file, filename }])),
      ...["text", "text/", "text/*", "text /plain", "text/plain; charset=utf-8", "text/plain\n"].map((contentType) => mp([{ ...file, contentType }])),
      mp([{ ...file, data: "AB==" }]),
      { type: "raw", data: "sample" }, { type: "raw", encoding: "ascii", data: "sample" },
      { type: "raw", encoding: "utf8" }, rawBody(1),
      ...["_w==", "-w==", "A", "Zg=", "Zg", "AB==", "AAB=", "Zg===", "Zg==\n", "Z g=", "data:text/plain;base64,Zg=="]
        .map((value) => rawBody(value, "base64"))]),
    { method: "POST", body: mp([text]), headers: { "cOnTeNt-TyPe": "multipart/form-data" } },
    ...get("timeoutMs", [0, -1, 1_800_001, 1.5, "1", null, true]),
    ...get("maxResponseBodyBytes", [0, -1, 1025, 2.5, "1", null, []]),
    ...get("returnResponseHeaderValues", [0, "false", null]),
  ];
  for (const [index, args] of rejected.entries()) {
    await t.test(`invalid tool input ${index + 1}`, async () => {
      const data = await httpCall(client, args, "invalid_arguments");
      assertInvalidHttp(data, { limit: 1024, timeoutMs: 9876, valuesEnabled: false });
    });
  }
  assert.deepEqual(http.requests, []);
  const fallback = await httpCall(client, { method: "GET" });
  assert.equal(fallback.headerPolicy.valuesEnabled, false);
  assert.equal(fallback.responseTimeoutPolicy.limitMs, 9876);
  const override = await httpCall(client, { method: "GET", returnResponseHeaderValues: true });
  assert.equal(override.headerPolicy.valuesEnabled, true);
  assert.deepEqual(Object.keys(fallback.headers), Object.keys(override.headers));
  assert.equal(await client.finish(), "");
});

test("http_request appends ordered form-encoded query pairs without rewriting the configured target", limitTime, async (t) => {
  const http = await fixture(t, (_req, res) => res.end());
  const cases = [
    ["/items%20a", [["page", "2"], ["q", "c d"], ["q", "e+f"]], "/items%20a?page=2&q=c+d&q=e%2Bf"],
    ["/items&", [["", ""], ["ą&+", "a b"], ["", "&"]], "/items&?=&%C4%85%26%2B=a+b&=%26"],
  ];
  for (const [target, query, appended] of cases) {
    const client = await openHttpServer(t, { url: http.url + target });
    await httpCall(client, { method: "GET", query });
    await httpCall(client, { method: "GET" });
    await httpCall(client, { method: "GET", query: [] });
    assert.deepEqual(http.requests.splice(0), [["GET", appended], ["GET", target], ["GET", target]]);
    assert.equal(await client.finish(), "");
  }
});

const multipartBody = {
  type: "multipart", parts: [
    { type: "text", name: "sample", value: "Zażółć gęślą jaźń" },
    { type: "file", name: "sample", filename: "data.bin", data: "AP+A", contentType: "application/x-fixture" },
    { type: "file", name: "empty", filename: "empty.bin", data: "" },
  ],
};

function expectedMultipart(boundary) {
  const delimiter = `--${boundary}\r\n`;
  const text = Buffer.from(delimiter + "Content-Disposition: form-data; name=\"sample\"\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n\r\nZażółć gęślą jaźń\r\n");
  const file = Buffer.from(delimiter + "Content-Disposition: form-data; name=\"sample\"; filename=\"data.bin\"\r\n" +
    "Content-Type: application/x-fixture\r\n\r\n");
  const empty = Buffer.from("\r\n" + delimiter + "Content-Disposition: form-data; name=\"empty\"; filename=\"empty.bin\"\r\n" +
    `Content-Type: application/octet-stream\r\n\r\n\r\n--${boundary}--\r\n`);
  return Buffer.concat([text, file, Buffer.from([0, 255, 128]), empty]);
}

const encodedBodyCases = [
  { method: "POST", body: { type: "json", value: { name: "ż" } }, type: "application/json", expected: Buffer.from('{"name":"ż"}') },
  { method: "PUT", body: { type: "urlencoded", fields: [["", ""], ["x", "ż + &"], ["x", "b"]] },
    type: "application/x-www-form-urlencoded", expected: Buffer.from("=&x=%C5%BC+%2B+%26&x=b") },
  { method: "PATCH", body: rawBody("ż\n\0"), type: "text/plain; charset=utf-8", expected: Buffer.from("ż\n\0") },
  { method: "POST", body: rawBody("AP+A/w==", "base64"), type: "application/octet-stream", expected: Buffer.from([0, 255, 128, 255]) },
];

function assertSentBody({ headers, bytes }, expected, contentType) {
  assert.deepEqual(bytes, expected);
  assert.equal(headers["content-length"], String(expected.length));
  assert.equal(headers["content-type"], contentType);
  assert.equal(headers["transfer-encoding"], undefined);
}

test("http_request encodes JSON, ordered form fields, multipart and raw bodies on the wire", limitTime, async (t) => {
  let received;
  const http = await fixture(t, async (req, res) => {
    received = { headers: req.headers, bytes: await requestBytes(req) };
    res.end();
  });
  const client = await openHttpServer(t, { url: http.url });
  const patch = [{ op: "replace", path: "/name", value: "ż" }];
  const cases = [
    ...encodedBodyCases,
    { method: "PATCH", body: { type: "json", value: patch }, headers: { "cOnTeNt-TyPe": "application/json-patch+json" },
      type: "application/json-patch+json", expected: Buffer.from(JSON.stringify(patch)) },
    ...[23, true, '{"name":"sample"}', null, JSON.parse('{"__proto__":{"field":1}}')].map((value) => ({
      method: "POST", body: { type: "json", value }, type: "application/json", expected: Buffer.from(JSON.stringify(value)),
    })),
    { method: "POST", body: { type: "urlencoded", fields: [] }, type: "application/x-www-form-urlencoded", expected: Buffer.alloc(0) },
    { method: "POST", body: rawBody(""), type: "text/plain; charset=utf-8", expected: Buffer.alloc(0) },
    { method: "POST", body: rawBody("", "base64"), type: "application/octet-stream", expected: Buffer.alloc(0) },
    { method: "POST", body: rawBody("AP+A", "base64"), type: "application/octet-stream", expected: Buffer.from([0, 255, 128]) },
  ];
  for (const { type, expected, ...args } of cases) {
    await httpCall(client, args);
    assertSentBody(received, expected, type);
  }
  await httpCall(client, { method: "POST", body: multipartBody });
  const contentType = received.headers["content-type"];
  const match = /^multipart\/form-data; boundary=(postmate-[a-f0-9]{36})$/.exec(contentType);
  assert.ok(match, "Expected a generated multipart boundary");
  assertSentBody(received, expectedMultipart(match[1]), contentType);
  assert.deepEqual(http.requests.map(([method]) => method), [...cases.map(({ method }) => method), "POST"]);
  assert.equal(await client.finish(), "");
});

test("http_request counts every encoded HTTP request byte, including multipart metadata", { timeout: 20_000 }, async (t) => {
  let received;
  const http = await fixture(t, async (req, res) => {
    received = { headers: req.headers, bytes: await requestBytes(req) };
    res.end();
  });
  const multipartLength = expectedMultipart("postmate-" + "0".repeat(36)).length;
  const cases = [...encodedBodyCases.map(({ method, body, expected }) => ({ method, body, length: expected.length })),
    { method: "POST", body: multipartBody, length: multipartLength }];
  for (const { length, ...args } of cases) {
    for (const delta of [-1, 0, 1]) {
      const limit = length + delta;
      const client = await openHttpServer(t, { url: http.url, limit });
      received = undefined;
      if (delta < 0) {
        assertInvalidHttp(await httpCall(client, args, "invalid_arguments"), { limit });
        assert.equal(received, undefined);
      } else {
        await httpCall(client, args);
        assert.equal(received.bytes.length, length);
        assert.equal(received.headers["content-length"], String(length));
      }
      assert.equal(await client.finish(), "");
    }
  }
  const client = await openHttpServer(t, { url: http.url, limit: 1 });
  for (const size of [0, 1, 2]) {
    const args = { method: "POST", body: rawBody("a".repeat(size)) };
    if (size === 2) assertInvalidHttp(await httpCall(client, args, "invalid_arguments"), { limit: 1 });
    else {
      await httpCall(client, args);
      assertSentBody(received, Buffer.alloc(size, "a"), "text/plain; charset=utf-8");
    }
  }
  assert.equal(http.requests.length, 2 * cases.length + 2);
  assert.equal(await client.finish(), "");
});

test("http_request measures decompressed responses and keeps request and response limits independent", limitTime, async (t) => {
  let response = "";
  let received;
  const http = await fixture(t, async (req, res) => {
    received = await requestBytes(req);
    const compressed = req.url.endsWith("?gzip=1");
    res.writeHead(201, { "Content-Type": "text/plain", ...(compressed && { "Content-Encoding": "gzip" }) });
    res.end(compressed ? gzipSync(response) : response);
  });
  const limit = 64;
  const client = await openHttpServer(t, { url: http.url, limit });
  const compressedText = "A".repeat(limit - 1) + "ż";
  assert.ok(gzipSync(compressedText).length < limit);
  for (const method of ["GET", "POST"]) {
    for (const [text, expected, failure, compressed] of [
      ["", "", null, false], ["a".repeat(limit - 1), "a".repeat(limit - 1), null, false],
      ["a".repeat(limit), "a".repeat(limit), null, false],
      ["a".repeat(limit + 1), "a".repeat(limit), "body_limit_exceeded", false],
      [compressedText, "A".repeat(limit - 1), "body_limit_exceeded", true],
    ]) {
      response = text;
      const data = await httpCall(client, { method, ...(compressed && { query: [["gzip", "1"]] }) }, failure);
      assert.equal(data.code, 201);
      assert.equal(data.headers["content-type"], "text/plain");
      assert.equal(data.headers["content-length"], undefined);
      assert.equal(data.bodyPolicy.limitBytes, limit);
      assert.equal(data.body, expected);
    }
  }
  response = "abc";
  const body = rawBody("synthetic request");
  for (const maxResponseBodyBytes of [1, 2, limit, undefined]) {
    const failure = maxResponseBodyBytes && maxResponseBodyBytes < 3 ? "body_limit_exceeded" : null;
    const data = await httpCall(client, { method: "POST", body, maxResponseBodyBytes }, failure);
    assert.deepEqual(received, Buffer.from(body.data));
    assert.equal(data.bodyPolicy.limitBytes, maxResponseBodyBytes ?? limit);
    assert.equal(data.body, response.slice(0, maxResponseBodyBytes ?? limit));
    assert.match(data.bodyPolicy.hint, /httpBodyLimitBytes.*10 MiB.*maxResponseBodyBytes can only lower/);
  }
  assertInvalidHttp(await httpCall(client, { method: "GET", maxResponseBodyBytes: limit + 1 }, "invalid_arguments"), { limit });
  assert.equal(http.requests.length, 14);
  assert.equal(readResult(await client.call()).bodyPolicy.limitBytes, limit);
  assert.equal(await client.finish(), "");
});

test("http_request enforces the 10 MiB default on decoded uploads and GET/POST responses", { timeout: 25_000 }, async (t) => {
  const limit = defaultHttpBodyLimit;
  const text = "a".repeat(limit);
  const full = Buffer.from(text);
  const compressed = gzipSync(text + "b");
  let upload;
  let lengthHeader;
  const http = await fixture(t, async (req, res) => {
    upload = await requestBytes(req);
    lengthHeader = req.headers["content-length"];
    if (req.url.endsWith("?extra=1")) {
      res.setHeader("Content-Encoding", "gzip");
      res.end(compressed);
    } else res.end(text);
  });
  const client = await openHttpServer(t, { url: http.url });
  for (const method of ["POST", "GET"]) {
    const body = method === "POST" ? rawBody(full.toString("base64"), "base64") : undefined;
    const data = await httpCall(client, { method, body });
    assert.equal(data.bodyPolicy.limitBytes, limit);
    assert.ok(data.body === text, "Expected exactly 10 MiB of response text");
    if (body) {
      assert.ok(full.equals(upload), "Expected exactly 10 MiB of decoded request bytes");
      assert.equal(lengthHeader, String(limit));
    }
    const limited = await httpCall(client, { method, query: [["extra", "1"]] }, "body_limit_exceeded");
    assert.equal(limited.code, 200);
    assert.equal(limited.bodyPolicy.limitBytes, limit);
    assert.ok(limited.body === text, "Expected only the prefix within the default response limit");
  }
  const large = rawBody(Buffer.alloc(limit + 1, "a").toString("base64"), "base64");
  assertInvalidHttp(await httpCall(client, { method: "POST", body: large }, "invalid_arguments"));
  assert.equal(http.requests.length, 4);
  assert.equal(await client.finish(), "");

  const raised = await openHttpServer(t, { url: http.url, limit: limit + 1 });
  const data = await httpCall(raised, { method: "POST", body: large, query: [["extra", "1"]] });
  assert.ok(data.body === text + "b", "Expected the raised response limit to accept one more byte");
  assert.equal(data.bodyPolicy.limitBytes, limit + 1);
  assert.equal(upload.length, limit + 1);
  assert.equal(lengthHeader, String(limit + 1));
  assert.equal(http.requests.length, 5);
  assert.equal(await raised.finish(), "");
});

test("http_request accepts 16 MiB with worst-case JSON escaping and closes on transport overflow", { timeout: 35_000 }, async (t) => {
  const limit = 16 * 1024 * 1024;
  let uploaded;
  const http = await fixture(t, async (req, res) => {
    uploaded = await requestBytes(req);
    res.end();
  });
  const client = await openHttpServer(t, { url: http.url, limit: 1 });
  const initialTools = (await client.request("tools/list")).result.tools;
  const panel = await panelUrl(client);
  await saveOrdinary(panel, { endpoint: http.url, httpBodyLimitBytes: String(limit) });
  const body = rawBody("\0".repeat(limit));
  await httpCall(client, { method: "POST", body });
  assert.ok(Buffer.alloc(limit).equals(uploaded), "Expected precisely 16 MiB of unescaped zero bytes");
  await saveOrdinary(panel, { endpoint: http.url, httpBodyLimitBytes: "1" });
  assertInvalidHttp(await httpCall(client, { method: "POST", body }, "invalid_arguments"), { limit: 1 });
  assertInvalidHttp(await httpCall(client, { method: "GET", maxResponseBodyBytes: 2 }, "invalid_arguments"), { limit: 1 });
  assert.deepEqual((await client.request("tools/list")).result.tools, initialTools);
  const overflow = rawBody(body.data + "\0".repeat(1 + Math.ceil(65_536 / 6)));
  client.sendCall(700, { method: "POST", body: overflow }, httpToolName);
  // A request behind the oversized line must not be dispatched either.
  client.sendCall(701, { method: "GET" }, httpToolName);
  assert.equal(await client.finish(), "PostMate: MCP protocol or transport error.");
  assert.deepEqual(http.requests, [["POST", "/"]]);
});

test("http_request never follows redirects or retries a write on timeout or connection loss", limitTime, async (t) => {
  const target = await fixture(t, (_req, res) => res.end("unexpected redirect"));
  let state = "redirect";
  let uploaded;
  const http = await fixture(t, async (req, res) => {
    uploaded = await requestBytes(req);
    if (state === "redirect") res.writeHead(307, { Location: `${target.url}/other` }).end("redirect");
    if (state === "disconnect") req.socket.destroy();
  });
  const client = await openHttpServer(t, { url: http.url, allowedResponseHeaders: ["Location"] });
  const body = rawBody("synthetic write");
  for (const method of httpMethods) {
    const data = await httpCall(client, { method, ...(method === "POST" && { body }) });
    assert.equal(data.code, 307);
    assert.equal(data.body, method === "HEAD" ? "" : "redirect");
    assert.equal(data.headers.location, `${target.url}/other`);
    if (method === "POST") assert.deepEqual(uploaded, Buffer.from(body.data));
  }
  for (const [mode, failure] of [["stall", "timeout"], ["disconnect", "http_exchange_failed"]]) {
    state = mode;
    uploaded = undefined;
    const data = await httpCall(client, { method: "POST", body, timeoutMs: 600 }, failure);
    assertAbsentResponse(data);
    assert.deepEqual(uploaded, Buffer.from(body.data));
  }
  assert.deepEqual(http.requests.map(([method]) => method), [...httpMethods, "POST", "POST"]);
  assert.deepEqual(target.requests, []);
  assert.equal(await client.finish(), "");
});

test("http_request cancels an in-progress upload or response read without sending a late reply", { timeout: 15_000 }, async (t) => {
  let started;
  let closed;
  const http = await fixture(t, (req, res) => {
    res.once("close", closed.resolve);
    if (req.method === "GET") res.writeHead(200, { "Content-Type": "text/plain" }).write("stalled response");
    started.resolve(req);
  });
  const client = await openHttpServer(t, { url: http.url });
  for (const [id, args] of [[901, { method: "GET" }], [902, { method: "POST", body: rawBody("a".repeat(defaultHttpBodyLimit)) }]]) {
    started = Promise.withResolvers();
    closed = Promise.withResolvers();
    client.sendCall(id, { ...args, timeoutMs: 60_000 }, httpToolName);
    const req = await started.promise;
    if (args.body) assert.equal(req.complete, false);
    client.cancel(id);
    req.resume();
    await closed.promise;
    assert.equal((await client.request("tools/list")).result.tools.length, 2);
  }
  started = Promise.withResolvers();
  closed = Promise.withResolvers();
  client.sendCall(903, { method: "POST", body: rawBody("a".repeat(defaultHttpBodyLimit)), timeoutMs: 60_000 }, httpToolName);
  const req = await started.promise;
  assert.equal(req.complete, false);
  const finishing = client.finish();
  req.resume();
  const [diagnostics] = await Promise.all([finishing, closed.promise]);
  assert.equal(diagnostics, "");
  assert.deepEqual(http.requests, [["GET", "/"], ["POST", "/"], ["POST", "/"]]);
});

test("http_request returns early final responses without waiting for a stalled upload", { timeout: 15_000 }, async (t) => {
  let truncated = false;
  let incoming;
  const text = "too large";
  const http = await fixture(t, (req) => {
    incoming = req;
    assert.equal(req.complete, false);
    const headers = "HTTP/1.1 413 Content Too Large\r\nContent-Type: text/plain\r\nConnection: close\r\n";
    // Write directly so the fixture doesn't drain the request automatically on res.end().
    if (truncated) {
      req.socket.write(`${headers}Content-Length: 100\r\n\r\n`);
      req.socket.end(text);
    } else req.socket.write(`${headers}Content-Length: ${text.length}\r\n\r\n${text}`);
  });
  const client = await openHttpServer(t, { url: http.url });
  const body = rawBody("a".repeat(defaultHttpBodyLimit));
  for (const partial of [false, true]) {
    truncated = partial;
    const data = await httpCall(client, { method: "POST", body, timeoutMs: 60_000 }, partial ? "response_read_failed" : null);
    assert.equal(data.code, 413);
    assert.equal(data.headers["content-type"], "text/plain");
    if (partial) assert.ok(data.body === text || data.body === null);
    else assert.equal(data.body, text);
    assert.equal(incoming.complete, false);
  }
  assert.deepEqual(http.requests, [["POST", "/"], ["POST", "/"]]);
  assert.equal(await client.finish(), "");
});

test("managed credentials are opt-in, attach only their configured header, and redact literal reflections", limitTime, async (t) => {
  const tls = localhostCertificate();
  let incoming;
  let answer;
  const api = await fixture(t, (req, res) => {
    incoming = req;
    if (!answer) return res.end("unchanged");
    res.writeHead(answer.status, ["Content-Type", "text/plain; charset=utf-8", "X-Reflection", `before ${answer.value} after`,
      "Set-Cookie", `auth=${answer.value}`, "X-Other", "not returned", answer.hidden, "omit"]);
    res.end(answer.body);
  }, tls);
  const build = await isolatedBuild(t);
  const origin = api.url;
  const bearer = { mode: "bearer", origin: origin.replace("localhost", "LOCALHOST") + "/", token: "AbA" };
  const basic = { mode: "basic", origin, username: "użytkownik-fixture", password: "pa-pa" };
  const apiKey = { mode: "apiKey", origin, headerName: "x-FiXtUrE-Key", key: "synthetic-key-42" };
  const pair = `${basic.username}:${basic.password}`;
  const payload = Buffer.from(pair).toString("base64");
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: {
    endpoint: `${api.url}/items`, credentials: { bearer, basic, "api-key": apiKey }, allowedResponseHeaders: ["x-reflection"],
  } });

  assert.equal(readResult(await client.call()).body, "unchanged");
  assert.equal(incoming.headers.authorization, undefined);
  assert.equal(incoming.headers[apiKey.headerName.toLowerCase()], undefined);
  assert.equal(readResult(await client.call({ headers: { Authorization: "Synthetic manual header" } })).body, "unchanged");
  assert.equal(incoming.headers.authorization, "Synthetic manual header");

  for (const [alias, name, status, value, nameLiteral, literals, text, expected] of [
    ["bearer", "Authorization", 401, `Bearer ${bearer.token}`, bearer.token, [bearer.token],
      "start AbAbA | Bearer AbA | AbA | aba end", "start [REDACTED] | [REDACTED] | [REDACTED] | aba end"],
    ["basic", "Authorization", 403, `Basic ${payload}`, basic.password, [basic.username, basic.password, pair, payload],
      `${basic.username} | pa-pa-pa | ${pair} | ${payload} | Basic ${payload}`, Array(5).fill("[REDACTED]").join(" | ")],
    ["api-key", apiKey.headerName, 503, apiKey.key, apiKey.key, [],
      `safe ${apiKey.key}${apiKey.key} end`, "safe [REDACTED][REDACTED] end"],
  ]) {
    const hidden = `X-${nameLiteral}-Echo`;
    answer = { status, value, body: text, hidden };
    const args = { credentialAlias: alias, query: [["search", "public"]], headers: { Accept: "text/plain" } };
    const result = await client.call(args);
    const data = readResult(result);
    assert.equal(data.code, status);
    assert.equal(data.body, expected);
    assert.equal(data.headers["x-reflection"], "before [REDACTED] after");
    assert.equal(data.headers["set-cookie"].reason, "protected_header");
    assert.equal(data.headers["x-other"].reason, "not_allowlisted");
    assert.equal(Object.hasOwn(data.headers, hidden.toLowerCase()), false);
    for (const literal of [...literals, value]) assert.equal(JSON.stringify(result).includes(literal), false);
    const wireHeader = incoming.rawHeaders.indexOf(name);
    assert.deepEqual(incoming.rawHeaders.slice(wireHeader, wireHeader + 2), [name, value]);
    assert.equal(incoming.headers.accept, "text/plain");
    assert.equal(incoming.headers[name === "Authorization" ? apiKey.headerName.toLowerCase() : "authorization"], undefined);
    assert.equal(incoming.url, "/items?search=public");
    const incomplete = await client.call({ ...args, maxResponseBodyBytes: 2 });
    const partial = readResult(incomplete, "body_limit_exceeded");
    assert.equal(partial.code, status);
    assert.equal(partial.body, null);
    assert.equal(partial.headers["x-reflection"], "before [REDACTED] after");
    assert.equal(Object.hasOwn(partial.headers, hidden.toLowerCase()), false);
    for (const literal of [...literals, value]) assert.equal(JSON.stringify(incomplete).includes(literal), false);
  }
  assert.equal(await client.finish(), "");
});

test("managed credential preflight preserves error precedence and does not connect or recover valid settings", limitTime, async (t) => {
  const secure = await fixture(t, (_req, res) => res.end(), localhostCertificate());
  const plain = await fixture(t, (_req, res) => res.end());
  const build = await isolatedBuild(t);
  const { url: origin } = secure;
  const profiles = {
    known: { mode: "bearer", origin, token: "fixture-bearer" },
    otherport: { mode: "bearer", origin: "https://localhost:1", token: "fixture-bearer" },
    otherhost: { mode: "bearer", origin: origin.replace("localhost", "127.0.0.1"), token: "fixture-bearer" },
    reserved: { mode: "apiKey", origin, headerName: "hOsT", key: "fixture-reserved-key" },
    generated: { mode: "apiKey", origin, headerName: "content-TYPE", key: "fixture-generated-key" },
  };
  const savedPolicy = { timeoutMs: 9876, httpBodyLimitBytes: 1234, returnResponseHeaderValues: false, allowedResponseHeaders: ["x-fixture"] };
  const active = { endpoint: secure.url, credentials: profiles, ...savedPolicy };
  const store = settingsStore(build.storage);
  assert.equal(await store.save((await store.recover()).stamp, { ...active, credentials: { known: profiles.known } }), "saved");
  const history = await readFile(historyPath(build, "1.json"));
  await mkdir(settingsPath(build) + ".unavailable");
  const client = await openServer(t, build);
  const expected = {
    settings_unavailable: "PostMate could not read or recover its settings. Open the PostMate settings panel or check access to dist/local-data/.",
    endpoint_not_configured: "No HTTP endpoint is configured. Set the API endpoint in the PostMate settings panel.",
    invalid_arguments: "Invalid arguments for http_request. Check the tool input schema.",
    credential_not_found: "No saved credential matches the selected alias. Check the PostMate settings panel.",
    credential_origin_mismatch: "The API endpoint must match the selected credential's trusted HTTPS origin.",
    credential_header_conflict: "A caller-supplied header conflicts with the selected credential. Remove the conflicting header.",
    credential_unusable: "The selected credential cannot be used for this request. Check the PostMate settings panel.",
  };
  async function check(kind, args, policy = savedPolicy) {
    const data = await httpCall(client, { method: "GET", returnResponseHeaderValues: true, timeoutMs: 300, maxResponseBodyBytes: 100, ...args }, kind);
    assertAbsentResponse(data);
    assert.equal(data.responseTimeMs, null);
    assert.equal(data.error.message, expected[kind]);
    assert.equal(data.responseTimeoutPolicy.limitMs, policy.timeoutMs);
    assert.equal(data.bodyPolicy.limitBytes, policy.httpBodyLimitBytes);
    assert.equal(data.headerPolicy.valuesEnabled, policy.returnResponseHeaderValues);
    assert.deepEqual(data.headerPolicy.allowedNames, policy.allowedResponseHeaders);
  }
  const backup = settingsPath(build) + ".backup";
  await rename(settingsPath(build), backup);
  await rename(settingsPath(build) + ".unavailable", settingsPath(build));
  await check("settings_unavailable", { credentialAlias: "Invalid!" }, settingsSchema.parse({}));
  await rename(settingsPath(build), settingsPath(build) + ".unavailable");
  await rename(backup, settingsPath(build));
  await writeSettings(build, { ...active, endpoint: undefined });
  await check("endpoint_not_configured", { credentialAlias: "missing" });
  await writeSettings(build, { ...active, endpoint: plain.url });
  await check("credential_origin_mismatch", { credentialAlias: "known", headers: { Authorization: "placeholder" } });
  await writeSettings(build, active);
  for (const credentialAlias of ["Invalid!", "", "a".repeat(65), null]) await check("invalid_arguments", { credentialAlias });
  await check("invalid_arguments", { credentialAlias: "missing", method: "POST", body: rawBody("a".repeat(1235)) });
  await check("credential_not_found", { credentialAlias: "constructor" });
  for (const credentialAlias of ["otherport", "otherhost"]) await check("credential_origin_mismatch", { credentialAlias });
  await check("credential_header_conflict", { credentialAlias: "known", headers: { aUtHoRiZaTiOn: "placeholder" } });
  await check("credential_header_conflict", { credentialAlias: "generated", method: "POST", body: { type: "json", value: null },
    headers: { "CONTENT-type": "application/json" } });
  await check("credential_unusable", { credentialAlias: "reserved" });
  await check("credential_unusable", { credentialAlias: "generated", method: "POST", body: { type: "json", value: null } });
  assert.deepEqual(JSON.parse(await readFile(settingsPath(build), "utf8")), active);
  assert.deepEqual(await readdir(historyPath(build)), ["1.json"]);
  assert.deepEqual(await readFile(historyPath(build, "1.json")), history);
  assert.equal(secure.connections(), 0);
  assert.equal(plain.connections(), 0);
  assert.equal(await client.finish(), "");
});

test("managed responses omit all occurrences of a matching header name and keep other policy rules", limitTime, async (t) => {
  const tls = localhostCertificate();
  const api = await fixture(t, (_req, res) => {
    res.writeHead(200, ["x-mixed-marker", "first", "X-MiXeD-Marker", "second", "X-NORMALIZED-MARKER", "third",
      "X-Safe", "first", "x-safe", "second", "Set-Cookie", "synthetic=protected", "X-Unlisted", "private"]);
    res.end("public body");
  }, tls);
  const build = await isolatedBuild(t);
  const profile = (key) => ({ mode: "apiKey", origin: api.url, headerName: "X-API-Key", key });
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: {
    endpoint: api.url, credentials: { mixed: profile("MiXeD"), normalized: profile("normalized-marker") },
    allowedResponseHeaders: ["x-mixed-marker", "x-normalized-marker", "x-safe"],
  } });
  const ordinary = readResult(await client.call());
  assert.equal(ordinary.headers["x-mixed-marker"], "first, second");
  assert.equal(ordinary.headers["x-normalized-marker"], "third");
  for (const returnResponseHeaderValues of [true, false]) {
    for (const [credentialAlias, omitted] of [["mixed", "x-mixed-marker"], ["normalized", "x-normalized-marker"]]) {
      const data = readResult(await client.call({ credentialAlias, returnResponseHeaderValues }));
      assert.equal(Object.hasOwn(data.headers, omitted), false);
      assert.equal(data.headerPolicy.allowedNames.includes(omitted), credentialAlias === "mixed");
      assert.equal(data.headers["set-cookie"].reason, "protected_header");
      assert.equal(data.headers["x-unlisted"].reason, returnResponseHeaderValues ? "not_allowlisted" : "values_disabled");
      if (returnResponseHeaderValues) assert.equal(data.headers["x-safe"], "first, second");
      else assert.equal(data.headers["x-safe"].reason, "values_disabled");
      assert.equal(data.body, "public body");
    }
  }
  assert.equal(await client.finish(), "");
});

test("managed reads omit incomplete bodies and fields whose literal would survive redaction", limitTime, async (t) => {
  const tls = localhostCertificate();
  const target = await fixture(t, (_req, res) => res.end());
  const api = await fixture(t, (req, res) => {
    const type = "Content-Type: text/plain\r\n";
    if (req.url === "/?cut=") {
      req.socket.end(`HTTP/1.1 206 Partial Content\r\n${type}Content-Length: 120\r\nX-Reflected: Bearer fixture-read\r\nX-fixture-read: hidden\r\n\r\nbody fixture-re`);
    } else if (req.url === "/?redirect=") {
      res.writeHead(307, { Location: target.url }).end("Bearer fixture-read");
    } else {
      const value = req.headers["x-fixture"];
      const reflected = value === "x[" ? "xx[" : value;
      res.writeHead(200, { "Content-Type": "text/plain", "X-Reflected": reflected }).end(reflected);
    }
  }, tls);
  const build = await isolatedBuild(t);
  const profile = (key) => ({ mode: "apiKey", origin: api.url, headerName: "X-Fixture", key });
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: {
    endpoint: api.url, credentials: { selected: { mode: "bearer", origin: api.url, token: "fixture-read" },
      marker: profile("[REDACTED]"), boundary: profile("x["), limited: profile("fixture-limited") },
    allowedResponseHeaders: ["x-reflected", "x-fixture-read", "location"],
  } });
  const cut = readResult(await client.call({ credentialAlias: "selected", query: [["cut", ""]] }), "response_read_failed");
  assert.equal(cut.code, 206);
  assert.equal(cut.body, null);
  assert.equal(cut.headers["x-reflected"], "[REDACTED]");
  assert.equal(Object.hasOwn(cut.headers, "x-fixture-read"), false);
  assert.deepEqual(cut.headerPolicy.allowedNames, ["x-reflected", "location"]);
  const redirect = readResult(await client.call({ credentialAlias: "selected", query: [["redirect", ""]] }));
  assert.equal(redirect.code, 307);
  assert.equal(redirect.body, "[REDACTED]");
  assert.equal(redirect.headers.location, target.url);
  assert.equal(target.connections(), 0);
  const limited = readResult(await client.call({ credentialAlias: "limited", maxResponseBodyBytes: 5 }), "body_limit_exceeded");
  assert.equal(limited.code, 200);
  assert.equal(limited.headers["x-reflected"], "[REDACTED]");
  assert.equal(limited.body, null);
  for (const credentialAlias of ["marker", "boundary"]) {
    const data = readResult(await client.call({ credentialAlias }));
    assert.equal(data.body, null);
    assert.equal(Object.hasOwn(data.headers, "x-reflected"), false);
    assert.equal(data.headers["content-type"].reason, "not_allowlisted");
  }
  assert.equal(api.requests.length, 5); // No retry on the truncated response.
  assert.equal(await client.finish(), "");
});

test("managed credentials are sent only after HTTPS certificate and hostname verification", limitTime, async (t) => {
  const tls = localhostCertificate();
  const api = await fixture(t, (_req, res) => res.end("verified"), tls);
  const settings = (endpoint) => ({ endpoint, credentials: { selected: { mode: "bearer", origin: endpoint, token: "synthetic-for-tls" } } });
  const mismatched = api.url.replace("localhost", "127.0.0.1");
  const alias = { credentialAlias: "selected" };
  const untrusted = await openServer(t, { settings: settings(api.url) });
  const unknownCa = readResult(await untrusted.call(alias), "tls_certificate_untrusted");
  assertAbsentResponse(unknownCa);
  assert.equal(unknownCa.error.causeCode, "DEPTH_ZERO_SELF_SIGNED_CERT");
  assert.match(unknownCa.error.message, /NODE_EXTRA_CA_CERTS.*PEM.*restart PostMate/);
  assert.ok(unknownCa.responseTimeMs >= 0);
  assert.equal(await untrusted.finish(), "");

  const build = await isolatedBuild(t);
  const trusted = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: settings(mismatched) });
  const hostnameMismatch = readResult(await trusted.call(alias), "tls_hostname_mismatch");
  assertAbsentResponse(hostnameMismatch);
  assert.equal(hostnameMismatch.error.causeCode, "ERR_TLS_CERT_ALTNAME_INVALID");
  assert.match(hostnameMismatch.error.message, /does not match the configured hostname or IP address/);
  assert.equal(JSON.stringify(hostnameMismatch.error).includes("127.0.0.1"), false);
  assert.equal(api.connections(), 2);
  assert.deepEqual(api.requests, []);
  await writeSettings(build, settings(api.url));
  assert.equal(readResult(await trusted.call(alias)).body, "verified");
  assert.deepEqual(api.requests, [["GET", "/"]]);
  assert.equal(await trusted.finish(), "");
});

test("known transport codes yield actionable diagnostics without forwarding raw errors", limitTime, async (t) => {
  const portHolder = createTcpServer();
  portHolder.listen(0, "127.0.0.1");
  await once(portHolder, "listening");
  const port = portHolder.address().port;
  await new Promise((resolve) => portHolder.close(resolve));
  const refused = await openHttpServer(t, { url: `http://127.0.0.1:${port}` });
  const failure = readResult(await refused.call(), "connection_refused");
  assertAbsentResponse(failure);
  assert.equal(failure.error.causeCode, "ECONNREFUSED");
  assert.match(failure.error.message, /listening on the configured port/);
  assert.equal(await refused.finish(), "");

  const marker = "synthetic-invalid-http-sequence";
  const api = await fixture(t, (req) => req.socket.end(marker));
  const client = await openHttpServer(t, { url: api.url });
  const raw = await client.call();
  const http = readResult(raw, "http_exchange_failed");
  assertAbsentResponse(http);
  assert.equal(http.error.causeCode, "HPE_INVALID_CONSTANT");
  assert.equal(JSON.stringify(raw).includes(marker), false);
  assert.equal(await client.finish(), "");
  assert.deepEqual(transportFailure("tls", { code: marker, message: marker, reason: marker }), {
    kind: "tls_handshake_failed", causeCode: undefined,
  });
  assert.deepEqual(transportFailure("connect", { code: "ENOTFOUND" }), {
    kind: "dns_lookup_failed", causeCode: "ENOTFOUND",
  });

  const wrongProtocol = await openHttpServer(t, { url: api.url.replace("http:", "https:") });
  const handshake = readResult(await wrongProtocol.call(), "tls_handshake_failed");
  assertAbsentResponse(handshake);
  assert.match(handshake.error.causeCode, /^ERR_SSL_(?:WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG)$/);
  assert.deepEqual(api.requests, [["GET", "/"]]); // Only the earlier plaintext request arrived.
  assert.equal(await wrongProtocol.finish(), "");
});

test("trusted certificates outside their validity period have distinct TLS failures", limitTime, async (t) => {
  for (const [options, kind, cause] of [
    [{ validTo: "20020101000000Z" }, "tls_certificate_expired", "CERT_HAS_EXPIRED"],
    [{ validFrom: "480101000000Z" }, "tls_certificate_not_yet_valid", "CERT_NOT_YET_VALID"],
  ]) {
    const tls = localhostCertificate(options);
    const api = await fixture(t, (_req, res) => res.end(), tls);
    const build = await isolatedBuild(t);
    const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: { endpoint: api.url } });
    const failure = readResult(await client.call(), kind);
    assertAbsentResponse(failure);
    assert.equal(failure.error.causeCode, cause);
    assert.deepEqual(api.requests, []);
    assert.equal(await client.finish(), "");
  }
});

test("only NODE_TLS_REJECT_UNAUTHORIZED=0 permits unverified HTTPS with saved credentials, without relaxing origin checks or redaction", limitTime, async (t) => {
  const tls = localhostCertificate();
  const received = [];
  const reflect = (req, res) => {
    const authorization = req.headers.authorization;
    received.push(authorization);
    if (authorization) res.setHeader("X-Reflected", authorization);
    res.end(authorization ? `reflection: ${authorization}` : "local development response");
  };
  const api = await fixture(t, reflect, tls);
  const token = "synthetic-unverified-tls-fixture";
  // Use an IP not covered by the certificate. With the CA trusted, only hostname verification remains.
  const origin = api.url.replace("localhost", "127.0.0.1");
  const launch = async (value, endpoint = origin) => {
    const build = await isolatedBuild(t);
    const settings = { endpoint, allowedResponseHeaders: ["x-reflected"], credentials: {
      selected: { mode: "bearer", origin: endpoint, token }, mismatched: { mode: "bearer", origin: api.url, token },
    } };
    return openServer(t, { ...build, settings, env: {
      ...await trustCertificate(build, tls.cert), NODE_TLS_REJECT_UNAUTHORIZED: value,
    } });
  };
  const alias = { credentialAlias: "selected" };
  const stillVerified = await launch("false");
  assertAbsentResponse(readResult(await stillVerified.call(alias), "tls_hostname_mismatch"));
  assert.deepEqual(api.requests, []);
  assert.equal(await stillVerified.finish(), "");

  const insecure = await launch("0");
  const before = api.connections();
  assertAbsentResponse(readResult(await insecure.call({ credentialAlias: "mismatched" }), "credential_origin_mismatch"));
  assert.equal(api.connections(), before);
  assert.deepEqual(received, []);

  async function assertRedacted(client) {
    const raw = await client.call(alias);
    const data = readResult(raw);
    assert.equal(data.code, 200);
    assert.equal(data.headers["x-reflected"], "[REDACTED]");
    assert.equal(data.body, "reflection: [REDACTED]");
    assert.equal(JSON.stringify(raw).includes(token), false);
    assert.equal(received.at(-1), `Bearer ${token}`);
  }
  await assertRedacted(insecure);
  const response = readResult(await insecure.call());
  assert.equal(response.code, 200);
  assert.equal(response.body, "local development response");
  assert.deepEqual(received, [`Bearer ${token}`, undefined]);
  assert.equal((await insecure.finish()).includes(token), false);

  const unknownCaApi = await fixture(t, reflect, localhostCertificate());
  const insecureUnknownCa = await launch("0", unknownCaApi.url);
  await assertRedacted(insecureUnknownCa);
  assert.deepEqual(unknownCaApi.requests, [["GET", "/"]]);
  assert.equal((await insecureUnknownCa.finish()).includes(token), false);
});

test("managed calls keep the original endpoint and credential when the panel saves during TLS", limitTime, async (t) => {
  const tls = localhostCertificate();
  const context = createSecureContext(tls);
  const handshake = Promise.withResolvers();
  const firstHeaders = [];
  const nextHeaders = [];
  const previous = await fixture(t, (req, res) => { firstHeaders.push(req.headers.authorization); res.end("previous"); }, {
    ...tls, SNICallback: (_servername, resume) => handshake.resolve(() => resume(null, context)),
  });
  const next = await fixture(t, (req, res) => { nextHeaders.push(req.headers.authorization); res.end("next"); }, tls);
  const build = await isolatedBuild(t);
  const oldToken = "synthetic-original-snapshot";
  const newToken = "synthetic-next-snapshot";
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: {
    endpoint: `${previous.url}/original`, credentials: { selected: { mode: "bearer", origin: previous.url, token: oldToken } },
  } });
  const panel = await panelUrl(client);
  client.sendCall(710, { credentialAlias: "selected" });
  const resume = await handshake.promise;
  assert.deepEqual(previous.requests, []);
  try {
    await saveOrdinary(panel, { endpoint: `${next.url}/updated` });
    const ticket = await formTicket(await review(panel, { kind: "credential", alias: "selected", mode: "bearer", origin: next.url }));
    assert.equal((await postForm(panel, "save", { ticket, value: newToken })).status, 200);
  } finally {
    resume();
  }
  assert.equal(readResult(await client.receive(710)).body, "previous");
  assert.equal(readResult(await client.call({ credentialAlias: "selected" })).body, "next");
  assert.deepEqual(previous.requests, [["GET", "/original"]]);
  assert.deepEqual(next.requests, [["GET", "/updated"]]);
  assert.deepEqual(firstHeaders, [`Bearer ${oldToken}`]);
  assert.deepEqual(nextHeaders, [`Bearer ${newToken}`]);
  assert.equal(await client.finish(), "");
});