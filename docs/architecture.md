# Architecture (AS-IS)

[Documentation index](README.md) · [Technology stack](technology-stack.md)

## System boundary

PostMate runs as a local Node.js process started by an MCP host. The host sends JSON-RPC messages to `stdin` and reads MCP responses from `stdout`. Each MCP process serves its own browser settings panel. A manual `--settings` launch starts a separate panel without MCP. Panels on the same installation share saved settings and collections, not pending forms or sessions. MCP diagnostics go to `stderr`.

## Components and dependencies

```mermaid
flowchart LR
    host["MCP host"] <-->|"JSON-RPC over stdin/stdout"| sdk["MCP SDK: stdio transport + server"]
    entry["src/index.ts"] -->|"starts"| sdk
    sdk -->|"tools/list, tools/call, cancellation"| tool["read-tool.ts"]
    tool -->|"Profile base URL, authentication, and policy in one snapshot"| store["settings store"]
    tool <-->|"List, set, clear, or capture the default alias"| active["Instance-local profile selection"]
    active -->|"Read saved aliases and modes"| store
    tool -->|"List collections and operations; inspect inputs"| discovery["Read-only operation catalog"]
    discovery -->|"Read tree without writes"| collections
    discovery -->|"Read saved credentials for redaction"| store
    store <-->|"Atomic replacement and recovery"| data["settings.json and settings-history/"]
    tool -->|"Get this instance's ready link"| lifecycle["Embedded panel lifecycle"]
    entry -->|"Start asynchronously; close on stdio shutdown"| lifecycle
    lifecycle -->|"Bind and manage sockets"| panel["Loopback panel"]
    browser["Local browser"] <-->|"Settings assets and review API; classic forms"| panel
    panel --> store
    panel -->|"Browse, add, import, and confirm deletions"| collections["Collections store"]
    collections <-->|"Independent atomic saves"| catalog["collections.json"]
    panel -->|"Use browser file bytes or a selected local spec"| specs["Local OpenAPI loader"]
    specs -->|"Optional read of an existing spec"| source["openapi-specs/"]
    specs -->|"Validate selected contents offline"| worker["OpenAPI worker"]
    tool -->|"Validated request, policy, optional credential"| read["HTTP transport + decoding"]
    read -->|"Optional capture of the API exchange only"| capture["HTTP history capture and redaction"]
    capture -->|"Save masked entry with retention"| history["Local HTTP history store"]
    panel -->|"Review recording setting or clear entries"| history
    tool -->|"OAuth alias and remaining call budget"| oauth["Process-local OAuth sessions"]
    panel -->|"Confirmed sign-in or sign-out"| oauth
    oauth -->|"Bind for one authorization attempt"| callback["Loopback OAuth callback"]
    browser -->|"Provider redirects with code and state"| callback
    oauth -->|"Check the profile revision"| store
    oauth -->|"Token exchange, always verified HTTPS"| read
    tool -->|"Digest alias and prepared request"| digest["Process-local Digest challenge cache"]
    digest -->|"Check the current profile revision"| store
    digest -->|"Read challenge or signed request, always verified HTTPS"| read
    lifecycle -->|"Publish this listener's port"| registry["Installation listener registry"]
    registry -->|"Reject registered destinations"| read
    env["Node TLS launch environment"] -->|"Fallback CA bundle and verification mode"| read
    pem["Saved local PEM bundle"] -->|"Extra trust roots for new TLS connections"| read
    read <-->|"Profile base URL + request path; credentials require HTTPS"| endpoint["Selected API"]
    read <-->|"Token exchange; no redirects"| provider["Confirmed HTTPS OAuth token endpoint"]
    entry -->|"fixed diagnostics"| err["stderr"]
```

