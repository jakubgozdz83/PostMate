import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as tlsRuntime from "node:tls";
import { createSecureContext } from "node:tls";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  credentialAliasInputSchema,
  credentialProfilesSchema,
} from "../dist/schemas.js";
import { coversDigestTarget, digestAuthorization, selectDigestChallenge } from "../dist/digest-auth.js";
import { embeddedPanelLifecycle } from "../dist/embedded-panel-lifecycle.mjs";
import { transportFailure } from "../dist/http-failure.mjs";
import { acquireLocalLock } from "../dist/local-files.mjs";
import { settingsSchema } from "../dist/local-settings.js";
import { oauthSessions } from "../dist/oauth-client.mjs";
import { readHttp } from "../dist/http-read.mjs";
import { panelDestinationGuard, reservePanel } from "../dist/panel-registry.mjs";
import { registerHttpHandlers } from "../dist/read-tool.js";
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
const linkToolName = "settings";
const listProfilesToolName = "list_credential_profiles";
const selectProfileToolName = "set_active_credential_profile";
const discoveredToolNames = [httpToolName, linkToolName, listProfilesToolName, selectProfileToolName];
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
const registryPath = (build) => join(build.storage, "runtime", "panels");
async function writeSettings(build, settings) {
  await mkdir(build.storage, { recursive: true });
  await writeFile(settingsPath(build), JSON.stringify(settings));
}
async function trustCertificate(build, cert) {
  const path = join(build.cwd, "localhost-ca.pem");
  await writeFile(path, cert);
  return { NODE_EXTRA_CA_CERTS: path };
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

async function waitFor(check) {
  const until = performance.now() + 3_000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(20);
  } while (performance.now() < until);
  assert.fail("Panel test did not reach the expected state");
}

async function instrumentPanelStartup(build) {
  // Instrument only the copied test build. Two files allow the parent to park
  // an actual MCP child between bind and publication, with no production toggles.
  const dist = dirname(build.entrypoint);
  const registry = join(dist, "panel-registry.mjs");
  await rename(registry, join(dist, "real-panel-registry.mjs"));
  await writeFile(registry, `
    import { access, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { reservePanel as reserve } from './real-panel-registry.mjs';
    export * from './real-panel-registry.mjs';
    export async function reservePanel(directory) {
      const registration = await reserve(directory);
      return { ...registration, async publish(port, signal) {
        if (process.env.TEST_PANEL_STARTUP === 'pause') {
          await writeFile(join(directory, 'test-bound'), String(port));
          while (!(await access(join(directory, 'test-resume')).then(() => true, () => false))) {
            await sleep(10, undefined, { signal });
          }
        }
        if (process.env.TEST_PANEL_STARTUP === 'fail' &&
            !(await access(join(directory, 'test-resume')).then(() => true, () => false))) {
          throw new Error('Synthetic publication failure');
        }
        await registration.publish(port);
      } };
    }
  `);
}

const postForm = (url, route, fields, origin = new URL(url).origin) => fetch(new URL(route, url), {
  method: "POST", redirect: "manual", body: new URLSearchParams(fields), headers: origin ? { Origin: origin } : {},
});
const formTicket = async (response) => {
  assert.equal(response.status, 200);
  const match = /name="ticket" value="([a-f0-9-]+)"/.exec(await response.text());
  assert.ok(match, "Expected the panel to offer an edit or confirmation form");
  return match[1];
};
const ordinaryForm = (values = {}) => ({
  kind: "settings", endpoint: "", timeoutMs: "30000", httpBodyLimitBytes: "1048576",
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
    timeoutMs: 30_000, httpBodyLimitBytes: 1_048_576, returnResponseHeaderValues: true,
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
    credentials: { sample: { mode: "bearer", token: `synthetic-${n}` } },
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

test("legacy credential origins are normalized only on persistence reads and recovery", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const store = settingsStore(build.storage);
  const initial = await store.recover();
  const service = { mode: "oauthAuthorizationCode", authorizationUrl: "https://provider.example.test/authorize",
    tokenUrl: "https://provider.example.test/token?tenant=fixture", callbackUrl: "http://127.0.0.1:8765/callback",
    clientId: "fixture-client", clientAuth: "client_secret_post", clientSecret: "synthetic-client-secret" };
  const current = settingsSchema.parse({ endpoint: "https://api.example.test/", credentials: { service } });
  const legacy = { ...current, credentials: { service: { ...service, origin: "https://old.example.test" } } };
  const raw = JSON.stringify(legacy);
  assert.equal(await store.save(initial.stamp, legacy), "invalid");
  await writeFile(settingsPath(build), raw);
  const loaded = await store.recover();
  assert.deepEqual(loaded.settings, current);
  assert.equal(await readFile(settingsPath(build), "utf8") === raw, true);
  const revision = loaded.credentialRevisions.service;
  assert.ok(revision);
  assert.equal(await store.save(loaded.stamp, loaded.settings), "saved");
  assert.equal((await store.read()).credentialRevisions.service, revision);
  assert.deepEqual(JSON.parse(await readFile(settingsPath(build), "utf8")), current);

  // An unrelated invalid profile field still invalidates the active file.
  await writeFile(settingsPath(build), JSON.stringify({ ...legacy, credentials: { service: { ...legacy.credentials.service, extra: true } } }));
  assert.equal((await store.read()).kind, "invalid");
  await writeFile(historyPath(build, "1.json"), raw);
  assert.deepEqual((await store.recover()).settings, current);
  assert.deepEqual(JSON.parse(await readFile(settingsPath(build), "utf8")), current);
  assert.equal(await readFile(historyPath(build, "1.json"), "utf8") === raw, true);

  await writeFile(join(build.storage, ".settings-committed"), JSON.stringify({ revision: 2, settings: legacy, revisions: { service: "fixture-revision" } }));
  const replayed = await store.recover();
  assert.deepEqual(replayed.settings, current);
  assert.equal(replayed.credentialRevisions.service, "fixture-revision");
  assert.deepEqual(JSON.parse(await readFile(historyPath(build, "2.json"), "utf8")), current);
  assert.deepEqual(JSON.parse(await readFile(settingsPath(build), "utf8")), current);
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
  const registration = await reservePanel(build.storage);
  t.after(() => registration.release());
  let bytes = 0;
  let peer;
  const drained = Promise.withResolvers();
  const server = createTcpServer((socket) => {
    peer = socket;
    socket.on("data", (chunk) => { bytes += chunk.length; });
    socket.once("close", drained.resolve);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { peer?.destroy(); server.close(resolve); }));
  const port = server.address().port;
  await registration.publish(port);
  const result = await readHttp(`https://localhost:${port}/`, {
    headers: {}, timeoutMs: 5_000, returnResponseHeaderValues: true, maxResponseBodyBytes: 10,
  }, new AbortController().signal, { method: "GET", path: "/" }, panelDestinationGuard(build.storage));
  assert.equal(result.failure, "endpoint_not_allowed");
  await drained.promise;
  assert.equal(bytes, 0);
});

test("the registry fails closed for pending or malformed bindings and allows unrelated ports once published", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const first = await reservePanel(build.storage);
  await first.publish(12_345);
  const second = await reservePanel(build.storage);
  const allow = panelDestinationGuard(build.storage);
  const apiPort = 12_347;
  try {
    assert.equal(await allow("127.0.0.1", apiPort), false);
    const waiting = allow("127.0.0.1", apiPort);
    await second.publish(12_346);
    assert.equal(await waiting, true);
    assert.equal(await allow("127.0.0.1", 12_345), false);
    assert.equal(await allow("::ffff:127.0.0.1", 12_346), false);
    const [record] = await readdir(registryPath(build));
    await writeFile(join(registryPath(build), record), "invalid record");
    assert.equal(await allow("127.0.0.1", apiPort), false);
    assert.equal(await allow("192.0.2.1", apiPort), true);
  } finally { await Promise.all([first.release(), second.release()]); }
});

test("embedded listeners share startup and close open sockets before recovery", limitTime, async (t) => {
  const listeners = [];
  const lifecycle = embeddedPanelLifecycle(() => {
    const label = String(listeners.length + 1);
    const listener = createServer((_req, res) => res.end(label));
    listeners.push(listener);
    return listener;
  });
  t.after(() => lifecycle.close());

  const startup = lifecycle.url();
  assert.equal(lifecycle.url(), startup);
  const first = await startup;
  assert.equal(await (await fetch(first)).text(), "1");

  const connection = connect(Number(new URL(first).port), "127.0.0.1");
  t.after(() => connection.destroy());
  const accepted = once(listeners[0], "connection");
  const disconnected = once(connection, "close");
  await accepted;

  listeners[0].emit("error", new Error("simulated listener failure"));
  const replacement = lifecycle.url();
  assert.equal(lifecycle.url(), replacement);
  assert.equal(listeners.length, 1, "replacement must wait for listener cleanup");
  assert.equal(await (await fetch(await replacement)).text(), "2");
  await disconnected;
  assert.equal(listeners[0].listening, false);
  assert.equal(listeners.length, 2);
});

test("closing the embedded lifecycle cancels pending startup and prevents later starts", limitTime, async () => {
  let starts = 0;
  const lifecycle = embeddedPanelLifecycle(() => { starts++; return createServer(); });
  const startup = lifecycle.url();
  const closed = lifecycle.close();
  assert.equal(await startup, undefined);
  await closed;
  assert.equal(await lifecycle.url(), undefined);
  assert.equal(starts, 1);
});

test("an embedded listener startup timeout closes that attempt and allows a fresh one", limitTime, async (t) => {
  const stalled = createServer();
  stalled.listen = () => stalled;
  const stopped = once(stalled, "close");
  let attempts = 0;
  const lifecycle = embeddedPanelLifecycle(() => ++attempts === 1 ? stalled :
    createServer((_req, res) => res.end("recovered")), 200);
  t.after(() => lifecycle.close());
  assert.equal(await lifecycle.url(), undefined);
  await stopped;
  assert.equal(await (await fetch(await lifecycle.url())).text(), "recovered");
  assert.equal(attempts, 2);
});

for (const stopping of [false, true]) {
  test(`panel startup before publication ${stopping ? "is cancelled by stdio EOF" : "shares pending link requests"}`, limitTime, async (t) => {
    const build = await isolatedBuild(t);
    await instrumentPanelStartup(build);
    const client = await openServer(t, { ...build, env: { TEST_PANEL_STARTUP: "pause" } });
    const port = await waitFor(() => readFile(join(build.storage, "test-bound"), "utf8").catch(() => undefined));
    const url = `http://127.0.0.1:${port}/`;
    assert.equal((await fetch(url)).status, 503);
    client.sendCall(100, {}, linkToolName);
    client.sendCall(101, {}, linkToolName);
    assert.deepEqual((await client.request("tools/list")).result.tools.map(({ name }) => name), discoveredToolNames,
      "Link calls must wait while MCP stays responsive");
    if (stopping) {
      assert.equal(await client.finish(), ""); // No late link or signal-based termination.
      assert.deepEqual(await readdir(registryPath(build)), []);
      await assert.rejects(fetch(url));
    } else {
      await writeFile(join(build.storage, "test-resume"), "ready");
      assert.deepEqual((await client.receive(100)).result.structuredContent, { url });
      assert.deepEqual((await client.receive(101)).result.structuredContent, { url });
      assert.equal((await readdir(registryPath(build))).length, 1);
      assert.equal((await fetch(url)).status, 200);
      assert.equal(await client.finish(), "");
    }
  });
}

async function manualPanel(build, nodeArgs = []) {
  const processHandle = spawn(process.execPath, [...nodeArgs, build.entrypoint, "--settings"], {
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

test("the local panel serves browser-ready Connection, HTTP Policies, Credential Profiles and TLS alongside classic settings", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const { url } = await manualPanel(build);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-security-policy"), "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; connect-src 'self'");
  const html = await page.text();
  assert.match(html, /id="connection-root"/);
  assert.match(html, /<script type="module" src="\/panel-assets\/connection\.js"><\/script>/);
  assert.match(html, /href="\/panel-assets\/connection\.css"/);
  const [script, style, classic, policies, profiles, tls] = await Promise.all(["panel-assets/connection.js", "panel-assets/connection.css", "classic", "http-policies", "credential-profiles", "tls"]
    .map((path) => fetch(new URL(path, url))));
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /^text\/javascript/);
  const mountIds = [];
  const bundle = await script.text();
  assert.match(bundle, /Future requests can send a managed credential or access token to this HTTPS endpoint/);
  assert.doesNotMatch(bundle, /Trusted HTTPS origin/);
  runInNewContext(bundle, { document: { getElementById(id) { mountIds.push(id); return null; } } }, { timeout: 1_000 });
  assert.deepEqual(mountIds, ["connection-root"], "The bundle starts without Node globals");
  assert.equal(style.status, 200);
  assert.match(style.headers.get("content-type"), /^text\/css/);
  assert.match(await style.text(), /\.pm-shell/);
  for (const section of [policies, profiles, tls]) {
    assert.equal(section.status, 200);
    assert.equal(section.headers.get("content-security-policy"), page.headers.get("content-security-policy"));
    assert.match(await section.text(), /<script type="module" src="\/panel-assets\/connection\.js"><\/script>/);
  }
  assert.equal(classic.status, 200);
  assert.doesNotMatch(classic.headers.get("content-security-policy"), /script-src/);
  const classicHtml = await classic.clone().text();
  assert.match(classicHtml, /id="credential-profiles"/);
  assert.match(classicHtml, /Built-in HTTP body limit: 1,048,576 bytes \(1 MiB\)/);
  assert.match(classicHtml, /Share allowlisted response header values with the AI agent/);
  await formTicket(classic);
});

async function profilesState(panel) {
  const response = await fetch(new URL("credential-profiles/state", panel));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

async function reviewProfile(panel, fields, ticket) {
  const response = await postForm(panel, "credential-profiles/review", { ...fields, ticket: ticket ?? (await profilesState(panel)).ticket });
  assert.equal(response.status, 200);
  return response.json();
}

const saveProfile = (panel, fields) => postForm(panel, "credential-profiles/save", fields);

test("Credential Profiles reviews add, replace and remove with protected reveal and revision checks", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const tls = localhostCertificate();
  const received = [];
  const api = await fixture(t, (req, res) => { received.push(req.headers["x-fixture-key"] ?? req.headers.authorization); res.end("ok"); }, tls);
  const env = await trustCertificate(build, tls.cert);
  const client = await openServer(t, { ...build, env });
  const panel = await panelUrl(client);
  const { url: standalone } = await manualPanel(build);
  await saveOrdinary(panel, { endpoint: api.url, timeoutMs: "10000" });
  const before = await readFile(settingsPath(build), "utf8");
  const history = await readdir(historyPath(build));
  const state = await profilesState(panel);
  assert.deepEqual(state.profiles, []);
  const fields = { alias: "service", mode: "apiKey", headerName: "X-Fixture-Key" };
  const firstValue = "fixture-profile-first";
  const nextValue = "fixture-profile-next";
  const add = { ...fields, kind: "add", ticket: state.ticket };
  const reviewPath = "credential-profiles/review";
  assert.equal((await postForm(panel, reviewPath, add, null)).status, 403);
  const invalid = await postForm(panel, reviewPath, { ...add, origin: `https://${firstValue}@example.test` });
  assert.equal(invalid.status, 400);
  const issue = await invalid.json();
  assert.equal(issue.field, undefined);
  assert.equal(issue.error.includes(firstValue), false);
  for (const field of ["username", "password", "value"]) {
    const rejected = await postForm(panel, reviewPath, { ...add, [field]: firstValue });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.text()).includes(firstValue), false);
  }
  assert.equal((await saveProfile(panel, { ticket: state.ticket, value: firstValue })).status, 409);
  const proposed = await reviewProfile(panel, add, state.ticket);
  const other = await reviewProfile(standalone, { ...fields, kind: "add" });
  assert.deepEqual(proposed.proposed, { mode: fields.mode, headerName: fields.headerName });
  assert.equal(proposed.previous, null);
  assert.equal(await readFile(settingsPath(build), "utf8") === before, true);
  assert.deepEqual(await readdir(historyPath(build)), history);
  assert.equal((await saveProfile(standalone, { ticket: proposed.ticket, value: firstValue })).status, 409);
  assert.equal((await postForm(panel, "credential-profiles/save", { ticket: proposed.ticket, value: firstValue }, new URL(standalone).origin)).status, 403);
  const added = await saveProfile(panel, { ticket: proposed.ticket, value: firstValue });
  assert.equal(added.status, 200);
  assert.deepEqual(await added.json(), { cleanupWarning: false });
  assert.equal((await saveProfile(standalone, { ticket: other.ticket, value: nextValue })).status, 409);
  assert.equal((await saveProfile(panel, { ticket: proposed.ticket, value: nextValue })).status, 409);
  const stored = await profilesState(standalone);
  assert.deepEqual(stored.profiles, [{ alias: fields.alias, metadata: proposed.proposed, reveal: true }]);
  assert.equal((await postForm(standalone, reviewPath, { ...add, ticket: stored.ticket })).status, 400);
  assert.equal((await postForm(panel, "reveal", { alias: fields.alias }, null)).status, 403);
  const reveal = await postForm(panel, "reveal", { alias: fields.alias });
  assert.equal(reveal.status, 200);
  assert.equal(reveal.headers.get("cache-control"), "no-store");
  assert.equal((await reveal.text()).includes(firstValue), true);
  for (const path of ["credential-profiles", "classic", "connection/state", "http-policies/state"]) {
    assert.equal((await (await fetch(new URL(path, panel))).text()).includes(firstValue), false);
  }

  const legacy = await postForm(standalone, reviewPath, { kind: "add", alias: "legacy", ticket: stored.ticket,
    mode: "oauthPasswordCredentials", grant: "password", clientId: "legacy-fixture", tokenUrl: `${api.url}/token` });
  assert.equal(legacy.status, 400);
  assert.equal((await legacy.json()).field, "legacyOptIn");
  const digest = { kind: "edit", alias: fields.alias, mode: "digest", allowLegacyMd5: "true" };
  const checked = await reviewProfile(standalone, digest, stored.ticket);
  assert.deepEqual(checked.previous, proposed.proposed);
  assert.deepEqual(checked.proposed, { mode: "digest", allowLegacyMd5: true });
  assert.equal(JSON.stringify(checked).includes(firstValue), false);
  const afterAdd = await readdir(historyPath(build));
  assert.equal((await saveProfile(standalone, { ticket: checked.ticket })).status, 400);
  assert.deepEqual(await readdir(historyPath(build)), afterAdd);
  assert.equal(api.requests.length, 0);
  const call = { method: "GET", credentialAlias: fields.alias };
  assert.equal(readResult(await client.call(call)).body, "ok");
  assert.equal(received[0] === firstValue, true);
  const edit = await reviewProfile(standalone, { kind: "edit", alias: fields.alias, mode: "bearer" }, stored.ticket);
  assert.equal((await saveProfile(standalone, { ticket: edit.ticket, value: nextValue })).status, 200);
  assert.equal(api.requests.length, 1);
  const current = readResult(await client.call(call));
  assert.equal(current.responseTimeoutPolicy.limitMs, 10_000);
  assert.equal(received[1] === `Bearer ${nextValue}`, true);
  const remove = await reviewProfile(panel, { kind: "remove", alias: fields.alias });
  assert.equal(remove.previous.mode, "bearer");
  assert.equal((await saveProfile(panel, { ticket: remove.ticket })).status, 200);
  assert.deepEqual((await profilesState(standalone)).profiles, []);
  assert.equal((await postForm(panel, "reveal", { alias: fields.alias })).status, 404);
  assert.equal(api.requests.length, 2);
  assert.equal(await client.finish(), "");
});

