import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  credentialAliasInputSchema,
  credentialProfilesSchema,
} from "../dist/schemas.js";

const modernProtocolVersion = "2026-07-28";
const legacyProtocolVersion = "2025-11-25";
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function launchPostMate(t, { env = {}, cwd, entrypoint = entry, envFile } = {}) {
  const args = envFile ? ["--env-file", envFile, entrypoint] : [entrypoint];
  const child = spawn(process.execPath, args, { stdio: "pipe", env, cwd });
  const closed = once(child, "close");
  const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const messages = stdout[Symbol.asyncIterator]();
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { diagnostics += chunk; });
  t.after(() => {
    stdout.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });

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

const toolName = "prototype_http_get";
const limitTime = { timeout: 10_000 };
const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": modernProtocolVersion,
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function openServer(t, launchOptions, revision = modernProtocolVersion) {
  const server = launchPostMate(t, launchOptions);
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
  const callParams = (args) => args === undefined ? { name: toolName } : { name: toolName, arguments: args };
  return {
    request,
    call: (args) => request("tools/call", callParams(args)),
    sendCall: (id, args) => server.send({ id, method: "tools/call", params: { ...callParams(args), ...params } }),
    cancel: (id) => server.send({ method: "notifications/cancelled", params: { requestId: id, ...params } }),
    receive: server.receive,
    finish: server.finish,
  };
}

