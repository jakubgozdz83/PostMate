import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  credentialAliasInputSchema,
  credentialProfilesSchema,
} from "../dist/schemas.js";
import { parseTrustedConfig } from "../dist/trusted-config.js";

const modernProtocolVersion = "2026-07-28";
const legacyProtocolVersion = "2025-11-25";
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const launcherEnv = { POSTMATE_TRUSTED_CONFIG: '{"allowedOrigins":["https://api.example.test"]}' };

function launchPostMate(t) {
  const child = spawn(process.execPath, [entry], { stdio: "pipe", env: launcherEnv });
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

  async function request(id, method, params) {
    send({ id, method, params });
    const line = await messages.next();
    assert.equal(line.done, false, `No MCP response for ${method}`);
    const response = JSON.parse(line.value);
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, id);
    return response;
  }

  async function finish() {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal((await messages.next()).done, true, "Unexpected output on MCP stdout");
    return diagnostics.trim();
  }

  return { send, request, finish };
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

test("invalid launch configuration stops startup without echoing values", { timeout: 5_000 }, async (t) => {
  const child = spawn(process.execPath, [entry], {
    stdio: "pipe",
    env: { POSTMATE_TRUSTED_CONFIG: '{"allowedOrigins":[],"token":"synthetic_config_marker"}' },
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let hasStdout = false;
  let diagnostics = "";
  child.stdout.on("data", () => { hasStdout = true; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { diagnostics += chunk; });

  assert.deepEqual(await once(child, "close"), [1, null]);
  assert.equal(hasStdout, false);
  assert.ok(diagnostics.trim() === "PostMate: invalid POSTMATE_TRUSTED_CONFIG; server not started.",
    "Expected only the fixed configuration diagnostic on stderr");
});

test("launch policy defaults to no allowed origins and accepts only HTTP(S) origins", () => {
  assert.deepEqual(parseTrustedConfig(undefined), { allowedOrigins: [] });
  assert.deepEqual(parseTrustedConfig('{"allowedOrigins":["https://EXAMPLE.test:443/","http://example.test:8080"]}'), {
    allowedOrigins: ["https://example.test", "http://example.test:8080"],
  });
  for (const raw of ["", "{}", '{"allowedOrigins":["https://example.test/path"]}']) {
    assert.equal(parseTrustedConfig(raw), undefined);
  }
});

test("credential schemas accept an alias and an HTTPS origin, not inline secrets", () => {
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
  for (const field of ["token", "tokenEnv", "origin", "allowedOrigins"]) {
    assert.equal(credentialAliasInputSchema.safeParse({ ...input, [field]: "synthetic" }).success, false);
  }
});