test("live credential aliases round-trip through both panels, settings, and MCP without normalization", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const tls = localhostCertificate();
  const api = await fixture(t, (req, res) => {
    res.end(req.headers.authorization === "Bearer fixture-expanded-alias" ? "authenticated" : "unexpected");
  }, tls);
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert) });
  const panel = await panelUrl(client);
  await saveOrdinary(panel, { endpoint: api.url });
  const longAlias = "1 Test  API-".padEnd(254, "_") + " ";
  const store = settingsStore(build.storage);
  const special = { alias: "__proto__", mode: "digest" };
  const first = await reviewProfile(panel, { ...special, kind: "add" });
  assert.equal((await saveProfile(panel, { ticket: first.ticket, username: digestUser.username, value: digestUser.password })).status, 200);
  const original = await store.read();
  assert.equal(Object.hasOwn(original.settings.credentials, special.alias), true);
  assert.equal(Object.hasOwn(original.credentialRevisions, special.alias), true);

  const classic = await formTicket(await fetch(new URL("classic", panel)));
  const confirmation = await postForm(panel, "confirm", { ticket: classic, kind: "credential", alias: longAlias, mode: "bearer" });
  assert.equal((await postForm(panel, "save", { ticket: await formTicket(confirmation), value: "fixture-expanded-alias" })).status, 200);
  assert.equal((await store.read()).credentialRevisions[special.alias], original.credentialRevisions[special.alias]);
  assert.deepEqual((await listProfiles(client)).profiles, [
    { alias: longAlias, mode: "bearer" }, { alias: special.alias, mode: "digest" },
  ]);
  assert.equal((await selectProfile(client, longAlias)).activeCredentialAlias, longAlias);
  assert.equal(readResult(await client.call({ method: "GET" })).body, "authenticated");
  assert.equal(readResult(await client.call({ method: "GET", credentialAlias: longAlias })).body, "authenticated");
  for (const alias of [longAlias.toLowerCase(), longAlias.trim()]) {
    readResult(await client.call({ method: "GET", credentialAlias: alias }), "credential_not_found");
  }
  const state = await profilesState(panel);
  for (const alias of ["", longAlias + "x", "Tab\tAlias", "Line\n", "Invalid!"]) {
    const rejected = await postForm(panel, "credential-profiles/review", { ticket: state.ticket, kind: "add", mode: "bearer", alias });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).field, "alias");
  }
  const one = await reviewProfile(panel, { kind: "add", mode: "bearer", alias: "7" }, state.ticket);
  assert.equal(one.alias, "7");
  const removal = await reviewProfile(panel, { kind: "remove", alias: special.alias }, state.ticket);
  assert.equal((await saveProfile(panel, { ticket: removal.ticket })).status, 200);
  assert.deepEqual((await listProfiles(client)).profiles, [{ alias: longAlias, mode: "bearer" }]);
  assert.equal(await client.finish(), "");
});

test("Connection reviews, confirms and clears endpoints without probing the API or replacing HTTP policies", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  let requests = 0;
  const api = await fixture(t, (req, res) => {
    requests++;
    res.setHeader("Content-Type", "text/plain");
    res.end(req.url);
  });
  const [first, second] = await Promise.all([openServer(t, build), openServer(t, build)]);
  const url = await panelUrl(first);
  const { url: standalone } = await manualPanel(build);
  await saveOrdinary(url, { timeoutMs: "10000", allowedResponseHeaders: "" });
  const baseline = await readFile(settingsPath(build), "utf8");
  const history = await readdir(historyPath(build));
  const snapshot = async (panel) => {
    const response = await fetch(new URL("connection/state", panel));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const state = await response.json();
    assert.deepEqual(Object.keys(state).sort(), ["endpoint", "ticket"]);
    return state;
  };
  const reviewEndpoint = async (panel, ticket, endpoint) => {
    const response = await postForm(panel, "connection/review", { ticket, endpoint });
    assert.equal(response.status, 200);
    return response.json();
  };
  const draft = await snapshot(url);
  const otherDraft = await snapshot(standalone);
  assert.equal(draft.endpoint, null);
  const endpoint = `${api.url}/configured`;
  assert.equal((await postForm(url, "connection/review", { ticket: draft.ticket, endpoint }, null)).status, 403);
  assert.equal((await postForm(url, "connection/review", { ticket: draft.ticket, endpoint: `${api.url}/?q=fixture` })).status, 400);
  assert.equal((await postForm(url, "connection/review", { ticket: draft.ticket, endpoint: standalone })).status, 400);
  assert.equal((await postForm(url, "connection/save", { ticket: draft.ticket })).status, 409);
  const abandoned = await reviewEndpoint(url, draft.ticket, `${api.url}/abandoned`);
  assert.equal(abandoned.proposed, `${api.url}/abandoned`);
  const reviewed = await reviewEndpoint(url, draft.ticket, endpoint);
  const staleReview = await reviewEndpoint(standalone, otherDraft.ticket, `${api.url}/stale`);
  assert.equal(reviewed.previous, null);
  assert.equal(reviewed.proposed, endpoint);
  assert.equal(await readFile(settingsPath(build), "utf8"), baseline);
  assert.deepEqual(await readdir(historyPath(build)), history);
  assert.equal(requests, 0);
  assert.equal((await postForm(standalone, "connection/save", { ticket: reviewed.ticket })).status, 409);
  assert.equal((await postForm(url, "connection/save", { ticket: reviewed.ticket, endpoint: `${api.url}/unreviewed` })).status, 400);
  assert.equal((await postForm(url, "connection/save", { ticket: reviewed.ticket }, new URL(standalone).origin)).status, 403);
  const saved = await postForm(url, "connection/save", { ticket: reviewed.ticket });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { cleanupWarning: false });
  const committedHistory = await readdir(historyPath(build));
  assert.equal((await postForm(url, "connection/save", { ticket: reviewed.ticket })).status, 409);
  assert.equal((await postForm(standalone, "connection/save", { ticket: staleReview.ticket })).status, 409);
  assert.deepEqual(await readdir(historyPath(build)), committedHistory);
  assert.equal((await snapshot(standalone)).endpoint, endpoint);
  assert.equal(requests, 0);
  for (const client of [first, second]) {
    const result = readResult(await client.call());
    assert.equal(result.body, "/configured");
    assert.equal(result.responseTimeoutPolicy.limitMs, 10_000);
    assert.deepEqual(result.headerPolicy.allowedNames, []);
  }
  const replacement = `${api.url}/replacement`;
  const replaced = await reviewEndpoint(standalone, (await snapshot(standalone)).ticket, replacement);
  assert.equal(replaced.previous, endpoint);
  assert.equal(replaced.proposed, replacement);
  assert.equal((await postForm(standalone, "connection/save", { ticket: replaced.ticket })).status, 200);
  const clear = await reviewEndpoint(url, (await snapshot(url)).ticket, "");
  assert.equal(clear.previous, replacement);
  assert.equal(clear.proposed, null);
  assert.equal((await postForm(url, "connection/save", { ticket: clear.ticket })).status, 200);
  assert.equal((await snapshot(standalone)).endpoint, null);
  for (const client of [first, second]) readResult(await client.call(), "endpoint_not_configured");
  assert.equal(requests, 2);
  assert.equal(await first.finish(), "");
  assert.equal(await second.finish(), "");
});

test("HTTP Policies suggests registered and custom headers without offering duplicates or protected names", async () => {
  // Compile the browser's pure selection logic without a browser or a separate test loader.
  const ts = await import("typescript");
  const policy = new URL("../dist/response-header-policy.js", import.meta.url).href;
  const source = await readFile(new URL("../panel/response-header-options.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source.replace("../src/response-header-policy.js", policy), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const { headerSuggestions, headerListIssue } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`);
  const catalog = headerSuggestions("", []);
  assert.ok(catalog.length >= 250);
  assert.equal(new Set(catalog.map(({ name }) => name)).size, catalog.length);
  assert.ok(catalog.some(({ label }) => label === "Content-Digest"));
  assert.ok(catalog.some(({ label }) => label === "Sec-Fetch-Storage-Access"));
  assert.equal(headerSuggestions("CONTENT-", ["Content-Type"]).some(({ name }) => name === "content-type"), false);
  assert.equal(headerSuggestions("CoNtEnT-DiG", [])[0].name, "content-digest");
  assert.deepEqual(headerSuggestions(" X-Custom-Fixture ", []), [{ name: "x-custom-fixture", label: "Use custom header: X-Custom-Fixture" }]);
  assert.deepEqual(headerSuggestions("set-cookie", []).map(({ name }) => name), ["set-cookie2"]);
  for (const invalid of ["bad name", "x-a,x-b", "set-cookie", "X-Custom-Fixture", ""]) {
    assert.equal(headerListIssue(["x-custom-fixture", invalid]).index, 1);
  }
  assert.equal(headerListIssue(["  X-Custom-Fixture  ", "content-type"]), undefined);
  assert.equal(headerListIssue([]), undefined);
});

test("HTTP Policies confirms only reviewed values, preserves the endpoint and supplies defaults to both MCP revisions", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const api = await fixture(t, (req, res) => {
    res.setHeader("X-Custom-Fixture", "visible-fixture");
    res.setHeader("Set-Cookie", "session=synthetic-fixture");
    res.setHeader("Content-Type", "text/plain");
    res.end(req.url);
  });
  const endpoint = `${api.url}/fixed`;
  const [first, second] = await Promise.all([openServer(t, build), openServer(t, build, legacyProtocolVersion)]);
  const url = await panelUrl(first);
  const { url: standalone } = await manualPanel(build);
  await saveOrdinary(url, { endpoint });
  const getState = async (panel, route = "http-policies/state") => {
    const response = await fetch(new URL(route, panel));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  };
  const original = await getState(url);
  const { ticket, defaults, limits, ...saved } = original;
  assert.deepEqual(saved, { timeoutMs: 30_000, httpBodyLimitBytes: 1_048_576, returnResponseHeaderValues: true,
    allowedResponseHeaders: ["content-type", "retry-after", "date"] });
  assert.deepEqual(defaults, saved);
  assert.deepEqual(limits, { timeoutMs: [1, 1_800_000], httpBodyLimitBytes: [1, 16_777_216] });
  const proposed = { timeoutMs: 20_000, httpBodyLimitBytes: 128, returnResponseHeaderValues: false, allowedResponseHeaders: [] };
  const form = { ...proposed, allowedResponseHeaders: "" };
  const review = (panel, draftTicket, values = form) => postForm(panel, "http-policies/review", { ticket: draftTicket, ...values });
  const confirm = (panel, formTicket) => postForm(panel, "http-policies/save", { ticket: formTicket });
  const history = await readdir(historyPath(build));
  for (const [field, value] of [["timeoutMs", 0], ["httpBodyLimitBytes", 16_777_217], ["allowedResponseHeaders", "invalid header"]]) {
    const invalid = await review(url, ticket, { ...form, [field]: value });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).field, field);
  }
  assert.equal((await review(url, ticket, { ...form, endpoint })).status, 400);
  assert.equal((await confirm(url, ticket)).status, 409);
  const pending = await review(url, ticket);
  assert.equal(pending.status, 200);
  const confirmed = await pending.json();
  assert.deepEqual(confirmed.previous, saved);
  assert.deepEqual(confirmed.proposed, proposed);
  const concurrent = await review(standalone, (await getState(standalone)).ticket, { ...form, timeoutMs: 25_000 });
  assert.equal(concurrent.status, 200);
  const other = await concurrent.json();
  assert.deepEqual(await readdir(historyPath(build)), history);
  assert.deepEqual(api.requests, []);
  assert.equal((await postForm(url, "connection/save", { ticket: confirmed.ticket })).status, 409);
  assert.equal((await postForm(url, "http-policies/save", { ticket: confirmed.ticket }, new URL(standalone).origin)).status, 403);
  const committed = await confirm(url, confirmed.ticket);
  assert.equal(committed.status, 200);
  assert.deepEqual(await committed.json(), { cleanupWarning: false });
  assert.equal((await confirm(standalone, other.ticket)).status, 409);
  const persisted = await getState(standalone);
  assert.deepEqual(persisted.allowedResponseHeaders, []);
  assert.equal((await getState(url, "connection/state")).endpoint, endpoint);
  assert.deepEqual(api.requests, []);
  for (const client of [first, second]) {
    const result = readResult(await client.call());
    assert.equal(result.body, "/fixed");
    assert.equal(result.responseTimeoutPolicy.limitMs, 20_000);
    assert.equal(result.bodyPolicy.limitBytes, 128);
    assert.equal(result.headerPolicy.valuesEnabled, false);
    assert.deepEqual(result.headerPolicy.allowedNames, []);
    const override = readResult(await client.call({ timeoutMs: 5_000, maxResponseBodyBytes: 32, returnResponseHeaderValues: true }));
    assert.equal(override.responseTimeoutPolicy.limitMs, 5_000);
    assert.equal(override.bodyPolicy.limitBytes, 32);
    assert.equal(override.headerPolicy.valuesEnabled, true);
    assert.deepEqual(override.headerPolicy.allowedNames, []);
  }
  const custom = await review(standalone, persisted.ticket, { ...form, returnResponseHeaderValues: true,
    allowedResponseHeaders: "Content-Type,X-Custom-Fixture,x-custom-fixture,SET-COOKIE" });
  assert.equal(custom.status, 200);
  const customReview = await custom.json();
  assert.deepEqual(customReview.previous.allowedResponseHeaders, []);
  assert.deepEqual(customReview.proposed.allowedResponseHeaders, ["content-type", "x-custom-fixture"]);
  assert.equal((await confirm(standalone, customReview.ticket)).status, 200);
  assert.deepEqual((await getState(url)).allowedResponseHeaders, ["content-type", "x-custom-fixture"]);
  const withCustom = readResult(await first.call());
  assert.equal(withCustom.headers["x-custom-fixture"], "visible-fixture");
  assert.equal(withCustom.headers["set-cookie"].reason, "protected_header");
  assert.equal(await first.finish(), "");
  assert.equal(await second.finish(), "");
});