| Component | Responsibility |
| --- | --- |
| [`src/index.ts`](../src/index.ts) | Resolves the installation, retries settings recovery at MCP startup, and wires the MCP SDK with a fixed input budget. |
| [`src/stdio-input.mjs`](../src/stdio-input.mjs) | Assembles each bounded JSON-RPC line once before passing it to the SDK's stdio transport, avoiding repeated copies of large fragmented messages. |
| [`src/schemas.ts`](../src/schemas.ts) | Defines server identity, Bearer profile metadata, and alias-only input schemas. The credential and alias-input schemas are exercised by tests, not wired into a live tool. |
| [`src/local-settings.ts`](../src/local-settings.ts), [`src/settings-store.mjs`](../src/settings-store.mjs), [`src/local-files.mjs`](../src/local-files.mjs) | Validate ordinary settings and credential profiles; coordinate local processes, commit saves, and recover active settings from eligible revisions or defaults. |
| [`src/collections-store.mjs`](../src/collections-store.mjs), [`panel/collections.tsx`](../panel/collections.tsx) | Browse root collections, folders, and imported operations. The store validates the hierarchy and serializes additions, imports, and deletions across instances before atomically replacing `collections.json`. Deletion requires confirmation of an unchanged subtree and does not touch settings, history, or source files. |
| [`src/openapi-specs.mjs`](../src/openapi-specs.mjs), [`src/openapi-worker.mjs`](../src/openapi-worker.mjs), [`panel/collection-import.tsx`](../panel/collection-import.tsx) | Validate uploaded bytes or a selected local file offline in a bounded worker, and preview the operation groups and any compatibility warnings in the panel. Missing response descriptions are filled only for validation; cyclic references never supply missing operation metadata. A panel batch reviews up to 10 uploads in sequence and plans distinct folder names using earlier review tickets. After one user confirmation, each file is checked and saved independently in order. Uploaded files are not persisted. |
| [`src/local-settings-panel.mjs`](../src/local-settings-panel.mjs), [`src/embedded-panel-lifecycle.mjs`](../src/embedded-panel-lifecycle.mjs), [`src/settings-panel-web.mjs`](../src/settings-panel-web.mjs) | Bind and close each panel, manage link readiness, serve local assets and classic forms, and handle confirmed changes and selected credential reveals. |
| [`panel/connection.tsx`](../panel/connection.tsx), [`panel/http-policies.tsx`](../panel/http-policies.tsx), [`panel/credential-profiles.tsx`](../panel/credential-profiles.tsx), [`panel/tls-settings.tsx`](../panel/tls-settings.tsx), [`panel/settings-section.ts`](../panel/settings-section.ts) | Render the four settings sections and share request handling and save feedback. The panel server validates each section and binds the confirmation to the reviewed action, non-secret values, and settings revision. The interactive profile editor holds new credentials in its form inputs and sends them only with the confirmed save. The classic form collects credentials at confirmation. |
| [`src/panel-registry.mjs`](../src/panel-registry.mjs) | Register listener ports per installation and reject matching local destinations during form validation and before sending HTTP. |
| [`src/read-config.ts`](../src/read-config.ts), [`src/node-runtime.mjs`](../src/node-runtime.mjs) | Validate timeout values and HTTP headers, help parse endpoint syntax, capture the TLS verification mode at startup, and report fixed diagnostics. |
| [`src/http-request-config.ts`](../src/http-request-config.ts), [`src/http-request.mjs`](../src/http-request.mjs) | Validate `http_request` arguments and the body limit, derive the SDK input buffer, append query pairs, and encode request bodies. |
| [`src/http-authentication.ts`](../src/http-authentication.ts) | Construct the selected credential's outbound header and match known forms of all credentials in the call's settings snapshot for response filtering. |
| [`src/oauth-client.mjs`](../src/oauth-client.mjs) | Validate and exchange tokens, share acquisition or refresh between active callers, and bind sessions and sign-in attempts to the profile revision in the current process. |
| [`src/oauth-loopback.mjs`](../src/oauth-loopback.mjs) | Bind the exact configured loopback address before browser navigation. Check the callback path and one-time state before handing an accepted code to the OAuth session. |
| [`src/digest-auth.ts`](../src/digest-auth.ts), [`src/digest-requests.ts`](../src/digest-requests.ts) | Parse Digest challenges, sign the prepared request, and cache a successful read's challenge in the current process for scoped writes. |
| [`src/credential-profile-tools.ts`](../src/credential-profile-tools.ts) | Lists saved aliases and modes, validates selection against the read-only settings path, and keeps the default alias in memory for this MCP instance. |
| [`src/collection-catalog-tools.ts`](../src/collection-catalog-tools.ts) | Pages through root collections and flat operation summaries, looks up a saved operation ID, and redacts known saved credentials from returned metadata. Does not access the HTTP transport or mutate saved files. |
| [`src/read-tool.ts`](../src/read-tool.ts) | Registers MCP tools, captures the active alias before reading settings for an HTTP call, applies per-call overrides, filters response headers, and builds structured tool results. |
| [`src/http-read.mjs`](../src/http-read.mjs), [`src/read-encoding.mjs`](../src/read-encoding.mjs) | Check the actual connected peer before sending HTTP, enforce the deadline and decompressed byte limit, and decode response text. |
| [`src/http-history-entry.ts`](../src/http-history-entry.ts), [`src/http-history.mjs`](../src/http-history.mjs) | Capture the last API exchange for a call, redact recognized credential forms before writing, and enforce the installation-wide recording policy and retention. A revision check prevents in-flight captures from restoring cleared entries. |
| [`src/tls-settings.mjs`](../src/tls-settings.mjs) | Validate and load bounded, certificate-only PEM bundles. Preserve Node's base trust roots and replace only the extra launch bundle for PostMate connections. |
| [`src/http-failure.mjs`](../src/http-failure.mjs) | Classify DNS, connection, TLS, and HTTP failures and allowlist the low-level codes exposed to MCP. |

