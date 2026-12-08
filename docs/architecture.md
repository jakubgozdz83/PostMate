# Architecture (AS-IS)

[Documentation index](README.md) · [Technology stack](technology-stack.md)

## System boundary

PostMate runs as a local Node.js process started by an MCP host. The host sends JSON-RPC messages to `stdin` and reads MCP responses from `stdout`. The process sends diagnostics to `stderr`.

## Components and dependencies

```mermaid
flowchart LR
    host["MCP host"] <-->|"JSON-RPC over stdin/stdout"| sdk["MCP SDK: stdio transport + server"]
    entry["src/index.ts"] -->|"starts"| sdk
    entry --> config["Startup config + entry-relative local-data/"]
    config -->|"Derived input buffer when endpoint is configured"| sdk
    sdk -->|"tools/list, tools/call, cancellation"| tool["read-tool.ts"]
    config --> tool
    tool -->|"http_request arguments"| encode["http-request-config.ts + http-request.mjs"]
    encode -->|"Validated and encoded request"| tool
    tool -->|"Request and response policies"| read["http-read.mjs + read-encoding.mjs"]
    read <-->|"One request and its response"| endpoint["Configured HTTP(S) endpoint"]
    entry -->|"fixed diagnostics"| err["stderr"]
```

| Component | Responsibility |
| --- | --- |
| [`src/index.ts`](../src/index.ts) | Initializes local data, validates startup settings, and wires the MCP SDK. |
| [`src/schemas.ts`](../src/schemas.ts) | Defines server identity, Bearer profile metadata, and alias-only input schemas. The credential and alias-input schemas are exercised by tests, not wired into a live tool. |
| [`src/node-runtime.mjs`](../src/node-runtime.mjs) | Reads launch environment values, initializes the directory beside the entry point, and writes fixed diagnostics to `stderr`. |
| [`src/read-config.ts`](../src/read-config.ts) | Validates shared startup settings, prototype arguments, and custom request headers. |
| [`src/http-request-config.ts`](../src/http-request-config.ts), [`src/http-request.mjs`](../src/http-request.mjs) | Validate `http_request` arguments and the body limit, derive the SDK input buffer, append query pairs, and encode request bodies. |
| [`src/read-tool.ts`](../src/read-tool.ts) | Registers both MCP tools, applies defaults and overrides, filters response headers, and builds structured tool results. |
| [`src/http-read.mjs`](../src/http-read.mjs), [`src/read-encoding.mjs`](../src/read-encoding.mjs) | Send one HTTP request, enforce the deadline and decompressed response byte limit, and decode response text. |

## Startup and MCP discovery

1. The MCP host launches `node` with the absolute path to `dist/index.js`. It runs the entry point directly so npm's startup banner does not enter the protocol stream.
2. PostMate creates `local-data/` beside the entry point without modifying existing files, then reads and validates trusted launch settings and package metadata. Invalid settings or directory initialization failures stop startup before any MCP output.
3. `serveStdio` starts the SDK server with the `tools` capability and legacy handling enabled. MCP `2026-07-28` uses `server/discover`; MCP `2025-11-25` uses `initialize` followed by `notifications/initialized`.
4. On both revisions, `tools/list` advertises `prototype_http_get` and `http_request` regardless of whether `POSTMATE_READ_URL` is set. The SDK rejects malformed MCP requests; PostMate returns structured failures for invalid tool arguments or a missing endpoint. Its input buffer counts serialized bytes and is [derived from the startup HTTP body limit](../spec/201_spec-tool-read-only-http-requests.md#mcp-stdio-message-limit) when an endpoint is configured; overflow closes the transport.
5. A valid call sends one request if an endpoint is configured. Without an endpoint, the call returns `endpoint_not_configured` without sending anything. The prototype always sends GET. `http_request` can also send writes, append query pairs, and send a body. Neither tool loads credentials, manages cookies, follows redirects, or retries. A final response received during upload is read without waiting for the rest of the upload. Host cancellation or transport closure cancels ongoing HTTP work without a reply. Both tools return the same eight fields in `structuredContent`, including the effective response body and time limits.

## Trust boundaries

| Boundary | Current behavior |
| --- | --- |
| **MCP client and workspace data** | The server does not load configuration from the workspace. The MCP client can supply custom request headers and override timeout, response body limit and response header visibility. With `http_request` it can select a supported method and supply query pairs and body, but cannot replace the configured endpoint or change the response header allowlist. |
| **HTTP request** | PostMate rejects invalid, case-insensitive duplicate, and client-controlled request headers before sending anything. It passes accepted values unchanged. Arguments must not contain secrets. A fixed endpoint constrains where a request goes, not what it does: PostMate sends writes without a separate approval exchange. |
| **HTTP response** | Response bodies and header names are visible to MCP clients. Allowlisted values (`Content-Type`, `Retry-After`, and `Date` by default) are included unless disabled; `Set-Cookie` values are always protected. The body is not redacted. |
| **Protocol and diagnostics** | MCP output goes to `stdout`. PostMate reports fixed diagnostics on `stderr` without echoing raw input or exception details. |

Set `POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false` at startup or pass `returnResponseHeaderValues: false` for one call to omit header values without hiding their names. The `values_disabled` placeholder in `headers` points to the top-level `headerPolicy` object. That object reports the effective flag and allowlist, with configuration instructions provided once in `headerPolicy.hint`.

[Smoke tests](../test/build-and-run.test.mjs) exercise both protocol revisions, startup and diagnostics, credential schema validation, and reads and writes against loopback HTTP fixtures.