test("Connection distinguishes unavailable settings, unconfirmed saves and committed cleanup warnings", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const store = settingsStore(build.storage);
  for (let revision = 1; revision <= 5; revision++) {
    const { stamp } = await store.recover();
    assert.equal(await store.save(stamp, { endpoint: `https://example.test/revision-${revision}` }), "saved");
  }
  const { url } = await manualPanel(build);
  const state = () => fetch(new URL("connection/state", url));
  const active = await readFile(settingsPath(build), "utf8");
  const history = await readdir(historyPath(build));
  const initial = await (await state()).json();
  const endpoint = "https://example.test/reviewed";
  const review = async (ticket) => {
    const response = await postForm(url, "connection/review", { ticket, endpoint });
    assert.equal(response.status, 200);
    return response.json();
  };
  const reviewed = await review(initial.ticket);
  const save = (ticket) => postForm(url, "connection/save", { ticket });

  const prepared = join(build.storage, ".settings-prepared");
  await mkdir(prepared);
  const unconfirmed = await save(reviewed.ticket);
  assert.equal(unconfirmed.status, 503);
  assert.match((await unconfirmed.json()).error, /Could not confirm the save.*Reload saved settings/);
  assert.equal(await readFile(settingsPath(build), "utf8"), active);
  assert.deepEqual(await readdir(historyPath(build)), history);
  await rename(prepared, join(build.storage, "prepared-blocker"));
  assert.equal((await save(reviewed.ticket)).status, 409, "A failed confirmation must not be replayable");

  const damaged = "not valid settings fixture";
  await writeFile(settingsPath(build), damaged);
  assert.equal((await fetch(url)).status, 503);
  for (const section of ["connection", "http-policies", "credential-profiles"]) {
    const unavailable = await fetch(new URL(`${section}/state`, url));
    assert.equal(unavailable.status, 503);
    const data = await unavailable.json();
    assert.deepEqual(Object.keys(data), ["error"], "Unavailable settings must not look like saved defaults");
    assert.match(data.error, /Settings are unavailable/);
  }
  assert.equal(await readFile(settingsPath(build), "utf8"), damaged, "Reading the panel must not start recovery");
  assert.deepEqual(await readdir(historyPath(build)), history);
  await writeFile(settingsPath(build), active);

  const reloaded = await (await state()).json();
  assert.equal(reloaded.endpoint, initial.endpoint);
  const confirmed = await review(reloaded.ticket);
  const oldest = historyPath(build, "1.json");
  await rename(oldest, join(build.storage, "oldest-fixture.json"));
  await mkdir(oldest); // A directory cannot be unlinked as an old revision file.
  const committed = await save(confirmed.ticket);
  assert.equal(committed.status, 200);
  assert.deepEqual(await committed.json(), { cleanupWarning: true });
  assert.equal((await (await state()).json()).endpoint, endpoint);
  assert.equal(JSON.parse(await readFile(historyPath(build, "6.json"), "utf8")).endpoint, endpoint);
});

test("standalone panel protects confirmed credential changes and reveals only the selected credential", limitTime, async (t) => {
  const fixtureServer = await fixture(t, (_req, res) => res.end());
  const build = await isolatedBuild(t);
  const { url } = await manualPanel(build);
  assert.notEqual(new URL(url).port, new URL(fixtureServer.url).port);
  const client = await openServer(t, build);
  const embedded = await panelUrl(client);
  assert.notEqual(embedded, url);
  const getWrongHost = () => new Promise((resolve, reject) => {
    get(url, { headers: { Host: "unknown.example.test" } }, (res) => {
      res.resume(); resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(await getWrongHost(), 403);
  assert.equal((await fetch(new URL("save", url))).status, 405);
  assert.equal((await postForm(url, "save", {}, "https://foreign.example.test")).status, 403);
  assert.equal((await postForm(url, "save", {}, new URL(embedded).origin)).status, 403);
  assert.equal((await postForm(url, "save", {}, null)).status, 403);
  assert.equal((await postForm(url, "save", { value: "a".repeat(300_000) })).status, 413);
  assert.equal((await postForm(url, "save", { ticket: "unconfirmed" })).status, 409);
  assert.equal((await review(url, ordinaryForm({ httpBodyLimitBytes: "16777217" }))).status, 400);
  assert.equal((await review(url, ordinaryForm({ endpoint: url }))).status, 400);
  assert.equal((await review(url, ordinaryForm({ endpoint: `http://localhost:${new URL(url).port}/api` }))).status, 400);
  const fixtureKey = "synthetic-key-<em>";
  const metadata = { kind: "credential", alias: "sample", mode: "apiKey", headerName: "X-Sample" };
  const classicForm = await postForm(url, "credential", { ticket: await formTicket(await fetch(new URL("classic", url))), mode: "apiKey" });
  assert.equal(classicForm.status, 200);
  assert.doesNotMatch(await classicForm.text(), /Trusted HTTPS origin|name="origin"/);
  assert.equal((await review(url, { ...metadata, origin: "https://example.test" })).status, 400);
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
  assert.equal((await postForm(url, "reveal", { alias: "sample" }, new URL(embedded).origin)).status, 403);
  const revealed = await postForm(url, "reveal", { alias: "sample" });
  assert.equal(revealed.status, 200);
  assert.equal(revealed.headers.get("cache-control"), "no-store");
  assert.equal(revealed.headers.get("x-frame-options"), "DENY");
  assert.match(await revealed.text(), /synthetic-key-&lt;em&gt;/);
  assert.equal(await readFile(settingsPath(build), "utf8"), beforeReveal);
  assert.equal((await fetch(new URL("settings.json", url))).status, 404);
  assert.equal((await fetch(new URL("settings-history/1.json", url))).status, 404);
  for (const changed of [{ ...metadata, headerName: "X-New" }, { kind: "credential", alias: "sample", mode: "bearer" }]) {
    const prior = await formTicket(await review(url, changed));
    assert.equal((await postForm(url, "save", { ticket: prior })).status, 400);
  }
  assert.equal((await review(url, { ...metadata, mode: "basic" })).status, 400);
  const replacement = await formTicket(await review(url, { kind: "credential", alias: "sample", mode: "basic" }));
  assert.equal((await postForm(url, "save", { ticket: replacement, username: "test-user", value: "test-password" })).status, 200);
  const cleared = await formTicket(await review(url, { kind: "remove", alias: "sample" }));
  assert.equal((await postForm(url, "save", { ticket: cleared })).status, 200);
  assert.equal((await postForm(url, "reveal", { alias: "sample" })).status, 404);
  assert.deepEqual((await readdir(historyPath(build))).sort(), ["1.json", "2.json", "3.json"]);
  assert.equal(await client.finish(), "");
  assert.equal((await fetch(url)).status, 200);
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
  await waitFor(async () => {
    const folder = registryPath(build);
    const files = (await readdir(folder).catch(() => [])).filter((name) => name.startsWith("panel-"));
    const ports = await Promise.all(files.map((file) => readFile(join(folder, file), "utf8")));
    return files.length === 2 && ports.every((port) => Number(port) > 0);
  });
  const [firstUrl, secondUrl] = await Promise.all([panelUrl(first), panelUrl(second)]);
  const { url: standalone } = await manualPanel(build);
  assert.equal(new Set([firstUrl, secondUrl, standalone]).size, 3);
  const list = (await first.request("tools/list")).result.tools;
  readResult(await second.call(), "endpoint_not_configured");
  await saveOrdinary(firstUrl, { endpoint: `${api.url}/before`, httpBodyLimitBytes: "2" });
  const inFlight = first.call();
  await started.promise;
  const old = await formTicket(await review(firstUrl, ordinaryForm({ endpoint: `${api.url}/obsolete` })));
  assert.equal((await postForm(secondUrl, "save", { ticket: old })).status, 409, "Tickets belong to the panel that issued them");
  await saveOrdinary(secondUrl, { endpoint: `${api.url}/after`, httpBodyLimitBytes: "32", timeoutMs: "10000",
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
  await saveOrdinary(standalone, {});
  readResult(await first.call(), "endpoint_not_configured");
  readResult(await second.call(), "endpoint_not_configured");
  assert.equal((await first.call({ command: "not accepted" }, linkToolName)).error.code, -32602);
  const connection = connect(Number(new URL(firstUrl).port), "127.0.0.1");
  t.after(() => connection.destroy());
  await once(connection, "connect");
  const disconnected = once(connection, "close");
  assert.equal(await first.finish(), "");
  await disconnected;
  await assert.rejects(fetch(firstUrl));
  assert.equal((await fetch(secondUrl)).status, 200);
  assert.equal((await fetch(standalone)).status, 200);
  assert.equal((await readdir(registryPath(build))).length, 2);
  await Promise.all([second.finish(), isolated.finish()]);
});

test("panel reads and link lookups never recover settings; MCP recovers without reconnecting", { timeout: 15_000 }, async (t) => {
  const build = await isolatedBuild(t);
  const api = await fixture(t, (_req, res) => res.end("fixture"));
  const first = await openServer(t, build);
  const url = await panelUrl(first);
  await saveOrdinary(url, { endpoint: api.url });
  assert.equal(readResult(await first.call()).body, "fixture");
  await unlink(settingsPath(build));
  assert.equal((await fetch(url)).status, 503);
  const connection = await fetch(new URL("connection/state", url));
  assert.equal(connection.status, 503);
  assert.deepEqual(Object.keys(await connection.json()), ["error"]);
  assert.equal(await panelUrl(first), url);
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

test("all registered panel destinations are blocked in forms and HTTP without changing settings", limitTime, async (t) => {
  const api = await fixture(t, (_req, res) => res.end("unrelated api"));
  const build = await isolatedBuild(t);
  const client = await openServer(t, build);
  const other = await openServer(t, build, legacyProtocolVersion);
  const url = await panelUrl(client);
  const secondUrl = await panelUrl(other);
  const { url: manual } = await manualPanel(build);
  const draft = await formTicket(await review(url, ordinaryForm({ endpoint: api.url })));
  const newBinding = await reservePanel(build.storage);
  try {
    await newBinding.publish(Number(new URL(api.url).port));
    assert.equal((await postForm(url, "save", { ticket: draft })).status, 400, "Confirmation must recheck new bindings");
  } finally { await newBinding.release(); }
  for (const panel of [url, secondUrl, manual]) {
    const port = new URL(panel).port;
    const endpoint = `http://localhost:${port}/`;
    assert.equal((await review(url, ordinaryForm({ endpoint }))).status, 400);
    await writeSettings(build, { endpoint, httpBodyLimitBytes: 812 });
    const active = await readFile(settingsPath(build), "utf8");
    const blocked = readResult(await client.call({ maxResponseBodyBytes: 5, returnResponseHeaderValues: false }), "endpoint_not_allowed");
    assertAbsentResponse(blocked);
    assert.equal(blocked.responseTimeMs, null);
    assert.equal(blocked.bodyPolicy.limitBytes, 812);
    assert.equal(blocked.headerPolicy.valuesEnabled, true);
    assert.equal(await readFile(settingsPath(build), "utf8"), active);
  }
  assert.equal(await panelUrl(client), url);
  await saveOrdinary(url, { endpoint: api.url });
  assert.equal(readResult(await client.call()).body, "unrelated api");
  assert.equal(await client.finish(), "");
  assert.equal(await other.finish(), "");
});

test("standalone expiry closes only its own listener", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  const client = await openServer(t, build);
  const url = await panelUrl(client);
  const clock = "const schedule = setTimeout; globalThis.setTimeout = (fn, ms, ...rest) => schedule(fn, ms === 300000 ? 500 : ms, ...rest);";
  const standalone = await manualPanel(build, ["--import", `data:text/javascript,${encodeURIComponent(clock)}`]);
  assert.notEqual(standalone.url, url);
  assert.deepEqual(await standalone.closed, [0, null]);
  await assert.rejects(fetch(standalone.url));
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await readdir(registryPath(build))).length, 1);
  assert.equal(await client.finish(), "");
});

const oauthProfile = (tokenUrl, options = {}) => ({
  mode: "oauthClientCredentials", tokenUrl, clientId: "client: synthetic",
  clientSecret: "secret +synthetic&value", scope: "read write", ...options,
});
const oauthCall = { credentialAlias: "service" };
const fixtureAccess = "oAuth-demo-access";
const tokenJson = (res, fields = {}) => {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ token_type: "bEaReR", access_token: fixtureAccess, expires_in: 300, ...fields }));
};

const legacyPasswordProfile = (tokenUrl) => ({
  mode: "oauthPasswordCredentials", tokenUrl, clientId: "fixture-client:password-grant", legacyOptIn: true,
  username: "fixture-legacy-user", password: "fixture pass+&",
});

test("OAuth Password Credentials requires explicit per-profile consent and sends secrets only to the confirmed token URL", limitTime, async (t) => {
  const tls = localhostCertificate();
  const accesses = [];
  const provider = await fixture(t, (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      accesses.push({ auth: req.headers.authorization, type: req.headers["content-type"], fields: Object.fromEntries(new URLSearchParams(body)) });
      tokenJson(res, { refresh_token: "fixture-unused-refresh" });
    });
  }, tls);
  const apiHeaders = [];
  const api = await fixture(t, (req, res) => {
    apiHeaders.push(req.headers);
    res.setHeader("X-Fixture-Legacy-User", "omitted name");
    res.setHeader("X-Public", "fixture pass+&");
    res.end(`${req.headers.authorization} fixture-legacy-user fixture+pass%2B%26 fixture-unused-refresh`);
  }, tls);
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, tls.cert);
  const modern = await openServer(t, { ...build, env, settings: { endpoint: api.url, allowedResponseHeaders: ["x-public"] } });
  const legacy = await openServer(t, { ...build, env }, legacyProtocolVersion);
  const panel = await panelUrl(modern);
  const ticket = await formTicket(await fetch(panel));
  assert.match(await (await postForm(panel, "credential", { ticket, mode: "oauth" })).text(), /Grant Type.*Password Credentials/);
  const options = await postForm(panel, "credential", { ticket, mode: "oauth", grant: "password" });
  const optionsHtml = await options.text();
  assert.match(optionsHtml, /name="legacyOptIn" value="true" required>/);
  assert.match(optionsHtml, /RFC 9700/);
  assert.doesNotMatch(optionsHtml, /Callback URL|Authorization URL|Use PKCE/);

  const { username, password, legacyOptIn, ...profile } = legacyPasswordProfile(`${provider.url}/token?tenant=sample%2fteam`);
  const savedProfile = { ...profile, username, password };
  for (const optIn of [undefined, false, "true"]) {
    assert.equal(settingsSchema.safeParse({ credentials: { service: { ...savedProfile, legacyOptIn: optIn } } }).success, false);
  }
  const metadata = { ...profile, kind: "credential", grant: "password", alias: "service", scope: "read" };
  for (const input of [metadata, { ...metadata, legacyOptIn: "false" }]) {
    const rejected = await review(panel, input);
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /Explicitly enable this legacy grant/);
  }
  const enabled = { ...metadata, legacyOptIn: String(legacyOptIn) };
  for (const input of [{ tokenUrl: profile.tokenUrl.replace("https:", "http:") },
    { tokenUrl: `${profile.tokenUrl}&%70assword=override` }, { username }, { callbackUrl: "http://127.0.0.1:1234/callback" }]) {
    assert.equal((await review(panel, { ...enabled, ...input })).status, 400);
  }
  assertAbsentResponse(readResult(await modern.call(oauthCall), "credential_not_found"));
  const confirm = await review(panel, enabled);
  const confirmHtml = await confirm.clone().text();
  for (const label of ["Access Token URL", "Username", "Password", "Client ID", "Client Secret", "Scope"]) assert.ok(confirmHtml.includes(label));
  assert.match(confirmHtml, /tenant=sample%2fteam.*RFC 9700/);
  assert.equal((await postForm(panel, "save", { ticket: await formTicket(confirm), username })).status, 400);
  assert.equal((await postForm(panel, "save", { ticket: await formTicket(await review(panel, enabled)), username, password })).status, 200);
  const page = await (await fetch(panel)).text();
  assert.equal(page.includes(username) || page.includes(password), false);
  assert.doesNotMatch(page, /Review sign in/);
  const revealed = await (await postForm(panel, "reveal", { alias: "service" })).text();
  assert.ok(revealed.includes(username) && revealed.includes("fixture pass+&amp;"));
  assertAbsentResponse(readResult(await modern.call({ ...oauthCall, headers: { Authorization: "fixture-conflict" } }), "credential_header_conflict"));
  for (const client of [modern, modern, legacy]) {
    const call = readResult(await client.call(oauthCall));
    assert.equal(call.body, "[REDACTED] [REDACTED] [REDACTED] [REDACTED]");
    assert.deepEqual(call.headers["x-public"], "[REDACTED]");
    assert.equal(Object.hasOwn(call.headers, "x-fixture-legacy-user"), false);
  }
  assert.deepEqual(provider.requests, Array(2).fill(["POST", "/token?tenant=sample%2fteam"]));
  assert.deepEqual(accesses, Array(2).fill({ auth: undefined, type: "application/x-www-form-urlencoded",
    fields: { grant_type: "password", username, password, scope: "read", client_id: profile.clientId } }));
  assert.deepEqual(apiHeaders.map((headers) => headers.authorization), Array(3).fill(`Bearer ${fixtureAccess}`));
  const secondApi = await fixture(t, (req, res) => res.end(req.headers.authorization), tls);
  await saveOrdinary(panel, { endpoint: secondApi.url });
  assert.equal(readResult(await modern.call(oauthCall)).body, "[REDACTED]");
  assert.deepEqual(secondApi.requests, [["GET", "/"]]);
  assert.equal(provider.requests.length, 2, "a resource origin change does not cause a token exchange");
  assert.equal((await readFile(settingsPath(build), "utf8")).includes(fixtureAccess), false);
  for (const entry of await readdir(historyPath(build))) {
    const contents = await readFile(historyPath(build, entry), "utf8");
    assert.equal(contents.includes(fixtureAccess) || contents.includes("fixture-unused-refresh"), false);
  }
  assert.equal(await modern.finish(), "");
  assert.equal(await legacy.finish(), "");
});