async function fixture(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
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
    assert.deepEqual(Object.keys(data.error).sort(), ["kind", "message"]);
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
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = await mkdtemp(join(tmpdir(), "postmate-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dist = join(root, "dist");
  await mkdir(dist);
  const files = await readdir(dirname(entry), { withFileTypes: true });
  await Promise.all(files.filter((file) => file.isFile()).map(({ name }) =>
    cp(join(dirname(entry), name), join(dist, name))));
  await cp(join(dirname(entry), "..", "package.json"), join(root, "package.json"));
  return { entrypoint: join(dist, "index.js"), cwd, storage: join(dist, "local-data") };
}

function assertCacheableResult(result, method) {
  assert.equal(result.resultType, "complete", `Expected a complete ${method} result`);
  assert.ok(Number.isInteger(result.ttlMs) && result.ttlMs >= 0,
    `Expected a non-negative integer ttlMs for ${method}`);
  assert.ok(result.cacheScope === "private" || result.cacheScope === "public",
    `Expected a valid cacheScope for ${method}`);
}

test("MCP 2026 discovery lists no tools and keeps diagnostics off stdout", { timeout: 5_000 }, async (t) => {
  const { send, request, finish } = launchPostMate(t);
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
  assert.deepEqual(listed.result?.tools, [], `Expected no tools (error code: ${listed.error?.code})`);
  assertCacheableResult(listed.result, "tools/list");
  assert.ok((await finish()) === "PostMate: MCP protocol or transport error.",
    "Expected only the fixed protocol diagnostic on stderr");
});

test("MCP 2025 initialize followed by tools/list matches Auggie discovery", { timeout: 5_000 }, async (t) => {
  const { send, request, finish } = launchPostMate(t);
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
  assert.deepEqual(listed.result?.tools, [], `Expected no tools (error code: ${listed.error?.code})`);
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

test("startup creates only entry-relative local-data and preserves existing files", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  // An untrusted file in the working directory must not configure the tool.
  await writeFile(join(build.cwd, "read.env"), "POSTMATE_READ_URL=http://127.0.0.1:1/ignored\n");
  const first = await openServer(t, build);
  assert.deepEqual((await first.request("tools/list")).result.tools, []);
  assert.equal((await first.call()).error?.code, -32602);
  assert.deepEqual(await readdir(build.storage), []);
  assert.deepEqual(await readdir(build.cwd), ["read.env"]);
  assert.equal(await first.finish(), "");

  const existing = join(build.storage, "existing.txt");
  await writeFile(existing, "fixture data");
  const second = await openServer(t, build);
  assert.deepEqual((await second.request("tools/list")).result.tools, []);
  assert.equal(await readFile(existing, "utf8"), "fixture data");
  assert.equal(await second.finish(), "");
});

test("a file blocking local-data fails startup without altering it or leaking its path", limitTime, async (t) => {
  const build = await isolatedBuild(t);
  await writeFile(build.storage, "do not overwrite");
  assert.equal(await launchPostMate(t, build).finish(1),
    "PostMate: could not initialize the local-data directory; server not started.");
  assert.equal(await readFile(build.storage, "utf8"), "do not overwrite");
});

test("invalid launch settings fail before serving with fixed diagnostics", limitTime, async (t) => {
  const settings = [
    ["POSTMATE_READ_URL", "malformed-synthetic-read-marker"],
    ["POSTMATE_READ_URL", "http://@127.0.0.1/"],
    ["POSTMATE_READ_URL", "http://127.0.0.1/#"],
    ["POSTMATE_READ_URL", "http:127.0.0.1"],
    ["POSTMATE_FOLLOW_REDIRECTS", "TRUE"],
    ["POSTMATE_RETURN_RESPONSE_HEADER_VALUES", "1"],
    ["POSTMATE_MAX_RESPONSE_BODY_BYTES", "10485761"],
    ["POSTMATE_REQUEST_TIMEOUT_MS", "1800001"],
    ["POSTMATE_MAX_REDIRECTS", "-1"],
    ["POSTMATE_MAX_REDIRECTS", "9007199254740992"],
    ["POSTMATE_ALLOWED_RESPONSE_HEADERS", "x-*,Content-Type"],
    ["POSTMATE_ALLOWED_RESPONSE_HEADERS", "X-Test-Id, ,Content-Type"],
    ["POSTMATE_ALLOWED_RESPONSE_HEADERS", "invalid header"],
  ];
  for (const [name, value] of settings) {
    const server = launchPostMate(t, { env: { [name]: value } });
    const diagnostic = await server.finish(1);
    assert.ok(diagnostic === `PostMate: invalid ${name}; server not started.`, `Unexpected diagnostic for ${name}`);
  }
});

test("Node --env-file supplies the endpoint unless it is already in the environment", limitTime, async (t) => {
  const http = await fixture(t, (_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{ "loopback": true }\n');
  });
  const build = await isolatedBuild(t);
  await mkdir(build.storage);
  const envFile = join(build.storage, "read.env");
  await writeFile(envFile, `POSTMATE_READ_URL=${http.url}/from-file\n`);
  for (const env of [{}, { POSTMATE_READ_URL: `${http.url}/from-env` }]) {
    const client = await openServer(t, { ...build, envFile, env });
    const data = readResult(await client.call());
    assert.equal(data.code, 404);
    assert.equal(data.body, '{ "loopback": true }\n');
    assert.ok(Number.isFinite(data.responseTimeMs) && data.responseTimeMs >= 0);
    assert.equal(data.headers["content-type"], "application/json");
    assert.equal(await client.finish(), "");
  }
  assert.deepEqual(http.requests, [["GET", "/from-file"], ["GET", "/from-env"]]);
});

for (const revision of [modernProtocolVersion, legacyProtocolVersion]) {
  test(`${revision}: discovery, valid and invalid calls, and protocol errors`, limitTime, async (t) => {
    const body = '{ "greeting": "ż" }\n';
    const http = await fixture(t, (req, res) => {
      res.writeHead(Object.keys(req.headers).every((name) => ["host", "connection"].includes(name)) ? 200 : 500,
        { "Content-Type": "application/json" });
      res.end(body);
    });
    const client = await openServer(t, { env: { POSTMATE_READ_URL: `${http.url}/configured?q=one` } }, revision);
    const listed = (await client.request("tools/list")).result;
    if (revision === modernProtocolVersion) assertCacheableResult(listed, "tools/list");
    assert.equal(listed.tools.length, 1);
    const [tool] = listed.tools;
    assert.equal(tool.name, toolName);
    assert.equal(tool.description, "Prototype: send a GET request to the endpoint configured at server startup. The caller cannot change the URL.");
    const schema = tool.inputSchema;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required ?? [], []);
    assert.deepEqual(Object.keys(schema.properties).sort(), [
      "followRedirects", "maxResponseBodyBytes", "returnResponseHeaderValues", "timeoutMs",
    ]);
    for (const input of [undefined, {}]) {
      const data = readResult(await client.call(input));
      assert.equal(data.code, 200);
      assert.equal(data.body, body);
      assert.equal(data.bodyPolicy.limitBytes, 1_048_576);
      assert.equal(data.responseTimeoutPolicy.limitMs, 30_000);
    }

    for (const input of [
      { url: "synthetic-argument-marker", timeoutMs: 4 }, { timeoutMs: "1234" },
      { timeoutMs: 1_800_001 }, { maxResponseBodyBytes: 10_485_761 },
    ]) {
      const data = readResult(await client.call(input), "invalid_arguments");
      assertAbsentResponse(data);
      assert.equal(data.responseTimeMs, null);
      assert.equal(data.responseTimeoutPolicy.limitMs, 30_000);
      assert.equal(data.bodyPolicy.limitBytes, 1_048_576);
      assert.equal(data.headerPolicy.valuesEnabled, true);
      assert.equal(data.error.message, "Invalid arguments for prototype_http_get. Check the tool input schema.");
    }
    for (const fields of [{ arguments: {} }, { name: toolName, arguments: [] }, { name: toolName, arguments: null },
      { name: toolName, arguments: 1 }, { name: "unknown", arguments: {} }]) {
      const response = await client.request("tools/call", fields);
      assert.equal(response.result, undefined);
      assert.equal(response.error?.code, -32602);
    }
    assert.deepEqual(http.requests, [["GET", "/configured?q=one"], ["GET", "/configured?q=one"]]);
    await client.finish();
  });
}

test("response names stay visible while policy, overrides and protected headers govern values", limitTime, async (t) => {
  const responseDate = "Mon, 30 Nov 2026 19:00:00 GMT";
  const http = await fixture(t, (_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/plain", "Retry-After": "2", Date: responseDate, "X-Test-Id": "fixture",
      "Set-Cookie": "synthetic-fixture=sample; HttpOnly",
    });
    res.end("header policy");
  });
  const env = { POSTMATE_READ_URL: http.url };
  const defaultClient = await openServer(t, { env });
  const byDefault = readResult(await defaultClient.call());
  assert.equal(await defaultClient.finish(), "");

  const client = await openServer(t, { env: { ...env, POSTMATE_RETURN_RESPONSE_HEADER_VALUES: "false" } });
  const omitted = readResult(await client.call());
  const enabled = readResult(await client.call({ returnResponseHeaderValues: true }));
  assert.deepEqual(byDefault.headers, enabled.headers);
  assert.deepEqual(byDefault.headerPolicy, enabled.headerPolicy);
  assert.deepEqual(Object.keys(omitted.headers), Object.keys(enabled.headers));
  assert.equal(omitted.headerPolicy.valuesEnabled, false);
  assert.equal(enabled.headerPolicy.valuesEnabled, true);
  assert.deepEqual(enabled.headerPolicy.allowedNames, ["content-type", "retry-after", "date"]);
  assert.match(enabled.headerPolicy.hint, /POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false/);
  assert.match(enabled.headerPolicy.hint, /POSTMATE_ALLOWED_RESPONSE_HEADERS/);
  assert.match(enabled.headerPolicy.hint, /Content-Type,Retry-After,Date/);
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

  for (const allowlist of [" X-Test-Id, SET-COOKIE, x-test-id ", ""]) {
    const custom = await openServer(t, { env: { ...env,
      POSTMATE_RETURN_RESPONSE_HEADER_VALUES: "true", POSTMATE_ALLOWED_RESPONSE_HEADERS: allowlist,
    } });
    const data = readResult(await custom.call());
    assert.equal(data.headerPolicy.valuesEnabled, true);
    assert.deepEqual(data.headerPolicy.allowedNames, allowlist ? ["x-test-id"] : []);
    assert.equal(data.headers["set-cookie"].reason, "protected_header");
    assert.equal(data.headers["content-type"].reason, "not_allowlisted");
    assert.equal(data.headers.date.reason, "not_allowlisted");
    if (allowlist) assert.equal(data.headers["x-test-id"], "fixture");
    else assert.equal(data.headers["x-test-id"].reason, "not_allowlisted");
    const explicitFalse = readResult(await custom.call({ returnResponseHeaderValues: false }));
    assert.equal(explicitFalse.headers["x-test-id"].reason, "values_disabled");
    assert.equal(await custom.finish(), "");
  }
});