## Startup and MCP discovery

1. The MCP host launches `node` with the absolute path to `dist/index.js`. It runs the entry point directly so npm's startup banner does not enter the protocol stream.
2. PostMate checks `local-data/settings.json` beside the entry point. It creates defaults for a missing file and repairs a corrupt file from committed history where possible. Settings read or recovery failures do not stop MCP. Panel startup runs independently of MCP readiness.
3. `serveStdio` starts the SDK server with the `tools` capability and legacy handling enabled. MCP `2026-07-28` uses `server/discover`; MCP `2025-11-25` uses `initialize` followed by `notifications/initialized`.
4. On both revisions, `tools/list` always advertises `http_request`, `settings`, `list_credential_profiles`, `set_active_credential_profile`, `list_collections`, `list_operations`, and `get_operation_details`. The HTTP tool asks agents to use the saved response body limit unless the user explicitly requests an override or a retry after a body-limit failure. The server still enforces the saved ceiling. The MCP input budget is fixed at 100,728,838 serialized bytes; overflowing it closes the transport.
5. `http_request` takes a settings snapshot per call, selects the explicit or active profile, and resolves the required `path` against its saved base URL. It rejects paths that could change the origin and requires HTTPS for managed credentials. No Auth uses the same destination rules but adds no credentials. OAuth tokens and Digest challenges remain tied to the profile revision, so a destination change invalidates their cached state. Token acquisition or refresh shares the call's timeout; canceling one caller does not cancel an exchange needed by another. An Authorization Code profile without a usable session returns `authorization_required`. The transport checks the actual peer against the listener registry before sending HTTP or TLS bytes. The eight-field result is unchanged. No redirects are followed; only Digest can send one authenticated follow-up on a read. Digest writes require a current scoped challenge and are never retried.
6. `settings` returns only the calling instance's ready URL after the listener has bound and published its port. Concurrent calls share startup; after failure, the link tool can replace the listener on demand without repairing settings. No shared discovery or keep-alive is used. Closing stdio closes the panel and its sockets. A standalone panel expires independently after five minutes.
7. Profile listing returns only saved aliases and modes and the active alias. The active alias starts unset and is changed only by `set_active_credential_profile` in the current instance, without modifying saved settings or sessions. For future HTTP calls, the default selects both destination and authentication unless a string alias overrides it. `null` clears the default in the selection tool; it is not a valid HTTP alias.
8. The catalog reads a fresh collection snapshot for each call. Follow `nextOffset` to page through saved order and use the persisted node ID to inspect an operation. A changed collection can shift offsets; start again if its contents change while paging. Catalog calls do not run settings recovery or select profiles.

## Trust boundaries