const digestAlias = { credentialAlias: "digest-api" };
const digestUser = { username: "fixture-digest-user", password: "fixture-digest-password" };
const digestRealm = "fixture, realm";
const digestNonce = "fixture-digest-nonce";
const digestChallenge = (algorithm, qop, extra = "") =>
  `Digest realm="${digestRealm}", nonce="${digestNonce}", algorithm=${algorithm}, qop="${qop}"${extra}`;
const digestFields = (header = "") => Object.fromEntries([...header.matchAll(/(\w+)=(?:"([^"]*)"|([^, ]+))/g)]
  .map(([, name, quoted, token]) => [name, quoted ?? token]));

function verifyDigest(method, uri, body, header, algorithm, qop) {
  const fields = digestFields(header);
  const hash = { MD5: "md5", "SHA-256": "sha256", "SHA-512-256": "sha512-256" }[algorithm.replace(/-sess$/, "")];
  const h = (text) => createHash(hash).update(text).digest("hex");
  const userSecret = h(`${digestUser.username}:${digestRealm}:${digestUser.password}`);
  const a1 = algorithm.endsWith("-sess") ? h(`${userSecret}:${digestNonce}:${fields.cnonce}`) : userSecret;
  const a2 = h(`${method}:${uri}${qop === "auth-int" ? `:${h(body)}` : ""}`);
  return header.startsWith("Digest ") && fields.username === digestUser.username && fields.realm === digestRealm &&
    fields.nonce === digestNonce && fields.uri === uri && fields.algorithm === algorithm && fields.qop === qop &&
    /^[0-9a-f]{32}$/.test(fields.cnonce) && /^[0-9a-f]{8}$/.test(fields.nc) &&
    fields.response === h(`${a1}:${digestNonce}:${fields.nc}:${fields.cnonce}:${qop}:${a2}`);
}

test("Digest accepts a fixed MD5 vector only with opt-in and rejects malformed or unscoped challenges", () => {
  const origin = "https://api.example.test";
  const uri = "/dir/index.html";
  const header = 'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"';
  const authOnly = header.replace("auth,auth-int", "auth");
  assert.equal(selectDigestChallenge([authOnly], origin, uri, false), undefined);
  const challenge = selectDigestChallenge([authOnly], origin, uri, true);
  const signed = digestAuthorization({ username: "Mufasa", password: "Circle Of Life" }, challenge,
    { method: "GET", path: uri }, "0a4f113b", 1);
  assert.equal(digestFields(signed.value).response, "6629fae49393a05397450978507c4ef1");

  const select = (...values) => selectDigestChallenge(values, origin, uri, false);
  const strong = digestChallenge("SHA-256", "auth");
  for (const bad of [`${strong}, nonce="duplicate"`, `${strong}, opaque="unterminated`,
    `${strong}, charset=unknown`, `${strong}, domain="https://other.example.test/dir"`,
    digestChallenge("SHA-256", "unknown"), digestChallenge("unsupported", "auth")]) assert.equal(select(bad), undefined);
  assert.equal(select(`${strong}, domain="/dir ${origin}/another"`).spaces.length, 2);
  assert.equal(coversDigestTarget(select(`${strong}, domain="/dir"`).spaces, "/directory"), false);
  assert.equal(coversDigestTarget(select(strong).spaces, `${uri}?other=1`), false);
  const highest = select(`Basic realm="not, Digest", ${strong}`, digestChallenge("SHA-512-256-sess", "auth, auth-int"));
  assert.equal(highest.algorithm, "SHA-512-256-sess");
  assert.equal(highest.qop, "auth-int");
});

test("Digest signs one read follow-up for each algorithm class on both MCP revisions", limitTime, async (t) => {
  const tls = localhostCertificate();
  const observed = [];
  const api = await fixture(t, (req, res) => {
    const { searchParams } = new URL(req.url, "https://fixture.test");
    const algorithm = searchParams.get("algorithm");
    const qop = searchParams.get("qop");
    const authorization = req.headers.authorization;
    observed.push(Boolean(authorization));
    if (searchParams.has("shared-budget")) {
      const timer = setTimeout(() => {
        if (!authorization) res.writeHead(401, { "WWW-Authenticate": digestChallenge(algorithm, qop) });
        res.end("late response");
      }, 950);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    if (!authorization || searchParams.has("reject") || !verifyDigest(req.method, req.url, Buffer.alloc(0), authorization, algorithm, qop)) {
      const digest = digestChallenge(algorithm, qop);
      res.writeHead(401, { "WWW-Authenticate": [`Basic realm="not, Digest", ${digest}`, ...(algorithm.startsWith("SHA-512") ?
        [digestChallenge("SHA-256", qop)] : [])] });
      if (searchParams.has("stall") && !authorization) return res.flushHeaders();
      return res.end("unauthorized");
    }
    res.end("verified");
  }, tls);
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, tls.cert);
  const profile = { mode: "digest", origin: api.url, ...digestUser };
  const modern = await openServer(t, { ...build, env, settings: { endpoint: `${api.url}/items`,
    allowedResponseHeaders: ["www-authenticate"], credentials: { "digest-api": profile, "legacy-md5": { ...profile, allowLegacyMd5: true } } } });
  const legacy = await openServer(t, { ...build, env }, legacyProtocolVersion);
  const args = (method, algorithm, qop, extra = []) => ({ ...digestAlias, method,
    query: [["algorithm", algorithm], ["qop", qop], ["item", "a +/Ż"], ...extra] });
  for (const [client, method, algorithm, qop] of [[modern, "GET", "SHA-256", "auth"],
    [legacy, "HEAD", "SHA-256-sess", "auth"], [modern, "OPTIONS", "SHA-512-256", "auth-int"],
    [legacy, "GET", "SHA-512-256-sess", "auth-int"], [modern, "GET", "MD5", "auth"], [legacy, "GET", "MD5-sess", "auth"]]) {
    const before = observed.length;
    const extra = method === "GET" && algorithm === "SHA-256" ? [["stall", ""]] : [];
    const result = readResult(await client.call({ ...args(method, algorithm, qop, extra),
      ...(algorithm.startsWith("MD5") && { credentialAlias: "legacy-md5" }) }));
    assert.equal(result.code, 200);
    assert.deepEqual(observed.slice(before), [false, true]);
    assert.ok(api.requests[before + 1][1].includes("item=a+%2B%2F%C5%BB"));
  }
  const before = observed.length;
  const disabled = readResult(await modern.call(args("GET", "MD5", "auth")));
  assert.equal(disabled.code, 401);
  assert.equal(disabled.headers["www-authenticate"].reason, "protected_header");
  assert.equal(readResult(await legacy.call(args("GET", "SHA-256", "auth", [["reject", ""]]))).code, 401);
  assert.deepEqual(observed.slice(before), [false, false, true]);
  const timed = readResult(await modern.call({ ...args("GET", "SHA-256", "auth", [["shared-budget", ""]]), timeoutMs: 1_600 }), "timeout");
  assertAbsentResponse(timed); // The first 401 was a probe, not the final API response.
  assert.deepEqual(observed.slice(before + 3), [false, true]);
  assert.equal(await modern.finish(), "");
  assert.equal(await legacy.finish(), "");
});

test("Digest panel profiles gate writes on process-local, scoped challenges and never replay a 401", limitTime, async (t) => {
  const tls = localhostCertificate();
  const recorded = [];
  let stale = false;
  const api = await fixture(t, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const auth = req.headers.authorization;
      const valid = !!auth && verifyDigest(req.method, req.url, bytes, auth, "SHA-256", "auth-int");
      recorded.push({ valid, count: digestFields(auth).nc, bytes });
      if (!valid || stale) {
        const scope = ', domain="/items https://other.example.test/", opaque="fixture-digest-opaque"';
        res.writeHead(401, { "WWW-Authenticate": digestChallenge("SHA-256", "auth-int", scope + (stale ? ", stale=true" : "")) });
        return res.end("unauthorized");
      }
      res.setHeader("Authentication-Info", `rspauth="${digestFields(auth).response}"`);
      res.setHeader("X-Public", digestFields(auth).response);
      res.end(`${auth} ${digestUser.password}`);
    });
  }, tls);
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, tls.cert);
  const endpoint = `${api.url}/items`;
  const allowedResponseHeaders = "authentication-info, x-public, www-authenticate";
  const modern = await openServer(t, { ...build, env, settings: { endpoint, allowedResponseHeaders: allowedResponseHeaders.split(", ") } });
  const legacy = await openServer(t, { ...build, env }, legacyProtocolVersion);
  const panel = await panelUrl(modern);
  const labelPage = await postForm(panel, "credential", { ticket: await formTicket(await fetch(panel)), mode: "digest" });
  assert.match(await labelPage.text(), /Digest Auth.*Allow legacy MD5 algorithms/s);
  const metadata = { kind: "credential", mode: "digest", alias: digestAlias.credentialAlias };
  assert.equal((await review(panel, { ...metadata, allowLegacyMd5: "false" })).status, 400);
  const saveProfile = async () => {
    const confirm = await review(panel, metadata);
    const html = await confirm.clone().text();
    assert.match(html, /Username.*Password/s);
    assert.doesNotMatch(html, /Client Secret|Access Token URL/);
    assert.equal((await postForm(panel, "save", { ticket: await formTicket(confirm), username: digestUser.username, value: digestUser.password })).status, 200);
  };
  await saveProfile();
  const posted = Buffer.from([0, 0xff, 0x26, 0x0a]);
  const write = { ...digestAlias, method: "POST", query: [["name", "x /+z"]],
    body: { type: "raw", encoding: "base64", data: posted.toString("base64") } };
  const blocked = async (client) => assertAbsentResponse(readResult(await client.call(write), "digest_challenge_required"));
  await blocked(modern);
  assertAbsentResponse(readResult(await modern.call({ ...digestAlias, headers: { authorization: "fixture-conflict" } }), "credential_header_conflict"));
  assert.equal(api.connections(), 0);
  const learned = readResult(await modern.call(digestAlias));
  assert.equal(learned.code, 200);
  assert.equal(learned.body, "[REDACTED] [REDACTED]");
  assert.equal(learned.headers["authentication-info"].reason, "protected_header");
  assert.equal(learned.headers["x-public"], "[REDACTED]");
  await blocked(legacy);
  await saveOrdinary(panel, { endpoint: `${api.url}/items-outside`, allowedResponseHeaders });
  await blocked(modern);
  assert.deepEqual(api.requests, [["GET", "/items"], ["GET", "/items"]]);
  await saveOrdinary(panel, { endpoint: `${endpoint}/child`, allowedResponseHeaders });
  assert.equal(readResult(await modern.call(write)).code, 200);
  assert.deepEqual(recorded[2], { valid: true, count: "00000002", bytes: posted });
  assert.deepEqual(api.requests[2], ["POST", "/items/child?name=x+%2F%2Bz"]);
  stale = true;
  const rejected = readResult(await modern.call(write));
  assert.equal(rejected.code, 401);
  assert.equal(rejected.headers["www-authenticate"].reason, "protected_header");
  assert.deepEqual(recorded[3], { valid: true, count: "00000003", bytes: posted });
  await blocked(modern);
  assert.equal(api.requests.length, 4);
  stale = false;
  assert.equal(readResult(await modern.call(digestAlias)).code, 200);
  await saveProfile(); // Identical replacement is still a new profile revision.
  await blocked(modern);
  assert.equal(api.requests.length, 6);
  for (const path of [settingsPath(build), ...Array.from({ length: 4 }, (_, i) => historyPath(build, `${i + 1}.json`))]) {
    assert.doesNotMatch(await readFile(path, "utf8"), /fixture-digest-nonce|fixture-digest-opaque/);
  }
  assert.equal(await modern.finish(), "");
  assert.equal(await legacy.finish(), "");
});

test("Digest verifies TLS despite the launch exception and does not follow redirects", limitTime, async (t) => {
  const tls = localhostCertificate();
  const other = await fixture(t, (_, res) => res.end("must not reach"), tls);
  const api = await fixture(t, (_, res) => res.writeHead(302, { Location: other.url }).end(), tls);
  const build = await isolatedBuild(t);
  const settings = { endpoint: api.url, credentials: { "digest-api": { mode: "digest", origin: api.url, ...digestUser } } };
  const exception = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  const untrusted = await openServer(t, { ...build, env: exception, settings });
  assertAbsentResponse(readResult(await untrusted.call(digestAlias), "tls_certificate_untrusted"));
  assert.equal(api.requests.length, 0);
  const trusted = await openServer(t, { ...build, env: { ...exception, ...await trustCertificate(build, tls.cert) } });
  assert.equal(readResult(await trusted.call(digestAlias)).code, 302);
  assert.equal(other.connections(), 0);
  await writeSettings(build, { ...settings, endpoint: api.url.replace("https:", "http:") });
  assertAbsentResponse(readResult(await trusted.call(digestAlias), "credential_https_required"));
  assert.equal(api.requests.length, 1);
  assert.doesNotMatch(await untrusted.finish(), /fixture-digest-/);
  assert.doesNotMatch(await trusted.finish(), /fixture-digest-/);
});

test("OAuth Password Credentials uses only the selected client authentication and never falls back or refreshes", limitTime, async (t) => {
  const tls = localhostCertificate();
  const exchanges = [];
  const provider = await fixture(t, (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const fields = Object.fromEntries(new URLSearchParams(body));
      exchanges.push({ auth: req.headers.authorization, fields });
      if (req.url === "/redirect") {
        res.writeHead(307, { Location: `${provider.url}/token` }).end("fixture-provider-private");
        return;
      }
      tokenJson(res, { expires_in: undefined, refresh_token: "fixture-unused-refresh" });
    });
  }, tls);
  const api = await fixture(t, (_req, res) => res.writeHead(401).end("fixture-resource-denial"), tls);
  const build = await isolatedBuild(t);
  const settings = { endpoint: api.url, credentials: { service: {
    ...legacyPasswordProfile(`${provider.url}/token`), clientSecret: "fixture client+&",
  } } };
  const { username, password, clientId, clientSecret } = settings.credentials.service;
  const rawGrant = { grant_type: "password", username, password };
  const expectedBasic = `Basic ${Buffer.from("fixture-client%3Apassword-grant:fixture+client%2B%26").toString("base64")}`;
  const untrusted = await openServer(t, { ...build, env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, settings });
  assertAbsentResponse(readResult(await untrusted.call(oauthCall), "token_acquisition_failed"));
  assert.equal(provider.requests.length, 0);
  assert.equal(api.connections(), 0);
  const diagnostics = await untrusted.finish();
  assert.equal([username, password, clientSecret].some((value) => diagnostics.includes(value)), false);

  const client = await openServer(t, { ...build, env: { NODE_TLS_REJECT_UNAUTHORIZED: "0", ...await trustCertificate(build, tls.cert) } });
  assert.equal(readResult(await client.call(oauthCall)).code, 401);
  assert.deepEqual(exchanges, [{ auth: expectedBasic, fields: rawGrant }]);
  assert.equal(api.requests.length, 1, "a resource 401 is final");
  assert.equal(readResult(await client.call(oauthCall)).code, 401);
  assert.deepEqual(exchanges[1], exchanges[0], "an undated access token is not reused or refreshed");

  const service = { ...settings.credentials.service, clientAuth: "client_secret_post", tokenUrl: `${provider.url}/redirect` };
  await writeSettings(build, { ...settings, credentials: { service } });
  const failure = readResult(await client.call(oauthCall), "token_acquisition_failed");
  assertAbsentResponse(failure);
  assert.doesNotMatch(JSON.stringify(failure), /fixture-provider-private/);
  assert.deepEqual(exchanges[2], { auth: undefined, fields: { ...rawGrant, client_id: clientId, client_secret: clientSecret } });
  assert.deepEqual(provider.requests, [["POST", "/token"], ["POST", "/token"], ["POST", "/redirect"]]);
  assert.equal(api.requests.length, 2);

  const untrustedApi = await fixture(t, (_req, res) => res.end(), localhostCertificate());
  await writeSettings(build, { ...settings, endpoint: untrustedApi.url });
  assertAbsentResponse(readResult(await client.call(oauthCall), "tls_certificate_untrusted"));
  assert.equal(untrustedApi.requests.length, 0);
  assert.equal((await client.finish()).includes(clientSecret), false);
});