test("body limit and timeout defaults can be overridden up to the hard maxima", limitTime, async (t) => {
  const body = "a".repeat(2_097_153);
  const http = await fixture(t, (_req, res) => res.end(body));
  const env = { POSTMATE_READ_URL: http.url, POSTMATE_REQUEST_TIMEOUT_MS: "45000" };
  const client = await openServer(t, { env: { ...env, POSTMATE_MAX_RESPONSE_BODY_BYTES: "2097152" } });
  const limited = readResult(await client.call(), "body_limit_exceeded");
  assert.equal(limited.bodyPolicy.limitBytes, 2_097_152);
  assert.ok(limited.body === body.slice(0, -1), "Expected the prefix within the default byte limit");
  const expanded = readResult(await client.call({ maxResponseBodyBytes: 3_145_728 }));
  assert.equal(expanded.bodyPolicy.limitBytes, 3_145_728);
  assert.ok(expanded.body === body, "Expected the full body with raised limit");
  assert.equal(expanded.responseTimeoutPolicy.limitMs, 45_000);
  assert.match(expanded.bodyPolicy.hint, /POSTMATE_MAX_RESPONSE_BODY_BYTES.*maxResponseBodyBytes.*10485760/);
  assert.match(expanded.responseTimeoutPolicy.hint, /POSTMATE_REQUEST_TIMEOUT_MS.*timeoutMs.*1800000/);
  assert.equal(await client.finish(), "");

  const maximum = await openServer(t, { env: { ...env, POSTMATE_MAX_RESPONSE_BODY_BYTES: "10485760" } });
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
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } });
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
    ["gzip", Buffer.from("not compressed"), "utf-8", 50, null, "network_error"],
  ];
  let index = 0;
  const http = await fixture(t, (_req, res) => {
    const [coding, bytes, charset] = cases[index++];
    res.writeHead(201, { "Content-Encoding": coding, "Content-Type": `text/plain; charset=${charset}`,
      "X-Test-Id": "body-bytes", "Set-Cookie": "synthetic-fixture=sample" });
    res.end(bytes);
  });
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } });
  for (const [, , charset, maxResponseBodyBytes, body, failure] of cases) {
    const data = readResult(await client.call({ maxResponseBodyBytes, returnResponseHeaderValues: true }), failure);
    assert.equal(data.code, 201);
    assert.equal(data.body, body);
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
    [{ "Content-Encoding": "gzip, unknown" }, "network_error"],
    [{ "Content-Encoding": "gzip,,br" }, "network_error"],
    [{ "Content-Encoding": "unknown", "Content-Type": "text/plain; charset=unsupported" }, "network_error"],
  ];
  let index = 0;
  let closed;
  const http = await fixture(t, (_req, res) => {
    const [headers] = cases[index++];
    res.once("close", closed.resolve);
    res.writeHead(202, { ...headers, "Content-Length": "10" });
    res.flushHeaders();
  });
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } });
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
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url, POSTMATE_REQUEST_TIMEOUT_MS: "60000" } });
  for (const haveHeaders of [true, false]) {
    sendHeaders = haveHeaders;
    closed = Promise.withResolvers();
    const data = readResult(await client.call({ timeoutMs: 600, returnResponseHeaderValues: true }), "timeout");
    await closed.promise;
    assert.equal(data.responseTimeoutPolicy.limitMs, 600);
    assert.equal(data.error.message, `Request timed out (effective timeout: 600 ms). ${data.responseTimeoutPolicy.hint}`);
    assert.equal(data.bodyPolicy.limitBytes, 1_048_576);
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

test("the deadline includes time spent waiting on redirect responses", limitTime, async (t) => {
  const http = await fixture(t, async (req, res) => {
    if (req.url === "/start") {
      await delay(500);
      res.writeHead(302, { Location: "/final" }).end("discard this response");
    } else {
      await delay(500);
      res.end("too late for the original deadline");
    }
  });
  const client = await openServer(t, { env: { POSTMATE_READ_URL: `${http.url}/start` } });
  const data = readResult(await client.call({ followRedirects: true, timeoutMs: 800 }), "timeout");
  assertAbsentResponse(data);
  assert.deepEqual(http.requests, [["GET", "/start"], ["GET", "/final"]]);
  assert.equal(await client.finish(), "");
});

test("a final response with no header fields returns an empty header map", limitTime, async (t) => {
  const http = await fixture(t, (req) => req.socket.end("HTTP/1.0 200 OK\r\n\r\nheaderless response"));
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } });
  const data = readResult(await client.call({ returnResponseHeaderValues: true }));
  assert.equal(data.code, 200);
  assert.deepEqual(data.headers, {});
  assert.equal(data.body, "headerless response");
  assert.equal(await client.finish(), "");
});

