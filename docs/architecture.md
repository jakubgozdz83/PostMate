# Architecture (AS-IS)

[Documentation index](README.md) · [Technology stack](technology-stack.md)

## System boundary

PostMate runs as a local Node.js process started by an MCP host. The host sends JSON-RPC messages to `stdin` and reads MCP responses from `stdout`. Each MCP process serves its own browser settings panel. A manual `--settings` launch starts a separate panel without MCP. Panels on the same installation share saved settings, not pending forms or sessions. MCP diagnostics go to `stderr`.

## Components and dependencies

```mermaid
flowchart LR
    host["MCP host"] <-->|"JSON-RPC over stdin/stdout"| sdk["MCP SDK: stdio transport + server"]
    entry["src/index.ts"] -->|"starts"| sdk
    sdk -->|"tools/list, tools/call, cancellation"| tool["read-tool.ts"]
    tool -->|"Endpoint, policy, and profile in one snapshot"| store["settings store"]
    store <-->|"Atomic replacement and recovery"| data["settings.json and settings-history/"]
    tool -->|"Get this instance's ready link"| lifecycle["Embedded panel lifecycle"]
    entry -->|"Start asynchronously; close on stdio shutdown"| lifecycle
    lifecycle -->|"Bind and manage sockets"| panel["Loopback panel"]
    browser["Local browser"] <-->|"View, confirm save, or reveal"| panel
    panel --> store
    tool -->|"Validated request, policy, optional credential"| read["HTTP transport + decoding"]
    lifecycle -->|"Publish this listener's port"| registry["Installation listener registry"]
    registry -->|"Reject registered destinations"| read
    env["Node TLS launch environment"] -->|"CA trust and verification mode"| read
    read <-->|"One request; HTTPS verified by default"| endpoint["Configured HTTP(S) endpoint"]
    entry -->|"fixed diagnostics"| err["stderr"]
```

| Component | Responsibility |
| --- | --- |
| [`src/index.ts`](../src/index.ts) | Resolves the installation, retries settings recovery at MCP startup, and wires the MCP SDK with a fixed input budget. |
| [`src/stdio-input.mjs`](../src/stdio-input.mjs) | Assembles each bounded JSON-RPC line once before passing it to the SDK's stdio transport, avoiding repeated copies of large fragmented messages. |
| [`src/schemas.ts`](../src/schemas.ts) | Defines server identity, Bearer profile metadata, and alias-only input schemas. The credential and alias-input schemas are exercised by tests, not wired into a live tool. |
| [`src/local-settings.ts`](../src/local-settings.ts), [`src/settings-store.mjs`](../src/settings-store.mjs), [`src/local-files.mjs`](../src/local-files.mjs) | Validate ordinary settings and credential profiles; coordinate local processes, commit saves, and recover active settings from eligible revisions or defaults. |
| [`src/local-settings-panel.mjs`](../src/local-settings-panel.mjs), [`src/embedded-panel-lifecycle.mjs`](../src/embedded-panel-lifecycle.mjs), [`src/settings-panel-web.mjs`](../src/settings-panel-web.mjs) | Bind and close each panel, manage link readiness, and handle read-only forms, confirmed changes, and selected credential reveals. |
| [`src/panel-registry.mjs`](../src/panel-registry.mjs) | Register listener ports per installation and reject matching local destinations during form validation and before sending HTTP. |
| [`src/read-config.ts`](../src/read-config.ts), [`src/node-runtime.mjs`](../src/node-runtime.mjs) | Validate timeout values and HTTP headers, help parse endpoint syntax, capture the TLS verification mode at startup, and report fixed diagnostics. |
| [`src/http-request-config.ts`](../src/http-request-config.ts), [`src/http-request.mjs`](../src/http-request.mjs) | Validate `http_request` arguments and the body limit, derive the SDK input buffer, append query pairs, and encode request bodies. |
| [`src/http-authentication.ts`](../src/http-authentication.ts) | Construct the selected credential's outbound header and match known forms of all credentials in the call's settings snapshot for response filtering. |
| [`src/read-tool.ts`](../src/read-tool.ts) | Registers both MCP tools, applies defaults and overrides, filters response headers, and builds structured tool results. |
| [`src/http-read.mjs`](../src/http-read.mjs), [`src/read-encoding.mjs`](../src/read-encoding.mjs) | Check the actual connected peer before sending HTTP, enforce the deadline and decompressed byte limit, and decode response text. |
| [`src/http-failure.mjs`](../src/http-failure.mjs) | Classify DNS, connection, TLS, and HTTP failures and allowlist the low-level codes exposed to MCP. |