test("OAuth Client Credentials uses confirmed profiles, independently in both MCP revisions", limitTime, async (t) => {
  const tls = localhostCertificate();
  const tokenRequests = [];
  const provider = await fixture(t, (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (part) => { body += part; });
    req.on("end", () => {
      tokenRequests.push({ authorization: req.headers.authorization, type: req.headers["content-type"],
        input: Object.fromEntries(new URLSearchParams(body)) });
      tokenJson(res, { refresh_token: "unused-synthetic-refresh" });
    });
  }, tls);
  const seen = [];
  const api = await fixture(t, (req, res) => {
    seen.push(req.headers.authorization);
    res.setHeader(`X-${fixtureAccess}`, "reflected as an original field name");
    res.setHeader("X-Public", req.headers.authorization ?? "none");
    res.end(`${req.headers.authorization ?? "none"} unused-synthetic-refresh`);
  }, tls);
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, tls.cert);
  const modern = await openServer(t, { ...build, env, settings: { endpoint: api.url,
    allowedResponseHeaders: ["x-public"] } });
  const legacy = await openServer(t, { ...build, env }, legacyProtocolVersion);
  const panel = await panelUrl(modern);
  const ticket = await formTicket(await fetch(panel));
  const grants = await postForm(panel, "credential", { ticket, mode: "oauth" });
  assert.match(await grants.text(), /Grant Type.*Client Credentials.*Authorization Code/);
  const options = await postForm(panel, "credential", { ticket, mode: "oauth", grant: "client_credentials" });
  const html = await options.text();
  assert.equal(options.status, 200);
  assert.match(html, /OAuth 2.0 — Client Credentials/);
  for (const label of ["Access Token URL", "Client ID", "Scope"]) assert.ok(html.includes(label));
  assert.doesNotMatch(html, /Callback URL|Authorization URL|Username|API key only/);
  assert.match(await (await postForm(panel, "credential", { ticket, mode: "none" })).text(), /no profile to save/);

  const { clientSecret, ...profile } = oauthProfile(`${provider.url}/token?audience=a%2fb&vendor=2`);
  const metadata = { ...profile, kind: "credential", alias: "service", grant: "client_credentials" };
  for (const tokenUrl of [`${panel}token`, `${provider.url}/token#`, `${provider.url}/token?%67rant_type=other`,
    provider.url.replace("https://", "https://a@"), "https://[::1", "https://example.test:badport/token"]) {
    assert.equal((await review(panel, { ...metadata, tokenUrl })).status, 400);
  }
  assert.equal((await review(panel, { ...metadata, username: "not-a-client-credentials-field" })).status, 400);
  const confirm = await review(panel, metadata);
  assert.match(await confirm.clone().text(), /Client Secret/);
  assert.match(await confirm.clone().text(), /audience=a%2fb&amp;vendor=2/);
  const save = async (fields = metadata) => {
    const ticket = await formTicket(await review(panel, fields));
    assert.equal((await postForm(panel, "save", { ticket, value: clientSecret })).status, 200);
  };
  assert.equal((await postForm(panel, "save", { ticket: await formTicket(confirm), value: clientSecret })).status, 200);
  await fetch(panel);
  assert.equal(provider.connections(), 0);
  readResult(await modern.call({ ...oauthCall, headers: { aUtHoRiZaTiOn: "not-allowed" } }), "credential_header_conflict");
  readResult(await modern.call({ credentialAlias: "unknown" }), "credential_not_found");
  assert.equal(provider.connections(), 0);
  assert.equal(api.connections(), 0);

  for (const client of [modern, modern, legacy, legacy]) {
    const result = readResult(await client.call(oauthCall));
    assert.equal(result.code, 200);
    assert.equal(result.body, "[REDACTED] [REDACTED]");
    assert.equal(result.headers["x-public"], "[REDACTED]");
    assert.equal(Object.hasOwn(result.headers, `x-${fixtureAccess.toLowerCase()}`), false);
  }
  assert.deepEqual(provider.requests, Array(2).fill(["POST", "/token?audience=a%2fb&vendor=2"]));
  const expectedBasic = `Basic ${Buffer.from("client%3A+synthetic:secret+%2Bsynthetic%26value").toString("base64")}`;
  for (const received of tokenRequests) assert.deepEqual(received, { authorization: expectedBasic,
    type: "application/x-www-form-urlencoded", input: { grant_type: "client_credentials", scope: "read write" } });
  assert.deepEqual(seen, Array(4).fill(`Bearer ${fixtureAccess}`));

  const otherApi = await fixture(t, (req, res) => res.end(req.headers.authorization), tls);
  await saveOrdinary(panel, { endpoint: otherApi.url, timeoutMs: "5000" });
  assert.equal(readResult(await modern.call(oauthCall)).body, "[REDACTED]");
  assert.deepEqual(otherApi.requests, [["GET", "/"]]);
  assert.equal(tokenRequests.length, 2, "changing resource origin does not replace the profile or token");
  await save();
  readResult(await modern.call(oauthCall));
  assert.equal(tokenRequests.length, 3, "an explicit same-value replacement invalidates the alias");
  await save({ ...metadata, clientAuth: "client_secret_post" });
  readResult(await legacy.call(oauthCall));
  assert.deepEqual(tokenRequests.at(-1), { authorization: undefined, type: "application/x-www-form-urlencoded",
    input: { grant_type: "client_credentials", scope: "read write", client_id: profile.clientId, client_secret: clientSecret } });
  await writeFile(settingsPath(build), "{");
  readResult(await legacy.call(oauthCall));
  assert.equal(tokenRequests.length, 5, "restoring a revision must not restore the token");
  for (const file of [settingsPath(build), ...(await readdir(historyPath(build))).map((id) => historyPath(build, id))]) {
    const persisted = await readFile(file, "utf8");
    assert.equal(persisted.includes(fixtureAccess), false);
    assert.equal(persisted.includes("unused-synthetic-refresh"), false);
  }
  assert.equal(await modern.finish(), "");
  assert.match(await legacy.finish(), /^PostMate: Invalid settings were replaced with a saved revision\.$/);
});

test("OAuth Client Credentials validates bounded tokens, reacquires on expiry, and never follows redirects", limitTime, async (t) => {
  const tls = localhostCertificate();
  const trap = await fixture(t, (_req, res) => res.end(), tls);
  let answer = (res) => tokenJson(res, { expires_in: undefined });
  let apiStatus = 200;
  const provider = await fixture(t, (_req, res) => answer(res), tls);
  const api = await fixture(t, (_req, res) => {
    res.writeHead(apiStatus, { Location: trap.url });
    res.end();
  }, tls);
  const build = await isolatedBuild(t);
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: { endpoint: api.url,
    credentials: { service: oauthProfile(`${provider.url}/token`) } } });
  for (const reply of [
    (res) => tokenJson(res, { token_type: "Basic" }),
    (res) => tokenJson(res, { expires_in: "30" }),
    (res) => tokenJson(res, { expires_in: 0 }),
    (res) => tokenJson(res, { access_token: "unsafe token" }),
    (res) => tokenJson(res, { extra: "x".repeat(66_000) }),
    (res) => {
      res.setHeader("Content-Encoding", "gzip");
      const token = gzipSync(JSON.stringify({ token_type: "Bearer", access_token: fixtureAccess }));
      res.end(Buffer.concat([token, ...Array(3_300).fill(gzipSync(""))]));
    },
    (res) => { res.writeHead(307, { Location: trap.url, "X-Private": "provider-marker" }); res.end("provider-marker"); },
    (res) => { res.writeHead(403, { "X-Private": "provider-marker" }); res.end("provider-marker"); },
  ]) {
    answer = reply;
    const data = readResult(await client.call(oauthCall), "token_acquisition_failed");
    assertAbsentResponse(data);
    assert.equal(data.responseTimeMs, null);
    assert.equal(JSON.stringify(data).includes("provider-marker"), false);
  }
  assert.equal(provider.requests.length, 8);
  assert.equal(api.connections(), 0);
  answer = (res) => tokenJson(res, { expires_in: undefined });
  apiStatus = 401;
  assert.equal(readResult(await client.call(oauthCall)).code, 401);
  apiStatus = 307;
  assert.equal(readResult(await client.call(oauthCall)).code, 307);
  assert.equal(provider.requests.length, 10);
  assert.equal(api.requests.length, 2);
  assert.equal(trap.connections(), 0);
  answer = (res) => tokenJson(res, { expires_in: 1 });
  apiStatus = 200;
  readResult(await client.call(oauthCall));
  readResult(await client.call(oauthCall));
  assert.equal(provider.requests.length, 11);
  await sleep(1_010);
  readResult(await client.call(oauthCall));
  assert.equal(provider.requests.length, 12);
  assert.equal(await client.finish(), "");
});

test("OAuth Client Credentials shares an exchange without sharing caller deadlines or cancellation", limitTime, async (t) => {
  const tls = localhostCertificate();
  let pending = Promise.withResolvers();
  const provider = await fixture(t, (_req, res) => pending.resolve(res), tls);
  let answer = (res) => res.end("authorized");
  const api = await fixture(t, (_req, res) => answer(res), tls);
  const build = await isolatedBuild(t);
  const settings = { endpoint: api.url, credentials: { service: oauthProfile(`${provider.url}/token`) } };
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings }, legacyProtocolVersion);
  client.sendCall(710, { ...oauthCall, timeoutMs: 3_000 });
  const first = await pending.promise;
  const timedOut = readResult(await client.call({ ...oauthCall, timeoutMs: 300 }), "timeout");
  assertAbsentResponse(timedOut);
  assert.equal(provider.requests.length, 1);
  assert.equal(first.destroyed, false);
  tokenJson(first, { expires_in: undefined });
  assert.equal(readResult(await client.receive(710)).body, "authorized");

  pending = Promise.withResolvers();
  client.sendCall(711, oauthCall);
  const abandoned = await pending.promise;
  const closed = once(abandoned, "close");
  client.cancel(711);
  await closed;
  assert.equal(api.requests.length, 1);

  pending = Promise.withResolvers();
  answer = () => {};
  client.sendCall(712, { ...oauthCall, timeoutMs: 750 });
  const delayed = await pending.promise;
  await sleep(300);
  tokenJson(delayed, { expires_in: undefined });
  const combined = readResult(await client.receive(712), "timeout");
  assert.equal(combined.responseTimeoutPolicy.limitMs, 750);
  assert.equal(api.requests.length, 2);
  assert.ok(combined.responseTimeMs < 700, "the resource exchange does not get a fresh deadline");

  pending = Promise.withResolvers();
  client.sendCall(713, oauthCall);
  const stale = await pending.promise;
  const store = settingsStore(build.storage);
  assert.equal(await store.save((await store.read()).stamp, { ...settings, credentials: {
    service: { ...settings.credentials.service, clientSecret: "replacement-secret-demo" },
  } }), "saved");
  tokenJson(stale);
  assertAbsentResponse(readResult(await client.receive(713), "credential_unusable"));
  assert.equal(api.requests.length, 2);
  assert.equal(await client.finish(), "");
});

test("OAuth Client Credentials rejects HTTP and panel destinations and always verifies both HTTPS legs", limitTime, async (t) => {
  const tls = localhostCertificate();
  const provider = await fixture(t, (_req, res) => tokenJson(res), tls);
  const api = await fixture(t, (_req, res) => res.end(), localhostCertificate());
  const build = await isolatedBuild(t);
  const settings = { endpoint: api.url, credentials: { service: oauthProfile(`${provider.url}/token`) } };
  const exception = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  const untrusted = await openServer(t, { ...build, env: exception, settings });
  assertAbsentResponse(readResult(await untrusted.call(oauthCall), "token_acquisition_failed"));
  assert.equal(provider.requests.length, 0);
  assert.equal(api.connections(), 0);
  assert.equal((await untrusted.finish()).includes(fixtureAccess), false);

  const client = await openServer(t, { ...build, env: { ...exception, ...await trustCertificate(build, tls.cert) } });
  await writeSettings(build, { ...settings, endpoint: api.url.replace("https:", "http:") });
  assertAbsentResponse(readResult(await client.call(oauthCall), "credential_https_required"));
  const panel = new URL(await panelUrl(client));
  const panelHttps = panel.origin.replace("http:", "https:");
  await writeSettings(build, { ...settings, endpoint: panelHttps });
  assertAbsentResponse(readResult(await client.call(oauthCall), "endpoint_not_allowed"));
  assert.equal(provider.requests.length, 0);

  await writeSettings(build, settings);
  assertAbsentResponse(readResult(await client.call(oauthCall), "tls_certificate_untrusted"));
  assert.equal(provider.requests.length, 1);
  assert.equal(api.requests.length, 0);
  assert.equal((await client.finish()).includes(fixtureAccess), false);
});

test("OAuth Client Credentials does not send a write if the token expires during API TLS", limitTime, async (t) => {
  const tls = localhostCertificate();
  const context = createSecureContext(tls);
  const handshake = Promise.withResolvers();
  const provider = await fixture(t, (_req, res) => tokenJson(res, { expires_in: 1 }), tls);
  const api = await fixture(t, (_req, res) => res.end(), {
    ...tls, SNICallback: (_servername, resume) => handshake.resolve(() => resume(null, context)),
  });
  const build = await isolatedBuild(t);
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings: {
    endpoint: api.url, credentials: { service: oauthProfile(`${provider.url}/token`) },
  } });
  client.sendCall(810, { ...oauthCall, method: "POST" });
  const resume = await handshake.promise;
  await sleep(1_010);
  resume();
  assertAbsentResponse(readResult(await client.receive(810), "token_acquisition_failed"));
  assert.equal(provider.requests.length, 1);
  assert.equal(api.requests.length, 0);
  assert.equal(await client.finish(), "");
});

async function callbackAddress(t) {
  const portHolder = createTcpServer();
  portHolder.listen(0, "127.0.0.1");
  await once(portHolder, "listening");
  const release = () => new Promise((resolve) => portHolder.close(resolve));
  t.after(release);
  return { url: `http://127.0.0.1:${portHolder.address().port}/oauth/%63allback`, release };
}

const authorizationProfile = (provider, callbackUrl) => ({
  mode: "oauthAuthorizationCode", tokenUrl: `${provider}/token?audience=api%2fread`,
  authorizationUrl: `${provider}/authorize?tenant=example%2fteam`, callbackUrl,
  clientId: "desktop-client", scope: "read write", stateContext: "local-context-only",
});

async function oauthAction(panel, kind = "sign-in") {
  const ticket = await formTicket(await review(panel, { alias: "service", kind }));
  return postForm(panel, "oauth", { ticket });
}

async function startAuthorization(panel) {
  const response = await oauthAction(panel);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  return new URL(response.headers.get("location"));
}

async function startProfileAuthorization(panel, profile) {
  const preview = await reviewProfile(panel, { alias: "service", kind: "sign-in" });
  assert.equal(preview.provider, new URL(profile.authorizationUrl).origin);
  assert.equal(preview.callbackUrl, profile.callbackUrl);
  assert.equal((await postForm(panel, "oauth", { ticket: preview.ticket }, null)).status, 403);
  const handoff = await postForm(panel, "oauth", { ticket: preview.ticket });
  assert.equal(handoff.status, 200);
  assert.equal(handoff.headers.get("cache-control"), "no-store");
  const link = /<a rel="noreferrer" href="([^"]+)">Continue to authorization provider<\/a>/.exec(await handoff.text());
  assert.ok(link);
  return new URL(link[1].replaceAll("&amp;", "&"));
}