test("a dropped connection before final headers returns a structured network failure", limitTime, async (t) => {
  const http = await fixture(t, (req) => req.socket.destroy());
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } });
  const data = readResult(await client.call(), "network_error");
  assertAbsentResponse(data);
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
    const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } }, revision);
    client.sendCall(901, { timeoutMs: 60_000 });
    await firstStarted.promise;
    client.sendCall(903, { timeoutMs: 60_000 });
    const other = await secondStarted.promise;
    client.cancel(901);
    await firstClosed.promise;
    other.end("second call completed");
    assert.equal(readResult(await client.receive(903)).body, "second call completed");
    assert.equal((await client.request("tools/list")).result.tools[0].name, toolName);
    assert.equal(await client.finish(), "");
  });

  test(`${revision}: stdin EOF aborts pending HTTP before headers and sends no response`, limitTime, async (t) => {
    const started = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    const http = await fixture(t, (_req, res) => {
      res.once("close", aborted.resolve);
      started.resolve();
    });
    const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } }, revision);
    client.sendCall(902, { timeoutMs: 60_000 });
    await started.promise;
    const [diagnostics] = await Promise.all([client.finish(), aborted.promise]);
    assert.equal(diagnostics, "");
  });
}

test("redirects use only the first Location, resolve against each hop and expose only the final response", limitTime, async (t) => {
  let status = 302;
  let locations = ["/new/next", "/unused"];
  const http = await fixture(t, (req, res) => {
    if (req.url === "/initial") {
      res.writeHead(status, ["X-Intermediate", "first", ...locations.flatMap((value) => ["Location", value])]);
      res.end(status === 304 ? undefined : "intermediate body");
    } else if (req.url === "/new/next") {
      res.writeHead(307, { Location: "result", "X-Intermediate": "second" });
      res.end("another intermediate body");
    } else {
      res.writeHead(201, { "Content-Type": "text/plain" });
      res.end("final body");
    }
  });
  const client = await openServer(t, { env: { POSTMATE_READ_URL: `${http.url}/initial`,
    POSTMATE_ALLOWED_RESPONSE_HEADERS: "Location,Content-Type",
  } });
  const stopped = readResult(await client.call({ returnResponseHeaderValues: true }));
  assert.equal(stopped.code, 302);
  assert.equal(stopped.headers.location, "/new/next");
  assert.equal(stopped.body, "intermediate body");
  assert.deepEqual(http.requests.splice(0), [["GET", "/initial"]]);

  const followed = readResult(await client.call({ followRedirects: true, returnResponseHeaderValues: true }));
  assert.equal(followed.code, 201);
  assert.equal(followed.body, "final body");
  assert.equal(followed.headers["content-type"], "text/plain");
  assert.equal(followed.headers["x-intermediate"], undefined);
  assert.equal(followed.headers.location, undefined);
  assert.deepEqual(http.requests.splice(0), [["GET", "/initial"], ["GET", "/new/next"], ["GET", "/new/result"]]);

  for (locations of [
    ["", "/unused"], ["http://["], ["file:///tmp/location"], [`blob:${http.url}/unused`],
    [`${http.url.replace("//", "//fixture@")}/unused`],
  ]) {
    const blocked = readResult(await client.call({ followRedirects: true }), "redirect_blocked");
    assertAbsentResponse(blocked);
    assert.equal(blocked.error.message, "The redirect was blocked by PostMate's redirect policy.");
    assert.deepEqual(http.requests.splice(0), [["GET", "/initial"]]);
  }

  locations = [];
  const noLocation = readResult(await client.call({ followRedirects: true }));
  assert.equal(noLocation.code, 302);
  assert.equal(noLocation.headers.location, undefined);
  status = 304;
  locations = ["/unused"];
  const notARedirect = readResult(await client.call({ followRedirects: true }));
  assert.equal(notARedirect.code, 304);
  assert.equal(notARedirect.body, "");
  assert.deepEqual(http.requests, [["GET", "/initial"], ["GET", "/initial"]]);
  assert.equal(await client.finish(), "");
});

