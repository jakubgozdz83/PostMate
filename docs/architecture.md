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
    sdk -->|"tools/list, tools/call, cancellation"| tool["read-tool.ts"]
    config --> tool
    tool -->|"validated options"| read["http-read.mjs + read-encoding.mjs"]
    read <-->|"GET and response"| endpoint["Configured HTTP(S) origin"]
    entry -->|"fixed diagnostics"| err["stderr"]
```

| Component | Responsibility |
| --- | --- |
| [`src/index.ts`](../src/index.ts) | Initializes local data, validates startup settings, and wires the MCP SDK. |
| [`src/schemas.ts`](../src/schemas.ts) | Defines server identity, Bearer profile metadata, and alias-only input schemas. The credential and alias-input schemas are exercised by tests, not wired into a live tool. |
| [`src/node-runtime.mjs`](../src/node-runtime.mjs) | Reads launch environment values, initializes the directory beside the entry point, and writes fixed diagnostics to `stderr`. |
| [`src/read-config.ts`](../src/read-config.ts) | Validates startup settings and defines the strict Zod schema for read arguments. |
| [`src/read-tool.ts`](../src/read-tool.ts) | Registers low-level SDK handlers before connection, applies defaults and overrides, filters response headers, and builds structured tool results. |
| [`src/http-read.mjs`](../src/http-read.mjs), [`src/read-encoding.mjs`](../src/read-encoding.mjs) | Execute GET requests, check redirects, enforce the deadline and decompressed byte limit, and decode response text. |

## Startup and MCP discovery

1. The MCP host launches `node` with the absolute path to `dist/index.js`. It runs the entry point directly so npm's startup banner does not enter the protocol stream.
2. PostMate creates `local-data/` beside the entry point without modifying existing files, then reads and validates trusted launch settings and package metadata. Invalid settings or directory initialization failures stop startup before any MCP output.
3. `serveStdio` starts the SDK server with the `tools` capability and legacy handling enabled. MCP `2026-07-28` uses `server/discover`; MCP `2025-11-25` uses `initialize` followed by `notifications/initialized`.
4. On both revisions, `tools/list` advertises `prototype_http_get` only if `POSTMATE_READ_URL` was set. SDK validation handles malformed protocol requests; PostMate returns structured failures for invalid tool arguments.
5. A valid call sends an unauthenticated GET. If redirects are enabled, they can only target HTTP(S) URLs on the startup origin, within the configured count and original deadline. Host cancellation or transport closure cancels the HTTP work without a reply. All tool results return the same eight fields in `structuredContent`, including the effective body and time limits in `bodyPolicy` and `responseTimeoutPolicy`.

## Trust boundaries

| Boundary | Current behavior |
| --- | --- |
| **MCP client and workspace data** | The server does not load configuration from the workspace. The MCP client can override four per-call settings within validated limits, but cannot choose an endpoint, method, request headers, or the header allowlist. |
| **HTTP response** | Response bodies and header names are visible to MCP clients. Allowlisted values (`Content-Type`, `Retry-After`, and `Date` by default) are included unless disabled; `Set-Cookie` values are always protected. The body is not redacted. |
| **Protocol and diagnostics** | MCP output goes to `stdout`. PostMate reports fixed diagnostics on `stderr` without echoing raw input or exception details. |

Set `POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false` at startup or pass `returnResponseHeaderValues: false` for one call to omit header values without hiding their names. The `values_disabled` placeholder in `headers` points to the top-level `headerPolicy` object. That object reports the effective flag and allowlist, with configuration instructions provided once in `headerPolicy.hint`.

[Smoke tests](../test/build-and-run.test.mjs) cover both protocol revisions, startup and diagnostics, credential schema validation, and reads against loopback HTTP fixtures.
