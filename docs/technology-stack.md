# Technology stack (AS-IS)

[Documentation index](README.md) · [Architecture](architecture.md)

## Runtime and dependencies

| Area | Technology | Role and source of truth |
| --- | --- | --- |
| Runtime | Full-ICU Node.js `>=22.12.0`; development pinned to `26.13.1` | [`package.json`](../package.json) declares the supported minimum; [`.node-version`](../.node-version) pins development. |
| Language and compiler | TypeScript `5.9.3` (`tsc`) and JavaScript `.mjs` modules using Node's built-in APIs | [`tsconfig.json`](../tsconfig.json) compiles `src/` to `dist/`, targeting ES2022 with `NodeNext` module resolution and strict type checking. The package uses ES modules. |
| MCP SDK | `@modelcontextprotocol/server` `2.4.0` | Provides `McpServer`, `serveStdio`, and `StdioServerTransport`. The [entry point](../src/index.ts) enables the legacy handshake alongside modern discovery. |
| MCP protocol | `2026-07-28` discovery; `2025-11-25` initialization compatibility | JSON-RPC over `stdio`. Both revisions are covered by the [smoke tests](../test/build-and-run.test.mjs). |
| Validation | Zod `4.6.7` | Validates [local settings and credential profiles](../src/local-settings.ts), [server identity](../src/schemas.ts), and [HTTP arguments](../src/http-request-config.ts). |
| OpenAPI import | `@scalar/openapi-parser` `0.29.29` and Node `worker_threads` | [Validates local Swagger 2.0 and OpenAPI 3.0–3.2](../src/openapi-worker.mjs) offline without forwarding parser output to MCP logs. |
| HTTP and decoding | Node `http`, `https`, `net`, `tls`, `buffer`, `stream`, `zlib`, and `TextDecoder` | Check the connected peer, verify TLS by default, never follow redirects, and limit bytes after decompression. The panel's extra-CA override uses `tls.getCACertificates` (Node 22.15+) and requires a Node-managed trust store. The launch fallback works on the supported minimum. OAuth and Digest always verify TLS. Use full ICU for the supported text encodings. |
| Settings UI and storage | Node `http`, `fs`, `crypto`; React `19.3.1`, TypeScript and Vite `8.4.2` | The loopback panel serves one local bundle for Credential Profiles, Collections, HTTP Policies, and TLS. Classic forms, HTTP History controls, credential reveals, and the OAuth handoff use server-rendered HTML. No separate web process or external UI assets. The installation's `dist/local-data/` survives `npm run build`; deleting `dist/` also deletes local settings, history, collections, and import files. |
| Packages | npm with a committed [`package-lock.json`](../package-lock.json) | Use `npm ci` to install the locked dependency tree. [`package.json`](../package.json) lists the direct dependencies and scripts. |
| Tests | Built-in `node:test` and `node:assert/strict` | Imports compiled schemas and starts the compiled entry point as a child process for protocol and HTTP checks. Loopback HTTPS fixtures use temporary certificates generated with `node:crypto` and trusted explicitly where required. No external API or installed MCP host is required. |

## Build and verification

Run these commands from the repository root with the pinned development version of Node.js:

| Command | Purpose |
| --- | --- |
| `npm ci` | Install the locked dependencies. |
| `npm run typecheck` | Check TypeScript without emitting files. |
| `npm run build` | Compile the server, check the panel types, and bundle the panel JavaScript and CSS into `dist/`. |
| `npm run test:smoke` | Validate schemas, the settings store and recovery, local panel behavior, and MCP/HTTP exchanges against fresh build output. Run the build first. |

`dist/index.js` is the executable entry point, not a standalone bundle: it uses the package manifest and installed dependencies. `npm start` is the local launch script. An MCP host should run `node` and pass the absolute path to `dist/index.js` directly, as described in the [project README](../README.md).

The [host discovery specification](../spec/103_spec-process-verify-target-mcp-host.md) records the original manual discovery checks. The [settings specification](../spec/202_spec-design-local-settings-ui.md#acceptance-and-tests) defines the current browser and host checks.

## Outside the current stack

The application has no destination catalog, OS credential store integration, or AWS request signing.