function authorizationCallback(location, code, changes = {}) {
  const callback = new URL(location.searchParams.get("redirect_uri"));
  callback.search = new URLSearchParams({ state: location.searchParams.get("state"), code, ...changes });
  return callback;
}

test("OAuth Authorization Code binds the exact callback, enforces PKCE, and isolates MCP sessions", limitTime, async (t) => {
  const tls = localhostCertificate();
  const tokenInputs = [];
  const provider = await fixture(t, (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const input = Object.fromEntries(new URLSearchParams(body));
      tokenInputs.push({ input, header: req.headers.authorization });
      tokenJson(res, { expires_in: input.code === "once-demo" ? undefined : 300 });
    });
  }, tls);
  const api = await fixture(t, (req, res) => {
    res.setHeader(`X-${fixtureAccess}`, "reflected field name");
    res.end([req.headers.authorization, tokenInputs.at(-1).input.code, tokenInputs.at(-1).input.code_verifier].join(" "));
  }, tls);
  const { url: callbackUrl, release } = await callbackAddress(t);
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, tls.cert);
  const modern = await openServer(t, { ...build, env, settings: { endpoint: api.url } });
  const legacy = await openServer(t, { ...build, env }, legacyProtocolVersion);
  const { url: standalone } = await manualPanel(build);
  const first = await panelUrl(modern);
  const second = await panelUrl(legacy);
  const formKey = await formTicket(await fetch(standalone));
  const fields = await postForm(standalone, "credential", { ticket: formKey, mode: "oauth", grant: "authorization_code" });
  const html = await fields.text();
  assert.equal(fields.status, 200);
  for (const label of ["Callback URL", "Authorization URL", "Access Token URL", "Client ID", "Scope", "State"]) assert.ok(html.includes(label));
  assert.match(html, /checked disabled> Use PKCE/);
  assert.match(html, /State is local context only/);
  assert.doesNotMatch(html, /Username|name="usePkce"/);

  const profile = authorizationProfile(provider.url, callbackUrl);
  const metadata = { ...profile, alias: "service", kind: "credential", grant: "authorization_code" };
  for (const invalid of [callbackUrl.replace("127.0.0.1", "localhost"), callbackUrl.replace(/:\d+\//, "/"),
    callbackUrl.replace(/\/oauth\/.*/, ""), `${callbackUrl}?`, `${callbackUrl}#`, `https${callbackUrl.slice(4)}`]) {
    assert.equal((await review(standalone, { ...metadata, callbackUrl: invalid })).status, 400);
  }
  assert.equal((await review(standalone, { ...metadata, authorizationUrl: `${provider.url}/authorize?%73tate=override` })).status, 400);
  assert.equal((await review(standalone, { ...metadata, usePkce: "false" })).status, 400);
  const confirm = await review(standalone, metadata);
  assert.match(await confirm.clone().text(), /Client Secret/);
  const proposed = await reviewProfile(standalone, { ...metadata, kind: "add" });
  assert.equal(proposed.proposed.callbackUrl, callbackUrl);
  assert.equal((await saveProfile(standalone, { ticket: proposed.ticket })).status, 200);
  const standaloneState = await profilesState(standalone);
  assert.equal(standaloneState.profiles[0].session, "standalone");
  assert.equal(standaloneState.profiles[0].reveal, false);
  assert.equal((await postForm(standalone, "credential-profiles/review", { alias: "service", kind: "sign-in", ticket: standaloneState.ticket })).status, 409);
  const session = async (panel) => (await profilesState(panel)).profiles[0].session;
  assert.equal(await session(first), "signed-out");
  assert.equal((await review(standalone, { alias: "service", kind: "sign-in" })).status, 404);
  assert.equal((await postForm(standalone, "oauth", {})).status, 404);
  assert.equal((await review(standalone, { ...metadata, alias: "second-server", authorizationUrl: `${provider.url}/other` })).status, 400);
  assertAbsentResponse(readResult(await modern.call(oauthCall), "authorization_required"));
  const occupied = await oauthAction(first);
  assert.equal(occupied.status, 409);
  assert.equal(occupied.headers.has("location"), false);
  assert.equal(provider.requests.length, 0);
  await release();

  const denied = await startProfileAuthorization(first, profile);
  assert.equal(await session(first), "pending");
  assert.equal(await session(second), "signed-out");
  const deniedUrl = authorizationCallback(denied, "unused");
  deniedUrl.searchParams.delete("code");
  deniedUrl.searchParams.set("error", "access_denied");
  deniedUrl.searchParams.set("error_description", "private-denial-marker");
  const deniedPage = await fetch(deniedUrl);
  assert.equal(deniedPage.status, 400);
  assert.doesNotMatch(await deniedPage.text(), /private-denial-marker/);
  assertAbsentResponse(readResult(await modern.call(oauthCall), "authorization_required"));
  assert.equal(await session(first), "signed-out");
  const canceled = await startProfileAuthorization(first, profile);
  const pending = await profilesState(first);
  assert.equal(pending.profiles[0].session, "pending");
  assert.equal(JSON.stringify(pending).includes(canceled.searchParams.get("state")), false);
  const cancellation = await reviewProfile(first, { alias: "service", kind: "cancel-sign-in" }, pending.ticket);
  assert.equal((await saveProfile(first, { ticket: cancellation.ticket })).status, 200);
  assert.equal(await session(first), "signed-out");
  assert.notEqual((await fetch(authorizationCallback(canceled, "canceled-demo")).catch(() => undefined))?.status, 200);

  const replaced = await startAuthorization(first);
  const location = await startAuthorization(first);
  const { searchParams } = location;
  assert.equal(location.pathname, "/authorize");
  assert.ok(location.href.includes("tenant=example%2fteam&"));
  assert.equal(searchParams.get("response_type"), "code");
  assert.equal(searchParams.get("redirect_uri"), callbackUrl);
  assert.equal(searchParams.get("client_id"), profile.clientId);
  assert.equal(searchParams.get("scope"), profile.scope);
  assert.equal(searchParams.get("code_challenge_method"), "S256");
  assert.match(searchParams.get("state"), /^[\w-]{43}$/);
  for (const name of ["state", "code_challenge"]) assert.notEqual(searchParams.get(name), replaced.searchParams.get(name));
  assert.notEqual(searchParams.get("state"), profile.stateContext);
  assert.equal(searchParams.has("client_secret"), false);

  const duplicate = authorizationCallback(location, "bad-duplicate");
  duplicate.searchParams.append("state", searchParams.get("state"));
  const wrongPath = authorizationCallback(location, "bad-path");
  wrongPath.pathname = "/oauth/callback";
  for (const wrong of [duplicate, wrongPath, authorizationCallback(location, "bad-code-and-error", { error: "access_denied" }),
    authorizationCallback(replaced, "bad-old-state"), authorizationCallback(location, "bad-state", { state: "x" })]) {
    const ignored = await fetch(wrong);
    assert.equal(ignored.status, 400);
    assert.equal(ignored.headers.get("cache-control"), "no-store");
    assert.equal(ignored.headers.get("referrer-policy"), "no-referrer");
    assert.doesNotMatch(await ignored.text(), /bad-/);
  }
  assert.equal(provider.requests.length, 0);
  const callback = authorizationCallback(location, "once-demo");
  const accepted = await fetch(callback);
  assert.equal(accepted.status, 200);
  assert.doesNotMatch(await accepted.text(), /once-demo/);
  assert.equal(accepted.headers.get("referrer-policy"), "no-referrer");
  const { input, header } = tokenInputs[0];
  assert.deepEqual(provider.requests, [["POST", "/token?audience=api%2fread"]]);
  assert.deepEqual(Object.keys(input).sort(), ["client_id", "code", "code_verifier", "grant_type", "redirect_uri"]);
  assert.equal(input.grant_type, "authorization_code");
  assert.equal(input.redirect_uri, callbackUrl);
  assert.equal(input.code, "once-demo");
  assert.equal(header, undefined);
  assert.equal(createHash("sha256").update(input.code_verifier).digest("base64url"), searchParams.get("code_challenge"));
  const replayed = await fetch(callback).catch(() => undefined);
  assert.notEqual(replayed?.status, 200);
  assertAbsentResponse(readResult(await legacy.call(oauthCall), "authorization_required"));
  assert.equal(tokenInputs.length, 1);
  const result = readResult(await modern.call(oauthCall));
  assert.equal(result.body, "[REDACTED] [REDACTED] [REDACTED]");
  assert.deepEqual(Object.keys(result.headers).filter((key) => key.includes(fixtureAccess.toLowerCase())), []);
  assertAbsentResponse(readResult(await modern.call(oauthCall), "authorization_required"));

  assert.equal((await fetch(authorizationCallback(await startProfileAuthorization(first, profile), "first-instance-demo"))).status, 200);
  assert.equal((await fetch(authorizationCallback(await startProfileAuthorization(second, profile), "second-instance-demo"))).status, 200);
  const exchangesBeforeSelection = tokenInputs.length;
  await selectProfile(modern, "service");
  assert.equal(await session(first), "signed-in");
  const activeResult = readResult(await modern.call());
  assert.equal(activeResult.code, 200);
  // The fixture also echoes the latest exchange's data, which belongs to the other instance here.
  assert.ok(activeResult.body.startsWith("[REDACTED] "));
  const otherApi = await fixture(t, (req, res) => res.end(req.headers.authorization), tls);
  await saveOrdinary(first, { endpoint: otherApi.url });
  assert.equal(await session(first), "signed-in");
  assert.equal(readResult(await modern.call()).body, "[REDACTED]");
  assert.equal(readResult(await legacy.call(oauthCall)).body, "[REDACTED]");
  assert.deepEqual(otherApi.requests, [["GET", "/"], ["GET", "/"]]);
  await selectProfile(modern, null);
  assert.equal(await session(second), "signed-in");
  assert.equal(tokenInputs.length, exchangesBeforeSelection);
  const signedIn = await profilesState(first);
  assert.equal(signedIn.profiles[0].session, "signed-in");
  assert.equal(JSON.stringify(signedIn).includes(fixtureAccess), false);
  const localSignOut = await reviewProfile(first, { alias: "service", kind: "sign-out" }, signedIn.ticket);
  const historyBeforeSignOut = await readdir(historyPath(build));
  assert.equal((await saveProfile(first, { ticket: localSignOut.ticket })).status, 200);
  assert.equal(await session(first), "signed-out");
  assert.equal(await session(second), "signed-in");
  assert.deepEqual(await readdir(historyPath(build)), historyBeforeSignOut);
  assertAbsentResponse(readResult(await modern.call(oauthCall), "authorization_required"));
  readResult(await legacy.call(oauthCall));
  assert.equal(await modern.finish(), "");
  const restarted = await openServer(t, { ...build, env });
  assertAbsentResponse(readResult(await restarted.call(oauthCall), "authorization_required"));
  readResult(await legacy.call(oauthCall));
  assert.equal(tokenInputs.length, 3);
  for (const file of [settingsPath(build), historyPath(build, "1.json")]) {
    const persisted = await readFile(file, "utf8");
    for (const secret of [fixtureAccess, input.code, input.code_verifier, searchParams.get("state")]) assert.equal(persisted.includes(secret), false);
  }
  assert.equal(await restarted.finish(), "");
  assert.equal(await legacy.finish(), "");
});

test("active credential HTTP defaults support one-call overrides and survive profile changes safely", limitTime, async (t) => {
  const tls = localhostCertificate();
  const pending = Promise.withResolvers();
  const received = [];
  const api = await fixture(t, (req, res) => {
    received.push([req.method, req.headers.authorization]);
    if (req.url.includes("?hold=")) pending.resolve(res);
    else res.end("ok");
  }, tls);
  const otherReceived = [];
  const otherApi = await fixture(t, (req, res) => { otherReceived.push(req.headers.authorization); res.end("alternate API"); }, tls);
  const insecure = await fixture(t, (_req, res) => res.end("no managed authentication"));
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, tls.cert);
  await writeSettings(build, { endpoint: api.url });
  const modern = await openServer(t, { ...build, env });
  const legacy = await openServer(t, { ...build, env }, legacyProtocolVersion);
  const panel = await panelUrl(modern);
  const add = async (alias, value) => {
    const { ticket } = await reviewProfile(panel, { kind: "add", alias, mode: "bearer" });
    assert.equal((await saveProfile(panel, { ticket, value })).status, 200);
  };
  const remove = async (alias) => {
    const { ticket } = await reviewProfile(panel, { kind: "remove", alias });
    assert.equal((await saveProfile(panel, { ticket })).status, 200);
  };
  const sentAs = async (client, args, expected) => {
    assert.equal(readResult(await client.call(args)).code, 200);
    assert.deepEqual(received.at(-1), [args.method ?? "GET", expected]);
  };
  await add("dev", "synthetic-dev-token");
  assert.deepEqual(await listProfiles(modern), { profiles: [{ alias: "dev", mode: "bearer" }], activeCredentialAlias: null });
  await sentAs(modern, { method: "POST" }, undefined);
  await add("staging", "synthetic-staging-token");
  await selectProfile(modern, "dev");
  await selectProfile(legacy, "staging");
  for (const [client, active, override] of [[modern, "dev", "staging"], [legacy, "staging", "dev"]]) {
    await sentAs(client, { method: "POST" }, `Bearer synthetic-${active}-token`);
    await sentAs(client, { credentialAlias: override }, `Bearer synthetic-${override}-token`);
    await sentAs(client, {}, `Bearer synthetic-${active}-token`);
    await sentAs(client, { method: "POST", credentialAlias: null }, undefined);
    const before = api.connections();
    for (const [args, failure] of [[{ credentialAlias: "missing" }, "credential_not_found"],
      [{ credentialAlias: false }, "invalid_arguments"], [{ headers: { authorization: "caller" } }, "credential_header_conflict"]]) {
      assertAbsentResponse(readResult(await client.call(args), failure));
    }
    assert.equal(api.connections(), before);
    assert.equal((await listProfiles(client)).activeCredentialAlias, active);
  }

  const change = await review(panel, ordinaryForm({ endpoint: otherApi.url }));
  const reviewHtml = await change.clone().text();
  assert.match(reviewHtml, /Future requests can send a managed credential or access token.*active profile/);
  assert.match(reviewHtml, /Certificate verification checks the server’s identity.*credentialAlias: null/);
  assert.equal(otherApi.connections(), 0);
  assert.equal((await postForm(panel, "save", { ticket: await formTicket(change) })).status, 200);
  for (const [client, active, override] of [[modern, "dev", "staging"], [legacy, "staging", "dev"]]) {
    assert.equal(readResult(await client.call()).body, "alternate API");
    assert.equal(readResult(await client.call({ credentialAlias: override })).body, "alternate API");
    assert.equal(readResult(await client.call({ credentialAlias: null })).body, "alternate API");
    assert.deepEqual(otherReceived.slice(-3), [`Bearer synthetic-${active}-token`, `Bearer synthetic-${override}-token`, undefined]);
    assert.equal((await listProfiles(client)).activeCredentialAlias, active);
  }
  await saveOrdinary(panel, { endpoint: api.url });
  const edited = await reviewProfile(panel, { kind: "edit", alias: "staging", mode: "bearer" });
  assert.equal((await saveProfile(panel, { ticket: edited.ticket, value: "synthetic-edited-staging-token" })).status, 200);
  assert.equal((await listProfiles(modern)).activeCredentialAlias, "dev");
  await sentAs(modern, {}, "Bearer synthetic-dev-token");

  await saveOrdinary(panel, { endpoint: insecure.url });
  assertAbsentResponse(readResult(await modern.call(), "credential_https_required"));
  assert.equal(insecure.connections(), 0);
  assert.equal(readResult(await modern.call({ credentialAlias: null })).code, 200);
  await saveOrdinary(panel, { endpoint: api.url });

  const beforeSwitch = received.length;
  modern.sendCall(701, { query: [["hold", ""]] });
  const response = await pending.promise;
  assert.deepEqual(received.at(-1), ["GET", "Bearer synthetic-dev-token"]);
  await selectProfile(modern, "staging");
  response.end("completed before switching credentials");
  assert.equal(readResult(await modern.receive(701)).body, "completed before switching credentials");
  assert.equal(received.length, beforeSwitch + 1);
  await sentAs(modern, {}, "Bearer synthetic-edited-staging-token");

  for (const name of ["staging", "dev"]) {
    await remove(name);
    const remaining = name === "staging" ? [{ alias: "dev", mode: "bearer" }] : [];
    assert.deepEqual(await listProfiles(modern), { profiles: remaining, activeCredentialAlias: "staging" });
    const before = api.connections();
    assertAbsentResponse(readResult(await modern.call(), "credential_not_found"));
    assert.equal(api.connections(), before);
  }
  profileToolResult(await modern.call({ credentialAlias: "staging" }, selectProfileToolName), "credential_not_found");
  await add("staging", "synthetic-replacement-token");
  await sentAs(modern, {}, "Bearer synthetic-replacement-token");
  await selectProfile(modern, null);
  await sentAs(modern, {}, undefined);
  assert.equal(await modern.finish(), "");
  assert.equal(await legacy.finish(), "");
});