| Boundary | Current behavior |
| --- | --- |
| **MCP client and workspace data** | The server does not load configuration from the workspace. The MCP client can supply a credential alias, custom request headers, and overrides for timeout, response body limit, and response header visibility. It can select a supported method and supply query pairs and body, but cannot replace the configured endpoint or change the response header allowlist. |
| **TLS trust and verification** | Each saved override takes precedence over its launch variable for PostMate connections; an unset override inherits the launch environment. PostMate does not mutate the environment or return the bundle or filesystem errors through MCP. An unreadable or invalid override fails closed. The verification exception applies only to No Auth, Bearer, Basic, and header API key. OAuth and Digest always verify the API certificate and hostname; OAuth also verifies the token endpoint. There are no per-call TLS arguments. |
| **HTTP request** | Arguments must not contain secrets. PostMate rejects invalid, duplicate, client-controlled, and managed-header conflicts rather than overriding caller or generated headers. OAuth client authentication and legacy password-grant credentials are sent only to the confirmed token URL; only the access token is used for managed authentication at the current HTTPS resource endpoint. Password Credentials requires explicit per-profile opt-in and is never a fallback. Endpoint review warns that a selected credential or token, including one from an active profile, can be sent to the new HTTPS destination. Certificate verification checks server identity, not entitlement to the credential. A fixed endpoint constrains where a request goes, not what it does: PostMate sends writes without a separate approval exchange. |
| **HTTP response** | Allowlisted values (`Content-Type`, `Retry-After`, and `Date` by default) are included unless disabled; `Set-Cookie` values are always protected. Digest calls also protect `WWW-Authenticate` and `Authentication-Info` values. With or without an alias, the tool omits matching header names and redacts exact, case-sensitive matches of known credential forms in returned values and the decoded body. Incomplete bodies are omitted when the snapshot contains credentials. This is not a general-purpose sensitive-data filter. |
| **Local browser** | A panel binds to `127.0.0.1` on an OS-assigned port; it is unauthenticated. Exact `Host` and `Origin` checks protect browser writes and reveals from other websites, not from local callers. Interactive views load scripts, styles, and data only from the panel origin. Profile state and reviews return non-secret metadata and applicable session status, never saved credentials or OAuth tokens. Saved credentials are returned only by the explicit reveal form. State, form, and health reads do not write settings. The destination guard blocks direct requests to registered panels from the same installation; it does not authenticate local processes or cover separate installations or intermediaries. |
| **OAuth browser callback** | Only a confirmed action in the owning embedded panel starts sign-in. The separate HTTP listener binds the registered loopback IP, validates the callback path and random state, and consumes one reply. The PKCE verifier and issued credentials stay in the owning process. Local sign-out or process exit discards the session without revoking access at the provider. |
| **Digest challenge cache** | A signed, successful read can cache a challenge for up to five minutes. State is isolated by alias, profile revision and request origin, with a process-wide bound across origins. A challenge is scoped to its realm and server-declared same-origin URI scope (the exact path and query if no scope is declared). A rejection invalidates the cached challenge; a saved credential replacement or a process restart requires a fresh read. |
| **Local files** | Settings and up to five eligible history revisions can hold plaintext credentials. The revision record identifies active OAuth and Digest profiles but stores no issued tokens or challenges. Persisted settings decoding ignores the retired global `endpoint` and legacy profile `origin`, preserving existing credentials but never assigning them a destination. A profile without a reviewed base URL cannot send requests. Do not share, serve, or commit `local-data/`. |
| **Local collections** | Additions and imports use the panel's Host, Origin, and one-use confirmation checks. Imports reject external references and ignore server and authentication metadata. The collection stores operation summaries, not request values or examples. MCP treats imported text as untrusted and redacts recognized forms of saved credentials; unreadable settings prevent the catalog from returning data. This is not a general-purpose sensitive-data filter. |
| **Local HTTP history** | Off by default and separately configured in `local-data/http-history-policy.json`. Entries in `local-data/http-history/` use restrictive creation modes where supported. Writes redact known saved and runtime credentials before creating even a temporary entry file. Unknown sensitive data can remain. The local panel manages recording and confirmed clearing but does not serve entries; MCP exposes neither entries nor their paths. |
| **Protocol and diagnostics** | MCP output goes to `stdout`. Tool failures expose an `error.kind`, an actionable message, and an allowlisted `error.causeCode` when recognized, not raw exception text or properties. PostMate emits fixed diagnostics on `stderr`; Node can emit its own TLS startup warnings there. |

Turn off **Share allowlisted response header values with the AI agent** in the panel for new calls or pass `returnResponseHeaderValues: false` for one call to omit values without hiding unrelated names. `headerPolicy` reports the effective flag and allowlist, with any names that match a known credential form omitted.

The HTTP body limit defaults to 1 MiB when not explicitly saved. It applies separately to encoded request bytes and to response bytes after decompression, independent of the fixed MCP input budget. A call can lower its response limit but cannot raise it or change the request limit.

[Smoke tests](../test/build-and-run.test.mjs) exercise both protocol revisions, startup and diagnostics, and reads and writes against loopback HTTP and HTTPS fixtures, including managed authentication and TLS verification failures.
