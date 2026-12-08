import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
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
const httpToolName = "http_request";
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
  const callParams = (args, name) => args === undefined ? { name } : { name, arguments: args };
  return {
    request,
    call: (args, name = toolName) => request("tools/call", callParams(args, name)),
    sendCall: (id, args, name = toolName) => server.send({ id, method: "tools/call", params: { ...callParams(args, name), ...params } }),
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

test("MCP 2026 discovery lists both tools without an endpoint and keeps diagnostics off stdout", { timeout: 5_000 }, async (t) => {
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
  assert.deepEqual(listed.result?.tools.map(({ name }) => name), [toolName, httpToolName]);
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
  assert.deepEqual(listed.result?.tools.map(({ name }) => name), [toolName, httpToolName]);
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
  assert.deepEqual(await readdir(build.storage), []);
  assert.deepEqual(await readdir(build.cwd), ["read.env"]);
  assert.equal(await first.finish(), "");

  const existing = join(build.storage, "existing.txt");
  await writeFile(existing, "fixture data");
  const second = await openServer(t, build);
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
    ["POSTMATE_RETURN_RESPONSE_HEADER_VALUES", "1"],
    ["POSTMATE_MAX_RESPONSE_BODY_BYTES", "10485761"],
    ["POSTMATE_REQUEST_TIMEOUT_MS", "1800001"],
    ...["", "0", "-1", "1.1", "synthetic-body-limit-marker", "1e3", "9007199254740992", "100000000"]
      .map((value) => ["POSTMATE_HTTP_MAX_BODY_BYTES", value]),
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
    assert.deepEqual(listed.tools.map(({ name }) => name).sort(), [httpToolName, toolName]);
    const tool = listed.tools.find(({ name }) => name === toolName);
    assert.equal(tool.name, toolName);
    assert.equal(tool.description, "Prototype: send a GET request to the endpoint configured at server startup. The caller cannot change the URL.");
    const schema = tool.inputSchema;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required ?? [], []);
    assert.deepEqual(Object.keys(schema.properties).sort(), [
      "headers", "maxResponseBodyBytes", "returnResponseHeaderValues", "timeoutMs",
    ]);
    assert.equal(schema.properties.headers.type, "object");
    assert.equal(schema.properties.headers.additionalProperties.type, "string");
    for (const input of [undefined, {}]) {
      const data = readResult(await client.call(input));
      assert.equal(data.code, 200);
      assert.equal(data.body, body);
      assert.equal(data.bodyPolicy.limitBytes, 1_048_576);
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

test("custom request headers are sent unchanged, only for that call", limitTime, async (t) => {
  const received = [];
  const http = await fixture(t, (req, res) => {
    received.push([req.headers.host, req.headers.accept, req.headers["x-request-id"], req.headers["x-empty"]]);
    res.writeHead(200, { "X-Request-Id": "response-marker" });
    res.end("fixture response");
  });
  const host = new URL(http.url).host;
  const client = await openServer(t, { env: {
    POSTMATE_READ_URL: `${http.url}/configured`, POSTMATE_ALLOWED_RESPONSE_HEADERS: "X-Request-Id",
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
  const client = await openServer(t, { env: { POSTMATE_READ_URL: http.url } });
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
    assert.equal(data.error.message, "Invalid arguments for prototype_http_get. Check the tool input schema.");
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
  const client = await openServer(t, { env: {
    POSTMATE_READ_URL: `${http.url}/configured`, POSTMATE_ALLOWED_RESPONSE_HEADERS: "Location",
  } });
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
const httpBodySetting = "POSTMATE_HTTP_MAX_BODY_BYTES";
const rawBody = (data, encoding = "utf8") => ({ type: "raw", encoding, data });

async function requestBytes(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function openHttpServer(t, { url, limit, revision, ...env }) {
  return openServer(t, { env: {
    POSTMATE_READ_URL: url, ...(limit !== undefined && { [httpBodySetting]: String(limit) }), ...env,
  } }, revision);
}

async function httpCall(client, args, failure = null) {
  const response = await client.call(args, httpToolName);
  const data = readResult(response, failure);
  assert.deepEqual(response.result.content, []);
  return data;
}

test("both HTTP tools keep their schemas without an endpoint and report a configuration failure", limitTime, async (t) => {
  const http = await fixture(t, (_req, res) => res.end("unexpected request"));
  for (const revision of [modernProtocolVersion, legacyProtocolVersion]) {
    const unconfigured = await openServer(t, {}, revision);
    const configured = await openHttpServer(t, { url: http.url, revision });
    const { tools } = (await unconfigured.request("tools/list")).result;
    assert.deepEqual(tools, (await configured.request("tools/list")).result.tools);
    const prototype = readResult(await unconfigured.call(), "endpoint_not_configured");
    const general = await httpCall(unconfigured, { method: "DELETE" }, "endpoint_not_configured");
    for (const data of [prototype, general]) {
      assertAbsentResponse(data);
      assert.equal(data.responseTimeMs, null);
      assert.match(data.error.message, /POSTMATE_READ_URL/);
    }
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
      "body", "headers", "maxResponseBodyBytes", "method", "query", "returnResponseHeaderValues", "timeoutMs",
    ]);
    assert.deepEqual(properties.method.enum, httpMethods);
    assert.equal(properties.maxResponseBodyBytes.maximum, 1234);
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
    url: http.url, limit: 1024, POSTMATE_REQUEST_TIMEOUT_MS: "9876", POSTMATE_RETURN_RESPONSE_HEADER_VALUES: "false",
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
    ["/items?q=a%20b", [["page", "2"], ["q", "c d"], ["q", "e+f"]], "/items?q=a%20b&page=2&q=c+d&q=e%2Bf"],
    ["/items?", [["page", "2"]], "/items?page=2"],
    ["/items?q=a%20b&", [["page", "2"]], "/items?q=a%20b&page=2"],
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

test("http_request counts every encoded HTTP request byte, including multipart metadata", limitTime, async (t) => {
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
    assert.match(data.bodyPolicy.hint, /POSTMATE_HTTP_MAX_BODY_BYTES.*10 MiB.*maxResponseBodyBytes can only lower/);
  }
  assertInvalidHttp(await httpCall(client, { method: "GET", maxResponseBodyBytes: limit + 1 }, "invalid_arguments"), { limit });
  assert.equal(http.requests.length, 14);
  assert.equal(readResult(await client.call()).bodyPolicy.limitBytes, 1_048_576);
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

test("http_request sizes the stdio buffer for worst-case JSON escaping and closes on overflow", { timeout: 20_000 }, async (t) => {
  const limit = 2 * 1024 * 1024;
  let uploaded;
  const http = await fixture(t, async (req, res) => {
    uploaded = await requestBytes(req);
    res.end();
  });
  const client = await openHttpServer(t, { url: http.url, limit });
  const body = rawBody("\0".repeat(limit));
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > defaultHttpBodyLimit);
  await httpCall(client, { method: "POST", body });
  assert.ok(Buffer.alloc(limit).equals(uploaded), "Expected precisely 2 MiB of unescaped zero bytes");
  assertInvalidHttp(await httpCall(client, { method: "POST", body: rawBody(body.data + "\0") }, "invalid_arguments"), { limit });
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
  const client = await openHttpServer(t, { url: http.url, POSTMATE_ALLOWED_RESPONSE_HEADERS: "Location" });
  const body = rawBody("synthetic write");
  for (const method of httpMethods) {
    const data = await httpCall(client, { method, ...(method === "POST" && { body }) });
    assert.equal(data.code, 307);
    assert.equal(data.body, method === "HEAD" ? "" : "redirect");
    assert.equal(data.headers.location, `${target.url}/other`);
    if (method === "POST") assert.deepEqual(uploaded, Buffer.from(body.data));
  }
  for (const [mode, failure] of [["stall", "timeout"], ["disconnect", "network_error"]]) {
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
    const data = await httpCall(client, { method: "POST", body, timeoutMs: 60_000 }, partial ? "network_error" : null);
    assert.equal(data.code, 413);
    assert.equal(data.headers["content-type"], "text/plain");
    if (partial) assert.ok(data.body === text || data.body === null);
    else assert.equal(data.body, text);
    assert.equal(incoming.complete, false);
  }
  assert.deepEqual(http.requests, [["POST", "/"], ["POST", "/"]]);
  assert.equal(await client.finish(), "");
});