test("http_request captures the active alias before waiting for its settings snapshot", limitTime, async () => {
  const settings = settingsSchema.parse({ endpoint: "https://api.example.test/", credentials: {
    dev: { mode: "bearer", token: "synthetic-dev" },
    staging: { mode: "apiKey", headerName: "content-type", key: "synthetic-staging" },
  } });
  const snapshot = { kind: "ok", settings, credentialRevisions: {} };
  const blocked = Promise.withResolvers();
  const handlers = new Map();
  registerHttpHandlers({ setRequestHandler: (method, handler) => handlers.set(method, handler) },
    { read: async () => snapshot, recover: () => blocked.promise }, {}, () => assert.fail("No network expected"), { prune() {} });
  const call = (name, args) => handlers.get("tools/call")({ params: { name, arguments: args } }, { mcpReq: { signal: new AbortController().signal } });
  await call(selectProfileToolName, { credentialAlias: "dev" });
  const args = { method: "POST", body: { type: "json", value: null }, headers: { authorization: "caller" } };
  const pending = call(httpToolName, args);
  await call(selectProfileToolName, { credentialAlias: "staging" });
  blocked.resolve(snapshot);
  assert.equal((await pending).structuredContent.error.kind, "credential_header_conflict");
  assert.equal((await call(httpToolName, args)).structuredContent.error.kind, "credential_unusable");
});

test("a successful read through an active Digest profile prepares writes for that profile and origin only", limitTime, async (t) => {
  const tls = localhostCertificate();
  const startApi = (counts) => fixture(t, (req, res) => {
    const auth = req.headers.authorization;
    if (!auth || !verifyDigest(req.method, req.url, Buffer.alloc(0), auth, "SHA-256", "auth")) {
      return res.writeHead(401, { "WWW-Authenticate": digestChallenge("SHA-256", "auth") }).end();
    }
    counts.push(digestFields(auth).nc);
    res.end("ok");
  }, tls);
  const firstCounts = [], secondCounts = [];
  const api = await startApi(firstCounts);
  const otherApi = await startApi(secondCounts);
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, tls.cert);
  const dev = { mode: "digest", ...digestUser };
  const settings = { endpoint: api.url, credentials: { dev, staging: { ...dev, username: "synthetic-missing-user" } } };
  const client = await openServer(t, { ...build, env, settings });
  await selectProfile(client, "dev");
  const post = { method: "POST" };
  const blocked = async () => {
    const before = api.connections();
    assertAbsentResponse(readResult(await client.call(post), "digest_challenge_required"));
    assert.equal(api.connections(), before);
  };
  assert.equal(readResult(await client.call({ credentialAlias: null })).code, 401);
  await blocked();
  assert.equal(readResult(await client.call()).code, 200);
  assert.equal(readResult(await client.call(post)).code, 200);
  await selectProfile(client, "staging");
  await blocked();
  assert.equal(readResult(await client.call({ ...post, credentialAlias: "dev" })).code, 200);
  assert.deepEqual(api.requests.map(([method]) => method), ["GET", "GET", "GET", "POST", "POST"]);
  const panel = await panelUrl(client);
  await selectProfile(client, "dev");
  await saveOrdinary(panel, { endpoint: otherApi.url });
  assertAbsentResponse(readResult(await client.call(post), "digest_challenge_required"));
  assert.equal(otherApi.connections(), 0);
  assert.equal(readResult(await client.call()).code, 200);
  assert.equal(readResult(await client.call(post)).code, 200);
  assert.deepEqual(otherApi.requests.map(([method]) => method), ["GET", "GET", "POST"]);
  assert.deepEqual(secondCounts, ["00000001", "00000002"]);
  await saveOrdinary(panel, { endpoint: api.url });
  assert.equal(readResult(await client.call(post)).code, 200);
  assert.deepEqual(firstCounts, ["00000001", "00000002", "00000003", "00000004"]);
  assert.equal(await client.finish(), "");
});

test("OAuth Authorization Code confidential refresh rotates atomically and cannot undo sign-out or profile replacement", limitTime, async (t) => {
  const tls = localhostCertificate();
  const tokenInputs = [];
  let pending = Promise.withResolvers();
  const provider = await fixture(t, (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const input = Object.fromEntries(new URLSearchParams(body));
      tokenInputs.push({ input, header: req.headers.authorization });
      if (input.code === "normal-demo-code") tokenJson(res, { expires_in: undefined, refresh_token: "first-refresh-demo" });
      else pending.resolve(res);
    });
  }, tls);
  const api = await fixture(t, (req, res) => {
    res.end(`${req.headers.authorization} ${tokenInputs.at(-1).input.refresh_token ?? "resource"}`);
  }, tls);
  const { url: callbackUrl, release } = await callbackAddress(t);
  const build = await isolatedBuild(t);
  const profile = { ...authorizationProfile(provider.url, callbackUrl), clientSecret: "synthetic code+secret" };
  const settings = { endpoint: api.url, credentials: { service: profile } };
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings }, legacyProtocolVersion);
  const panel = await panelUrl(client);
  await release();
  const initial = await startAuthorization(panel);
  assert.equal((await fetch(authorizationCallback(initial, "normal-demo-code"))).status, 200);
  const expectedBasic = `Basic ${Buffer.from("desktop-client:synthetic+code%2Bsecret").toString("base64")}`;
  assert.equal(tokenInputs[0].header, expectedBasic);
  assert.equal(tokenInputs[0].input.client_id, undefined);
  assert.equal(tokenInputs[0].input.client_secret, undefined);
  assert.equal(readResult(await client.call(oauthCall)).body, "[REDACTED] resource");

  client.sendCall(911, { ...oauthCall, timeoutMs: 3_000 });
  const firstRefresh = await pending.promise;
  const timedOut = readResult(await client.call({ ...oauthCall, timeoutMs: 250 }), "timeout");
  assertAbsentResponse(timedOut);
  assert.equal(tokenInputs.length, 2);
  assert.equal(firstRefresh.destroyed, false);
  assert.deepEqual(tokenInputs[1], { input: { grant_type: "refresh_token", refresh_token: "first-refresh-demo" }, header: expectedBasic });
  tokenJson(firstRefresh, { expires_in: undefined, refresh_token: "rotated-refresh-demo" });
  assert.equal(readResult(await client.receive(911)).body, "[REDACTED] [REDACTED]");

  pending = Promise.withResolvers();
  client.sendCall(912, oauthCall);
  const nextRefresh = await pending.promise;
  assert.equal(tokenInputs[2].input.refresh_token, "rotated-refresh-demo");
  tokenJson(nextRefresh, { expires_in: undefined });
  assert.equal(readResult(await client.receive(912)).body, "[REDACTED] [REDACTED]");
  for (const marker of [fixtureAccess, "first-refresh-demo", "rotated-refresh-demo", "normal-demo-code"]) {
    assert.equal((await readFile(settingsPath(build), "utf8")).includes(marker), false);
  }

  pending = Promise.withResolvers();
  client.sendCall(913, oauthCall);
  const lateRefresh = await pending.promise;
  const stopped = once(lateRefresh, "close");
  assert.equal(tokenInputs[3].input.refresh_token, "rotated-refresh-demo");
  assert.equal((await oauthAction(panel, "sign-out")).status, 200);
  await stopped;
  assertAbsentResponse(readResult(await client.receive(913), "credential_unusable"));
  assertAbsentResponse(readResult(await client.call(oauthCall), "authorization_required"));

  pending = Promise.withResolvers();
  const completing = fetch(authorizationCallback(await startAuthorization(panel), "stale-demo-code"));
  const lateCode = await pending.promise;
  const store = settingsStore(build.storage);
  assert.equal(await store.save((await store.read()).stamp, settings, "service"), "saved");
  tokenJson(lateCode);
  const stale = await completing;
  assert.equal(stale.status, 400);
  assert.doesNotMatch(await stale.text(), /stale-demo-code/);
  assertAbsentResponse(readResult(await client.call(oauthCall), "authorization_required"));
  assert.equal(api.requests.length, 3);
  assert.equal(tokenInputs.length, 5);
  assert.equal(await client.finish(), "");
});

test("OAuth Authorization Code discards expired browser attempts without touching the provider", limitTime, async (t) => {
  const { url: callbackUrl, release } = await callbackAddress(t);
  await release();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => schedule(fn, ms === 300_000 ? 250 : ms, ...args));
  const profile = authorizationProfile("https://provider.example.test", callbackUrl);
  const snapshot = { kind: "ok", settings: { endpoint: "https://api.example.test", credentials: { service: profile } },
    credentialRevisions: { service: "revision" } };
  let requests = 0;
  const oauth = oauthSessions({ read: async () => snapshot }, async () => { requests++; return false; }, async () => true);
  t.after(() => oauth.close());
  const location = new URL(await oauth.beginSignIn("service", "revision"));
  assert.equal(oauth.status("service", "revision"), "pending");
  await sleep(350);
  assert.equal(oauth.status("service", "revision"), "signed-out");
  await assert.rejects(fetch(authorizationCallback(location, "expired-demo-code")));
  assert.equal(requests, 0);
});

test("panel publication failure does not disable the HTTP tool or advertise an unverified link", limitTime, async (t) => {
  const api = await fixture(t, (_req, res) => res.end("available"));
  const build = await isolatedBuild(t);
  await writeSettings(build, { endpoint: api.url });
  await instrumentPanelStartup(build);
  const other = await openServer(t, build);
  const otherUrl = await panelUrl(other);
  const client = await openServer(t, { ...build, env: { TEST_PANEL_STARTUP: "fail" } });
  assert.deepEqual((await client.request("tools/list")).result.tools.map(({ name }) => name), discoveredToolNames);
  const link = (await client.call({}, linkToolName)).result;
  assert.equal(link.isError, true);
  assert.equal(link.structuredContent, undefined);
  assert.match(link.content[0].text, /node dist\/index\.js --settings/);
  assert.equal(readResult(await client.call()).body, "available");
  await unlink(settingsPath(build));
  await writeFile(join(build.storage, "test-resume"), "ready");
  const recovered = await panelUrl(client);
  assert.notEqual(recovered, otherUrl);
  assert.equal((await fetch(recovered)).status, 503);
  await assert.rejects(readFile(settingsPath(build)), { code: "ENOENT" });
  assert.equal(await client.finish(), "");
  assert.equal(await other.finish(), "");
});

test("MCP 2026 discovery lists tools without an endpoint and keeps diagnostics off stdout", { timeout: 5_000 }, async (t) => {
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
  assert.deepEqual(listed.result?.tools.map(({ name }) => name), discoveredToolNames);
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
  assert.match(initialized.instructions, /For http_request: Omit maxResponseBodyBytes by default/);

  send({ method: "notifications/initialized" });
  const listed = await request(2, "tools/list", {});
  assert.deepEqual(listed.result?.tools.map(({ name }) => name), discoveredToolNames);
  assert.ok((await finish()) === "", "Expected no protocol diagnostics during legacy discovery");
});

function profileToolResult({ result, error }, expectedError) {
  assert.equal(error, undefined);
  assert.equal(result.isError ?? false, !!expectedError);
  assert.equal(result.ttlMs ?? 0, 0, "Runtime profile results must not be cached");
  const data = result.structuredContent;
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(data) }]);
  if (expectedError) {
    assert.equal(data.error.kind, expectedError);
    assert.equal(typeof data.error.message, "string");
    assert.deepEqual(Object.keys(data), ["error"]);
    assert.deepEqual(Object.keys(data.error), ["kind", "message"]);
  }
  return data;
}

const listProfiles = async (client) => profileToolResult(await client.call({}, listProfilesToolName));
const selectProfile = async (client, credentialAlias) =>
  profileToolResult(await client.call({ credentialAlias }, selectProfileToolName));

test("active credential tools are private, uncached, and instance-local on both MCP revisions", limitTime, async (t) => {
  const tls = localhostCertificate();
  const unreachable = await fixture(t, (_req, res) => res.end("unexpected"), tls);
  const build = await isolatedBuild(t);
  const settings = { credentials: {
    "z-api": { mode: "apiKey", origin: unreachable.url, headerName: "X-Private-Fixture", key: "synthetic-api-key" },
    "a-api": { mode: "oauthClientCredentials", origin: unreachable.url, tokenUrl: `${unreachable.url}/private-token-path`,
      clientId: "synthetic-id", clientSecret: "synthetic-client-secret" },
    "d-api": { mode: "digest", origin: unreachable.url, ...digestUser },
  } };
  await writeSettings(build, settings);
  const original = await readFile(settingsPath(build), "utf8");
  const modern = await openServer(t, build);
  const legacy = await openServer(t, build, legacyProtocolVersion);
  const store = settingsStore(build.storage);
  const { credentialRevisions } = await store.read();
  assert.deepEqual(Object.keys(credentialRevisions).sort(), ["a-api", "d-api"]);
  const profiles = [{ alias: "a-api", mode: "oauthClientCredentials" }, { alias: "d-api", mode: "digest" }, { alias: "z-api", mode: "apiKey" }];
  const notFoundMessage = "No saved credential matches the selected alias. Check the PostMate settings panel.";
  for (const client of [modern, legacy]) {
    const { result } = await client.request("tools/list");
    const [list, set] = result.tools.slice(-2);
    assert.equal(list.annotations.readOnlyHint, true);
    assert.deepEqual(list.inputSchema, { type: "object", properties: {}, additionalProperties: false });
    assert.equal(set.annotations.readOnlyHint, false);
    assert.match(set.description, /explicitly asks/);
    assert.deepEqual(set.inputSchema.required, ["credentialAlias"]);
    assert.equal(set.inputSchema.additionalProperties, false);
    assert.deepEqual(set.inputSchema.properties.credentialAlias.anyOf.map(({ type }) => type), ["string", "null"]);
    assert.deepEqual(await listProfiles(client), { profiles, activeCredentialAlias: null });
    for (const [name, args] of [[listProfilesToolName, { token: "synthetic-malformed-marker" }],
      ...[undefined, {}, { credentialAlias: "" }, { credentialAlias: 0 },
        { credentialAlias: null, token: "synthetic-malformed-marker" }].map((args) => [selectProfileToolName, args])]) {
      const rejected = await client.call(args, name);
      assert.equal(rejected.error?.code, -32602);
      assert.doesNotMatch(JSON.stringify(rejected), /synthetic-malformed-marker/);
    }
    assert.deepEqual(await selectProfile(client, null), { activeCredentialAlias: null, changed: false });
  }

  assert.deepEqual(await selectProfile(modern, "a-api"), { activeCredentialAlias: "a-api", changed: true });
  assert.deepEqual(await selectProfile(legacy, "d-api"), { activeCredentialAlias: "d-api", changed: true });
  assert.deepEqual(await selectProfile(modern, "a-api"), { activeCredentialAlias: "a-api", changed: false });
  for (const [client, name] of [[modern, "a-api"], [legacy, "d-api"]]) {
    assert.deepEqual(profileToolResult(await client.call({ credentialAlias: "missing-fixture" }, selectProfileToolName),
      "credential_not_found"), { error: { kind: "credential_not_found", message: notFoundMessage } });
    assert.deepEqual(await listProfiles(client), { profiles, activeCredentialAlias: name });
  }
  assert.deepEqual(await selectProfile(legacy, null), { activeCredentialAlias: null, changed: true });
  assert.equal((await listProfiles(modern)).activeCredentialAlias, "a-api");
  assert.equal(await readFile(settingsPath(build), "utf8"), original);
  assert.deepEqual((await store.read()).credentialRevisions, credentialRevisions);
  await assert.rejects(readdir(historyPath(build)), { code: "ENOENT" });
  assert.equal(unreachable.connections(), 0);
  assert.equal(await modern.finish(), "");
  const restarted = await openServer(t, build);
  assert.deepEqual(await listProfiles(restarted), { profiles, activeCredentialAlias: null });

  await selectProfile(restarted, "a-api");
  await writeFile(settingsPath(build), "{invalid");
  for (const client of [restarted, legacy]) {
    profileToolResult(await client.call({}, listProfilesToolName), "settings_unavailable");
    profileToolResult(await client.call({ credentialAlias: "z-api" }, selectProfileToolName), "settings_unavailable");
  }
  assert.deepEqual(await selectProfile(restarted, null), { activeCredentialAlias: null, changed: true });
  assert.equal(await readFile(settingsPath(build), "utf8"), "{invalid");
  assert.equal(await restarted.finish(), "");
  assert.equal(await legacy.finish(), "");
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
  assert.equal(empty.bodyPolicy.limitBytes, defaultHttpBodyLimit);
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
  assert.deepEqual((await client.request("tools/list")).result.tools.map(({ name }) => name), discoveredToolNames);
  const data = readResult(await client.call(), "settings_unavailable");
  assertAbsentResponse(data);
  assert.equal(data.responseTimeMs, null);
  assert.equal(data.bodyPolicy.limitBytes, defaultHttpBodyLimit);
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
    assert.deepEqual(listed.tools.map(({ name }) => name), discoveredToolNames);
    const tool = listed.tools.find(({ name }) => name === httpToolName);
    assert.match(tool.description, /call settings and share the returned local link/);
    const url = await panelUrl(client);
    assert.equal((await fetch(new URL("health", url))).status, 200);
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
      assert.equal(data.bodyPolicy.limitBytes, defaultHttpBodyLimit);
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
      assert.equal(data.bodyPolicy.limitBytes, defaultHttpBodyLimit);
      assert.equal(data.headerPolicy.valuesEnabled, true);
      assert.equal(data.error.message, "Invalid arguments for http_request. Check the tool input schema.");
    }
    for (const fields of [{ arguments: {} }, { name: httpToolName, arguments: [] }, { name: httpToolName, arguments: null },
      { name: httpToolName, arguments: 1 }, { name: retiredTool, arguments: {} }, { name: "get_settings_ui_url", arguments: {} }]) {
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
  assert.match(expanded.bodyPolicy.hint, /httpBodyLimitBytes.*1048576 bytes \(1 MiB\).*maxResponseBodyBytes/);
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
      assert.ok(data.error.message.startsWith(`Response body exceeded the effective limit of ${maxResponseBodyBytes} bytes. ${data.bodyPolicy.hint}`));
      assert.match(data.error.message, /Do not retry automatically.*write may already have changed state.*user-requested retry.*omitting an earlier lower override.*already used the saved limit/);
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
const defaultHttpBodyLimit = 1024 * 1024;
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
    assert.deepEqual(properties.credentialAlias.anyOf, [{ type: "string", pattern: "^[A-Za-z0-9 _-]{1,255}$" }, { type: "null" }]);
    assert.deepEqual(properties.method.enum, httpMethods);
    assert.equal(properties.maxResponseBodyBytes.maximum, 16_777_216);
    for (const guidance of [tool.description, properties.maxResponseBodyBytes.description]) {
      assert.match(guidance, /Omit maxResponseBodyBytes by default.*configured response body limit \(httpBodyLimitBytes\)/);
      assert.match(guidance, /only when the user explicitly requests a response body limit or asks to retry a call that returned body_limit_exceeded/);
      assert.match(guidance, /cannot exceed the saved limit/);
    }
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
    assert.match(data.bodyPolicy.hint, /httpBodyLimitBytes.*1 MiB.*Omit maxResponseBodyBytes by default.*cannot exceed the saved limit/);
  }
  assertInvalidHttp(await httpCall(client, { method: "GET", maxResponseBodyBytes: limit + 1 }, "invalid_arguments"), { limit });
  assert.equal(http.requests.length, 14);
  assert.equal(readResult(await client.call()).bodyPolicy.limitBytes, limit);
  assert.equal(await client.finish(), "");
});