test("configured redirect counts cap follow-up GETs, including a zero limit", limitTime, async (t) => {
  let terminal = 6;
  const http = await fixture(t, (req, res) => {
    const step = Number(req.url.slice(1));
    if (step === terminal) res.end("last response");
    else res.writeHead(308, { Location: `/${step + 1}` }).end("discard this");
  });
  const env = { POSTMATE_READ_URL: `${http.url}/0`, POSTMATE_FOLLOW_REDIRECTS: "true" };
  const client = await openServer(t, { env });
  assert.equal(readResult(await client.call({ followRedirects: false })).code, 308);
  assert.deepEqual(http.requests.splice(0), [["GET", "/0"]]);
  assert.equal(readResult(await client.call()).body, "last response");
  const sevenRequests = Array.from({ length: 7 }, (_, i) => ["GET", `/${i}`]);
  assert.deepEqual(http.requests.splice(0), sevenRequests);
  terminal = 7;
  const blocked = readResult(await client.call(), "redirect_blocked");
  assertAbsentResponse(blocked);
  assert.match(blocked.error.message, /effective limit of 6 redirects/);
  assert.deepEqual(http.requests.splice(0), sevenRequests);
  assert.equal(await client.finish(), "");

  for (const maxRedirects of [1, 0]) {
    const limited = await openServer(t, { env: { ...env, POSTMATE_MAX_REDIRECTS: String(maxRedirects) } });
    const data = readResult(await limited.call({ followRedirects: true }), "redirect_blocked");
    assertAbsentResponse(data);
    assert.match(data.error.message, new RegExp(`effective limit of ${maxRedirects} redirects`));
    assert.deepEqual(http.requests.splice(0), sevenRequests.slice(0, 1 + maxRedirects));
    assert.equal(await limited.finish(), "");
  }
});

test("same-origin redirect policy never contacts a different loopback origin", limitTime, async (t) => {
  const target = await fixture(t, (_req, res) => res.end("unreachable by policy"));
  const http = await fixture(t, (_req, res) => {
    res.writeHead(301, { Location: target.url.replace("127.0.0.1", "localhost") }).end("not final");
  });
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } });
  const data = readResult(await client.call({ followRedirects: true }), "redirect_blocked");
  assertAbsentResponse(data);
  assert.deepEqual(target.requests, []);
  assert.deepEqual(http.requests, [["GET", "/"]]);
  assert.equal(await client.finish(), "");
});