## Startup and MCP discovery

1. The MCP host launches `node` with the absolute path to `dist/index.js`. It runs the entry point directly so npm's startup banner does not enter the protocol stream.
2. PostMate checks `local-data/settings.json` beside the entry point. It creates defaults for a missing file and repairs a corrupt file from committed history where possible. Settings read or recovery failures do not stop MCP. Panel startup runs independently of MCP readiness.
3. `serveStdio` starts the SDK server with the `tools` capability and legacy handling enabled. MCP `2026-07-28` uses `server/discover`; MCP `2025-11-25` uses `initialize` followed by `notifications/initialized`.
4. On both revisions, `tools/list` always advertises `http_request` and `get_settings_ui_url`. The MCP input budget is fixed at 100,728,838 serialized bytes; overflowing it closes the transport.
5. `http_request` takes one settings snapshot per call. It validates arguments and, if an alias is supplied, checks the saved profile, HTTPS origin, and header conflicts before connecting. It checks the connected peer against the listener registry before sending HTTP or TLS bytes. HTTPS handshakes verify the peer by default. The tool keeps the eight-field result, respects cancellation and early final responses, and never follows redirects or retries.
6. `get_settings_ui_url` returns only the calling instance's ready URL after the listener has bound and published its port. Concurrent calls share startup; after failure, the link tool can replace the listener on demand without repairing settings. No shared discovery or keep-alive is used. Closing stdio closes the panel and its sockets. A standalone panel expires independently after five minutes.

## Trust boundaries

| Boundary | Current behavior |
| --- | --- |
| **MCP client and workspace data** | The server does not load configuration from the workspace. The MCP client can supply a credential alias, custom request headers, and overrides for timeout, response body limit, and response header visibility. It can select a supported method and supply query pairs and body, but cannot replace the configured endpoint or change the response header allowlist. |
| **MCP launch environment** | Node loads additional trusted certificates from `NODE_EXTRA_CA_CERTS` at startup. `NODE_TLS_REJECT_UNAUTHORIZED=0` allows unverified HTTPS for all calls, including calls with a saved credential. Neither variable is controlled through MCP calls or the settings panel. |
| **HTTP request** | Arguments must not contain secrets. PostMate rejects invalid, duplicate, client-controlled, and managed-header conflicts rather than overriding caller or generated headers. A saved credential is sent only to its matching configured HTTPS origin. Unless the launch exception is set, the connection also verifies the server certificate and hostname before sending. In unverified mode, origin matching alone cannot prevent server impersonation. A fixed endpoint constrains where a request goes, not what it does: PostMate sends writes without a separate approval exchange. |
| **HTTP response** | Allowlisted values (`Content-Type`, `Retry-After`, and `Date` by default) are included unless disabled; `Set-Cookie` values are always protected. With or without an alias, the tool omits matching header names and redacts exact, case-sensitive matches of known credential forms in returned values and the decoded body. Incomplete bodies are omitted when the snapshot contains credentials. This is not a general-purpose sensitive-data filter. |
| **Local browser** | A panel binds to `127.0.0.1` on an OS-assigned port; it is unauthenticated. Exact `Host` and `Origin` checks protect browser writes and reveals from other websites, not from local callers. Form and health reads are read-only. The destination guard blocks direct requests to registered panels from the same installation; it does not authenticate local processes or cover separate installations or intermediaries. |
| **Local files** | Settings and up to five eligible complete history revisions can hold plaintext credentials. Changes are serialized across instances and committed with a recovery record. Do not share, serve, or commit `local-data/`. |
| **Protocol and diagnostics** | MCP output goes to `stdout`. Tool failures expose an `error.kind`, an actionable message, and an allowlisted `error.causeCode` when recognized, not raw exception text or properties. PostMate emits fixed diagnostics on `stderr`; Node can emit its own TLS startup warnings there. |

Disable `returnResponseHeaderValues` in the panel for new calls or pass `returnResponseHeaderValues: false` for one call to omit values without hiding unrelated names. `headerPolicy` reports the effective flag and allowlist, with any names that match a known credential form omitted.

[Smoke tests](../test/build-and-run.test.mjs) exercise both protocol revisions, startup and diagnostics, and reads and writes against loopback HTTP and HTTPS fixtures, including managed authentication and TLS verification failures.