test("http_request enforces the 1 MiB default on decoded uploads and GET/POST responses", { timeout: 25_000 }, async (t) => {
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
    assert.ok(data.body === text, "Expected exactly 1 MiB of response text");
    if (body) {
      assert.ok(full.equals(upload), "Expected exactly 1 MiB of decoded request bytes");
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
  const limit = 10 * 1024 * 1024; // Keep the upload larger than the loopback socket buffers.
  const client = await openHttpServer(t, { url: http.url, limit });
  const body = rawBody("a".repeat(limit));
  for (const [id, args] of [[901, { method: "GET" }], [902, { method: "POST", body }]]) {
    started = Promise.withResolvers();
    closed = Promise.withResolvers();
    client.sendCall(id, { ...args, timeoutMs: 60_000 }, httpToolName);
    const req = await started.promise;
    if (args.body) assert.equal(req.complete, false);
    client.cancel(id);
    req.resume();
    await closed.promise;
    assert.deepEqual((await client.request("tools/list")).result.tools.map(({ name }) => name), discoveredToolNames);
  }
  started = Promise.withResolvers();
  closed = Promise.withResolvers();
  client.sendCall(903, { method: "POST", body, timeoutMs: 60_000 }, httpToolName);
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
  const limit = 10 * 1024 * 1024; // Keep the upload larger than the loopback socket buffers.
  const client = await openHttpServer(t, { url: http.url, limit });
  const body = rawBody("a".repeat(limit));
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
  const profiles = {
    known: { mode: "bearer", token: "fixture-bearer" },
    basic: { mode: "basic", username: "synthetic-user", password: "synthetic-password" },
    digest: { mode: "digest", ...digestUser },
    service: oauthProfile(`${secure.url}/token`),
    legacy: legacyPasswordProfile(`${secure.url}/token`),
    interactive: authorizationProfile(secure.url, "http://127.0.0.1:8765/callback"),
    reserved: { mode: "apiKey", headerName: "hOsT", key: "fixture-reserved-key" },
    generated: { mode: "apiKey", headerName: "content-TYPE", key: "fixture-generated-key" },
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
    credential_https_required: "The saved API endpoint must use HTTPS when sending a managed credential.",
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
  await check("credential_https_required", { credentialAlias: "known", headers: { Authorization: "placeholder" } });
  for (const credentialAlias of Object.keys(profiles)) await check("credential_https_required", { credentialAlias });
  await selectProfile(client, "service");
  await check("credential_https_required", { method: "POST" });
  for (const credentialAlias of ["Invalid!", "", "a".repeat(256), "line\n", 0]) await check("invalid_arguments", { credentialAlias });
  await check("invalid_arguments", { credentialAlias: "missing", method: "POST", body: rawBody("a".repeat(1235)) });
  await check("credential_not_found", { credentialAlias: "constructor" });
  assert.equal(plain.connections(), 0);
  assert.equal(secure.connections(), 0);
  assert.equal(readResult(await client.call({ credentialAlias: null })).code, 200);
  await writeSettings(build, active);
  await check("credential_header_conflict", { credentialAlias: "known", headers: { aUtHoRiZaTiOn: "placeholder" } });
  await check("credential_header_conflict", { credentialAlias: "generated", method: "POST", body: { type: "json", value: null },
    headers: { "CONTENT-type": "application/json" } });
  await check("credential_unusable", { credentialAlias: "reserved" });
  await check("credential_unusable", { credentialAlias: "generated", method: "POST", body: { type: "json", value: null } });
  assert.deepEqual(JSON.parse(await readFile(settingsPath(build), "utf8")), active);
  assert.deepEqual(await readdir(historyPath(build)), ["1.json"]);
  assert.deepEqual(await readFile(historyPath(build, "1.json")), history);
  assert.equal(secure.connections(), 0);
  assert.deepEqual(plain.requests, [["GET", "/"]]);
  assert.equal(await client.finish(), "");
});

test("responses omit header names matching any saved credential and keep other policy rules", limitTime, async (t) => {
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
  for (const returnResponseHeaderValues of [true, false]) {
    for (const credential of [{}, { credentialAlias: "mixed" }, { credentialAlias: "normalized" }]) {
      const data = readResult(await client.call({ ...credential, returnResponseHeaderValues }));
      assert.equal(Object.hasOwn(data.headers, "x-mixed-marker"), false);
      assert.equal(Object.hasOwn(data.headers, "x-normalized-marker"), false);
      assert.deepEqual(data.headerPolicy.allowedNames, ["x-mixed-marker", "x-safe"]);
      assert.equal(data.headers["set-cookie"].reason, "protected_header");
      assert.equal(data.headers["x-unlisted"].reason, returnResponseHeaderValues ? "not_allowlisted" : "values_disabled");
      if (returnResponseHeaderValues) assert.equal(data.headers["x-safe"], "first, second");
      else assert.equal(data.headers["x-safe"].reason, "values_disabled");
      assert.equal(data.body, "public body");
    }
  }
  assert.equal(await client.finish(), "");
});

test("plain HTTP without an alias redacts saved raw, HTML-escaped, and JSON-escaped credentials", limitTime, async (t) => {
  const token = "synthetic-bearer-redaction";
  const password = 'synthetic<&"redaction';
  const escaped = "synthetic&lt;&amp;&quot;redaction";
  const api = await fixture(t, (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { "Content-Type": "text/plain", "X-Reflection": token });
    res.end(`safe ${password} | ${escaped} | ${JSON.stringify(password)} | ${token} end`);
  });
  const origin = `https://${new URL(api.url).host}`;
  const client = await openServer(t, { settings: {
    endpoint: api.url, allowedResponseHeaders: ["x-reflection", `x-${token}`],
    credentials: { bearer: { mode: "bearer", origin, token },
      basic: { mode: "basic", origin, username: "synthetic-basic-user", password } },
  } });
  const data = readResult(await client.call());
  assert.equal(data.body, 'safe [REDACTED] | [REDACTED] | "[REDACTED]" | [REDACTED] end');
  assert.equal(data.headers["x-reflection"], "[REDACTED]");
  assert.deepEqual(data.headerPolicy.allowedNames, ["x-reflection"]);
  const partial = readResult(await client.call({ maxResponseBodyBytes: 10 }), "body_limit_exceeded");
  assert.equal(partial.body, null);
  assert.equal(partial.headers["x-reflection"], "[REDACTED]");
  assert.equal(await client.finish(), "");
});

test("reads omit incomplete bodies and fields whose literal would survive redaction", limitTime, async (t) => {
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
  const settings = {
    endpoint: api.url, credentials: { selected: { mode: "bearer", origin: api.url, token: "fixture-read" },
      boundary: profile("x["), limited: profile("fixture-limited") },
    allowedResponseHeaders: ["x-reflected", "x-fixture-read", "location"],
  };
  const client = await openServer(t, { ...build, env: await trustCertificate(build, tls.cert), settings });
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
  const boundary = readResult(await client.call({ credentialAlias: "boundary" }));
  assert.equal(boundary.body, null);
  assert.equal(Object.hasOwn(boundary.headers, "x-reflected"), false);
  assert.equal(boundary.headers["content-type"].reason, "not_allowlisted");
  await writeSettings(build, { ...settings, credentials: { ...settings.credentials, marker: profile("[REDACTED]") } });
  const marker = readResult(await client.call({ credentialAlias: "selected", query: [["redirect", ""]] }));
  assert.equal(marker.code, 307);
  assert.equal(marker.body, null);
  assert.equal(api.requests.length, 5); // No retry on the truncated response.
  assert.equal(await client.finish(), "");
});

async function tlsState(panel) {
  const response = await fetch(new URL("tls/state", panel));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

async function reviewTls(panel, tlsExtraCaCerts = "", tlsRejectUnauthorized = "") {
  return postForm(panel, "tls/review", { ticket: (await tlsState(panel)).ticket, tlsExtraCaCerts, tlsRejectUnauthorized });
}

test("TLS panel overrides the launch CA without a restart, preserves settings on classic saves, and fails closed", {
  ...limitTime, skip: typeof tlsRuntime.getCACertificates !== "function",
}, async (t) => {
  const launchTls = localhostCertificate();
  const savedTls = localhostCertificate();
  const old = await fixture(t, (_req, res) => res.end("launch CA"), launchTls);
  const next = await fixture(t, (_req, res) => res.end("panel CA"), savedTls);
  const build = await isolatedBuild(t);
  const env = await trustCertificate(build, launchTls.cert);
  const path = join(build.cwd, "panel-ca.pem");
  await writeFile(path, savedTls.cert);
  const client = await openServer(t, { ...build, env, settings: { endpoint: old.url } });
  const legacy = await openServer(t, { ...build, env: { ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" } }, legacyProtocolVersion);
  const panel = await panelUrl(client);
  const { tlsExtraCaCerts, tlsRejectUnauthorized, canOverrideExtraCa } = await tlsState(panel);
  assert.deepEqual([tlsExtraCaCerts, tlsRejectUnauthorized, canOverrideExtraCa], [null, null, true]);
  assert.equal(readResult(await client.call()).body, "launch CA");
  const missing = await reviewTls(panel, join(build.cwd, "missing.pem"), "1");
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).field, "tlsExtraCaCerts");
  assert.equal((await reviewTls(panel, "relative.pem", "1")).status, 400);
  assert.equal((await reviewTls(panel, path, "false")).status, 400);
  const preview = await reviewTls(panel, path, "1");
  assert.equal(preview.status, 200);
  const { ticket, previous, proposed } = await preview.json();
  assert.deepEqual(previous, { tlsExtraCaCerts: null, tlsRejectUnauthorized: null });
  assert.deepEqual(proposed, { tlsExtraCaCerts: path, tlsRejectUnauthorized: true });
  assert.deepEqual([old.connections(), next.connections()], [1, 0]);
  assert.equal((await postForm(panel, "tls/save", { ticket })).status, 200);
  assert.deepEqual([old.connections(), next.connections()], [1, 0], "Review and save must not probe either endpoint");
  for (const instance of [client, legacy]) assertAbsentResponse(readResult(await instance.call(), "tls_certificate_untrusted"));
  await saveOrdinary(panel, { endpoint: next.url });
  assert.equal((await tlsState(panel)).tlsExtraCaCerts, path);
  assert.equal(readResult(await client.call()).body, "panel CA");
  await writeFile(path, "not a certificate");
  assertAbsentResponse(readResult(await client.call(), "tls_ca_file_invalid"));
  assert.equal(next.requests.length, 1);
  const clear = await reviewTls(panel);
  assert.equal(clear.status, 200);
  assert.equal((await postForm(panel, "tls/save", { ticket: (await clear.json()).ticket })).status, 200);
  await saveOrdinary(panel, { endpoint: old.url });
  assert.equal(readResult(await client.call()).body, "launch CA");
  assert.equal((await tlsState(panel)).tlsRejectUnauthorized, null);
});

test("TLS panel verification overrides leave OAuth and Digest verification mandatory", limitTime, async (t) => {
  const tls = localhostCertificate();
  const provider = await fixture(t, (_req, res) => tokenJson(res), tls);
  const api = await fixture(t, (_req, res) => res.end("fixture"), tls);
  const build = await isolatedBuild(t);
  const client = await openServer(t, { ...build, env: { NODE_TLS_REJECT_UNAUTHORIZED: "1" }, settings: { endpoint: api.url,
    credentials: { service: oauthProfile(provider.url), "digest-api": { mode: "digest", ...digestUser } } } });
  const panel = await panelUrl(client);
  const preview = await reviewTls(panel, "", "0");
  assert.equal(preview.status, 200);
  const { ticket, proposed } = await preview.json();
  assert.equal(proposed.tlsRejectUnauthorized, false);
  assert.equal((await postForm(panel, "tls/save", { ticket })).status, 200);
  assert.equal(readResult(await client.call()).code, 200);
  assertAbsentResponse(readResult(await client.call(digestAlias), "tls_certificate_untrusted"));
  assertAbsentResponse(readResult(await client.call(oauthCall), "token_acquisition_failed"));
  assert.deepEqual([api.requests.length, provider.requests.length], [1, 0]);
  if ((await tlsState(panel)).canOverrideExtraCa) {
    const { NODE_EXTRA_CA_CERTS: path } = await trustCertificate(build, tls.cert);
    const ca = await reviewTls(panel, path, "0");
    assert.equal(ca.status, 200);
    assert.equal((await postForm(panel, "tls/save", { ticket: (await ca.json()).ticket })).status, 200);
    assert.equal(readResult(await client.call(digestAlias)).code, 200);
    assert.equal(readResult(await client.call(oauthCall)).code, 200);
    assert.deepEqual([api.requests.length, provider.requests.length], [3, 1]);
  }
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
  assert.match(unknownCa.error.message, /PEM.*Extra CA Certificates.*NODE_EXTRA_CA_CERTS.*restart PostMate/);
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

test("only NODE_TLS_REJECT_UNAUTHORIZED=0 permits unverified HTTPS with saved credentials, without permitting HTTP or relaxing redaction", limitTime, async (t) => {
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
      selected: { mode: "bearer", token },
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

  const http = await launch("0", origin.replace("https:", "http:"));
  const before = api.connections();
  assertAbsentResponse(readResult(await http.call(alias), "credential_https_required"));
  assert.equal(api.connections(), before);
  assert.deepEqual(received, []);
  assert.equal((await http.finish()).includes(token), false);
  const insecure = await launch("0");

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
    const ticket = await formTicket(await review(panel, { kind: "credential", alias: "selected", mode: "bearer" }));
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